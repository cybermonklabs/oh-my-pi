/**
 * The scoped index: `--resume <prefix of a canonical session id>` of a session stored in
 * another project's directory. R1: "A lookup by a prefix of a canonical session id reads the table by a range of
 * its index"; docs/session.md names only "an interactive `--resume` whose key is no id prefix" among
 * the callers that load every row. SQLite file, no server.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

const X = "01a1f800-0000-7000-8000-0000000000a1";

function sessionText(id: string, cwd: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{ type: "message", id: "p1u", parentId: null, timestamp, message: { role: "user", content: "hi", timestamp: 1 } },
		{
			type: "message",
			id: "p1a",
			parentId: "p1u",
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
		},
	];
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

describe("scoped index: --resume by an id prefix", () => {
	let cleanup: AsyncDisposableStack;
	let home: TempDir;
	const clients: SQL[] = [];
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		home = TempDir.createSync("@omp-rv-m2b-prefix-");
		useAgentDir(cleanup, home.join("agent"));
	});
	afterEach(async () => {
		await cleanup.disposeAsync();
		for (const client of clients.splice(0)) await client.end().catch(() => {});
		home.removeSync();
	});

	it("finds a session of another project's directory by an id prefix through the id table, with no load of every row", async () => {
		const db = home.join("sessions.db");
		const open = async (): Promise<SqlSessionStorage> => {
			const client = openTestSqlClient(`sqlite://${db}`);
			clients.push(client);
			return SqlSessionStorage.create({ client });
		};
		const roleCwd = home.join("role-project");
		const otherCwd = home.join("other-project");
		fs.mkdirSync(roleCwd, { recursive: true });
		fs.mkdirSync(otherCwd, { recursive: true });
		const writer = await open();
		const otherDir = SessionManager.getDefaultSessionDir(otherCwd, undefined, writer);
		const stored = path.join(otherDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
		await writer.writeText(stored, sessionText(X, otherCwd));
		await writer.drain();

		const storage = await open();
		const roleDir = SessionManager.getDefaultSessionDir(roleCwd, undefined, storage);
		await storage.refresh({ dirs: [roleDir] });
		const refresh = spyOn(storage, "refresh");
		const load = spyOn(storage, "load");
		const prefix = spyOn(storage, "findPathsByIdPrefix");
		const match = await resolveResumableSession(X.slice(0, 8), roleCwd, undefined, storage, { refresh: false });
		const whole = [
			...refresh.mock.calls.filter(([scope]) => scope === undefined).map(() => "refresh()"),
			...load.mock.calls
				.filter(([scope]) => scope?.dirs?.some(dir => path.resolve(dir) === path.resolve(getSessionsDir())))
				.map(() => "load(sessions root)"),
		];
		console.log(
			"PREFIX",
			JSON.stringify({ opened: match?.session.path, whole, idPrefixReads: prefix.mock.calls.length }),
		);
		expect(match?.session.path).toBe(stored);
		expect(whole).toEqual([]);
		expect(prefix.mock.calls.length).toBeGreaterThan(0);
	});
});
