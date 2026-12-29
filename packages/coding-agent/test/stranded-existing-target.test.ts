import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
	// The store keeps the transcript /new started, so the rollback cannot remove it.
	const deleteSpy = vi.spyOn(storage, "deleteSessionWithArtifacts").mockImplementation(async () => {
		throw new Error("the store refused to delete the transcript");
	});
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
		deleteSpy.mockRestore();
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
	const realDelete = storage.deleteSessionWithArtifacts.bind(storage);
	const deleteSpy = vi.spyOn(storage, "deleteSessionWithArtifacts").mockImplementation(async (...args) => {
		if (refuseDelete) throw new Error("the store refused to delete the transcript");
		return realDelete(...args);
	});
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
		deleteSpy.mockRestore();
		await manager.close();
	}
}, 30_000);
