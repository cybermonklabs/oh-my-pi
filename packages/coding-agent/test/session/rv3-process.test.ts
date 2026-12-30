import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { MySqlTestIsolation } from "../helpers/sql-session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";
const A = "01a1f600-0000-7000-8000-00000000000a";
const B = "01a1f600-0000-7000-8000-00000000000b";
const P = `/sessions/project/2026-12-05T00-00-00-001Z_${A}.jsonl`;
const paths = [
	P,
	P.slice(0, -6) + "/One.jsonl",
	P.slice(0, -6) + "/Two.jsonl",
	"/sessions/project/current.jsonl",
	"/sessions/elsewhere/current.jsonl",
];
const header = (id: string) => `${JSON.stringify({ type: "session", id })}\n`;
const configs = [
	{ name: "sqlite", adapter: "sqlite", url: "sqlite" },
	{ name: "postgres indexed", adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "postgres keyed", adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL, noIndex: true },
	{
		name: "maria RC",
		adapter: "mysql",
		url: process.env.OMP_TEST_SQL_MYSQL_URL,
		isolation: "READ COMMITTED" as const,
	},
	{
		name: "maria RR",
		adapter: "mysql",
		url: process.env.OMP_TEST_SQL_MYSQL_URL,
		isolation: "REPEATABLE READ" as const,
	},
	{ name: "redis", adapter: "redis", url: process.env.OMP_TEST_REDIS_URL },
];
interface Worker {
	pid: number;
	run(command: unknown): Promise<{ error?: string; reads?: string[] }>;
	close(): Promise<void>;
}
async function worker(cfg: unknown): Promise<Worker> {
	const child = Bun.spawn(
		[
			"env",
			"-i",
			`PATH=${process.env.PATH}`,
			`HOME=${process.env.HOME}`,
			`TMPDIR=${process.env.TMPDIR}`,
			process.execPath,
			`${import.meta.dir}/rv3-worker.ts`,
			JSON.stringify(cfg),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
	);
	const reader = child.stdout.getReader();
	let buffer = "";
	const next = async () => {
		while (!buffer.includes("\n")) {
			const chunk = await reader.read();
			if (chunk.done) throw new Error(`worker exited ${await child.exited}`);
			buffer += new TextDecoder().decode(chunk.value);
		}
		const end = buffer.indexOf("\n");
		const result = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		return result;
	};
	expect((await next()).ready).toBe(true);
	return {
		pid: child.pid,
		async run(command: unknown) {
			child.stdin.write(JSON.stringify(command) + "\n");
			child.stdin.flush();
			return next();
		},
		async close() {
			child.stdin.end();
			await child.exited;
		},
	};
}
for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] satisfies MySqlTestIsolation[]) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a real store process uses ${isolation} on each reservation`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL!, { isolation });
			await db.open({ claims: false });
			const child = await worker({ url: db.dsn, table: db.table, redis: false, isolation });
			try {
				for (let attempt = 0; attempt < 2; attempt++) {
					const result = await child.run({ op: "isolation" });
					expect(result.error).toBeUndefined();
					expect(result.reads).toEqual(["before", isolation === "READ COMMITTED" ? "after" : "before"]);
				}
			} finally {
				await child.close();
			}
		},
	);
}
for (const c of configs)
	it.skipIf(!c.url)(
		`two and three real store processes stay in step: ${c.name}`,
		async () => {
			const redis = c.adapter === "redis";
			const db = redis
				? undefined
				: await openLeaseDb(c.adapter as SqlSessionStorageAdapter, c.url!, { isolation: c.isolation });
			const admin = redis ? new RedisClient(c.url!) : undefined;
			const table = redis ? `rv3-process:${crypto.randomUUID()}:` : db!.table;
			const workers: Worker[] = [];
			try {
				if (redis) await RedisSessionStorage.enablePathIndex({ client: admin!, prefix: table });
				else await (await db!.open({ claims: false })).drain();
				if (c.noIndex) await db!.sql(`DROP INDEX IF EXISTS ${table}_ids_cpath`);
				if (c.adapter === "postgres" && !c.noIndex)
					await db!.sql(`CREATE INDEX IF NOT EXISTS ${table}_ids_cpath ON ${table}_ids (path COLLATE "C")`);
				const config = { url: redis ? c.url : db!.dsn, table, redis, isolation: c.isolation };
				workers.push(await worker(config), await worker(config));
				let state = 4231;
				const random = (n: number) => {
					state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
					return state % n;
				};
				const command = () => ({
					op: ["write", "stream", "append", "move", "unlink", "directory"][random(6)],
					path: paths[random(paths.length)],
					dst: paths[random(paths.length)],
					body: header(random(2) ? A : B),
				});
				let operations = 0;
				// SQL keeps each file's session id; Redis keeps the path set and each path's size.
				const check = async () => {
					const rows = redis
						? Object.entries(await admin!.hgetall(`${table}sizes`)).sort()
						: (await db!.sql(`SELECT path, session_id FROM ${table}_ids`))
								.map(r => [String(r.path), String(r.session_id)])
								.sort();
					const files = redis
						? ((await admin!.send("KEYS", [`${table}file:*`])) as string[]).map(k =>
								k.slice(`${table}file:`.length),
							)
						: await db!.paths();
					const wanted: string[][] = [];
					for (const path of files) {
						if (redis) {
							wanted.push([path, String(await admin!.strlen(`${table}file:${path}`))]);
							continue;
						}
						const body = (await db!.row(path))?.content;
						let id: string | undefined;
						try {
							const h = JSON.parse((body ?? "").split("\n")[0]);
							if (h.type === "session") id = h.id;
						} catch {}
						if (id) wanted.push([path, id]);
					}
					if (JSON.stringify(rows) !== JSON.stringify(wanted.sort()))
						console.log("PROCESS_MISMATCH", c.name, JSON.stringify({ operations, rows, wanted }));
					expect(rows).toEqual(wanted.sort());
					if (redis)
						expect(((await admin!.send("ZRANGE", [`${table}paths`, "0", "-1"])) as string[]).sort()).toEqual(
							files.sort(),
						);
				};
				for (let n = 0; n < 160; n++) {
					await workers[n % 2].run(command());
					operations++;
					await check();
				}
				workers.push(await worker(config));
				for (let n = 0; n < 80; n++) {
					await Promise.all(workers.map(w => w.run(command())));
					operations += 3;
					await check();
				}
				console.log(
					"REAL_PROCESSES",
					c.name,
					JSON.stringify({ pids: workers.map(w => w.pid), operations, rowsCorrect: true }),
				);
			} finally {
				await Promise.all(workers.map(w => w.close()));
				if (admin) {
					const keys = (await admin.send("KEYS", [`${table}*`])) as string[];
					if (keys.length) await admin.send("DEL", keys);
					admin.close();
				}
				if (db) await db[Symbol.asyncDispose]();
			}
		},
		120_000,
	);
