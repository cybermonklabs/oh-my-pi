// Standalone, opt-in integration campaign. This is intentionally not a *.test.ts:
// the 800-process SIGKILL sweep runs on the parent's external verification route.
// Run with --url redis://127.0.0.1:56379/11 --out /legion/scratch/tmp/<owned-dir>
// --seed 7923 --kills 100. --scenario selects one semantic check for a control patch.
// --scenario barrier (also in all) tests the documented enabling order: grant the index
// keys, restart or drain every writer, then enable. --scenario acl-race is its negative
// control and is expected to FAIL at its final set/file agreement assertion; it is not in all.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import {
	RedisSessionStorage,
	RedisSessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { RedisClient } from "bun";
import type {
	RedisIndexOperation,
	RedisIndexWriterPoint,
	RedisIndexWriterRequest,
} from "../fixtures/redis-index-writer";
import { RedisSessionStorage as BaseRedisSessionStorage } from "../fixtures/redis-session-storage-base";

const { values } = parseArgs({
	args: process.argv.slice(2),
	options: {
		url: { type: "string" },
		out: { type: "string" },
		seed: { type: "string", default: "7923" },
		kills: { type: "string", default: "100" },
		scenario: { type: "string", default: "all" },
		label: { type: "string", default: "head" },
	},
});
assert(values.url, "--url must name an isolated Redis database 11");
const serverUrl = new URL(values.url);
assert.equal(serverUrl.pathname, "/11", "The campaign may use database 11 only");
assert(values.out, "--out is required");
const out = path.resolve(values.out);
const runnerEvidence = process.env.OMP_TEST_EVIDENCE_DIR;
assert(
	out.startsWith("/legion/scratch/tmp/") ||
		(runnerEvidence !== undefined && out.startsWith(`${path.resolve(runnerEvidence)}${path.sep}`)),
	"Evidence must remain under /legion/scratch/tmp or the parent runner's OMP_TEST_EVIDENCE_DIR",
);
const seed = Number(values.seed);
const kills = Number(values.kills);
assert(Number.isSafeInteger(seed) && seed > 0, "--seed must be a positive integer");
assert(Number.isSafeInteger(kills) && kills >= 100, "--kills must be at least 100 per operation AND state");
for (const variable of [
	"OMP_SESSION_SQL_DSN_FILE",
	"OMP_SESSION_SQL_DSN",
	"OMP_SESSION_STORAGE",
	"PI_SESSION_FILE",
	"PI_CODING_AGENT_SESSION_DIR",
]) {
	assert.equal(process.env[variable], undefined, `Unset live-store variable ${variable}`);
}
const scenario = values.scenario ?? "all";
assert(
	[
		"all",
		"base-control",
		"default",
		"acl",
		"acl6",
		"barrier",
		"acl-race",
		"enabled",
		"scoped",
		"paused",
		"disable",
		"cancel",
		"wrongtype",
		"kills",
	].includes(scenario),
);
await fs.mkdir(out, { recursive: true });
const admin = new RedisClient(values.url);
await admin.connect();
const runId = Bun.randomUUIDv7().replaceAll("-", "");
const prefixes: string[] = [];
const users: string[] = [];
const connections = [admin];
const evidence: unknown[] = [];
interface ClientCommand {
	label: string;
	command: string;
	args: unknown[];
	result?: unknown;
	error?: string;
}
const commandTrace: ClientCommand[] = [];
let latestInfo = "";
let randomState = seed >>> 0;

function random(): number {
	randomState ^= randomState << 13;
	randomState ^= randomState >>> 17;
	randomState ^= randomState << 5;
	return (randomState >>> 0) / 0x100000000;
}
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, item]) => [key, canonical(item)]),
		);
	}
	return value;
}
function digest(value: unknown): string {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
async function record(value: unknown): Promise<void> {
	evidence.push(value);
	await Bun.write(
		path.join(out, "evidence.json"),
		JSON.stringify({ runId, seed, kills, label: values.label, evidence }, null, 2),
	);
	await Bun.write(path.join(out, "client-commands.json"), JSON.stringify(commandTrace, null, 2));
}

/** Record actual client requests; all replies still come from the real Redis. */
function observed(raw: RedisClient, label: string): RedisClient {
	return new Proxy(raw, {
		get(target, property) {
			const member: unknown = Reflect.get(target, property, target);
			if (typeof member !== "function") return member;
			return async (...args: unknown[]): Promise<unknown> => {
				let command = String(property).toUpperCase();
				let shown = args;
				if (property === "send") {
					command = String(args[0]).toUpperCase();
					const argv: unknown[] = Array.isArray(args[1]) ? args[1] : [];
					shown =
						command === "EVAL"
							? [
									String(argv[0]).split("\n")[0],
									...argv.slice(1, 2 + Number(argv[1])),
									{
										arguments: argv
											.slice(2 + Number(argv[1]))
											.map(value =>
												typeof value === "string" && Buffer.byteLength(value) > 256
													? { bytes: Buffer.byteLength(value), sha256: digest(value) }
													: value,
											),
									},
								]
							: argv;
				}
				const entry: ClientCommand = { label, command, args: shown };
				commandTrace.push(entry);
				try {
					const reply: unknown = await Reflect.apply(member, target, args);
					entry.result =
						typeof reply === "string" && Buffer.byteLength(reply) > 256
							? { bytes: Buffer.byteLength(reply), sha256: digest(reply) }
							: Array.isArray(reply) && reply.length > 4
								? { items: reply.length, sha256: digest(reply) }
								: reply;
					return reply;
				} catch (error) {
					entry.error = String(error);
					throw error;
				}
			};
		},
	});
}
async function scan(pattern: string): Promise<string[]> {
	let cursor = "0";
	const keys = new Set<string>();
	do {
		const [next, batch] = await admin.scan(cursor, "MATCH", pattern, "COUNT", "1000");
		cursor = next;
		for (const key of batch) keys.add(key);
	} while (cursor !== "0");
	return [...keys].sort();
}
async function contents(prefix: string): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const key of await scan(`${prefix}file:*`)) {
		const content = await admin.get(key);
		assert.notEqual(content, null, `Fixture key disappeared: ${key}`);
		const text = content ?? "";
		assert.equal(await admin.strlen(key), Buffer.byteLength(text), `UTF-8 STRLEN: ${key}`);
		files[key.slice(`${prefix}file:`.length)] = text;
	}
	return files;
}
/** Bun returns HGETALL rows as a null-prototype object; snapshots compare plain records with the same rows. */
async function hashRecord(key: string): Promise<Record<string, string>> {
	return { ...(await admin.hgetall(key)) };
}
async function index(prefix: string) {
	return {
		paths: ((await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[]).sort(),
		sizes: await hashRecord(`${prefix}sizes`),
	};
}

async function storedState(prefix: string) {
	return {
		files: await contents(prefix),
		meta: await hashRecord(`${prefix}meta`),
		titles: await hashRecord(`${prefix}title`),
		...(await index(prefix)),
		marker: await admin.get(`${prefix}path-index`),
	};
}
async function agrees(prefix: string, files: Record<string, string>, touched?: string[]): Promise<void> {
	const rows = await index(prefix);
	const members = new Set(rows.paths);
	if (!touched) {
		assert.deepEqual(rows.paths, Object.keys(files).sort(), "Path set must equal actual file keys");
		assert.deepEqual(
			Object.keys(rows.sizes).sort(),
			Object.keys(files).sort(),
			"Size hash must equal actual file keys",
		);
	}
	for (const p of touched ?? Object.keys(files)) {
		if (p in files) {
			assert(members.has(p), `Stored file missing from index: ${p}`);
			assert.equal(rows.sizes[p], String(Buffer.byteLength(files[p])), `Wrong indexed byte size: ${p}`);
		} else {
			assert(!members.has(p), `Phantom member: ${p}`);
			assert.equal(rows.sizes[p], undefined, `Phantom size row: ${p}`);
		}
	}
	for (const p of rows.paths) assert(p in files, `Index lists an absent key: ${p}`);
}
async function answer(
	storage: RedisSessionStorage,
	files: Record<string, string>,
	candidates: string[] = [],
): Promise<void> {
	const dirs = new Set([...Object.keys(files), ...candidates].map(p => path.dirname(p)));
	const listed = [...dirs].flatMap(dir => storage.listFilesSync(dir, "*")).sort();
	assert.deepEqual(listed, Object.keys(files).sort(), "Missing or extra consumer-visible paths");
	for (const [p, content] of Object.entries(files)) {
		assert.equal(storage.statSync(p).size, Buffer.byteLength(content), `Consumer byte size: ${p}`);
		assert.equal(await storage.readText(p), content, `Consumer content: ${p}`);
	}
}
async function stats(): Promise<Record<string, number>> {
	const raw = String(await admin.send("INFO", ["commandstats"]));
	latestInfo = raw;
	return Object.fromEntries(
		raw.split(/\r?\n/).flatMap(line => {
			const m = /^cmdstat_([^:]+):calls=(\d+)/.exec(line);
			return m
				? [
						[m[1], Number(m[2])],
						[`${m[1]}/rejected`, Number(/rejected_calls=(\d+)/.exec(line)?.[1] ?? 0)],
						[`${m[1]}/failed`, Number(/failed_calls=(\d+)/.exec(line)?.[1] ?? 0)],
					]
				: [];
		}),
	);
}
async function measured<T>(
	label: string,
	run: () => Promise<T>,
): Promise<{ value: T; counts: Record<string, number>; commands: ClientCommand[] }> {
	const before = await stats();
	const infoBefore = latestInfo;
	const traceStart = commandTrace.length;
	const value = await run();
	const after = await stats();
	const counts = Object.fromEntries(
		Object.entries(after)
			.filter(([name, count]) => name !== "info" && count !== (before[name] ?? 0))
			.map(([name, count]) => [name, count - (before[name] ?? 0)]),
	);
	const commands = commandTrace.slice(traceStart);
	await record({ label, counts, clientCommands: commands, infoBefore, infoAfter: latestInfo });
	return { value, counts, commands };
}
function indexBounds(counts: Record<string, number>): void {
	assert.equal(counts.scan ?? 0, 0, "Enabled listing must not SCAN");
	assert.equal(counts.strlen ?? 0, 0, "Enabled complete-size listing must not STRLEN");
	assert.equal(counts.zrange, 1, "Whole path list must read its set once");
	assert.equal(counts.hgetall, 3, "One size hash read, plus existing mtime/title metadata reads");
}
async function acl(
	prefix: string,
	role: string,
	options: { narrow?: boolean; denyGet?: boolean; commands?: string[] } = {},
): Promise<{ client: RedisClient; url: string }> {
	const name = `ridx-${runId}-${users.length}`;
	const password = Bun.randomUUIDv7();
	users.push(name);
	const patterns = options.narrow ? [`~${prefix}file:*`, `~${prefix}meta`, `~${prefix}title`] : [`~${prefix}*`];
	const commands = [
		// The client SELECTs database 11 on connect. Redis 6 files SELECT under @keyspace (which also
		// holds writes), not @connection as Redis 7+ does, so the read-only user names it explicitly.
		...(role === "reader" ? ["+@read", "+@connection", "+eval", "+select"] : ["+@all"]),
		...(options.commands ?? []),
	];
	if (options.denyGet) commands.push("-get");
	await admin.send("ACL", ["SETUSER", name, "reset", "on", `>${password}`, ...patterns, ...commands]);
	const url = new URL(values.url ?? "");
	url.username = name;
	url.password = password;
	const client = new RedisClient(url.href);
	connections.push(client);
	await client.connect();
	return { client, url: url.href };
}
function sessionContent(n: number): string {
	const id = `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
	const timestamp = "2026-01-01T00:00:00.000Z";
	return (
		serializeTitleSlot({ title: `Session ${n}`, source: "user", updatedAt: timestamp }) +
		[
			{ type: "session", version: 3, id, timestamp, cwd: "/cwd" },
			{
				type: "message",
				id: `u${n}`,
				parentId: null,
				timestamp,
				message: { role: "user", content: `question ${n}: 日本語 ✓ 'quotes' \\ $dollar`, timestamp: 1767225600000 },
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("")
	);
}
async function fixture(tag: string) {
	const prefix = `ridx-${runId}-${tag}:`;
	prefixes.push(prefix);
	const old = await BaseRedisSessionStorage.create({ client: admin, prefix, scanCount: 8 });
	for (let n = 0; n < 48; n++) {
		const id = `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
		const p = `/sessions/p${n % 8}/2026-01-01T00-00-00-000Z_${id}.jsonl`;
		await old.writeText(p, sessionContent(n));
		if (n % 8 === 0) {
			await old.writeText(`${p.slice(0, -6)}/sub.jsonl`, sessionContent(n + 100));
			await old.writeText(`${p.slice(0, -6)}/log.txt`, `artifact ${n}\n`);
		}
	}
	const original = await contents(prefix);
	assert(Object.keys(original).length > 8, "Fill fixture must span more than one batch");
	await record({
		tag,
		prefix,
		files: Object.keys(original).length,
		bytes: Object.values(original).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
		sha256: digest(original),
	});
	return { prefix, old, original };
}

interface HeldRedis {
	client: RedisClient;
	started: Promise<void>;
	release: PromiseWithResolvers<void>;
	disarm(): void;
	arm(): void;
}

/** The paused and cancelled-fill cases change three committed paths while the fill is held. */
const HELD_FILL_COMMITTED_PATHS = 3;

/**
 * Whether this upcoming OMP_FILL_INDEX runs mid-fill, read from the real index: its path set already
 * holds enough committed members, and this batch still adds a path the set lacks. A SCAN batch may
 * hold no, one or several of this prefix's keys, so batch numbers say nothing about committed paths.
 */
async function midFill(target: RedisClient, args: string[]): Promise<boolean> {
	// [script, key count, marker, path set, size hash, ...file keys, token, ...paths]
	const pathSet = args[3];
	if (Number(await target.send("ZCARD", [pathSet])) < HELD_FILL_COMMITTED_PATHS) return false;
	for (const member of args.slice(3 + Number(args[1]))) {
		if ((await target.send("ZSCORE", [pathSet, member])) === null) return true;
	}
	return false;
}

/** Pause a real script request, not a simulated Redis reply or a source-text assertion. */
function hold(raw: RedisClient, stage: "fill" | "read" | "finish" | "refusal" | "key-refusal"): HeldRedis {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = true;
	const client = new Proxy(raw, {
		get(target, property) {
			if (property === "send")
				return async (command: string, args: string[]): Promise<unknown> => {
					const script = args[0] ?? "";
					const hit =
						armed &&
						command.toUpperCase() === "EVAL" &&
						((stage === "fill" && script.includes("OMP_FILL_INDEX") && (await midFill(target, args))) ||
							(stage === "read" && script.includes("OMP_READ_INDEX")) ||
							(stage === "finish" && script.includes("OMP_FINISH_INDEX")));
					if (hit) {
						armed = false;
						started.resolve();
						await release.promise;
					}
					try {
						const reply: unknown = await target.send(command, args);
						if (
							armed &&
							stage === "refusal" &&
							Array.isArray(reply) &&
							reply.length === 1 &&
							reply[0] === "OMP_INDEX_MARKER_GET_DENIED"
						) {
							armed = false;
							started.resolve();
							await release.promise;
						}
						return reply;
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						if (
							armed &&
							stage === "key-refusal" &&
							command.toUpperCase() === "EVAL" &&
							(message === "NOPERM No permissions to access a key" ||
								message === "NOPERM this user has no permissions to access one of the keys used as arguments")
						) {
							armed = false;
							started.resolve();
							await release.promise;
						}
						throw error;
					}
				};
			const member: unknown = Reflect.get(target, property, target);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});
	return {
		client,
		started: started.promise,
		release,
		disarm: () => {
			armed = false;
		},
		arm: () => {
			armed = true;
		},
	};
}

async function reachedHold(gate: HeldRedis, operation: Promise<unknown>): Promise<void> {
	await Promise.race([
		gate.started,
		operation.then(() => {
			throw new Error("Operation returned before its required transport boundary");
		}),
	]);
}
async function consumerSessions(storage: RedisSessionStorage) {
	const sessions = await SessionManager.list("/cwd", "/sessions/p0", storage);
	return sessions
		.map(s => ({ path: s.path, id: s.id, title: s.title, size: s.size, messages: s.messageCount }))
		.sort((a, b) => a.path.localeCompare(b.path));
}
async function resume(storage: RedisSessionStorage, p: string) {
	const manager = await SessionManager.open(p, path.dirname(p), storage, { throwIfMissing: true });
	const result = { id: manager.getHeader()?.id, entries: manager.getEntries() };
	await manager.close();
	return result;
}
async function mixedChanges(storage: RedisSessionStorage, paths: string[], label: string) {
	const [removed, appended, moved] = paths;
	assert(removed && appended && moved);
	const created = `${path.dirname(removed)}/current.jsonl`;
	const destination = `${moved.slice(0, -6)}-moved.jsonl`;
	const create = await measured(`${label}/create`, () => storage.writeText(created, sessionContent(900)));
	const writer = storage.openWriter(appended);
	const append = await measured(`${label}/append`, () =>
		writer.append(
			'{"type":"custom","id":"new","parentId":null,"timestamp":"2026-01-01T00:00:01Z","customType":"campaign","data":"追加"}\n',
		),
	);
	await writer.close();
	const remove = await measured(`${label}/delete`, () => storage.unlink(removed));
	const move = await measured(`${label}/move`, () => storage.rename(moved, destination));
	return {
		touched: [removed, appended, moved, created, destination],
		commands: {
			create: create.commands.length,
			append: append.commands.length,
			delete: remove.commands.length,
			move: move.commands.length,
		},
	};
}
async function defaultCase(): Promise<void> {
	const f = await fixture("default");
	const baseStart = await measured("base/start", () =>
		BaseRedisSessionStorage.create({ client: observed(admin, "base"), prefix: f.prefix, scanCount: 8 }),
	);
	assert((baseStart.counts.scan ?? 0) > 0);
	assert.equal(baseStart.counts.strlen, Object.keys(f.original).length);
	const headStart = await measured("default/start", () =>
		RedisSessionStorage.create({ client: observed(admin, "default/wide"), prefix: f.prefix, scanCount: 8 }),
	);
	assert(
		headStart.commands.length <= baseStart.commands.length + 1,
		"Default start exceeds one additional discovery command",
	);
	await answer(headStart.value, f.original);
	const paths = Object.keys(f.original).filter(p => path.dirname(p).match(/^\/sessions\/p\d$/));
	const baseResume = await measured("base/resume", () => resume(baseStart.value, paths[0]));
	const headResume = await measured("default/resume", () => resume(headStart.value, paths[0]));
	assert.deepEqual(headResume.value, baseResume.value);
	assert(headResume.commands.length <= baseResume.commands.length + 1);
	assert.deepEqual(await consumerSessions(headStart.value), await consumerSessions(baseStart.value));
	const narrow = await acl(f.prefix, "writer", { narrow: true });
	const limitedStart = await measured("default/narrow start", () =>
		RedisSessionStorage.create({ client: observed(narrow.client, "default/narrow"), prefix: f.prefix }),
	);
	assert(limitedStart.commands.length <= baseStart.commands.length + 1);
	const limitedWrite = await measured("default/narrow first write", () =>
		limitedStart.value.writeText("/sessions/p0/narrow.jsonl", sessionContent(901)),
	);
	assert(limitedWrite.commands.length <= 2, "A refused attempt may add only one command to the base's single EVAL");
	let baseCommands: Record<string, number> | undefined;
	for (const [label, writer] of [
		["base", baseStart.value],
		["head", headStart.value],
	] as const) {
		await writer.refresh();
		const { touched, commands } = await mixedChanges(
			writer,
			paths.slice(label === "base" ? 0 : 3),
			`default/${label}`,
		);
		if (label === "base") baseCommands = commands;
		else {
			assert(baseCommands);
			for (const [op, count] of Object.entries(commands))
				assert(count <= baseCommands[op] + 1, `Default ${op} exceeds one additional discovery command`);
		}
		const actual = await contents(f.prefix);
		for (const reader of [baseStart.value, headStart.value]) {
			await reader.refresh();
			await answer(reader, actual, touched);
		}
		for (const Storage of [BaseRedisSessionStorage, RedisSessionStorage])
			await answer(await Storage.create({ client: admin, prefix: f.prefix }), actual, touched);
		await record({ label: `default/${label}-writer`, files: digest(actual), touched });
	}
	const baseWhole = await measured("base/whole listing", () => baseStart.value.refresh());
	const headWhole = await measured("default/whole listing", () => headStart.value.refresh());
	assert(headWhole.commands.length <= baseWhole.commands.length + 1);
	assert(
		(await scan(`${f.prefix}*`)).every(
			k => k.startsWith(`${f.prefix}file:`) || k === `${f.prefix}meta` || k === `${f.prefix}title`,
		),
		"Disabled head created a new index/control key",
	);
}
async function getDeniedCase(): Promise<void> {
	for (const narrow of [false, true]) {
		const label = `get-denied/${narrow ? "base-keys" : "wide-keys"}`;
		const f = await fixture(label.replaceAll("/", "-"));
		const user = await acl(f.prefix, "writer", { narrow, denyGet: true });
		const client = observed(user.client, label);
		const base = await measured(`${label}/base-open`, () =>
			BaseRedisSessionStorage.create({ client, prefix: f.prefix, scanCount: 8 }),
		);
		const head = await measured(`${label}/head-open`, () =>
			RedisSessionStorage.create({ client, prefix: f.prefix, scanCount: 8 }),
		);
		assert(head.commands.length <= base.commands.length + 1);
		const p = Object.keys(f.original)[0];
		assert.deepEqual(
			head.value.listFilesSync(path.dirname(p), "*").sort(),
			base.value.listFilesSync(path.dirname(p), "*").sort(),
		);
		assert.deepEqual(await head.value.readTextSlices(p, 64, 32), await base.value.readTextSlices(p, 64, 32));
		if (!narrow) {
			const gate = hold(client, "refusal");
			const staged = await RedisSessionStorage.create({ client: gate.client, prefix: f.prefix });
			const before = await storedState(f.prefix);
			const publishing = staged.writeText("/sessions/p0/refusal-stage.jsonl", sessionContent(949));
			const settled = publishing.then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error }),
			);
			let boundary: unknown;
			let boundaryFailure: { error: unknown } | undefined;
			try {
				await reachedHold(gate, publishing);
				boundary = await storedState(f.prefix);
			} catch (error) {
				boundaryFailure = { error };
			} finally {
				gate.release.resolve();
			}
			const finished = await settled;
			if (boundaryFailure) throw boundaryFailure.error;
			if (!finished.ok) throw finished.error;
			assert.deepEqual(boundary, before, "Protected marker-GET refusal happened after a mutation");
			await record({ label: `${label}/first-read-refusal`, before: digest(before), atRefusal: digest(boundary) });
		}
		const created = "/sessions/p0/get-denied.jsonl";
		const body = sessionContent(950);
		const write = await measured(`${label}/head-write`, () => head.value.writeText(created, body));
		assert(write.commands.length <= 2);
		assert.equal(await admin.get(`${f.prefix}file:${created}`), body);
		const w = head.value.openWriter(created);
		await measured(`${label}/head-append`, () => w.append("{}\n"));
		await w.close();
		await head.value.rename(created, `${created}.moved`);
		await head.value.unlink(`${created}.moved`);
		await base.value.writeText(created, sessionContent(951));
		await head.value.refresh();
		assert.equal(head.value.statSync(created).size, Buffer.byteLength(sessionContent(951)));
		assert.deepEqual(
			await head.value.readTextSlices(created, 64, 32),
			await base.value.readTextSlices(created, 64, 32),
		);
		assert(
			(await scan(`${f.prefix}*`)).every(
				k => k.startsWith(`${f.prefix}file:`) || k === `${f.prefix}meta` || k === `${f.prefix}title`,
			),
		);
		await record({ label: `${label}/answers`, content: digest(await contents(f.prefix)) });
	}
}

/** Every key, stored value, path score and marker of one prefix, written to `<name>.json` before any assertion. */
async function snapshot(prefix: string, name: string) {
	const state = {
		keys: await scan(`${prefix}*`),
		...(await storedState(prefix)),
		pathScores: await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1", "WITHSCORES"]),
	};
	await Bun.write(path.join(out, `${name}.json`), JSON.stringify(state, null, 2));
	return state;
}

/**
 * On a fresh prefix with neither a filling nor a done mark, start a write from
 * a writer limited to the base's keys, hold Redis's actual pre-execution key
 * refusal before `#sendMutation` receives it, and grant that user the index
 * keys. No reply is fabricated. The caller releases `gate`; a failure here
 * releases it first.
 */
async function grantDuringHeldRefusal(label: string, created: string, body: string) {
	const f = await fixture(label);
	const user = await acl(f.prefix, "writer", { narrow: true });
	const gate = hold(observed(user.client, `${label}/writer`), "key-refusal");
	const storage = await RedisSessionStorage.create({ client: gate.client, prefix: f.prefix, scanCount: 8 });
	const operator = observed(admin, `${label}/operator`);
	const before = await snapshot(f.prefix, `${label}-before`);
	assert.equal(before.marker, null, "The held writer's prefix must start with neither a filling nor a done mark");
	const publishing = storage.writeText(created, body);
	const settled = publishing.then(
		() => ({ ok: true as const }),
		(error: unknown) => ({ ok: false as const, error: String(error) }),
	);
	try {
		await reachedHold(gate, publishing);
		const atRefusal = await snapshot(f.prefix, `${label}-at-refusal`);
		assert.deepEqual(atRefusal, before, "The pre-execution refusal changed stored state");
		const refusal = commandTrace.findLast(entry => entry.label === `${label}/writer` && entry.error)?.error;
		assert(refusal, "The case must capture an actual Redis error");
		const grant = ["SETUSER", new URL(user.url).username, `~${f.prefix}*`];
		await measured(`${label}/grant`, () => operator.send("ACL", grant));
		return { prefix: f.prefix, user, gate, operator, before, settled, refusal, grant: ["ACL", ...grant] };
	} catch (error) {
		gate.release.resolve();
		throw error;
	}
}

/**
 * The documented enabling order, with the same held refusal: grant the index
 * keys, let the refused operation finish, restart its writer, and only then
 * enable. A fresh reader finds the write through the completed index.
 */
async function enableBarrierCase(): Promise<void> {
	const label = "acl-barrier";
	const created = "/sessions/p0/acl-barrier.jsonl";
	const body = sessionContent(953);
	const held = await grantDuringHeldRefusal(label, created, body);
	held.gate.release.resolve();
	const mutation = await held.settled;
	assert.deepEqual(mutation, { ok: true }, "The refused operation must finish after the grant");
	const finished = await snapshot(held.prefix, `${label}-finished`);
	assert.deepEqual(
		finished.files,
		{ ...held.before.files, [created]: body },
		"The finished write changed other content",
	);
	// Restart: the writer's connection ends, and a new store opens on a new connection of the same user.
	held.user.client.close();
	connections.splice(connections.indexOf(held.user.client), 1);
	const restarted = new RedisClient(held.user.url);
	connections.push(restarted);
	await restarted.connect();
	await RedisSessionStorage.create({
		client: observed(restarted, `${label}/restarted-writer`),
		prefix: held.prefix,
		scanCount: 8,
	});
	await measured(`${label}/enable`, () =>
		RedisSessionStorage.enablePathIndex({ client: held.operator, prefix: held.prefix, scanCount: 8 }),
	);
	const enabled = await snapshot(held.prefix, `${label}-enabled`);
	assert.match(enabled.marker ?? "", /^done:.+/);
	assert.deepEqual(enabled.files, finished.files, "Enabling changed file content");
	const reader = await acl(held.prefix, "reader");
	const fresh = await measured(`${label}/fresh reader start`, () =>
		RedisSessionStorage.create({ client: observed(reader.client, `${label}/fresh-reader`), prefix: held.prefix }),
	);
	indexBounds(fresh.counts);
	assert(fresh.value.existsSync(created), "Fresh reader is missing the finished write");
	assert.equal(fresh.value.statSync(created).size, Buffer.byteLength(body), "Fresh reader's indexed size");
	assert.equal(await fresh.value.readText(created), body, "Fresh reader's stored body");
	await agrees(held.prefix, enabled.files);
	await answer(fresh.value, enabled.files);
	await record({
		label: `${label}/result`,
		refusal: held.refusal,
		grant: held.grant,
		mutation,
		created,
		bytes: Buffer.byteLength(body),
		content: digest(body),
		snapshots: ["before", "at-refusal", "finished", "enabled"].map(phase => `${label}-${phase}.json`),
	});
}

/**
 * Negative control for the enabling order, expected to FAIL. The same held
 * writer stays alive, neither restarted nor drained: grant, enable to done,
 * and only then release its refusal. Its base-keys-only write succeeds after
 * the fill, so the original set/file agreement assertion fails on that file.
 * The receipt is recorded before that assertion.
 */
async function inFlightGrantCase(): Promise<void> {
	const label = "acl-race";
	const created = "/sessions/p0/in-flight-acl-grant.jsonl";
	const body = sessionContent(952);
	const held = await grantDuringHeldRefusal(label, created, body);
	try {
		await measured(`${label}/enable`, () =>
			RedisSessionStorage.enablePathIndex({ client: held.operator, prefix: held.prefix, scanCount: 8 }),
		);
		const atEnable = await snapshot(held.prefix, `${label}-enabled-before-release`);
		assert.match(atEnable.marker ?? "", /^done:.+/);
		assert.deepEqual(atEnable.files, held.before.files, "Held write published before its refusal was released");
		await agrees(held.prefix, atEnable.files);
		await record({
			label: `${label}/held-boundary`,
			refusal: held.refusal,
			grant: held.grant,
			before: `${label}-before.json`,
			atRefusal: `${label}-at-refusal.json`,
			atEnable: `${label}-enabled-before-release.json`,
		});
	} finally {
		held.gate.release.resolve();
	}
	const mutation = await held.settled;
	const after = await snapshot(held.prefix, `${label}-after`);
	const base = await BaseRedisSessionStorage.create({ client: admin, prefix: held.prefix, scanCount: 8 });
	const head = await RedisSessionStorage.create({ client: admin, prefix: held.prefix, scanCount: 8 });
	const key = `${held.prefix}file:${created}`;
	await record({
		label: `${label}/result`,
		mutation,
		created,
		expectedBytes: Buffer.byteLength(body),
		expectedContent: digest(body),
		storedContent: after.files[created] === undefined ? null : digest(after.files[created]),
		freshBaseHasFile: base.existsSync(created),
		freshHeadHasFile: head.existsSync(created),
		missingPaths: Object.keys(after.files).filter(p => !after.paths.includes(p)),
		missingSizes: Object.keys(after.files).filter(p => after.sizes[p] === undefined),
		// Raw replies for the written file's key, its set member and its size row.
		receipt: {
			exists: await held.operator.send("EXISTS", [key]),
			strlen: await held.operator.send("STRLEN", [key]),
			pathScore: await held.operator.send("ZSCORE", [`${held.prefix}paths`, created]),
			sizeRow: await held.operator.send("HGET", [`${held.prefix}sizes`, created]),
		},
		after: `${label}-after.json`,
	});
	assert.deepEqual(mutation, { ok: true }, "Reproduction setup: the held base-keys-only write must succeed");
	assert.deepEqual(
		after.files,
		{ ...held.before.files, [created]: body },
		"Successful write changed unrelated content",
	);
	assert(base.existsSync(created), "Legacy fresh reader lost the successful write");
	// The original agreement assertion; in this unsafe order it fails on `created`.
	await agrees(held.prefix, after.files);
	await answer(head, after.files);
}

/** Exact first-argument ACL regression; the baseline is the published old backend. */
async function firstArgumentAclCase(): Promise<void> {
	for (const denied of ["meta", "title"] as const) {
		for (const mode of ["base", "off", "filling", "done"] as const) {
			const label = `first-arg-${denied}-${mode}`;
			const f = await fixture(label);
			// Exercise probe-name collisions without reserving any admitted file path.
			await f.old.writeText(`${f.prefix}path-index:permission-probe`, "an admitted probe-looking path\n");
			let paused: HeldRedis | undefined;
			let enabling: Promise<void> | undefined;
			if (mode === "filling") {
				paused = hold(admin, "fill");
				enabling = RedisSessionStorage.enablePathIndex({ client: paused.client, prefix: f.prefix, scanCount: 8 });
				await reachedHold(paused, enabling);
			} else if (mode === "done") {
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
			}
			const commands = ["-hset", `+hset|${f.prefix}path-index`, `+hset|${f.prefix}sizes`];
			if (denied === "title") commands.push(`+hset|${f.prefix}meta`);
			const user = await acl(f.prefix, "writer", { commands });
			const client = observed(user.client, label);
			try {
				const storage =
					mode === "base"
						? await BaseRedisSessionStorage.create({ client, prefix: f.prefix })
						: await RedisSessionStorage.create({ client, prefix: f.prefix });
				const target = Object.keys(f.original).find(p => p.endsWith(".jsonl"))!;
				const replacement = `${serializeTitleSlot({ title: "Replacement title", source: "user", updatedAt: "2026-01-02T00:00:00.000Z" })}replacement bytes ✓\n`;
				const before = await storedState(f.prefix);
				let refusal = "";
				await assert.rejects(storage.writeText(target, replacement), (error: unknown) => {
					refusal = String(error);
					return /NOPERM|permissions|can't run/i.test(refusal);
				});
				const after = await storedState(f.prefix);
				await Bun.write(path.join(out, `${label}-before.json`), JSON.stringify(before, null, 2));
				await Bun.write(path.join(out, `${label}-after.json`), JSON.stringify(after, null, 2));
				if (mode === "base" || mode === "off") {
					// Preserve the base's partial error behavior ONLY while the feature is off.
					assert.equal(after.files[target], replacement);
					assert.deepEqual(after.titles, before.titles);
					if (denied === "meta") assert.deepEqual(after.meta, before.meta);
					else assert(Number(after.meta[target]) > Number(before.meta[target]));
					assert.deepEqual(after.paths, []);
					assert.deepEqual(after.sizes, {});
				} else {
					assert.deepEqual(
						after,
						before,
						"Enabled/filling metadata ACL failure changed file, metadata or index state",
					);
				}
				await record({
					label,
					commands,
					target,
					refusal,
					before: `${label}-before.json`,
					after: `${label}-after.json`,
				});
			} finally {
				if (paused && enabling) {
					paused.release.resolve();
					await enabling.catch(() => {});
				}
			}
		}
	}
	for (const mode of ["base", "off", "done"] as const) {
		const label = `first-arg-delete-${mode}`;
		const f = await fixture(label);
		const root = Object.keys(f.original).find(p => p.endsWith(".jsonl"))!;
		const artifacts = `${root.slice(0, -6)}/`;
		for (let i = 0; i < 510; i++) await f.old.writeText(`${artifacts}bulk/${i}.txt`, `artifact ${i}\n`);
		await f.old.writeText(`${f.prefix}path-index:permission-probe`, "probe-looking path survives\n");
		if (mode === "done") await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
		const commands = ["-set", "-append", "-rename", "-hset", "-zadd", "-del", `+del|${f.prefix}file:${root}`];
		const user = await acl(f.prefix, "writer", { commands });
		const client = observed(user.client, label);
		const storage =
			mode === "base"
				? await BaseRedisSessionStorage.create({ client, prefix: f.prefix })
				: await RedisSessionStorage.create({ client, prefix: f.prefix });
		const before = await storedState(f.prefix);
		await storage.deleteSessionWithArtifacts(root);
		const after = await storedState(f.prefix);
		const expectedFiles = Object.fromEntries(
			Object.entries(before.files).filter(([p]) => p !== root && !p.startsWith(artifacts)),
		);
		assert.deepEqual(after.files, expectedFiles, "Restricted delete did not remove the whole artifact set");
		for (const p of Object.keys(before.files))
			if (!(p in expectedFiles)) {
				assert.equal(after.meta[p], undefined);
				assert.equal(after.titles[p], undefined);
			}
		if (mode === "done") await agrees(f.prefix, after.files);
		await Bun.write(path.join(out, `${label}-before.json`), JSON.stringify(before, null, 2));
		await Bun.write(path.join(out, `${label}-after.json`), JSON.stringify(after, null, 2));
		await record({ label, commands, root, before: `${label}-before.json`, after: `${label}-after.json` });
	}
}

/** The unchanged old reader must fail the same measured completed-index bounds. */
async function baseControlCase(): Promise<void> {
	const f = await fixture("base-control");
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
	const base = await measured("base-control/completed-prefix start", () =>
		BaseRedisSessionStorage.create({ client: observed(admin, "base-control"), prefix: f.prefix, scanCount: 8 }),
	);
	await answer(base.value, f.original);
	indexBounds(base.counts);
}

async function enabledCase(): Promise<void> {
	const f = await fixture("enabled");
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
	const ro = await acl(f.prefix, "reader");
	await assert.rejects(ro.client.set(`${f.prefix}file:forbidden`, "x"));
	await assert.rejects(ro.client.hset(`${f.prefix}meta`, "forbidden", "x"));
	const start = await measured("enabled/read-only start", () =>
		RedisSessionStorage.create({ client: observed(ro.client, "enabled/read-only"), prefix: f.prefix }),
	);
	indexBounds(start.counts);
	await answer(start.value, f.original);
	const p = Object.keys(f.original)[0];
	const base = await BaseRedisSessionStorage.create({ client: admin, prefix: f.prefix });
	assert.deepEqual(await resume(start.value, p), await resume(base, p));
	const head = await RedisSessionStorage.create({ client: admin, prefix: f.prefix });
	const writer = head.openWriter(p);
	const append = await measured("enabled/append", () => writer.append("{}\n"));
	assert.equal(append.counts.scan ?? 0, 0);
	await writer.close();
	const target = `${p}.moved`;
	await head.rename(p, target);
	await agrees(f.prefix, await contents(f.prefix));
	const removal = await measured("enabled/delete", () => head.unlink(target));
	assert.equal(removal.counts.scan ?? 0, 0);
	const whole = await measured("enabled/whole listing", () => head.refresh());
	indexBounds(whole.counts);
	await agrees(f.prefix, await contents(f.prefix));
	const missing = Object.keys(await contents(f.prefix))[0];
	await admin.hdel(`${f.prefix}sizes`, missing);
	const repaired = await measured("enabled/one genuinely missing size", () => head.refresh());
	assert.equal(repaired.counts.strlen, 1);
	assert.equal(repaired.counts.scan ?? 0, 0);
	await answer(head, await contents(f.prefix), [p, target]);
	await head.writeText(missing, (await admin.get(`${f.prefix}file:${missing}`)) ?? "");
	await agrees(f.prefix, await contents(f.prefix));
}
async function scopedCase(): Promise<void> {
	const f = await fixture("scoped");
	for (const p of [
		"/sessions/p0",
		"/sessions/p0/",
		"/sessions/p0-else/x",
		"/sessions/p0 space/x",
		"/sessions/p00/x",
		"/sessions/p0*/x",
		"/sessions/p0Z/x",
		"/sessions/p0/../literal",
	])
		await f.old.writeText(p, `literal ${p}\n`);
	for (let i = 0; i < 1030; i++) await f.old.writeText(`/sessions/bulk/${String(i).padStart(4, "0")}`, `row ${i} ✓\n`);
	const files = await contents(f.prefix);
	const mtimes = await admin.hgetall(`${f.prefix}meta`);
	const backend = new RedisSessionStorageBackend({
		client: observed(admin, "scoped"),
		prefix: f.prefix,
		scanCount: 8,
	});
	for (const enabled of [false, true]) {
		if (enabled) await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
		for (const dir of ["/sessions/p0", "/sessions/p0*", "/sessions/bulk", "/"]) {
			const prefix = dir.endsWith("/") ? dir : `${dir}/`;
			const wanted = Object.keys(files)
				.filter(p => p.startsWith(prefix) && p !== prefix)
				.sort();
			const loaded = await measured(`scoped/${enabled ? "enabled" : "off"}/${dir}`, () =>
				backend.loadIndexScope({ type: "directory", path: dir }),
			);
			assert.deepEqual(loaded.value.map(row => row.path).sort(), wanted);
			for (const row of loaded.value) {
				assert.equal(row.size, Buffer.byteLength(files[row.path]));
				assert.equal(row.mtimeMs, Number(mtimes[row.path]));
			}
			if (enabled) {
				assert.equal(loaded.counts.zrangebylex, 1);
				assert.equal(loaded.counts.hmget, 3 * Math.ceil(wanted.length / 500));
				assert.equal(loaded.counts.hgetall ?? 0, 0);
				assert.equal(loaded.counts.scan ?? 0, 0);
				assert.equal(loaded.counts.strlen ?? 0, 0);
			} else {
				assert((loaded.counts.scan ?? 0) > 0);
				assert.equal(loaded.counts.strlen, wanted.length);
			}
		}
		const exact = "/sessions/p0/../literal";
		const byPath = await measured(`scoped/${enabled ? "enabled" : "off"}/exact`, () =>
			backend.loadIndexScope({ type: "path", path: exact }),
		);
		assert.deepEqual(
			byPath.value.map(row => [row.path, row.size]),
			[[exact, Buffer.byteLength(files[exact])]],
		);
		assert.deepEqual(await backend.loadIndexScope({ type: "path", path: "/sessions/literal" }), []);
		if (enabled) {
			assert.equal(byPath.counts.zscore, 1);
			assert.equal(byPath.counts.hmget, 3);
			assert.equal(byPath.counts.strlen ?? 0, 0);
			assert.equal(byPath.counts.scan ?? 0, 0);
		}
	}
	await RedisSessionStorage.disablePathIndex({ client: admin, prefix: f.prefix });
	const rolledBack = await measured("scoped/disabled-again", () =>
		backend.loadIndexScope({ type: "directory", path: "/sessions/p0" }),
	);
	assert((rolledBack.counts.scan ?? 0) > 0);
	assert.deepEqual(
		rolledBack.value.map(row => row.path).sort(),
		Object.keys(files)
			.filter(p => p.startsWith("/sessions/p0/") && p !== "/sessions/p0/")
			.sort(),
	);
}

async function pausedCase(): Promise<void> {
	const f = await fixture("paused");
	const writer = await RedisSessionStorage.create({ client: admin, prefix: f.prefix });
	const paused = hold(admin, "fill");
	const enabling = RedisSessionStorage.enablePathIndex({ client: paused.client, prefix: f.prefix, scanCount: 8 });
	await reachedHold(paused, enabling);
	const partial = await index(f.prefix);
	assert(
		partial.paths.length >= 3 && partial.paths.length < Object.keys(f.original).length,
		"Pause must be after some, not all, paths",
	);
	const { touched } = await mixedChanges(writer, partial.paths, "paused");
	const actual = await contents(f.prefix);
	await agrees(f.prefix, actual, touched);
	const ro = await acl(f.prefix, "reader");
	await answer(await RedisSessionStorage.create({ client: ro.client, prefix: f.prefix }), actual, touched);
	paused.release.reject(new Error("campaign stopped fill"));
	await assert.rejects(enabling, /campaign stopped fill/);
	await answer(await RedisSessionStorage.create({ client: ro.client, prefix: f.prefix }), actual, touched);
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
	await agrees(f.prefix, actual);
	const completed = await measured("paused/restarted read-only start", () =>
		RedisSessionStorage.create({ client: ro.client, prefix: f.prefix }),
	);
	indexBounds(completed.counts);
	await answer(completed.value, actual, touched);
	await record({ label: "paused/content", partialPaths: partial.paths.length, actual: digest(actual), touched });
}
async function concurrentEnableCase(stage: "fill" | "finish"): Promise<void> {
	const f = await fixture(`concurrent-${stage}`);
	const gate = hold(admin, stage);
	const first = RedisSessionStorage.enablePathIndex({ client: gate.client, prefix: f.prefix, scanCount: 8 });
	await reachedHold(gate, first);
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
	gate.release.resolve();
	await first;
	const actual = await contents(f.prefix);
	await agrees(f.prefix, actual);
	await answer(await RedisSessionStorage.create({ client: admin, prefix: f.prefix }), actual);
	await record({ label: `concurrent/${stage}/same-token success`, files: digest(actual) });
}

async function disableCase(): Promise<void> {
	const f = await fixture("disable");
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
	const gate = hold(admin, "read");
	gate.disarm();
	const existing = await RedisSessionStorage.create({ client: gate.client, prefix: f.prefix });
	gate.arm();
	const reading = existing.refresh();
	await reachedHold(gate, reading);
	await RedisSessionStorage.disablePathIndex({ client: admin, prefix: f.prefix });
	await f.old.refresh();
	const candidates = Object.keys(f.original).filter(p => path.dirname(p).match(/^\/sessions\/p\d$/));
	const { touched } = await mixedChanges(f.old, candidates, "rollback/base");
	const actual = await contents(f.prefix);
	gate.release.resolve();
	await reading;
	await answer(existing, actual, touched);
	const next = await measured("disabled/already-open reader refresh", () => existing.refresh());
	assert((next.counts.scan ?? 0) > 0);
	await answer(await RedisSessionStorage.create({ client: admin, prefix: f.prefix }), actual, touched);
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
	await agrees(f.prefix, actual);
	indexBounds((await measured("reenabled/whole listing", () => existing.refresh())).counts);
}
async function cancelledCase(stage: "fill" | "finish"): Promise<void> {
	const f = await fixture(`cancel-${stage}`);
	const gate = hold(admin, stage);
	const enabling = RedisSessionStorage.enablePathIndex({ client: gate.client, prefix: f.prefix, scanCount: 8 });
	await reachedHold(gate, enabling);
	const indexed = (await index(f.prefix)).paths;
	assert(indexed.length >= 3);
	await RedisSessionStorage.disablePathIndex({ client: admin, prefix: f.prefix });
	await f.old.refresh();
	const { touched } = await mixedChanges(f.old, indexed, `cancel-${stage}/base`);
	const before = await index(f.prefix);
	gate.release.resolve();
	await assert.rejects(enabling, /cancel/i);
	assert.deepEqual(await index(f.prefix), before, "Cancelled fill changed the set or size hash after disable");
	const actual = await contents(f.prefix);
	const fresh = await measured(`cancel-${stage}/reader`, () =>
		RedisSessionStorage.create({ client: admin, prefix: f.prefix }),
	);
	assert((fresh.counts.scan ?? 0) > 0, "Cancelled fill published a done mark");
	await answer(fresh.value, actual, touched);
	await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix, scanCount: 8 });
	await agrees(f.prefix, actual);
	await record({ label: `cancel-${stage}/content`, actual: digest(actual), touched });
}
async function wrongTypeCase(): Promise<void> {
	for (const field of ["sizes", "meta", "title"]) {
		const f = await fixture(`wrongtype-${field}`);
		await RedisSessionStorage.enablePathIndex({ client: admin, prefix: f.prefix });
		const storage = await RedisSessionStorage.create({ client: admin, prefix: f.prefix });
		const key = `${f.prefix}${field}`;
		await admin.del(key);
		await admin.set(key, "wrong type");
		const before = await contents(f.prefix);
		const pathsBefore = await admin.send("DUMP", [`${f.prefix}paths`]);
		const sizesBefore = await admin.send("DUMP", [`${f.prefix}sizes`]);
		if (field === "title") {
			const [src, dst] = Object.keys(before);
			await assert.rejects(storage.rename(src, dst), /WRONGTYPE/);
		} else {
			await assert.rejects(storage.writeText("/sessions/p0/new.jsonl", sessionContent(999)), /WRONGTYPE/);
		}
		assert.equal(await admin.get(`${f.prefix}file:/sessions/p0/new.jsonl`), null);
		assert.equal(await admin.get(key), "wrong type");
		assert.deepEqual(await contents(f.prefix), before, "Failed metadata preflight changed file bytes");
		assert.deepEqual(await admin.send("DUMP", [`${f.prefix}paths`]), pathsBefore);
		assert.deepEqual(await admin.send("DUMP", [`${f.prefix}sizes`]), sizesBefore);
		await record({ label: `wrongtype/${field}/unchanged`, files: digest(before) });
	}
}

function parsePoint(value: unknown): RedisIndexWriterPoint {
	assert(
		typeof value === "object" &&
			value !== null &&
			"point" in value &&
			"sequence" in value &&
			"method" in value &&
			"published" in value,
	);
	assert(["ready", "before", "after", "done", "error"].includes(String(value.point)));
	assert.equal(typeof value.sequence, "number");
	assert.equal(typeof value.method, "string");
	assert.equal(typeof value.published, "boolean");
	// This is our fixture's IPC schema; checks above validate every field the parent consumes.
	return value as RedisIndexWriterPoint;
}
async function killWriter(request: RedisIndexWriterRequest, phase: "before" | "published", delay: number) {
	const queue: RedisIndexWriterPoint[] = [];
	let pending: ((point: RedisIndexWriterPoint) => void) | undefined;
	const child = Bun.spawn(
		[process.execPath, path.resolve(import.meta.dir, "../fixtures/redis-index-writer.ts"), JSON.stringify(request)],
		{
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			env: process.env,
			ipc(message: unknown) {
				const point = parsePoint(message);
				if (pending) {
					const deliver = pending;
					pending = undefined;
					deliver(point);
				} else queue.push(point);
			},
		},
	);
	const unexpectedExit = child.exited.then(async code => {
		throw new Error(`Crash fixture exited ${code} before SIGKILL: ${await new Response(child.stderr).text()}`);
	});
	const next = async () => {
		if (queue.length > 0) return queue.shift()!;
		const deferred = Promise.withResolvers<RedisIndexWriterPoint>();
		pending = deferred.resolve;
		return Promise.race([deferred.promise, unexpectedExit]);
	};
	const trace: RedisIndexWriterPoint[] = [];
	try {
		for (;;) {
			const point = await next();
			trace.push(point);
			assert.notEqual(point.point, "error", JSON.stringify(point));
			assert.notEqual(
				point.point,
				"done",
				"Writer returned before a kill point; this would not count as a kill during its operation",
			);
			const beforeMutation =
				point.point === "before" && ["EVAL", "SET", "APPEND", "RENAME", "DEL"].includes(point.method);
			if (
				(phase === "before" && beforeMutation) ||
				(phase === "published" && point.point === "after" && point.published)
			) {
				await Bun.sleep(delay);
				child.kill("SIGKILL");
				const exitCode = await child.exited;
				assert(child.signalCode === "SIGKILL" || child.signalCode === 9, "Only an actual SIGKILL counts");
				const receipt = { exitCode, signal: child.signalCode, phase, delay, trace };
				await Bun.write(
					path.join(out, "last-kill.json"),
					JSON.stringify({ operation: request.operation, path: request.path, ...receipt }, null, 2),
				);
				return receipt;
			}
			child.send({ continue: point.sequence });
		}
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
	}
}
async function killCase(state: "filling" | "enabled", operation: RedisIndexOperation): Promise<void> {
	const f = await fixture(`kill-${state}-${operation}`);
	const paused = state === "filling" ? hold(admin, "fill") : undefined;
	const enabling = RedisSessionStorage.enablePathIndex({
		client: paused?.client ?? admin,
		prefix: f.prefix,
		scanCount: 8,
	});
	if (paused) await reachedHold(paused, enabling);
	else await enabling;
	const writer = await acl(f.prefix, "writer");
	const a = "/sessions/kills/a.jsonl";
	const b = "/sessions/kills/b.jsonl";
	const sidecar = "/sessions/kills/a/log.txt";
	const phases: ("before" | "published")[] = Array.from({ length: kills }, (_, i) =>
		i % 2 === 0 ? "before" : "published",
	);
	for (let i = phases.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		[phases[i], phases[j]] = [phases[j], phases[i]];
	}
	const results: unknown[] = [];
	let oldOutcomes = 0;
	let newOutcomes = 0;
	try {
		for (let i = 0; i < kills; i++) {
			const storage = await RedisSessionStorage.create({ client: admin, prefix: f.prefix });
			await storage.writeText(a, sessionContent(1000 + i));
			await storage.writeText(b, sessionContent(2000 + i));
			if (operation === "delete") await storage.writeText(sidecar, `sidecar ${i}\n`);
			if (operation === "write" && i % 2 === 0) await storage.unlink(a);
			const before = await contents(f.prefix);
			const beforeMtime = await hashRecord(`${f.prefix}meta`);
			const beforeTitles = await hashRecord(`${f.prefix}title`);
			const content =
				operation === "append" ? `{"type":"custom","data":"append ${i} ✓"}\n` : sessionContent(3000 + i);
			const after = { ...before };
			if (operation === "write") after[a] = content;
			if (operation === "append") after[a] += content;
			if (operation === "move") {
				after[b] = before[a];
				delete after[a];
			}
			if (operation === "delete")
				for (const p of Object.keys(after)) if (p === a || p.startsWith("/sessions/kills/a/")) delete after[p];
			const killed = await killWriter(
				{ url: writer.url, prefix: f.prefix, operation, path: a, destination: b, content },
				phases[i],
				Math.floor(random() * 5),
			);
			const actual = await contents(f.prefix);
			const outcome =
				digest(actual) === digest(before) ? "old" : digest(actual) === digest(after) ? "new" : "partial";
			assert.notEqual(outcome, "partial", `Partial ${operation} after SIGKILL ${state} #${i}`);
			await agrees(f.prefix, actual, state === "enabled" ? undefined : [a, b, sidecar]);
			const afterMtime = await hashRecord(`${f.prefix}meta`);
			const afterTitles = await hashRecord(`${f.prefix}title`);
			if (outcome === "old") {
				oldOutcomes++;
				assert.deepEqual(afterMtime, beforeMtime, "Killed old operation changed mtime metadata");
				assert.deepEqual(afterTitles, beforeTitles, "Killed old operation changed title metadata");
			} else {
				newOutcomes++;
				const expectedMtime = { ...beforeMtime };
				const expectedTitles = { ...beforeTitles };
				if (operation === "move") {
					expectedMtime[b] = expectedMtime[a];
					if (expectedTitles[a] !== undefined) expectedTitles[b] = expectedTitles[a];
					delete expectedMtime[a];
					delete expectedTitles[a];
				} else if (operation === "delete") {
					for (const p of Object.keys(before))
						if (!(p in actual)) {
							delete expectedMtime[p];
							delete expectedTitles[p];
						}
				} else {
					assert(
						Number.isFinite(Number(afterMtime[a])) && Number(afterMtime[a]) >= Number(beforeMtime[a] ?? 0),
						"Published write has no current mtime",
					);
					expectedMtime[a] = afterMtime[a];
					if (operation === "write") {
						const title: unknown = JSON.parse(afterTitles[a] ?? "null");
						assert(
							typeof title === "object" &&
								title !== null &&
								"title" in title &&
								"source" in title &&
								"updatedAt" in title,
						);
						assert.deepEqual(title, {
							title: `Session ${3000 + i}`,
							source: "user",
							updatedAt: "2026-01-01T00:00:00.000Z",
						});
						expectedTitles[a] = afterTitles[a];
					}
				}
				assert.deepEqual(afterMtime, expectedMtime, "Published operation has partial mtime metadata");
				assert.deepEqual(afterTitles, expectedTitles, "Published operation has partial title metadata");
			}
			await answer(await RedisSessionStorage.create({ client: admin, prefix: f.prefix }), actual, [a, b, sidecar]);
			results.push({
				iteration: i,
				...killed,
				outcome,
				before: digest(before),
				after: digest(after),
				actual: digest(actual),
				touched: Object.fromEntries([a, b, sidecar].map(p => [p, actual[p] ?? null])),
			});
			await Bun.write(
				path.join(out, `kills-${state}-${operation}.json`),
				JSON.stringify({ seed, state, operation, results }, null, 2),
			);
		}
		if (paused) {
			paused.release.resolve();
			await enabling;
		}
		await agrees(f.prefix, await contents(f.prefix));
		assert.equal(results.length, kills);
		assert(oldOutcomes > 0 && newOutcomes > 0, "Schedule must exercise both complete old and complete new states");
		await record({
			label: `kills/${state}/${operation}`,
			actualSigkills: results.length,
			oldOutcomes,
			newOutcomes,
			journal: `kills-${state}-${operation}.json`,
		});
	} finally {
		if (paused) {
			paused.release.resolve();
			await enabling.catch(() => {});
		}
	}
}

let failed: unknown;
try {
	await record({
		label: "setup",
		redis: String(await admin.send("INFO", ["server"])).match(/redis_version:([^\r\n]+)/)?.[1],
		scenario,
	});
	if (scenario === "all" || scenario === "default") await defaultCase();
	if (scenario === "base-control") await baseControlCase();
	if (scenario === "all" || scenario === "acl") await getDeniedCase();
	if (scenario === "all" || scenario === "acl6") await firstArgumentAclCase();
	if (scenario === "all" || scenario === "barrier") await enableBarrierCase();
	if (scenario === "acl-race") await inFlightGrantCase();
	if (scenario === "all" || scenario === "enabled") await enabledCase();
	if (scenario === "all" || scenario === "scoped") await scopedCase();
	if (scenario === "all" || scenario === "paused") await pausedCase();
	if (scenario === "all" || scenario === "paused") {
		await concurrentEnableCase("fill");
		await concurrentEnableCase("finish");
	}
	if (scenario === "all" || scenario === "disable") await disableCase();
	if (scenario === "all" || scenario === "cancel") {
		await cancelledCase("fill");
		await cancelledCase("finish");
	}
	if (scenario === "all" || scenario === "wrongtype") await wrongTypeCase();
	if (scenario === "all" || scenario === "kills")
		for (const state of ["filling", "enabled"] as const)
			for (const op of ["write", "append", "move", "delete"] as const) await killCase(state, op);
	await record({ label: "PASS", scenario });
} catch (error) {
	failed = error;
	// Bun's RedisError can have no stack; its name and message still identify the failure.
	await record({ label: "FAIL", error: error instanceof Error && error.stack ? error.stack : String(error) });
} finally {
	for (const prefix of prefixes) for (const key of await scan(`${prefix}*`)) await admin.del(key);
	for (const user of users) await admin.send("ACL", ["DELUSER", user]);
	for (const client of connections) client.close();
}
console.log(path.join(out, "evidence.json"));
if (failed) throw failed;
