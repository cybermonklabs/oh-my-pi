/**
 * An id-table candidate under `<role session directory>/parent/Sub.jsonl` is found
 * by a prefix of X as it is by X itself. SQLite always; PostgreSQL with and without the C index, MariaDB and Redis
 * where `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway ones.
 *
 * A direct parent session and a newer nested subagent share an eight-character prefix, first in the role's
 * own directory, then in another project's directory. The id table names both, but the direct session wins within
 * either scope. The newer nested transcript would win if both groups were sorted together.
 */
import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";
const X = "01a1f800-1111-7000-8000-0000000000a1";
const configs = [
	{ name: "sqlite", kind: "sqlite" as const, url: "sqlite" },
	{ name: "postgres indexed", kind: "postgres" as const, url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{
		name: "postgres no C index",
		kind: "postgres" as const,
		url: process.env.OMP_TEST_SQL_POSTGRES_URL,
		noIndex: true,
	},
	{ name: "mariadb", kind: "mysql" as const, url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ name: "redis", kind: "redis" as const, url: process.env.OMP_TEST_REDIS_URL },
];
const h = (id: string, extra = {}) =>
	JSON.stringify({
		type: "session",
		version: 3,
		id,
		cwd: "/project",
		timestamp: "2026-12-05T00:00:00.000Z",
		...extra,
	}) + "\n";
const turn = (n: number) =>
	JSON.stringify({
		type: "message",
		id: "u" + n,
		parentId: n === 1 ? null : "u" + (n - 1),
		timestamp: `2026-12-05T00:00:0${n}.000Z`,
		message: { role: "user", content: "turn " + n, timestamp: n },
	}) + "\n";
async function fixture(
	c: (typeof configs)[number],
	run: (a: SessionStorage, b: SessionStorage, cwd: string) => Promise<void>,
) {
	const temp = TempDir.createSync("rv5-sol-");
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = c.kind === "redis" ? undefined : await openLeaseDb(c.kind, c.url!);
	const client = c.kind === "redis" ? new RedisClient(c.url!) : undefined;
	const prefix = `rv5-sol:${crypto.randomUUID()}:`;
	try {
		const open = () =>
			db ? db.open({ claims: false, load: false }) : RedisSessionStorage.create({ client: client!, prefix });
		const b = await open();
		if (c.noIndex) {
			await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_ids_cpath`);
			await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
		}
		const a: SessionStorage = await open();
		await run(a, b, temp.join("role"));
	} finally {
		if (db) await db[Symbol.asyncDispose]();
		if (client) {
			const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
			if (keys.length) await client.send("DEL", keys);
			client.close();
		}
	}
}
for (const c of configs) {
	it.skipIf(!c.url)(
		`an id table candidate under an artifacts directory is reachable by a prefix too: ${c.name}`,
		async () =>
			fixture(c, async (reader, writer, cwd) => {
				const file = computeDefaultSessionDir(cwd, reader) + "/parent/Sub.jsonl";
				await writer.writeText(file, h(X) + turn(1));
				await writer.drain();
				const rows = await reader.findPathsByIdPrefix?.(X.slice(0, 8));
				const whole = await resolveResumableSession(X, cwd, undefined, reader, { exactId: true });
				const prefix = await resolveResumableSession(X.slice(0, 8), cwd, undefined, reader);
				console.log(
					"NESTED_PREFIX",
					c.name,
					JSON.stringify({
						rows: rows?.map(r => r.path),
						whole: whole?.session.path,
						prefix: prefix?.session.path,
						file,
					}),
				);
				expect(prefix?.session.path).toBe(file);
			}),
	);

	for (const scope of ["local", "global"] as const) {
		it.skipIf(!c.url)(
			`a direct session wins over a newer nested subagent with the same prefix in ${scope} scope: ${c.name}`,
			async () =>
				fixture(c, async (reader, writer, cwd) => {
					const ownerCwd = scope === "local" ? cwd : `${cwd}-other`;
					const dir = computeDefaultSessionDir(ownerCwd, reader);
					const parent = `${dir}/2026-12-05T00-00-00-001Z_${X}.jsonl`;
					const child = `${parent.slice(0, -".jsonl".length)}/Sub.jsonl`;
					const childId = "01a1f800-2222-7000-8000-0000000000b2";
					const prefix = X.slice(0, 8);
					await writer.writeText(parent, h(X, { cwd: ownerCwd }) + turn(1));
					await writer.writeText(
						child,
						h(childId, {
							cwd: ownerCwd,
							parentSession: parent,
							timestamp: "2026-12-05T00:00:01.000Z",
						}) +
							turn(1) +
							turn(2),
					);
					await writer.drain();
					// Both are real candidates, with the nested one newer: grouping, not listing order, picks the parent.
					const rows = await reader.findPathsByIdPrefix?.(prefix);
					expect(rows?.map(row => row.path).sort()).toEqual([parent, child].sort());
					expect(reader.statSync(child).mtimeMs).toBeGreaterThan(reader.statSync(parent).mtimeMs);
					const found = await resolveResumableSession(prefix, cwd, undefined, reader);
					expect({ path: found?.session.path, id: found?.session.id, scope: found?.scope }).toEqual({
						path: parent,
						id: X,
						scope,
					});
				}),
		);
	}

	for (const scope of ["local", "global"] as const) {
		it.skipIf(!c.url)(
			`an exact noncanonical header id beats a newer longer id in ${scope} scope: ${c.name}`,
			async () =>
				fixture(c, async (reader, writer, cwd) => {
					const owner = scope === "local" ? cwd : `${cwd}-elsewhere`;
					const dir = computeDefaultSessionDir(owner, reader);
					const exact = `${dir}/exact.jsonl`;
					const longer = `${dir}/longer.jsonl`;
					const key = X.slice(0, 8);
					await writer.writeText(exact, h(key, { cwd: owner }) + turn(1));
					await writer.writeText(longer, h(X, { cwd: owner }) + turn(1) + turn(2));
					await writer.drain();
					const result = await resolveResumableSession(key, cwd, undefined, reader);
					expect({ path: result?.session.path, id: result?.session.id, scope: result?.scope }).toEqual({
						path: exact,
						id: key,
						scope,
					});
				}),
		);
	}
}
