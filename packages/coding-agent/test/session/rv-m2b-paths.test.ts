/**
 * The scoped index: two more paths a role takes, on a SQL store that loaded nothing: the
 * `/resume` picker's listings (`SessionManager.list` for the folder, `SessionManager.listAll` for every project)
 * and `omp gc --blobs` (dry run), whose census must keep a blob that a session outside the role's directory
 * names. SQLite file through the configured-storage env this test sets to its own
 * DSN file.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBlobsDir, TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

const A = "01a1f800-0000-7000-8000-0000000000a1";
const B = "02b2e900-0000-7000-8000-0000000000c3";

function sessionText(id: string, cwd: string, reply: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{
			type: "message",
			id: `${id.slice(-3)}u`,
			parentId: null,
			timestamp,
			message: { role: "user", content: "hi", timestamp: 1 },
		},
		{
			type: "message",
			id: `${id.slice(-3)}a`,
			parentId: `${id.slice(-3)}u`,
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: reply }], timestamp: 2 },
		},
	];
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

describe("scoped index: picker and gc on a store that loaded nothing", () => {
	let cleanup: AsyncDisposableStack;
	let home: TempDir;
	const clients: SQL[] = [];
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		for (const key of ["OMP_SESSION_STORAGE", "OMP_SESSION_SQL_DSN_FILE"]) {
			const value = process.env[key];
			cleanup.defer(() => restoreEnvValue(key, value));
		}
		home = TempDir.createSync("@omp-rv-m2b-paths-");
		useAgentDir(cleanup, home.join("agent"));
	});
	afterEach(async () => {
		await cleanup.disposeAsync();
		for (const client of clients.splice(0)) await client.end().catch(() => {});
		home.removeSync();
	});

	it("lists the folder and every project, and gc keeps the blob a session outside the role's directory names", async () => {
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
		const kept = Buffer.from("kept blob bytes");
		const dropped = Buffer.from("unreferenced blob bytes");
		const keptHash = crypto.createHash("sha256").update(kept).digest("hex");
		const droppedHash = crypto.createHash("sha256").update(dropped).digest("hex");
		const blobs = getBlobsDir(home.join("agent"));
		fs.mkdirSync(blobs, { recursive: true });
		const old = new Date(Date.now() - 3_600_000);
		for (const [hash, bytes] of [
			[keptHash, kept],
			[droppedHash, dropped],
		] as const) {
			fs.writeFileSync(path.join(blobs, hash), bytes);
			fs.utimesSync(path.join(blobs, hash), old, old);
		}

		const writer = await open();
		const roleDir = SessionManager.getDefaultSessionDir(roleCwd, undefined, writer);
		const otherDir = SessionManager.getDefaultSessionDir(otherCwd, undefined, writer);
		const roleFile = path.join(roleDir, `2026-12-05T00-00-00-001Z_${A}.jsonl`);
		const otherFile = path.join(otherDir, `2026-12-05T00-00-00-002Z_${B}.jsonl`);
		await writer.writeText(roleFile, sessionText(A, roleCwd, "role reply"));
		await writer.writeText(otherFile, sessionText(B, otherCwd, `see blob:sha256:${keptHash}`));
		await writer.drain();

		const storage = await open();
		const folder = (await SessionManager.list(roleCwd, roleDir, storage)).map(session => session.path);
		const all = (await SessionManager.listAll(storage)).map(session => session.path).sort();

		const dsnFile = home.join("dsn");
		fs.writeFileSync(dsnFile, `sqlite://${db}\n`);
		process.env.OMP_SESSION_STORAGE = "sql";
		process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
		const gc = await runGcCommand({ flags: { blobs: true, apply: true, json: true, agentDir: home.join("agent") } });
		const report = {
			folder,
			all,
			gc: {
				referenced: gc.blobs?.referenced,
				candidates: gc.blobs?.candidates,
				wouldDelete: gc.blobs?.wouldDelete,
				errors: gc.blobs?.errors,
			},
		};
		console.log("PATHS", JSON.stringify(report));
		expect(folder).toEqual([roleFile]);
		expect(all).toEqual([roleFile, otherFile].sort());
		expect(gc.blobs?.wouldDelete).toBe(1);
		expect(gc.blobs?.deleted).toBe(1);
		expect(gc.blobs?.errors).toEqual([]);
		expect(fs.existsSync(path.join(blobs, keptHash))).toBe(true);
		expect(fs.existsSync(path.join(blobs, droppedHash))).toBe(false);
	});
});
