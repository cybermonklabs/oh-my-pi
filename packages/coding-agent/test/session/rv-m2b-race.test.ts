/**
 * The scoped index, the claim race of `--session-id` in the role's own directory: another
 * launch stores the session under the id, named for it in the role's own directory, after this launch's first
 * lookup found none and before the check made once it holds the id. The launch resumes that session and writes
 * no second one. SQLite file, a claimless store.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

const X = "01a1f800-0000-7000-8000-0000000000a1";

function sessionText(id: string, cwd: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{ type: "message", id: "r1u", parentId: null, timestamp, message: { role: "user", content: "hi", timestamp: 1 } },
		{
			type: "message",
			id: "r1a",
			parentId: "r1u",
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
		},
	];
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

describe("scoped index: --session-id claim race in the role's own directory", () => {
	let cleanup: AsyncDisposableStack;
	let home: TempDir;
	let previous: SessionStorage;
	const clients: SQL[] = [];
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		home = TempDir.createSync("@omp-rv-m2b-race-");
		useAgentDir(cleanup, home.join("agent"));
		previous = defaultSessionStorage();
	});
	afterEach(async () => {
		setDefaultSessionStorage(previous);
		await cleanup.disposeAsync();
		for (const client of clients.splice(0)) await client.end().catch(() => {});
		home.removeSync();
	});

	it("resumes the session stored between the lookup and the claim, and writes no second one", async () => {
		const db = home.join("sessions.db");
		const open = async (): Promise<SqlSessionStorage> => {
			const client = openTestSqlClient(`sqlite://${db}`);
			clients.push(client);
			await client.unsafe("PRAGMA busy_timeout = 5000");
			return SqlSessionStorage.create({ client });
		};
		const storage = await open();
		const writer = await open();
		setDefaultSessionStorage(storage);
		const roleCwd = home.join("role-project");
		fs.mkdirSync(roleCwd, { recursive: true });
		const roleDir = SessionManager.getDefaultSessionDir(roleCwd, undefined, storage);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
		const create = SessionManager.createWithSessionId.bind(SessionManager);
		let stored: string | undefined;
		const between = spyOn(SessionManager, "createWithSessionId").mockImplementation(async (...args) => {
			stored = path.join(roleDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
			await writer.writeText(stored, sessionText(X, roleCwd));
			await writer.drain();
			return await create(...args);
		});
		let manager: SessionManager | undefined;
		try {
			manager = await createSessionManager(parseArgs(["--session-id", X]), roleCwd, settings);
			const checker = await open();
			await checker.refresh();
			const underId = checker.listFilesSync(roleDir, "*.jsonl").filter(file => file.endsWith(`_${X}.jsonl`));
			console.log("RACE", JSON.stringify({ stored, opened: manager?.getSessionFile(), underId }));
			expect(manager?.getSessionFile()).toBe(stored);
			expect(manager?.getEntries().map(entry => entry.id)).toEqual(["r1u", "r1a"]);
			// Changed (type only, for `bun check`): `underId` is `string[]`; an unset `stored` still fails the comparison.
			expect(underId).toEqual([stored as string]);
		} finally {
			between.mockRestore();
			await manager?.close();
		}
	});
});
