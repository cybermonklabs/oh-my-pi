import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	sessionHeaderIdInPrefix,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "stranded-existing-target" });

/** A stored conversation of its own, written by a manager that then let it go: a resume target. */
async function savedTarget(
	storage: FileSessionStorage,
	cwd: string,
	sessionDir: string,
	mark: string,
): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: mark, timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("the target journal was not stored");
	await manager.close();
	return file;
}

const TARGET_MARK = "SAVED-RESUME-TARGET";

for (const rolledBack of [false, true]) {
	it(`keeps a resume target that was stored before the attempt when its acknowledgement is late (rolled back: ${rolledBack})`, async () => {
		// If this regresses, a conversation the user can resume is deleted by the acknowledgement of a write
		// the session rolled away from: the cleanup takes the journal the write names instead of the journal
		// the attempt started.
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const original = manager.getSessionFile();
		if (!original) throw new Error("the original journal was not stored");
		const target = await savedTarget(storage, dir, dir, TARGET_MARK);
		expect(original).not.toBe(target);
		const snapshot = manager.captureRestorableState();
		await manager.setSessionFile(target);
		expect(manager.getSessionFile()).toBe(target);
		const committed = Promise.withResolvers<void>();
		const ack = Promise.withResolvers<void>();
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		const hold = async (file: string): Promise<void> => {
			if (file !== target) return;
			committed.resolve();
			await ack.promise;
		};
		const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
			const result = await writeLines(...args);
			await hold(args[0]);
			return result;
		});
		const textSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
			const result = await writeText(...args);
			await hold(args[0]);
			return result;
		});
		const rewrite = manager.rewriteEntries().then(() => "settled", String);
		try {
			const phase = await Promise.race([
				committed.promise.then(() => "committed"),
				rewrite.then(outcome => `settled without the gate: ${outcome}`),
				Bun.sleep(5_000).then(() => "the write never reached the gate"),
			]);
			expect(phase).toBe("committed");
			if (rolledBack) manager.restoreState(snapshot);
			expect(manager.getSessionFile()).toBe(rolledBack ? original : target);
			ack.resolve();
			await rewrite;
			// The journal was stored before this attempt pointed at it: the attempt leaves it as it found it.
			const report = JSON.stringify({ rolledBack, original, target });
			expect(fs.existsSync(target), report).toBe(true);
			expect(fs.readFileSync(target, "utf8"), report).toContain(TARGET_MARK);
		} finally {
			ack.resolve();
			await rewrite;
			lineSpy.mockRestore();
			textSpy.mockRestore();
			await manager.close();
		}
	}, 20_000);
}

it("keeps a resume target stored before the attempt when its acknowledgement arrives before the rollback", async () => {
	// The order of the acknowledgement and the rollback decides nothing: what the attempt did not create, it
	// does not remove.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const target = await savedTarget(storage, dir, dir, TARGET_MARK);
	const snapshot = manager.captureRestorableState();
	await manager.setSessionFile(target);
	const committed = Promise.withResolvers<void>();
	const ack = Promise.withResolvers<void>();
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const spy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		const result = await writeLines(...args);
		if (args[0] === target) {
			committed.resolve();
			await ack.promise;
		}
		return result;
	});
	const rewrite = manager.rewriteEntries().then(() => "settled", String);
	try {
		await Promise.race([committed.promise, Bun.sleep(5_000)]);
		// The acknowledgement is let go first, and the rollback runs before the write settles.
		ack.resolve();
		manager.restoreState(snapshot);
		expect(manager.getSessionFile()).toBe(original);
		await rewrite;
		const report = JSON.stringify({ original, target });
		expect(fs.existsSync(target), report).toBe(true);
		expect(fs.readFileSync(target, "utf8"), report).toContain(TARGET_MARK);
	} finally {
		ack.resolve();
		await rewrite;
		spy.mockRestore();
		await manager.close();
	}
}, 20_000);

it("keeps the resume target a cancelled switch moved to, when the acknowledgement of its rewrite is late", async () => {
	// The same case driven by the command a user runs: the switch moves the manager to the target, the host
	// refuses the target's directory, and the rollback puts the conversation back while the write to the
	// target is still unacknowledged.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const targetCwd = path.join(dir, "target-cwd");
	fs.mkdirSync(targetCwd, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const target = await savedTarget(storage, targetCwd, dir, TARGET_MARK);
	const committed = Promise.withResolvers<void>();
	const ack = Promise.withResolvers<void>();
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	const hold = async (file: string): Promise<void> => {
		if (file !== target) return;
		committed.resolve();
		await ack.promise;
	};
	const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		const result = await writeLines(...args);
		await hold(args[0]);
		return result;
	});
	const textSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
		const result = await writeText(...args);
		await hold(args[0]);
		return result;
	});
	let rewrite: Promise<string> = Promise.resolve("no rewrite was started");
	let gateReached: string | undefined;
	const switching = live
		.switchSession(target, {
			keepModel: true,
			onCwdChange: async newCwd => {
				if (path.resolve(newCwd) !== path.resolve(targetCwd)) return true;
				expect(manager.getSessionFile()).toBe(target);
				rewrite = manager.rewriteEntries().then(() => "settled", String);
				gateReached = await Promise.race([
					committed.promise.then(() => "committed"),
					rewrite.then(outcome => `settled without the gate: ${outcome}`),
					Bun.sleep(5_000).then(() => "the write never reached the gate"),
				]);
				// The host refuses the target's directory: the switch rolls back from here.
				return false;
			},
		})
		.then(String, String);
	try {
		const outcome = await switching;
		expect(gateReached).toBe("committed");
		expect(outcome).toBe("false");
		expect(manager.getSessionFile()).toBe(original);
		ack.resolve();
		await rewrite;
		const report = JSON.stringify({ outcome, gateReached, original, target });
		expect(fs.existsSync(target), report).toBe(true);
		expect(fs.readFileSync(target, "utf8"), report).toContain(TARGET_MARK);
	} finally {
		ack.resolve();
		await Promise.allSettled([switching, rewrite]);
		lineSpy.mockRestore();
		textSpy.mockRestore();
	}
}, 30_000);

it("takes a whole rewrite of the restored journal after a stopped /new the store committed", async () => {
	// The acknowledgement that arrives for the transcript /new started states a size for that transcript. If
	// it is recorded for the journal the conversation kept, the next whole rewrite of that journal is refused
	// for a size it never had. A file store refuses the rewrite; an indexed store refuses the next flush too.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const originalFile = manager.getSessionFile();
	if (!originalFile) throw new Error("the original journal was not stored");
	const reached = Promise.withResolvers<string>();
	const release = Promise.withResolvers<void>();
	const write = storage.writeTextAtomic.bind(storage);
	const writeSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
		if (args[0] === originalFile) return write(...args);
		const result = await write(...args);
		reached.resolve(args[0]);
		await release.promise;
		return result;
	});
	// The store keeps the transcript /new started, so the rollback cannot remove it: every delete it could
	// take is refused.
	const restoreRefusals = whileDeletesAreRefused(storage, () => true);
	const going = live.newSession().then(result => `resolved ${String(result)}`, String);
	let candidate: string | undefined;
	let outcome: string | undefined;
	try {
		candidate = await reached.promise;
		expect(live.cancelStoreWaits()).toBe(true);
		outcome = await going;
	} finally {
		release.resolve();
		await going;
		writeSpy.mockRestore();
		for (const undo of restoreRefusals) undo();
	}
	// Every refusal the store raises for the journal the conversation kept is counted, including one a
	// recovery then reads its way out of: a write of that journal is never issued against another journal's
	// size.
	let refusals = 0;
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	const count = (error: unknown): never => {
		if (error instanceof SessionWriteConflictError) refusals++;
		throw error;
	};
	const countingLines = vi
		.spyOn(storage, "writeLinesAtomic")
		.mockImplementation(async (...args) => writeLines(...args).catch(count));
	const countingText = vi
		.spyOn(storage, "writeTextAtomic")
		.mockImplementation(async (...args) => writeText(...args).catch(count));
	let rewriteError: string | undefined;
	try {
		await manager.rewriteEntries();
	} catch (error) {
		rewriteError = String(error);
	}
	manager.appendMessage({ role: "user", content: "ENTRY-AFTER-THE-STOP", timestamp: Date.now() });
	let flushError: string | undefined;
	try {
		await manager.flush();
	} catch (error) {
		flushError = String(error);
	}
	countingLines.mockRestore();
	countingText.mockRestore();
	const report = JSON.stringify({ outcome, candidate, originalFile, rewriteError, flushError, refusals });
	// The journal the conversation kept is written whole against its own size, not the transcript's.
	expect(refusals, report).toBe(0);
	expect(rewriteError, report).toBeUndefined();
	expect(flushError, report).toBeUndefined();
	expect(manager.getSessionFile(), report).toBe(originalFile);
	expect(fs.readFileSync(originalFile, "utf8").includes("ENTRY-AFTER-THE-STOP"), report).toBe(true);
}, 20_000);

it("counts a refusal the store raises for a journal written against a size it does not have", async () => {
	// Control for the row above, which measures zero refusals: the counter is live, and this store does
	// refuse a write issued against a size the journal does not have. Without this, a run that never asked
	// the store anything would read the same as a run the store accepted.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const target = await savedTarget(storage, dir, dir, TARGET_MARK);
	const stored = fs.statSync(target).size;
	let refusals = 0;
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const countingLines = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) =>
		writeLines(...args).catch((error: unknown) => {
			if (error instanceof SessionWriteConflictError) refusals++;
			throw error;
		}),
	);
	let refusal: string | undefined;
	try {
		await storage.writeLinesAtomic(target, ["{}\n"], { expectedSize: stored + 1 });
	} catch (error) {
		refusal = String(error);
	} finally {
		countingLines.mockRestore();
	}
	const report = JSON.stringify({ target, stored, refusal, refusals });
	expect(refusal, report).toContain("SessionWriteConflictError");
	expect(refusals, report).toBe(1);
	// The refused write left the journal as it was.
	expect(fs.readFileSync(target, "utf8"), report).toContain(TARGET_MARK);
}, 20_000);

for (const mode of ["created-stay", "resumed-switch", "created-switch"] as const) {
	it(`a saved journal survives an acknowledgement of a write that was rolled away, after ${mode}`, async () => {
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		if (mode === "resumed-switch") {
			await manager.setSessionFile(await savedTarget(storage, dir, dir, "SAVED BEFORE ROLLBACK"));
		} else {
			manager.appendMessage({ role: "user", content: "SAVED BEFORE ROLLBACK", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
		}
		const original = manager.getSessionFile();
		if (!original) throw new Error("expected a stored original");
		expect(manager.startedSessionFile()).toBe(mode !== "resumed-switch");
		const target = await savedTarget(storage, dir, dir, TARGET_MARK);
		const before = fs.readFileSync(original, "utf8");
		expect(before).toContain("SAVED BEFORE ROLLBACK");
		const snapshot = manager.captureRestorableState();
		const committed = Promise.withResolvers<void>();
		const ack = Promise.withResolvers<void>();
		const write = storage.writeLinesAtomic.bind(storage);
		let held = false;
		const spy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
			const result = await write(...args);
			if (args[0] === original && !held) {
				held = true;
				committed.resolve();
				await ack.promise;
			}
			return result;
		});
		const rewrite = manager.rewriteEntries();
		try {
			const gate = await Promise.race([
				committed.promise.then(() => "committed"),
				rewrite.then(() => "finished before gate"),
				Bun.sleep(5_000).then(() => "never reached gate"),
			]);
			expect(gate).toBe("committed");
			manager.restoreState(snapshot);
			expect(manager.getSessionFile()).toBe(original);
			expect(manager.startedSessionFile()).toBe(false);
			if (mode !== "created-stay") {
				await manager.setSessionFile(target);
				expect(manager.getSessionFile()).toBe(target);
			}
			expect(fs.existsSync(original), "the successful switch kept the original journal").toBe(true);
			ack.resolve();
			await rewrite;
			expect(fs.existsSync(original), "the old acknowledgement must not retire a saved conversation").toBe(true);
			expect(fs.readFileSync(original, "utf8")).toContain("SAVED BEFORE ROLLBACK");
		} finally {
			ack.resolve();
			await Promise.allSettled([rewrite]);
			spy.mockRestore();
			await manager.close();
		}
	}, 20_000);
}

it("leaves the transcript a rollback abandoned when the store no longer holds the write that was rolled away", async () => {
	// The retirement compares before it deletes. If it stops comparing, a transcript that was written into
	// after the rolled-away write — a save, an append by another writer — is deleted with that write.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const snapshot = manager.captureRestorableState();
	await manager.newSession();
	const candidate = manager.getSessionFile();
	if (!candidate || candidate === original) throw new Error("the new transcript was not started");
	expect(manager.startedSessionFile()).toBe(true);
	manager.appendMessage({ role: "user", content: "THE-NEW-CONVERSATION", timestamp: Date.now() });
	const committed = Promise.withResolvers<void>();
	const ack = Promise.withResolvers<void>();
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	let held = false;
	const hold = async (file: string): Promise<void> => {
		if (file !== candidate || held) return;
		held = true;
		committed.resolve();
		await ack.promise;
	};
	const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		const result = await writeLines(...args);
		await hold(args[0]);
		return result;
	});
	const textSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
		const result = await writeText(...args);
		await hold(args[0]);
		return result;
	});
	const rewrite = manager.rewriteEntries().then(() => "settled", String);
	let left: readonly string[] = [];
	let storedAfter: string | undefined;
	let afterAck = false;
	let sizes: { wrote: number; saved: number } | undefined;
	try {
		const gate = await Promise.race([
			committed.promise.then(() => "committed"),
			rewrite.then(outcome => `settled without the gate: ${outcome}`),
			Bun.sleep(5_000).then(() => "the write never reached the gate"),
		]);
		expect(gate).toBe("committed");
		// The conversation goes back: the transcript the attempt started is the one a retirement may remove.
		manager.restoreState(snapshot);
		expect(manager.getSessionFile()).toBe(original);
		expect(manager.abandonedJournals()).toContain(candidate);
		// Someone writes into that transcript before the acknowledgement arrives.
		const before = fs.statSync(candidate).size;
		fs.appendFileSync(candidate, `${JSON.stringify({ role: "user", content: "SAVED-INTO-THE-TRANSCRIPT" })}\n`);
		sizes = { wrote: before, saved: fs.statSync(candidate).size };
		ack.resolve();
		await rewrite;
		afterAck = fs.existsSync(candidate);
		left = await manager.retireAbandonedJournals();
		// Read the store before the manager closes: the close is not what this row measures.
		storedAfter = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
	} finally {
		ack.resolve();
		await rewrite;
		lineSpy.mockRestore();
		textSpy.mockRestore();
		await manager.close();
	}
	// The transcript is not what the rolled-away write left, so it stays, and the caller is told it stays.
	expect({
		sizes,
		afterAck,
		keptAfterRetirement: storedAfter !== undefined,
		holdsTheSave: storedAfter?.includes("SAVED-INTO-THE-TRANSCRIPT") === true,
		reported: left.includes(candidate),
		original: fs.readFileSync(original, "utf8").includes("ORIGINAL-TRANSCRIPT"),
	}).toEqual({
		sizes,
		afterAck: true,
		keptAfterRetirement: true,
		holdsTheSave: true,
		reported: true,
		original: true,
	});
}, 20_000);

it("keeps the transcript a rollback abandoned once the session has switched into it, when the acknowledgement is late", async () => {
	// A transcript the session switched into is a conversation someone reads, even after the session leaves it
	// again with nothing written: the acknowledgement of the write that was rolled away does not retire it.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const snapshot = manager.captureRestorableState();
	await manager.newSession();
	const candidate = manager.getSessionFile();
	if (!candidate || candidate === original) throw new Error("the new transcript was not started");
	manager.appendMessage({ role: "user", content: "THE-NEW-CONVERSATION", timestamp: Date.now() });
	const committed = Promise.withResolvers<void>();
	const ack = Promise.withResolvers<void>();
	const writeLines = storage.writeLinesAtomic.bind(storage);
	let held = false;
	const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		const result = await writeLines(...args);
		if (args[0] === candidate && !held) {
			held = true;
			committed.resolve();
			await ack.promise;
		}
		return result;
	});
	const rewrite = manager.rewriteEntries().then(() => "settled", String);
	let storedAfter: string | undefined;
	let markedAfterRollback = false;
	let markedAfterSwitch = true;
	try {
		const gate = await Promise.race([
			committed.promise.then(() => "committed"),
			rewrite.then(outcome => `settled without the gate: ${outcome}`),
			Bun.sleep(5_000).then(() => "the write never reached the gate"),
		]);
		expect(gate).toBe("committed");
		manager.restoreState(snapshot);
		expect(manager.getSessionFile()).toBe(original);
		markedAfterRollback = manager.abandonedJournals().includes(candidate);
		// The user opens the transcript, then goes back, before the acknowledgement arrives.
		await manager.setSessionFile(candidate);
		expect(manager.getSessionFile()).toBe(candidate);
		await manager.setSessionFile(original);
		expect(manager.getSessionFile()).toBe(original);
		markedAfterSwitch = manager.abandonedJournals().includes(candidate);
		ack.resolve();
		await rewrite;
		await manager.retireAbandonedJournals();
		storedAfter = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
	} finally {
		ack.resolve();
		await rewrite;
		lineSpy.mockRestore();
		await manager.close();
	}
	expect({
		markedAfterRollback,
		markedAfterSwitch,
		kept: storedAfter !== undefined,
		holdsTheConversation: storedAfter?.includes("THE-NEW-CONVERSATION") === true,
	}).toEqual({ markedAfterRollback: true, markedAfterSwitch: false, kept: true, holdsTheConversation: true });
}, 20_000);

for (const created of [true, false]) {
	it(`keeps the conversation's own journal after a rollback to it and a switch away (created by this manager: ${created})`, async () => {
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		let conversation: string;
		if (created) {
			manager.appendMessage({ role: "user", content: "CONVERSATION-JOURNAL", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			conversation = manager.getSessionFile() ?? "";
		} else {
			conversation = await savedTarget(storage, dir, dir, "CONVERSATION-JOURNAL");
			await manager.setSessionFile(conversation);
		}
		const other = await savedTarget(storage, dir, dir, "OTHER-STORED-SESSION");
		expect(manager.getSessionFile()).toBe(conversation);
		const startedAtIssue = manager.startedSessionFile();
		const committed = Promise.withResolvers<void>();
		const ack = Promise.withResolvers<void>();
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		const hold = async (file: string): Promise<void> => {
			if (file !== conversation) return;
			committed.resolve();
			await ack.promise;
		};
		const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
			const result = await writeLines(...args);
			await hold(args[0]);
			return result;
		});
		const textSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
			const result = await writeText(...args);
			await hold(args[0]);
			return result;
		});
		const snapshot = manager.captureRestorableState();
		const rewrite = manager.rewriteEntries().then(() => "settled", String);
		let switched = "not run";
		try {
			const phase = await Promise.race([
				committed.promise.then(() => "committed"),
				rewrite.then(outcome => `settled without the gate: ${outcome}`),
				Bun.sleep(5_000).then(() => "the write never reached the gate"),
			]);
			expect(phase).toBe("committed");
			// A transition that had not left this journal is stopped: the rollback puts the same binding back.
			manager.restoreState(snapshot);
			expect(manager.getSessionFile()).toBe(conversation);
			// The user then resumes another stored session while the store still holds the acknowledgement.
			switched = await Promise.race([
				manager.setSessionFile(other).then(() => "switched", String),
				Bun.sleep(5_000).then(() => "the switch waited for the acknowledgement"),
			]);
			ack.resolve();
			await rewrite;
			const report = JSON.stringify({ created, startedAtIssue, switched, conversation, other });
			expect(fs.existsSync(conversation), report).toBe(true);
			expect(fs.readFileSync(conversation, "utf8"), report).toContain("CONVERSATION-JOURNAL");
		} finally {
			ack.resolve();
			await rewrite;
			lineSpy.mockRestore();
			textSpy.mockRestore();
			await manager.close();
		}
	}, 30_000);
}

it("retires the transcript a stopped /new started when its acknowledgement comes after a rollback that could not remove it", async () => {
	// The late-acknowledgement branch's retire arm, which the round-15 guard gates: the rollback marks the new journal
	// but the store refuses its removal, then the store lets the removal through and the write's acknowledgement lands.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile() ?? "";
	const snapshot = manager.captureRestorableState();
	const committed = Promise.withResolvers<string>();
	const ack = Promise.withResolvers<void>();
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	const hold = async (file: string): Promise<void> => {
		if (file === original) return;
		committed.resolve(file);
		await ack.promise;
	};
	const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		const result = await writeLines(...args);
		await hold(args[0]);
		return result;
	});
	const textSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
		const result = await writeText(...args);
		await hold(args[0]);
		return result;
	});
	let refuseDelete = true;
	const restoreRefusals = whileDeletesAreRefused(storage, () => refuseDelete);
	const going = manager.newSession().then(String, String);
	try {
		const candidate = await Promise.race([committed.promise, Bun.sleep(5_000).then(() => "no new journal write")]);
		expect(candidate).not.toBe("no new journal write");
		const startedAtIssue = manager.startedSessionFile();
		expect(fs.existsSync(candidate)).toBe(true);
		manager.restoreState(snapshot);
		const left = await manager.retireAbandonedJournals();
		refuseDelete = false;
		ack.resolve();
		const outcome = await going;
		const report = JSON.stringify({
			candidate,
			original,
			startedAtIssue,
			left,
			outcome,
			file: manager.getSessionFile(),
		});
		expect(left, report).toEqual([candidate]);
		expect(manager.getSessionFile(), report).toBe(original);
		expect(fs.existsSync(candidate), report).toBe(false);
		expect(fs.readFileSync(original, "utf8"), report).toContain("ORIGINAL-TRANSCRIPT");
	} finally {
		ack.resolve();
		await going;
		lineSpy.mockRestore();
		textSpy.mockRestore();
		for (const undo of restoreRefusals) undo();
		await manager.close();
	}
}, 30_000);

/**
 * The two deletes a retirement can take: the conditional one it takes now, and the plain one it took before.
 * A row spies on both, so it holds whichever the build under test reaches.
 */
interface DeleteSeams {
	deleteSessionWithArtifacts(sessionPath: string): Promise<void>;
	deleteSessionWithArtifactsIfContent(
		sessionPath: string,
		expected: unknown,
		stillWanted?: () => boolean,
	): Promise<unknown>;
}

/**
 * Run `before` once, inside the step that deletes a journal, and let the delete go on after it: a write made
 * there has landed after the retirement read what is stored and before anything is deleted.
 */
function atTheDeleteStep(storage: FileSessionStorage, before: () => void | Promise<void>): Array<() => void> {
	const seams = storage as unknown as DeleteSeams;
	let ran: Promise<void> | undefined;
	const once = (): Promise<void> => {
		ran ??= Promise.resolve(before()).then(() => undefined);
		return ran;
	};
	const restore: Array<() => void> = [];
	if (typeof seams.deleteSessionWithArtifactsIfContent === "function") {
		const conditional = seams.deleteSessionWithArtifactsIfContent.bind(seams);
		const spy = vi
			.spyOn(seams, "deleteSessionWithArtifactsIfContent")
			.mockImplementation(async (sessionPath, expected, stillWanted) => {
				await once();
				return await conditional(sessionPath, expected, stillWanted);
			});
		restore.push(() => spy.mockRestore());
	}
	const plain = seams.deleteSessionWithArtifacts.bind(seams);
	const plainSpy = vi.spyOn(seams, "deleteSessionWithArtifacts").mockImplementation(async sessionPath => {
		await once();
		return await plain(sessionPath);
	});
	restore.push(() => plainSpy.mockRestore());
	return restore;
}

/** The store refuses every delete of a journal while `refusing` answers true, whichever delete is taken. */
function whileDeletesAreRefused(storage: FileSessionStorage, refusing: () => boolean): Array<() => void> {
	const seams = storage as unknown as DeleteSeams;
	const refuse = (): never => {
		throw new Error("the store refused to delete the transcript");
	};
	const restore: Array<() => void> = [];
	if (typeof seams.deleteSessionWithArtifactsIfContent === "function") {
		const conditional = seams.deleteSessionWithArtifactsIfContent.bind(seams);
		const spy = vi
			.spyOn(seams, "deleteSessionWithArtifactsIfContent")
			.mockImplementation(async (sessionPath, expected, stillWanted) => {
				if (refusing()) refuse();
				return await conditional(sessionPath, expected, stillWanted);
			});
		restore.push(() => spy.mockRestore());
	}
	const plain = seams.deleteSessionWithArtifacts.bind(seams);
	const plainSpy = vi.spyOn(seams, "deleteSessionWithArtifacts").mockImplementation(async sessionPath => {
		if (refusing()) refuse();
		return await plain(sessionPath);
	});
	restore.push(() => plainSpy.mockRestore());
	return restore;
}

/** A manager on its own transcript, a `/new` committed over it, and the rollback that abandoned the new one. */
async function abandonedCandidate(
	dir: string,
	storage: FileSessionStorage,
): Promise<{ manager: SessionManager; original: string; candidate: string; wrote: string }> {
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const snapshot = manager.captureRestorableState();
	await manager.newSession();
	const candidate = manager.getSessionFile();
	if (!candidate || candidate === original) throw new Error("the new transcript was not started");
	manager.appendMessage({ role: "user", content: "THE-NEW-CONVERSATION", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const wrote = fs.readFileSync(candidate, "utf8");
	manager.restoreState(snapshot);
	if (manager.getSessionFile() !== original) throw new Error("the rollback did not restore the original journal");
	if (!manager.abandonedJournals().includes(candidate)) throw new Error("the rollback marked no journal");
	return { manager, original, candidate, wrote };
}

for (const shape of [
	{
		what: "a transcript of the very same length",
		save: (wrote: string) => wrote.replace("THE-NEW-CONVERSATION", "RENAMED-CONVERSATION"),
	},
	{
		what: "a longer transcript",
		save: (wrote: string) => `${wrote}{"type":"user","content":"A-PEER-SAVED-MORE","timestamp":1}\n`,
	},
]) {
	it(`keeps what a peer saved at the abandoned journal when it lands before the delete (${shape.what})`, async () => {
		// If this regresses, the retirement deletes whatever is at the key by the length it read a moment
		// earlier: a transcript someone saved between that read and the delete is gone, and the command that
		// deleted it reports the conversation unchanged.
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const { manager, candidate, wrote } = await abandonedCandidate(dir, storage);
		const saved = shape.save(wrote);
		expect(saved).not.toBe(wrote);
		const restore = atTheDeleteStep(storage, () => {
			fs.writeFileSync(candidate, saved);
		});
		let left: readonly string[] = [];
		try {
			left = await manager.retireAbandonedJournals();
		} finally {
			for (const undo of restore) undo();
			await manager.close();
		}
		const stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
		const report = JSON.stringify({ candidate, left, wrote: wrote.length, saved: saved.length });
		expect({ kept: stored === saved, reported: left.includes(candidate) }, report).toEqual({
			kept: true,
			reported: true,
		});
	}, 20_000);
}

for (const sameLength of [false, true]) {
	it(`keeps a transcript another writer rewrote at the abandoned journal before the retirement (same length: ${sameLength})`, async () => {
		// Two transcripts of one byte length are not the same transcript: the retirement removes only the bytes
		// the rolled-away write left, so another writer's rewrite stays and is named whatever its length.
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const { manager, candidate, wrote } = await abandonedCandidate(dir, storage);
		// "THE-NEW-CONVERSATION" and "FOREIGN-WROTE-THIS!!" are both 20 bytes.
		const rewritten = wrote.replace(
			"THE-NEW-CONVERSATION",
			sameLength ? "FOREIGN-WROTE-THIS!!" : "FOREIGN-WROTE-THIS!!!",
		);
		expect(Buffer.byteLength(rewritten) === Buffer.byteLength(wrote)).toBe(sameLength);
		fs.writeFileSync(candidate, rewritten);
		let left: readonly string[] = [];
		try {
			left = await manager.retireAbandonedJournals();
		} finally {
			await manager.close();
		}
		const stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
		const report = JSON.stringify({ sameLength, candidate, left });
		expect({ kept: stored === rewritten, reported: left.includes(candidate) }, report).toEqual({
			kept: true,
			reported: true,
		});
	}, 20_000);
}

it("keeps the abandoned journal when the session binds to it again while the delete runs", async () => {
	// The binding is checked inside the step that deletes, not before the store is asked: a journal this
	// session is reading by the time the delete would take it is the conversation in front of the user.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const { manager, candidate, wrote } = await abandonedCandidate(dir, storage);
	const restore = atTheDeleteStep(storage, async () => {
		await manager.setSessionFile(candidate);
	});
	let left: readonly string[] = [];
	let bound: string | undefined;
	try {
		left = await manager.retireAbandonedJournals();
		bound = manager.getSessionFile() ?? undefined;
	} finally {
		for (const undo of restore) undo();
		await manager.close();
	}
	const stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
	const report = JSON.stringify({ candidate, bound, left, kept: stored !== undefined });
	expect({ bound: bound === candidate, holdsTheConversation: stored === wrote }, report).toEqual({
		bound: true,
		holdsTheConversation: true,
	});
}, 20_000);

it("never deletes what a peer saved at a key the rollback found empty", async () => {
	// A mark taken while the store holds nothing states no content, and no later write at that key is this
	// session's to remove: the write the mark was made for has not landed, and may never.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const snapshot = manager.captureRestorableState();
	const reached = Promise.withResolvers<string>();
	const gate = Promise.withResolvers<void>();
	const hold = async (target: string): Promise<void> => {
		if (target === original) return;
		reached.resolve(target);
		await gate.promise;
	};
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		await hold(args[0]);
		return await writeLines(...args);
	});
	const textSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
		await hold(args[0]);
		return await writeText(...args);
	});
	const going = manager.newSession().then(String, String);
	let firstLeft: readonly string[] = [];
	let secondLeft: readonly string[] = [];
	let markedAfterFirst = false;
	let stored: string | undefined;
	const peerSave = fs.readFileSync(original, "utf8").replace("ORIGINAL-TRANSCRIPT", "A-PEER-SAVE-AT-THIS-KEY");
	let candidate = "no new journal write";
	try {
		candidate = await Promise.race([reached.promise, Bun.sleep(5_000).then(() => "no new journal write")]);
		expect(candidate).not.toBe("no new journal write");
		// The key holds nothing: the write that would fill it is held before the store took it.
		expect(fs.existsSync(candidate)).toBe(false);
		manager.restoreState(snapshot);
		expect(manager.abandonedJournals()).toContain(candidate);
		firstLeft = await manager.retireAbandonedJournals();
		markedAfterFirst = manager.abandonedJournals().includes(candidate);
		// Someone else then stores a conversation of their own at that key.
		fs.writeFileSync(candidate, peerSave);
		secondLeft = await manager.retireAbandonedJournals();
		stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
	} finally {
		gate.resolve();
		await going;
		lineSpy.mockRestore();
		textSpy.mockRestore();
		await manager.close();
	}
	const report = JSON.stringify({ candidate, firstLeft, secondLeft, markedAfterFirst, stored: stored?.length });
	expect(
		{
			nothingReportedWhileEmpty: firstLeft.length === 0,
			markKept: markedAfterFirst,
			peerSaveKept: stored === peerSave,
			peerSaveReported: secondLeft.includes(candidate),
		},
		report,
	).toEqual({ nothingReportedWhileEmpty: true, markKept: true, peerSaveKept: true, peerSaveReported: true });
}, 20_000);

for (const unreadable of [false, true]) {
	it(`keeps a transcript another writer appended to after a refused retirement (the store could not say what it held at the mark: ${unreadable})`, async () => {
		// A mark the store could not answer for states no content either, and a transcript someone has added
		// to is not the write that was rolled away. Both are kept and named; the unreadable mark is the one
		// that used to be deleted with nothing compared.
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const original = manager.getSessionFile();
		if (!original) throw new Error("the original journal was not stored");
		const snapshot = manager.captureRestorableState();
		await manager.newSession();
		const candidate = manager.getSessionFile();
		if (!candidate || candidate === original) throw new Error("the new transcript was not started");
		manager.appendMessage({ role: "user", content: "THE-NEW-CONVERSATION", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const realPresence = storage.presenceSync.bind(storage);
		const presenceSpy = vi.spyOn(storage, "presenceSync").mockImplementation((file: string) => {
			if (unreadable && file === candidate) return "unknown";
			return realPresence(file);
		});
		let refusing = true;
		const restore = whileDeletesAreRefused(storage, () => refusing);
		let first: readonly string[] = [];
		let second: readonly string[] = [];
		let stored: string | undefined;
		try {
			manager.restoreState(snapshot);
			presenceSpy.mockRestore();
			expect(manager.getSessionFile()).toBe(original);
			expect(manager.abandonedJournals()).toContain(candidate);
			first = await manager.retireAbandonedJournals();
			refusing = false;
			fs.appendFileSync(candidate, `${JSON.stringify({ role: "user", content: "A-FOREIGN-APPEND" })}\n`);
			second = await manager.retireAbandonedJournals();
			stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
		} finally {
			presenceSpy.mockRestore();
			for (const undo of restore) undo();
			await manager.close();
		}
		const report = JSON.stringify({ unreadable, candidate, first, second });
		expect(
			{
				reportedWhenRefused: first.includes(candidate),
				kept: stored !== undefined,
				holdsTheAppend: stored?.includes("A-FOREIGN-APPEND") === true,
				reportedAfterTheAppend: second.includes(candidate),
			},
			report,
		).toEqual({ reportedWhenRefused: true, kept: true, holdsTheAppend: true, reportedAfterTheAppend: true });
	}, 20_000);
}

it("names the transcript a cancelled /new kept, rather than reporting the conversation unchanged", async () => {
	// The user cancels a `/new` whose journal the store already holds, and a peer saves at that journal before
	// the retirement deletes it. The host must say what is left in the store: the conversation is not unchanged
	// while a transcript it never had is still there.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const reached = Promise.withResolvers<string>();
	const gate = Promise.withResolvers<void>();
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	// The candidate's bytes are in the store before the user cancels: the write is held after it landed.
	const hold = async (target: string): Promise<void> => {
		if (target === original) return;
		reached.resolve(target);
		await gate.promise;
	};
	const lineSpy = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		const result = await writeLines(...args);
		await hold(args[0]);
		return result;
	});
	const textSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
		const result = await writeText(...args);
		await hold(args[0]);
		return result;
	});
	let candidate = "no new journal write";
	let said = "the /new never stopped";
	let stored: string | undefined;
	let restore: Array<() => void> = [];
	const going = live.newSession().then(result => `resolved ${String(result)}`, String);
	try {
		candidate = await Promise.race([reached.promise, Bun.sleep(8_000).then(() => "no new journal write")]);
		expect(candidate).not.toBe("no new journal write");
		const committed = fs.readFileSync(candidate, "utf8");
		restore = atTheDeleteStep(storage, () => {
			fs.writeFileSync(candidate, `${committed}{"type":"user","content":"A-PEER-SAVE","timestamp":1}\n`);
		});
		expect(live.cancelStoreWaits()).toBe(true);
		said = await Promise.race([going, Bun.sleep(8_000).then(() => "the /new never stopped")]);
		stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
	} finally {
		gate.resolve();
		await going;
		for (const undo of restore) undo();
		lineSpy.mockRestore();
		textSpy.mockRestore();
		await manager.close();
	}
	const report = JSON.stringify({ candidate, said, kept: stored !== undefined });
	expect(
		{
			keptTheSave: stored?.includes("A-PEER-SAVE") === true,
			namedIt: said.includes(candidate),
			claimedUnchanged: said.includes("The conversation is unchanged"),
		},
		report,
	).toEqual({ keptTheSave: true, namedIt: true, claimedUnchanged: false });
}, 30_000);

it("retires the journal a /new committed when the switch then fails for a reason that is not the store", async () => {
	// A `/new` that stops anywhere before its commit point rolls back the same way, whatever stopped it: the
	// journal it started is retired and what is left is named, not only when the store is what stopped it.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const started = manager.newSession.bind(manager);
	let candidate: string | undefined;
	// The control can fail: the started journal holds the manager's own write before the switch fails.
	let managerWrote = false;
	const newSpy = vi.spyOn(manager, "newSession").mockImplementation(async options => {
		await started(options);
		candidate = manager.getSessionFile() ?? undefined;
		managerWrote =
			candidate !== undefined &&
			fs.existsSync(candidate) &&
			fs.readFileSync(candidate, "utf8").includes('"type":"session"');
		throw new Error("THE-SWITCH-FAILED-AFTER-ITS-JOURNAL-WAS-WRITTEN");
	});
	let said = "the /new never stopped";
	try {
		said = await live.newSession().then(result => `resolved ${String(result)}`, String);
	} finally {
		newSpy.mockRestore();
		await manager.close();
	}
	const stored = candidate !== undefined && fs.existsSync(candidate);
	const report = JSON.stringify({ candidate, said, stored, file: manager.getSessionFile() });
	expect(
		{
			started: candidate !== undefined && candidate !== original,
			managerWrote,
			said: said.includes("THE-SWITCH-FAILED-AFTER-ITS-JOURNAL-WAS-WRITTEN"),
			leftNothingStranded: !stored,
			keptTheConversation: fs.readFileSync(original, "utf8").includes("ORIGINAL-TRANSCRIPT"),
		},
		report,
	).toEqual({ started: true, managerWrote: true, said: true, leftNothingStranded: true, keptTheConversation: true });
}, 30_000);

it("keeps and names the journal a stopped /new started when another writer saved into it before the rollback", async () => {
	// One conditional path decides what a stopped /new leaves: the retirement. A delete of the started journal that
	// does not compare its bytes would remove what another writer saved there after the name was reported kept.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("the original journal was not stored");
	const started = manager.newSession.bind(manager);
	let candidate: string | undefined;
	let managerWrote = false;
	const newSpy = vi.spyOn(manager, "newSession").mockImplementation(async options => {
		await started(options);
		candidate = manager.getSessionFile() ?? undefined;
		if (candidate !== undefined && candidate !== original && fs.existsSync(candidate)) {
			managerWrote = fs.readFileSync(candidate, "utf8").includes('"type":"session"');
			fs.appendFileSync(
				candidate,
				`${JSON.stringify({ type: "custom", customType: "peer", data: "A-PEER-SAVE" })}\n`,
			);
		}
		throw new Error("THE-SWITCH-FAILED-AFTER-A-PEER-SAVED-INTO-ITS-JOURNAL");
	});
	let said = "the /new never stopped";
	try {
		said = await live.newSession().then(result => `resolved ${String(result)}`, String);
	} finally {
		newSpy.mockRestore();
		await manager.close();
	}
	const stored = candidate !== undefined && fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
	const report = JSON.stringify({ candidate, said, stored: stored?.length ?? null, file: manager.getSessionFile() });
	expect(
		{
			started: candidate !== undefined && candidate !== original,
			managerWrote,
			said: said.includes("THE-SWITCH-FAILED-AFTER-A-PEER-SAVED-INTO-ITS-JOURNAL"),
			keptTheSave: stored?.includes("A-PEER-SAVE") === true,
			namedIt: candidate !== undefined && said.includes(candidate),
			claimedUnchanged: said.includes("The conversation is unchanged"),
			keptTheConversation: fs.readFileSync(original, "utf8").includes("ORIGINAL-TRANSCRIPT"),
		},
		report,
	).toEqual({
		started: true,
		managerWrote: true,
		said: true,
		keptTheSave: true,
		namedIt: true,
		claimedUnchanged: false,
		keptTheConversation: true,
	});
}, 30_000);

it("refuses an append that reaches the journal while the retirement holds it, and loses no acknowledged line", async () => {
	// The retirement takes the same gate an ordinary write takes, for its whole step, so a writer that still
	// holds the journal cannot add a line to the file set aside for the comparison and have it unlinked with
	// it. Such a writer is refused by name instead; the line it was told nothing about is never acknowledged.
	const marker = "AN-ACKNOWLEDGED-APPEND";
	const line = `${JSON.stringify({ type: "custom", customType: "stranded-r18", data: marker })}\n`;
	const read = fs.readFileSync;
	const run = async (
		duringTheStep: boolean,
	): Promise<{
		reached: boolean;
		refusal: string | undefined;
		left: string[];
		stored: string | undefined;
		candidate: string;
	}> => {
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const { manager, candidate } = await abandonedCandidate(dir, storage);
		// A real writer of another store instance, holding the journal exactly as a live session's writer does.
		const peer = new FileSessionStorage().openWriter(candidate);
		const appendSync = peer.appendSync?.bind(peer);
		if (!appendSync) throw new Error("the file writer has no synchronous append");
		let refusal: string | undefined;
		const append = (): void => {
			try {
				appendSync(line);
			} catch (error) {
				refusal = error instanceof Error ? error.message : String(error);
			}
		};
		if (!duringTheStep) append();
		let reached = false;
		const hook = vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
			const invoke = (): unknown => Reflect.apply(read, fs, [file, ...rest]);
			if (typeof file !== "string" || !file.startsWith(`${candidate}.`) || !file.endsWith(".retiring")) {
				return invoke();
			}
			reached = true;
			const sampled = invoke();
			// The journal is set aside now: a writer that still holds it would write where nobody reads.
			if (duringTheStep) append();
			return sampled;
		}) as typeof fs.readFileSync);
		let left: readonly string[] = [];
		try {
			left = await manager.retireAbandonedJournals();
		} finally {
			hook.mockRestore();
			await peer.close().catch(() => undefined);
			await manager.close();
		}
		const stored = fs.existsSync(candidate) ? read(candidate, "utf8") : undefined;
		return { reached, refusal, left: [...left], stored, candidate };
	};
	// Control: the same append, before the retirement starts. It lands, and the journal it changed is kept
	// and named rather than deleted. This fails if an ordinary append is refused, or if content is ignored.
	const control = await run(false);
	expect(
		{
			reached: control.reached,
			landed: control.refusal === undefined && control.stored?.includes(marker) === true,
			named: control.left.includes(control.candidate),
			kept: control.stored !== undefined,
		},
		JSON.stringify({ refusal: control.refusal, left: control.left, stored: control.stored?.length }),
	).toEqual({ reached: true, landed: true, named: true, kept: true });
	const probe = await run(true);
	expect(
		{
			reached: probe.reached,
			refusedByName: probe.refusal !== undefined && probe.refusal.includes(probe.candidate),
			lostAnAcknowledgedLine: probe.refusal === undefined && probe.stored?.includes(marker) !== true,
		},
		JSON.stringify({ refusal: probe.refusal, left: probe.left, stored: probe.stored?.length }),
	).toEqual({ reached: true, refusedByName: true, lostAnAcknowledgedLine: false });
}, 30_000);

it("never replaces a transcript published at the journal's name while a refused retirement puts one back", async () => {
	// A retirement that finds other bytes puts them back at the journal's own name, and that step replaces
	// nothing: a transcript published while the comparison ran stays, and the bytes set aside are kept beside
	// it under the tombstone name and named, rather than written over the newer publication.
	const read = fs.readFileSync;
	const exists = fs.existsSync;
	const rename = fs.renameSync;
	const link = fs.linkSync;
	const run = async (
		inTheGap: boolean,
	): Promise<{
		reached: boolean;
		atTheName: string | undefined;
		setAside: string | undefined;
		left: string[];
	}> => {
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const peer = new FileSessionStorage();
		const { manager, candidate, wrote } = await abandonedCandidate(dir, storage);
		const changed = wrote.replace("THE-NEW-CONVERSATION", "ANOTHER-WRITERS-TRANSCRIPT");
		const published = wrote.replace("THE-NEW-CONVERSATION", "THE-LATEST-PUBLICATION!!!");
		expect(changed).not.toBe(wrote);
		expect(published).not.toBe(changed);
		// What the store holds is not the write the mark is for, so the retirement must put it back.
		peer.writeTextSync(candidate, changed);
		let tombstone: string | undefined;
		let armed = false;
		let reached = false;
		let publishing = false;
		// A publication of a writer that takes none of this store's gates: the case the restore must survive.
		const publish = (): void => {
			reached = true;
			publishing = true;
			try {
				fs.writeFileSync(candidate, published);
			} finally {
				publishing = false;
			}
		};
		const move = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
			const answer = rename(source, target);
			if (source === candidate && typeof target === "string" && target.endsWith(".retiring")) {
				tombstone = target;
				// Control: the publication is already there when the restore starts.
				if (!inTheGap) publish();
			}
			return answer;
		});
		// Armed only once the comparison has read the file set aside: what follows is the restore itself.
		const sample = vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
			const answer = Reflect.apply(read, fs, [file, ...rest]);
			if (typeof file === "string" && file === tombstone) armed = true;
			return answer;
		}) as typeof fs.readFileSync);
		// The restore's decisive step, whichever this build takes: the check of a vacant name, or the link.
		const guard = vi.spyOn(fs, "existsSync").mockImplementation(file => {
			if (!inTheGap || !armed || publishing || reached || file !== candidate) return exists(file);
			const answer = exists(file);
			publish();
			return answer;
		});
		const linker = vi.spyOn(fs, "linkSync").mockImplementation((source, target) => {
			if (inTheGap && armed && !publishing && !reached && source === tombstone) publish();
			return link(source, target);
		});
		let left: readonly string[] = [];
		try {
			left = await manager.retireAbandonedJournals();
		} finally {
			linker.mockRestore();
			guard.mockRestore();
			sample.mockRestore();
			move.mockRestore();
			await manager.close();
		}
		return {
			reached,
			atTheName: exists(candidate) ? read(candidate, "utf8") : undefined,
			setAside: tombstone !== undefined && exists(tombstone) ? read(tombstone, "utf8") : undefined,
			left: [...left],
		};
	};
	const control = await run(false);
	expect(
		{
			reached: control.reached,
			keptThePublication: control.atTheName?.includes("THE-LATEST-PUBLICATION") === true,
			named: control.left.length === 1,
		},
		JSON.stringify({ atTheName: control.atTheName?.length, setAside: control.setAside?.length, left: control.left }),
	).toEqual({ reached: true, keptThePublication: true, named: true });
	const probe = await run(true);
	expect(
		{
			reached: probe.reached,
			keptThePublication: probe.atTheName?.includes("THE-LATEST-PUBLICATION") === true,
			keptTheTranscriptItSetAside: probe.setAside?.includes("ANOTHER-WRITERS-TRANSCRIPT") === true,
			named: probe.left.length === 1,
		},
		JSON.stringify({ atTheName: probe.atTheName?.length, setAside: probe.setAside?.length, left: probe.left }),
	).toEqual({ reached: true, keptThePublication: true, keptTheTranscriptItSetAside: true, named: true });
}, 30_000);

for (const thrownIsAnError of [true, false]) {
	it(`retires the journal a stopped /new started, whatever value the step rejected with (an Error: ${thrownIsAnError})`, async () => {
		// A rejection that is not an Error stops the switch the same way and leaves the same transcript, so it
		// is retired and what is left is named just the same: the value's type decides nothing.
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
		manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const original = manager.getSessionFile();
		if (!original) throw new Error("the original journal was not stored");
		const started = manager.newSession.bind(manager);
		const stopped = "THE-SWITCH-REJECTED-AFTER-ITS-JOURNAL-WAS-WRITTEN";
		let candidate: string | undefined;
		const newSpy = vi.spyOn(manager, "newSession").mockImplementation(async options => {
			await started(options);
			candidate = manager.getSessionFile() ?? undefined;
			if (thrownIsAnError) throw new Error(stopped);
			// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
			return await Promise.reject(stopped);
		});
		let said = "the /new never stopped";
		try {
			said = await live.newSession().then(result => `resolved ${String(result)}`, String);
		} finally {
			newSpy.mockRestore();
			await manager.close();
		}
		const stored = candidate !== undefined && fs.existsSync(candidate);
		const report = JSON.stringify({ thrownIsAnError, candidate, said, stored, file: manager.getSessionFile() });
		expect(
			{
				started: candidate !== undefined && candidate !== original,
				said: said.includes(stopped),
				leftNothingStranded: !stored,
				keptTheConversation: fs.readFileSync(original, "utf8").includes("ORIGINAL-TRANSCRIPT"),
			},
			report,
		).toEqual({ started: true, said: true, leftNothingStranded: true, keptTheConversation: true });
	}, 30_000);
}

it("keeps the journal a session took up again while the retirement was running, and names it", async () => {
	// The mark is read again inside the store's step, not only when the retirement started: a journal the
	// session resumed meanwhile is a conversation someone has read, whatever the binding is by the time the
	// store would delete it. The control, with nothing touched, retires as before.
	const run = async (resumed: boolean): Promise<{ kept: boolean; named: boolean; marked: boolean }> => {
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const { manager, original, candidate, wrote } = await abandonedCandidate(dir, storage);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const seams = storage as unknown as DeleteSeams;
		const conditional = seams.deleteSessionWithArtifactsIfContent.bind(seams);
		const gate = vi
			.spyOn(seams, "deleteSessionWithArtifactsIfContent")
			.mockImplementation(async (sessionPath, expected, stillWanted) => {
				reached.resolve();
				await release.promise;
				return await conditional(sessionPath, expected, stillWanted);
			});
		const retirement = manager.retireAbandonedJournals();
		let left: readonly string[] = [];
		try {
			expect(await Promise.race([reached.promise.then(() => "reached"), retirement.then(() => "ended")])).toBe(
				"reached",
			);
			if (resumed) {
				// The session takes the journal up again, and then moves off it: the mark is gone, and the
				// binding says nothing about it by the time the store is asked.
				await manager.setSessionFile(candidate);
				expect(manager.abandonedJournals()).not.toContain(candidate);
				await manager.setSessionFile(original);
				expect(manager.getSessionFile()).toBe(original);
			}
			release.resolve();
			left = await retirement;
		} finally {
			release.resolve();
			await retirement.catch(() => undefined);
			gate.mockRestore();
			await manager.close();
		}
		const stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
		return {
			kept: stored === wrote,
			named: left.includes(candidate),
			marked: manager.abandonedJournals().includes(candidate),
		};
	};
	const control = await run(false);
	expect(control, "nothing touched the mark: the journal is retired").toEqual({
		kept: false,
		named: false,
		marked: false,
	});
	const probe = await run(true);
	expect(probe, "a resume cleared the mark while the store step waited").toEqual({
		kept: true,
		named: true,
		marked: false,
	});
}, 30_000);

it("keeps the abandoned journal while another holder has the session's lease, and names it", async () => {
	// A transcript a live session still writes is nobody's to retire, whatever a rolled-away write left in
	// it: the store reads the ownership lease in the same step, and a journal another holder has open is
	// kept and named. The control, with no holder, retires it.
	const run = async (held: boolean): Promise<{ kept: boolean; named: boolean }> => {
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const { manager, candidate, wrote } = await abandonedCandidate(dir, storage);
		const sessionId = sessionHeaderIdInPrefix(wrote);
		expect(sessionId).toBeDefined();
		let worker: Worker | undefined;
		if (held) {
			// Another holder of the lease, which this process's own lease map does not know, as another omp
			// process is.
			const holder = new Worker(new URL("./fixtures/session-lease-worker.ts", import.meta.url), {
				workerData: { sessionId },
			});
			worker = holder;
			const locked = await new Promise<string>(resolve => {
				holder.once("message", message => resolve(String(message)));
			});
			expect(locked).toBe("locked");
		}
		let left: readonly string[] = [];
		try {
			left = await manager.retireAbandonedJournals();
		} finally {
			worker?.postMessage("release");
			await worker?.terminate();
			await manager.close();
		}
		const stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
		return { kept: stored === wrote, named: left.includes(candidate) };
	};
	expect(await run(false), "no holder: the journal the rollback abandoned is retired").toEqual({
		kept: false,
		named: false,
	});
	expect(await run(true), "another holder has the lease: the journal is kept and named").toEqual({
		kept: true,
		named: true,
	});
}, 30_000);
