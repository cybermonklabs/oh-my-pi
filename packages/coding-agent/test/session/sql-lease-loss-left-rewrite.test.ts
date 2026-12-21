/**
 * A session on SQL storage whose whole rewrite has landed but whose acknowledgement has not returned yet when its
 * lease is lost: the session moves to a sibling and publishes it there, and that publish confirms first. The
 * rewrite's acknowledgement then reads back the file it wrote, at the path the session left; what it finds describes
 * nothing of the sibling, so it records nothing, and the sibling's next entry goes as an append to what the sibling
 * holds.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionClaimOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

let cleanup: AsyncDisposableStack;
let testDir: TempDir;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	testDir = cleanup.adopt(TempDir.createSync("@omp-sql-lease-loss-left-rewrite-"), dir => dir.removeSync());
	useAgentDir(cleanup, testDir.join("agent"));
	const exclusive = process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive));
	delete process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => vi.restoreAllMocks());
});

afterEach(async () => {
	await cleanup.disposeAsync();
});

function assistantMessage(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/**
 * A session on claims-on SQLite storage with one turn stored, its file, and the claim's `onLost`, which a heartbeat that
 * finds another holder calls.
 */
async function claimedSession() {
	const db = await openLeaseDb("sqlite", "sqlite");
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const storage = await db.open();
	const losses: Array<() => void> = [];
	const claimSession = storage.claimSession?.bind(storage);
	if (!claimSession) throw new Error("expected a store that claims sessions");
	spyOn(storage, "claimSession").mockImplementation((id: string, file: string, options?: SessionClaimOptions) => {
		if (options?.onLost) losses.push(options.onLost);
		return claimSession(id, file, options);
	});
	const manager = SessionManager.create("/project", path.join(db.dir.path(), "sessions", "-project-"), storage);
	manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	manager.appendMessage(assistantMessage("answer"));
	await manager.flush();
	const source = manager.getSessionFile();
	const loseLease = losses.at(-1);
	if (!source || !loseLease) throw new Error("expected a claimed session file");
	return { db, storage, manager, source, loseLease };
}

it("records nothing at the path a lost lease left when a rewrite there returns after the sibling's publish", async () => {
	const { db, storage, manager, source, loseLease } = await claimedSession();

	// The rewrite lands and reports; its call returns only when the test lets it, as a reply that came late does.
	const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
	const landed = Promise.withResolvers<void>();
	const returned = Promise.withResolvers<void>();
	let holdReturn = true;
	spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
		await writeLinesAtomic(file, lines, options);
		if (holdReturn) {
			holdReturn = false;
			landed.resolve();
			await returned.promise;
		}
	});
	const writeLinesSync = storage.writeLinesSync.bind(storage);
	let wholePublishes = 0;
	spyOn(storage, "writeLinesSync").mockImplementation((file, lines, options) => {
		wholePublishes++;
		writeLinesSync(file, lines, options);
	});

	const rewrite = manager.rewriteEntries();
	cleanup.defer(() => {
		returned.resolve();
		return rewrite.catch(() => undefined);
	});
	await landed.promise;
	loseLease();
	const sibling = manager.getSessionFile();
	if (!sibling || sibling === source) throw new Error("expected the session to move to a sibling");
	await storage.confirmWrites(sibling);
	const atSibling = manager.getExpectedFile();
	expect(atSibling).toMatchObject({ path: sibling, size: (await db.row(sibling))?.byteLen });

	returned.resolve();
	await rewrite;
	expect(manager.getExpectedFile()).toBe(atSibling);
	const publishesBefore = wholePublishes;
	manager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
	await manager.flush();
	expect(wholePublishes - publishesBefore).toBe(0);

	const stored = (await db.row(sibling))?.content ?? "";
	// The stored header and entries, one per line after the title slot, are the manager's.
	const storedRecords = stored
		.split("\n")
		.filter(line => line.length > 0)
		.slice(1)
		.map(line => JSON.parse(line) as unknown);
	expect(storedRecords).toEqual(JSON.parse(JSON.stringify([manager.getHeader(), ...manager.getEntries()])));
	expect(manager.getExpectedFile()).toMatchObject({ path: sibling, size: Buffer.byteLength(stored) });
	await manager.close();
});

it("expects no file at the sibling a lost lease moves the session to until the sibling's own publish confirms", async () => {
	const { db, storage, manager, source, loseLease } = await claimedSession();

	loseLease();
	const sibling = manager.getSessionFile();
	if (!sibling || sibling === source) throw new Error("expected the session to move to a sibling");
	// The sibling's whole publish is queued: until the store confirms it, its first write must find no file there.
	const queued = manager.getExpectedFile();
	await storage.confirmWrites(sibling);
	const confirmed = manager.getExpectedFile();

	expect({ queued, confirmed }).toMatchObject({
		queued: { path: sibling, size: null },
		confirmed: { path: sibling, size: (await db.row(sibling))?.byteLen },
	});
	await manager.close();
});
