/**
 * `--resume <prefix of a canonical id>`, where the file named for that id in another project's directory was replaced
 * (it now holds another session) and a sibling copy continues the session it was named for. The answers differ:
 *
 * - A lookup that loads every session finds the replaced file by its name and opens the copy that
 *   continues it.
 * - The id-table lookup reads the table by a range of its index for the prefix and loads no list of every
 *   session. The table names no file of that directory for the prefix: the replaced file's row names the session it
 *   holds, and the copy's names its own id. So nothing opens.
 *
 * The test prints its answer as `REPLACED_PREFIX`; the expectations pin the id-table lookup's answer.
 * SQLite file, no server.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveResumeTarget } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

/** The id the replaced file is named for, and the key's prefix. */
const X = "0a1b2c3d-0000-7000-8000-0000000000a1";
/** The session the replaced file holds now. */
const Y = "0e2f3a4b-0000-7000-8000-0000000000b2";
/** The copy that continues X. */
const W = "0c5d6e7f-0000-7000-8000-0000000000c3";

function sessionText(id: string, cwd: string, continuationOf?: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp, ...(continuationOf ? { continuationOf } : {}) },
		{
			type: "message",
			id: `${id.slice(-4)}u`,
			parentId: null,
			timestamp,
			message: { role: "user", content: "hi", timestamp: 1 },
		},
		{
			type: "message",
			id: `${id.slice(-4)}a`,
			parentId: `${id.slice(-4)}u`,
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
		},
	];
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

describe("--resume by an id prefix, with a replaced file in another project's directory", () => {
	let cleanup: AsyncDisposableStack;
	const clients: SQL[] = [];
	let home: TempDir;
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		home = TempDir.createSync("@omp-id-prefix-replaced-");
		useAgentDir(cleanup, home.join("agent"));
	});
	afterEach(async () => {
		await cleanup.disposeAsync();
		for (const client of clients.splice(0)) await client.end().catch(() => undefined);
		home.removeSync();
	});

	it("does not follow a replaced cross-project file to its continuation", async () => {
		const db = home.join("sessions.db");
		const open = async (): Promise<SqlSessionStorage> => {
			const client = openTestSqlClient(`sqlite://${db}`);
			clients.push(client);
			return await SqlSessionStorage.create({ client });
		};
		const roleCwd = home.join("role-project");
		const otherCwd = home.join("other-project");
		fs.mkdirSync(roleCwd, { recursive: true });
		fs.mkdirSync(otherCwd, { recursive: true });
		const writer = await open();
		const roleDir = SessionManager.getDefaultSessionDir(roleCwd, undefined, writer);
		const otherDir = SessionManager.getDefaultSessionDir(otherCwd, undefined, writer);
		const replaced = path.join(otherDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
		const copy = path.join(otherDir, `2026-12-05T00-00-00-005Z_${W}.jsonl`);
		await writer.writeText(replaced, sessionText(Y, otherCwd));
		await writer.writeText(copy, sessionText(W, otherCwd, X));
		await writer.drain();

		// As the CLI opens it: the launch loads the role's own session directory.
		const storage = await open();
		await storage.refresh({ dirs: [roleDir] });
		setDefaultSessionStorage(storage);
		const refresh = spyOn(storage, "refresh");
		const target = await resolveResumeTarget(X.slice(0, 8), roleCwd);
		const whole = refresh.mock.calls.filter(([scope]) => scope === undefined).length;
		refresh.mockRestore();
		const answer = !target ? "not found" : target.session.path === copy ? "opens the copy" : target.session.path;
		console.log("REPLACED_PREFIX", JSON.stringify({ answer, whole }));
		expect(answer).toBe("not found");
		expect(whole).toBe(0);
	});
});
