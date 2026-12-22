/**
 * A whole-id lookup reads, outside the role's own directory, only the files the store's id table names (spec R1).
 * A file with no id in its name in another project's directory is never read: not when it holds another session, and
 * not when it holds this one without an id row (an older build wrote it). The session is found where the table names
 * it, here a generated file named for another id whose header holds the id, which the lookup reads beside the other
 * files the table names. SQLite always; PostgreSQL, MySQL and Redis where `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name a server.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

const X = "01a1f800-3333-7000-8000-0000000000a1";
const Y = "02b2e900-4444-7000-8000-0000000000b2";
const W = "03c3fa00-5555-7000-8000-0000000000c3";

function sessionText(id: string, cwd: string): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, cwd, timestamp },
		{ type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "hi", timestamp: 1 } },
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
	it.skipIf(!backend.url)(`reads no unnamed file of another project's directory (${backend.kind})`, async () => {
		await using cleanup = new AsyncDisposableStack();
		const temp = cleanup.adopt(TempDir.createSync("@omp-id-lookup-elsewhere-"), dir => dir.removeSync());
		useAgentDir(cleanup, temp.join("agent"));
		const db = backend.kind === "redis" ? undefined : cleanup.use(await openLeaseDb(backend.kind, backend.url ?? ""));
		const client = backend.kind === "redis" ? new RedisClient(backend.url ?? "") : undefined;
		if (client) cleanup.defer(() => client.close());
		const prefix = `omp-id-lookup-elsewhere:${crypto.randomUUID()}:`;
		const open = async (): Promise<SessionStorage> =>
			db
				? await db.open({ claims: false, load: false })
				: await RedisSessionStorage.create({ client: client!, prefix });
		try {
			if (client) await RedisSessionStorage.enablePathIndex({ client, prefix });
			const writer = await open();
			const storage = await open();
			const cwd = temp.join("role");
			const localDir = computeDefaultSessionDir(cwd, storage);
			// Named for Y, holds X: the table names it for X.
			const found = path.join(getSessionsDir(), "--other--", `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
			// No id in its name, holds W: the table names it for W only.
			const holdsAnother = path.join(getSessionsDir(), "--third--", "current.jsonl");
			// No id in its name, holds X, with no row: an older build's.
			const olderBuild = path.join(getSessionsDir(), "--fourth--", "current.jsonl");
			await writer.writeText(found, sessionText(X, cwd));
			await writer.writeText(holdsAnother, sessionText(W, cwd));
			await writer.writeText(olderBuild, sessionText(X, cwd));
			await writer.drain();
			if (db) await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [olderBuild]);
			else {
				await client!.send("HDEL", [`${prefix}ids`, olderBuild]);
				await client!.send("ZREM", [`${prefix}id:${X}`, olderBuild]);
			}
			// As the CLI opens it: the launch loads the role's own directory.
			await storage.load?.({ dirs: [localDir] });
			const reads: string[] = [];
			const store = storage as unknown as Record<string, unknown>;
			for (const method of [
				"readTextSlices",
				"readStoredSlices",
				"readText",
				"readChunks",
				"readTextHeads",
				"readStoredHeads",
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
			const result = await resolveResumableSession(X, cwd, undefined, storage, { exactId: true, refresh: false });
			const read = [...new Set(reads)].map(file => path.relative(getSessionsDir(), file)).sort();
			console.log("ELSEWHERE", backend.kind, JSON.stringify({ found: result?.session.path === found, read }));
			expect(result?.session.path).toBe(found);
			expect(reads.filter(file => file === holdsAnother || file === olderBuild)).toEqual([]);
		} finally {
			if (client) {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
			}
		}
	});
}
