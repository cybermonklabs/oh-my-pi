/**
 * An interactive resume of a session whose subagent tree is large starts without reading the tree: the status
 * line shows the root's own recorded spend and its task results' worker spend labelled partial, and the HUD keeps
 * the Agent Hub one click away while this session's agent count is unknown. Opening the Hub then registers the
 * tree and reads each worker's history, as it always did, and the label goes once that load read every history
 * with the hub open. A fork, a branch, a move or a switch shows the new root's spend at once, and decides it
 * afresh, also on a return to a root left earlier. A session this process started (`SessionManager.create`, `/new`,
 * `--session-id`) shows no label.
 *
 * The root is resumed as the CLI resumes it (`createSessionManager` with `--resume <file>`), from its newest
 * compaction, and every statement or command the store sends, and every storage call, is watched for the tree's
 * paths. Runs on SQLite and file storage always, and on PostgreSQL, MySQL and Redis when `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` / `OMP_TEST_REDIS_URL` name a throwaway server.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SESSION_ACTIVATION_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager, type SessionManagerStateSnapshot } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	SessionReadConflictError,
	type SessionStorage,
	sessionStoreTakesNoLease,
	setDefaultSessionStorage,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SESSION_TRANSFER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import {
	emptyMirrorState,
	RemoteAgentSession,
	SessionHostClient,
} from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { SessionHostProtocol } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import type { NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";
import { byteSize } from "../helpers/longest-value";
import { assistant, toolResult, usage, user } from "../session/resume-tail-fixture";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	STILL,
	until,
} from "../session/sql-session-lease-fixture";

const STORES: ReadonlyArray<{ kind: string; url: string | undefined }> = [
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ kind: adapter, url })),
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
	{ kind: "file", url: "file" },
];
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const KiB = 1024;
/** The wide part of the tree: direct workers of the root. */
const WIDE = 24;
/** The deep part: a chain of workers, each the only child of the one before. */
const DEEP = 6;
/** Each worker transcript's two replies: 0.125 + 0.375. */
const WORKER_COST = 0.5;
/** The root's own replies (0.25 before its compaction, 0.5 after), and its two task results (1.5 before, 0.75 after). */
const OWN_COST = 0.75;
const TASK_RESULTS_COST = 2.25;
/** The status line's cost segment while only the root's task results are known. */
const FLOOR = `$${OWN_COST.toFixed(2)} (+${TASK_RESULTS_COST.toFixed(2)} partial)`;
/** The tree total once the Agent Hub has read every worker: the Hub raises the amount, the label stays. */
const HUB_READ = `$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP) * WORKER_COST).toFixed(2)} partial)`;
/** The tree total, exact: every worker's spend from its published summary. */
const KNOWN = `$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP) * WORKER_COST).toFixed(2)})`;
/** The text the HUD's idle agents control reads while this session's agent count is unknown. */
const UNKNOWN_AGENTS = "No agents running · open the hub to load this session's agents";

interface Tree {
	rootFile: string;
	/** The root's artifacts directory, without its final separator. */
	artifacts: string;
	/** The root's session id followed by a path separator: every path under the artifacts directory holds it. */
	marker: string;
	/** Every worker transcript's path. */
	workers: string[];
	/** A user message of the root's last turn, to branch at. */
	lastRequest: string;
}

/** What one backend statement, command or storage call that named the tree did. */
interface Read {
	what: string;
	/** Bytes of what it returned; 0 until it answers, and for one that failed. */
	returned: number;
	/** It names a directory of the tree, or a bound of one's key range: a read of the worker index. */
	index: boolean;
	/** It names a worker transcript: a read of the transcript. */
	transcript: boolean;
	/**
	 * The worker transcripts it named, by path. Kept apart from {@link Read.what}, which is bounded and can hold a
	 * Lua script's text rather than the key it runs on, so per-transcript bytes are attributed on every store.
	 */
	files: readonly string[];
}

/**
 * Whether `value` holds a transcript path (`.jsonl`) or a directory under the root's artifacts directory, as a
 * bound value, in a statement's text or a command's key, or as a returned path. The root's own draft
 * (`<artifacts>/draft.txt`, which the composer reads at start) is no transcript of the tree.
 */
function namesTree({ marker }: Pick<Tree, "marker">, value: string): boolean {
	for (let at = value.indexOf(marker); at !== -1; at = value.indexOf(marker, at + 1)) {
		const rest = value.slice(at + marker.length);
		const end = rest.search(/["'\s),]/);
		const tail = end === -1 ? rest : rest.slice(0, end);
		if (tail === "" || tail.endsWith(path.sep) || tail.endsWith(".jsonl") || !tail.includes(".")) return true;
	}
	return false;
}

/** How `strings` name the tree: a worker transcript, a directory or key-range bound of it, a worker's id. */
function classify(tree: Tree | undefined, strings: readonly string[]): Omit<Read, "what" | "returned"> | undefined {
	if (!tree) return undefined;
	const ids = tree.workers.map(file => path.basename(file, ".jsonl"));
	const files = tree.workers.filter(file => strings.some(value => value.includes(file)));
	const transcript = files.length > 0;
	const index = strings.some(
		value =>
			value === tree.artifacts ||
			value === `${tree.artifacts}0` ||
			(namesTree(tree, value) && !tree.workers.some(file => value.includes(file))),
	);
	if (transcript || index || strings.some(value => ids.includes(value))) return { index, transcript, files };
	return undefined;
}

/** Every string in `value`: itself, an array's, an object's values', to a small depth. */
function stringsOf(value: unknown, depth = 0, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (depth < 3 && Array.isArray(value)) for (const item of value) stringsOf(item, depth + 1, out);
	else if (depth < 3 && value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
		for (const item of Object.values(value)) stringsOf(item, depth + 1, out);
	}
	return out;
}

/** `client` recording in `seen`, when sent, every statement it, its transactions and reserved connections run. */
function watchedSqlClient(client: SqlSessionStorageClient, seen: Read[], tree: () => Tree | undefined) {
	const exec = async (
		executor: SqlSessionStorageTransaction,
		query: string,
		values: unknown[] | undefined,
	): Promise<SqlSessionStorageResult> => {
		const kinds = classify(tree(), [query, ...stringsOf(values ?? [])]);
		const read = kinds && { what: `${query.slice(0, 120)} ${JSON.stringify(values)}`, returned: 0, ...kinds };
		if (read) seen.push(read);
		const rows = await executor.unsafe(query, values);
		// A query of several statements answers one result each.
		const results = rows.length > 0 && rows.every(Array.isArray) ? (rows as unknown[][]) : [rows as unknown[]];
		let returned = 0;
		const strings: string[] = [];
		for (const result of results) {
			for (const row of result as Array<Record<string, unknown>>) {
				for (const value of Object.values(row)) {
					returned += byteSize(value);
					if (typeof value === "string") strings.push(value);
				}
			}
		}
		if (read) read.returned += returned;
		// Rows that list the tree's paths (a directory's index) read no transcript.
		else if (classify(tree(), strings)) {
			seen.push({
				what: `${query.slice(0, 120)} (listed the tree)`,
				returned,
				index: true,
				transcript: false,
				files: [],
			});
		}
		return rows;
	};
	const watched = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => exec(executor, query, values),
	});
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (query, values) => exec(client, query, values),
		transaction: callback => client.transaction(async transaction => callback(watched(transaction))),
		...reserveWrapped(client, watched),
	};
	return wrapped;
}

/** Redis commands that read a key's size or list keys, not its value: reads of the index. */
const REDIS_INDEX_COMMANDS: Record<string, true> = {
	strlen: true,
	scan: true,
	exists: true,
	keys: true,
	type: true,
	ttl: true,
	pttl: true,
};

/**
 * `client` recording in `seen` every command whose keys or arguments, or whose reply, name the tree. A command
 * that reads a size or lists keys ({@link REDIS_INDEX_COMMANDS}) counts as an index read; every other command that
 * names a worker transcript counts as a read of it.
 */
function watchedRedisClient<C extends object>(client: C, seen: Read[], tree: () => Tree | undefined): C {
	return new Proxy(client, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			return async (...args: unknown[]) => {
				const command = (property === "send" ? String(args[0]) : String(property)).toLowerCase();
				const named = classify(tree(), stringsOf(args));
				const kinds =
					named && REDIS_INDEX_COMMANDS[command] === true
						? { index: true, transcript: false, files: named.files }
						: named;
				const what = `${String(property)} ${JSON.stringify(args).slice(0, 200)}`;
				const read = kinds && { what, returned: 0, ...kinds };
				if (read) seen.push(read);
				const reply: unknown = await Reflect.apply(value, target, args);
				const strings = stringsOf(reply);
				const returned = strings.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
				if (read) read.returned += returned;
				// A reply that lists the tree's keys or paths (a scan, the index) reads no transcript.
				else if (classify(tree(), strings)) {
					seen.push({
						what: `${String(property)} (listed the tree)`,
						returned,
						index: true,
						transcript: false,
						files: [],
					});
				}
				return reply;
			};
		},
	});
}

/** Bytes of a storage call's answer: a string's, a buffer's, an array's items'. */
function answerBytes(value: unknown): number {
	if (typeof value === "string") return Buffer.byteLength(value);
	if (value instanceof Uint8Array) return value.byteLength;
	if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + answerBytes(item), 0);
	return 0;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
	return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

/** What a watched storage does on a worker's whole-history read (`readChunks(file, from, "stored")`), before it reads. */
type FullRead = (file: string) => Promise<void>;

/** What a watched storage does on a directory load (`load({ dirs })`), before it loads. */
type DirLoad = (dirs: readonly string[]) => Promise<void>;

/** The error a watched storage throws instead of running a call, when it returns one. */
type FailCall = (method: string, args: readonly unknown[]) => Error | undefined;

/**
 * `storage` behind a proxy whose methods run on the storage itself; every call whose arguments name the tree (see
 * {@link classify}) is recorded in `calls`, with the bytes it returns. The hooks run first: `failCall` can fail
 * any call, `fullRead` runs before a worker's whole-history read and `dirLoad` before a directory load, each able
 * to hold the call or fail it.
 */
function watchedStorage(
	storage: SessionStorage,
	calls: Read[],
	tree: () => Tree | undefined,
	hooks: () => { fullRead?: FullRead; dirLoad?: DirLoad; failCall?: FailCall } | undefined,
): SessionStorage {
	return new Proxy(storage, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const kinds = classify(tree(), stringsOf(args));
				const read = kinds && { what: `${String(property)}(${JSON.stringify(args[0])})`, returned: 0, ...kinds };
				if (read) calls.push(read);
				const failure = hooks()?.failCall?.(String(property), args);
				if (failure) throw failure;
				const dirLoad = hooks()?.dirLoad;
				const dirs = (args[0] as { dirs?: readonly string[] } | undefined)?.dirs;
				if (property === "load" && dirLoad && dirs) {
					return dirLoad(dirs).then(() => Reflect.apply(value, target, args));
				}
				const hold = hooks()?.fullRead;
				if (property === "readChunks" && args[2] === "stored" && args[3] === undefined && hold) {
					return (async function* () {
						await hold(String(args[0]));
						for await (const chunk of Reflect.apply(value, target, args) as AsyncIterable<unknown>) {
							if (read) read.returned += answerBytes(chunk);
							yield chunk;
						}
					})();
				}
				const result: unknown = Reflect.apply(value, target, args);
				if (!read) return result;
				if (result instanceof Promise) {
					return result.then(answer => {
						read.returned += answerBytes(answer);
						return answer;
					});
				}
				if (isAsyncIterable(result)) {
					return (async function* () {
						for await (const chunk of result) {
							read.returned += answerBytes(chunk);
							yield chunk;
						}
					})();
				}
				read.returned += answerBytes(result);
				return result;
			};
		},
	});
}

/** A store of one kind: a writer of the tree, and the store the CLI opens, its backend and its calls watched. */
interface Store extends AsyncDisposable {
	kind: string;
	sessionDir: string;
	writer: SessionStorage;
	/** The store as the CLI opens it (claims its sessions, loads nothing when it opens), behind its watches. */
	reader: SessionStorage;
	/** What the reader's backend did that named the tree: SQL statements, Redis commands (none for file storage). */
	backend: Read[];
	/** The reader's storage calls that named the tree. */
	calls: Read[];
	/** The tree the watches classify against; set once it is written. */
	tree?: Tree;
	/** Runs before a worker's whole-history read through the reader. */
	fullRead?: FullRead;
	/** Runs before a directory load through the reader. */
	dirLoad?: DirLoad;
	/** Fails a call through the reader. */
	failCall?: FailCall;
	/**
	 * Another holder takes the session `id`'s claim, as one that came, wrote and released does (a lease row's
	 * delete): stores whose claim is a lease row only.
	 */
	loseClaim?: (id: string) => Promise<void>;
	[Symbol.asyncDispose](): Promise<void>;
}

async function openStore(kind: string, url: string, dir: TempDir): Promise<Store> {
	const backend: Read[] = [];
	const calls: Read[] = [];
	const sessionDir = path.join(dir.path(), "sessions", "-project-");
	let store: Store;
	const watch = (storage: SessionStorage) =>
		watchedStorage(
			storage,
			calls,
			// The stores run statements while they open, before `store` is set.
			() => store?.tree,
			() => store,
		);
	if (kind === "file") {
		store = {
			kind,
			sessionDir,
			writer: new FileSessionStorage(),
			reader: watch(new FileSessionStorage()),
			backend,
			calls,
			async [Symbol.asyncDispose]() {},
		};
		return store;
	}
	if (kind === "redis") {
		const admin = new RedisClient(url);
		const prefix = `startup-no-tree-walk:${crypto.randomUUID()}:`;
		const writer = await RedisSessionStorage.create({ client: admin, prefix });
		await writer.refresh();
		const reader = await RedisSessionStorage.create({
			client: watchedRedisClient(admin, backend, () => store?.tree),
			prefix,
		});
		store = {
			kind,
			sessionDir,
			writer,
			reader: watch(reader),
			backend,
			calls,
			async [Symbol.asyncDispose]() {
				try {
					await writer.drain();
					await reader.drain();
					const keys = (await admin.send("KEYS", [`${prefix}*`])) as string[];
					if (keys.length > 0) await admin.send("DEL", keys);
				} finally {
					admin.close();
				}
			},
		};
		return store;
	}
	const db: LeaseDb = await openLeaseDb(kind as (typeof LEASE_BACKENDS)[number]["adapter"], url);
	const writer = await db.open({ claims: false });
	const reader = await db.open({
		lease: STILL,
		load: false,
		wrap: client => watchedSqlClient(client, backend, () => store?.tree),
	});
	store = {
		kind,
		sessionDir,
		writer,
		reader: watch(reader),
		backend,
		calls,
		...(kind === "sqlite"
			? {}
			: {
					loseClaim: async (id: string) => {
						await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [id]);
					},
				}),
		[Symbol.asyncDispose]: () => db[Symbol.asyncDispose](),
	};
	return store;
}

/**
 * A finished worker's transcript: a long user turn and two replies costing {@link WORKER_COST} times `scale`,
 * every record written at `at`. It holds no exit record, so its tail settles nothing: what reads it past the
 * tail reads all of it.
 */
function workerTranscript(id: string, scale = 1, at: string = TIMESTAMP): string {
	const message = (entryId: string, parentId: string, cost: number) => ({
		type: "message",
		id: entryId,
		parentId,
		timestamp: at,
		message: {
			role: "assistant",
			content: [{ type: "text", text: `${id} done` }],
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: { input: 10, output: 20, totalTokens: 30, cost: { total: cost } },
		},
	});
	return `${[
		{ type: "session", version: 3, id, timestamp: at, cwd: "/project" },
		{ type: "session_init", id: "start", parentId: null, timestamp: at, agent: "task", task: `Work ${id}` },
		{
			type: "message",
			id: "u1",
			parentId: "start",
			timestamp: at,
			message: { role: "user", content: `${id} `.repeat(8 * KiB), timestamp: 1 },
		},
		message("a1", "u1", 0.125 * scale),
		message("a2", "a1", 0.375 * scale),
	]
		.map(record => JSON.stringify(record))
		.join("\n")}\n`;
}

/** A reply of `cost` with `text`. */
function reply(text: string, cost: number) {
	return { ...assistant(text, "anthropic", "claude-sonnet-4-5"), usage: usage(10, cost) };
}

/** A completed `task` result whose child spent `cost`. */
function taskResult(n: number, cost: number) {
	return { ...toolResult("task", { usage: usage(10, cost) }), toolCallId: `call-task-${n}` };
}

/**
 * A root session, written through `SessionManager` with a compaction about 300 KiB before its end (so a resume
 * reads it from that compaction on; none with `compacted: false`), and a wide and a deep tree of finished workers
 * in its artifacts directory: legacy journals with no spend summary, or with `published`, each journal written with
 * its writer's spend summary ({@link WORKER_COST}).
 */
async function writeTree(store: Store, cwd: string, { compacted = true, published = false } = {}): Promise<Tree> {
	const writer = store.writer;
	const manager = SessionManager.create(cwd, store.sessionDir, writer, { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-sonnet-4-5");
	await manager.ensureOnDisk();
	const rootFile = manager.getSessionFile()!;
	manager.appendMessage(user("start the work"));
	manager.appendMessage(reply("planned", 0.25));
	manager.appendMessage(taskResult(1, 1.5));
	const padded: string[] = [];
	for (let n = 0; n < 360; n++) {
		const text = `p${n} `.repeat(KiB);
		padded.push(manager.appendMessage(n % 2 === 0 ? user(text) : reply(text, 0)));
	}
	if (compacted) manager.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
	manager.appendMessage(taskResult(2, 0.75));
	manager.appendMessage(reply("reviewed", 0.5));
	const lastRequest = manager.appendMessage(user("the last request"));
	manager.appendMessage(reply("the last answer", 0));
	const sessionId = manager.getSessionId();
	await manager.close();

	const artifacts = rootFile.slice(0, -".jsonl".length);
	const workers: string[] = [];
	for (let n = 0; n < WIDE; n++) workers.push(path.join(artifacts, `Worker${n}.jsonl`));
	let dir = artifacts;
	for (let n = 0; n < DEEP; n++) {
		workers.push(path.join(dir, `Deep${n}.jsonl`));
		dir = path.join(dir, `Deep${n}`);
	}
	for (const file of workers) {
		const text = workerTranscript(path.basename(file, ".jsonl"));
		if (published) await writer.writeTextAtomic(file, text, { spendCost: WORKER_COST });
		else await writer.writeText(file, text);
	}
	await writer.drain?.();
	const marker = `${sessionId}${path.sep}`;
	// The root's file name ends in its id, of hex digits and dashes: no store escapes anything in a path under it.
	expect(path.basename(rootFile, ".jsonl").endsWith(sessionId)).toBe(true);
	expect(marker).toMatch(/^[0-9a-f-]+\/$/);
	return { rootFile, artifacts, marker, workers, lastRequest };
}

function nodes(root: NativeNode): NativeNode[] {
	const out: NativeNode[] = [root];
	for (const child of root.c ?? []) if ("k" in child) out.push(...nodes(child));
	return out;
}

function prop(node: NativeNode | undefined, name: string): unknown {
	return node?.p ? Reflect.get(node.p, name) : undefined;
}

/** A HUD segment's hover label: its title without the keyboard route after two spaces. */
function hoverLabel(segment: NativeNode | undefined): string {
	return String(prop(segment, "title")).split("  ")[0]!;
}

function plainRows(rows: readonly string[]): string[] {
	return rows.map(row => Bun.stripANSI(row).trimEnd());
}

/** Interactive mode on a terminal after `init`, over a session the caller opened. */
interface Interactive {
	mode: InteractiveMode;
	session: AgentSession;
	sessionManager: SessionManager;
	term: VirtualTerminal;
	/** The status line's cost segment as its top border paints it (`$0.75 (+2.25 partial)`), if shown. */
	cost(): string | undefined;
	/** The HUD's agents segment. */
	agentsSegment(): NativeNode | undefined;
	/** What the screen shows. */
	screen(): string;
	close(): Promise<void>;
}

/** `InteractiveMode.init` over `sessionManager` on a terminal, as the interactive CLI starts. */
async function startMode(sessionManager: SessionManager, cwd: string): Promise<Interactive> {
	const authStorage = await AuthStorage.create(path.join(cwd, `auth-${crypto.randomUUID()}.db`));
	// A key for the session's model: a switch restores the model its target session recorded.
	await authStorage.credentials.set("anthropic", [{ type: "api_key", key: "sk-test-anthropic" }]);
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing test model");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager,
		settings: Settings.isolated({ "spelling.autocomplete": "off" }),
		modelRegistry,
	});
	// A store that takes no ownership lease (Redis) refuses a person's resume unless the person opts in for it. The
	// resumes this terminal makes are the person's, consent given: the /resume picker's question is answered yes,
	// which scopes the opt-in to the session it names, and a switch that carries no opt-in of its own passes one.
	const unleased = sessionStoreTakesNoLease(sessionManager.getStorage());
	if (unleased) {
		const switchSession = session.switchSession.bind(session);
		session.switchSession = (file, options) =>
			switchSession(file, { ...options, allowUnleasedResume: options?.allowUnleasedResume ?? true });
	}
	const term = new VirtualTerminal(240, 40);
	const composer = new Composer({ terminal: term });
	const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, composer);
	if (unleased) {
		const confirm = mode.showHookConfirm.bind(mode);
		mode.showHookConfirm = (title, message, dialogOptions) =>
			title === "Resume Session" ? Promise.resolve(true) : confirm(title, message, dialogOptions);
	}
	await mode.init({ suppressWelcomeIntro: true });
	return {
		mode,
		session,
		sessionManager,
		term,
		cost: () => Bun.stripANSI(mode.statusLine.getTopBorder(240).content).match(/\$\d+\.\d\d( \([^)]*\))?/)?.[0],
		agentsSegment: () =>
			nodes(mode.describeHudPills()).find(node => node.key === "agents" && prop(node, "role") === "omp.hud.seg"),
		screen: () => plainRows(term.getViewport()).join("\n"),
		close: async () => {
			mode.stop();
			await session.dispose();
			authStorage.close();
		},
	};
}

interface Reads {
	/** Backend statements or commands that named the tree, and the bytes they returned. */
	backend: number;
	backendBytes: number;
	/** Storage calls that named the tree, and the bytes they returned. */
	calls: number;
	callBytes: number;
	/** Of all of those, reads of the worker index and reads of a worker transcript. */
	index: number;
	transcript: number;
	/** The first few of each, for a failure message. */
	first: string[];
}

/** Where a store's watches stood: the count of each list. */
interface Mark {
	backend: number;
	calls: number;
}

function markOf(store: Store): Mark {
	return { backend: store.backend.length, calls: store.calls.length };
}

/** What `store` did that named the tree from `from` up to `to` (now by default). */
function readsOf(store: Store, from: Mark = { backend: 0, calls: 0 }, to: Mark = markOf(store)): Reads {
	const backend = store.backend.slice(from.backend, to.backend);
	const calls = store.calls.slice(from.calls, to.calls);
	const all = [...backend, ...calls];
	return {
		backend: backend.length,
		backendBytes: backend.reduce((sum, read) => sum + read.returned, 0),
		calls: calls.length,
		callBytes: calls.reduce((sum, read) => sum + read.returned, 0),
		index: all.filter(read => read.index).length,
		transcript: all.filter(read => read.transcript).length,
		first: [...backend.slice(0, 5), ...calls.slice(0, 5)].map(read => read.what),
	};
}

/** Storage calls that list the tree or read its index: no transcript byte. */
const INDEX_CALLS =
	/^(?:refresh|load|isLoaded|listFilesSync|listDirsSync|listUnderSync|listPrefixSync|existsSync|statSync)\(/;
/** A statement or command that reads a transcript's bytes: SQL's parts or content, Redis's `GET`/`GETRANGE`. */
const BODY_READ = /\b\w+_parts\b|\bcontent\b|\bGETRANGE\b|['"]GET['"]|^(?:get|getrange)\b/i;

/**
 * What `store` did that named the tree from `from` on, sorted by what the published spend allows after the first
 * frame: `body`, any read of a transcript's bytes (none is allowed); `spend`, the paths each `readSpend` call named;
 * `other`, a storage call that is neither a listing nor `readSpend` (none is allowed).
 */
function spendReadsOf(store: Store, from: Mark): { body: string[]; spend: number[]; other: string[] } {
	const body: string[] = [];
	const spend: number[] = [];
	const other: string[] = [];
	for (const read of store.backend.slice(from.backend)) if (BODY_READ.test(read.what)) body.push(read.what);
	for (const read of store.calls.slice(from.calls)) {
		if (read.what.startsWith("readSpend(")) spend.push(JSON.parse(read.what.slice("readSpend(".length, -1)).length);
		else if (!INDEX_CALLS.test(read.what)) other.push(read.what);
	}
	return { body, spend, other };
}

/**
 * Bytes `store` returned since `from` for calls and statements that named the transcript `file`, by its name with
 * its extension ({@link Read.files}). Every store attributes its own reads this way: a storage call names the path
 * it was given, a statement the values it ran with, and a Redis command the keys of its script, which its recorded
 * text does not hold.
 */
function bytesOfFile(store: Store, from: Mark, file: string): number {
	const all = [...store.backend.slice(from.backend), ...store.calls.slice(from.calls)];
	return all
		.filter(read => read.files.some(named => path.basename(named) === file))
		.reduce((sum, read) => sum + read.returned, 0);
}

interface Started extends Interactive {
	/** Where the watches stood once `createSessionManager` returned: the CLI's own session-directory load is before. */
	opened: Mark;
	/** Whether the open read the root from its newest compaction on (before the root's own older entries loaded). */
	partialOpen: boolean;
}

/**
 * Start as the interactive CLI does with `args`: `createSessionManager` on the store as the default (it loads the
 * session directory's index, then opens, forks or creates the session), the usage the SDK reads at open, then
 * `InteractiveMode.init` on a terminal. `InteractiveMode.init` cannot start on a root read from its newest
 * compaction on (its to-do HUD walks the whole branch, `getBranch()`), so the root's own older entries are read
 * before it: bytes of the root, not of any worker.
 */
async function startCli(store: Store, cwd: string, args: string[]): Promise<Started> {
	const parsed = parseArgs(args);
	parsed.sessionDir = store.sessionDir;
	const sessionManager = await createSessionManager(parsed, cwd, cliSettings());
	if (!sessionManager) throw new Error(`${args.join(" ")} selected no session`);
	const opened = markOf(store);
	await sessionManager.admitHistory();
	await sessionManager.withHistory(() => sessionManager.readReducer(usageReducer));
	const partialOpen = !sessionManager.isHistoryLoaded();
	await sessionManager.loadHistory();
	return { ...(await startMode(sessionManager, cwd)), opened, partialOpen };
}

/**
 * Resume `rootFile` as `omp --resume <file>` does ({@link startCli}): with `--allow-unleased-resume` on a store that
 * takes no ownership lease (Redis), which refuses the resume without it.
 */
function startInteractive(store: Store, cwd: string, rootFile: string): Promise<Started> {
	const optIn = sessionStoreTakesNoLease(store.reader) ? ["--allow-unleased-resume"] : [];
	return startCli(store, cwd, ["--resume", rootFile, ...optIn]);
}

/** A live session handle whose own replies cost `cost` (read at each call), as the registry and the cost sum read it. */
function liveSession(cost: number | (() => number)) {
	const spend = typeof cost === "number" ? () => cost : cost;
	return {
		getSessionStats: () => ({
			tokens: { input: 0, output: 0, cacheWrite: 0 },
			assistantMessages: 0,
			toolCalls: 0,
		}),
		sessionManager: { getUsageStatistics: () => ({ cost: spend(), subagentCost: 0 }) },
		dispose: async () => {},
	};
}

/** A session created empty in this process, in interactive mode, on one store. */
interface Created {
	store: Store;
	cwd: string;
	/** The session's id, which its spawns record. */
	id: string;
	/** The transcript path of the worker `name` in the session's tree. */
	fileOf(name: string): string;
}

/**
 * A spawn of `created` registered as the SDK registers it before its session exists (`running`, no session, its
 * transcript path, and, unless `pathOnly`, the root session its record names), and its kill before the session is
 * attached.
 */
function preRegister(created: Created, id: string, { pathOnly = false }: { pathOnly?: boolean } = {}) {
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id,
		displayName: id,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: null,
		sessionFile: created.fileOf(id),
		...(pathOnly ? {} : { history: { rootSessionId: created.id } }),
		status: "running",
	});
	return {
		ref,
		killBeforeAttach: () => {
			registry.detachSession(id, ref);
			registry.setStatus(id, "aborted", ref);
		},
	};
}

/**
 * A worker of `created` driven through the registry as a spawn and the lifecycle drive it: registered (its tree
 * membership by its path alone with `pathOnly`), its session attached, billing `cost`; `bill` raises its spend,
 * `park` takes this run's cost snapshot and detaches with it as the lifecycle's park does, `revive` attaches a
 * session again, `kill` detaches with no snapshot, `exit` parks with no snapshot (a worker's exit, thread services),
 * and `newJournal` moves the live session to another journal whose spend starts at 0 (`/new` in the worker, as the
 * SDK reports it: the same handle attached again with the new file), in the tree or at `outside`. No badge sync runs
 * in between.
 */
function runWorker(created: Created, id: string, cost: number, options: { pathOnly?: boolean } = {}) {
	const registry = AgentRegistry.global();
	const { ref } = preRegister(created, id, options);
	let spend = cost;
	let file = created.fileOf(id);
	let session = liveSession(() => spend);
	registry.attachSession(id, session as never, file, ref);
	return {
		bill: (total: number) => {
			spend = total;
		},
		park: () => {
			registry.setHistory(id, { directCost: spend }, file);
			registry.detachSession(id, ref);
			registry.setStatus(id, "parked", ref);
			// The lifecycle's park settles the run once its session's dispose drained it.
			registry.settleRunCost(id, spend, ref);
		},
		revive: (total: number) => {
			spend = total;
			session = liveSession(() => spend);
			registry.attachSession(id, session as never, file, ref);
			registry.setStatus(id, "running", ref);
		},
		kill: () => {
			registry.detachSession(id, ref);
			registry.setStatus(id, "aborted", ref);
		},
		exit: () => {
			registry.detachSession(id, ref);
			registry.setStatus(id, "parked", ref);
		},
		newJournal: (outside?: string, total = 0) => {
			spend = total;
			file = outside ?? created.fileOf(`${id}-next`);
			registry.attachSession(id, session as never, file, ref);
		},
	};
}

/**
 * A live worker of the session whose transcript is `sessionFile`, idle, whose own replies cost `cost`; spawned by the
 * session whose id is `rootSessionId` when given (a spawn records it).
 */
function registerLiveWorker(id: string, sessionFile: string, cost: number, rootSessionId?: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: liveSession(cost),
		sessionFile,
		...(rootSessionId ? { history: { rootSessionId } } : {}),
		status: "idle",
	} as never);
}

/**
 * Hold `sessionId`'s ownership lease in another thread of this process (fixture `session-lease-worker.ts`): a holder
 * this thread's lease map does not know, as a worker thread or another omp process is. Disposing lets it go.
 */
async function holdLeaseInThread(sessionId: string): Promise<AsyncDisposable> {
	const worker = new Worker(new URL("../fixtures/session-lease-worker.ts", import.meta.url), {
		workerData: { sessionId },
	});
	const first = await new Promise<unknown>((resolve, reject) => {
		worker.once("message", resolve);
		worker.once("error", reject);
	});
	if (first !== "locked") {
		await worker.terminate();
		throw new Error(`The thread could not take ${sessionId}'s lease: ${String(first)}`);
	}
	return {
		async [Symbol.asyncDispose]() {
			const released = new Promise<unknown>(resolve => worker.once("message", resolve));
			worker.postMessage("release");
			await released;
			await worker.terminate();
		},
	};
}

/**
 * A worker of the session whose id is `rootSessionId` that ran and ended here, `parked` or `aborted` (killed), with
 * the cost its end recorded: its replies cost `cost`.
 */
function registerParkedWorker(
	id: string,
	sessionFile: string,
	rootSessionId: string,
	cost: number,
	status: "parked" | "aborted" = "parked",
): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: null,
		sessionFile,
		history: {
			directCost: cost,
			rootSessionId,
			metrics: { tokens: 60, requests: 2, tools: 0, cost, durationMs: 0, durationKind: "unknown" },
		},
		status,
	});
}

/**
 * Record in `rootFile` that its session moved to another machine: the `departed` entry `omp session moved` appends
 * (that command reads a local file; this appends through the store, on any store).
 */
async function markMoved(store: Store, cwd: string, rootFile: string): Promise<void> {
	const manager = await SessionManager.open(rootFile, cwd, store.writer, { suppressBreadcrumb: true });
	try {
		const details = { kind: "departed" as const, to: "another machine" };
		manager.appendCustomMessageEntry(SESSION_TRANSFER_MESSAGE_TYPE, "Moved to another machine.", true, details);
		await manager.flush();
	} finally {
		await manager.close();
	}
}

/**
 * Open the Agent Hub as a click on the HUD's agents control does (its `agents.open` action runs
 * `showAgentHub`), and wait until the hub's load of the persisted agents ended: its promise settled and what
 * follows it ran.
 */
async function openHub(started: Interactive): Promise<void> {
	const loads: Promise<void>[] = [];
	const register = persistedAgents.registerPersistedSubagents;
	const spy = vi
		.spyOn(persistedAgents, "registerPersistedSubagents")
		.mockImplementation((...args: Parameters<typeof register>) => {
			const load = register(...args);
			loads.push(load);
			return load;
		});
	try {
		started.mode.showAgentHub();
		await until(() => loads.length > 0, 10_000, { what: "the hub to start its load" });
		await Promise.all(loads);
	} finally {
		spy.mockRestore();
	}
	// The hub's load runs its callback after the scan's promise settles.
	const settled = Promise.withResolvers<void>();
	setImmediate(settled.resolve);
	await settled.promise;
}

/** Close the open Agent Hub with Escape, as a person does. */
async function closeHub(started: Interactive): Promise<void> {
	await started.term.waitForRender(() => started.screen().includes("Agent Hub"));
	started.term.sendInput("\x1b");
	await until(() => !started.screen().includes("Agent Hub"), 10_000, { what: "the hub to close" });
}

/** The settings a CLI start resolves a session with. */
function cliSettings(): Settings {
	return Settings.isolated({ "marketplace.autoUpdate": "off" });
}

/** Wait until the status line's cost segment reads `expected`; a failure names what it reads instead. */
async function costBecomes(started: Interactive, expected: string, what: string, timeoutMs = 10_000): Promise<void> {
	try {
		await until(() => started.cost() === expected, timeoutMs, { what });
	} catch {
		expect(started.cost(), what).toBe(expected);
	}
}

beforeAll(() => {
	initTheme();
});
afterEach(() => {
	AgentRegistry.resetGlobalForTests();
	resetSettingsForTest();
});

for (const { kind, url } of STORES) {
	describe.skipIf(!url)(`interactive start of a session with a large subagent tree (${kind} storage)`, () => {
		/**
		 * `body` with a store of this kind installed as the default, and the tree of a root written into it
		 * (compacted unless `compacted: false`).
		 */
		async function withStore(
			body: (store: Store, cwd: string, tree: Tree) => Promise<void>,
			{ compacted = true, published = false } = {},
		): Promise<void> {
			AgentRegistry.resetGlobalForTests();
			resetSettingsForTest();
			using dir = TempDir.createSync("@omp-startup-no-tree-walk-");
			const cwd = dir.path();
			await Settings.init({ inMemory: true, cwd });
			await using store = await openStore(kind, url ?? "", dir);
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(store.reader);
			try {
				const tree = await writeTree(store, cwd, { compacted, published });
				store.tree = tree;
				await body(store, cwd, tree);
			} finally {
				setDefaultSessionStorage(previous);
			}
		}

		/** `body` with the root resumed in interactive mode. */
		async function withStarted(body: (started: Started, store: Store, tree: Tree, cwd: string) => Promise<void>) {
			await withStore(async (store, cwd, tree) => {
				const started = await startInteractive(store, cwd, tree.rootFile);
				try {
					await body(started, store, tree, cwd);
				} finally {
					await started.close();
				}
			});
		}

		it("starts with a usable prompt, the root's own spend and a partial worker spend, reading no worker transcript", async () => {
			await withStarted(async (started, store) => {
				const { mode, term } = started;
				// The resume read the root from its newest compaction on: a compacted root. Redis storage reads a
				// session whole when it opens it.
				console.log(`partial open (${kind}): ${started.partialOpen}`);
				if (kind !== "redis") expect(started.partialOpen).toBe(true);
				// The CLI's own load before the open. It reads no worker transcript, and its index reads are counted
				// here, not passed over: a `--resume <path>` asks the store for that path, and the one directory read
				// left is the continuation lookup's, which lists the siblings. On SQL storage that listing selects
				// every path under the directory's prefix, a worker's among them, so its rows grow with the tree.
				// That is this member's known limit; the budgets below are what it measures today (one statement and
				// 5,447 bytes on SQLite), and a second prefix scan — the one this member removed, which read 2
				// statements and 10,894 bytes of the same tree — or one transcript byte fails them.
				const cli = readsOf(store, undefined, started.opened);
				console.log(`CLI session-directory load (${kind}): ${JSON.stringify(cli)}`);
				const indexBudget = kind === "file" ? 0 : kind === "redis" ? 70 : 1;
				const byteBudget = kind === "file" ? 0 : kind === "redis" ? 32 * KiB : 8 * KiB;
				expect({
					transcript: cli.transcript,
					indexWithinBudget: cli.index <= indexBudget,
					bytesWithinBudget: cli.backendBytes + cli.callBytes <= byteBudget,
					read: { index: cli.index, bytes: cli.backendBytes + cli.callBytes },
				}).toEqual({
					transcript: 0,
					indexWithinBudget: true,
					bytesWithinBudget: true,
					read: { index: cli.index, bytes: cli.backendBytes + cli.callBytes },
				});

				// A usable prompt.
				const pending = mode.getUserInput();
				await term.waitForRender();
				term.sendInput("what next");
				await term.waitForRender();
				term.sendInput("\r");
				expect((await pending).text).toBe("what next");

				// Idle: badge syncs as registry and observer events run them, and time for any background read to run.
				for (let n = 0; n < 3; n++) mode.syncRunningSubagentBadge();
				// A real wait: a read the badge started in the background, or one a timer retries, lands on its own.
				await Bun.sleep(1_500);
				mode.syncRunningSubagentBadge();
				const agents = started.agentsSegment();
				expect({
					// The root's own spend, and its task results' worker spend labelled partial.
					cost: started.cost(),
					// The Agent Hub stays one click away while this session's agent count is unknown.
					agents: { click: prop(agents, "actions"), label: hoverLabel(agents) },
					// Nothing that reads a worker transcript, from the open through the idle window: after the first
					// frame, a listing of the tree and its workers' spend summaries (in pages of at most 100 paths),
					// which these legacy workers do not have.
					reads: spendReadsOf(store, started.opened),
				}).toEqual({
					cost: FLOOR,
					agents: { click: { click: "agents.open" }, label: UNKNOWN_AGENTS },
					reads: { body: [], spend: [WIDE + DEEP], other: [] },
				});
			});
		}, 120_000);

		it("shows the tree total without the label once every worker published its spend, reading no transcript", async () => {
			await withStore(
				async (store, cwd, tree) => {
					const started = await startInteractive(store, cwd, tree.rootFile);
					try {
						await costBecomes(started, KNOWN, "the tree total from the published summaries");
						expect({
							// The spend is known; the agent count is not until the Agent Hub reads the tree.
							agents: hoverLabel(started.agentsSegment()),
							reads: spendReadsOf(store, started.opened),
						}).toEqual({ agents: UNKNOWN_AGENTS, reads: { body: [], spend: [WIDE + DEEP], other: [] } });
					} finally {
						await started.close();
					}
				},
				{ published: true },
			);
		}, 120_000);

		/** `body` with a published tree's root resumed in interactive mode, after `before` changed the store. */
		async function withPublished(
			body: (started: Started, store: Store, tree: Tree, cwd: string) => Promise<void>,
			before?: (store: Store, cwd: string, tree: Tree) => Promise<void>,
		) {
			await withStore(
				async (store, cwd, tree) => {
					await before?.(store, cwd, tree);
					await store.writer.drain?.();
					const started = await startInteractive(store, cwd, tree.rootFile);
					try {
						await body(started, store, tree, cwd);
					} finally {
						await started.close();
					}
				},
				{ published: true },
			);
		}

		it("(a) clears the label with a spawn stub of this build in the tree, and keeps it for an older build's", async () => {
			// A stub this build wrote: header and model change, no message (it published its spend, 0).
			await withPublished(
				async started => {
					await costBecomes(started, KNOWN, "the tree total with a stub of this build");
				},
				async (store, cwd, tree) => {
					const stub = await SessionManager.open(path.join(tree.artifacts, "StubNew.jsonl"), cwd, store.writer, {
						suppressBreadcrumb: true,
					});
					stub.appendModelChange("anthropic/claude-sonnet-4-5");
					await stub.ensureOnDisk();
					await stub.close();
				},
			);
			// A stub an older build wrote: a header alone, no summary. Its spend is not proven: partial, also after the
			// hub read it.
			await withPublished(
				async started => {
					await costBecomes(started, HUB_READ, "the tree total with an older stub");
					for (let n = 0; n < 2; n++) {
						await openHub(started);
						started.mode.syncRunningSubagentBadge();
						await costBecomes(started, HUB_READ, `the tree total once the hub read the stub (${n + 1})`);
						await closeHub(started);
					}
				},
				async (store, _cwd, tree) => {
					const header = { type: "session", version: 3, id: "StubOld", timestamp: TIMESTAMP, cwd: "/project" };
					await store.writer.writeText(path.join(tree.artifacts, "StubOld.jsonl"), `${JSON.stringify(header)}\n`);
				},
			);
		}, 240_000);

		it("keeps the label when a worker's journal loses its summary after the Agent Hub read its agent", async () => {
			await withPublished(async (started, store, tree) => {
				await openHub(started);
				await costBecomes(started, KNOWN, "the tree total once the hub read it");
				await closeHub(started);
				// Another writer (an older build) rewrites one worker's journal with the same entries: its agent keeps
				// the history the hub read, and no summary covers the bytes any more.
				const changed = tree.workers[0]!;
				await store.writer.writeText(changed, workerTranscript(path.basename(changed, ".jsonl")));
				await store.writer.drain?.();
				// The next complete pass (30 s in production, doubling while nothing changes) finds no summary there.
				await costBecomes(started, HUB_READ, "the label back once that journal lost its summary", 60_000);
			});
		}, 120_000);

		it("(b) counts each journal once after a /move with a killed and an idle live worker, label clear, hub opened twice", async () => {
			await withPublished(async (started, store, tree, cwd) => {
				await openHub(started);
				await costBecomes(started, KNOWN, "the tree total once the hub read it");
				await closeHub(started);
				// Worker0 killed: aborted, no session. Worker1 idle and live, its own replies 0.375 so far.
				expect(AgentRegistry.global().setStatus("Worker0", "aborted")).toBe(true);
				registerLiveWorker("Worker1", tree.workers[1]!, 0.375, started.sessionManager.getSessionId());
				const expected = `$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP) * WORKER_COST - WORKER_COST + 0.375).toFixed(2)})`;
				await costBecomes(started, expected, "the tree total before the move");
				await started.session.moveSession(cwd, path.join(store.sessionDir, "..", "moved"));
				expect(started.sessionManager.getSessionFile()).not.toBe(tree.rootFile);
				await costBecomes(started, expected, "the moved tree's total");
				for (let n = 0; n < 2; n++) {
					await openHub(started);
					started.mode.syncRunningSubagentBadge();
					await costBecomes(started, expected, `the moved tree's total once the hub read it (${n + 1})`);
					await closeHub(started);
				}
			});
		}, 120_000);

		it("(c) never shows a stale history as exact when the hub's refresh of a worker fails", async () => {
			await withStore(
				async (store, cwd, first) => {
					const second = await writeTree(store, cwd, { compacted: false, published: true });
					const started = await startInteractive(store, cwd, first.rootFile);
					try {
						await openHub(started);
						await costBecomes(started, KNOWN, "the first root's tree total");
						await closeHub(started);
						await started.mode.handleResumeSession(second.rootFile);
						// Worker0 of the first root spends 0.5 more, through a writer of this build.
						const worker = await SessionManager.open(first.workers[0]!, cwd, store.writer, {
							suppressBreadcrumb: true,
						});
						worker.appendMessage(reply("more", WORKER_COST));
						await worker.close();
						await store.writer.drain?.();
						await started.mode.handleResumeSession(first.rootFile);
						// Every read of that worker's history now conflicts: the registry keeps its old 0.5.
						store.fullRead = async file => {
							if (file === first.workers[0]) throw new SessionReadConflictError(file);
						};
						store.tree = first;
						await openHub(started);
						started.mode.syncRunningSubagentBadge();
						const exact = `$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP + 1) * WORKER_COST).toFixed(2)})`;
						await costBecomes(started, exact, "the tree total from the worker's own summary");
					} finally {
						await started.close();
					}
				},
				{ compacted: false, published: true },
			);
		}, 120_000);

		for (const transition of ["fork", "branch"] as const) {
			it(`(e) shows the copied tree's total, label clear, after a ${transition} whose source worker was killed`, async () => {
				await withPublished(async (started, _store, tree) => {
					await openHub(started);
					await costBecomes(started, KNOWN, "the tree total once the hub read it");
					await closeHub(started);
					expect(AgentRegistry.global().setStatus("Worker0", "aborted")).toBe(true);
					if (transition === "fork") await started.mode.handleForkCommand();
					else expect((await started.session.branch(tree.lastRequest)).cancelled).toBe(false);
					expect(started.sessionManager.getSessionFile()).not.toBe(tree.rootFile);
					// Never the root's own spend shown exact while the copy of its tree is owed or under way.
					const during = started.cost();
					expect(during === KNOWN || during?.endsWith(" partial)")).toBe(true);
					await costBecomes(started, KNOWN, `the copied tree's total after the ${transition}`);
				});
			}, 120_000);
		}

		it("a restart reads whole only the worker its last run wrote, and the tail of every older one", async () => {
			// Route 3: `--restore` reads subagent transcripts to decide what to go on with, before the prompt. A
			// session that last ran after every worker but one relaunches none of them, and must read none of the
			// older ones whole: each tail proves it was written before the run restore goes on with, which no rule
			// can reach. The one that run did write is still read whole, as the decision needs it.
			await withStore(async (store, cwd, tree) => {
				// The root has run before and runs again: two activations, both after every worker's last write but
				// `Recent`'s. Its last run began at the older one, so a worker finished before it is not of that run.
				const root = await SessionManager.open(tree.rootFile, store.sessionDir, store.writer);
				root.appendCustomEntry(SESSION_ACTIVATION_CUSTOM_TYPE);
				// The root opens from its newest compaction, so its whole entry list is fenced; the activation just
				// appended is the leaf.
				const lastRunStartedAt = Date.parse(root.getLeafEntry()!.timestamp);
				root.appendCustomEntry(SESSION_ACTIVATION_CUSTOM_TYPE);
				await root.close();
				// Every worker of the tree finished before that run began; `Recent` wrote during it.
				expect(Date.parse(TIMESTAMP)).toBeLessThan(lastRunStartedAt);
				const recent = path.join(tree.artifacts, "Recent.jsonl");
				const recentAt = new Date(lastRunStartedAt + 1_000).toISOString();
				await store.writer.writeText(recent, workerTranscript("Recent", 1, recentAt));
				await store.writer.drain?.();
				const older = [...tree.workers];
				tree.workers.push(recent);

				// As `startInteractive`: the opt-in a store that takes no ownership lease needs.
				const optIn = sessionStoreTakesNoLease(store.reader) ? ["--allow-unleased-resume"] : [];
				const parsed = parseArgs(["--resume", tree.rootFile, ...optIn]);
				parsed.sessionDir = store.sessionDir;
				const sessionManager = await createSessionManager(parsed, cwd, cliSettings());
				if (!sessionManager) throw new Error("--resume selected no session");
				const opened = markOf(store);
				const manager = new AsyncJobManager({});
				manager.registerDeliverySink(MAIN_AGENT_ID, () => {});
				try {
					const outcome = await restoreSession(
						{
							sessionManager,
							asyncJobManager: manager,
							settings: Settings.isolated(),
							restoreInterruptedTurn: async () => false,
						} as unknown as AgentSession,
						{ storage: store.reader },
					);
					const reads = readsOf(store, opened);
					// A worker's tail is a 1 KiB header slice and a 3 KiB window, which a store can both run as a
					// statement and answer as a call (8 KiB on SQL storage, 4 KiB on file); its whole transcript is
					// about 66 KiB, so the budget below passes any tail and fails one whole read.
					// `Worker1.jsonl` must not take `Worker10.jsonl`'s bytes, so each is named with its extension.
					const perWorkerBudget = 16 * KiB;
					const bytesRead = (file: string) => bytesOfFile(store, opened, path.basename(file));
					const perOlder = older
						.map(file => ({ file: path.basename(file), bytes: bytesRead(file) }))
						.sort((a, b) => b.bytes - a.bytes);
					const worst = perOlder[0];
					console.log(
						`restore reads (${kind}): ${JSON.stringify({
							transcriptReads: reads.transcript,
							bytes: reads.backendBytes + reads.callBytes,
							recent: bytesRead(recent),
							worstOlder: worst,
						})}`,
					);
					expect({
						relaunched: outcome.subagents,
						turn: outcome.turn,
						// Two controls: a tail is read of every older worker, so a reading that enumerated nothing
						// fails here; and the worker the last run wrote is still read whole, so a bound that stops
						// at every tail fails here as well.
						everyOlderTailRead: perOlder.every(({ bytes }) => bytes > 0),
						recentReadWhole: bytesRead(recent) > perWorkerBudget,
						worstOlderWorker: (worst?.bytes ?? 0) <= perWorkerBudget ? "tail only" : worst,
					}).toEqual({
						relaunched: [],
						turn: false,
						everyOlderTailRead: true,
						recentReadWhole: true,
						worstOlderWorker: "tail only",
					});
				} finally {
					await manager.dispose({ timeoutMs: 1000 });
					await sessionManager.close();
				}
			});
		}, 120_000);

		it("loads and shows the workers when the Agent Hub opens, as before", async () => {
			await withStarted(async (started, store) => {
				const before = markOf(store);
				await openHub(started);
				await costBecomes(started, HUB_READ, "the tree total once the hub read it");
				// The watches that saw nothing at startup see the hub's index read and transcript reads.
				const reads = readsOf(store, before);
				expect({
					index: reads.index > 0,
					transcript: reads.transcript > 0,
					bytes: reads.backendBytes + reads.callBytes > 0,
				}).toEqual({ index: true, transcript: true, bytes: true });
				// The hub paints its roster: every worker parked, their spend, and the first rows (the deep chain sorts
				// first, so a wide worker's row can sit below the visible screen).
				const roster = `○ ${WIDE + DEEP} parked`;
				await started.term.waitForRender(() => started.screen().includes(roster));
				expect(started.screen()).toContain("Agent Hub");
				expect(started.screen()).toContain(roster);
				expect(started.screen()).toContain(`$${((WIDE + DEEP) * WORKER_COST).toFixed(2)} · agent time`);
				expect(started.screen()).toContain(`Deep${DEEP - 1}`);
				expect(hoverLabel(started.agentsSegment())).toBe(`No agents running · ${WIDE + DEEP} in this session`);
			});
		}, 120_000);

		it("keeps the worker spend partial when the Agent Hub's read of one worker's history races on every pass", async () => {
			await withStore(async (store, cwd, tree) => {
				const raced = tree.workers[0]!;
				let attempts = 0;
				store.fullRead = async file => {
					// The history read, after the scan registered the worker from its header: file storage reads
					// that header through the same call.
					const registered = AgentRegistry.global().get(path.basename(raced, ".jsonl"));
					if (file !== raced || registered?.sessionFile !== raced) return;
					attempts++;
					throw new SessionReadConflictError(file);
				};
				const started = await startInteractive(store, cwd, tree.rootFile);
				try {
					expect(started.cost()).toBe(FLOOR);
					await openHub(started);
					started.mode.syncRunningSubagentBadge();
					const ref = AgentRegistry.global().get(path.basename(raced, ".jsonl"));
					expect({
						attempts: attempts > 0,
						// The scan registered the raced worker itself, from its header: its history holds no spend.
						registered: ref?.sessionFile === raced && ref.history?.agent === "task",
						cost: started.cost(),
					}).toEqual({
						attempts: true,
						registered: true,
						cost: `$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP - 1) * WORKER_COST).toFixed(2)} partial)`,
					});
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("keeps the worker spend partial when the Agent Hub closes before its load ends", async () => {
			await withStore(async (store, cwd, tree) => {
				const held = tree.workers[0]!;
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				store.fullRead = async file => {
					if (file !== held) return;
					entered.resolve();
					await release.promise;
				};
				const started = await startInteractive(store, cwd, tree.rootFile);
				try {
					const loading = openHub(started);
					await entered.promise;
					await closeHub(started);
					release.resolve();
					await loading;
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()?.endsWith(" partial)")).toBe(true);
				} finally {
					release.resolve();
					await started.close();
				}
			});
		}, 120_000);

		for (const transition of ["fork", "branch", "move"] as const) {
			it(`shows the new root's spend at once after a ${transition} from a root the Agent Hub had read`, async () => {
				await withStarted(async (started, store, tree, cwd) => {
					await openHub(started);
					await costBecomes(started, HUB_READ, "the tree total once the hub read it");
					await closeHub(started);
					if (transition === "fork") await started.mode.handleForkCommand();
					else if (transition === "branch") {
						expect((await started.session.branch(tree.lastRequest)).cancelled).toBe(false);
					} else await started.session.moveSession(cwd, path.join(store.sessionDir, "..", "moved"));
					expect(started.sessionManager.getSessionFile()).not.toBe(tree.rootFile);
					// No sync is forced here: the change of session file refreshes the badge itself. A fork or a branch
					// is a new tree whose workers the registry does not hold; a move keeps them, but is decided afresh.
					const expected = transition === "move" ? HUB_READ : FLOOR;
					await costBecomes(started, expected, `the status line after the ${transition}`);
					expect(hoverLabel(started.agentsSegment())).not.toBe("undefined");
				});
			}, 120_000);
		}

		it("decides a root afresh on a switch, and on a return after another root's hub replaced its workers", async () => {
			// Roots without a compaction: a switch into a root read from its compaction on can meet the to-do HUD's
			// whole-branch walk (`#syncTodoHudState` → `getBranch()`), a defect outside this test.
			await withStore(
				async (store, cwd, first) => {
					const second = await writeTree(store, cwd, { compacted: false });
					const started = await startInteractive(store, cwd, first.rootFile);
					try {
						const worker0 = () => AgentRegistry.global().get("Worker0")?.sessionFile;
						await openHub(started);
						await costBecomes(started, HUB_READ, "the first root's tree total");
						await closeHub(started);
						// A switch shows the other root's spend at once, partial.
						await started.mode.handleResumeSession(second.rootFile);
						expect(started.sessionManager.getSessionFile()).toBe(second.rootFile);
						await costBecomes(started, FLOOR, "the switched root's spend");
						// That root's hub replaces the first root's parked workers of the same names.
						store.tree = second;
						await openHub(started);
						await costBecomes(started, HUB_READ, "the second root's tree total");
						expect(worker0()).toBe(second.workers[0]);
						await closeHub(started);
						// Back on the first root: its workers in the registry are the second root's now.
						await started.mode.handleResumeSession(first.rootFile);
						expect(started.sessionManager.getSessionFile()).toBe(first.rootFile);
						await costBecomes(started, FLOOR, "the first root's spend on the return");
						started.mode.syncRunningSubagentBadge();
						expect({ worker0: worker0(), cost: started.cost() }).toEqual({
							worker0: second.workers[0],
							cost: FLOOR,
						});
					} finally {
						await started.close();
					}
				},
				{ compacted: false },
			);
		}, 120_000);

		it("shows a new session started with --session-id without a partial label or the unknown-count control", async () => {
			await withStore(async (store, cwd) => {
				const parsed = parseArgs(["--session-id", crypto.randomUUID()]);
				parsed.sessionDir = store.sessionDir;
				const manager = await createSessionManager(parsed, cwd, cliSettings());
				if (!manager) throw new Error("--session-id selected no session");
				// The launcher wrote the new session's header before interactive mode starts.
				expect(manager.persistenceView()).not.toBe("absent");
				const started = await startMode(manager, cwd);
				try {
					const before = hoverLabel(started.agentsSegment());
					const fresh = path.join(manager.getSessionFile()!.slice(0, -".jsonl".length), "Fresh.jsonl");
					registerLiveWorker("Fresh", fresh, 0.4);
					started.mode.syncRunningSubagentBadge();
					expect({ before, cost: started.cost(), label: hoverLabel(started.agentsSegment()) }).toEqual({
						before: "undefined",
						cost: "$0.00 (+0.40)",
						label: "No agents running · 1 in this session",
					});
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("labels the spend partial in a session started with --fork, also once the Agent Hub read its workers", async () => {
			await withStore(async (store, cwd, tree) => {
				const started = await startCli(store, cwd, ["--fork", tree.rootFile]);
				try {
					expect(started.sessionManager.getSessionFile()).not.toBe(tree.rootFile);
					started.mode.syncRunningSubagentBadge();
					expect({ cost: started.cost(), agents: hoverLabel(started.agentsSegment()) }).toEqual({
						cost: FLOOR,
						agents: UNKNOWN_AGENTS,
					});
					// The fork's copied workers raise the amount; the label stays.
					await openHub(started);
					await costBecomes(started, HUB_READ, "the fork's tree total once the hub read it");
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("labels the spend partial in the fork a resume of a moved-away session makes", async () => {
			await withStore(async (store, cwd, tree) => {
				await markMoved(store, cwd, tree.rootFile);
				const started = await startInteractive(store, cwd, tree.rootFile);
				try {
					// The resume continued in a fork of the session that moved away.
					expect(started.sessionManager.getSessionFile()).not.toBe(tree.rootFile);
					started.mode.syncRunningSubagentBadge();
					expect({ cost: started.cost(), agents: hoverLabel(started.agentsSegment()) }).toEqual({
						cost: FLOOR,
						agents: UNKNOWN_AGENTS,
					});
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("decides a root this process created afresh on a return, after another root's hub replaced its workers", async () => {
			// Roots without a compaction: see the switch test above.
			await withStore(
				async (store, cwd, other) => {
					const manager = SessionManager.create(cwd, store.sessionDir, store.reader, {
						suppressBreadcrumb: true,
					});
					await manager.ensureOnDisk();
					const created = manager.getSessionFile()!;
					// Two workers of the created root: one shares its name with a worker of the other root.
					const artifacts = created.slice(0, -".jsonl".length);
					for (const id of ["Worker0", "Own"]) {
						await store.writer.writeText(path.join(artifacts, `${id}.jsonl`), workerTranscript(id));
					}
					await store.writer.drain?.();
					const started = await startMode(manager, cwd);
					try {
						await openHub(started);
						await costBecomes(started, "$0.00 (+1.00)", "the created root's tree total");
						await closeHub(started);
						await started.mode.handleResumeSession(other.rootFile);
						await costBecomes(started, FLOOR, "the other root's spend");
						store.tree = other;
						await openHub(started);
						await costBecomes(started, HUB_READ, "the other root's tree total");
						expect(AgentRegistry.global().get("Worker0")?.sessionFile).toBe(other.workers[0]);
						await closeHub(started);
						// Back on the created root: its Worker0 in the registry is the other root's now.
						await started.mode.handleResumeSession(created);
						expect(started.sessionManager.getSessionFile()).toBe(created);
						await costBecomes(started, "$0.00 (+0.50 partial)", "the created root's spend on the return");
					} finally {
						await started.close();
					}
				},
				{ compacted: false },
			);
		}, 120_000);

		it("labels a created root's spend partial once another root's scan replaces one of its parked workers", async () => {
			await withStore(async (store, cwd, other) => {
				const manager = SessionManager.create(cwd, store.sessionDir, store.reader, { suppressBreadcrumb: true });
				await manager.ensureOnDisk();
				const started = await startMode(manager, cwd);
				try {
					const artifacts = manager.getSessionFile()!.slice(0, -".jsonl".length);
					for (const id of ["Worker0", "Own"]) {
						registerParkedWorker(id, path.join(artifacts, `${id}.jsonl`), manager.getSessionId(), 0.5);
					}
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe("$0.00 (+1.00)");
					// A scan of the other root while this one is current, as an agent of it still running here asks for
					// (`ensurePersistedRoster`): it replaces the parked Worker0 of the same name.
					await persistedAgents.registerPersistedSubagents(AgentRegistry.global(), other.rootFile, {
						storage: store.reader,
					});
					expect(AgentRegistry.global().get("Worker0")?.sessionFile).toBe(other.workers[0]);
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe("$0.00 (+0.50 partial)");
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("keeps the worker spend partial when a live agent of another root holds a worker's name", async () => {
			await withStarted(async (started, _store, _tree, cwd) => {
				const elsewhere = path.join(cwd, "another-root", "Worker0.jsonl");
				registerLiveWorker("Worker0", elsewhere, 0.4);
				await openHub(started);
				started.mode.syncRunningSubagentBadge();
				expect({ worker0: AgentRegistry.global().get("Worker0")?.sessionFile, cost: started.cost() }).toEqual({
					worker0: elsewhere,
					cost: `$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP - 1) * WORKER_COST).toFixed(2)} partial)`,
				});
			});
		}, 120_000);

		it("keeps the worker spend partial when an agent the Agent Hub read is removed before its load ends", async () => {
			await withStore(async (store, cwd, tree) => {
				// The last transcript the scan queues, in name order.
				const held = tree.workers[9]!;
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				store.fullRead = async file => {
					const registered = AgentRegistry.global().get(path.basename(held, ".jsonl"));
					if (file !== held || registered?.sessionFile !== held) return;
					entered.resolve();
					await release.promise;
				};
				const started = await startInteractive(store, cwd, tree.rootFile);
				try {
					const loading = openHub(started);
					await entered.promise;
					await until(() => AgentRegistry.global().get("Worker0")?.history?.directCost !== undefined, 10_000, {
						what: "the hub to read Worker0",
					});
					expect(AgentRegistry.global().unregister("Worker0")).toBe(true);
					release.resolve();
					await loading;
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe(
						`$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP - 1) * WORKER_COST).toFixed(2)} partial)`,
					);
				} finally {
					release.resolve();
					await started.close();
				}
			});
		}, 120_000);

		it("keeps the label when the Agent Hub reads a tree that holds a spawn stub", async () => {
			await withStore(async (store, cwd, tree) => {
				// A spawn that never got a prompt: a header and nothing else.
				const header = { type: "session", version: 3, id: "Stub", timestamp: TIMESTAMP, cwd: "/project" };
				await store.writer.writeText(path.join(tree.artifacts, "Stub.jsonl"), `${JSON.stringify(header)}\n`);
				await store.writer.drain?.();
				const started = await startInteractive(store, cwd, tree.rootFile);
				try {
					await openHub(started);
					await costBecomes(started, HUB_READ, "the tree total once the hub read it");
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("keeps the label, with the stale amount, when every reread of a worker the Agent Hub read before conflicts", async () => {
			await withStore(
				async (store, cwd, tree) => {
					const other = await writeTree(store, cwd, { compacted: false });
					const started = await startInteractive(store, cwd, tree.rootFile);
					try {
						await openHub(started);
						await costBecomes(started, HUB_READ, "the tree total once the hub read it");
						await closeHub(started);
						await started.mode.handleResumeSession(other.rootFile);
						await costBecomes(started, FLOOR, "the other root's spend");
						// Worker0 bills twice as much since the hub read it.
						const worker0 = tree.workers[0]!;
						await store.writer.writeText(worker0, workerTranscript("Worker0", 2));
						await store.writer.drain?.();
						// The reader sees the rewrite (a key-indexed store would otherwise answer from its loaded index).
						await store.reader.refresh?.({ paths: [worker0] });
						await started.mode.handleResumeSession(tree.rootFile);
						await costBecomes(started, HUB_READ, "the root's spend on the return, from the registry");
						let attempts = 0;
						store.fullRead = async file => {
							const registered = AgentRegistry.global().get("Worker0");
							if (file !== worker0 || registered?.sessionFile !== worker0) return;
							attempts++;
							throw new SessionReadConflictError(file);
						};
						await openHub(started);
						started.mode.syncRunningSubagentBadge();
						// Every reread conflicted: the registry keeps the old $0.50 for Worker0, and the label stays.
						expect({ attempts: attempts > 0, cost: started.cost() }).toEqual({ attempts: true, cost: HUB_READ });
					} finally {
						await started.close();
					}
				},
				{ compacted: false },
			);
		}, 120_000);

		it("shows a zero worker spend as partial in a resumed session with no worker until its empty tree is read", async () => {
			await withStore(async (store, cwd) => {
				const writer = SessionManager.create(cwd, store.sessionDir, store.writer, { suppressBreadcrumb: true });
				writer.appendModelChange("anthropic/claude-sonnet-4-5");
				writer.appendMessage(user("hello"));
				writer.appendMessage(reply("hi", 0.25));
				await writer.ensureOnDisk();
				const rootFile = writer.getSessionFile()!;
				await writer.close();
				const started = await startInteractive(store, cwd, rootFile);
				try {
					started.mode.syncRunningSubagentBadge();
					// Cut (1) labels the zero partial; once a pass of the published spend listed the tree, empty, there is
					// no worker spend to show.
					expect(["$0.25 (+0.00 partial)", "$0.25"]).toContain(started.cost() ?? "(no cost segment)");
					await costBecomes(started, "$0.25", "the resumed session's spend once its empty tree is read");
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("drops the HUD's offer to load this session's agents once the Agent Hub read them, the label kept", async () => {
			await withStore(async (store, cwd) => {
				const writer = SessionManager.create(cwd, store.sessionDir, store.writer, { suppressBreadcrumb: true });
				writer.appendModelChange("anthropic/claude-sonnet-4-5");
				writer.appendMessage(user("hello"));
				writer.appendMessage(reply("hi", 0.25));
				await writer.ensureOnDisk();
				const rootFile = writer.getSessionFile()!;
				await writer.close();
				const started = await startInteractive(store, cwd, rootFile);
				try {
					started.mode.syncRunningSubagentBadge();
					const before = hoverLabel(started.agentsSegment());
					await openHub(started);
					await closeHub(started);
					started.mode.syncRunningSubagentBadge();
					// The tree holds no agent: the HUD offers nothing to load. Its spend shows cut (1)'s label until a
					// complete pass of the published spend reads the tree, empty, and no worker spend is left to show.
					expect({ before, after: hoverLabel(started.agentsSegment()) }).toEqual({
						before: UNKNOWN_AGENTS,
						after: "undefined",
					});
					expect(["$0.25 (+0.00 partial)", "$0.25"]).toContain(started.cost() ?? "(no cost segment)");
					await costBecomes(started, "$0.25", "the resumed session's spend once its empty tree is read");
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		/** `body` with a session created empty in this process on this store, in interactive mode. */
		async function withCreated(body: (started: Interactive, created: Created) => Promise<void>): Promise<void> {
			await withStore(async (store, cwd) => {
				const manager = SessionManager.create(cwd, store.sessionDir, store.reader, {
					suppressBreadcrumb: true,
				});
				manager.appendMessage(user("start"));
				manager.appendMessage(reply("started", 0));
				manager.appendMessage(user("again"));
				manager.appendMessage(reply("done", 0));
				await manager.ensureOnDisk();
				const started = await startMode(manager, cwd);
				const artifacts = manager.getSessionFile()!.slice(0, -".jsonl".length);
				try {
					await body(started, {
						store,
						cwd,
						id: manager.getSessionId(),
						fileOf: name => path.join(artifacts, `${name}.jsonl`),
					});
				} finally {
					await started.close();
				}
			});
		}

		it("shows a created session's spend unlabelled with a parked worker it never sampled live", async () => {
			await withCreated(async (started, created) => {
				// Parked before any badge sync: only its park's cost snapshot holds its spend.
				runWorker(created, "Parked", 0.5).park();
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.50)");
			});
		}, 120_000);

		it("labels a created session's spend partial once a worker is killed, its teardown free to bill", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Killed", 0.5);
				started.mode.syncRunningSubagentBadge();
				const live = started.cost();
				worker.kill();
				// The kill's teardown finishes a reply after the detach.
				worker.bill(0.7);
				started.mode.syncRunningSubagentBadge();
				expect({ live, killed: started.cost() }).toEqual({
					live: "$0.00 (+0.50)",
					killed: "$0.00 (+0.50 partial)",
				});
			});
		}, 120_000);

		it("labels a created session's spend partial after /move, with a parked and an idle worker", async () => {
			await withCreated(async (started, created) => {
				runWorker(created, "Parked", 0.5).park();
				registerLiveWorker("Idle", created.fileOf("Idle"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.90)");
				await started.session.moveSession(created.cwd, path.join(created.store.sessionDir, "..", "moved"));
				await costBecomes(started, "$0.00 (+0.90 partial)", "the moved session's spend");
				await openHub(started);
				await closeHub(started);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.90 partial)");
			});
		}, 120_000);

		it("keeps a created session's spend unlabelled after a /move to where it already is", async () => {
			await withCreated(async (started, created) => {
				runWorker(created, "Parked", 0.5).park();
				started.mode.syncRunningSubagentBadge();
				// The session's own cwd and directory: without the directory a move goes to the cwd's default one.
				const before = started.sessionManager.getSessionFile();
				await started.session.moveSession(created.cwd, created.store.sessionDir);
				expect(started.sessionManager.getSessionFile()).toBe(before);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.50)");
			});
		}, 120_000);

		it("labels a created session's spend partial after a /move that fails once it started", async () => {
			await withCreated(async (started, created) => {
				runWorker(created, "Parked", 0.5).park();
				started.mode.syncRunningSubagentBadge();
				const destination = path.join(created.store.sessionDir, "..", "moved");
				created.store.failCall = (method, args) =>
					method === "ensureDirSync" && args[0] === path.resolve(destination) ? new Error("disk full") : undefined;
				const failed = await started.session.moveSession(created.cwd, destination).then(
					() => false,
					() => true,
				);
				created.store.failCall = undefined;
				started.mode.syncRunningSubagentBadge();
				expect({ failed, cost: started.cost() }).toEqual({ failed: true, cost: "$0.00 (+0.50 partial)" });
			});
		}, 120_000);

		for (const transition of ["fork", "branch"] as const) {
			it(`never bills the ${transition} of a created session for its killed worker, and covers its empty tree`, async () => {
				await withCreated(async (started, created) => {
					const killed = runWorker(created, "Killed", 0.5);
					started.mode.syncRunningSubagentBadge();
					killed.kill();
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe("$0.00 (+0.50 partial)");
					if (transition === "fork") await started.mode.handleForkCommand();
					else {
						// At the second request: the branch copies the entries before it (at the first, it is a new empty
						// session).
						const requests = started.sessionManager.getEntries().filter(entry => entry.type === "message");
						expect((await started.session.branch(requests[2]!.id)).cancelled).toBe(false);
					}
					// The copy holds none of the source's workers here, and is not this process's empty tree: cut (1)
					// labels it partial, never with the source's spend, until a complete pass of the published spend
					// lists its tree, empty, and the segment shows no subagent spend at all.
					started.mode.syncRunningSubagentBadge();
					expect([undefined, "$0.00 (+0.00 partial)"]).toContain(started.cost());
					await until(() => started.cost() === undefined, 10_000, {
						what: `the ${transition}'s empty tree covered`,
					});
				});
			}, 120_000);
		}

		it("labels a created session's spend partial after a switch that fails and rolls back", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("Live", created.fileOf("Live"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.40)");
				const target = SessionManager.create(created.cwd, created.store.sessionDir, created.store.writer, {
					suppressBreadcrumb: true,
				});
				target.appendModelChange("missing-provider/missing-model");
				target.appendMessage(user("elsewhere"));
				await target.ensureOnDisk();
				const targetFile = target.getSessionFile()!;
				await target.close();
				const own = started.sessionManager.getSessionFile();
				// The switch refuses the target's model after it read the target, and restores this session's state.
				await started.mode.handleResumeSession(targetFile).catch(() => {});
				expect(started.sessionManager.getSessionFile()).toBe(own);
				await costBecomes(started, "$0.00 (+0.40 partial)", "the spend after the rollback");
			});
		}, 120_000);

		it("labels a created session's spend partial once its state is restored from a snapshot, until a new listing", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("Live", created.fileOf("Live"), 0.4);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.40)");
				started.sessionManager.restoreState(started.sessionManager.captureState());
				// The manager tells the lost provenance: cut (1) labels it partial, and the published spend covers the
				// tree again only after a listing that started after the loss (the live worker's own spend is exact).
				started.mode.syncRunningSubagentBadge();
				expect(["$0.00 (+0.40 partial)", "$0.00 (+0.40)"]).toContain(started.cost() ?? "(no cost segment)");
				await costBecomes(started, "$0.00 (+0.40)", "the spend once the tree is listed again");
			});
		}, 120_000);

		it("keeps a created session's spend partial after a restore when another writer added a journal before it", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("Live", created.fileOf("Live"), 0.4);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.40)");
				// A real wait, as in the startup case: the published spend's first pass (after the first frame, on real
				// storage) lists the tree, empty, and gives the test no signal of its end. A pass still running at the
				// write below lists the journal itself, so a short wait weakens the check, never fails it.
				await Bun.sleep(1_500);
				// Another writer (an older build) puts a worker journal with no summary in the tree, unseen by that pass.
				const header = { type: "session", version: 3, id: "Other", timestamp: TIMESTAMP, cwd: "/project" };
				await created.store.writer.writeText(created.fileOf("Other"), `${JSON.stringify(header)}\n`);
				await created.store.writer.drain?.();
				started.sessionManager.restoreState(started.sessionManager.captureState());
				// The lost provenance asks for a new listing, which finds that journal with no summary: partial.
				await costBecomes(started, "$0.00 (+0.40 partial)", "the spend once the tree is listed again");
			});
		}, 120_000);

		it("counts a spawn as zero until its session is attached, also when it is killed before", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("First", created.fileOf("First"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.40)");
				const spawn = preRegister(created, "Next");
				started.mode.syncRunningSubagentBadge();
				const pending = started.cost();
				spawn.killBeforeAttach();
				started.mode.syncRunningSubagentBadge();
				expect({ pending, killed: started.cost() }).toEqual({ pending: "$0.00 (+0.40)", killed: "$0.00 (+0.40)" });
			});
		}, 120_000);

		it("labels the spend partial from a worker's detach until its park settles the run's final spend", async () => {
			await withCreated(async (started, created) => {
				runWorker(created, "Parking", 0.5);
				started.mode.syncRunningSubagentBadge();
				const live = started.cost();
				// A park's steps: the cost snapshot, the detach, the status, then, once the session drained, the
				// settlement.
				const registry = AgentRegistry.global();
				const ref = registry.get("Parking")!;
				registry.setHistory("Parking", { directCost: 0.5 }, created.fileOf("Parking"));
				registry.detachSession("Parking", ref);
				started.mode.syncRunningSubagentBadge();
				const detached = started.cost();
				registry.setStatus("Parking", "parked", ref);
				started.mode.syncRunningSubagentBadge();
				const parked = started.cost();
				registry.settleRunCost("Parking", 0.5, ref);
				started.mode.syncRunningSubagentBadge();
				expect({ live, detached, parked, settled: started.cost() }).toEqual({
					live: "$0.00 (+0.50)",
					detached: "$0.00 (+0.50 partial)",
					parked: "$0.00 (+0.50 partial)",
					settled: "$0.00 (+0.50)",
				});
			});
		}, 120_000);

		it("keeps the label when the Agent Hub reads a created session's tree while a worker's run is pending", async () => {
			await withCreated(async (started, created) => {
				runWorker(created, "Pending", 0.5);
				const registry = AgentRegistry.global();
				const ref = registry.get("Pending")!;
				registry.setHistory("Pending", { directCost: 0.5 }, created.fileOf("Pending"));
				registry.detachSession("Pending", ref);
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				// The Hub's read of the tree is no evidence that the pending run stopped billing.
				await openHub(started);
				await closeHub(started);
				started.mode.syncRunningSubagentBadge();
				expect({ before, after: started.cost() }).toEqual({
					before: "$0.00 (+0.50 partial)",
					after: "$0.00 (+0.50 partial)",
				});
			});
		}, 120_000);

		it("labels the spend of a copied session partial until its tree is read (a foreign import persists one)", async () => {
			await withStore(async (store, cwd) => {
				const source = SessionManager.create(cwd, store.sessionDir, store.writer, { suppressBreadcrumb: true });
				source.appendMessage(user("hello"));
				source.appendMessage(reply("hi", 0.25));
				const copy = await source.persistCopy(
					{ sessionDir: store.sessionDir, suppressBreadcrumb: true },
					store.reader,
				);
				await source.close();
				const started = await startMode(copy, cwd);
				try {
					started.mode.syncRunningSubagentBadge();
					expect(["$0.25 (+0.00 partial)", "$0.25"]).toContain(started.cost() ?? "(no cost segment)");
					await costBecomes(started, "$0.25", "the copy's spend once its empty tree is read");
				} finally {
					await started.close();
				}
			});
		}, 120_000);

		it("labels the spend partial when a worker whose run is still unsettled at zero is removed", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("First", created.fileOf("First"), 0.4, created.id);
				// Its mirror read zero at the detach; its teardown may still bill.
				const zero = runWorker(created, "Zero", 0);
				started.mode.syncRunningSubagentBadge();
				zero.exit();
				started.mode.syncRunningSubagentBadge();
				const pending = started.cost();
				AgentRegistry.global().unregister("Zero");
				started.mode.syncRunningSubagentBadge();
				expect({ pending, removed: started.cost() }).toEqual({
					pending: "$0.00 (+0.40 partial)",
					removed: "$0.00 (+0.40 partial)",
				});
			});
		}, 120_000);

		it("labels the spend partial when a worker is removed with its disposed session still attached", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("First", created.fileOf("First"), 0.4, created.id);
				const released = runWorker(created, "Released", 0.3);
				started.mode.syncRunningSubagentBadge();
				const live = started.cost();
				// Its dispose released the entries its usage folds: it reads zero now.
				released.bill(0);
				AgentRegistry.global().unregister("Released");
				started.mode.syncRunningSubagentBadge();
				expect({ live, removed: started.cost() }).toEqual({
					live: "$0.00 (+0.70)",
					removed: "$0.00 (+0.40 partial)",
				});
			});
		}, 120_000);

		it("labels the spend partial when a worker attached and killed between two badge syncs loses its spend", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("First", created.fileOf("First"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.40)");
				// Attached, billed $0.30 and killed with no badge sync in between: nothing kept its spend.
				runWorker(created, "Quick", 0.3).kill();
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.40 partial)");
			});
		}, 120_000);

		/**
		 * Park `id`, attached to `session`, through the real lifecycle, as an idle TTL does; the caller disposes the
		 * lifecycle (which releases the agent) once it has read the status line.
		 */
		async function lifecyclePark(created: Created, id: string, session: object) {
			const registry = AgentRegistry.global();
			const { ref } = preRegister(created, id);
			registry.attachSession(id, session as never, created.fileOf(id), ref);
			registry.setStatus(id, "idle", ref);
			const lifecycle = new AgentLifecycleManager(registry);
			lifecycle.adopt(id, { idleTtlMs: 60_000 }, ref);
			await lifecycle.park(id);
			return { ref, [Symbol.asyncDispose]: () => lifecycle.dispose() };
		}

		/**
		 * A real worker `AgentSession` in memory whose transcript holds a reply costing `cost`; `whileDisposing`
		 * replaces its agent's idle wait, which its dispose drains.
		 */
		async function realWorker(cwd: string, cost: number, whileDisposing: (manager: SessionManager) => Promise<void>) {
			const authStorage = await AuthStorage.create(path.join(cwd, `auth-${crypto.randomUUID()}.db`));
			const modelRegistry = new ModelRegistry(authStorage);
			const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Missing test model");
			const manager = SessionManager.inMemory(cwd);
			manager.appendMessage(user("work"));
			manager.appendMessage(reply("worked", cost));
			const session = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated({}),
				modelRegistry,
			});
			vi.spyOn(session.agent, "waitForIdle").mockImplementation(() => whileDisposing(manager));
			return { session, close: () => authStorage.close() };
		}

		it("settles a lifecycle park of a real session at the spend its dispose drained, a late reply included", async () => {
			await withCreated(async (started, created) => {
				// The reply a focused prompt started finishes while the dispose drains the run.
				let late = false;
				const worker = await realWorker(created.cwd, 0.5, async manager => {
					if (late) return;
					late = true;
					manager.appendMessage(reply("late", 0.2));
				});
				try {
					await using parked = await lifecyclePark(created, "Real", worker.session);
					const { ref } = parked;
					started.mode.syncRunningSubagentBadge();
					expect({ status: ref.status, cost: started.cost() }).toEqual({
						status: "parked",
						cost: "$0.00 (+0.70)",
					});
				} finally {
					worker.close();
				}
			});
		}, 120_000);

		it("labels the spend partial when a real session's park hits the drain deadline", async () => {
			await withCreated(async (started, created) => {
				// The run settles only after the dispose's 5 s drain deadline: the dispose gives up first, its work maybe
				// still unwinding.
				const worker = await realWorker(created.cwd, 0.5, () => Bun.sleep(8_000));
				try {
					await using parked = await lifecyclePark(created, "Stuck", worker.session);
					const { ref } = parked;
					started.mode.syncRunningSubagentBadge();
					expect({ status: ref.status, cost: started.cost() }).toEqual({
						status: "parked",
						cost: "$0.00 (+0.50 partial)",
					});
				} finally {
					worker.close();
				}
			});
		}, 120_000);

		it("settles the lifecycle park of a worker whose session runs on another thread, its dispose's reply carrying the spend", async () => {
			await withCreated(async (started, created) => {
				// The main-thread mirror of a session hosted on a worker thread. Its worker posts `closed` as the dispose
				// begins (the mirror's usage stops there), then answers the dispose with the drained run's usage.
				let sent: unknown;
				const host: RemoteObject<SessionHostProtocol> = {
					id: 1,
					call: ((method: string, ...args: unknown[]) => {
						if (method !== "dispose") return Promise.resolve(undefined);
						// What crosses the thread boundary is a structured clone: a function in it would fail here.
						sent = structuredClone(args);
						mirror.close("disposed");
						return Promise.resolve({ cost: 0.7, subagentCost: 0 });
					}) as never,
					callSync: (() => undefined) as never,
					notify: () => {},
				};
				const mirror = new RemoteAgentSession({
					key: "bridged",
					home: "w1",
					agentId: "Bridged",
					host: new SessionHostClient(host),
					state: emptyMirrorState(),
					messages: [],
				});
				await using parked = await lifecyclePark(created, "Bridged", mirror);
				const { ref } = parked;
				started.mode.syncRunningSubagentBadge();
				expect({ sent, status: ref.status, cost: started.cost() }).toEqual({
					sent: [{ ownedJobsEnd: "stop" }],
					status: "parked",
					cost: "$0.00 (+0.70)",
				});
			});
		}, 120_000);

		it("labels the spend partial when a rollback during the drain returns to the park's own reading", async () => {
			await withCreated(async (started, created) => {
				let snapshot: SessionManagerStateSnapshot | undefined;
				let late = false;
				// The drain finishes a reply ($0.20 more), then a rollback restores the state captured at $0.70, the
				// park's own reading: the final reading looks settled, and $0.90 was spent.
				const worker = await realWorker(created.cwd, 0.5, async manager => {
					if (late || !snapshot) return;
					late = true;
					manager.appendMessage(reply("late", 0.2));
					manager.restoreState(snapshot);
				});
				try {
					const manager = worker.session.sessionManager;
					manager.appendMessage(reply("more", 0.2));
					snapshot = manager.captureState();
					await using parked = await lifecyclePark(created, "Restored", worker.session);
					const { ref } = parked;
					started.mode.syncRunningSubagentBadge();
					expect({ status: ref.status, cost: started.cost() }).toEqual({
						status: "parked",
						cost: "$0.00 (+0.70 partial)",
					});
				} finally {
					worker.close();
				}
			});
		}, 120_000);

		it("labels the spend partial when a park's final reading falls below an earlier one (a rollback during the drain)", async () => {
			await withCreated(async (started, created) => {
				let snapshot: SessionManagerStateSnapshot | undefined;
				let late = false;
				// The drain finishes a reply ($0.20 more), then a rollback restores the state captured at $0.50.
				const worker = await realWorker(created.cwd, 0.5, async manager => {
					if (late || !snapshot) return;
					late = true;
					manager.appendMessage(reply("late", 0.2));
					manager.restoreState(snapshot);
				});
				try {
					const manager = worker.session.sessionManager;
					snapshot = manager.captureState();
					manager.appendMessage(reply("more", 0.2));
					await using parked = await lifecyclePark(created, "Rolled", worker.session);
					const { ref } = parked;
					started.mode.syncRunningSubagentBadge();
					// The final reading ($0.50) is below the park's ($0.70): nothing settles, $0.90 was spent.
					expect({ status: ref.status, cost: started.cost() }).toEqual({
						status: "parked",
						cost: "$0.00 (+0.70 partial)",
					});
				} finally {
					worker.close();
				}
			});
		}, 120_000);

		it("labels the spend partial when an attached worker's reading falls below an earlier one", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Fallen", 0.7);
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				// Its session rolled back: it reads less than it already billed.
				worker.bill(0.5);
				started.mode.syncRunningSubagentBadge();
				expect({ before, after: started.cost() }).toEqual({
					before: "$0.00 (+0.70)",
					after: "$0.00 (+0.50 partial)",
				});
			});
		}, 120_000);

		it("labels the spend partial while an attached worker's spend cannot be read", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("First", created.fileOf("First"), 0.4, created.id);
				let broken = false;
				const session = {
					...liveSession(0.3),
					sessionManager: {
						getUsageStatistics: () => {
							if (broken) throw new Error("usage unavailable");
							return { cost: 0.3, subagentCost: 0 };
						},
					},
				};
				const { ref } = preRegister(created, "Unread");
				AgentRegistry.global().attachSession("Unread", session as never, created.fileOf("Unread"), ref);
				started.mode.syncRunningSubagentBadge();
				const readable = started.cost();
				broken = true;
				started.mode.syncRunningSubagentBadge();
				const unreadable = started.cost();
				broken = false;
				started.mode.syncRunningSubagentBadge();
				expect({ readable, unreadable, again: started.cost() }).toEqual({
					readable: "$0.00 (+0.70)",
					unreadable: "$0.00 (+0.40 partial)",
					again: "$0.00 (+0.70)",
				});
			});
		}, 120_000);

		it("keeps a created session's spend unlabelled across a reload of its own file, on a store with claims", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("Live", created.fileOf("Live"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				const before = { cost: started.cost(), started: started.sessionManager.startedSessionFile() };
				// An extension's `ctx.reload()`: the session switches to the file it already has.
				await started.session.reload();
				started.mode.syncRunningSubagentBadge();
				// The created session's mark survives the reread of its own file under its own claim: what the label
				// is cleared by. Redis storage claims no session: nothing keeps another writer out across the reread,
				// so the reload cannot show the reread holds only this process's spend, the mark ends and the label
				// goes on.
				const after = { cost: started.cost(), started: started.sessionManager.startedSessionFile() };
				expect({ before, after }).toEqual({
					before: { cost: "$0.00 (+0.40)", started: true },
					after:
						kind === "redis"
							? { cost: "$0.00 (+0.40 partial)", started: false }
							: { cost: "$0.00 (+0.40)", started: true },
				});
			});
		}, 120_000);

		it("ends a created session's mark after a reload that adopts another session at the same path", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("Live", created.fileOf("Live"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				// Another session's header replaces the file at the same path.
				const file = started.sessionManager.getSessionFile()!;
				const header = {
					type: "session",
					version: 3,
					id: crypto.randomUUID(),
					timestamp: TIMESTAMP,
					cwd: created.cwd,
				};
				// The created session's own header: it has written nothing yet.
				const original = `${JSON.stringify({ ...header, id: created.id })}\n`;
				const replace = async (text: string): Promise<void> => {
					await created.store.writer.writeText(file, text);
					await created.store.writer.drain?.();
					await created.store.reader.refresh?.({ paths: [file] });
				};
				await replace(`${JSON.stringify(header)}\n`);
				await started.session.reload();
				const adopted = started.sessionManager.getSessionId();
				// The created session's own text comes back and is read again: the mark the other session's adoption
				// ended stays ended.
				await replace(original);
				await started.session.reload();
				started.mode.syncRunningSubagentBadge();
				expect({
					before,
					adopted,
					returned: started.sessionManager.getSessionId(),
					started: started.sessionManager.startedSessionFile(),
				}).toEqual({
					before: "$0.00 (+0.40)",
					adopted: header.id,
					returned: created.id,
					started: false,
				});
				// Cut (1)'s mark is gone, so its own rule labels the spend partial; the published spend covers the
				// tree again once a complete pass lists it (here: the live worker alone, its own spend read).
				expect(["$0.00 (+0.40 partial)", "$0.00 (+0.40)"]).toContain(started.cost() ?? "(no cost segment)");
				await costBecomes(started, "$0.00 (+0.40)", "the spend once the tree is listed again");
			});
		}, 120_000);

		it("labels a created session's spend partial while a reload of its emptied file writes the new session's header", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("Live", created.fileOf("Live"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				// The journal is emptied at the same path: the reload starts a new session there and writes its header.
				const file = started.sessionManager.getSessionFile()!;
				await created.store.writer.writeText(file, "");
				await created.store.writer.drain?.();
				await created.store.reader.refresh?.({ paths: [file] });
				// A badge sync at the first store call after the load took the new id: the header write, before the
				// reload returns.
				let during: string | undefined;
				created.store.failCall = () => {
					if (during === undefined && started.sessionManager.getSessionId() !== created.id) {
						started.mode.syncRunningSubagentBadge();
						during = started.cost() ?? "";
					}
					return undefined;
				};
				try {
					await started.session.reload();
				} finally {
					created.store.failCall = undefined;
				}
				expect({
					before,
					adopted: started.sessionManager.getSessionId() !== created.id,
					during: during?.endsWith(" partial)"),
				}).toEqual({ before: "$0.00 (+0.40)", adopted: true, during: true });
			});
		}, 120_000);

		it("tells the status line at once when a reload of an emptied file takes a new session id", async () => {
			await withCreated(async (started, created) => {
				registerLiveWorker("Live", created.fileOf("Live"), 0.4, created.id);
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				// The same path, a new session: the file does not change, so the change-of-file notice says nothing,
				// and only the loss of the mark can tell the status line, as the new session's header is written.
				let told = 0;
				const stop = started.sessionManager.onStartedSessionFileLost(() => {
					told++;
				});
				const file = started.sessionManager.getSessionFile()!;
				try {
					await created.store.writer.writeText(file, "");
					await created.store.writer.drain?.();
					await created.store.reader.refresh?.({ paths: [file] });
					await started.session.reload();
				} finally {
					stop();
				}
				expect({
					before,
					adopted: started.sessionManager.getSessionId() !== created.id,
					told,
				}).toEqual({
					before: "$0.00 (+0.40)",
					adopted: true,
					told: 1,
				});
				// That notice is what repaints the line: nothing here forces a badge sync.
				await costBecomes(started, "$0.00 (+0.00 partial)", "the status line to repaint for the new id");
			});
		}, 120_000);

		it("labels the spend partial when a revived worker reads less than its run before it settled at", async () => {
			await withCreated(async (started, created) => {
				const registry = AgentRegistry.global();
				const file = created.fileOf("Floor");
				const { ref } = preRegister(created, "Floor");
				registry.attachSession("Floor", liveSession(0.5) as never, file, ref);
				started.mode.syncRunningSubagentBadge();
				// Parked at $0.50; the drain billed $0.20 more, and the settlement records it.
				registry.setHistory("Floor", { directCost: 0.5 }, file);
				registry.detachSession("Floor", ref);
				registry.setStatus("Floor", "parked", ref);
				registry.settleRunCost("Floor", 0.7, ref);
				started.mode.syncRunningSubagentBadge();
				const settled = started.cost();
				// Revived over a journal that reads $0.50.
				registry.attachSession("Floor", liveSession(0.5) as never, file, ref);
				registry.setStatus("Floor", "running", ref);
				started.mode.syncRunningSubagentBadge();
				expect({ settled, revived: started.cost() }).toEqual({
					settled: "$0.00 (+0.70)",
					revived: "$0.00 (+0.50 partial)",
				});
			});
		}, 120_000);

		it("keeps the spend unlabelled when a revived worker parks again with no new spend", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Again", 0.5);
				worker.park();
				started.mode.syncRunningSubagentBadge();
				worker.revive(0.5);
				started.mode.syncRunningSubagentBadge();
				// The lifecycle's park takes this run's snapshot: the same amount, settled for this run.
				worker.park();
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.50)");
			});
		}, 120_000);

		it("labels the spend partial when a revived worker exits after an Agent Hub read rewrote its snapshot", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "HubRead", 0.5);
				worker.park();
				started.mode.syncRunningSubagentBadge();
				worker.revive(0.7);
				started.mode.syncRunningSubagentBadge();
				// A Hub read started while it was parked lands now, with the transcript's spend so far.
				AgentRegistry.global().setHistory("HubRead", { directCost: 0.7 }, created.fileOf("HubRead"));
				worker.exit();
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.70 partial)");
			});
		}, 120_000);

		it("labels the spend partial when a worker known by its path alone moves to a journal outside the tree", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Wanderer", 0.4, { pathOnly: true });
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				worker.newJournal(path.join(created.cwd, "elsewhere", "Wanderer.jsonl"));
				started.mode.syncRunningSubagentBadge();
				expect({ before, after: started.cost() }).toEqual({
					before: "$0.00 (+0.40)",
					after: "$0.00 (+0.00 partial)",
				});
			});
		}, 120_000);

		it("labels the spend partial when a worker that exited unsettled is revived and parks again", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Returned", 0.5);
				started.mode.syncRunningSubagentBadge();
				// Its run ends unsettled; its next run settles its own spend only.
				worker.exit();
				worker.revive(0.6);
				worker.park();
				started.mode.syncRunningSubagentBadge();
				expect(started.cost()).toBe("$0.00 (+0.60 partial)");
			});
		}, 120_000);

		it("labels the spend partial when a revived worker exits, its park keeping the earlier run's snapshot", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Exited", 0.5);
				worker.park();
				started.mode.syncRunningSubagentBadge();
				const parked = started.cost();
				// The revived run's mirrored usage still reads the earlier snapshot when the worker process exits.
				worker.revive(0.5);
				started.mode.syncRunningSubagentBadge();
				worker.exit();
				started.mode.syncRunningSubagentBadge();
				expect({ parked, exited: started.cost() }).toEqual({
					parked: "$0.00 (+0.50)",
					exited: "$0.00 (+0.50 partial)",
				});
			});
		}, 120_000);

		it("labels the spend partial when a live worker moves to another journal, dropping the first one's spend", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Journal", 0.4);
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				worker.newJournal();
				started.mode.syncRunningSubagentBadge();
				expect({ before, after: started.cost() }).toEqual({
					before: "$0.00 (+0.40)",
					after: "$0.00 (+0.00 partial)",
				});
			});
		}, 120_000);

		it("labels the spend partial when a live worker moves to another journal that reads more than the first", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Larger", 0.4);
				started.mode.syncRunningSubagentBadge();
				const before = started.cost();
				// The new journal reads above the first one's spend, so no reading falls: only the change of journal
				// tells that the first journal's spend is no longer in the sum.
				worker.newJournal(undefined, 0.5);
				started.mode.syncRunningSubagentBadge();
				expect({ before, after: started.cost() }).toEqual({
					before: "$0.00 (+0.40)",
					after: "$0.00 (+0.50 partial)",
				});
			});
		}, 120_000);

		it("labels the spend partial when a revived worker is killed with more spend than its park kept", async () => {
			await withCreated(async (started, created) => {
				const worker = runWorker(created, "Revived", 0.5);
				started.mode.syncRunningSubagentBadge();
				worker.park();
				started.mode.syncRunningSubagentBadge();
				const parked = started.cost();
				worker.revive(0.8);
				started.mode.syncRunningSubagentBadge();
				const revived = started.cost();
				worker.bill(1.1);
				worker.kill();
				started.mode.syncRunningSubagentBadge();
				// The kill kept no snapshot: the sum falls back to the park's $0.50 and the last sampled $0.80 is gone.
				expect({ parked, revived, killed: started.cost() }).toEqual({
					parked: "$0.00 (+0.50)",
					revived: "$0.00 (+0.80)",
					killed: "$0.00 (+0.50 partial)",
				});
			});
		}, 120_000);

		// Another omp process is played by a session lease this test takes, which file storage reads: the scan tells
		// a journal another process runs by its local header and that lease (on a key-indexed store the transcript is
		// no local file, so the scan reads it as parked and its spend is in the total), and a move asks the lease of
		// the session at its destination (a database store asks the database's claim instead).
		describe.skipIf(kind !== "file")("on file storage", () => {
			it("labels a created session's spend partial once the Agent Hub finds another holder running a settled worker", async () => {
				await withCreated(async (started, created) => {
					runWorker(created, "Leased", 0.5).park();
					started.mode.syncRunningSubagentBadge();
					const parked = started.cost();
					// Another holder took the worker's journal and billed: its transcript now holds $1.00.
					await created.store.writer.writeText(created.fileOf("Leased"), workerTranscript("Leased", 2));
					await using _held = await holdLeaseInThread("Leased");
					await openHub(started);
					started.mode.syncRunningSubagentBadge();
					expect({ parked, held: started.cost() }).toEqual({
						parked: "$0.00 (+0.50)",
						held: "$0.00 (+0.50 partial)",
					});
				});
			}, 120_000);

			it("keeps the spend partial when the Agent Hub sees a detached worker's journal held elsewhere before its park settles (fails safe)", async () => {
				await withCreated(async (started, created) => {
					// Another holder of the journal while the run is unsettled: a foreign writer that took it after the
					// worker let go, or a thread-hosted park still draining in its worker thread. Main cannot tell them
					// apart (the lease records no holder), so the total stays partial.
					await created.store.writer.writeText(created.fileOf("Draining"), workerTranscript("Draining"));
					runWorker(created, "Draining", 0.5);
					started.mode.syncRunningSubagentBadge();
					const registry = AgentRegistry.global();
					const ref = registry.get("Draining")!;
					registry.setHistory("Draining", { directCost: 0.5 }, created.fileOf("Draining"));
					registry.detachSession("Draining", ref);
					registry.setStatus("Draining", "parked", ref);
					await using _held = await holdLeaseInThread("Draining");
					await openHub(started);
					registry.settleRunCost("Draining", 0.5, ref);
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe("$0.00 (+0.50 partial)");
				});
			}, 120_000);

			it("keeps a created session's spend unlabelled when the Agent Hub sees an attached worker's journal held by its own thread", async () => {
				await withCreated(async (started, created) => {
					// A thread-hosted worker: its loop holds its journal's lease in its worker thread, which main reads as
					// held elsewhere.
					await created.store.writer.writeText(created.fileOf("Hosted"), workerTranscript("Hosted"));
					runWorker(created, "Hosted", 0.4);
					started.mode.syncRunningSubagentBadge();
					await using _held = await holdLeaseInThread("Hosted");
					await openHub(started);
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe("$0.00 (+0.40)");
				});
			}, 120_000);

			it("labels a created session's spend partial when a /move finds another session at its path", async () => {
				await withCreated(async (started, created) => {
					runWorker(created, "Parked", 0.5).park();
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe("$0.00 (+0.50)");
					// Another session took over this session's path since it was created.
					const own = started.sessionManager.getSessionFile()!;
					const header = { type: "session", version: 3, id: "Other", timestamp: TIMESTAMP, cwd: "/project" };
					await created.store.writer.writeText(own, `${JSON.stringify(header)}\n`);
					const refused = await started.session
						.moveSession(created.cwd, path.join(created.store.sessionDir, "..", "moved"))
						.then(
							() => false,
							() => true,
						);
					expect(refused).toBe(true);
					// No sync is forced: the manager tells the lost ownership, and the status line repaints.
					await costBecomes(started, "$0.00 (+0.50 partial)", "the spend after the refused move");
				});
			}, 120_000);

			it("keeps a created session's spend unlabelled after a /move another process refuses", async () => {
				await withCreated(async (started, created) => {
					runWorker(created, "Parked", 0.5).park();
					started.mode.syncRunningSubagentBadge();
					// Another live omp process writes a session at the destination path.
					const destination = path.join(created.store.sessionDir, "..", "taken");
					const taken = path.join(destination, path.basename(started.sessionManager.getSessionFile()!));
					const header = { type: "session", version: 3, id: "Taken", timestamp: TIMESTAMP, cwd: "/project" };
					await created.store.writer.writeText(taken, `${JSON.stringify(header)}\n`);
					const lease = tryAcquireSessionLease("Taken");
					if (!lease) throw new Error("Expected to take the destination session's lease");
					try {
						const refused = await started.session.moveSession(created.cwd, destination).then(
							() => false,
							() => true,
						);
						started.mode.syncRunningSubagentBadge();
						expect({ refused, cost: started.cost() }).toEqual({ refused: true, cost: "$0.00 (+0.50)" });
					} finally {
						lease.release();
					}
				});
			}, 120_000);

			it("keeps the spend partial when another omp process runs a worker", async () => {
				await withStarted(async started => {
					// Held the way another live omp process holds a session it writes.
					const lease = tryAcquireSessionLease("Worker0");
					if (!lease) throw new Error("Expected to take Worker0's lease");
					try {
						await openHub(started);
						started.mode.syncRunningSubagentBadge();
						expect({ worker0: AgentRegistry.global().get("Worker0"), cost: started.cost() }).toEqual({
							worker0: undefined,
							cost: `$${OWN_COST.toFixed(2)} (+${((WIDE + DEEP - 1) * WORKER_COST).toFixed(2)} partial)`,
						});
					} finally {
						lease.release();
					}
				});
			}, 120_000);
		});

		// A store whose claim is a lease row lets another holder take a session over: its next write meets the fence.
		describe.skipIf(kind !== "postgres" && kind !== "mysql")("on a store whose claim is a lease row", () => {
			it("labels a created session's spend partial once another writer takes the session", async () => {
				await withCreated(async (started, created) => {
					runWorker(created, "Parked", 0.5).park();
					started.mode.syncRunningSubagentBadge();
					expect(started.cost()).toBe("$0.00 (+0.50)");
					await created.store.loseClaim?.(created.id);
					started.sessionManager.appendMessage(user("after the takeover"));
					await until(() => started.cost()?.endsWith(" partial)") === true, 10_000, {
						what: `the spend labelled partial once another writer took the session, not ${started.cost()}`,
					});
				});
			}, 120_000);
		});

		// A key-indexed store loads each directory the scan walks (`load`), where the walk can be held; file
		// storage lists a directory without an awaited load.
		describe.skipIf(kind === "file")("on a key-indexed store", () => {
			it("keeps the spend partial when the Agent Hub closes during its scan's walk", async () => {
				await withStore(async (store, cwd, tree) => {
					const held = path.join(tree.artifacts, "Deep0");
					const entered = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					store.dirLoad = async dirs => {
						if (!dirs.includes(held)) return;
						entered.resolve();
						await release.promise;
					};
					const started = await startInteractive(store, cwd, tree.rootFile);
					try {
						// The first transcript the walk lists, read before: its spend is in the total. The walk
						// stops in its directory, before it lists any other.
						const deep0 = path.join(tree.artifacts, "Deep0.jsonl");
						registerParkedWorker("Deep0", deep0, started.sessionManager.getSessionId(), WORKER_COST);
						const loading = openHub(started);
						await entered.promise;
						await closeHub(started);
						release.resolve();
						await loading;
						started.mode.syncRunningSubagentBadge();
						expect(started.cost()).toBe(FLOOR);
					} finally {
						release.resolve();
						await started.close();
					}
				});
			}, 120_000);
		});
	});
}

describe("AgentRegistry.settleRunCost", () => {
	it("records a final spend at or above the run's snapshot and refuses one below it, emitting nothing then", () => {
		AgentRegistry.resetGlobalForTests();
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id: "Settled",
			displayName: "Settled",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: "/project/sessions/root/Settled.jsonl",
			history: { directCost: 0.7 },
			status: "parked",
		});
		const settled: Array<number | undefined> = [];
		const stop = registry.onChange(event => {
			if (event.type === "metadata_changed") settled.push(event.settledCost);
		});
		try {
			const lower = registry.settleRunCost("Settled", 0.5, ref);
			const kept = ref.history?.directCost;
			// Float noise of `cost - subagentCost` is no lower reading.
			const noisy = registry.settleRunCost("Settled", 0.7 - 1e-12, ref);
			const higher = registry.settleRunCost("Settled", 0.9, ref);
			expect({ lower, kept, noisy, higher, settled, final: ref.history?.directCost }).toEqual({
				lower: false,
				kept: 0.7,
				noisy: true,
				higher: true,
				settled: [0.7 - 1e-12, 0.9],
				final: 0.9,
			});
		} finally {
			stop();
		}
	});
});

describe("interactive start of a session with no agent from before this process", () => {
	it("shows its workers' spend and count without a partial label, also after /new", async () => {
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
		using dir = TempDir.createSync("@omp-startup-new-session-");
		const cwd = dir.path();
		await Settings.init({ inMemory: true, cwd });
		const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const started = await startMode(sessionManager, cwd);
		try {
			const workerOf = (id: string) =>
				path.join(sessionManager.getSessionFile()!.slice(0, -".jsonl".length), `${id}.jsonl`);
			// A worker this process ran: no worker from before it can exist.
			registerLiveWorker("First", workerOf("First"), 0.4);
			started.mode.syncRunningSubagentBadge();
			expect({ cost: started.cost(), label: hoverLabel(started.agentsSegment()) }).toEqual({
				cost: "$0.00 (+0.40)",
				label: "No agents running · 1 in this session",
			});

			// `/new`: a session that writes its header and settings at once, still with no agent from before.
			const previous = sessionManager.getSessionFile();
			await started.mode.handleClearCommand();
			expect(sessionManager.getSessionFile()).not.toBe(previous);
			registerLiveWorker("Second", workerOf("Second"), 0.25);
			started.mode.syncRunningSubagentBadge();
			expect(started.cost()).toBe("$0.00 (+0.25)");
		} finally {
			await started.close();
		}
	}, 60_000);

	it("labels a session with no file partial once a worker is killed, its teardown free to bill", async () => {
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
		using dir = TempDir.createSync("@omp-startup-no-session-");
		const cwd = dir.path();
		await Settings.init({ inMemory: true, cwd });
		// `--no-session`: the session is in memory, so it has no file. Its workers still bill.
		const sessionManager = SessionManager.inMemory(cwd);
		sessionManager.appendMessage(user("hello"));
		sessionManager.appendMessage(reply("hi", 0.25));
		const started = await startMode(sessionManager, cwd);
		try {
			const rootId = sessionManager.getSessionId();
			const registry = AgentRegistry.global();
			for (const [id, cost] of [
				["Alpha", 0.4],
				["Beta", 0.3],
			] as const) {
				registerLiveWorker(id, path.join(cwd, `${id}.jsonl`), cost, rootId);
			}
			started.mode.syncRunningSubagentBadge();
			const before = started.cost();
			// A kill records no final spend, and the teardown that follows it may still bill.
			const ref = registry.get("Beta")!;
			registry.detachSession("Beta", ref);
			registry.setStatus("Beta", "aborted", ref);
			started.mode.syncRunningSubagentBadge();
			expect({ before, killed: started.cost() }).toEqual({
				before: "$0.25 (+0.70)",
				killed: "$0.25 (+0.70 partial)",
			});
		} finally {
			await started.close();
		}
	}, 60_000);
});
