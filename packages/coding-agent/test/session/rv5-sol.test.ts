import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	resolveResumableSession,
	findSessionContinuation,
	findRecentSessionContinuation,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { type SessionStorage, storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";
const X = "01a1f800-1111-7000-8000-0000000000a1",
	Y = "02b2e900-2222-7000-8000-0000000000b2",
	Z = "03c3f000-3333-7000-8000-0000000000c3";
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
/** A client wrapper that records in `sent` each statement a store sends, in a transaction or not. */
function recording(sent: string[]): (client: SqlSessionStorageClient) => SqlSessionStorageClient {
	const tx = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			sent.push(query);
			return executor.unsafe(query, values);
		},
	});
	return client => ({
		options: client.options,
		unsafe: (query, values) => tx(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(tx(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, tx),
	});
}
/** Two stores on one fixture database or Redis prefix; `wrap`, on SQL, wraps the clients of those two. */
async function fixture(
	c: (typeof configs)[number],
	run: (a: SessionStorage, b: SessionStorage, cwd: string) => Promise<void>,
	wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient,
) {
	await using cleanup = new AsyncDisposableStack();
	const temp = cleanup.adopt(TempDir.createSync("@rv5-sol-"), dir => dir.remove());
	useAgentDir(cleanup, temp.join("agent"));
	const db = c.kind === "redis" ? undefined : cleanup.use(await openLeaseDb(c.kind, c.url!));
	const client = c.kind === "redis" ? new RedisClient(c.url!) : undefined;
	const prefix = `rv5-sol:${crypto.randomUUID()}:`;
	if (client) {
		cleanup.defer(async () => {
			try {
				const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
				if (keys.length) await client.send("DEL", keys);
			} finally {
				client.close();
			}
		});
		await RedisSessionStorage.enablePathIndex({ client, prefix });
	}
	const open = async (wrapClient?: typeof wrap) => {
		if (db) return db.open({ claims: false, wrap: wrapClient });
		const storage = await RedisSessionStorage.create({ client: client!, prefix });
		await storage.refresh();
		return storage;
	};
	if (c.noIndex && db) {
		// The first store creates the tables; both test stores must observe the missing index at open.
		await (await open()).drain();
		await db.sql(`DROP INDEX ${`${db.table}_ids_cpath`.slice(0, 63)}`);
	}
	const a = await open(wrap);
	const b = await open(wrap);
	await run(a, b, temp.join("role"));
}
for (const c of configs) {
	it.skipIf(!c.url)(`a fresh whole-id lookup requires the actual first header line: ${c.name}`, async () =>
		fixture(c, async (reader, writer, cwd) => {
			const dir = computeDefaultSessionDir(cwd, reader);
			const results: Array<{ name: string; first: unknown; row: boolean | undefined; found: string | undefined }> =
				[];
			const bodies = [
				["bad first line", "not-json\n" + h(X)],
				["trailing comma", h(X).trimEnd().slice(0, -1) + ",}\n"],
				["nested properties", JSON.stringify({ meta: { type: "session", id: X }, type: "other", id: Y }) + "\n"],
			];
			for (let n = 0; n < bodies.length; n++) {
				const [name, body] = bodies[n];
				const file = `${dir}/2026-12-05T00-00-00-00${n}Z_${X}.jsonl`;
				await writer.writeText(file, body + turn(1));
				await writer.drain();
				const actual = await writer.readText(file);
				let first: unknown;
				try {
					first = JSON.parse(actual.split("\n")[0]);
				} catch {
					first = "invalid JSON";
				}
				const rows = (await reader.findPathsById?.(X))?.map(r => r.path);
				const found = await resolveResumableSession(X, cwd, undefined, reader, { exactId: true });
				results.push({ name, first, row: rows?.includes(file), found: found?.session.id });
				await writer.unlink(file);
				await writer.drain();
			}
			console.log("STRICT_HEADER", c.name, JSON.stringify(results));
			expect(results.map(r => r.found)).toEqual([undefined, undefined, undefined]);
		}),
	);
	it.skipIf(!c.url)(`recent continuation links must occur in the actual stored header: ${c.name}`, async () =>
		fixture(c, async (reader, writer, cwd) => {
			const dir = computeDefaultSessionDir(cwd, reader),
				base = `${dir}/2026-12-05T00-00-00-001Z_${X}.jsonl`,
				later = `${dir}/2026-12-05T00-00-01-001Z_${Y}.jsonl`;
			await reader.writeText(base, h(X) + turn(1));
			await reader.drain();
			const invalid = h(Y, { continuationOf: X }).trimEnd().slice(0, -1) + ",}\n";
			await writer.writeText(later, invalid + turn(1) + turn(2));
			await writer.drain();
			const found = await findSessionContinuation(base, reader);
			const recent = await findRecentSessionContinuation(base, reader);
			console.log(
				"STRICT_LINK",
				c.name,
				JSON.stringify({
					row: await reader.findPathsById?.(Y),
					stored: (await writer.readText(later)).split("\n")[0],
					found: found?.session.id,
					recent: recent?.session.id,
				}),
			);
			expect({ found: found?.session.id, recent: recent?.session.id }).toEqual({
				found: undefined,
				recent: undefined,
			});
		}),
	);
	// Redis keeps no id rows.
	it.skipIf(!c.url || c.kind === "redis")(
		`raw UTF-16 input agrees with each stored body's id through writes moves and deletes: ${c.name}`,
		async () =>
			fixture(c, async (reader, writer, cwd) => {
				const dir = computeDefaultSessionDir(cwd, reader);
				const problems: unknown[] = [];
				const bodies = [
					h(X),
					'{"type":"session","id":"a' + String.fromCharCode(0xd800) + 'b"}\n',
					'{"type":"session","id":"a' + String.fromCharCode(0xdc00) + 'b"}\n',
					'{"type":"session","id":"a' + String.fromCharCode(0xd800, 0xdc00) + 'b"}\n',
					'{"type":"session","id":"a\\ud800b"}\n',
					'{"type":"title","title":"' + String.fromCharCode(0xd800) + '"}\n' + h(Y),
					h(Z, { padding: "x".repeat(65000) + String.fromCharCode(0xd800) }),
				];
				for (let n = 0; n < bodies.length; n++)
					for (const way of ["full", "staged", "append"]) {
						const p = `${dir}/${n}-${way}.jsonl`,
							q = p + ".moved";
						const body = bodies[n];
						if (way === "full") await writer.writeText(p, body);
						if (way === "staged") await writer.writeLinesAtomic!(p, [body]);
						if (way === "append") {
							const w = writer.openWriter(p);
							try {
								await w.append(body.slice(0, -1));
								await w.append("\n");
							} finally {
								await w.close();
							}
						}
						await writer.drain();
						const actual = await writer.readText(p);
						const expected = storedSessionId(actual);
						if (expected && !((await reader.findPathsById!(expected)) ?? []).some(r => r.path === p))
							problems.push({ n, way, at: "write", expected });
						await reader.refresh?.();
						await reader.rename(p, q);
						await reader.drain();
						if (expected && !((await writer.findPathsById!(expected)) ?? []).some(r => r.path === q))
							problems.push({ n, way, at: "move", expected });
						await reader.unlink(q);
						await reader.drain();
						if (expected && ((await writer.findPathsById!(expected)) ?? []).some(r => r.path === q))
							problems.push({ n, way, at: "delete", expected });
					}
				console.log("WRITE_BYTES", c.name, JSON.stringify({ bodies: bodies.length, ways: 3, problems }));
				expect(problems).toEqual([]);
			}),
	);
	it.skipIf(!c.url)(`both continuation searches ignore equal-stat cached links: ${c.name}`, async () =>
		fixture(c, async (reader, writer, cwd) => {
			const now = Date.now;
			let clock = now() + 10000;
			const results: unknown[] = [];
			try {
				for (const [mode, from, to] of [
					["starts", Z, X],
					["stops", X, Z],
				]) {
					clock += 1000;
					const dir = computeDefaultSessionDir(cwd, reader) + "/" + mode;
					const base = `${dir}/2026-12-05T00-00-00-001Z_${X}.jsonl`,
						later = `${dir}/2026-12-05T00-00-01-001Z_${Y}.jsonl`;
					await reader.writeText(base, h(X) + turn(1));
					await reader.drain();
					const put = async (s: SessionStorage, link: string) => {
						Date.now = () => clock;
						try {
							await s.writeText(later, h(Y, { continuationOf: link }) + turn(1) + turn(2));
							await s.drain();
						} finally {
							Date.now = now;
						}
					};
					const read = async () => [
						(await findSessionContinuation(base, reader))?.session.id,
						(await findRecentSessionContinuation(base, reader))?.session.id,
					];
					await put(reader, from);
					const before = await read();
					const stat = reader.statSync(later);
					await put(writer, to);
					await reader.refresh?.();
					const afterStat = reader.statSync(later);
					expect([afterStat.size, afterStat.mtimeMs]).toEqual([stat.size, stat.mtimeMs]);
					results.push({ mode, before, after: await read() });
					// Both modes store session X. A lookup weighs every stored copy of a session and the copies that
					// continue them, so this mode's files go before the next mode, which then sees only its own.
					await reader.unlink(later);
					await reader.unlink(base);
					await reader.drain();
				}
				console.log("CACHED_LINKS", c.name, JSON.stringify(results));
				expect(results).toEqual([
					{ mode: "starts", before: [undefined, undefined], after: [Y, Y] },
					{ mode: "stops", before: [Y, Y], after: [undefined, undefined] },
				]);
			} finally {
				Date.now = now;
			}
		}),
	);
}
/**
 * A directory delete on PostgreSQL without the index on `path COLLATE "C"`, which the fixture drops before
 * either test store opens. A store reads at open whether that index exists, and a directory delete takes the
 * id rows under the directory by the index's range only when it does. The oracle is the statement log of the
 * stores' clients: each id-table delete the directory delete sends names one path (`WHERE path = $1`). A
 * delete by the range (`WHERE path COLLATE "C" >= $1 ...`) has no index to serve it, so it scans the id
 * table; the log shows its text in place of a by-path delete. A reader made before the drop sends that range.
 */
for (const c of configs.filter(config => config.noIndex)) {
	it.skipIf(!c.url)(
		`a directory delete without the C index deletes each id row by its path: ${c.name}`,
		async () => {
			const sent: string[] = [];
			await fixture(
				c,
				async (reader, writer, cwd) => {
					const parent = `${computeDefaultSessionDir(cwd, reader)}/2026-12-05T00-00-00-001Z_${X}.jsonl`;
					const child = `${parent.slice(0, -".jsonl".length)}/Sub.jsonl`;
					await reader.writeText(parent, h(X) + turn(1));
					await reader.writeText(child, h(Y) + turn(1));
					await reader.drain();
					sent.length = 0;
					await reader.deleteSessionWithArtifacts(parent);
					await reader.drain();
					const idDeletes = sent.filter(query => /^DELETE FROM \S+_ids WHERE /.test(query));
					await writer.refresh?.();
					expect({
						left: [parent, child].filter(file => writer.existsSync(file)),
						idDeletes: idDeletes.map(query =>
							/^DELETE FROM \S+_ids WHERE path = /.test(query) ? "by path" : query,
						),
					}).toEqual({ left: [], idDeletes: ["by path", "by path"] });
				},
				recording(sent),
			);
		},
		60_000,
	);
}
