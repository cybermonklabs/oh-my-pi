/**
 * The scoped index: SQL store paths outside the loaded directory, on SQLite files, no server.
 * Each store is opened the way the CLI opens it: it loads no row when it opens, and the launch loads the
 * role's own session directory (`createSessionManager`); on a build whose `refresh(scope)` ignores its
 * argument, that refresh loads every row instead.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

const X = "01a1f800-0000-7000-8000-0000000000a1";

function sessionText(id: string, cwd: string, marker: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{
			type: "message",
			id: `${marker}u`,
			parentId: null,
			timestamp,
			message: { role: "user", content: "hi", timestamp: 1 },
		},
		{
			type: "message",
			id: `${marker}a`,
			parentId: `${marker}u`,
			timestamp,
			message: {
				role: "assistant",
				content: [{ type: "text", text: marker }],
				provider: "anthropic",
				model: "m",
				api: "anthropic-messages",
				stopReason: "stop",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: 2,
			},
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

describe("scoped index: SQL store paths outside the loaded directory", () => {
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

	/** A store as the CLI holds it after `createSessionManager` loaded the role's own session directory. */
	async function launchStore(): Promise<SqlSessionStorage> {
		const storage = await open();
		await storage.refresh({ dirs: [roleDir] });
		return storage;
	}

	async function storeFile(file: string, text: string): Promise<void> {
		const writer = await open();
		await writer.writeText(file, text);
		await writer.drain();
	}

	beforeEach(() => {
		dir = TempDir.createSync("@omp-rv-m2b-");
		db = dir.join("sessions.db");
	});
	afterEach(async () => {
		for (const client of clients.splice(0)) await client.end().catch(() => {});
		dir.removeSync();
	});

	it("stores a branch of a session resumed from another project's directory", async () => {
		const otherCwd = dir.join("other-project");
		fs.mkdirSync(otherCwd, { recursive: true });
		const file = path.join(otherDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
		await storeFile(file, sessionText(X, otherCwd, "s0"));

		const storage = await launchStore();
		// As openResumeTarget opens a whole-id match with no --session-dir: the manager's directory is the file's.
		const manager = await SessionManager.open(file, undefined, storage);
		manager.appendMessage({ role: "user", content: "again", timestamp: Date.now() });
		manager.appendMessage(assistant("resumed turn"));
		await manager.flush();
		const leaf = manager.getLeafId();
		if (!leaf) throw new Error("no leaf");
		const branched = manager.createBranchedSession(leaf);
		manager.appendMessage({ role: "user", content: "on the branch", timestamp: Date.now() });
		manager.appendMessage(assistant("branch turn"));
		let flushError: unknown;
		try {
			await manager.flush();
		} catch (error) {
			flushError = error;
		}
		await manager.close().catch(() => {});
		await storage.drain().catch(() => {});

		const checker = await open();
		const stored = branched ? await checker.exists(branched) : false;
		console.log("BRANCH", JSON.stringify({ branched, stored, flushError: flushError ? String(flushError) : null }));
		expect(path.dirname(branched ?? "")).toBe(otherDir);
		expect(flushError).toBeUndefined();
		expect(stored).toBe(true);
		expect(await checker.readText(branched!)).toContain("branch turn");
	});

	it("stores a new session a caller creates in a directory the launch did not load", async () => {
		// As the security coordinator does: SessionManager.create(cwd, <store.projectDirectory>/sessions).
		const scanDir = path.resolve("/security/project-key/sessions");
		const cwd = dir.join("repo");
		fs.mkdirSync(cwd, { recursive: true });
		const storage = await launchStore();
		const manager = SessionManager.create(cwd, scanDir, storage);
		manager.appendMessage({ role: "user", content: "scan", timestamp: Date.now() });
		manager.appendMessage(assistant("scan turn"));
		let flushError: unknown;
		try {
			await manager.flush();
		} catch (error) {
			flushError = error;
		}
		const sessionFile = manager.getSessionFile();
		await manager.close().catch(() => {});
		await storage.drain().catch(() => {});

		const checker = await open();
		const stored = sessionFile ? await checker.exists(sessionFile) : false;
		console.log(
			"NEWDIR",
			JSON.stringify({ sessionFile, stored, flushError: flushError ? String(flushError) : null }),
		);
		expect(flushError).toBeUndefined();
		expect(stored).toBe(true);
	});

	it("resumes the role directory's file named for the id before its current.jsonl (R1's order)", async () => {
		const roleCwd = dir.join("role-project");
		fs.mkdirSync(roleCwd, { recursive: true });
		const named = path.join(roleDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
		const current = path.join(roleDir, "current.jsonl");
		await storeFile(named, sessionText(X, roleCwd, "nm"));
		await storeFile(current, sessionText(X, roleCwd, "cu"));
		// The named file was written by a build that kept no id rows (on such a build the table may not exist).
		const raw = openTestSqlClient(`sqlite://${db}`);
		clients.push(raw);
		await raw.unsafe("DELETE FROM omp_session_files_ids WHERE path = ?", [named]).catch(() => undefined);

		const storage = await launchStore();
		const match = await resolveResumableSession(X, roleCwd, roleDir, storage, { exactId: true, refresh: false });
		console.log("ORDER", JSON.stringify({ opened: match?.session.path, named, current }));
		expect(match?.session.path).toBe(named);
	});
});
