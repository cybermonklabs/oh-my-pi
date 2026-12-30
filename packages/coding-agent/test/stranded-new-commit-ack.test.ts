import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useRouteRows } from "./helpers/model-route-rows";

/** The conditional delete a retirement takes, for a row that makes the store refuse it. */
interface RefusableDeletes {
	deleteSessionWithArtifactsIfContent?: (
		sessionPath: string,
		expected: unknown,
		stillWanted?: () => boolean,
	) => Promise<unknown>;
}

const rows = useRouteRows({ name: "stranded-new-commit-ack" });

for (const phase of ["before commit", "after commit", "no Esc"] as const) {
	it(`handles /new when the store stalls ${phase}`, async () => {
		const dir = path.join(rows.dir, Bun.randomUUIDv7());
		fs.mkdirSync(dir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
		manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const originalFile = manager.getSessionFile();
		if (!originalFile) throw new Error("missing original journal");
		const before = { file: originalFile, id: manager.getSessionId(), instance: live.instanceId };
		const originalBytes = fs.readFileSync(originalFile, "utf8");
		const reached = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const write = storage.writeTextAtomic.bind(storage);
		const writeSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
			if (args[0] === originalFile) return write(...args);
			if (phase === "before commit") {
				reached.resolve(args[0]);
				await release.promise;
				return write(...args);
			}
			const result = await write(...args);
			reached.resolve(args[0]);
			await release.promise;
			return result;
		});
		const managerNew = manager.newSession.bind(manager);
		let storeSettled: Promise<string> | undefined;
		const managerSpy = vi.spyOn(manager, "newSession").mockImplementation((...args) => {
			const result = managerNew(...args);
			storeSettled = result.then(String, String);
			return result;
		});
		const going = live.newSession().then(result => `resolved ${String(result)}`, String);
		try {
			const candidate = await reached.promise;
			if (candidate === originalFile) throw new Error("did not reach the new journal gate");
			expect(manager.getSessionFile()).toBe(candidate);
			expect(fs.existsSync(candidate)).toBe(phase !== "before commit");
			if (phase === "no Esc") release.resolve();
			else expect(live.cancelStoreWaits()).toBe(true);
			const outcome = await going;
			if (phase !== "no Esc") {
				expect(outcome).toContain("The conversation is unchanged");
				expect({ file: manager.getSessionFile(), id: manager.getSessionId(), instance: live.instanceId }).toEqual(
					before,
				);
			} else {
				expect(outcome).toBe("resolved true");
				expect(live.sessionFile).toBe(candidate);
			}
			release.resolve();
			if (!storeSettled) throw new Error("did not start the real manager switch");
			const settled = await storeSettled;
			expect(fs.readFileSync(originalFile, "utf8")).toBe(originalBytes);
			if (phase !== "no Esc") {
				expect({ file: manager.getSessionFile(), id: manager.getSessionId(), instance: live.instanceId }).toEqual(
					before,
				);
			}
			const saved = fs
				.readdirSync(dir)
				.filter(name => name.endsWith(".jsonl"))
				.sort();
			const expected = (phase === "no Esc" ? [originalFile, candidate] : [originalFile])
				.map(name => path.basename(name))
				.sort();
			expect(saved, JSON.stringify({ phase, outcome, settled, candidate, originalFile })).toEqual(expected);
		} finally {
			release.resolve();
			await going;
			await storeSettled;
			managerSpy.mockRestore();
			writeSpy.mockRestore();
		}
	}, 20_000);
}

it("names the transcript a stopped /new leaves when it cannot be removed, and keeps the restored journal writable", async () => {
	// If this regresses, the user reads that the conversation is unchanged while the transcript /new started is
	// still in the store, and the acknowledgement of the write to that transcript states its size for the journal
	// the conversation kept, which the next write to that journal is then refused for.
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const originalFile = manager.getSessionFile();
	if (!originalFile) throw new Error("missing original journal");
	const before = { file: originalFile, id: manager.getSessionId(), instance: live.instanceId };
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
	// The store keeps the transcript /new started: its removal is refused, so the message must say so.
	// Both deletes are refused: the retirement takes the conditional one where the store has it.
	const deleteSpy = vi.spyOn(storage, "deleteSessionWithArtifacts").mockImplementation(async () => {
		throw new Error("the store refused to delete the transcript");
	});
	const refusable = storage as unknown as RefusableDeletes;
	const conditionalSpy =
		typeof refusable.deleteSessionWithArtifactsIfContent === "function"
			? vi.spyOn(refusable, "deleteSessionWithArtifactsIfContent").mockImplementation(async () => {
					throw new Error("the store refused to delete the transcript");
				})
			: undefined;
	const going = live.newSession().then(result => `resolved ${String(result)}`, String);
	let outcome: string | undefined;
	let candidate: string | undefined;
	try {
		candidate = await reached.promise;
		expect(candidate).not.toBe(originalFile);
		expect(fs.existsSync(candidate)).toBe(true);
		expect(live.cancelStoreWaits()).toBe(true);
		outcome = await going;
	} finally {
		release.resolve();
		await going;
		writeSpy.mockRestore();
		deleteSpy.mockRestore();
		conditionalSpy?.mockRestore();
	}
	manager.appendMessage({ role: "user", content: "ENTRY-AFTER-THE-STOP", timestamp: Date.now() });
	let flushError: string | undefined;
	try {
		await manager.flush();
	} catch (error) {
		flushError = String(error);
	}
	const report = JSON.stringify({ outcome, candidate, originalFile, flushError });
	// The journal the removal could not take is named, and the message never calls the conversation unchanged.
	expect(outcome, report).toContain(candidate);
	expect(outcome, report).not.toContain("The conversation is unchanged");
	// The journal the session kept takes its next entry: the late acknowledgement stated no size for it.
	expect(flushError, report).toBeUndefined();
	expect(fs.readFileSync(originalFile, "utf8").includes("ENTRY-AFTER-THE-STOP"), report).toBe(true);
	expect({ file: manager.getSessionFile(), id: manager.getSessionId(), instance: live.instanceId }, report).toEqual(
		before,
	);
}, 20_000);
