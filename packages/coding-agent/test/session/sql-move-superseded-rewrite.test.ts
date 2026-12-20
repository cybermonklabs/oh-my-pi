/**
 * A session on SQL storage whose whole rewrite of an in-place change is still preparing its body when a move
 * starts. An entry recorded while the move drains is written as a whole publish of the source, queued at once: a
 * later write than the rewrite, which it supersedes, so the rewrite publishes nothing. The rewrite's acknowledgement
 * then records nothing: the file the manager expects stays the one that queued publish confirmed, and the move
 * rewrites the header at the destination against it. The change the rewrite was refused for still reaches the store.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { readStoredSession } from "../helpers/sql-session-storage";

const SESSION_TABLE = "omp_session_files";

let cleanup: AsyncDisposableStack;
let testDir: TempDir;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	testDir = cleanup.adopt(TempDir.createSync("@omp-sql-move-superseded-rewrite-"), dir => dir.removeSync());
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

it("records nothing for a rewrite that a publish queued during a move superseded", async () => {
	const client = new SQL("sqlite::memory:");
	cleanup.defer(() => client.end());
	const storage = await SqlSessionStorage.create({ client });
	const manager = SessionManager.create("/from", testDir.join("sessions/from"), storage);
	const failures: Error[] = [];
	manager.onPersistenceError(error => failures.push(error));
	manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	const answerId = manager.appendMessage(assistantMessage("answer"));
	await manager.flush();
	manager.updateEntryBody(answerId, entry => {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.content = [{ type: "text", text: "answer, pruned" }];
		}
	});
	const source = manager.getSessionFile();
	if (!source) throw new Error("expected a session file");

	// The rewrite waits here before the store indexes its body, as it does while SQL storage spools a large body.
	const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
	const rewriteStarted = Promise.withResolvers<void>();
	const bodyPrepared = Promise.withResolvers<void>();
	let holdRewrite = true;
	spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
		if (holdRewrite) {
			holdRewrite = false;
			rewriteStarted.resolve();
			await bodyPrepared.promise;
		}
		await writeLinesAtomic(file, lines, options);
	});
	// The move creates the destination directory once it tracks the relocation, right before its drain.
	const ensureDirSync = storage.ensureDirSync.bind(storage);
	const relocating = Promise.withResolvers<void>();
	spyOn(storage, "ensureDirSync").mockImplementation(dir => {
		ensureDirSync(dir);
		relocating.resolve();
	});
	// The rename waits until the rewrite's acknowledgement has been checked, so nothing of the move's adopts first.
	const renameNoReplace = storage.renameNoReplace.bind(storage);
	const renameAllowed = Promise.withResolvers<void>();
	spyOn(storage, "renameNoReplace").mockImplementation(async (from, to) => {
		await renameAllowed.promise;
		await renameNoReplace(from, to);
	});

	const rewrite = manager.rewriteEntries();
	await rewriteStarted.promise;
	const move = manager.moveTo("/to", testDir.join("sessions/to"));
	const moved = move.then(
		() => undefined,
		(error: unknown) => error,
	);
	cleanup.defer(async () => {
		renameAllowed.resolve();
		bodyPrepared.resolve();
		await moved;
	});
	await relocating.promise;
	manager.appendMessage({ role: "user", content: "during move", timestamp: Date.now() });
	await storage.confirmWrites(source);
	const confirmed = manager.getExpectedFile();
	const stored = (await readStoredSession(client, SESSION_TABLE, source)) ?? "";
	expect(confirmed).toMatchObject({ path: source, size: Buffer.byteLength(stored) });
	// The publish that superseded the rewrite was built from the entries after the change, so it carries it.
	expect(stored).toContain('"text":"answer, pruned"');

	bodyPrepared.resolve();
	await rewrite;
	expect(manager.getExpectedFile()).toBe(confirmed);

	renameAllowed.resolve();
	expect(await moved).toBeUndefined();
	await manager.flush();
	const destination = manager.getSessionFile();
	if (!destination) throw new Error("expected a session file");
	const atDestination = (await readStoredSession(client, SESSION_TABLE, destination)) ?? "";
	// The stored header and entries, one per line after the title slot, are the manager's.
	const storedRecords = atDestination
		.split("\n")
		.filter(line => line.length > 0)
		.slice(1)
		.map(line => JSON.parse(line) as unknown);
	expect(storedRecords).toEqual(JSON.parse(JSON.stringify([manager.getHeader(), ...manager.getEntries()])));
	expect(manager.getHeader()?.cwd).toBe("/to");
	expect(manager.getExpectedFile()).toMatchObject({
		path: destination,
		size: Buffer.byteLength(atDestination),
	});
	expect(failures).toEqual([]);
	expect(atDestination).toContain('"text":"answer, pruned"');
	expect(atDestination).not.toContain('"text":"answer"');
	await manager.close();
});
