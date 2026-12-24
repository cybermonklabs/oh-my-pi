import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerRestoreTranscript } from "@oh-my-pi/pi-coding-agent/registry/persisted-scan";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

it("registers a restore journal whose key the indexed store has not loaded without a synchronous call on that key", async () => {
	// The roster scan loads a directory before its synchronous calls; a restore registration reads one journal
	// by its key. If this regresses, the metadata read's stat is refused with SessionIndexScopeError, which that
	// read swallows, and the parked ref has no last activity.
	using dir = TempDir.createSync("@omp-restore-unloaded-key-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const child = path.join(root.slice(0, -".jsonl".length), "Worker.jsonl");
	const timestamp = "2026-12-24T00:00:00.000Z";
	const header = (id: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd });
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp,
		systemPrompt: ["Finish the work."],
		task: "Finish the work.",
		tools: ["read"],
	});
	const rootId = crypto.randomUUID();
	const client = new SQL("sqlite::memory:");
	try {
		const writer = await SqlSessionStorage.create({ client });
		await writer.writeText(root, `${header(rootId)}\n`);
		await writer.writeText(child, `${header(crypto.randomUUID())}\n${init}\n`);
		await writer.drain();
		// Another process's view of the same store: it holds the journal by a key it has not loaded.
		const storage = await SqlSessionStorage.create({ client });
		expect(storage.isLoaded(child)).toBe(false);
		expect(() => storage.statSync(child)).toThrow(SessionIndexScopeError);
		const refused: string[] = [];
		for (const method of ["statSync", "existsSync"] as const) {
			const original = storage[method].bind(storage) as (file: string) => unknown;
			spyOn(storage, method).mockImplementation(((file: string) => {
				try {
					return original(file);
				} catch (error) {
					if (error instanceof SessionIndexScopeError) refused.push(`${method} ${file}`);
					throw error;
				}
			}) as never);
		}

		const ref = await registerRestoreTranscript(
			new AgentRegistry(),
			{ id: "Worker", parentId: MAIN_AGENT_ID, sessionFile: child },
			root,
			storage,
			() => readSessionHeaderId(root, storage),
		);

		expect(refused).toEqual([]);
		expect(ref).toMatchObject({
			id: "Worker",
			status: "parked",
			sessionFile: child,
			history: { rootSessionId: rootId },
		});
		expect(ref?.lastActivity).toBeNumber();
	} finally {
		await client.end();
	}
});
