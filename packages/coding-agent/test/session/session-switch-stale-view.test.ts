/**
 * A switch opens the file it names as stored, even when the store loaded that file's directory before another store
 * wrote the file: the switch reads the file by its key, never trusting the earlier load's "missing", and the next
 * write lands after the stored bytes. SQLite always; PostgreSQL (with and without its index on `path COLLATE "C"`),
 * MySQL and Redis where `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name a server.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { openLeaseDb } from "./sql-session-lease-fixture";

const Y = "02b2e900-5555-7000-8000-0000000000b2";

const backends = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "postgres-no-c", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
] as const;

function turn(manager: SessionManager, marker: string): void {
	manager.appendMessage({ role: "user", content: marker, timestamp: 1 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `${marker} reply` }],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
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
	});
}

for (const backend of backends) {
	for (const headerOnly of [true, false]) {
		it.skipIf(!backend.url)(
			`a switch opens a ${headerOnly ? "header-only " : ""}file another store wrote after the directory loaded (${backend.kind})`,
			async () => {
				const temp = TempDir.createSync("@omp-switch-stale-view-");
				const previousAgentDir = getAgentDir();
				setAgentDir(temp.join("agent"));
				const adapter = backend.kind === "postgres-no-c" ? "postgres" : backend.kind;
				const db = adapter === "redis" ? undefined : await openLeaseDb(adapter, backend.url ?? "");
				const client = adapter === "redis" ? new RedisClient(backend.url ?? "") : undefined;
				const prefix = `omp-switch-stale-view:${crypto.randomUUID()}:`;
				const open = async (): Promise<SessionStorage> =>
					db
						? await db.open({ claims: false, load: false })
						: await RedisSessionStorage.create({ client: client!, prefix });
				let manager: SessionManager | undefined;
				try {
					const writer = await open();
					if (backend.kind === "postgres-no-c") await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
					const storage = await open();
					const cwd = temp.join("role");
					fs.mkdirSync(cwd, { recursive: true });
					const roleDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
					// The launch loads its directory, then another process stores a session there.
					await storage.load?.({ dirs: [roleDir] });
					manager = SessionManager.create(cwd, roleDir, storage, { suppressBreadcrumb: true });
					turn(manager, "first");
					await manager.flush();
					const target = path.join(roleDir, `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
					const timestamp = "2026-12-05T00:00:00.000Z";
					const lines = [
						{ type: "session", version: 3, id: Y, cwd, timestamp },
						...(headerOnly
							? []
							: [
									{
										type: "message",
										id: "y1",
										parentId: null,
										timestamp,
										message: { role: "user", content: "stored y", timestamp: 1 },
									},
								]),
					];
					await writer.writeText(target, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
					await writer.drain();
					let error: unknown;
					try {
						await manager.setSessionFile(target);
						turn(manager, "after switch");
						await manager.flush();
					} catch (caught) {
						error = caught;
					}
					const reader = await open();
					const stored = (await reader.exists(target)) ? await reader.readText(target) : "";
					const report = {
						error: error === undefined ? undefined : String(error).slice(0, 200),
						id: manager.getSessionId(),
						keptStored: headerOnly || stored.includes("stored y"),
						landed: stored.includes("after switch reply"),
					};
					console.log("STALE_SWITCH", backend.kind, headerOnly, JSON.stringify(report));
					expect(report.error).toBeUndefined();
					expect(report.id).toBe(Y);
					expect(report.keptStored).toBe(true);
					expect(report.landed).toBe(true);
				} finally {
					await manager?.close().catch(() => undefined);
					if (db) await db[Symbol.asyncDispose]();
					if (client) {
						const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
						if (keys.length > 0) await client.send("DEL", keys);
						client.close();
					}
					setAgentDir(previousAgentDir);
					temp.removeSync();
				}
			},
		);
	}
}
