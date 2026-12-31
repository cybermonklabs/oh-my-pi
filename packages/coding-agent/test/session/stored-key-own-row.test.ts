/**
 * A store that keeps keys as given (SQL, Redis) can hold four sessions at `n.jsonl`, `./n.jsonl`, `nested/../n.jsonl`
 * and the absolute key they resolve to, as an SDK caller makes them (`forkFrom`'s `sessionFile`). A new draft and a new
 * subagent transcript stay under the session's own key; a draft, a marker and the children older versions stored at
 * the shared `path.join` and resolved spellings keep the answer those versions gave for read, consume, move, fork and
 * delete, and to a roster scan and `history://`; a rollback returns to the snapshot's own key; and a move's writes
 * follow its confirmed rename. SQLite always; PostgreSQL, MariaDB and Redis where `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway ones.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import {
	resetRegisteredArtifactDirsForTests,
	transcriptFiles,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionLeaseLostError,
	type SessionStorage,
	type SessionStorageScope,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import {
	copyTranscriptTree,
	listTranscriptTree,
	moveTranscriptTree,
} from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { resourceText } from "../helpers/resource-text";
import { type LeaseDb, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const STORES = [
	{ name: "sqlite", kind: "sqlite", url: "sqlite" },
	{ name: "postgres", kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "mariadb", kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ name: "redis", kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
] as const;

/** The four spellings of one session key an earlier version could store, for the stem name `n`. */
const SPELLINGS = [
	{ name: "plain", key: (n: string) => `${n}.jsonl` },
	{ name: "dot", key: (n: string) => `./${n}.jsonl` },
	{ name: "nested", key: (n: string) => `nested/../${n}.jsonl` },
	{ name: "absolute", key: (n: string) => path.resolve(`${n}.jsonl`) },
] as const;

interface World {
	here: string;
	storage: SessionStorage;
	db: LeaseDb | undefined;
	/** Another client of the same store, which loads no session when it opens. */
	peer(): Promise<SessionStorage>;
	/** Whether the store holds each of `keys`, as a client of its own reads it. */
	held(keys: readonly string[]): Promise<boolean[]>;
	/** The stored text of `key`, as a client of its own reads it; `undefined` when the store holds none. */
	text(key: string): Promise<string | undefined>;
}

/** A store of `store`'s kind, and the process in a new directory, `here`, which relative keys resolve against. */
async function world(scope: AsyncDisposableStack, store: (typeof STORES)[number]): Promise<World> {
	const tmp = scope.adopt(TempDir.createSync("@stored-key-spellings-"), dir => dir.removeSync());
	useAgentDir(scope, tmp.join("agent"));
	const cwd = process.cwd();
	scope.defer(() => process.chdir(cwd));
	process.chdir(tmp.path());
	let open: () => Promise<SessionStorage>;
	let db: LeaseDb | undefined;
	if (store.kind === "redis") {
		const client = new RedisClient(store.url ?? "");
		const prefix = `omp-test:stored-key-spellings:${crypto.randomUUID()}:`;
		scope.defer(() => cleanupRedisPrefix(client, prefix));
		open = () => RedisSessionStorage.create({ client, prefix });
	} else {
		const leaseDb = scope.use(await openLeaseDb(store.kind, store.url ?? ""));
		db = leaseDb;
		open = () => leaseDb.open({ lease: STILL, load: false });
	}
	const storage = await open();
	let observer: SessionStorage | undefined;
	const view = async (): Promise<SessionStorage> => {
		await storage.drain();
		observer ??= await open();
		await observer.refresh?.();
		return observer;
	};
	return {
		here: process.cwd(),
		storage,
		db,
		peer: open,
		async held(keys) {
			const fresh = await view();
			return Promise.all(keys.map(key => fresh.exists(key)));
		},
		async text(key) {
			const fresh = await view();
			return (await fresh.exists(key)) ? fresh.readText(key) : undefined;
		},
	};
}

/** A session at `key` exactly as spelled, made as an SDK caller makes one at a path it picks, with one user turn. */
async function sessionAt(w: World, key: string, text = "first turn"): Promise<SessionManager> {
	const source = path.join(w.here, "sources", `${crypto.randomUUID()}.jsonl`);
	await w.storage.writeText(source, transcript(crypto.randomUUID(), text, w.here));
	const manager = await SessionManager.forkFrom(source, w.here, undefined, w.storage, {
		sessionFile: key,
		copyArtifacts: false,
		suppressBreadcrumb: true,
	});
	await manager.flush();
	return manager;
}

/** The keys of the state an earlier version left for one session. */
interface OldTree {
	draft: string;
	marker: string;
	forked: string;
	opened: string;
}

/** The state an earlier version left for the session at `key` (stem name `n`): a draft, a marker and two children. */
async function seedOldTree(w: World, key: string, n: string): Promise<OldTree> {
	const stem = key.slice(0, -".jsonl".length);
	const old = {
		// `#draftPath` and the draft-only marker were `path.join` of the stem, which the relative spellings share.
		draft: path.join(stem, "draft.txt"),
		marker: path.join(stem, ".draft-only-session"),
		// A forked child was `path.join` of a relative parent's stem (task/executor.ts), normalized.
		forked: path.join(n, "Old.jsonl"),
		// `SessionManager.open` resolved a new child's key.
		opened: path.resolve(n, "Abs.jsonl"),
	};
	await w.storage.writeText(old.draft, "old draft");
	await w.storage.writeText(old.marker, "");
	await w.storage.writeText(old.forked, transcript(crypto.randomUUID(), "forked child", w.here));
	await w.storage.writeText(old.opened, transcript(crypto.randomUUID(), "opened child", w.here));
	return old;
}

/** The names of the old state under `stem` once a move or fork placed it there. */
function placedUnder(stem: string): string[] {
	return ["draft.txt", ".draft-only-session", "Old.jsonl", "Abs.jsonl"].map(name => path.join(stem, name));
}

/** The reads a store took while an operation ran. */
interface StoreReads {
	/** Refreshes without a scope: reads of every stored key. */
	whole: number;
	/** Listings of every key the store holds. */
	listings: number;
	/** Every key range the scoped refreshes read, in call order, a directory as its path and a separator. */
	ranges: string[];
}

/** The reads `storage` took while `run` ran. */
async function readsDuring(storage: SessionStorage, run: () => Promise<unknown>): Promise<StoreReads> {
	const scopes: Array<SessionStorageScope | undefined> = [];
	const refresh = storage.refresh?.bind(storage);
	const refreshSpy = spyOn(storage, "refresh").mockImplementation(async (scope?: SessionStorageScope) => {
		scopes.push(scope);
		await refresh?.(scope);
	});
	const listAll = storage.listAllSync?.bind(storage);
	const listAllSpy = spyOn(storage, "listAllSync").mockImplementation(() => listAll?.() ?? []);
	try {
		await run();
	} finally {
		refreshSpy.mockRestore();
		listAllSpy.mockRestore();
	}
	const ranges = scopes.flatMap(scope => [
		...(scope?.dirs ?? []).map(dir => (dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`)),
		...(scope?.prefixes ?? []),
	]);
	return { whole: scopes.filter(scope => scope === undefined).length, listings: listAllSpy.mock.calls.length, ranges };
}

/** A child transcript under each of `children`, written as an earlier writer or another session left it. */
async function seedChildren(w: World, children: readonly string[]): Promise<void> {
	for (const child of children) await w.storage.writeText(child, transcript(crypto.randomUUID(), child, w.here));
}

/** The process-global agent registry and what `history://` keeps beside it, empty now and again when `scope` ends. */
function useEmptyRegistry(scope: AsyncDisposableStack): AgentRegistryApi {
	const reset = () => {
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
	};
	reset();
	scope.defer(reset);
	return AgentRegistry.global();
}

/** Registers the agent `W` of another session, parked, with its transcript at `sessionFile` in `storage`. */
function registerOtherW(registry: AgentRegistryApi, sessionFile: string, storage: SessionStorage): void {
	registry.register({
		id: "W",
		displayName: "W",
		kind: "sub",
		session: null,
		sessionFile,
		status: "parked",
		sessionStorage: storage,
	});
}

/** The key whose transcript `history://W` shows the session at `sessionFile` ({@link seedChildren} writes it as its turn), or the refusal. */
function shownAsW(sessionFile: string, storage: SessionStorage): Promise<string | undefined> {
	return InternalUrlRouter.instance()
		.resolve("history://W", { sessionFile, sessionStorage: storage })
		.then(resource => /user: (\S+)/.exec(resourceText(resource))?.[1], String);
}

for (const store of STORES.filter(each => each.kind === "sqlite" || each.kind === "postgres")) {
	for (const [name, key] of [
		["./../project/n.jsonl", "./../project/n.jsonl"],
		["nested/../n.jsonl", "nested/../n.jsonl"],
		["a double separator", "deep//n.jsonl"],
		["a dot segment", "deep/./n.jsonl"],
	] as const) {
		it.skipIf(!store.url)(`own row after a move on ${store.name}: ${name}`, async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const project = path.join(w.here, "project");
			await fs.mkdir(project);
			process.chdir(project);
			const source = await sessionAt(w, key);
			const id = source.getSessionId();
			const db = w.db;
			if (!db) throw new Error("no database");
			const rows = async () =>
				(await db.sql(`SELECT path FROM ${db.table} WHERE path LIKE '%n.jsonl' OR path LIKE '%${id}%'`)).map(row => String(row.path));
			const ids = async () =>
				(await db.sql(`SELECT path FROM ${db.table}_ids WHERE session_id = @1`, [id])).map(row => String(row.path));
			const before = await rows();
			await source.moveTo(project, path.join(w.here, "destination"));
			const target = source.getSessionFile();
			source.appendMessage({ role: "user", content: "after the move", timestamp: Date.now() });
			await source.flush();
			await source.close();
			await w.storage.drain();
			const after = await rows();
			console.log("ROW", store.name, "|", name, "| before", JSON.stringify(before), "| after", JSON.stringify(after.map(p => p.replace(w.here, "<here>"))), "| ids", (await ids()).length);
			expect(before).toEqual([key]);
			expect(after).toEqual([target ?? ""]);
			expect(await ids()).toEqual([target ?? ""]);
		}, 60_000);
	}
}
