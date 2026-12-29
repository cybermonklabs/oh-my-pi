/**
 * Redis storage keeps the spend summary a writer publishes with each write of its journal beside the bytes: the field
 * `"\0spend\0" .. path` of the generation hash, set by the write's own script, last of its writes, bound to the key's
 * length and to the generation value that write gave the path. `readSpend` reads it in one script per call and reads
 * no byte of a journal; a summary the stored journal no longer matches (another writer's write, an older build's, a
 * script that failed after its APPEND) reads as unknown, never as a stale total.
 *
 * Every case runs on a prefix with the path index enabled and on one without: over the in-memory double
 * (`test/helpers/fake-redis.ts`), and on a Redis server when `OMP_TEST_REDIS_URL` names a throwaway one. The cases
 * that need an ACL user run on the server only.
 */
import { RedisClient } from "bun";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { encodeSpendSummary } from "@oh-my-pi/pi-coding-agent/session/session-spend";
import { createFakeRedis } from "../helpers/fake-redis";
import {
	cleanupRedisPrefix,
	createRedisUserClient,
	redisBaseKeyRules,
	redisKeyState,
} from "../helpers/redis-session-fixture";

const URL = process.env.OMP_TEST_REDIS_URL;
/** The generation hash field that keeps a path's summary is this, then the path. */
const SPEND = "\0spend\0";
const DIR = "/sessions/spend";

function header(n: number): string {
	const id = `01a1f600-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
	return `${JSON.stringify({ type: "session", version: 3, id, cwd: "/work" })}\n`;
}

function entry(text: string): string {
	const line = { type: "custom", customType: "spend", id: text.slice(0, 8), parentId: null, data: text };
	return `${JSON.stringify(line)}\n`;
}

/** One call a recorded client got: a script as `send`, its command first; the reply as JSON. */
interface Call {
	method: string;
	args: unknown[];
	reply: string;
}

/** `client`, with each call and its reply recorded in `calls`. */
function recording(client: RedisSessionStorageClient, calls: Call[]): RedisSessionStorageClient {
	const log = async <T>(method: string, args: unknown[], run: () => Promise<T>): Promise<T> => {
		const call: Call = { method, args, reply: "" };
		calls.push(call);
		const reply = await run();
		call.reply = JSON.stringify(reply ?? null);
		return reply;
	};
	return {
		send: (command, args) => log("send", [command, ...args], () => client.send(command, args)),
		get: key => log("get", [key], () => client.get(key)),
		getrange: (key, start, end) => log("getrange", [key, start, end], () => client.getrange(key, start, end)),
		strlen: key => log("strlen", [key], () => client.strlen(key)),
		set: (key, value) => log("set", [key, value], () => client.set(key, value)),
		append: (key, value) => log("append", [key, value], () => client.append(key, value)),
		scan: (cursor, ...args) => log("scan", [cursor, ...args], () => client.scan(cursor, ...args)),
		hgetall: key => log("hgetall", [key], () => client.hgetall(key)),
	};
}

/** The marker (first line) of the script `call` sent, or undefined for a call that sent none. */
function marker(call: Call): string | undefined {
	const [command, source] = call.args;
	if (call.method !== "send" || (command !== "EVAL" && command !== "EVAL_RO")) return undefined;
	return String(source).split("\n")[0];
}

const WRITE_SCRIPTS: Record<string, true> = {
	"-- OMP_APPEND": true,
	"-- OMP_WRITE_FULL": true,
	"-- OMP_STAGE_PART": true,
	"-- OMP_WRITE_STAGED": true,
	"-- OMP_UPDATE_TITLE": true,
	"-- OMP_MOVE": true,
	"-- OMP_REMOVE": true,
};

/** What `calls` sent to write: each write script's marker in order, and each call that sent no script at all. */
function sent(calls: readonly Call[]): { scripts: string[]; commands: unknown[][] } {
	const scripts: string[] = [];
	const commands: unknown[][] = [];
	for (const call of calls) {
		const script = marker(call);
		if (script === undefined) commands.push([call.method, ...call.args]);
		else if (WRITE_SCRIPTS[script]) scripts.push(script);
	}
	return { scripts, commands };
}

/** The commands a case sends as another client does: an older build's writes, and the reads that check them. */
interface Raw {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<unknown>;
	append(key: string, value: string): Promise<unknown>;
	del(key: string): Promise<unknown>;
	hget(key: string, field: string): Promise<string | null>;
	hset(key: string, field: string, value: string): Promise<unknown>;
	hdel(key: string, field: string): Promise<unknown>;
}

function serverRaw(client: RedisClient): Raw {
	return {
		get: key => client.get(key),
		set: (key, value) => client.send("SET", [key, value]),
		append: (key, value) => client.send("APPEND", [key, value]),
		del: key => client.send("DEL", [key]),
		hget: async (key, field) => (await client.send("HGET", [key, field])) as string | null,
		hset: (key, field, value) => client.send("HSET", [key, field, value]),
		hdel: (key, field) => client.send("HDEL", [key, field]),
	};
}

interface Ctx {
	prefix: string;
	/** The case's own client, unrecorded. */
	client: RedisSessionStorageClient;
	raw: Raw;
	/** Each call of the stores `open` gives on the case's own client. */
	calls: Call[];
	/** A store over the case's prefix with every key loaded, on `client` (by default the case's own, recorded). */
	open(client?: RedisSessionStorageClient): Promise<RedisSessionStorage>;
	/** The server's admin client and endpoint; none over the fake. */
	server?: { admin: RedisClient; url: string };
	cleanup: AsyncDisposableStack;
}

async function loaded(client: RedisSessionStorageClient, prefix: string): Promise<RedisSessionStorage> {
	const storage = await RedisSessionStorage.create({ client, prefix });
	await storage.refresh();
	return storage;
}

async function fakeCtx(indexed: boolean): Promise<Ctx> {
	const fake = createFakeRedis();
	const prefix = "omp-test:spend:";
	if (indexed) await RedisSessionStorage.enablePathIndex({ client: fake, prefix });
	const calls: Call[] = [];
	return {
		prefix,
		client: fake,
		raw: fake,
		calls,
		open: client => loaded(client ?? recording(fake, calls), prefix),
		cleanup: new AsyncDisposableStack(),
	};
}

async function serverCtx(url: string, indexed: boolean): Promise<Ctx> {
	const cleanup = new AsyncDisposableStack();
	const prefix = `omp-test:spend:${crypto.randomUUID()}:`;
	const admin = new RedisClient(url);
	// Registered first, so it runs last: every key of the prefix goes, then the admin client closes.
	cleanup.defer(() => cleanupRedisPrefix(admin, prefix));
	const client = new RedisClient(url);
	cleanup.defer(() => client.close());
	if (indexed) await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
	const calls: Call[] = [];
	return {
		prefix,
		client,
		raw: serverRaw(admin),
		calls,
		open: other => loaded(other ?? recording(client, calls), prefix),
		server: { admin, url },
		cleanup,
	};
}

/** The cost `readSpend` reads for `path`: a number, undefined for unknown, or "missing" for a path it leaves out. */
async function spendOf(storage: RedisSessionStorage, path: string): Promise<number | undefined | "missing"> {
	const spends = await storage.readSpend([path]);
	return spends.has(path) ? spends.get(path) : "missing";
}

/**
 * Append `lines` to `path` through one writer, all queued at once, each with its own summary: `costs[i]`, and the
 * length after it from `start`. Returns the length after the last.
 */
async function appendLines(
	storage: RedisSessionStorage,
	path: string,
	start: number,
	lines: readonly string[],
	costs: readonly number[],
): Promise<number> {
	const writer = storage.openWriter(path, { flags: "a" });
	let size = start;
	const appended = lines.map((line, i) => {
		size += Buffer.byteLength(line);
		return writer.append(line, { cost: costs[i]!, size });
	});
	try {
		await Promise.all(appended);
	} finally {
		await writer.close();
	}
	return size;
}

function commonCases(context: () => Ctx): void {
	// If this regresses, a parent reads no worker total, or one a write did not publish, or the summary rides on a
	// command after the write's script (a write between them, or a lost connection, leaves it on another state).
	it("publishes the cost passed with each committed write, in that write's own script", async () => {
		const ctx = context();
		const storage = await ctx.open();
		const path = `${DIR}/a.jsonl`;
		const generation = `${ctx.prefix}generation`;
		const lines = [header(1), entry("one"), entry("two"), entry("three")];

		ctx.calls.length = 0;
		let size = await appendLines(storage, path, 0, lines.slice(0, 1), [0.25]);
		expect(sent(ctx.calls)).toEqual({ scripts: ["-- OMP_APPEND"], commands: [] });
		expect(await spendOf(storage, path)).toBe(0.25);
		expect(await ctx.raw.hget(generation, SPEND + path)).toBe(
			`${encodeSpendSummary({ cost: 0.25, size })} ${await ctx.raw.hget(generation, path)}`,
		);

		// Three lines queued at once. Redis storage has no batch append: each line goes in a script of its own, with
		// its own summary, as the per-line fallback after a rolled-back batch appends them.
		const costs = [0.5, 0.75, 1.5];
		const start = size;
		const summaries: string[] = [];
		const before: string[] = [];
		for (const [i, line] of lines.slice(1).entries()) {
			before.push(String(size));
			size += Buffer.byteLength(line);
			summaries.push(encodeSpendSummary({ cost: costs[i]!, size })!);
		}
		ctx.calls.length = 0;
		await appendLines(storage, path, start, lines.slice(1), costs);
		expect(sent(ctx.calls)).toEqual({ scripts: Array(3).fill("-- OMP_APPEND"), commands: [] });
		const appends = ctx.calls.filter(call => marker(call) === "-- OMP_APPEND");
		// Each script's ARGV (after the command, the script, the key count and the keys): ARGV[6] is the summary, and
		// ARGV[7] the size the append expects the key to hold before its line.
		const argv = appends.map(call => call.args.slice(3 + Number(call.args[2])));
		expect(argv.map(args => args[5])).toEqual(summaries);
		expect(argv.map(args => args[6])).toEqual(before);
		expect(await spendOf(storage, path)).toBe(1.5);

		const body = `${header(1)}${entry("whole")}`;
		ctx.calls.length = 0;
		await storage.writeTextAtomic(path, body, { spendCost: 2.25 });
		expect(sent(ctx.calls)).toEqual({ scripts: ["-- OMP_WRITE_FULL"], commands: [] });
		expect(await spendOf(storage, path)).toBe(2.25);

		ctx.calls.length = 0;
		await storage.writeLinesAtomic(path, lines, { spendCost: 3.5 });
		const staged = sent(ctx.calls);
		expect({ ...staged, scripts: staged.scripts.filter(script => script !== "-- OMP_STAGE_PART") }).toEqual({
			scripts: ["-- OMP_WRITE_STAGED"],
			commands: [],
		});
		expect(await spendOf(storage, path)).toBe(3.5);

		// A whole write given no summary deletes the field, whole or staged.
		await storage.writeTextAtomic(path, body);
		expect(await spendOf(storage, path)).toBeUndefined();
		expect(await ctx.raw.hget(generation, SPEND + path)).toBeNull();
		await storage.writeLinesAtomic(path, lines, { spendCost: 4 });
		expect(await spendOf(storage, path)).toBe(4);
		await storage.writeLinesAtomic(path, lines);
		expect(await spendOf(storage, path)).toBeUndefined();
		expect(await ctx.raw.hget(generation, SPEND + path)).toBeNull();
	}, 60_000);

	// If this regresses, a parent bills a worker's old total for a journal another build rewrote, or loses the total
	// of a journal this build renamed, retitled or moved over another.
	it("reads a write by an older build as unknown, and carries a summary through this build's title update and move", async () => {
		const ctx = context();
		const storage = await ctx.open();
		const [P, Q, R, S] = ["p", "q", "r", "s"].map(name => `${DIR}/${name}.jsonl`);
		const file = (path: string) => `${ctx.prefix}file:${path}`;
		const meta = `${ctx.prefix}meta`;
		const generation = `${ctx.prefix}generation`;
		const body = (text: string) => `${header(1)}${entry(text)}`;
		const seed = async (path: string, cost: number): Promise<{ token: string; mtime: string }> => {
			await storage.writeTextAtomic(path, body("aaaa"), { spendCost: cost });
			expect(await spendOf(storage, path)).toBe(cost);
			const [token = "", mtime = ""] = String(await ctx.raw.hget(generation, path)).split(" ");
			return { token, mtime };
		};
		const later = (mtime: string, by: number) => String(Number(mtime) + by);
		const foreign: Record<string, (held: { token: string; mtime: string }) => Promise<void>> = {
			// A build before generations: APPEND, then the meta hash; the generation stays.
			"an older build's append": async ({ mtime }) => {
				await ctx.raw.append(file(P), entry("older"));
				await ctx.raw.hset(meta, P, later(mtime, 1));
			},
			// Bytes of the same length and a new mtime; the generation stays.
			"an older build's equal-length write": async ({ mtime }) => {
				await ctx.raw.set(file(P), body("bbbb"));
				await ctx.raw.hset(meta, P, later(mtime, 1));
			},
			// A build before generations deletes the journal (its bytes and its mtime: it knows no generation) and
			// writes it again at the same length; the generation and the field outlive the delete.
			"a pre-generation build's delete and equal-length re-create": async ({ mtime }) => {
				await ctx.raw.del(file(P));
				await ctx.raw.hdel(meta, P);
				await ctx.raw.set(file(P), body("cccc"));
				await ctx.raw.hset(meta, P, later(mtime, 2));
			},
			// A build that keeps generations and no spend field: an equal-length whole write in the same millisecond,
			// with a token of its own.
			"a generation build's equal-length write at the same mtime": async ({ mtime }) => {
				await ctx.raw.set(file(P), body("dddd"));
				await ctx.raw.hset(meta, P, mtime);
				await ctx.raw.hset(generation, P, `older-build-token ${mtime}`);
			},
			// The same build's title update: it keeps the token, stamps a new mtime, and carries no field.
			"a generation build's title update": async ({ token, mtime }) => {
				await ctx.raw.hset(meta, P, later(mtime, 1));
				await ctx.raw.hset(`${ctx.prefix}title`, P, JSON.stringify({ title: "Older", updatedAt: "2026-12-25" }));
				await ctx.raw.hset(generation, P, `${token} ${later(mtime, 1)}`);
			},
		};
		const outcomes: Record<string, unknown> = {};
		for (const [name, write] of Object.entries(foreign)) {
			await write(await seed(P, 1.5));
			outcomes[name] = await spendOf(storage, P);
		}
		expect(outcomes).toStrictEqual(Object.fromEntries(Object.keys(foreign).map(name => [name, undefined])));

		// This build's title update binds the summary to the generation it gives.
		await seed(P, 2.5);
		const before = await ctx.raw.hget(generation, P);
		await storage.updateSessionTitle(P, { title: "Renamed", source: "user", updatedAt: "2026-12-25T00:00:01.000Z" });
		expect(await ctx.raw.hget(generation, P)).not.toBe(before);
		expect(await spendOf(storage, P)).toBe(2.5);

		// A move carries it to the destination, bound to the generation the move gives; the source's goes.
		await storage.rename(P, Q);
		expect([...(await storage.readSpend([P, Q]))]).toEqual([[Q, 2.5]]);
		expect(await ctx.raw.hget(generation, SPEND + P)).toBeNull();

		// A move over a journal from one with no summary drops the destination's.
		await storage.writeTextAtomic(R, body("rrrr"));
		await storage.rename(R, Q);
		expect(await spendOf(storage, Q)).toBeUndefined();
		expect(await ctx.raw.hget(generation, SPEND + Q)).toBeNull();

		// A move over a journal from one with a summary carries the source's.
		await seed(Q, 3);
		await seed(S, 4.5);
		await storage.rename(S, Q);
		expect(await spendOf(storage, Q)).toBe(4.5);

		// A delete deletes it, also of a journal deleted under a session's directory.
		await storage.unlink(Q);
		expect(await spendOf(storage, Q)).toBe("missing");
		expect(await ctx.raw.hget(generation, SPEND + Q)).toBeNull();
		const parent = `${DIR}/parent.jsonl`;
		const child = `${DIR}/parent/child.jsonl`;
		await seed(parent, 1);
		await seed(child, 2);
		await storage.deleteSessionWithArtifacts(parent);
		expect(await storage.readSpend([parent, child])).toEqual(new Map());
		expect([await ctx.raw.hget(generation, SPEND + parent), await ctx.raw.hget(generation, SPEND + child)]).toEqual([
			null,
			null,
		]);
	}, 60_000);

	// If this regresses, a reader takes the time of the read for a journal with no stored mtime, or a summary this
	// build published goes stale as the clock moves.
	it("reads a journal with no stored mtime as unknown, and one this build appends to as valid whatever the clock reads", async () => {
		const ctx = context();
		const storage = await ctx.open();
		const path = `${DIR}/untimed.jsonl`;
		const generation = `${ctx.prefix}generation`;
		const body = `${header(2)}${entry("untimed")}`;
		await storage.writeTextAtomic(path, body);
		const now = 1_766_620_800_000;
		const clock = spyOn(Date, "now").mockReturnValue(now);
		try {
			// The meta hash holds no mtime for the journal; its field names a generation whose mtime is the read's time.
			await ctx.raw.hdel(`${ctx.prefix}meta`, path);
			await ctx.raw.hset(generation, path, `untimed-token ${now}`);
			const summary = encodeSpendSummary({ cost: 5, size: Buffer.byteLength(body) });
			await ctx.raw.hset(generation, SPEND + path, `${summary} untimed-token ${now}`);
			expect(await spendOf(storage, path)).toBeUndefined();

			await appendLines(storage, path, Buffer.byteLength(body), [entry("timed")], [6]);
			expect(await spendOf(storage, path)).toBe(6);
			clock.mockReturnValue(now + 3_600_000);
			expect(await spendOf(storage, path)).toBe(6);
		} finally {
			clock.mockRestore();
		}
	}, 60_000);

	// If this regresses, a parent's startup reads its workers' transcripts, or one script per worker.
	it("reads 300 journals' summaries in three scripts of 100, reading no journal byte", async () => {
		const ctx = context();
		const writer = await ctx.open();
		const paths = Array.from({ length: 300 }, (_, n) => `${DIR}/many/${String(n).padStart(3, "0")}.jsonl`);
		const pad = "x".repeat(4096);
		for (const [n, path] of paths.entries()) {
			await writer.writeTextAtomic(path, `${header(n)}${entry(pad)}`, { spendCost: n / 8 });
		}
		const calls: Call[] = [];
		const reader = await RedisSessionStorage.create({ client: recording(ctx.client, calls), prefix: ctx.prefix });
		calls.length = 0;

		const found = new Map<string, number | undefined>();
		for (let start = 0; start < paths.length; start += 100) {
			for (const [path, cost] of await reader.readSpend(paths.slice(start, start + 100))) found.set(path, cost);
		}

		expect(found).toEqual(new Map(paths.map((path, n) => [path, n / 8])));
		const fileKeys = (call: Call) => {
			const keys = call.args.slice(3, 3 + Number(call.args[2]));
			return keys.filter(key => String(key).startsWith(`${ctx.prefix}file:`)).length;
		};
		expect(calls.map(call => [call.method, marker(call), fileKeys(call)])).toEqual(
			Array(3).fill(["send", "-- OMP_READ_SPEND", 100]),
		);
		for (const call of calls) {
			expect(call.reply.includes("x".repeat(64))).toBe(false);
			expect(call.reply.length).toBeLessThan(100 * 400);
		}
	}, 120_000);
}

function serverCases(context: () => Ctx, indexed: boolean): void {
	// If this regresses, a write Redis refused costs a journal its published total, or a script that failed after its
	// APPEND or SET leaves a total that counts entries other than the ones stored.
	const refusals = indexed
		? "changes nothing when its preflight refuses a write, or Redis refuses the script's keys"
		: "reads a write that failed after its APPEND or SET as unknown, and changes nothing when Redis refuses the script's keys";
	const refused = async (): Promise<void> => {
		const ctx = context();
		const { admin, url } = ctx.server!;
		const owner = await ctx.open();
		const path = `${DIR}/refused.jsonl`;
		const body = `${header(4)}${entry("kept")}`;
		await owner.writeTextAtomic(path, body, { spendCost: 1.25 });
		const line = entry("refused");
		const user = async (rules: string[]) => {
			const made = await createRedisUserClient(admin, rules, url);
			ctx.cleanup.defer(() => made.drop());
			return ctx.open(made.client);
		};

		// Every key but the generation hash: Redis refuses each write script at its keys, before it runs.
		const denied = await user([
			...["file:*", "staging:*", "meta", "title", "ids", "id:*", "paths", "sizes", "path-index"].map(
				name => `~${ctx.prefix}${name}`,
			),
			"+@all",
		]);
		const writes: Record<string, (storage: RedisSessionStorage) => Promise<unknown>> = {
			append: storage => appendLines(storage, path, Buffer.byteLength(body), [line], [9]),
			"whole write": storage => storage.writeTextAtomic(path, `${body}${line}`, { spendCost: 9 }),
			"staged write": storage => storage.writeLinesAtomic(path, [body, line], { spendCost: 9 }),
			"title update": storage => storage.updateSessionTitle(path, { title: "No", updatedAt: "2026-12-25" }),
			move: storage => storage.rename(path, `${DIR}/elsewhere.jsonl`),
		};
		for (const [name, write] of Object.entries(writes)) {
			const before = await redisKeyState(admin, ctx.prefix);
			const failure = await write(denied).then(
				() => undefined,
				(error: unknown) => error,
			);
			await denied.drain().catch(() => undefined);
			expect({ name, failed: failure instanceof Error }).toEqual({ name, failed: true });
			expect(await redisKeyState(admin, ctx.prefix)).toEqual(before);
			expect(await spendOf(owner, path)).toBe(1.25);
		}

		// HSET of the meta hash refused: an indexed prefix's preflight refuses the append before its APPEND; an
		// unmarked prefix's script runs the APPEND, then fails at that HSET.
		const metaDenied = await user([
			`~${ctx.prefix}*`,
			"+@all",
			"-hset",
			...["generation", "title", "ids", "sizes", "path-index"].map(name => `+hset|${ctx.prefix}${name}`),
		]);
		const before = await redisKeyState(admin, ctx.prefix);
		await expect(appendLines(metaDenied, path, Buffer.byteLength(body), [line], [9])).rejects.toThrow();
		await metaDenied.drain().catch(() => undefined);
		if (indexed) {
			expect(await redisKeyState(admin, ctx.prefix)).toEqual(before);
			expect(await spendOf(owner, path)).toBe(1.25);
		} else {
			expect(await ctx.raw.get(`${ctx.prefix}file:${path}`)).toBe(`${body}${line}`);
			expect(await spendOf(owner, path)).toBeUndefined();
		}

		// The same user's whole write of bytes of the same length: an indexed prefix's preflight refuses it; an
		// unmarked prefix's script deletes the field before its SET and then fails at that HSET, leaving the meta hash
		// and the generation as they were, so only the deleted field keeps the old total off the new bytes.
		await owner.writeTextAtomic(path, body, { spendCost: 1.25 });
		const same = `${header(4)}${entry("KEPT")}`;
		const beforeWhole = await redisKeyState(admin, ctx.prefix);
		await metaDenied.writeTextAtomic(path, same, { spendCost: 9 }).catch(() => undefined);
		await metaDenied.drain().catch(() => undefined);
		if (indexed) {
			expect(await redisKeyState(admin, ctx.prefix)).toEqual(beforeWhole);
			expect(await spendOf(owner, path)).toBe(1.25);
		} else {
			expect(await ctx.raw.get(`${ctx.prefix}file:${path}`)).toBe(same);
			expect(await spendOf(owner, path)).toBeUndefined();
		}
	};
	it(refusals, refused, 60_000);

	// If this regresses, a writer or a reader narrowed to the base's keys loses the summaries, or a parent whose Redis
	// user may only read them gets none.
	it("serves a writer limited to the base's keys, and readers limited to them or to reading", async () => {
		const ctx = context();
		const { admin, url } = ctx.server!;
		const user = async (rules: string[]) => {
			const made = await createRedisUserClient(admin, rules, url);
			ctx.cleanup.defer(() => made.drop());
			return made.client;
		};
		const path = `${DIR}/base.jsonl`;
		const moved = `${DIR}/base-moved.jsonl`;
		const read = `${DIR}/read.jsonl`;
		const lines = [header(5), entry("base")];
		// A writer limited to the base's keys writes only on a prefix nobody enabled the index of (docs/session.md).
		const baseKeys = [...redisBaseKeyRules(ctx.prefix), "+@all"];
		const writer = indexed ? await ctx.open() : await ctx.open(await user(baseKeys));
		if (!indexed) {
			await appendLines(writer, path, 0, lines, [0.5, 1]);
			expect(await spendOf(writer, path)).toBe(1);
			await writer.writeTextAtomic(path, lines.join(""), { spendCost: 2 });
			expect(await spendOf(writer, path)).toBe(2);
			await writer.writeLinesAtomic(path, lines, { spendCost: 3 });
			expect(await spendOf(writer, path)).toBe(3);
			await writer.updateSessionTitle(path, { title: "Base", source: "user", updatedAt: "2026-12-25" });
			expect(await spendOf(writer, path)).toBe(3);
			await writer.rename(path, moved);
			expect(await spendOf(writer, moved)).toBe(3);
			await writer.unlink(moved);
			expect(await spendOf(writer, moved)).toBe("missing");
		}
		await writer.writeTextAtomic(read, lines.join(""), { spendCost: 4 });

		for (const rules of [
			[...redisBaseKeyRules(ctx.prefix), "+@all"],
			[`%R~${ctx.prefix}*`, "+@all"],
		]) {
			const reader = await RedisSessionStorage.create({ client: await user(rules), prefix: ctx.prefix });
			expect({ rules, spends: await reader.readSpend([read]) }).toEqual({ rules, spends: new Map([[read, 4]]) });
		}
	}, 60_000);
}

for (const indexed of [true, false]) {
	const variant = indexed ? "a prefix with the path index" : "a prefix without the path index";

	describe(`Redis spend summaries over the fake, on ${variant}`, () => {
		let ctx: Ctx;
		beforeEach(async () => {
			ctx = await fakeCtx(indexed);
		});
		afterEach(() => ctx.cleanup.disposeAsync());
		commonCases(() => ctx);
	});

	describe.skipIf(!URL)(`Redis spend summaries on a Redis server, on ${variant}`, () => {
		let ctx: Ctx;
		beforeEach(async () => {
			ctx = await serverCtx(URL ?? "", indexed);
		}, 30_000);
		afterEach(() => ctx.cleanup.disposeAsync(), 30_000);
		commonCases(() => ctx);
		serverCases(() => ctx, indexed);
	});
}
