import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionFile, probeSessionFile, visitSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import {
	cleanupRedisPrefix as cleanup,
	createRedisUserClient as userClient,
	REDIS_KEY_REFUSAL as KEY_REFUSAL,
	redisBaseKeyRules as baseKeyRules,
	redisCommandStats as commandStats,
	redisKeyState as keyState,
} from "../helpers/redis-session-fixture";

const URL = process.env.OMP_TEST_REDIS_URL;
const DIR = "/sessions/p";
const idOf = (n: number) => `01a1f600-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const bodyOf = (id: string, text: string) =>
	`${JSON.stringify({ type: "session", version: 3, id, cwd: "/work", timestamp: "2026-12-05T00:00:00.000Z" })}\n${JSON.stringify(
		{
			type: "message",
			id: `m-${id.slice(-4)}`,
			parentId: null,
			timestamp: "2026-12-05T00:00:00.000Z",
			message: { role: "user", content: text, timestamp: 1 },
		},
	)}\n`;
const fileOf = (dir: string, n: number) => `${dir}/2026-12-05T00-00-00-${String(n).padStart(3, "0")}Z_${idOf(n)}.jsonl`;
/** The scripts the base build sends; any other script is a command the base does not send. */
const BASE_SCRIPTS = new Set([
	"OMP_READ_FULL",
	"OMP_READ_SLICES",
	"OMP_READ_FROM",
	"OMP_READ_WINDOW",
	"OMP_CHECK_WINDOWS",
	"OMP_WRITE_FULL",
	"OMP_STAGE_PART",
	"OMP_WRITE_STAGED",
	"OMP_APPEND",
	"OMP_UPDATE_TITLE",
	"OMP_REMOVE",
	"OMP_MOVE",
]);
/** The other commands the base build's client sends. */
const BASE_COMMANDS = new Set(["hgetall", "scan", "strlen", "DEL"]);
/** The keys a build without the index writes under a prefix. */
const BASE_KEY = /^(file:|staging:|meta$|title$|generation$)/;
function delta(before: Record<string, number>, after: Record<string, number>, command: string): number {
	return (after[command] ?? 0) - (before[command] ?? 0);
}
function commandDeltas(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
	return Object.fromEntries(
		Object.keys(after)
			.sort()
			.map(command => [command, delta(before, after, command)] as const)
			.filter(([, count]) => count !== 0),
	);
}

interface CommandCall {
	command: string;
	frames: string[];
}
/** The path set and the size hash hold exactly the stored paths, each size equal to its key's STRLEN. */
async function consistent(client: RedisClient, prefix: string): Promise<void> {
	const keys = (await client.send("KEYS", [`${prefix}file:*`])) as string[];
	const expected = keys.map(key => key.slice(`${prefix}file:`.length)).sort();
	const paths = (await client.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[];
	expect([...paths].sort()).toEqual(expected);
	const sizes = await client.hgetall(`${prefix}sizes`);
	expect(Object.keys(sizes).sort()).toEqual(expected);
	await Promise.all(
		paths.map(async path => {
			expect(Number(sizes[path])).toBe(await client.strlen(`${prefix}file:${path}`));
		}),
	);
}
/** The keys under `prefix` that a build without the index never writes. */
async function derivedKeys(client: RedisClient, prefix: string): Promise<string[]> {
	const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
	return keys.map(key => key.slice(prefix.length)).filter(key => !BASE_KEY.test(key));
}
/** `client`, recording each command it sends: a script by its marker, else the command or method name. */
function tracing(client: RedisSessionStorageClient, trace: string[], calls?: CommandCall[]): RedisSessionStorageClient {
	return new Proxy(client, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				let command = String(property);
				if (property === "send") {
					command =
						args[0] === "EVAL"
							? String((args[1] as string[])[0])
									.split("\n")[0]
									.slice(3)
							: String(args[0]);
				}
				trace.push(command);
				calls?.push({
					command,
					frames: (new Error().stack ?? "")
						.split("\n")
						.filter(frame => frame.includes("redis-session-storage.ts")),
				});
				return value.apply(target, args);
			};
		},
	}) as RedisSessionStorageClient;
}
/** The commands of `trace` the base build does not send. */
function notInBase(trace: readonly string[]): string[] {
	return trace.filter(command =>
		command.startsWith("OMP_") ? !BASE_SCRIPTS.has(command) : !BASE_COMMANDS.has(command),
	);
}
/** The rules of a user that may read the prefix and run scripts, and write nothing. */
const readOnlyRules = (prefix: string) => [`~${prefix}*`, "+@read", "+eval", "+select", "+ping"];
/** The major version of the Redis server `client` reaches. */
async function redisMajor(client: RedisClient): Promise<number> {
	return Number(/redis_version:(\d+)/.exec(String(await client.send("INFO", ["server"])))?.[1]);
}
/**
 * Writes as a build without the index makes them: the key and its mtime, nothing else. An absent path is refused before
 * any command: Bun's client drops an undefined argument, so `hdel(meta, undefined)` would send HDEL with no field.
 */
function olderBuild(admin: RedisClient, prefix: string) {
	const key = (path: string) => {
		if (typeof path !== "string" || path === "")
			throw new Error(`olderBuild: no path to write (${JSON.stringify(path) ?? String(path)})`);
		return `${prefix}file:${path}`;
	};
	return {
		async create(path: string, text: string) {
			await admin.set(key(path), text);
			await admin.hset(`${prefix}meta`, path, String(Date.now()));
		},
		async append(path: string, text: string) {
			await admin.append(key(path), text);
			await admin.hset(`${prefix}meta`, path, String(Date.now()));
		},
		async remove(path: string) {
			await admin.send("DEL", [key(path)]);
			await admin.hdel(`${prefix}meta`, path);
		},
		async rename(from: string, to: string) {
			await admin.send("RENAME", [key(from), key(to)]);
			await admin.hdel(`${prefix}meta`, from);
			await admin.hset(`${prefix}meta`, to, String(Date.now()));
		},
	};
}
/** A store of `client` that reads `prefix` whole: every path, and each one's bytes. */
async function readAll(
	client: RedisSessionStorageClient,
	prefix: string,
	scanCount?: number,
): Promise<Record<string, string>> {
	const reader = await RedisSessionStorage.create({ client, prefix, scanCount });
	await reader.refresh();
	const found: Record<string, string> = {};
	for (const [path, text] of await Promise.all(
		reader
			.listAllSync()
			.sort()
			.map(async path => [path, await reader.readText(path)] as const),
	))
		found[path] = text;
	return found;
}
/** The stored bytes of every key of `prefix`, by path: the answer every reader must give. */
async function stored(admin: RedisClient, prefix: string): Promise<Record<string, string>> {
	const keys = ((await admin.send("KEYS", [`${prefix}file:*`])) as string[]).sort();
	return Object.fromEntries(
		await Promise.all(
			keys.map(async key => [key.slice(`${prefix}file:`.length), (await admin.get(key)) ?? ""] as const),
		),
	);
}
/** `store`'s write of `body` at `path`, once its queue settles: the error it failed with, else undefined. */
async function writeOutcome(store: RedisSessionStorage, path: string, body: string): Promise<Error | undefined> {
	try {
		await store.writeText(path, body);
		await store.drain();
		return undefined;
	} catch (failure) {
		await store.drain().catch(() => undefined);
		return failure as Error;
	}
}
/**
 * The refusal docs/session.md gives a writer that read the prefix as filling or enabled and lost the index's keys: a
 * `NOPERM` error that names the prefix and says to restart the writer, caused by Redis's refusal of a declared key.
 */
function expectRestartRefusal(error: Error | undefined, prefix: string): void {
	expect(error?.message).toMatch(/^NOPERM /);
	expect(error?.message).toContain(prefix);
	expect(error?.message).toMatch(/restart the writer/i);
	expect((error?.cause as Error | undefined)?.message).toMatch(KEY_REFUSAL);
}
/**
 * `client` whose enabling step pauses after a fill batch's reply: the first one, or with `until` the first after which
 * the prefix's path set holds at least `until.indexed` paths. `paused` resolves there, and the step goes on once
 * `release` resolves, or stops there (rejects) when `stop` is set. A SCAN reply holds only the keys of the prefix its
 * COUNT samples met, one or none on a keyspace crowded with other prefixes' keys, so a row that acts on the paths the
 * paused fill indexed names how many it needs.
 */
function pausingFill(client: RedisClient, until?: { prefix: string; indexed: number }) {
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const control = { stop: false, batches: 0 };
	let pausedOnce = false;
	const proxy = new Proxy(client, {
		get(target, property) {
			if (property === "send")
				return async (command: string, args: string[]) => {
					const reply = await target.send(command, args);
					if (command === "EVAL" && args[0].startsWith("-- OMP_FILL_INDEX\n")) {
						control.batches++;
						const due =
							!pausedOnce &&
							(!until || Number(await target.send("ZCARD", [`${until.prefix}paths`])) >= until.indexed);
						if (due) {
							pausedOnce = true;
							paused.resolve();
							await release.promise;
							if (control.stop) throw new Error("Stopped the fill between batches");
						}
					}
					return reply;
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as RedisSessionStorageClient;
	return { client: proxy, paused: paused.promise, release: release.resolve, control };
}
/**
 * `client` whose SCAN replies each hold at most one key, the rest of a server reply kept for the next call: what Redis
 * answers to a MATCH when the keyspace is crowded with other prefixes' keys and each reply's COUNT samples hold few of
 * this prefix's keys.
 */
function oneKeyScans(client: RedisClient): RedisClient {
	const HELD = "held";
	let held: string[] = [];
	let after = "0";
	return new Proxy(client, {
		get(target, property) {
			if (property === "scan")
				return async (cursor: string, ...args: string[]) => {
					if (cursor !== HELD) [after, held] = await target.scan(cursor, ...args);
					const reply = held.splice(0, 1);
					return [held.length > 0 ? HELD : after, reply];
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
/**
 * `omp <args>` from `/work`, its session flags resolved as the CLI resolves them (`createSessionManager`), with
 * `storage` as the process's default store and an agent directory of its own: the file of the session it opened,
 * which it then closes. A session whose recorded directory is missing opens where it is stored.
 *
 * Redis takes no ownership lease, so every resume the command makes here is one `omp --resume` refuses without
 * `--allow-unleased-resume` (`SessionStoreUnleasedError`). These cases drive the resume command on purpose, to
 * count what it sends, so they pass that flag exactly as a person resuming a Redis session must.
 */
async function cliSession(
	storage: RedisSessionStorage,
	args: string[],
	inspect?: (manager: SessionManager) => void | Promise<void>,
	prepare?: () => Promise<void>,
): Promise<string | undefined> {
	const previousStorage = defaultSessionStorage();
	await using cleanup = new AsyncDisposableStack();
	using agent = TempDir.createSync("@redis-path-index-cli-");
	useAgentDir(cleanup, agent.join("agent"));
	setDefaultSessionStorage(storage);
	try {
		await prepare?.();
		const manager = await createSessionManager(
			parseArgs([...args, "--allow-unleased-resume"]),
			"/work",
			Settings.isolated({ "marketplace.autoUpdate": "off" }),
			async () => "keep",
		);
		try {
			if (manager) await inspect?.(manager);
			return manager?.getSessionFile();
		} finally {
			await manager?.close();
		}
	} finally {
		setDefaultSessionStorage(previousStorage);
	}
}

it.skipIf(!URL)(
	"on a prefix nobody enabled, the head reads with SCAN and STRLEN as the base does, sends at most one command per operation the base does not send, and writes no key the base does not write",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-off:${crypto.randomUUID()}:`;
		try {
			const seeded = [
				fileOf(DIR, 1),
				fileOf(`${DIR}/nested`, 2),
				fileOf(`${DIR} b`, 3),
				fileOf("/sessions/other", 4),
			];
			for (const [n, path] of seeded.entries()) {
				await admin.set(`${prefix}file:${path}`, bodyOf(idOf(n + 1), `legacy ${n} €`));
				await admin.hset(`${prefix}meta`, path, "1234");
			}
			const traces: Record<
				string,
				{ trace: string[]; calls: CommandCall[]; infoDelta: Record<string, number>; scan: number; strlen: number }
			> = {};
			const trace: string[] = [];
			const calls: CommandCall[] = [];
			const client = tracing(admin, trace, calls);
			let store!: RedisSessionStorage;
			const step = async (name: string, run: (client: RedisSessionStorageClient) => Promise<void>) => {
				trace.length = 0;
				calls.length = 0;
				const before = await commandStats(admin);
				await run(client);
				await store.drain();
				const after = await commandStats(admin);
				traces[name] = {
					trace: [...trace],
					calls: [...calls],
					infoDelta: commandDeltas(before, after),
					scan: delta(before, after, "scan"),
					strlen: delta(before, after, "strlen"),
				};
			};
			await step("start", async client => {
				store = await RedisSessionStorage.create({ client, prefix });
				await store.refresh({ dirs: [DIR] });
			});
			expect(store.listFilesSync(DIR, "*.jsonl")).toEqual([seeded[0]]);
			expect(store.listFilesSync(`${DIR}/nested`, "*.jsonl")).toEqual([seeded[1]]);
			await step("resume", async client => {
				// The CLI's own resume, `omp --resume <id> --session-dir <dir>`, on a store of its own.
				const reader = await RedisSessionStorage.create({ client, prefix });
				const resumed = await cliSession(reader, ["--resume", idOf(1), "--session-dir", DIR]);
				expect(resumed).toBe(seeded[0]);
				expect(await reader.readText(seeded[0])).toBe(bodyOf(idOf(1), "legacy 0 €"));
			});
			await step("append", async () => {
				const writer = store.openWriter(seeded[0]);
				await writer.append("appended €\n");
				await writer.close();
			});
			await step("delete", async () => {
				await store.unlink(seeded[1]);
				await store.drain();
			});
			await step("whole list", async client => {
				const reader = await RedisSessionStorage.create({ client, prefix });
				await reader.refresh();
				expect(reader.listAllSync().sort()).toEqual([seeded[0], seeded[2], seeded[3]].sort());
			});
			console.log("REDIS_OFF_TRACES", JSON.stringify(traces));
			for (const { trace } of Object.values(traces)) expect(notInBase(trace).length).toBeLessThanOrEqual(1);
			// The whole list is the base's read: the meta hash, SCAN, and one STRLEN per key, after the mark's check.
			const whole = traces["whole list"];
			expect(whole.trace.filter(command => command !== "scan")).toEqual([
				"OMP_LOAD_INDEX",
				"hgetall",
				"strlen",
				"strlen",
				"strlen",
			]);
			expect(whole.scan).toBeGreaterThan(0);
			expect(whole.strlen).toBe(3);
			expect(traces.start.scan).toBeGreaterThan(0);
			expect(traces.append.trace).toEqual(["OMP_APPEND"]);
			expect(traces.delete.trace).toEqual(["OMP_REMOVE"]);
			expect(await derivedKeys(admin, prefix)).toEqual([]);
			expect(await stored(admin, prefix)).toEqual({
				[seeded[0]]: `${bodyOf(idOf(1), "legacy 0 €")}appended €\n`,
				[seeded[2]]: bodyOf(idOf(3), "legacy 2 €"),
				[seeded[3]]: bodyOf(idOf(4), "legacy 3 €"),
			});
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"the old two-call resume composition sends 2 commands the base does not send and fails the CLI resume's at-most-one bound (control)",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-old-resume:${crypto.randomUUID()}:`;
		try {
			const file = fileOf(DIR, 1);
			await admin.set(`${prefix}file:${file}`, bodyOf(idOf(1), "old composition"));
			const trace: string[] = [];
			const reader = await RedisSessionStorage.create({ client: tracing(admin, trace), prefix });
			await reader.refresh({ dirs: [DIR] });
			const resumed = await resolveResumableSession(idOf(1), "/work", DIR, reader, {
				exactId: true,
				allowGlobalFallback: false,
				refresh: false,
			});
			expect(resumed?.session.path).toBe(file);
			const extra = notInBase(trace);
			console.log("REDIS_OLD_RESUME_CONTROL", JSON.stringify({ trace, extra, bound: 1 }));
			expect(extra).toEqual(["OMP_SCOPE_ROWS", "OMP_ID_PATHS"]);
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a fresh CLI resume after an earlier resume prepared the scope finds a differently named header-id file when another client enabled the prefix between them",
	async () => {
		const admin = new RedisClient(URL!);
		const operator = new RedisClient(URL!);
		const prefix = `omp-test:path-resume-enable:${crypto.randomUUID()}:`;
		try {
			// A generated name for another id is not an unnamed local candidate. Only a live id-table read finds it.
			const file = fileOf(DIR, 2);
			const body = bodyOf(idOf(1), "header id under another name");
			await admin.set(`${prefix}file:${file}`, body);
			const trace: string[] = [];
			const reader = await RedisSessionStorage.create({ client: tracing(admin, trace), prefix });
			await expect(cliSession(reader, ["--resume", idOf(1), "--session-dir", DIR])).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: `Session "${idOf(1)}" not found.`,
			});
			expect(reader.isLoaded(file)).toBe(true);
			expect(reader.listFilesSync(DIR, "*.jsonl")).toEqual([file]);
			expect(await admin.get(`${prefix}path-index`)).toBeNull();
			await RedisSessionStorage.enablePathIndex({ client: operator, prefix });
			expect(await admin.get(`${prefix}path-index`)).toMatch(/^done:/);
			trace.length = 0;
			const before = await commandStats(admin);
			expect(await cliSession(reader, ["--resume", idOf(1), "--session-dir", DIR])).toBe(file);
			const after = await commandStats(admin);
			expect(await reader.readText(file)).toBe(body);
			expect(notInBase(trace).length).toBeLessThanOrEqual(1);
			expect(delta(before, after, "scan")).toBe(0);
			console.log("REDIS_RESUME_AFTER_ENABLE", JSON.stringify({ file, trace, scan: delta(before, after, "scan") }));
		} finally {
			operator.close();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a writer whose ACL allows only the base's keys keeps working, one refused script more per operation, and writes no other key",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-limited:${crypto.randomUUID()}:`;
		const limited = await userClient(admin, [...baseKeyRules(prefix), "+@all"]);
		try {
			const refusals: string[] = [];
			const trace: string[] = [];
			const traced = tracing(limited.client, trace);
			const client = new Proxy(traced, {
				get(target, property) {
					if (property === "send")
						return (command: string, args: string[]) =>
							target.send(command, args).catch((error: unknown) => {
								refusals.push(String((error as Error).message));
								throw error;
							});
					return Reflect.get(target, property, target);
				},
			}) as RedisSessionStorageClient;
			const startBefore = await commandStats(admin);
			const store = await RedisSessionStorage.create({ client, prefix });
			await store.load({ dirs: [DIR] });
			const startAfter = await commandStats(admin);
			const operations: Record<string, string[]> = { start: [...trace] };
			const infoDeltas: Record<string, Record<string, number>> = { start: commandDeltas(startBefore, startAfter) };
			const refusedByOperation: Record<string, number> = { start: refusals.length };
			const step = async (name: string, run: () => Promise<unknown>) => {
				trace.length = 0;
				const beforeRefusals = refusals.length;
				const before = await commandStats(admin);
				await run();
				await store.drain();
				const after = await commandStats(admin);
				infoDeltas[name] = commandDeltas(before, after);
				operations[name] = [...trace];
				refusedByOperation[name] = refusals.length - beforeRefusals;
			};
			const a = fileOf(DIR, 1);
			const b = fileOf(DIR, 2);
			await step("write", () => store.writeText(a, bodyOf(idOf(1), "written")));
			await step("append", async () => {
				const writer = store.openWriter(a);
				await writer.append("appended\n");
				await writer.close();
			});
			await step("staged", () => store.writeLinesAtomic(b, [bodyOf(idOf(2), "staged 😀")]));
			await step("move", () => store.rename(b, `${DIR}/moved.jsonl`));
			await step("read", () => store.readText(a));
			await step("chunks", async () => {
				for await (const _ of store.readChunks(a)) {
				}
			});
			await step("delete", () => store.unlink(`${DIR}/moved.jsonl`));
			await step("whole list", () => store.refresh());
			console.log(
				"REDIS_LIMITED_WRITER",
				JSON.stringify({ operations, infoDeltas, refusedByOperation, refusals: [...new Set(refusals)] }),
			);
			for (const commands of Object.values(operations)) expect(notInBase(commands).length).toBeLessThanOrEqual(1);
			for (const refused of Object.values(refusedByOperation)) expect(refused).toBeLessThanOrEqual(1);
			expect(refusals.length).toBeGreaterThan(0);
			for (const refusal of refusals) expect(refusal).toMatch(/^NOPERM /);
			expect(store.listAllSync()).toEqual([a]);
			expect(await stored(admin, prefix)).toEqual({ [a]: `${bodyOf(idOf(1), "written")}appended\n` });
			expect(await derivedKeys(admin, prefix)).toEqual([]);
		} finally {
			await limited.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"an enabled prefix: a directory is one ZRANGEBYLEX of its own paths, the whole list one read of the set and the size hash, and no step runs SCAN",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-index:${crypto.randomUUID()}:`;
		try {
			const old = [
				fileOf(DIR, 1),
				fileOf(`${DIR}/nested`, 2),
				fileOf(`${DIR} b`, 3),
				fileOf(`${DIR}0`, 4),
				fileOf(`${DIR}-x`, 5),
				fileOf("/sessions/other", 6),
				`${DIR}/\tlow.jsonl`,
			];
			for (const [n, path] of old.entries()) {
				await admin.set(`${prefix}file:${path}`, bodyOf(idOf(n + 1), `legacy ${path} €`));
				await admin.hset(`${prefix}meta`, path, "1234");
			}
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount: 2 });
			await consistent(admin, prefix);
			expect(await admin.get(`${prefix}path-index`)).toMatch(/^done:/);
			const scoped: unknown[] = [];
			const recorded = new Proxy(admin, {
				get(target, property) {
					if (property === "send")
						return async (command: string, args: string[]) => {
							const result = await target.send(command, args);
							if (command === "EVAL" && args[0].startsWith("-- OMP_SCOPE_ROWS\n")) scoped.push(result);
							return result;
						};
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as RedisSessionStorageClient;
			let before = await commandStats(admin);
			const reopened = await RedisSessionStorage.create({ client: recorded, prefix });
			await reopened.refresh({ dirs: [DIR] });
			let after = await commandStats(admin);
			const inDir = old.filter(path => path.startsWith(`${DIR}/`)).sort();
			expect(scoped).toHaveLength(1);
			const [flag, rows] = scoped[0] as [number, string[]];
			expect(flag).toBe(1);
			expect(rows.filter((_, i) => i % 3 === 0).sort()).toEqual(inDir);
			expect(delta(before, after, "zrangebylex")).toBe(1);
			expect(delta(before, after, "scan")).toBe(0);
			expect(delta(before, after, "strlen")).toBe(0);
			before = await commandStats(admin);
			await reopened.refresh();
			after = await commandStats(admin);
			expect(reopened.listAllSync().sort()).toEqual([...old].sort());
			const whole = {
				eval: delta(before, after, "eval"),
				zrange: delta(before, after, "zrange"),
				hgetall: delta(before, after, "hgetall"),
				hget: delta(before, after, "hget"),
				exists: delta(before, after, "exists"),
				strlen: delta(before, after, "strlen"),
				scan: delta(before, after, "scan"),
			};
			console.log("REDIS_WHOLE_INDEX", JSON.stringify({ paths: old.length, ...whole }));
			// One script: one ZRANGE of the set, one HGETALL of sizes and one of modification times, no command per path.
			expect(whole).toEqual({ eval: 1, zrange: 1, hgetall: 2, hget: 0, exists: 0, strlen: 0, scan: 0 });
			await admin.hdel(`${prefix}sizes`, old[0]);
			before = await commandStats(admin);
			await reopened.refresh();
			after = await commandStats(admin);
			expect(delta(before, after, "strlen")).toBe(1);
			expect(reopened.statSync(old[0]).size).toBe(Buffer.byteLength(bodyOf(idOf(1), `legacy ${old[0]} €`)));
			// A write repairs the missing size row.
			await reopened.writeText(old[0], bodyOf(idOf(1), "repaired"));
			await reopened.drain();
			const steps: Record<string, { scan: number; strlen: number }> = {};
			const step = async (name: string, run: () => Promise<unknown>) => {
				const at = await commandStats(admin);
				await run();
				const end = await commandStats(admin);
				steps[name] = { scan: delta(at, end, "scan"), strlen: delta(at, end, "strlen") };
			};
			let resumed!: RedisSessionStorage;
			await step("start", async () => {
				resumed = await RedisSessionStorage.create({ client: admin, prefix });
				await resumed.load({ dirs: [DIR] });
			});
			await step("resume", async () => {
				const found = await resolveResumableSession(idOf(1), "/work", DIR, resumed, {
					exactId: true,
					allowGlobalFallback: false,
				});
				expect(found?.session.path).toBe(old[0]);
				expect(await resumed.readText(old[0])).toBe(bodyOf(idOf(1), "repaired"));
			});
			await step("append", async () => {
				const writer = resumed.openWriter(old[0]);
				await writer.append("appended €\n");
				await writer.close();
			});
			await resumed.writeLinesAtomic(`${DIR}/staged.jsonl`, [bodyOf(idOf(8), "streamed 😀")]);
			await resumed.writeText(`${DIR}/empty.jsonl`, "");
			await resumed.rename(`${DIR}/staged.jsonl`, `${DIR}/moved.jsonl`);
			await resumed.writeText(`${DIR}/parent.jsonl`, bodyOf(idOf(9), "parent"));
			await resumed.writeText(`${DIR}/parent/Child.jsonl`, bodyOf(idOf(10), "child"));
			await step("delete", async () => {
				await resumed.deleteSessionWithArtifacts(`${DIR}/parent.jsonl`);
				await resumed.unlink(`${DIR}/empty.jsonl`);
				await resumed.drain();
			});
			await step("whole list", () => resumed.refresh());
			console.log("REDIS_ENABLED_STEPS", JSON.stringify(steps));
			for (const counts of Object.values(steps)) expect(counts.scan).toBe(0);
			expect(steps["whole list"].strlen).toBe(0);
			await consistent(admin, prefix);
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"on an enabled prefix a user that cannot write starts and resumes with the stored contents and no SCAN or STRLEN, and its writes stay refused",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-read-only:${crypto.randomUUID()}:`;
		const readOnly = await userClient(admin, readOnlyRules(prefix));
		try {
			const files = [fileOf(DIR, 1), fileOf(DIR, 2)];
			for (const [n, path] of files.entries()) {
				await admin.set(`${prefix}file:${path}`, bodyOf(idOf(n + 1), `stored ${n}`));
				await admin.hset(`${prefix}meta`, path, "1234");
			}
			const disabledKeys = await keyState(admin, prefix);
			const disabledBefore = await commandStats(admin);
			const disabled = await RedisSessionStorage.create({ client: readOnly.client, prefix });
			await disabled.refresh();
			expect(disabled.listAllSync().sort()).toEqual([...files].sort());
			for (const [n, path] of files.entries())
				expect(await disabled.readText(path)).toBe(bodyOf(idOf(n + 1), `stored ${n}`));
			const disabledAfter = await commandStats(admin);
			console.log(
				"REDIS_READ_ONLY_DISABLED",
				JSON.stringify({
					scan: delta(disabledBefore, disabledAfter, "scan"),
					strlen: delta(disabledBefore, disabledAfter, "strlen"),
				}),
			);
			expect(delta(disabledBefore, disabledAfter, "scan")).toBeGreaterThan(0);
			expect(await keyState(admin, prefix)).toEqual(disabledKeys);
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const before = await commandStats(admin);
			const reader = await RedisSessionStorage.create({ client: readOnly.client, prefix });
			await reader.load({ dirs: [DIR] });
			const found = await resolveResumableSession(idOf(2), "/work", DIR, reader, {
				exactId: true,
				allowGlobalFallback: false,
			});
			expect(found?.session.path).toBe(files[1]);
			expect(await reader.readText(files[1])).toBe(bodyOf(idOf(2), "stored 1"));
			const chunks: Uint8Array[] = [];
			for await (const chunk of reader.readChunks(files[1])) chunks.push(chunk);
			expect(Buffer.concat(chunks).toString("utf8")).toBe(bodyOf(idOf(2), "stored 1"));
			const after = await commandStats(admin);
			const counts = { scan: delta(before, after, "scan"), strlen: delta(before, after, "strlen") };
			const keys = await keyState(admin, prefix);
			const refused = await reader.writeText(fileOf(DIR, 3), bodyOf(idOf(3), "refused")).then(
				() => undefined,
				(error: unknown) => String((error as Error).message),
			);
			await reader.drain().catch(() => undefined);
			console.log("REDIS_READ_ONLY_ENABLED", JSON.stringify({ ...counts, refused }));
			expect(counts).toEqual({ scan: 0, strlen: 0 });
			expect(refused).toBeDefined();
			expect(await keyState(admin, prefix)).toEqual(keys);
		} finally {
			await readOnly.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a paused fill: readers stay complete with SCAN while a writer keeps the index; a stopped fill counts as not done; the step run again finishes it",
	async () => {
		const admin = new RedisClient(URL!);
		const stepClient = new RedisClient(URL!);
		const prefix = `omp-test:path-paused:${crypto.randomUUID()}:`;
		const readOnly = await userClient(admin, readOnlyRules(prefix));
		const pause = pausingFill(stepClient);
		let filling: Promise<unknown> | undefined;
		try {
			const files = Array.from({ length: 513 }, (_, n) => fileOf(DIR, n));
			await Promise.all(
				files.map(async (path, n) => {
					await admin.set(`${prefix}file:${path}`, bodyOf(idOf(n), `legacy ${n} € 😀`));
					await admin.hset(`${prefix}meta`, path, "1234");
				}),
			);
			filling = RedisSessionStorage.enablePathIndex({ client: pause.client, prefix, scanCount: 32 }).then(
				() => undefined,
				(error: unknown) => error,
			);
			await Promise.race([
				pause.paused,
				filling.then(error => {
					throw error ?? new Error("The fill finished without pausing");
				}),
			]);
			// Before any concurrent write, an unfinished index must not hide any seeded session.
			expect(await readAll(readOnly.client, prefix, 32)).toEqual(await stored(admin, prefix));
			expect(await admin.get(`${prefix}path-index`)).toMatch(/^filling:/);
			const partial = Number(await admin.send("ZCARD", [`${prefix}paths`]));
			expect(partial).toBeGreaterThan(0);
			expect(partial).toBeLessThan(files.length);
			// A writer of the head keeps the index while the fill is paused.
			const writer = await RedisSessionStorage.create({ client: admin, prefix });
			await writer.load({ dirs: [DIR] });
			const created = fileOf(DIR, 600);
			const appended = files[files.length - 1];
			const renamedFrom = files[files.length - 2];
			const renamedTo = `${DIR}/renamed.jsonl`;
			const deleted = files[files.length - 3];
			await writer.writeText(created, bodyOf(idOf(600), "created"));
			const append = writer.openWriter(appended);
			await append.append("appended €\n");
			await append.close();
			await writer.rename(renamedFrom, renamedTo);
			await writer.unlink(deleted);
			await writer.drain();
			const sizes = await admin.hgetall(`${prefix}sizes`);
			const paths = new Set((await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[]);
			for (const path of [created, renamedTo, appended]) {
				expect(paths.has(path)).toBe(true);
				expect(Number(sizes[path])).toBe(await admin.strlen(`${prefix}file:${path}`));
			}
			for (const path of [deleted, renamedFrom]) {
				expect(paths.has(path)).toBe(false);
				expect(sizes[path]).toBeUndefined();
			}
			const live = await stored(admin, prefix);
			expect(Object.keys(live)).not.toContain(deleted);
			const read = async (phase: string, done: boolean) => {
				const keys = await keyState(admin, prefix);
				const before = await commandStats(admin);
				expect(await readAll(readOnly.client, prefix, 32)).toEqual(live);
				const after = await commandStats(admin);
				const counts = { scan: delta(before, after, "scan"), strlen: delta(before, after, "strlen") };
				console.log(
					"REDIS_PAUSED_FILL",
					JSON.stringify({ phase, partial, live: Object.keys(live).length, ...counts }),
				);
				expect(await keyState(admin, prefix)).toEqual(keys);
				if (done) expect(counts).toEqual({ scan: 0, strlen: 0 });
				else expect(counts.scan).toBeGreaterThan(0);
			};
			await read("paused", false);
			pause.control.stop = true;
			pause.release();
			expect(await filling).toBeInstanceOf(Error);
			expect(await admin.get(`${prefix}path-index`)).toMatch(/^filling:/);
			await read("stopped", false);
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount: 32 });
			expect(await admin.get(`${prefix}path-index`)).toMatch(/^done:/);
			await consistent(admin, prefix);
			await read("completed", true);
		} finally {
			pause.release();
			if (filling) await filling;
			stepClient.close();
			await readOnly.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"the disabling step: a store opened before it and a new one read the older build's writes with SCAN; enabling again rebuilds from the keys",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-disable:${crypto.randomUUID()}:`;
		try {
			const older = olderBuild(admin, prefix);
			const files = Array.from({ length: 6 }, (_, n) => fileOf(DIR, n));
			for (const [n, path] of files.entries()) await older.create(path, bodyOf(idOf(n), `seeded ${n}`));
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const opened = await RedisSessionStorage.create({ client: admin, prefix });
			await opened.refresh();
			expect(opened.listAllSync().sort()).toEqual([...files].sort());
			await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
			expect(await derivedKeys(admin, prefix)).toEqual([]);
			await older.create(fileOf(DIR, 20), bodyOf(idOf(20), "older create"));
			await older.append(files[0], "older append\n");
			await older.remove(files[1]);
			await older.rename(files[2], `${DIR}/older-renamed.jsonl`);
			const answer = await stored(admin, prefix);
			let before = await commandStats(admin);
			await opened.refresh();
			const fromOpened: Record<string, string> = {};
			for (const path of opened.listAllSync().sort()) fromOpened[path] = await opened.readText(path);
			const fromNew = await readAll(admin, prefix);
			let after = await commandStats(admin);
			expect(fromOpened).toEqual(answer);
			expect(fromNew).toEqual(answer);
			expect(delta(before, after, "scan")).toBeGreaterThan(0);
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			await consistent(admin, prefix);
			before = await commandStats(admin);
			expect(await readAll(admin, prefix)).toEqual(answer);
			after = await commandStats(admin);
			expect(delta(before, after, "scan")).toBe(0);
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

/**
 * An enabling step, its fill on `stepClient`, that a disabling step overtakes while the fill is paused; the older build
 * then removes, appends to and renames three paths the paused fill indexed. The fill pauses only once its index holds
 * those three: its first batch may hold fewer.
 */
async function overtakenFill(stepClient: RedisClient): Promise<void> {
	const admin = new RedisClient(URL!);
	const prefix = `omp-test:path-overtaken:${crypto.randomUUID()}:`;
	const pause = pausingFill(stepClient, { prefix, indexed: 3 });
	let filling: Promise<unknown> | undefined;
	try {
		const older = olderBuild(admin, prefix);
		const files = Array.from({ length: 100 }, (_, n) => fileOf(DIR, n));
		for (const [n, path] of files.entries()) await older.create(path, bodyOf(idOf(n), `seeded ${n}`));
		await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
		await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
		filling = RedisSessionStorage.enablePathIndex({ client: pause.client, prefix, scanCount: 10 }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await Promise.race([
			pause.paused,
			filling.then(error => {
				throw error ?? new Error("The fill finished without pausing");
			}),
		]);
		const indexed = (await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[];
		expect(indexed.length).toBeGreaterThanOrEqual(3);
		const [removed, appended, renamed] = indexed;
		await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
		await older.remove(removed);
		await older.append(appended, "older append\n");
		await older.rename(renamed, `${DIR}/older-renamed.jsonl`);
		const derived = await keyState(admin, prefix);
		pause.release();
		const error = await filling;
		console.log(
			"REDIS_OVERTAKEN_REPLY",
			JSON.stringify({
				error: error === undefined ? null : String(error),
				mark: await admin.get(`${prefix}path-index`),
				paths: await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"]),
				sizes: await admin.hgetall(`${prefix}sizes`),
			}),
		);
		expect(error).toBeInstanceOf(Error);
		expect(String((error as Error).message)).toContain("overtook");
		expect(await keyState(admin, prefix)).toEqual(derived);
		expect(await admin.get(`${prefix}path-index`)).toBeNull();
		const answer = await stored(admin, prefix);
		const before = await commandStats(admin);
		expect(await readAll(admin, prefix)).toEqual(answer);
		const after = await commandStats(admin);
		expect(delta(before, after, "scan")).toBeGreaterThan(0);
		await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
		await consistent(admin, prefix);
		console.log(
			"REDIS_OVERTAKEN_STEP",
			JSON.stringify({ batches: pause.control.batches, indexed: indexed.length, error: String(error) }),
		);
	} finally {
		pause.release();
		if (filling) await filling;
		stepClient.close();
		await cleanup(admin, prefix);
	}
}

it.skipIf(!URL)(
	"an enabling step a disabling step overtook changes nothing more and records no done mark; a new step rebuilds from the keys",
	() => overtakenFill(new RedisClient(URL!)),
	60_000,
);

it.skipIf(!URL)(
	"an enabling step a disabling step overtook while each SCAN reply holds one key, as on a crowded keyspace, changes nothing more and records no done mark; a new step rebuilds from the keys",
	() => overtakenFill(oneKeyScans(new RedisClient(URL!))),
	60_000,
);

it.skipIf(!URL)(
	"the older build's writes refuse an absent path before they send a command",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:older-absent:${crypto.randomUUID()}:`;
		try {
			const older = olderBuild(admin, prefix);
			const absent = undefined as unknown as string;
			const before = await commandStats(admin);
			for (const write of [
				() => older.remove(absent),
				() => older.rename(absent, `${DIR}/to.jsonl`),
				() => older.rename(fileOf(DIR, 1), absent),
				() => older.append(absent, "text\n"),
				() => older.create(absent, "text\n"),
				() => older.remove(""),
			])
				await expect(write()).rejects.toThrow("olderBuild: no path to write");
			const after = await commandStats(admin);
			for (const command of ["set", "append", "hset", "del", "hdel", "rename"])
				expect({ command, sent: delta(before, after, command) }).toEqual({ command, sent: 0 });
			expect(await admin.send("KEYS", [`${prefix}*`])).toEqual([]);
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

for (const badIndex of ["paths", "sizes"]) {
	it.skipIf(!URL)(
		`a fill refuses a wrongly typed ${badIndex} index before changing either index`,
		async () => {
			const admin = new RedisClient(URL!);
			const prefix = `omp-test:fill-types:${crypto.randomUUID()}:`;
			const stepClient = new RedisClient(URL!);
			const pause = pausingFill(stepClient);
			let filling: Promise<unknown> | undefined;
			try {
				await Promise.all(
					Array.from({ length: 100 }, async (_, n) => {
						await admin.set(`${prefix}file:${fileOf(DIR, n)}`, bodyOf(idOf(n), `legacy ${n}`));
						await admin.hset(`${prefix}meta`, fileOf(DIR, n), "1234");
					}),
				);
				filling = RedisSessionStorage.enablePathIndex({ client: pause.client, prefix, scanCount: 2 }).then(
					() => undefined,
					(error: unknown) => error,
				);
				await Promise.race([
					pause.paused,
					filling.then(error => {
						throw error ?? new Error("The fill finished without pausing");
					}),
				]);
				// Stop the real operator step after one batch; a later step must reuse that incomplete token.
				pause.control.stop = true;
				pause.release();
				expect(await filling).toBeInstanceOf(Error);
				await admin.set(`${prefix}${badIndex}`, "wrong-type");
				const before = await keyState(admin, prefix);
				await expect(RedisSessionStorage.enablePathIndex({ client: admin, prefix })).rejects.toThrow("WRONGTYPE");
				expect(await keyState(admin, prefix)).toEqual(before);
			} finally {
				pause.release();
				if (filling) await filling;
				stepClient.close();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

it.skipIf(!URL)(
	"with the size hash of the wrong type on an enabled prefix, a write of a new path fails and leaves the keys, the set and the hash as they were",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:write-types:${crypto.randomUUID()}:`;
		try {
			await admin.set(`${prefix}file:${DIR}/legacy.jsonl`, bodyOf(idOf(1), "legacy"));
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			await admin.send("DEL", [`${prefix}sizes`]);
			await admin.set(`${prefix}sizes`, "wrong-type");
			const store = await RedisSessionStorage.create({ client: admin, prefix });
			const before = await keyState(admin, prefix);
			await expect(store.writeText(`${DIR}/missing.jsonl`, bodyOf(idOf(2), "new"))).rejects.toThrow("WRONGTYPE");
			expect(await admin.exists(`${prefix}file:${DIR}/missing.jsonl`)).toBe(false);
			expect(await keyState(admin, prefix)).toEqual(before);
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"SIGKILL during each write, append, move and delete leaves whole operations and matching path rows, while filling and enabled",
	async () => {
		const iterations = Number(process.env.OMP_TEST_REDIS_KILLS ?? 100);
		expect(Number.isInteger(iterations) && iterations >= 100).toBe(true);
		let randomState = 7923;
		const random = () => {
			randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
			return (randomState >>> 16) % 8;
		};
		for (const phase of ["filling", "enabled"] as const) {
			const admin = new RedisClient(URL!);
			const stepClient = new RedisClient(URL!);
			const prefix = `omp-test:path-kill-${phase}:${crypto.randomUUID()}:`;
			const pause = pausingFill(stepClient);
			let filling: Promise<unknown> | undefined;
			try {
				await Promise.all(
					Array.from({ length: 100 }, async (_, n) => {
						await admin.set(`${prefix}file:${fileOf(DIR, n)}`, bodyOf(idOf(n), `seed ${n}`));
						await admin.hset(`${prefix}meta`, fileOf(DIR, n), "1234");
					}),
				);
				if (phase === "filling") {
					filling = RedisSessionStorage.enablePathIndex({ client: pause.client, prefix, scanCount: 10 }).then(
						() => undefined,
						(error: unknown) => error,
					);
					await Promise.race([
						pause.paused,
						filling.then(error => {
							throw error ?? new Error("The fill finished without pausing");
						}),
					]);
					const partial = Number(await admin.send("ZCARD", [`${prefix}paths`]));
					expect(partial).toBeGreaterThan(0);
					expect(partial).toBeLessThan(100);
				} else {
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				}
				const writer = await RedisSessionStorage.create({ client: admin, prefix });
				await writer.load({ dirs: [DIR] });
				const path = `${DIR}/kill.jsonl`;
				const destination = `${DIR}/destination.jsonl`;
				const childPath = `${DIR}/kill/Child.jsonl`;
				const touched = [path, destination, childPath];
				for (const operation of ["write", "append", "move", "delete"] as const) {
					const samples: Array<{ submitDelayMs: number; killDelayMs: number; state: "old" | "new" }> = [];
					for (let iteration = 0; iteration < iterations; iteration++) {
						await writer.refresh({ paths: touched });
						for (const file of touched) if (writer.existsSync(file)) await writer.unlink(file);
						if (operation !== "write") await writer.writeText(path, bodyOf(idOf(700), "before"));
						if (operation === "move")
							await writer.writeText(destination, bodyOf(idOf(701), "destination before"));
						if (operation === "delete") await writer.writeText(childPath, bodyOf(idOf(702), "child before"));
						await writer.drain();
						const content = operation === "append" ? "appended € 😀\n" : bodyOf(idOf(703), "after");
						const before = await Promise.all(touched.map(file => admin.get(`${prefix}file:${file}`)));
						const after = [...before];
						if (operation === "write") after[0] = content;
						if (operation === "append") after[0] = `${before[0]}${content}`;
						if (operation === "move") {
							after[0] = null;
							after[1] = before[0];
						}
						if (operation === "delete") {
							after[0] = null;
							after[2] = null;
						}
						const submitDelayMs = random();
						const killDelayMs = random();
						const config = {
							prefix,
							operation,
							path,
							destination,
							content,
							submitDelayMs,
							splitControl: process.env.OMP_TEST_REDIS_SPLIT_CONTROL === "1",
						};
						const env = { ...process.env };
						delete env.OMP_SESSION_STORAGE;
						delete env.OMP_SESSION_SQL_DSN_FILE;
						delete env.OMP_SESSION_SQL_CREATE_TABLE;
						const child = Bun.spawn(
							[process.execPath, `${import.meta.dir}/redis-path-index-kill-worker.ts`, JSON.stringify(config)],
							{ env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
						);
						const stderr = new Response(child.stderr).text();
						const output = child.stdout.getReader();
						try {
							let text = "";
							while (!/KILL_WINDOW \d+\n/.test(text)) {
								const next = await output.read();
								if (next.done) throw new Error(`Kill worker exited ${await child.exited}: ${await stderr}`);
								text += new TextDecoder().decode(next.value);
							}
							// Deliberate real-time jitter around a separate process's socket write; fake timers cannot
							// schedule SIGKILL against that process or the Redis server.
							await Bun.sleep(killDelayMs);
							child.kill("SIGKILL");
							await child.exited;
							expect(child.signalCode).toBe("SIGKILL");
							// Close any surviving server connection before taking a snapshot: it cannot publish later.
							const connectionId = /KILL_WINDOW (\d+)\n/.exec(text)![1];
							await admin.send("CLIENT", ["KILL", "ID", connectionId]);
						} finally {
							child.kill("SIGKILL");
							await child.exited;
							await output.cancel();
							output.releaseLock();
						}
						const actual = await Promise.all(touched.map(file => admin.get(`${prefix}file:${file}`)));
						const state = JSON.stringify(actual) === JSON.stringify(before) ? "old" : "new";
						expect(actual).toEqual(state === "old" ? before : after);
						for (const [index, file] of touched.entries()) {
							const member = await admin.send("ZSCORE", [`${prefix}paths`, file]);
							const size = await admin.hget(`${prefix}sizes`, file);
							if (actual[index] === null) {
								expect(member).toBeNull();
								expect(size).toBeNull();
							} else {
								expect(member).not.toBeNull();
								expect(size).not.toBeNull();
								expect(Number(size)).toBe(await admin.strlen(`${prefix}file:${file}`));
							}
						}
						if (phase === "enabled") await consistent(admin, prefix);
						samples.push({ submitDelayMs, killDelayMs, state });
					}
					console.log("REDIS_KILL", JSON.stringify({ phase, operation, kills: samples.length, samples }));
				}
				if (filling) {
					pause.release();
					expect(await filling).toBeUndefined();
				}
				await consistent(admin, prefix);
			} finally {
				pause.release();
				if (filling) await filling;
				stepClient.close();
				await cleanup(admin, prefix);
			}
		}
	},
	900_000,
);

it.skipIf(!URL)(
	"a limited client's next write uses newly granted index permissions, and a later revocation propagates without a base-only retry",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-acl-change:${crypto.randomUUID()}:`;
		const baseRules = baseKeyRules(prefix);
		const limited = await userClient(admin, [...baseRules, "+@all"]);
		try {
			const trace: string[] = [];
			const store = await RedisSessionStorage.create({ client: tracing(limited.client, trace), prefix });
			await store.load({ dirs: [DIR] });
			const beforeGrant = fileOf(DIR, 800);
			await store.writeText(beforeGrant, bodyOf(idOf(800), "before grant"));
			expect(await derivedKeys(admin, prefix)).toEqual([]);
			const narrowTrace = [...trace];
			await admin.send("ACL", ["SETUSER", limited.user, `~${prefix}*`]);
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			trace.length = 0;
			const afterGrant = fileOf(DIR, 801);
			await store.writeText(afterGrant, bodyOf(idOf(801), "after grant"));
			await store.drain();
			expect(trace).toEqual(["OMP_WRITE_FULL"]);
			const grantedTrace = [...trace];
			await consistent(admin, prefix);
			await admin.send("ACL", ["SETUSER", limited.user, "resetkeys", ...baseRules]);
			const before = await keyState(admin, prefix);
			trace.length = 0;
			const afterRevoke = fileOf(DIR, 802);
			const refusal = await store.writeText(afterRevoke, bodyOf(idOf(802), "after revoke")).then(
				() => undefined,
				(error: unknown) => String((error as Error).message),
			);
			await store.drain().catch(() => undefined);
			console.log("REDIS_ACL_CHANGE", JSON.stringify({ narrowTrace, grantedTrace, revokedTrace: trace, refusal }));
			expect(refusal).toMatch(/^NOPERM /);
			expect(refusal).toContain(prefix);
			expect(refusal).toMatch(/restart the writer/i);
			expect(trace).toEqual(["OMP_WRITE_FULL"]);
			expect(await keyState(admin, prefix)).toEqual(before);
		} finally {
			await limited.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a writer narrowed to the base's keys after it wrote a prefix nobody enabled keeps the base's answers and bytes, one refused script more per operation",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-narrowed:${crypto.randomUUID()}:`;
		const limited = await userClient(admin, [`~${prefix}*`, "+@all"]);
		try {
			const trace: string[] = [];
			const refusals: Array<{ script: string; message: string }> = [];
			const traced = tracing(limited.client, trace);
			const client = new Proxy(traced, {
				get(target, property) {
					if (property === "send")
						return (command: string, args: string[]) =>
							target.send(command, args).catch((error: unknown) => {
								const script = String(args[0]).split("\n")[0].slice(3);
								refusals.push({ script, message: String((error as Error).message) });
								throw error;
							});
					return Reflect.get(target, property, target);
				},
			}) as RedisSessionStorageClient;
			const store = await RedisSessionStorage.create({ client, prefix });
			await store.load({ dirs: [DIR] });
			const a = fileOf(DIR, 1);
			const b = fileOf(DIR, 2);
			const moved = `${DIR}/moved.jsonl`;
			trace.length = 0;
			await store.writeText(a, bodyOf(idOf(1), "before narrowing"));
			await store.drain();
			// The full grant ran the script that declares every derived key and the mark: the prefix has no mark.
			expect({ trace, refusals }).toEqual({ trace: ["OMP_WRITE_FULL"], refusals: [] });
			await admin.send("ACL", ["SETUSER", limited.user, "resetkeys", ...baseKeyRules(prefix)]);
			// Each operation's script, which declares every derived key and the mark.
			const scripts: Record<string, string> = {
				write: "OMP_WRITE_FULL",
				append: "OMP_APPEND",
				staged: "OMP_WRITE_STAGED",
				move: "OMP_MOVE",
				delete: "OMP_REMOVE",
			};
			const operations: Record<string, { trace: string[]; refusals: typeof refusals; error?: string }> = {};
			const step = async (name: string, run: () => Promise<unknown>) => {
				trace.length = 0;
				refusals.length = 0;
				const error = await run()
					.then(() => store.drain())
					.then(
						() => undefined,
						(failure: unknown) => String((failure as Error).message),
					);
				operations[name] = { trace: [...trace], refusals: [...refusals], error };
			};
			await step("write", () => store.writeText(a, bodyOf(idOf(1), "after narrowing")));
			await step("append", async () => {
				const writer = store.openWriter(a);
				await writer.append("appended\n");
				await writer.close();
			});
			await step("staged", () => store.writeLinesAtomic(b, [bodyOf(idOf(2), "staged")]));
			await step("move", () => store.rename(b, moved));
			await step("delete", () => store.unlink(moved));
			console.log("REDIS_NARROWED_WRITER", JSON.stringify(operations));
			for (const [name, operation] of Object.entries(operations)) {
				expect(operation.error).toBeUndefined();
				// Redis refused the script once before running it; its base-key variant then ran: one command more.
				expect(operation.refusals.map(refusal => refusal.script)).toEqual([scripts[name]]);
				expect(operation.refusals[0].message).toMatch(/^NOPERM /);
				expect(operation.trace.filter(command => command === scripts[name])).toHaveLength(2);
			}
			expect(await stored(admin, prefix)).toEqual({ [a]: `${bodyOf(idOf(1), "after narrowing")}appended\n` });
			expect(await derivedKeys(admin, prefix)).toEqual([]);
		} finally {
			await limited.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a writer narrowed while its last read found the prefix enabled has its write refused with nothing changed, and writes base-only again once a write found the prefix disabled",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-narrowed-enabled:${crypto.randomUUID()}:`;
		const limited = await userClient(admin, [`~${prefix}*`, "+@all"]);
		try {
			await admin.set(`${prefix}file:${fileOf(DIR, 1)}`, bodyOf(idOf(1), "seeded"));
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const trace: string[] = [];
			const store = await RedisSessionStorage.create({ client: tracing(limited.client, trace), prefix });
			// Its only script so far is the scope read, which finds the mark done.
			await store.load({ dirs: [DIR] });
			await admin.send("ACL", ["SETUSER", limited.user, "resetkeys", ...baseKeyRules(prefix)]);
			const enabled = await keyState(admin, prefix);
			// The set and the size hash equal the keys; the refused write must leave every key so (`afterRefusal`).
			await consistent(admin, prefix);
			const attempt = async (n: number, text: string) => {
				trace.length = 0;
				const error = await store
					.writeText(fileOf(DIR, n), bodyOf(idOf(n), text))
					.then(() => store.drain())
					.then(
						() => undefined,
						(failure: unknown) => String((failure as Error).message),
					);
				await store.drain().catch(() => undefined);
				return { error, trace: [...trace] };
			};
			const refused = await attempt(2, "refused");
			const afterRefusal = await keyState(admin, prefix);
			// The operator disables the index and grants every key again: the next write finds no mark.
			await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
			await admin.send("ACL", ["SETUSER", limited.user, `~${prefix}*`]);
			const disabled = await attempt(3, "found disabled");
			await admin.send("ACL", ["SETUSER", limited.user, "resetkeys", ...baseKeyRules(prefix)]);
			const narrowed = await attempt(4, "narrowed");
			console.log("REDIS_NARROWED_AFTER_MARK", JSON.stringify({ refused, disabled, narrowed }));
			expect(refused.error).toMatch(/^NOPERM /);
			expect(refused.error).toContain(prefix);
			expect(refused.error).toMatch(/restart the writer/i);
			expect(refused.trace).toEqual(["OMP_WRITE_FULL"]);
			expect(afterRefusal).toEqual(enabled);
			expect(disabled).toEqual({ error: undefined, trace: ["OMP_WRITE_FULL"] });
			expect(narrowed).toEqual({ error: undefined, trace: ["OMP_WRITE_FULL", "OMP_WRITE_FULL"] });
			expect(await stored(admin, prefix)).toEqual({
				[fileOf(DIR, 1)]: bodyOf(idOf(1), "seeded"),
				[fileOf(DIR, 3)]: bodyOf(idOf(3), "found disabled"),
				[fileOf(DIR, 4)]: bodyOf(idOf(4), "narrowed"),
			});
			expect(await derivedKeys(admin, prefix)).toEqual([]);
		} finally {
			await limited.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a writer that read an enabled prefix and is narrowed to the base's keys after the disabling step without a restart writes nothing and names the prefix and the restart; a store opened anew for that user writes the base's keys alone and every reader gets the base's answers",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-disable-narrow:${crypto.randomUUID()}:`;
		const writer = await userClient(admin, [`~${prefix}*`, "+@all"]);
		const reader = await userClient(admin, readOnlyRules(prefix));
		try {
			const [enabledFile, refusedFile, reopenedFile] = [fileOf(DIR, 1), fileOf(DIR, 2), fileOf(DIR, 3)];
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const store = await RedisSessionStorage.create({ client: writer.client, prefix });
			// Its scope read and its write find the prefix enabled.
			await store.load({ dirs: [DIR] });
			await store.writeText(enabledFile, bodyOf(idOf(1), "written while enabled"));
			await store.drain();
			// The disabling step, then the narrowing, with no restart between them: the order docs/session.md forbids.
			await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
			await admin.send("ACL", ["SETUSER", writer.user, "resetkeys", ...baseKeyRules(prefix)]);
			const before = await keyState(admin, prefix);
			const refused = await writeOutcome(store, refusedFile, bodyOf(idOf(2), "refused"));
			const after = await keyState(admin, prefix);
			// A store opened anew for the same narrowed user has read nothing of the prefix, like a restarted writer.
			const reopened = await RedisSessionStorage.create({ client: writer.client, prefix });
			await reopened.load({ dirs: [DIR] });
			const rewritten = await writeOutcome(reopened, reopenedFile, bodyOf(idOf(3), "written by the new store"));
			const receipt = {
				refused: refused?.message,
				unchanged: JSON.stringify(after) === JSON.stringify(before),
				reopened: rewritten?.message,
			};
			console.log("REDIS_DISABLE_NARROW", JSON.stringify(receipt));
			expect(after).toEqual(before);
			expectRestartRefusal(refused, prefix);
			expect(rewritten).toBeUndefined();
			const answer = {
				[enabledFile]: bodyOf(idOf(1), "written while enabled"),
				[reopenedFile]: bodyOf(idOf(3), "written by the new store"),
			};
			expect(await stored(admin, prefix)).toEqual(answer);
			expect(await derivedKeys(admin, prefix)).toEqual([]);
			expect(await readAll(reader.client, prefix)).toEqual(answer);
			expect(await readAll(writer.client, prefix)).toEqual(answer);
		} finally {
			await reader.drop();
			await writer.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a writer that read the prefix as filling during a paused fill and is then narrowed to the base's keys writes nothing, names the prefix and the restart, and leaves the keys, the set and the size hash as they were",
	async () => {
		const admin = new RedisClient(URL!);
		const stepClient = new RedisClient(URL!);
		const prefix = `omp-test:path-filling-narrow:${crypto.randomUUID()}:`;
		const writer = await userClient(admin, [`~${prefix}*`, "+@all"]);
		const pause = pausingFill(stepClient);
		let filling: Promise<unknown> | undefined;
		try {
			const older = olderBuild(admin, prefix);
			for (let n = 0; n < 6; n++) await older.create(fileOf(DIR, n), bodyOf(idOf(n), `seeded ${n}`));
			filling = RedisSessionStorage.enablePathIndex({ client: pause.client, prefix, scanCount: 2 }).then(
				() => undefined,
				(error: unknown) => error,
			);
			await Promise.race([
				pause.paused,
				filling.then(error => {
					throw error ?? new Error("The fill finished without pausing");
				}),
			]);
			expect(await admin.get(`${prefix}path-index`)).toMatch(/^filling:/);
			const store = await RedisSessionStorage.create({ client: writer.client, prefix });
			// Its scope read finds the prefix filling.
			await store.load({ dirs: [DIR] });
			await admin.send("ACL", ["SETUSER", writer.user, "resetkeys", ...baseKeyRules(prefix)]);
			const before = await keyState(admin, prefix);
			const refusedFile = fileOf(DIR, 20);
			const refused = await writeOutcome(store, refusedFile, bodyOf(idOf(20), "refused while filling"));
			const after = await keyState(admin, prefix);
			const members = (await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[];
			const receipt = {
				refused: refused?.message,
				unchanged: JSON.stringify(after) === JSON.stringify(before),
				key: (await admin.get(`${prefix}file:${refusedFile}`)) !== null,
				member: members.includes(refusedFile),
			};
			console.log("REDIS_FILLING_NARROW", JSON.stringify(receipt));
			expect(after).toEqual(before);
			expectRestartRefusal(refused, prefix);
		} finally {
			pause.release();
			if (filling) await filling;
			stepClient.close();
			await writer.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"in the documented order, disable, open the writer's store anew with its full grant, then narrow: the narrowed writer writes the base's keys alone and every reader gets the base's answers",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-documented-narrow:${crypto.randomUUID()}:`;
		const writer = await userClient(admin, [`~${prefix}*`, "+@all"]);
		const reader = await userClient(admin, readOnlyRules(prefix));
		try {
			const [enabledFile, narrowedFile] = [fileOf(DIR, 1), fileOf(DIR, 2)];
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const store = await RedisSessionStorage.create({ client: writer.client, prefix });
			await store.load({ dirs: [DIR] });
			await store.writeText(enabledFile, bodyOf(idOf(1), "written while enabled"));
			await store.drain();
			await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
			// A store opened anew, as a restarted writer process opens it, while its Redis user still holds every key of
			// the prefix; only then is the user narrowed.
			const reopened = await RedisSessionStorage.create({ client: writer.client, prefix });
			await reopened.load({ dirs: [DIR] });
			await admin.send("ACL", ["SETUSER", writer.user, "resetkeys", ...baseKeyRules(prefix)]);
			const written = await writeOutcome(reopened, narrowedFile, bodyOf(idOf(2), "written after narrowing"));
			console.log("REDIS_DOCUMENTED_NARROW", JSON.stringify({ error: written?.message }));
			expect(written).toBeUndefined();
			const answer = {
				[enabledFile]: bodyOf(idOf(1), "written while enabled"),
				[narrowedFile]: bodyOf(idOf(2), "written after narrowing"),
			};
			expect(await stored(admin, prefix)).toEqual(answer);
			expect(await derivedKeys(admin, prefix)).toEqual([]);
			expect(await readAll(reader.client, prefix)).toEqual(answer);
			expect(await readAll(writer.client, prefix)).toEqual(answer);
			expect(await readAll(admin, prefix)).toEqual(answer);
		} finally {
			await reader.drop();
			await writer.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"on an enabled prefix a Redis 7 reader whose key grant is read-only reads every session by EVAL_RO after one refused EVAL, with no SCAN or STRLEN, and Redis 6's reader sends no EVAL_RO",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-read-only-keys:${crypto.randomUUID()}:`;
		const major = await redisMajor(admin);
		// Redis 6 has neither a read-only key grant (`%R~`) nor EVAL_RO: its reader is the documented `~` one.
		const reader = await userClient(
			admin,
			major >= 7 ? [`%R~${prefix}*`, "+@read", "+eval_ro", "+select", "+ping"] : readOnlyRules(prefix),
		);
		try {
			const files = [fileOf(DIR, 1), fileOf(DIR, 2)];
			const bodies = files.map((_, n) => bodyOf(idOf(n + 1), `stored ${n}`));
			for (const [n, path] of files.entries()) {
				await admin.set(`${prefix}file:${path}`, bodies[n]);
				await admin.hset(`${prefix}meta`, path, "1234");
			}
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const sent: string[] = [];
			const refusals: string[] = [];
			const client = new Proxy(reader.client, {
				get(target, property) {
					if (property === "send")
						return (command: string, args: string[]) => {
							sent.push(`${command} ${String(args[0]).split("\n")[0].slice(3)}`);
							return target.send(command, args).catch((error: unknown) => {
								refusals.push(String((error as Error).message));
								throw error;
							});
						};
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as RedisSessionStorageClient;
			const before = await commandStats(admin);
			const store = await RedisSessionStorage.create({ client, prefix });
			const answers: Record<string, unknown> = {};
			const readError = await (async () => {
				await store.load({ dirs: [DIR] });
				const resumed = await resolveResumableSession(idOf(2), "/work", DIR, store, {
					exactId: true,
					allowGlobalFallback: false,
				});
				answers.resumed = resumed?.session.path;
				await store.refresh();
				answers.listed = store.listAllSync().sort();
				for (const path of files) {
					const chunks: Uint8Array[] = [];
					for await (const chunk of store.readChunks(path)) chunks.push(chunk);
					answers[path] = {
						text: await store.readText(path),
						slices: await store.readTextSlices(path, 16, 8),
						from: await store.readTextFrom(path, 0, 10),
						chunks: Buffer.concat(chunks).toString("utf8"),
					};
				}
			})().then(
				() => undefined,
				(error: unknown) => String((error as Error).message),
			);
			const after = await commandStats(admin);
			const reads = { sent: [...sent], refusals: [...refusals] };
			const keys = await keyState(admin, prefix);
			const write = await store.writeText(fileOf(DIR, 3), bodyOf(idOf(3), "refused")).then(
				() => undefined,
				(error: unknown) => String((error as Error).message),
			);
			await store.drain().catch(() => undefined);
			const counts = { scan: delta(before, after, "scan"), strlen: delta(before, after, "strlen") };
			console.log("REDIS_READ_ONLY_KEYS", JSON.stringify({ major, readError, reads, counts, write }));
			expect(readError).toBeUndefined();
			expect(answers).toEqual({
				resumed: files[1],
				listed: [...files].sort(),
				...Object.fromEntries(
					files.map((path, n) => [
						path,
						{
							text: bodies[n],
							slices: [bodies[n].slice(0, 16), bodies[n].slice(-8)],
							from: { text: bodies[n].slice(0, 10), size: Buffer.byteLength(bodies[n]) },
							chunks: bodies[n],
						},
					]),
				),
			});
			expect(counts).toEqual({ scan: 0, strlen: 0 });
			if (major >= 7) {
				// The first script, the scope read, by EVAL, which Redis refuses this grant; every read after it by EVAL_RO.
				expect(reads.sent[0]).toBe("EVAL OMP_SCOPE_ROWS");
				expect(reads.sent.slice(1).filter(command => !command.startsWith("EVAL_RO "))).toEqual([]);
				expect(reads.refusals).toHaveLength(1);
				expect(reads.refusals[0]).toMatch(/^NOPERM .*'eval' command/);
			} else {
				expect(reads.sent.filter(command => !command.startsWith("EVAL "))).toEqual([]);
				expect(reads.refusals).toEqual([]);
			}
			expect(write).toBeDefined();
			expect(await keyState(admin, prefix)).toEqual(keys);
		} finally {
			await reader.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"concurrent enabling steps and writes, a move and a delete keep every current path and size",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-concurrent:${crypto.randomUUID()}:`;
		try {
			const writer = await RedisSessionStorage.create({ client: admin, prefix });
			for (let n = 0; n < 100; n++) await writer.writeText(`${DIR}/${n}.jsonl`, bodyOf(idOf(n), `seed ${n}`));
			await writer.drain();
			let fired = false;
			const concurrent = new Proxy(admin, {
				get(target, property) {
					if (property === "scan")
						return async (cursor: string, ...args: string[]) => {
							const found = await target.scan(cursor, ...args);
							if (!fired) {
								fired = true;
								await writer.writeText(`${DIR}/new.jsonl`, bodyOf(idOf(800), "new €"));
								await writer.writeText(`${DIR}/0.jsonl`, bodyOf(idOf(0), "rewritten 😀"));
								await writer.rename(`${DIR}/1.jsonl`, `${DIR}/moved.jsonl`);
								await writer.unlink(`${DIR}/2.jsonl`);
							}
							return found;
						};
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as RedisSessionStorageClient;
			await Promise.all([
				RedisSessionStorage.enablePathIndex({ client: concurrent, prefix, scanCount: 2 }),
				RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount: 3 }),
			]);
			expect(fired).toBe(true);
			await consistent(admin, prefix);
			console.log("REDIS_FILL_CONCURRENT", JSON.stringify({ fired, sizesConsistent: true }));
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!URL)(
	"a partial index-key grant does not turn a read into full writer capability on a disabled prefix",
	async () => {
		const admin = new RedisClient(URL!);
		const prefix = `omp-test:path-partial-acl:${crypto.randomUUID()}:`;
		const limited = await userClient(admin, [
			...baseKeyRules(prefix),
			`~${prefix}paths`,
			`~${prefix}sizes`,
			`~${prefix}path-index`,
			"+@all",
		]);
		try {
			const trace: string[] = [];
			const store = await RedisSessionStorage.create({ client: tracing(limited.client, trace), prefix });
			await store.refresh({ dirs: [DIR] });
			const file = fileOf(DIR, 900);
			await store.writeText(file, bodyOf(idOf(900), "base keys remain writable"));
			await store.drain();
			expect(await store.readText(file)).toBe(bodyOf(idOf(900), "base keys remain writable"));
			expect(await derivedKeys(admin, prefix)).toEqual([]);
			console.log("REDIS_PARTIAL_KEY_GRANT", JSON.stringify({ trace, written: file }));
		} finally {
			await limited.drop();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

interface BarrierWriter {
	exited: Promise<number>;
	reply(): Promise<Record<string, unknown>>;
	send(message: string): void;
	close(): Promise<void>;
}

/** A real writer process whose transport holds the server's actual refused reply. */
function barrierWriter(
	url: string,
	config: { prefix: string; path: string; body: string; restart?: boolean },
): BarrierWriter {
	const env: NodeJS.ProcessEnv = { ...process.env, OMP_TEST_REDIS_URL: url };
	delete env.OMP_SESSION_STORAGE;
	delete env.OMP_SESSION_SQL_DSN_FILE;
	delete env.OMP_SESSION_SQL_CREATE_TABLE;
	const child = Bun.spawn(
		[process.execPath, `${import.meta.dir}/redis-grant-barrier-writer.ts`, JSON.stringify(config)],
		{ env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const stderr = new Response(child.stderr).text();
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	return {
		exited: child.exited,
		async reply(): Promise<Record<string, unknown>> {
			while (!buffered.includes("\n")) {
				const next = await reader.read();
				if (next.done) throw new Error(`Barrier writer exited ${await child.exited}: ${await stderr}`);
				buffered += decoder.decode(next.value, { stream: true });
			}
			const end = buffered.indexOf("\n");
			const line = buffered.slice(0, end);
			buffered = buffered.slice(end + 1);
			return JSON.parse(line);
		},
		send(message: string) {
			child.stdin.write(`${message}\n`);
			child.stdin.flush();
		},
		async close() {
			child.kill("SIGKILL");
			await child.exited;
			child.stdin.end();
			await reader.cancel();
			reader.releaseLock();
			await stderr;
		},
	};
}

for (const unsafeOrder of [false, true]) {
	it.skipIf(!URL)(
		unsafeOrder
			? "enabling before releasing a narrow writer's real refused reply leaves its successful file out of the index (barrier control)"
			: "grant then drain and restart every writer before enabling includes a write whose real refused reply was held",
		async () => {
			const admin = new RedisClient(URL!);
			const prefix = `omp-test:grant-barrier:${crypto.randomUUID()}:`;
			const limited = await userClient(admin, [...baseKeyRules(prefix), "+@all"]);
			const path = `${DIR}/held.jsonl`;
			const body = bodyOf(idOf(901), "held real NOPERM reply");
			let writer: BarrierWriter | undefined;
			let restarted: BarrierWriter | undefined;
			try {
				// Both variants start on their own fresh, disabled prefix.
				expect(await admin.get(`${prefix}path-index`)).toBeNull();
				const seed = await RedisSessionStorage.create({ client: admin, prefix });
				await seed.writeText(fileOf(DIR, 1), bodyOf(idOf(1), "before the grant"));
				const before = await keyState(admin, prefix);
				writer = barrierWriter(limited.url, { prefix, path, body });
				const held = await writer.reply();
				expect(held.event).toBe("held");
				expect(held.refusal).toMatch(/^NOPERM /);
				const atRefusal = await keyState(admin, prefix);
				expect(atRefusal).toEqual(before);
				expect(await admin.get(`${prefix}path-index`)).toBeNull();
				await admin.send("ACL", ["SETUSER", limited.user, `~${prefix}*`]);
				let enabledBeforeRelease: unknown;
				if (unsafeOrder) {
					// Same still-running writer, no restart or drain: deliberately
					// violate the documented order without changing its code.
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					expect(await admin.get(`${prefix}path-index`)).toMatch(/^done:/);
					await consistent(admin, prefix);
					enabledBeforeRelease = await keyState(admin, prefix);
				}
				writer.send("release");
				const finished = await writer.reply();
				expect(finished).toEqual({ event: "finished", size: Buffer.byteLength(body) });
				expect(await admin.get(`${prefix}file:${path}`)).toBe(body);
				if (!unsafeOrder) {
					// The pre-grant operation has finished; end that actual process
					// and start a fresh writer before running the enabling step.
					writer.send("exit");
					expect(await writer.exited).toBe(0);
					restarted = barrierWriter(limited.url, { prefix, path, body, restart: true });
					expect(await restarted.reply()).toEqual({ event: "restarted", size: Buffer.byteLength(body) });
					expect(await restarted.exited).toBe(0);
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				}
				const after = await keyState(admin, prefix);
				const fresh = await RedisSessionStorage.create({ client: admin, prefix });
				await fresh.refresh();
				const observation = {
					unsafeOrder,
					held,
					finished,
					before,
					atRefusal,
					enabledBeforeRelease,
					after,
					freshPaths: fresh.listAllSync(),
					indexMember: await admin.send("ZSCORE", [`${prefix}paths`, path]),
					indexSize: await admin.hget(`${prefix}sizes`, path),
				};
				console.log("REDIS_GRANT_BARRIER", JSON.stringify(observation));
				if (process.env.OMP_TEST_EVIDENCE_DIR) {
					await Bun.write(
						`${process.env.OMP_TEST_EVIDENCE_DIR}/grant-barrier-${unsafeOrder ? "control" : "ordered"}.json`,
						JSON.stringify(observation, null, 2),
					);
				}
				if (unsafeOrder) {
					expect(observation.indexMember).toBeNull();
					expect(observation.indexSize).toBeNull();
					expect(fresh.existsSync(path)).toBe(false);
					writer.send("exit");
					expect(await writer.exited).toBe(0);
				} else {
					expect(fresh.existsSync(path)).toBe(true);
					expect(fresh.statSync(path).size).toBe(Buffer.byteLength(body));
					expect(await fresh.readText(path)).toBe(body);
					await consistent(admin, prefix);
				}
			} finally {
				await writer?.close();
				await restarted?.close();
				await limited.drop();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

for (const enabled of [false, true]) {
	for (const streamed of [false, true]) {
		it.skipIf(!URL)(
			`CLI resume reads fresh ${streamed ? "streamed" : "small"} transcript bytes and point metadata together after lookup on an ${enabled ? "enabled" : "off"} prefix`,
			async () => {
				const admin = new RedisClient(URL!);
				const other = new RedisClient(URL!);
				const prefix = `omp-test:resume-read-row:${crypto.randomUUID()}:`;
				try {
					const file = fileOf(DIR, 1);
					const writer = await RedisSessionStorage.create({ client: other, prefix });
					const oldText = streamed ? "a".repeat(8 * 1024 * 1024) : "before";
					const newText = `${oldText} rewritten after lookup €`;
					const freshBody = bodyOf(idOf(1), newText);
					await writer.writeText(file, bodyOf(idOf(1), oldText));
					if (enabled) await RedisSessionStorage.enablePathIndex({ client: other, prefix });
					let injected = false;
					let pointReads = 0;
					const observed = new Proxy(admin, {
						get(target, property) {
							if (property === "send")
								return async (command: string, args: string[]) => {
									const marker = streamed ? "-- OMP_READ_WINDOW\n" : "-- OMP_READ_FULL\n";
									const argv = args.slice(2 + Number(args[1]));
									if (
										command === "EVAL" &&
										args[0].startsWith(marker) &&
										args[2] === `${prefix}file:${file}` &&
										(!streamed || argv[0] === "0")
									) {
										pointReads++;
										if (!injected) {
											injected = true;
											await writer.writeText(file, freshBody);
											await writer.drain();
										}
									}
									return target.send(command, args);
								};
							const value = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					}) as RedisSessionStorageClient;
					const trace: string[] = [];
					const reader = await RedisSessionStorage.create({
						client: tracing(observed, trace),
						prefix,
					});
					const before = await commandStats(admin);
					expect(
						await cliSession(reader, ["--resume", idOf(1), "--session-dir", DIR], async manager => {
							expect(manager.getSessionId()).toBe(idOf(1));
							const entry = manager.getEntries().find(item => item.type === "message");
							if (!entry || entry.message.role !== "user") throw new Error("Expected the resumed user message");
							expect(entry.message.content).toBe(newText);
							expect(reader.statSync(file).size).toBe(Buffer.byteLength(freshBody));
							expect(reader.statSync(file).mtimeMs).toBe(Number(await admin.hget(`${prefix}meta`, file)));
						}),
					).toBe(file);
					const after = await commandStats(admin);
					expect(injected).toBe(true);
					expect(pointReads).toBe(1);
					expect(notInBase(trace).length).toBeLessThanOrEqual(1);
					if (enabled) expect(delta(before, after, "scan")).toBe(0);
					console.log("REDIS_RESUME_POINT_READ", JSON.stringify({ enabled, streamed, injected, trace }));
				} finally {
					other.close();
					await cleanup(admin, prefix);
				}
			},
			60_000,
		);
	}
}

it.skipIf(!URL)(
	"a CLI session-id resume finds a differently named header-id file when another client enables after its scope preparation and before its fresh lookup",
	async () => {
		const admin = new RedisClient(URL!);
		const operator = new RedisClient(URL!);
		const prefix = `omp-test:resume-scope-enable:${crypto.randomUUID()}:`;
		try {
			const file = fileOf(DIR, 2);
			const body = bodyOf(idOf(1), "enabled between preparation and lookup");
			await admin.set(`${prefix}file:${file}`, body);
			let enabledAtGate = false;
			const observed = new Proxy(admin, {
				get(target, property) {
					if (property === "send")
						return async (command: string, args: string[]) => {
							const reply = await target.send(command, args);
							if (!enabledAtGate && command === "EVAL" && args[0].startsWith("-- OMP_SCOPE_ROWS\n")) {
								// The real scope read saw the disabled prefix. Its reply remains held while another client enables.
								expect((reply as [number])[0]).toBe(0);
								enabledAtGate = true;
								await RedisSessionStorage.enablePathIndex({ client: operator, prefix });
							}
							return reply;
						};
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as RedisSessionStorageClient;
			const trace: string[] = [];
			const reader = await RedisSessionStorage.create({ client: tracing(observed, trace), prefix });
			expect(await cliSession(reader, ["--session-id", idOf(1), "--session-dir", DIR])).toBe(file);
			expect(enabledAtGate).toBe(true);
			expect(trace.filter(command => command === "OMP_ID_PATHS")).toHaveLength(1);
			expect(await reader.readText(file)).toBe(body);
			console.log("REDIS_RESUME_SCOPE_ENABLE", JSON.stringify({ file, trace, enabledAtGate }));
		} finally {
			operator.close();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

for (const enabled of [false, true]) {
	for (const location of ["local", "global", "missing"] as const) {
		it.skipIf(!URL)(
			`CLI whole-id resume without --session-dir keeps the one-extra-command bound for a ${location} session on an ${enabled ? "enabled" : "off"} prefix`,
			async () => {
				const admin = new RedisClient(URL!);
				const peerClient = new RedisClient(URL!);
				const prefix = `omp-test:resume-default-dir:${crypto.randomUUID()}:`;
				try {
					const trace: string[] = [];
					const reader = await RedisSessionStorage.create({ client: tracing(admin, trace), prefix });
					const peer = await RedisSessionStorage.create({ client: peerClient, prefix });
					let expected: string | undefined;
					let before: Record<string, number> = {};
					const run = cliSession(
						reader,
						["--resume", idOf(1)],
						manager => {
							expect(manager.getSessionId()).toBe(idOf(1));
							const entry = manager.getEntries().find(item => item.type === "message");
							if (!entry || entry.message.role !== "user") throw new Error("Expected the resumed user message");
							expect(entry.message.content).toBe("default directory resume €");
						},
						async () => {
							const ownDir = SessionManager.getDefaultSessionDir("/work");
							const otherDir = SessionManager.getDefaultSessionDir("/work/other");
							await peer.writeText(fileOf(ownDir, 9), bodyOf(idOf(9), "unrelated local"));
							await peer.writeText(fileOf(otherDir, 10), bodyOf(idOf(10), "unrelated global"));
							if (location !== "missing") {
								expected = fileOf(location === "local" ? ownDir : otherDir, 1);
								await peer.writeText(expected, bodyOf(idOf(1), "default directory resume €"));
							}
							if (enabled) await RedisSessionStorage.enablePathIndex({ client: peerClient, prefix });
							trace.length = 0;
							before = await commandStats(admin);
						},
					);
					if (location === "missing") {
						await expect(run).rejects.toMatchObject({
							name: "SessionResolutionError",
							message: `Session "${idOf(1)}" not found.`,
						});
					} else {
						expect(await run).toBe(expected);
					}
					const after = await commandStats(admin);
					expect(notInBase(trace).length).toBeLessThanOrEqual(1);
					if (enabled) expect(delta(before, after, "scan")).toBe(0);
					console.log(
						"REDIS_DEFAULT_DIR_RESUME",
						JSON.stringify({ enabled, location, expected, trace, scan: delta(before, after, "scan") }),
					);
				} finally {
					peerClient.close();
					await cleanup(admin, prefix);
				}
			},
			60_000,
		);
	}
}

for (const streamed of [false, true]) {
	for (const loaded of [false, true]) {
		it.skipIf(!URL)(
			`opening a ${loaded ? "loaded" : "previously unloaded"} ${streamed ? "8 MiB" : "small"} Redis session reads its first window only once`,
			async () => {
				const admin = new RedisClient(URL!);
				const prefix = `omp-test:open-window:${crypto.randomUUID()}:`;
				await using cleanupState = new AsyncDisposableStack();
				using temp = TempDir.createSync("@redis-open-window-");
				useAgentDir(cleanupState, temp.join("agent"));
				const file = fileOf(DIR, 1);
				const cwd = temp.join(".");
				const text = streamed ? "x".repeat(8 * 1024 * 1024) : "one mandatory fresh read";
				const body = bodyOf(idOf(1), text).replace('"cwd":"/work"', `"cwd":${JSON.stringify(cwd)}`);
				const windows: number[] = [];
				let wholeReads = 0;
				const observed = new Proxy(admin, {
					get(target, property) {
						if (property === "send")
							return (command: string, args: string[]) => {
								if (command === "EVAL" && args[2] === `${prefix}file:${file}`) {
									if (args[0].startsWith("-- OMP_READ_WINDOW\n")) {
										windows.push(Number(args[2 + Number(args[1])]));
									} else if (args[0].startsWith("-- OMP_READ_FULL\n")) {
										wholeReads++;
									}
								}
								return target.send(command, args);
							};
						const value = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				}) as RedisSessionStorageClient;
				try {
					const writer = await RedisSessionStorage.create({ client: admin, prefix });
					await writer.writeText(file, body);
					await writer.drain();
					const reader = await RedisSessionStorage.create({ client: observed, prefix });
					if (loaded) await reader.load({ paths: [file] });
					const manager = await SessionManager.open(file, DIR, reader, {
						initialCwd: cwd,
						throwIfMissing: true,
						suppressBreadcrumb: true,
						coldStore: false,
					});
					try {
						expect(manager.getSessionId()).toBe(idOf(1));
						expect(manager.getCwd()).toBe(cwd);
						const entry = manager.getEntries().find(item => item.type === "message");
						if (!entry || entry.message.role !== "user") throw new Error("Expected the opened user message");
						expect(entry.message.content).toBe(text);
						expect(reader.statSync(file).size).toBe(Buffer.byteLength(body));
						const expectedWindows =
							streamed || !loaded
								? Array.from(
										{ length: Math.ceil(Buffer.byteLength(body) / (1024 * 1024)) },
										(_, i) => i * 1024 * 1024,
									)
								: [];
						console.log("REDIS_OPEN_WINDOWS", JSON.stringify({ streamed, loaded, windows, wholeReads }));
						expect(windows).toEqual(expectedWindows);
						expect(wholeReads).toBe(!streamed && loaded ? 1 : 0);
					} finally {
						await manager.close();
					}
				} finally {
					await cleanup(admin, prefix);
				}
			},
			60_000,
		);
	}
}

for (const streamed of [false, true]) {
	it.skipIf(!URL)(
		`a refreshing public probe still returns the ${streamed ? "streamed" : "small"} session header`,
		async () => {
			const admin = new RedisClient(URL!);
			const prefix = `omp-test:public-probe:${crypto.randomUUID()}:`;
			try {
				const file = fileOf(DIR, 1);
				const writer = await RedisSessionStorage.create({ client: admin, prefix });
				await writer.writeText(file, bodyOf(idOf(1), streamed ? "x".repeat(8 * 1024 * 1024) : "small probe"));
				await writer.drain();
				const reader = await RedisSessionStorage.create({ client: admin, prefix });
				await reader.load({ paths: [file] });
				const probed = await probeSessionFile(file, reader, { refresh: true, throwIfMissing: true });
				expect(probed.header?.id).toBe(idOf(1));
				expect(probed.header?.cwd).toBe("/work");
				if (streamed) expect(probed.loaded).toBeUndefined();
				else expect(probed.loaded?.entries.map(entry => entry.type)).toEqual(["session", "message"]);
			} finally {
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

for (const phase of ["filling", "done"] as const) {
	it.skipIf(!URL)(
		`a title update on a ${phase} prefix refuses before metadata writes, and its successful mark reply fences a later narrowed writer`,
		async () => {
			const admin = new RedisClient(URL!);
			const stepClient = new RedisClient(URL!);
			const prefix = `omp-test:title-mark:${crypto.randomUUID()}:`;
			const writer = await userClient(admin, [`~${prefix}*`, "+@all", "-hset", `+hset|${prefix}meta`]);
			const pause = pausingFill(stepClient);
			let filling: Promise<unknown> | undefined;
			try {
				const path = fileOf(DIR, 1);
				const seed = await RedisSessionStorage.create({ client: admin, prefix });
				await seed.writeText(path, bodyOf(idOf(1), "kept"));
				const store = await RedisSessionStorage.create({ client: writer.client, prefix });
				// The store's only mark observation so far is off; only its later successful title reply sees the mark.
				await store.load({ paths: [path] });
				if (phase === "filling") {
					filling = RedisSessionStorage.enablePathIndex({ client: pause.client, prefix, scanCount: 1 }).then(
						() => undefined,
						(error: unknown) => error,
					);
					await Promise.race([
						pause.paused,
						filling.then(error => {
							throw error ?? new Error("The fill finished without pausing");
						}),
					]);
				} else {
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				}
				expect(await admin.get(`${prefix}path-index`)).toMatch(new RegExp(`^${phase}:`));
				const title = { title: "Kept title", source: "user" as const, updatedAt: "2026-12-07" };
				const before = await keyState(admin, prefix);
				await expect(store.updateSessionTitle(path, title)).rejects.toThrow(/NOPERM|permissions|can't run/i);
				await store.drain().catch(() => undefined);
				expect(await keyState(admin, prefix)).toEqual(before);
				await admin.send("ACL", ["SETUSER", writer.user, "+@all"]);
				await store.updateSessionTitle(path, title);
				await store.drain();
				expect(await admin.hget(`${prefix}title`, path)).toBe(JSON.stringify(title));
				await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
				await admin.send("ACL", ["SETUSER", writer.user, "resetkeys", ...baseKeyRules(prefix)]);
				const disabled = await keyState(admin, prefix);
				const refused = await store.updateSessionTitle(path, { ...title, title: "Not stored" }).then(
					() => undefined,
					(error: unknown) => error as Error,
				);
				await store.drain().catch(() => undefined);
				expectRestartRefusal(refused, prefix);
				expect(await keyState(admin, prefix)).toEqual(disabled);
			} finally {
				pause.release();
				if (filling) await filling;
				stepClient.close();
				await writer.drop();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

for (const entryPoint of ["load", "visit", "probe", "open"] as const) {
	it.skipIf(!URL)(
		`a cached-small Redis path grown past 8 MiB by another client streams through ${entryPoint} without returning the large whole payload`,
		async () => {
			const admin = new RedisClient(URL!);
			const peerClient = new RedisClient(URL!);
			const prefix = `omp-test:grown-refresh:${crypto.randomUUID()}:`;
			await using state = new AsyncDisposableStack();
			using temp = TempDir.createSync("@redis-grown-refresh-");
			useAgentDir(state, temp.join("agent"));
			try {
				const file = fileOf(DIR, 1);
				const cwd = temp.path();
				const writer = await RedisSessionStorage.create({ client: peerClient, prefix });
				await writer.writeText(file, bodyOf(idOf(1), "small"));
				await writer.drain();
				let fullReplies = 0;
				let wholeReplyBytes = 0;
				const windows: number[] = [];
				const windowBytes: number[] = [];
				const observed = new Proxy(admin, {
					get(target, property) {
						if (property === "send")
							return async (command: string, args: string[]) => {
								const reply = await target.send(command, args);
								if (command === "EVAL" && args[2] === `${prefix}file:${file}`) {
									if (args[0].startsWith("-- OMP_READ_FULL\n")) {
										fullReplies++;
										if (Array.isArray(reply) && typeof reply[0] === "string")
											wholeReplyBytes += Buffer.byteLength(reply[0]);
									} else if (args[0].startsWith("-- OMP_READ_WINDOW\n") && Array.isArray(reply)) {
										windows.push(Number(args[2 + Number(args[1])]));
										windowBytes.push(Buffer.byteLength(String(reply[4] ?? "")));
									}
								}
								return reply;
							};
						const value = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				}) as RedisSessionStorageClient;
				const reader = await RedisSessionStorage.create({ client: observed, prefix });
				await reader.load({ paths: [file] });
				reader.holdPath(file);
				state.defer(() => reader.releasePath(file));
				expect(reader.statSync(file).size).toBeLessThan(8 * 1024 * 1024);
				const body = bodyOf(idOf(1), "x".repeat(8 * 1024 * 1024));
				await writer.writeText(file, body);
				await writer.drain();

				if (entryPoint === "load") {
					const loaded = await loadSessionFile(file, reader, { refresh: true, throwIfMissing: true });
					expect(loaded.sourceSize).toBe(Buffer.byteLength(body));
					expect(loaded.entries[0]).toMatchObject({ type: "session", id: idOf(1) });
				} else if (entryPoint === "visit") {
					const seen: string[] = [];
					await visitSessionFile(
						file,
						reader,
						entry => {
							seen.push(entry.type);
							return false;
						},
						{ refresh: true, throwIfMissing: true },
					);
					expect(seen).toEqual(["session"]);
				} else if (entryPoint === "probe") {
					const probed = await probeSessionFile(file, reader, { refresh: true, throwIfMissing: true });
					expect(probed.header?.id).toBe(idOf(1));
					expect(probed.loaded).toBeUndefined();
				} else {
					const manager = await SessionManager.open(file, DIR, reader, {
						initialCwd: cwd,
						throwIfMissing: true,
						suppressBreadcrumb: true,
						coldStore: false,
					});
					try {
						expect(manager.getSessionId()).toBe(idOf(1));
					} finally {
						await manager.close();
					}
				}
				expect(reader.statSync(file).size).toBe(Buffer.byteLength(body));
				expect(fullReplies).toBe(1);
				expect(wholeReplyBytes).toBe(0);
				expect(windows.filter(offset => offset === 0)).toHaveLength(1);
				expect(windowBytes.length).toBeGreaterThan(0);
				expect(windowBytes.every(bytes => bytes <= 1024 * 1024)).toBe(true);
			} finally {
				peerClient.close();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}
