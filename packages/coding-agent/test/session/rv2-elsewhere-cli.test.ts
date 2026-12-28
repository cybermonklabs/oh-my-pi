/**
 * The scoped index: a whole-id lookup outside the role's own directory, through the CLI's own start:
 * `--resume <whole id>` and `--session-id <whole id>` (createSessionManager, as `omp` runs them), on a store whose
 * other project directories hold files the id table does not name. Outside the role's own directory the start may
 * read only the files the table names (R1), plus the heads a continuation search reads in the directory of the file
 * it opens (R4). Every read of a session's bytes and every load is recorded by path. SQLite always; PostgreSQL, MySQL
 * and Redis where the test URLs name a server. Redis takes no ownership lease, so its start resumes only with the
 * person's opt-in for the session it opens (`--allow-unleased-resume=<id>`); a start without it refuses
 * (`leaseless-by-id-open.test.ts`).
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

const X = "01a1f800-6666-7000-8000-0000000000a1";
const W = "03c3fa00-7777-7000-8000-0000000000c3";
const Y = "02b2e900-8888-7000-8000-0000000000b2";

function sessionText(id: string, cwd: string, marker: string): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, cwd, timestamp },
		{
			type: "message",
			id: `${marker}u`,
			parentId: null,
			timestamp,
			message: { role: "user", content: marker, timestamp: 1 },
		},
	]
		.map(line => JSON.stringify(line))
		.join("\n")}\n`;
}

const backends = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
] as const;

for (const backend of backends) {
	for (const flag of ["--resume", "--session-id"] as const)
		for (const withNamed of [true, false]) {
			const named = withNamed ? "with" : "without";
			it.skipIf(!backend.url)(
				`${flag} <whole id> reads only what the table names elsewhere, ${named} a file named for the id and no row (${backend.kind})`,
				async () => {
					await using cleanup = new AsyncDisposableStack();
					const temp = cleanup.adopt(TempDir.createSync("@omp-rv2-elsewhere-"), dir => dir.removeSync());
					const previousStorage = defaultSessionStorage();
					useAgentDir(cleanup, temp.join("agent"));
					const db =
						backend.kind === "redis"
							? undefined
							: cleanup.use(await openLeaseDb(backend.kind, backend.url ?? ""));
					const client = backend.kind === "redis" ? new RedisClient(backend.url ?? "") : undefined;
					if (client) cleanup.defer(() => client.close());
					const prefix = `omp-rv2-elsewhere:${crypto.randomUUID()}:`;
					const open = async (): Promise<SessionStorage> =>
						db
							? await db.open({ claims: false, load: false })
							: await RedisSessionStorage.create({ client: client!, prefix });
					let manager: SessionManager | undefined;
					try {
						if (client) await RedisSessionStorage.enablePathIndex({ client, prefix });
						const writer = await open();
						const cwd = temp.join("role");
						const otherCwd = temp.join("other");
						fs.mkdirSync(cwd, { recursive: true });
						fs.mkdirSync(otherCwd, { recursive: true });
						const root = getSessionsDir();
						const localDir = computeDefaultSessionDir(cwd, writer);
						// The table names it for X: named for Y, its header holds X.
						const found = path.join(root, "--other--", `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
						// No id in its name, holds W: the table names it for W only.
						const holdsAnother = path.join(root, "--third--", "current.jsonl");
						// No id in its name, holds X, with no row (an older build wrote it).
						const unnamedNoRow = path.join(root, "--fourth--", "current.jsonl");
						// Named for X, holds X, with no row.
						const namedNoRow = path.join(root, "--fifth--", `2026-12-05T00-00-00-002Z_${X}.jsonl`);
						// A session of the role's own directory, another id: a role-directory file named for another id.
						const ownOther = path.join(localDir, `2026-12-05T00-00-00-003Z_${W}.jsonl`);
						await writer.writeText(found, sessionText(X, otherCwd, "found"));
						await writer.writeText(holdsAnother, sessionText(W, otherCwd, "third"));
						await writer.writeText(unnamedNoRow, sessionText(X, otherCwd, "fourth"));
						if (withNamed) await writer.writeText(namedNoRow, sessionText(X, otherCwd, "fifth"));
						await writer.writeText(ownOther, sessionText(W, cwd, "own"));
						await writer.drain();
						for (const file of withNamed ? [unnamedNoRow, namedNoRow] : [unnamedNoRow]) {
							if (db) await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [file]);
							else {
								await client!.send("HDEL", [`${prefix}ids`, file]);
								await client!.send("ZREM", [`${prefix}id:${X}`, file]);
							}
						}
						const storage = await open();
						setDefaultSessionStorage(storage);
						const reads: string[] = [];
						const loads: string[] = [];
						const store = storage as unknown as Record<string, unknown>;
						for (const method of [
							"readTextSlices",
							"readStoredSlices",
							"readText",
							"readTextFrom",
							"readChunks",
							"readTextHeads",
							"readStoredHeads",
							"readTextRefreshing",
							"readChunksRefreshing",
							"scanLines",
						]) {
							const original = store[method];
							if (typeof original !== "function") continue;
							store[method] = function (this: unknown, ...args: unknown[]) {
								if (method === "readTextHeads" || method === "readStoredHeads") {
									for (const file of args[0] as string[]) reads.push(file);
								} else reads.push(String(args[0]));
								return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
							};
						}
						for (const method of ["refresh", "load"]) {
							const original = store[method];
							if (typeof original !== "function") continue;
							store[method] = function (this: unknown, ...args: unknown[]) {
								const scope = args[0] as { dirs?: string[]; paths?: string[] } | undefined;
								if (scope === undefined) loads.push(`${method}(every path)`);
								else {
									for (const dir of scope.dirs ?? [])
										loads.push(`${method} dir ${path.relative(root, dir) || "<sessions root>"}`);
									for (const file of scope.paths ?? [])
										loads.push(`${method} path ${path.relative(root, file)}`);
								}
								return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
							};
						}
						// On Redis the start resumes only with the opt-in for X: these rows are about what a start that
						// goes on reads, and the refusal without the opt-in is `leaseless-by-id-open.test.ts`'s.
						const optIn = backend.kind === "redis" ? [`--allow-unleased-resume=${X}`] : [];
						manager = await createSessionManager(
							parseArgs([flag, X, ...optIn]),
							cwd,
							Settings.isolated({ "marketplace.autoUpdate": "off" }),
						);
						const opened = manager?.getSessionFile();
						const read = [...new Set(reads)].map(file => path.relative(root, file)).sort();
						const outsideOwn = read.filter(
							file => !path.resolve(root, file).startsWith(`${path.resolve(localDir)}${path.sep}`),
						);
						console.log(
							"ELSEWHERE_CLI",
							backend.kind,
							flag,
							named,
							JSON.stringify({
								opened: opened && path.relative(root, opened),
								read,
								loads: [...new Set(loads)],
							}),
						);
						expect(opened).toBe(found);
						expect(manager?.getSessionId()).toBe(X);
						// Outside the role's own directory: the file the table names, and the continuation search's heads of
						// the later files of the directory of the file opened (`--other--`), nothing else.
						expect(outsideOwn.filter(file => !file.startsWith(`--other--${path.sep}`))).toEqual([]);
						expect(loads.filter(load => load.includes("every path") || load.includes("<sessions root>"))).toEqual(
							[],
						);
					} finally {
						await manager?.close().catch(() => undefined);
						setDefaultSessionStorage(previousStorage);
						if (client) {
							const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
							if (keys.length > 0) await client.send("DEL", keys);
						}
					}
				},
			);
		}
}
