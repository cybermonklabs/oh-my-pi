/**
 * Session-store atomicity, id lookup, parser-boundary and concurrent-mutation checks.
 * Backends: OMP_TEST_SQL_POSTGRES_URL, OMP_TEST_SQL_MYSQL_URL, OMP_TEST_REDIS_URL. Knobs: ID_INDEX_ONLY (comma list
 * of sections: inj, race, del, nat3, lookup, fuzz), ID_INDEX_ROUNDS (nat3 and race rounds, default 200), ID_INDEX_FUZZ (fuzz
 * bodies, default 3000), ID_INDEX_DEL (del configurations: pgc, pgn, my-rc, my-rr, sqlite; default all with a URL).
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { type SessionStorage, storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type { SqlSessionStorage, SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";
const PG = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MY = process.env.OMP_TEST_SQL_MYSQL_URL;
const RD = process.env.OMP_TEST_REDIS_URL;
const ONLY = (process.env.ID_INDEX_ONLY ?? "").split(",").filter(Boolean);
const on = (section: string): boolean => ONLY.length === 0 || ONLY.includes(section);
const ROUNDS = Number(process.env.ID_INDEX_ROUNDS ?? 200);
const FUZZ = Number(process.env.ID_INDEX_FUZZ ?? 3000);

const sid = (n: number): string => `01a1f600-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const ID_A = sid(0xa);
const ID_B = sid(0xb);
const ID_C = sid(0xc);
const ID_D = sid(0xd);
const ID_E = sid(0xe);
const ID_F = sid(0xf);
const SUB = sid(0x5ab);
const SUB2 = sid(0x5ac);
const DIR = "/sessions/--id-index--";
const fileOf = (ms: number, id: string, dir = DIR): string =>
	`${dir}/2026-12-05T00-00-00-${String(ms).padStart(3, "0")}Z_${id}.jsonl`;
const header = (id: string): string =>
	`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: "/id-index" })}\n`;
const turn = (text: string): string =>
	`${JSON.stringify({ type: "message", id: text.slice(0, 8), parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: text, timestamp: 1 } })}\n`;

let agentDir: TempDir | undefined;
let agentCleanup: AsyncDisposableStack | undefined;
beforeEach(() => {
	agentCleanup = new AsyncDisposableStack();
	agentDir = agentCleanup.adopt(TempDir.createSync("@omp-idx-"), dir => dir.removeSync());
	useAgentDir(agentCleanup, agentDir.join("agent"));
});
afterEach(async () => {
	await agentCleanup?.disposeAsync();
	agentCleanup = undefined;
	agentDir = undefined;
});

async function dropKeys(admin: RedisClient, prefix: string): Promise<void> {
	const keys = (await admin.send("KEYS", [`${prefix}*`])) as string[];
	for (let i = 0; i < keys.length; i += 500) await admin.send("DEL", keys.slice(i, i + 500));
}

/** Each stored file of `prefix` whose header names an id that `findPathsById` or `findPathsByIdPrefix` misses. */
async function unreachable(admin: RedisClient, prefix: string, resumeFill = false): Promise<string[]> {
	if (resumeFill) await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
	const reader = await RedisSessionStorage.create({ client: admin, prefix });
	const missing: string[] = [];
	for (const key of (await admin.send("KEYS", [`${prefix}file:*`])) as string[]) {
		const file = key.slice(`${prefix}file:`.length);
		const id = storedSessionId((await admin.get(key)) ?? "");
		if (id === undefined) continue;
		const byId = ((await reader.findPathsById(id)) ?? []).map(entry => entry.path);
		const byPrefix = ((await reader.findPathsByIdPrefix(id.slice(0, 8))) ?? []).map(entry => entry.path);
		if (!byId.includes(file)) missing.push(`${file.slice(-24)} by id ..${id.slice(-3)}`);
		if (!byPrefix.includes(file)) missing.push(`${file.slice(-24)} by prefix ..${id.slice(-3)}`);
	}
	return missing;
}

// ---- inj: a failure at each write of each Redis script, then each later operation ---------------------------
/**
 * `script` with every `redis.call` routed through a function that fails the script, as a refused command does on
 * Redis 6 (the writes before it stay), at its `k`-th write command.
 */
function inject(script: string, k: number): string {
	const nl = script.indexOf("\n");
	const prelude = `local rv_n = 0
local rv_w = {SET=1, APPEND=1, RENAME=1, PERSIST=1, HSET=1, HDEL=1, SADD=1, SREM=1, ZADD=1, ZREM=1, DEL=1, PEXPIRE=1, EXPIRE=1}
local function rv_call(command, ...)
	if rv_w[string.upper(command)] then
		rv_n = rv_n + 1
		if rv_n == ${k} then
			error("RVINJECT write ${k} " .. command)
		end
	end
	return redis.call(command, ...)
end
`;
	return script.slice(0, nl + 1) + prelude + script.slice(nl + 1).replaceAll("redis.call(", "rv_call(");
}

function injecting(client: RedisClient, tag: string, k: number, state: { fired: boolean }): RedisClient {
	return new Proxy(client, {
		get(target, prop) {
			if (prop === "send") {
				return (command: string, args: string[]) => {
					if (command === "EVAL" && typeof args[0] === "string" && args[0].startsWith(`-- ${tag}\n`)) {
						// A failure the store absorbs (a staged write whose bytes landed reads them back) fired too.
						return target.send(command, [inject(args[0], k), ...args.slice(1)]).catch((err: unknown) => {
							if (String((err as Error).message).includes("RVINJECT")) state.fired = true;
							throw err;
						});
					}
					return target.send(command, args);
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

const P0 = fileOf(1, ID_A);
const SUBP0 = `${P0.slice(0, -".jsonl".length)}/Sub.jsonl`;
const P1 = fileOf(2, ID_B);
const P4 = `${DIR}/elsewhere/moved.jsonl`;
const P5 = fileOf(5, ID_C);
const P6 = fileOf(6, ID_D);
const P7 = fileOf(7, ID_E);
const P8 = fileOf(8, ID_F);
type Op = (storage: RedisSessionStorage) => Promise<unknown>;
const appendTo = async (storage: RedisSessionStorage, file: string, text: string): Promise<void> => {
	await storage.load({ paths: [file] });
	const writer = storage.openWriter(file);
	try {
		await writer.append(text);
	} finally {
		await writer.close().catch(() => undefined);
	}
};
const E_HALF = Math.floor(header(ID_E).length / 2);
const FIRST: Array<{ name: string; tag: string; run: Op; raw?: boolean }> = [
	{ name: "rewrite A to B", tag: "OMP_WRITE_FULL", run: s => s.writeText(P0, `${header(ID_B)}${turn("b")}`) },
	{
		name: "rewrite A to no id",
		tag: "OMP_WRITE_FULL",
		run: s => s.writeText(P0, `${JSON.stringify({ type: "note" })}\n`),
	},
	{ name: "rewrite B to A", tag: "OMP_WRITE_FULL", run: s => s.writeText(P1, `${header(ID_A)}${turn("a")}`) },
	{ name: "create C", tag: "OMP_WRITE_FULL", run: s => s.writeText(P5, `${header(ID_C)}${turn("c")}`) },
	{ name: "staged A to C", tag: "OMP_WRITE_STAGED", run: s => s.writeLinesAtomic(P0, [header(ID_C), turn("c")]) },
	{ name: "append starts D", tag: "OMP_APPEND", run: s => appendTo(s, P6, `${header(ID_D)}${turn("d")}`) },
	{ name: "append completes E", tag: "OMP_APPEND", run: s => appendTo(s, P7, header(ID_E).slice(E_HALF)) },
	{ name: "move A away", tag: "OMP_MOVE", run: s => s.rename(P0, P4) },
	{ name: "move A over B", tag: "OMP_MOVE", run: s => s.rename(P0, P1) },
	{ name: "move B over A", tag: "OMP_MOVE", run: s => s.rename(P1, P0) },
	{ name: "unlink A", tag: "OMP_REMOVE", run: s => s.unlink(P0) },
	{ name: "delete A with artifacts", tag: "OMP_REMOVE", run: s => s.deleteSessionWithArtifacts(P0) },
	{ name: "fill", tag: "OMP_FILL_INDEX", raw: true, run: async () => undefined },
];
const LATER: Array<{ name: string; run: Op }> = [
	{ name: "none", run: async () => undefined },
	{ name: "move A away", run: s => s.rename(P0, P4) },
	{ name: "move A over B", run: s => s.rename(P0, P1) },
	{ name: "move B over A", run: s => s.rename(P1, P0) },
	{ name: "unlink A", run: s => s.unlink(P0) },
	{ name: "delete A with artifacts", run: s => s.deleteSessionWithArtifacts(P0) },
	{ name: "rewrite A to F", run: s => s.writeText(P0, `${header(ID_F)}${turn("f")}`) },
	{ name: "staged A to F", run: s => s.writeLinesAtomic(P0, [header(ID_F), turn("f")]) },
	{ name: "append to A", run: s => appendTo(s, P0, turn("more")) },
	{
		name: "move every file",
		run: async s => {
			await s.load({ dirs: [DIR] });
			for (const [index, file] of s.listFilesSync(DIR, "*.jsonl").entries()) {
				await s.rename(file, `${DIR}/m-${index}.jsonl`).catch(() => undefined);
			}
		},
	},
];

async function seed(admin: RedisClient, prefix: string, raw: boolean): Promise<void> {
	const bodies: Array<[string, string]> = [
		[P0, `${header(ID_A)}${turn("a")}`],
		[SUBP0, `${header(SUB)}${turn("sub")}`],
		[P1, `${header(ID_B)}${turn("p1")}`],
		[P7, header(ID_E).slice(0, E_HALF)],
	];
	if (raw) {
		// Keys an older build wrote: no id rows, no mark; the operator's enabling step fills them.
		for (const [file, body] of [...bodies, [P8, `${header(ID_F)}${turn("f")}`] as [string, string]]) {
			await admin.set(`${prefix}file:${file}`, body);
			await admin.hset(`${prefix}meta`, file, "1796462400000");
		}
		return;
	}
	const seeding = await RedisSessionStorage.create({ client: admin, prefix });
	for (const [file, body] of bodies) {
		if (file === P7) await appendTo(seeding, file, body);
		else await seeding.writeText(file, body);
	}
	await seeding.drain();
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
}

it.skipIf(!RD || !on("inj"))(
	"INJ redis: a failure at each write of each script, then each later operation, leaves every stored file found by its header's id",
	async () => {
		const admin = new RedisClient(RD as string);
		const failures: string[] = [];
		const tally: Record<string, number> = {};
		try {
			for (const first of FIRST) {
				for (let k = 1; k < 64; k++) {
					let fired = false;
					for (const later of LATER) {
						const prefix = `session-id-index-injection:${crypto.randomUUID()}:`;
						try {
							await seed(admin, prefix, first.raw === true);
							const state = { fired: false };
							const client = injecting(admin, first.tag, k, state);
							let error: unknown;
							try {
								const storage = await RedisSessionStorage.create({ client, prefix });
								if (first.raw === true) await RedisSessionStorage.enablePathIndex({ client, prefix });
								await first.run(storage);
								await storage.drain();
							} catch (err) {
								error = err;
							}
							const message = String((error as Error | undefined)?.message ?? "");
							if (state.fired) fired = true;
							if (error !== undefined && !message.includes("RVINJECT") && later.name === "none") {
								failures.push(`${first.name} @${k}: unexpected ${message.slice(0, 120)}`);
							}
							if (!state.fired) break;
							if (error === undefined)
								tally[`${first.name} absorbed`] = (tally[`${first.name} absorbed`] ?? 0) + 1;
							if (first.raw === true) {
								// A failed fill is still incomplete before the explicit retry; no observer may finish it first.
								expect(await admin.get(`${prefix}path-index`)).toMatch(/^filling:/);
								const incomplete = await RedisSessionStorage.create({ client: admin, prefix });
								expect(await incomplete.findPathsById(ID_A)).toBeUndefined();
								expect(await incomplete.findPathsByIdPrefix(ID_A.slice(0, 8))).toBeUndefined();
							}
							const afterFirst = await unreachable(admin, prefix, first.raw === true);
							if (afterFirst.length > 0) failures.push(`${first.name} @${k}: ${afterFirst.join("; ")}`);
							const store = await RedisSessionStorage.create({ client: admin, prefix });
							await later.run(store).catch(() => undefined);
							await store.drain().catch(() => undefined);
							const afterLater = await unreachable(admin, prefix);
							if (afterLater.length > 0) {
								failures.push(`${first.name} @${k}, then ${later.name}: ${afterLater.join("; ")}`);
							}
							tally[first.name] = (tally[first.name] ?? 0) + 1;
						} finally {
							await dropKeys(admin, prefix);
						}
					}
					if (!fired) break;
				}
			}
		} finally {
			admin.close();
		}
		console.log(`INJ ${JSON.stringify({ tally, failures: failures.length, examples: failures.slice(0, 30) })}`);
		expect(failures).toEqual([]);
	},
	1_800_000,
);

// ---- race: two stores racing a rewrite and a move (and, on Redis 6, a rewrite refused after its SET) ---------
it.skipIf(!RD || !on("race"))(
	"RACE redis: a rewrite and a move from two stores at once leave every stored file found by its header's id",
	async () => {
		const admin = new RedisClient(RD as string);
		const failures: string[] = [];
		const outcomes: Record<string, number> = {};
		const major = Number(/redis_version:(\d+)/.exec(String(await admin.send("INFO", ["server"])))?.[1] ?? 0);
		try {
			for (let round = 0; round < ROUNDS; round++) {
				const prefix = `session-id-index-race:${crypto.randomUUID()}:`;
				const limitedUser = major < 7 && round % 2 === 1;
				const user = `idindex_${crypto.randomUUID().replaceAll("-", "")}`;
				const secret = Bun.randomUUIDv7();
				let writerClient = new RedisClient(RD as string);
				const moverClient = new RedisClient(RD as string);
				try {
					if (limitedUser) {
						const denied = ["-set", "-hset", "-zrem", "-zadd", "-hdel"][Math.floor(round / 2) % 5] as string;
						await admin.send("ACL", ["SETUSER", user, "on", `>${secret}`, "~*", "+@all", denied]);
						const url = new URL(RD as string);
						url.username = user;
						url.password = secret;
						writerClient.close();
						writerClient = new RedisClient(url.toString());
					}
					const seeding = await RedisSessionStorage.create({ client: admin, prefix });
					await seeding.writeText(P0, `${header(ID_A)}${turn("a")}`);
					await seeding.writeText(P1, `${header(ID_B)}${turn("b")}`);
					await seeding.drain();
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					const writer = await RedisSessionStorage.create({ client: writerClient, prefix });
					const mover = await RedisSessionStorage.create({ client: moverClient, prefix });
					const target = round % 3 === 0 ? P1 : P4;
					const next = [ID_C, ID_D, ID_E][round % 3] as string;
					const write = (async () => {
						await Bun.sleep(Math.random() * 3);
						await writer.writeText(P0, `${header(next)}${turn("w")}`);
						await writer.drain();
					})().then(
						() => "w-ok",
						() => "w-fail",
					);
					const move = (async () => {
						await Bun.sleep(Math.random() * 3);
						await mover.rename(P0, target);
						await mover.drain();
					})().then(
						() => "m-ok",
						() => "m-fail",
					);
					const denied = limitedUser
						? ["-set", "-hset", "-zrem", "-zadd", "-hdel"][Math.floor(round / 2) % 5]
						: "";
					const outcome = `${limitedUser ? `acl ${denied} ` : ""}${(await Promise.all([write, move])).join(" ")}`;
					outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
					// Then one more store moves whatever it finds, and every file stays reachable.
					const missing = await unreachable(admin, prefix);
					if (missing.length > 0) failures.push(`round ${round} (${outcome}): ${missing.join("; ")}`);
					const later = await RedisSessionStorage.create({ client: admin, prefix });
					await later.load({ dirs: [DIR] });
					for (const [index, file] of later.listFilesSync(DIR, "*.jsonl").entries()) {
						await later.rename(file, `${DIR}/z-${index}.jsonl`).catch(() => undefined);
					}
					await later.drain().catch(() => undefined);
					const after = await unreachable(admin, prefix);
					if (after.length > 0) failures.push(`round ${round} (${outcome}), then moves: ${after.join("; ")}`);
				} finally {
					writerClient.close();
					moverClient.close();
					if (limitedUser) await admin.send("ACL", ["DELUSER", user]);
					await dropKeys(admin, prefix);
				}
			}
		} finally {
			admin.close();
		}
		console.log(
			`RACE ${JSON.stringify({ major, outcomes, failures: failures.length, examples: failures.slice(0, 20) })}`,
		);
		expect(failures).toEqual([]);
	},
	1_800_000,
);

// ---- del: another store's write at each statement of a delete, and a delete run again --------------------------
interface Counting {
	readonly client: SqlSessionStorageClient;
	arm(k: number, action: (query: string, inWriteTransaction: boolean) => Promise<void>): void;
	disarm(): number;
	readonly log: string[];
}

function counting(client: SqlSessionStorageClient): Counting {
	let armed = false;
	let n = 0;
	let target = 0;
	let action: ((query: string, inWriteTransaction: boolean) => Promise<void>) | undefined;
	let inWriteTransaction = false;
	const sent: SentStatement[] = [];
	// This client runs one delete at a time. PostgreSQL sends its mode in BEGIN; MySQL enters its
	// write through transaction(). The directory refresh and pre-write discovery are not retried writes.
	const recorded = recordingClient(client, sent, {
		recording: () => armed,
		before: query => {
			if (!armed) return undefined;
			if (query.startsWith("BEGIN ")) inWriteTransaction = /^BEGIN\b[^;]*\bREAD WRITE\b/.test(query);
			else if (query === "COMMIT" || query === "ROLLBACK") inWriteTransaction = false;
			n++;
			if (n === target && action) {
				const run = action;
				action = undefined;
				return run(query, inWriteTransaction);
			}
			return undefined;
		},
	});
	return {
		get log() {
			return sent.map(statement => statement.sql);
		},
		arm(k, run) {
			armed = true;
			n = 0;
			target = k;
			action = run;
			sent.length = 0;
		},
		disarm() {
			armed = false;
			action = undefined;
			return n;
		},
		client: {
			...recorded,
			transaction: callback =>
				recorded.transaction(async transaction => {
					inWriteTransaction = true;
					try {
						await callback(transaction);
					} finally {
						inWriteTransaction = false;
					}
				}),
		},
	};
}

function imageBytes(seed: number): Buffer {
	const data = Buffer.alloc(2048);
	for (let index = 0; index < data.length; index++) data[index] = (index * 31 + seed * 17) % 251;
	return data;
}
const sha256 = (data: Buffer): string => new Bun.SHA256().update(data).digest("hex");

/** `file`'s state: "gone" (no row, part, id row or reference), "whole" (exactly `body`, its id row, its reference), else what it holds. */
async function stateOf(db: LeaseDb, file: string, body: string, id: string, hash: string): Promise<string> {
	const [row, [{ n }], idRows, refRows] = await Promise.all([
		db.row(file),
		db.sql(`SELECT COUNT(*) AS n FROM ${db.table}_parts WHERE path = @1`, [file]) as Promise<[{ n: unknown }]>,
		db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [file]),
		db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]),
	]);
	const ids = idRows.map(r => String(r.session_id));
	const refs = refRows.map(r => String(r.sha256));
	if (!row && Number(n) === 0 && ids.length === 0 && refs.length === 0) return "gone";
	if (
		row &&
		row.content === body &&
		row.byteLen === Buffer.byteLength(body) &&
		ids.length === 1 &&
		ids[0] === id &&
		refs.length === 1 &&
		refs[0] === hash
	) {
		return "whole";
	}
	return `PARTIAL ${JSON.stringify({ content: row?.content.slice(0, 30), byteLen: row?.byteLen, parts: Number(n), ids, refs: refs.length })}`;
}

const retryable = (adapter: string, mariadb: boolean, k: number): Error =>
	adapter === "postgres"
		? Object.assign(new Error("deadlock detected (injected)"), { errno: "40P01" })
		: Object.assign(
				new Error(
					mariadb && k % 2 === 0 ? "Record has changed since last read (injected)" : "Deadlock found (injected)",
				),
				{
					errno: mariadb && k % 2 === 0 ? 1020 : 1213,
				},
			);

const DEL_CONFIGS = [
	{ name: "pgc", adapter: "postgres" as const, url: PG, cIndex: true },
	{ name: "pgn", adapter: "postgres" as const, url: PG, cIndex: false },
	{ name: "my-rc", adapter: "mysql" as const, url: MY, isolation: "READ COMMITTED" },
	{ name: "my-rr", adapter: "mysql" as const, url: MY, isolation: "REPEATABLE READ" },
	{ name: "sqlite", adapter: "sqlite" as const, url: "sqlite" },
].filter(c => !process.env.ID_INDEX_DEL || process.env.ID_INDEX_DEL.split(",").includes(c.name));

type Scenario =
	| "A stale unlink, write"
	| "B stale unlink, write, retry"
	| "C unlink, retry"
	| "C dir delete, retry"
	| "D dir delete, child write"
	| "E unlink, rewrite"
	| "F dir delete, rewrite";
const SCENARIOS: Scenario[] = [
	"A stale unlink, write",
	"B stale unlink, write, retry",
	"C unlink, retry",
	"C dir delete, retry",
	"D dir delete, child write",
	"E unlink, rewrite",
	"F dir delete, rewrite",
];

for (const config of DEL_CONFIGS) {
	it.skipIf(!config.url || !on("del"))(
		`DEL ${config.name}: a file another store writes during a delete is kept whole or deleted whole, and a delete run again removes every row, part, id row and reference`,
		async () => {
			await using db = await openLeaseDb(config.adapter, config.url as string);
			let before: string | undefined;
			if (config.adapter === "mysql" && "isolation" in config) {
				const [row] = await db.sql("SELECT @@global.transaction_isolation AS level");
				before = String(row?.level).replaceAll("-", " ");
				await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${config.isolation}`);
			}
			const tally: Record<string, Record<string, number>> = {};
			const bad: string[] = [];
			try {
				await (await db.open({ claims: false })).drain();
				if (config.adapter === "postgres" && config.cIndex === false) {
					await db.sql(`DROP INDEX ${`${db.table}_ids_cpath`.slice(0, 63)}`);
				}
				const hooked = { current: undefined as Counting | undefined };
				const deleter = await db.open({
					claims: false,
					wrap: client => {
						hooked.current = counting(client);
						return hooked.current.client;
					},
				});
				const writer = await db.open({ claims: false });
				const image = imageBytes(7);
				const hash = sha256(image);
				writer.blobTier.store(hash, image, "image/png");
				deleter.blobTier.store(hash, image, "image/png");
				await writer.drain();
				await deleter.drain();
				// A session no case deletes names the blob, so no delete of a case's last reference deletes the blob's row:
				// the references table names only blobs the blob table holds.
				await writer.writeText(`${DIR}/keeper.jsonl`, `${header(ID_F)}${turn(`blob:sha256:${hash} keep`)}`);
				await writer.drain();
				const kept = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [`${DIR}/keeper.jsonl`]);
				expect(kept.map(row => String(row.sha256))).toEqual([hash]);
				const counter = hooked.current as Counting;
				const mariadb = db.server === "mariadb";
				let caseNo = 0;
				const activeScenarios =
					config.adapter === "sqlite" ? SCENARIOS.filter(scenario => !scenario.includes("retry")) : SCENARIOS;
				for (const scenario of activeScenarios) {
					const counts: Record<string, number> = {};
					tally[scenario] = counts;
					// The statements of the delete with nothing injected (k = 0 is that dry run), then one case per statement.
					let statements = 0;
					let injectedRetries = 0;
					for (let k = 0; k <= statements && k < 80; k++) {
						caseNo++;
						const dir = `${DIR}/c${caseNo}`;
						const P = fileOf(1, ID_A, dir);
						const stem = `${P.slice(0, -".jsonl".length)}/`;
						const SUBF = `${stem}Sub.jsonl`;
						const LATE = `${stem}Late.jsonl`;
						const bodyA = `${header(ID_A)}${turn(`blob:sha256:${hash} a`)}`;
						const bodyB = `${header(ID_B)}${turn(`blob:sha256:${hash} b`)}`;
						const bodySub = `${header(SUB)}${turn(`blob:sha256:${hash} s`)}`;
						const bodyLate = `${header(SUB2)}${turn(`blob:sha256:${hash} l`)}`;
						await deleter.writeText(P, bodyA);
						if (scenario.includes("dir")) await deleter.writeText(SUBF, bodySub);
						await deleter.drain();
						await writer.refresh();
						if (scenario.includes("stale")) {
							await writer.unlink(P);
							await writer.drain();
						}
						let pending: Promise<string> | undefined;
						const startWrite = async (file: string, body: string): Promise<void> => {
							pending = (async () => {
								await writer.writeText(file, body);
								await writer.drain();
							})().then(
								() => "ok",
								err => `failed: ${String((err as Error).message).slice(0, 60)}`,
							);
							// This bounds a real concurrent SQL write that may be blocked by this delete's transaction.
							// A fake clock cannot advance the database's lock waits; always cancel the losing timer.
							const delay = Promise.withResolvers<void>();
							const timer = setTimeout(delay.resolve, 300);
							try {
								await Promise.race([pending, delay.promise]);
							} finally {
								clearTimeout(timer);
							}
						};
						// SQLite runs one writer at a time: another store's write lands only before the delete's transaction.
						const sqliteInside = config.adapter === "sqlite" && k > 1;
						counter.arm(k === 0 ? Number.MAX_SAFE_INTEGER : k, async (query, inWriteTransaction) => {
							if (
								scenario.startsWith("A") ||
								scenario.startsWith("B") ||
								scenario.startsWith("E") ||
								scenario.startsWith("F")
							) {
								if (!sqliteInside) await startWrite(P, bodyB);
							} else if (scenario.startsWith("D")) {
								if (!sqliteInside) await startWrite(LATE, bodyLate);
							}
							if ((scenario.startsWith("B") || scenario.startsWith("C")) && config.adapter !== "sqlite") {
								// Inject only within the write transaction the store promises to run again.
								if (inWriteTransaction && /^(SELECT|DELETE|INSERT|UPDATE|WITH)\b/.test(query)) {
									injectedRetries++;
									throw retryable(config.adapter, mariadb, k);
								}
							}
						});
						let opError = "";
						try {
							if (scenario.includes("dir")) await deleter.deleteSessionWithArtifacts(P);
							else await deleter.unlink(P);
							await deleter.drain();
						} catch (err) {
							opError = String((err as Error).message).slice(0, 80);
						}
						if (scenario.includes("retry") && opError) {
							bad.push(
								`${scenario} k=${k} (${counter.log[k - 1]?.slice(0, 70)}): retry did not succeed: ${opError}`,
							);
						}
						const sent = counter.disarm();
						if (k === 0) statements = sent;
						const wrote = pending ? await pending : "none";
						const states: string[] = [];
						if (
							scenario.startsWith("A") ||
							scenario.startsWith("B") ||
							scenario.startsWith("E") ||
							scenario.startsWith("F")
						) {
							const p = await stateOf(db, P, wrote === "ok" ? bodyB : bodyA, wrote === "ok" ? ID_B : ID_A, hash);
							states.push(`P ${p}`);
							if (p.startsWith("PARTIAL"))
								bad.push(
									`${scenario} k=${k} (${counter.log[k - 1]?.slice(0, 70)}) write=${wrote} op=${opError}: P ${p}`,
								);
							if (wrote === "none" && !opError && p !== "gone" && !sqliteInside)
								bad.push(`${scenario} k=${k}: the delete ran and P is ${p}`);
						} else {
							const p = await stateOf(db, P, bodyA, ID_A, hash);
							states.push(`P ${p}`);
							const expected = opError ? "whole" : "gone";
							if (p !== expected)
								bad.push(
									`${scenario} k=${k} (${counter.log[k - 1]?.slice(0, 70)}) op=${opError}: P ${p}, expected ${expected}`,
								);
							if (scenario.includes("dir")) {
								const s = await stateOf(db, SUBF, bodySub, SUB, hash);
								if (s !== expected)
									bad.push(`${scenario} k=${k} op=${opError}: Sub ${s}, expected ${expected}`);
							}
							if (scenario.startsWith("D")) {
								const l = await stateOf(db, LATE, bodyLate, SUB2, hash);
								states.push(`Late ${l}`);
								if (l.startsWith("PARTIAL"))
									bad.push(
										`${scenario} k=${k} (${counter.log[k - 1]?.slice(0, 70)}) write=${wrote}: Late ${l}`,
									);
							}
						}
						const key = `${states.join(", ")}${opError ? " (delete failed)" : ""}`;
						counts[key] = (counts[key] ?? 0) + 1;
					}
					if (scenario.startsWith("C") && injectedRetries === 0) {
						bad.push(`${scenario}: no retryable conflict was injected`);
					}
				}
			} finally {
				if (before) await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${before}`);
			}
			console.log(
				`DEL ${config.name} ${db.server} ${JSON.stringify({ tally, bad: bad.length, examples: bad.slice(0, 25) })}`,
			);
			expect(bad).toEqual([]);
		},
		1_800_000,
	);
}

// ---- nat3: three stores at once on PostgreSQL: a directory delete, a write under it, and a delete or move of that file ---
for (const cIndex of [true, false]) {
	for (const older of [false, true]) {
		it.skipIf(!PG || !on("nat3"))(
			`NAT3 postgres ${cIndex ? "with" : "without"} the C index${older ? ", an older build's row at the path" : ""}: a directory delete, a write under it and a third store's delete or move of that file keep the id rows in step`,
			async () => {
				await using db = await openLeaseDb("postgres", PG as string);
				await (await db.open({ claims: false })).drain();
				if (!cIndex) await db.sql(`DROP INDEX ${`${db.table}_ids_cpath`.slice(0, 63)}`);
				const s1 = await db.open({ claims: false });
				const s2 = await db.open({ claims: false });
				const s3 = await db.open({ claims: false });
				const tally = { rounds: 0, missing: 0, extra: 0, wrongId: 0, corrupt: 0, kept: 0, moved: 0, gone: 0 };
				const examples: string[] = [];
				for (let round = 0; round < ROUNDS; round++) {
					const dir = `${DIR}/n${round}`;
					const P = fileOf(1, ID_A, dir);
					const stem = `${P.slice(0, -".jsonl".length)}/`;
					const LATE = `${stem}Late.jsonl`;
					const MOVED = `${dir}/moved.jsonl`;
					await s1.writeText(P, `${header(ID_A)}${turn("a")}`);
					await s1.writeText(`${stem}Sub.jsonl`, `${header(SUB)}${turn("s")}`);
					await s1.drain();
					if (older) await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [LATE, ID_F]);
					const late = sid(0x1000 + round);
					const jobs = [
						(async () => {
							await Bun.sleep(Math.random() * 6);
							await s1.deleteSessionWithArtifacts(P);
							await s1.drain();
						})(),
						(async () => {
							await Bun.sleep(Math.random() * 6);
							await s2.writeText(LATE, `${header(late)}${turn("late")}`);
							await s2.drain();
						})(),
						(async () => {
							await Bun.sleep(2 + Math.random() * 10);
							await s3.refresh();
							if (round % 2 === 0) await s3.unlink(LATE);
							else await s3.rename(LATE, MOVED);
							await s3.drain();
						})(),
					];
					await Promise.allSettled(jobs);
					tally.rounds++;
					const files = (await db.sql(`SELECT path FROM ${db.table} WHERE path LIKE @1`, [`${dir}/%`])).map(r =>
						String(r.path),
					);
					const rows = new Map(
						(await db.sql(`SELECT path, session_id FROM ${db.table}_ids WHERE path LIKE @1`, [`${dir}/%`])).map(
							r => [String(r.path), String(r.session_id)],
						),
					);
					for (const file of files) {
						const stored = await db.row(file);
						if (!stored || stored.byteLen !== Buffer.byteLength(stored.content)) {
							tally.corrupt++;
							examples.push(`r${round} corrupt ${file.slice(-30)}`);
							continue;
						}
						const id = storedSessionId(stored.content);
						if (id && !rows.has(file)) {
							tally.missing++;
							examples.push(`r${round} missing ${file.slice(-30)}`);
						} else if (id && rows.get(file) !== id) {
							tally.wrongId++;
							examples.push(`r${round} wrong ${file.slice(-30)}`);
						}
					}
					for (const [file] of rows) {
						if (!files.includes(file)) {
							tally.extra++;
							examples.push(`r${round} extra ${file.slice(-30)}`);
						}
					}
					if (files.includes(LATE)) tally.kept++;
					else if (files.includes(MOVED)) tally.moved++;
					else tally.gone++;
				}
				console.log(
					`NAT3 cIndex=${cIndex} older=${older} ${JSON.stringify({ ...tally, examples: examples.slice(0, 12) })}`,
				);
				expect({
					missing: tally.missing,
					extra: tally.extra,
					wrongId: tally.wrongId,
					corrupt: tally.corrupt,
				}).toEqual({
					missing: 0,
					extra: 0,
					wrongId: 0,
					corrupt: 0,
				});
			},
			1_800_000,
		);
	}
}

// ---- lookup: a whole-id lookup finds what the id table names, judged by its header, and reads nothing else --------
const X = "01a1f800-1111-7000-8000-0000000000a1";
const Y = "02b2e900-2222-7000-8000-0000000000b2";
const Z = "03c3fa00-3333-7000-8000-0000000000c3";
const W = "04d4fb00-4444-7000-8000-0000000000d4";
function transcript(id: string, cwd: string): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, cwd, timestamp },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "hello", timestamp: 1 },
		},
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

const LOOKUP_STORES = [
	{ name: "sqlite", kind: "sqlite" as const, url: "sqlite" as string | undefined },
	{ name: "postgres with the C index", kind: "postgres" as const, url: PG, cIndex: true },
	{ name: "postgres without the C index", kind: "postgres" as const, url: PG, cIndex: false },
	{ name: "mysql", kind: "mysql" as const, url: MY },
	{ name: "redis", kind: "redis" as const, url: RD },
];

/** `storage`, recording the path of each read of a file's bytes. */
function spying(storage: SessionStorage, reads: string[]): SessionStorage {
	return new Proxy(storage, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			if (typeof prop === "string" && /^(read|peek)/.test(prop)) {
				return (...args: unknown[]) => {
					if (typeof args[0] === "string") reads.push(args[0]);
					return value.apply(target, args);
				};
			}
			return value.bind(target);
		},
	});
}

for (const store of LOOKUP_STORES) {
	for (const scope of ["local", "other"] as const) {
		it.skipIf(!store.url || !on("lookup"))(
			`LOOKUP ${store.name}, ${scope}: a file the id table names is opened by its header's id whatever its name, a stale row is passed over, and no file the table does not name is read outside the launch directory`,
			async () => {
				if (!agentDir) throw new Error("no agent directory");
				let storage: SessionStorage;
				let addRow: (file: string, id: string) => Promise<void>;
				let dropRow: (file: string) => Promise<void>;
				let dispose: () => Promise<void>;
				if (store.kind === "redis") {
					const client = new RedisClient(store.url as string);
					const prefix = `session-id-lookup-index-candidates:${crypto.randomUUID()}:`;
					await RedisSessionStorage.enablePathIndex({ client, prefix });
					storage = await RedisSessionStorage.create({ client, prefix });
					addRow = async (file, id) => {
						await client.send("ZADD", [`${prefix}id:${id}`, "0", file]);
						await client.send("ZADD", [`${prefix}id:`, "0", id]);
					};
					dropRow = async file => {
						const held = await client.hget(`${prefix}ids`, file);
						if (held) await client.send("ZREM", [`${prefix}id:${held}`, file]);
						await client.send("HDEL", [`${prefix}ids`, file]);
					};
					dispose = async () => {
						try {
							await dropKeys(client, prefix);
						} finally {
							client.close();
						}
					};
				} else {
					const db = await openLeaseDb(store.kind, store.url as string);
					await (await db.open({ claims: false })).drain();
					if (store.cIndex === false) await db.sql(`DROP INDEX ${`${db.table}_ids_cpath`.slice(0, 63)}`);
					storage = await db.open({ claims: false });
					// One row per path: a stale row replaces the file's own.
					addRow = async (file, id) => {
						await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [file]);
						await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [file, id]);
					};
					dropRow = async file => {
						await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [file]);
					};
					dispose = () => db[Symbol.asyncDispose]();
				}
				try {
					const cwd = agentDir.join("role");
					fs.mkdirSync(cwd, { recursive: true });
					const local = computeDefaultSessionDir(cwd, storage);
					const other = path.join(getSessionsDir(), "--other--");
					const third = path.join(getSessionsDir(), "--third--");
					const home = scope === "local" ? local : other;
					for (const dir of [local, other, third]) storage.ensureDirSync(dir);
					// F1: named for Y, holds X: the table names it for X.
					const f1 = path.join(home, `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
					// F2: named for Z, holds X, with no row (the table does not name it), in another project's directory.
					const f2 = path.join(third, `2026-12-05T00-00-00-002Z_${Z}.jsonl`);
					// F3: named for W, holds W, with a stale row naming X too.
					const f3 = path.join(home, `2026-12-05T00-00-00-003Z_${W}.jsonl`);
					// F4: in the launch directory, named for Z, holds X, with no row: a file named for another id there.
					const f4 = path.join(local, `2026-12-05T00-00-00-004Z_${Z}.jsonl`);
					// F5: in another project's directory, no id in its name, holds W.
					const f5 = path.join(third, "current.jsonl");
					await storage.writeText(f1, transcript(X, cwd));
					await storage.writeText(f2, transcript(X, cwd));
					await storage.writeText(f3, transcript(W, cwd));
					await storage.writeText(f4, transcript(X, cwd));
					await storage.writeText(f5, transcript(W, cwd));
					await storage.drain();
					await dropRow(f2);
					await dropRow(f4);
					await addRow(f3, X);
					const named = ((await storage.findPathsById?.(X)) ?? []).map(entry => entry.path).sort();
					const reads: string[] = [];
					const found = await resolveResumableSession(X, cwd, undefined, spying(storage, reads), {
						exactId: true,
					});
					// Outside the launch directory: files named for another id or with no id in their names that the table
					// does not name must never be read.
					const namedOther = (file: string): boolean =>
						/_[0-9a-f-]{36}\.jsonl$/.test(file) && !file.endsWith(`_${X}.jsonl`) && !named.includes(file);
					const outside = [...new Set(reads)].filter(file => path.dirname(file) !== local && namedOther(file));
					const unnamedOutside = [...new Set(reads)].filter(
						file => path.dirname(file) !== local && !/_[0-9a-f-]{36}\.jsonl$/.test(file),
					);
					// Without F1: the lookup finds no session, and reads neither F2 nor F4.
					await storage.unlink(f1);
					await storage.drain();
					const reads2: string[] = [];
					const notFound = await resolveResumableSession(X, cwd, undefined, spying(storage, reads2), {
						exactId: true,
					});
					const outside2 = [...new Set(reads2)].filter(file => path.dirname(file) !== local && namedOther(file));
					const unnamedOutside2 = [...new Set(reads2)].filter(
						file => path.dirname(file) !== local && !/_[0-9a-f-]{36}\.jsonl$/.test(file),
					);
					const result = {
						named: named.map(file => path.basename(file).slice(0, 26)),
						found: found ? path.basename(found.session.path).slice(0, 26) : undefined,
						foundId: found?.session.id,
						readOutside: outside.map(file => path.basename(file).slice(0, 26)),
						unnamedOutside: unnamedOutside.map(file => path.relative(getSessionsDir(), file)),
						readF4: reads.includes(f4) || reads2.includes(f4),
						notFound: notFound?.session.path,
						readOutside2: outside2.map(file => path.basename(file).slice(0, 26)),
						unnamedOutside2: unnamedOutside2.map(file => path.relative(getSessionsDir(), file)),
					};
					expect(result).toEqual({
						named: [f1, f3].map(file => path.basename(file).slice(0, 26)).sort(),
						found: path.basename(f1).slice(0, 26),
						foundId: X,
						readOutside: [],
						unnamedOutside: [],
						readF4: false,
						notFound: undefined,
						readOutside2: [],
						unnamedOutside2: [],
					});
				} finally {
					await dispose();
				}
			},
			120_000,
		);
	}
}

// ---- fuzz: storedSessionHeader, the Lua HEADER (fill, append, move) and JSON.parse, with byte order marks and depth ---
function random(seed: number): () => number {
	let t = seed >>> 0;
	return () => {
		t += 0x6d2b79f5;
		let r = Math.imul(t ^ (t >>> 15), t | 1);
		r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
		return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
	};
}

/** The deepest nesting of brackets and braces in `text`, outside its strings, counted on its own. */
function textDepth(text: string): number {
	let depth = 0;
	let deepest = 0;
	let inString = false;
	let escaped = false;
	for (const ch of text) {
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "[" || ch === "{") deepest = Math.max(deepest, ++depth);
		else if (ch === "]" || ch === "}") depth--;
	}
	return deepest;
}

/** The id row rule as the docs give it: the stored UTF-8 bytes, JSON.parse, at most 1,000 levels of nesting. */
function reference(body: string): string | undefined {
	const window = Buffer.from(body, "utf8").subarray(0, 64 * 1024);
	const parse = (bytes: Buffer): Record<string, unknown> | undefined => {
		const text = bytes.toString("utf8");
		if (textDepth(text) > 1000) return undefined;
		try {
			const value: unknown = JSON.parse(text);
			return typeof value === "object" && value !== null && !Array.isArray(value)
				? (value as Record<string, unknown>)
				: undefined;
		} catch {
			return undefined;
		}
	};
	const first = window.indexOf(10);
	if (first < 0) return undefined;
	const slot = parse(window.subarray(0, first));
	const isSlot =
		!!slot &&
		slot.type === "title" &&
		slot.v === 1 &&
		typeof slot.title === "string" &&
		typeof slot.updatedAt === "string" &&
		typeof slot.pad === "string" &&
		(slot.source === undefined || slot.source === "auto" || slot.source === "user");
	const start = isSlot ? first + 1 : 0;
	const end = isSlot ? window.indexOf(10, start) : first;
	if (end < 0) return undefined;
	const entry = parse(window.subarray(start, end));
	if (!entry || entry.type !== "session" || typeof entry.id !== "string") return undefined;
	const id = entry.id;
	if (id === "" || id.length > 255 || id.includes("\0") || !id.isWellFormed()) return undefined;
	return id.replace(/[A-Z]/g, ch => ch.toLowerCase());
}

const BOM = "\ufeff";
const nest = (depth: number, open: string, close: string): string => `${open.repeat(depth)}${close.repeat(depth)}`;
const slotLine = (extra = ""): string => `{"type":"title","v":1,"title":"t","updatedAt":"u","pad":""${extra}}\n`;
function edgeBodies(): string[] {
	const out: string[] = [];
	let n = 0;
	const h = (fields = ""): string => `{"type":"session","id":"${sid(0x7000 + ++n)}"${fields}}`;
	// Byte order marks: before the header, before a title slot, after a title slot, inside a string, after the header
	// on its line, at the start of the second line, twice, and a header naming an id that starts with one.
	out.push(`${BOM}${h()}\n${turn("t")}`);
	out.push(`${BOM}${slotLine()}${h()}\n`);
	out.push(`${slotLine()}${BOM}${h()}\n`);
	out.push(`${h(`,"s":"${BOM}"`)}\n`);
	out.push(`${h()}${BOM}\n`);
	out.push(`${h()}\n${BOM}${turn("t")}`);
	out.push(`${BOM}${BOM}${h()}\n`);
	out.push(`{"type":"session","id":"${BOM}${sid(0x7100)}"}\n`);
	out.push(`${BOM}\n${h()}\n`);
	out.push(`${slotLine().slice(0, -1)}${BOM}\n${h()}\n`);
	// Nesting 999 to 1,001 (the header object counts one level), of arrays, objects and both, in the header and in
	// the title slot, with brackets inside strings, escaped quotes, and a duplicate key whose first value is deep.
	for (const depth of [998, 999, 1000, 1001]) {
		out.push(`${h(`,"d":${nest(depth, "[", "]")}`)}\n`);
		out.push(`${h(`,"d":${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`)}\n`);
		out.push(
			`${h(`,"d":${'[{"a":'.repeat(Math.floor(depth / 2))}${depth % 2 ? "[" : ""}1${depth % 2 ? "]" : ""}${"}]".repeat(Math.floor(depth / 2))}`)}\n`,
		);
		out.push(`${slotLine(`,"d":${nest(depth, "[", "]")}`)}${h()}\n`);
		out.push(`${h(`,"s":"${"[".repeat(depth + 5)}","d":${nest(depth, "[", "]")}`)}\n`);
		out.push(`${h(`,"s":"\\"[[[","d":${nest(depth, "[", "]")}`)}\n`);
		out.push(`${h(`,"d":${nest(depth, "[", "]")},"d":1`)}\n`);
		out.push(`${h(`,"a":${nest(500, "[", "]")},"d":${nest(depth, "[", "]")}`)}\n`);
		out.push(`${BOM}${h(`,"d":${nest(depth, "[", "]")}`)}\n`);
	}
	// Bytes outside strings that JSON has no place for.
	for (const ch of ["\v", "\f", "\u00a0", "\x7f", "\u2028", "\u0085", "\0", "\x1b", "\u3000", "\ufffe"]) {
		out.push(`${ch}${h()}\n`);
		out.push(`${h()}${ch}\n`);
		out.push(`${h(`,${ch}"x":1`)}\n`);
	}
	return out;
}

function fuzzBody(r: () => number, n: number): string {
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
	const ws = (): string => pick(["", "", "", " ", "\t", "\r", " \t "]);
	const pieces = [
		"a",
		"Z",
		"é",
		"日本",
		"😀",
		"\\u00e9",
		"\\ud83d\\ude00",
		"\\ud83d",
		"\\u0000",
		"\\n",
		'\\"',
		"\\\\",
		"[",
		"{",
		"]",
		BOM,
		"\x7f",
	];
	const str = (): string => {
		let s = '"';
		for (let i = Math.floor(r() * 4); i > 0; i--)
			s += r() < 0.04 ? pick(["\t", "\x01", "\\x41", "\\u12"]) : pick(pieces);
		return `${s}"`;
	};
	const value = (depth: number): string => {
		const k = r();
		if (depth > 2 || k < 0.3) return str();
		if (k < 0.45)
			return r() < 0.08 ? pick(["01", "+1", "1.", "NaN", ".5", "-"]) : pick(["0", "-1", "1.5e3", "1e400"]);
		if (k < 0.55) return pick(["true", "false", "null"]);
		const items = Array.from({ length: Math.floor(r() * 3) }, () => value(depth + 1));
		if (k < 0.75) return `[${ws()}${items.join(`${ws()},${ws()}`)}${ws()}]`;
		return `{${items.map(item => `${str()}${ws()}:${ws()}${item}`).join(",")}}`;
	};
	const uuid = `01a1f6${(n % 256).toString(16).padStart(2, "0")}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
	const idToken = pick([
		`"${uuid}"`,
		`"${uuid}"`,
		`"${uuid.toUpperCase()}"`,
		'""',
		"12",
		`"${BOM}${uuid}"`,
		`"${uuid}\\u0000"`,
	]);
	const entries = [
		`"type"${ws()}:${ws()}${pick(['"session"', '"session"', '"session"', '"title"'])}`,
		`"id"${ws()}:${ws()}${idToken}`,
	];
	for (let i = Math.floor(r() * 4); i > 0; i--) entries.push(`${str()}${ws()}:${ws()}${value(0)}`);
	if (r() < 0.06) entries.push(`"d":${nest(pick([998, 999, 1000, 1001]), "[", "]")}`);
	if (r() < 0.04) entries.push(`"d":1`);
	for (let i = entries.length - 1; i > 0; i--) {
		const j = Math.floor(r() * (i + 1));
		[entries[i], entries[j]] = [entries[j] as string, entries[i] as string];
	}
	let line = `${ws()}{${ws()}${entries.join(`${ws()},${ws()}`)}${ws()}}${ws()}`;
	if (r() < 0.06) line = pick([BOM, "\f", "\v", "\u00a0", "\x7f"]) + line;
	if (r() < 0.04) line = `${line}${pick([BOM, "\f", "\x7f", "\0"])}`;
	let slot = "";
	const k = r();
	if (k < 0.35) {
		slot = serializeTitleSlot({
			title: pick(["T", "😀 x", `a${BOM}b`]),
			source: pick(["auto", "user", undefined] as const),
			updatedAt: "2026-12-05T00:00:02.000Z",
		});
	} else if (k < 0.42) {
		slot = pick([
			slotLine(),
			`${BOM}${slotLine()}`,
			slotLine(`,"d":${nest(pick([999, 1000]), "[", "]")}`),
			'{"type":"title","v":2,"title":"x","updatedAt":"u","pad":""}\n',
		]);
	}
	return `${slot}${line}${r() < 0.94 ? "\n" : ""}${r() < 0.5 ? turn("t") : ""}`;
}

for (const way of ["fill", "append", "move"] as const) {
	it.skipIf(!RD || !on("fuzz"))(
		`FUZZ redis ${way}: storedSessionId, the Lua HEADER and JSON.parse give each body the same row`,
		async () => {
			const r = random(way === "fill" ? 5 : way === "append" ? 9 : 13);
			const bodies = [...edgeBodies(), ...Array.from({ length: FUZZ }, (_unused, n) => fuzzBody(r, n))];
			const admin = new RedisClient(RD as string);
			const prefix = `session-id-index-fuzz-${way}:${crypto.randomUUID()}:`;
			const tally = {
				bodies: bodies.length,
				checked: 0,
				withRow: 0,
				tsVsRef: 0,
				luaVsTs: 0,
				skipped: 0,
				bom: 0,
				deep: 0,
			};
			const written = new Set<string>();
			const examples: string[] = [];
			const show = (body: string): string =>
				JSON.stringify(body.length > 140 ? `${body.slice(0, 100)}…(${body.length})` : body);
			const src = (index: number): string => `${DIR}/fz-${index}.jsonl`;
			const dst = (index: number): string => `${DIR}/moved/fz-${index}.jsonl`;
			try {
				if (way === "fill") {
					for (const [index, body] of bodies.entries()) {
						await admin.set(`${prefix}file:${src(index)}`, body);
						await admin.hset(`${prefix}meta`, src(index), "1796462400000");
						written.add(src(index));
					}
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount: 200 });
				} else {
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					const s = await RedisSessionStorage.create({ client: admin, prefix });
					for (const [index, body] of bodies.entries()) {
						if (way === "move") {
							await s.writeText(src(index), body);
							await s.rename(src(index), dst(index));
							written.add(dst(index));
							continue;
						}
						// Cut inside the header line, so the second append completes it (the script's own reading).
						const newline = body.indexOf("\n");
						const headerEnd = newline < 0 ? body.length : newline;
						let cut = Math.max(1, Math.floor(r() * (headerEnd + 1)));
						if (/[\uDC00-\uDFFF]/.test(body[cut] ?? "")) cut--;
						if (cut >= body.length || Buffer.byteLength(body.slice(0, cut)) > 64 * 1024) {
							tally.skipped++;
							continue;
						}
						await s.load({ paths: [src(index)] });
						const w = s.openWriter(src(index));
						await w.append(body.slice(0, cut));
						await w.append(body.slice(cut));
						await w.close();
						written.add(src(index));
					}
					await s.drain();
				}
				const hash = (await admin.hgetall(`${prefix}ids`)) as Record<string, string>;
				const present = new Set(
					((await admin.send("KEYS", [`${prefix}file:*`])) as string[]).map(key =>
						key.slice(`${prefix}file:`.length),
					),
				);
				for (const [index, body] of bodies.entries()) {
					const ts = storedSessionId(body);
					const ref = reference(body);
					if (ts !== undefined) tally.withRow++;
					if (body.includes(BOM)) tally.bom++;
					if (textDepth(body.split("\n")[0] ?? "") >= 999 || textDepth(body.split("\n")[1] ?? "") >= 999)
						tally.deep++;
					if (ts !== ref) {
						tally.tsVsRef++;
						if (examples.length < 15) examples.push(`ts=${ts} ref=${ref} ${show(body)}`);
					}
					const at = way === "move" ? dst(index) : src(index);
					if (!written.has(at)) continue;
					if (!present.has(at)) {
						tally.luaVsTs++;
						if (examples.length < 30) examples.push(`missing file key ${at}`);
						continue;
					}
					tally.checked++;
					const lua = hash[at];
					if ((lua ?? undefined) !== ts) {
						tally.luaVsTs++;
						if (examples.length < 30) examples.push(`lua=${lua} ts=${ts} ${show(body)}`);
					}
				}
			} finally {
				try {
					await dropKeys(admin, prefix);
				} finally {
					admin.close();
				}
			}
			expect(tally.checked).toBe(written.size);
			expect(tally.checked).toBeGreaterThan(0);
			expect(tally.withRow).toBeGreaterThan(0);
			expect({ tsVsRef: tally.tsVsRef, luaVsTs: tally.luaVsTs }).toEqual({ tsVsRef: 0, luaVsTs: 0 });
			expect(examples).toEqual([]);
		},
		900_000,
	);
}

it.skipIf(!on("fuzz"))(
	"FUZZ sqlite: a full write and an append in two pieces give each body the row JSON.parse gives",
	async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const s = (await db.open({ claims: false })) as SqlSessionStorage;
		const r = random(17);
		const bodies = [...edgeBodies(), ...Array.from({ length: Math.min(FUZZ, 1500) }, (_unused, n) => fuzzBody(r, n))];
		const tally = { bodies: bodies.length, checkedFull: 0, checkedAppend: 0, full: 0, append: 0, skipped: 0 };
		const writeErrors: string[] = [];
		const examples: string[] = [];
		const splitWritten = new Set<string>();
		for (const [index, body] of bodies.entries()) {
			const full = `${DIR}/full-${index}.jsonl`;
			const split = `${DIR}/split-${index}.jsonl`;
			try {
				await s.writeText(full, body);
			} catch (err) {
				writeErrors.push(`full ${index}: ${String((err as Error).message)}`);
				continue;
			}
			const newline = body.indexOf("\n");
			const headerEnd = newline < 0 ? body.length : body.indexOf("\n", newline + 1) < 0 ? body.length : newline;
			let cut = Math.max(1, Math.floor(r() * (headerEnd + 1)));
			if (/[\uDC00-\uDFFF]/.test(body[cut] ?? "")) cut--;
			if (cut >= body.length) {
				tally.skipped++;
				continue;
			}
			const w = s.openWriter(split);
			try {
				await w.append(body.slice(0, cut));
				await w.append(body.slice(cut));
				splitWritten.add(split);
			} catch (err) {
				writeErrors.push(`split ${index}: ${String((err as Error).message)}`);
			}
			await w.close().catch(() => undefined);
		}
		await s.drain();
		const present = new Set((await db.sql(`SELECT path FROM ${db.table}`)).map(row => String(row.path)));
		const rows = new Map(
			(await db.sql(`SELECT path, session_id FROM ${db.table}_ids`)).map(row => [
				String(row.path),
				String(row.session_id),
			]),
		);
		for (const [index, body] of bodies.entries()) {
			const ref = reference(body);
			const fullPath = `${DIR}/full-${index}.jsonl`;
			if (!present.has(fullPath)) {
				tally.full++;
				if (examples.length < 15) examples.push(`missing full row ${fullPath}`);
				continue;
			}
			tally.checkedFull++;
			const full = rows.get(fullPath);
			if (full !== ref) {
				tally.full++;
				if (examples.length < 15) examples.push(`full=${full} ref=${ref} ${JSON.stringify(body.slice(0, 100))}`);
			}
			const split = `${DIR}/split-${index}.jsonl`;
			if (!splitWritten.has(split)) continue;
			if (!present.has(split)) {
				tally.append++;
				if (examples.length < 30) examples.push(`missing split row ${split}`);
				continue;
			}
			tally.checkedAppend++;
			if (rows.get(split) !== ref) {
				tally.append++;
				if (examples.length < 30)
					examples.push(`append=${rows.get(split)} ref=${ref} ${JSON.stringify(body.slice(0, 100))}`);
			}
		}
		expect(writeErrors).toEqual([]);
		expect(tally.checkedFull).toBe(bodies.length);
		expect(tally.checkedAppend).toBe(splitWritten.size);
		expect(tally.checkedAppend).toBeGreaterThan(0);
		expect({ full: tally.full, append: tally.append }).toEqual({ full: 0, append: 0 });
		expect(examples).toEqual([]);
	},
	900_000,
);
