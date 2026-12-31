/**
 * The scoped index: what a session sees when it writes a new file in a directory the
 * SQL store has not loaded: the persistence error the agent and the user hear, flush() and close(), and the
 * bytes stored after each. SQLite files, no server.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

const X = "01a1f800-0000-7000-8000-0000000000a1";

function sessionText(id: string, cwd: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{ type: "message", id: "s0u", parentId: null, timestamp, message: { role: "user", content: "hi", timestamp: 1 } },
		{
			type: "message",
			id: "s0a",
			parentId: "s0u",
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: "s0" }], timestamp: 2 },
		},
	];
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

function assistant(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "m",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

async function settle(run: () => Promise<unknown>): Promise<string | null> {
	try {
		await run();
		return null;
	} catch (error) {
		return String(error).slice(0, 120);
	}
}

describe("scoped index: a new file in a directory the store has not loaded", () => {
	let dir: TempDir;
	let db: string;
	const clients: SQL[] = [];
	const roleDir = path.resolve("/sessions/--role-project--");
	const otherDir = path.resolve("/sessions/--other-project--");

	async function open(): Promise<SqlSessionStorage> {
		const client = openTestSqlClient(`sqlite://${db}`);
		clients.push(client);
		await client.unsafe("PRAGMA busy_timeout = 5000");
		return SqlSessionStorage.create({ client });
	}
	async function storedText(file: string): Promise<string | null> {
		const checker = await open();
		return (await checker.exists(file)) ? await checker.readText(file) : null;
	}

	beforeEach(() => {
		dir = TempDir.createSync("@omp-rv-m2b2-");
		db = dir.join("sessions.db");
	});
	afterEach(async () => {
		for (const client of clients.splice(0)) await client.end().catch(() => {});
		dir.removeSync();
	});

	it("a branch of a session opened from another project's directory", async () => {
		const otherCwd = dir.join("other-project");
		fs.mkdirSync(otherCwd, { recursive: true });
		const file = path.join(otherDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
		const writer = await open();
		await writer.writeText(file, sessionText(X, otherCwd));
		await writer.drain();

		const storage = await open();
		await storage.refresh({ dirs: [roleDir] });
		const manager = await SessionManager.open(file, undefined, storage);
		const errors: string[] = [];
		manager.onPersistenceError(error => errors.push(String(error).slice(0, 120)));
		manager.appendMessage({ role: "user", content: "again", timestamp: Date.now() });
		manager.appendMessage(assistant("resumed turn"));
		const resumedFlush = await settle(() => manager.flush());
		const branched = manager.createBranchedSession(manager.getLeafId()!)!;
		const afterBranch = await storedText(branched);
		manager.appendMessage({ role: "user", content: "on the branch", timestamp: Date.now() });
		manager.appendMessage(assistant("branch turn one"));
		const flush1 = await settle(() => manager.flush());
		const afterFlush1 = await storedText(branched);
		manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
		manager.appendMessage(assistant("branch turn two"));
		const flush2 = await settle(() => manager.flush());
		const afterFlush2 = await storedText(branched);
		const closed = await settle(() => manager.close());
		await storage.drain().catch(() => {});
		const afterClose = await storedText(branched);
		const report = {
			resumedFlush,
			errors,
			flush1,
			flush2,
			closed,
			afterBranch: afterBranch === null ? null : afterBranch.split("\n").length,
			afterFlush1: afterFlush1?.includes("branch turn one") ?? null,
			afterFlush2: afterFlush2?.includes("branch turn two") ?? null,
			afterClose: afterClose?.includes("branch turn two") ?? null,
		};
		console.log("BRANCH2", JSON.stringify(report));
		expect(report.errors).toEqual([]);
		expect(report.flush1).toBeNull();
		expect(report.afterFlush1).toBe(true);
		expect(report.flush2).toBeNull();
		expect(report.closed).toBeNull();
		expect(report.afterFlush2).toBe(true);
		expect(report.afterClose).toBe(true);
	});

	it("a new session in a directory the launch did not load", async () => {
		const cwd = dir.join("repo");
		fs.mkdirSync(cwd, { recursive: true });
		const storage = await open();
		await storage.refresh({ dirs: [roleDir] });
		const manager = SessionManager.create(cwd, path.resolve("/security/project-key/sessions"), storage);
		const errors: string[] = [];
		manager.onPersistenceError(error => errors.push(String(error).slice(0, 120)));
		manager.appendMessage({ role: "user", content: "scan", timestamp: Date.now() });
		manager.appendMessage(assistant("scan turn one"));
		const sessionFile = manager.getSessionFile()!;
		const flush1 = await settle(() => manager.flush());
		const afterFlush1 = await storedText(sessionFile);
		manager.appendMessage({ role: "user", content: "more", timestamp: Date.now() });
		manager.appendMessage(assistant("scan turn two"));
		const flush2 = await settle(() => manager.flush());
		const afterFlush2 = await storedText(sessionFile);
		const closed = await settle(() => manager.close());
		await storage.drain().catch(() => {});
		const afterClose = await storedText(sessionFile);
		const report = {
			errors,
			flush1,
			flush2,
			closed,
			afterFlush1: afterFlush1?.includes("scan turn one") ?? null,
			afterFlush2: afterFlush2?.includes("scan turn two") ?? null,
			afterClose: afterClose?.includes("scan turn two") ?? null,
		};
		console.log("NEWDIR2", JSON.stringify(report));
		expect(report.errors).toEqual([]);
		expect(report.flush1).toBeNull();
		expect(report.afterFlush1).toBe(true);
		expect(report.flush2).toBeNull();
		expect(report.closed).toBeNull();
		expect(report.afterFlush2).toBe(true);
		expect(report.afterClose).toBe(true);
	});
});
