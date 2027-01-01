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

for (const store of STORES) {
	// If this regresses, two spellings of one directory write one draft key again: the second save replaces the first
	// session's unsent prompt, and the first consume takes the other session's text and deletes it.
	it.skipIf(!store.url)(`four spellings of one directory on ${store.name} keep the new draft each saved`, async () => {
		await using scope = new AsyncDisposableStack();
		const w = await world(scope, store);
		const managers = [];
		for (const spelling of SPELLINGS) {
			const manager = await sessionAt(w, spelling.key("n"));
			scope.defer(() => manager.close());
			await manager.saveDraft(`draft of ${spelling.name}`);
			managers.push(manager);
		}
		const drafts = [];
		for (const manager of managers) drafts.push(await manager.consumeDraft());
		expect(drafts).toEqual(SPELLINGS.map(spelling => `draft of ${spelling.name}`));
	});

	// If this regresses, a move takes another spelling's draft with its own (the two land on one destination key and
	// the move is refused), or leaves its own behind.
	it.skipIf(!store.url)(`a move on ${store.name} takes the session's own draft, not another spelling's`, async () => {
		await using scope = new AsyncDisposableStack();
		const w = await world(scope, store);
		const plain = await sessionAt(w, "n.jsonl");
		scope.defer(() => plain.close());
		const dot = await sessionAt(w, "./n.jsonl");
		scope.defer(() => dot.close());
		await plain.saveDraft("plain draft");
		await dot.saveDraft("dot draft");
		await dot.moveTo(w.here, path.join(w.here, "moved"));
		expect({ dot: await dot.consumeDraft(), plain: await plain.consumeDraft() }).toEqual({
			dot: "dot draft",
			plain: "plain draft",
		});
	});

	// The answers for the state an earlier version wrote (see `seedOldTree`): a consume reads and deletes the shared
	// draft; a move and a fork take every key under the four ranges of the session's directory (its key's stem, its
	// lexical normalization, its absolute spelling and its path from the cwd), which hold every child and draft those
	// writers stored for any spelling; a delete removes the keys under the session key's own raw prefix only.
	// If this regresses, a session loses, strands or takes old state otherwise than those answers.
	for (const spelling of SPELLINGS) {
		it.skipIf(!store.url)(
			`old state of a ${spelling.name} key on ${store.name} keeps its consume, move, fork and delete answers`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const w = await world(scope, store);

				const consumeKey = spelling.key("consumed");
				const consumer = await sessionAt(w, consumeKey);
				scope.defer(() => consumer.close());
				const consumed = await seedOldTree(w, consumeKey, "consumed");
				const draft = await consumer.consumeDraft();

				const moveKey = spelling.key("moved");
				const mover = await sessionAt(w, moveKey);
				scope.defer(() => mover.close());
				const moved = await seedOldTree(w, moveKey, "moved");
				await mover.moveTo(w.here, path.join(w.here, "destination"));
				const movedStem = (mover.getSessionFile() ?? "").slice(0, -".jsonl".length);
				const movedHeldBeforeConsume = await w.held(placedUnder(movedStem));
				const movedDraft = await mover.consumeDraft();

				const forkKey = spelling.key("forked");
				const forkSource = await sessionAt(w, forkKey);
				scope.defer(() => forkSource.close());
				const forkedFrom = await seedOldTree(w, forkKey, "forked");
				const fork = await SessionManager.forkFrom(forkKey, w.here, path.join(w.here, "forks"), w.storage, {
					suppressBreadcrumb: true,
				});
				scope.defer(() => fork.close());
				const forkStem = (fork.getSessionFile() ?? "").slice(0, -".jsonl".length);
				const forkHeldBeforeConsume = await w.held(placedUnder(forkStem));
				const forkDraft = await fork.consumeDraft();

				const deleteKey = spelling.key("deleted");
				const doomed = await sessionAt(w, deleteKey);
				await doomed.close();
				const deleted = await seedOldTree(w, deleteKey, "deleted");
				await SessionManager.deleteSessionFile(deleteKey, w.storage);

				const oldKeys = (old: OldTree) => [old.draft, old.marker, old.forked, old.opened];
				// A delete takes the keys that start with the stem as the session's key spells it and a separator.
				const keptByDelete = {
					plain: [false, false, false, true],
					dot: [true, true, true, true],
					nested: [true, true, true, true],
					absolute: [false, false, true, false],
				}[spelling.name];
				expect({
					draft,
					afterConsume: await w.held(oldKeys(consumed)),
					movedDraft,
					movedFrom: await w.held(oldKeys(moved)),
					movedTo: movedHeldBeforeConsume,
					forkDraft,
					forkedFrom: await w.held(oldKeys(forkedFrom)),
					forkTo: forkHeldBeforeConsume,
					afterDelete: await w.held(oldKeys(deleted)),
				}).toEqual({
					draft: "old draft",
					afterConsume: [false, true, true, true],
					movedDraft: "old draft",
					movedFrom: [false, false, false, false],
					movedTo: [true, true, true, true],
					forkDraft: "old draft",
					forkedFrom: [true, true, true, true],
					forkTo: [true, true, true, true],
					afterDelete: keptByDelete,
				});
			},
			60_000,
		);
	}

	// If this regresses, a new child of a `./` parent is stored under the absolute key again: the parent's tree does not
	// hold it, a revive by its key finds nothing, and the absolute key's session takes it.
	it.skipIf(!store.url)(
		`a new child of a dot-relative parent on ${store.name} keeps its prefix, revives by its key and moves with its parent`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const parent = await sessionAt(w, "./n.jsonl");
			scope.defer(() => parent.close());
			const absolute = await sessionAt(w, path.resolve("n.jsonl"));
			scope.defer(() => absolute.close());
			const childKey = "./n/Child.jsonl";
			const child = await SessionManager.open(childKey, undefined, w.storage, {
				initialCwd: w.here,
				parentSession: parent.getSessionFile() ?? undefined,
				suppressBreadcrumb: true,
			});
			child.appendMessage(userTurn("child turn"));
			await child.flush();
			await child.close();
			const revived = await SessionManager.open(childKey, undefined, w.storage, {
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			const revivedFile = revived.getSessionFile();
			revived.appendMessage(userTurn("revived turn"));
			await revived.flush();
			await revived.close();
			const stored = await w.held([childKey, "n/Child.jsonl", path.resolve("n/Child.jsonl")]);
			const text = await w.text(childKey);
			await absolute.moveTo(w.here, path.join(w.here, "absolute-moved"));
			const afterAbsoluteMove = await w.held([childKey]);
			await parent.moveTo(w.here, path.join(w.here, "parent-moved"));
			const parentStem = (parent.getSessionFile() ?? "").slice(0, -".jsonl".length);
			expect({
				revivedFile,
				stored,
				both: text?.includes("child turn") && text.includes("revived turn"),
				afterAbsoluteMove,
				afterParentMove: await w.held([childKey, path.join(parentStem, "Child.jsonl")]),
			}).toEqual({
				revivedFile: childKey,
				stored: [true, false, false],
				both: true,
				afterAbsoluteMove: [true],
				afterParentMove: [false, true],
			});
		},
		60_000,
	);

	// If this regresses, a rollback puts a relative key's session at the absolute key its directory and name make: it
	// is refused there by the absolute key's session, or its bytes, draft and children land apart from the key its
	// restored state writes.
	it.skipIf(!store.url)(
		`a rollback on ${store.name} returns a relative key's session, draft and children to its own key`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const absolute = path.resolve("n.jsonl");
			const absoluteBody = transcript(crypto.randomUUID(), "absolute session", w.here);
			await w.storage.writeText(absolute, absoluteBody);
			const manager = await sessionAt(w, "n.jsonl");
			scope.defer(() => manager.close());
			await manager.saveDraft("draft of n");
			await w.storage.writeText("n/Sub.jsonl", transcript(crypto.randomUUID(), "sub", w.here));
			const snapshot = manager.captureState();
			await manager.moveTo(w.here, path.join(w.here, "moved"));
			await manager.rollbackMove(snapshot);
			manager.appendMessage(userTurn("after the rollback"));
			await manager.flush();
			expect({
				file: manager.getSessionFile(),
				held: await w.held(["n.jsonl", "n/draft.txt", "n/Sub.jsonl", path.resolve("moved", "n.jsonl")]),
				absolute: await w.text(absolute),
				appended: (await w.text("n.jsonl"))?.includes("after the rollback"),
				draft: await manager.consumeDraft(),
			}).toEqual({
				file: "n.jsonl",
				held: [true, true, true, false],
				absolute: absoluteBody,
				appended: true,
				draft: "draft of n",
			});
		},
		60_000,
	);

	// If this regresses, a rollback that cannot go back names the wrong place, or writes over the session that took the
	// snapshot's key meanwhile.
	it.skipIf(!store.url)(
		`a rollback on ${store.name} onto a key another session took meanwhile fails and names where the session is`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const manager = await sessionAt(w, "n.jsonl", "mover's turn");
			scope.defer(() => manager.close());
			const snapshot = manager.captureState();
			const destination = path.resolve("moved", "n.jsonl");
			await manager.moveTo(w.here, path.dirname(destination));
			const takerBody = transcript(crypto.randomUUID(), "taker", w.here);
			const peer = await w.peer();
			await peer.writeText("n.jsonl", takerBody);
			await peer.drain();
			const error = await manager.rollbackMove(snapshot).then(
				() => undefined,
				(err: unknown) => err,
			);
			expect({
				names: String(error).includes(`the session file remains at ${destination}`),
				file: manager.getSessionFile(),
				taker: await w.text("n.jsonl"),
				moved: (await w.text(destination))?.includes("mover's turn"),
			}).toEqual({ names: true, file: destination, taker: takerBody, moved: true });
		},
		60_000,
	);

	// If this regresses, a write that lands while a refused rename runs goes to the destination key the store's view
	// moved the session to before the store refused it: the destination's session is overwritten, or the entry lands
	// nowhere.
	it.skipIf(!store.url || store.kind === "redis")(
		`a refused move on ${store.name} writes what lands at its rename to the source, never over the destination`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const source = path.resolve("a", "s.jsonl");
			const destination = path.resolve("b", "s.jsonl");
			const destinationBody = transcript(crypto.randomUUID(), "destination session", w.here);
			await w.storage.writeText(destination, destinationBody);
			const manager = await sessionAt(w, source);
			scope.defer(() => manager.close());
			const atRename = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			scope.defer(() => release.resolve());
			const rename = w.storage.renameNoReplace?.bind(w.storage);
			const spy = spyOn(w.storage, "renameNoReplace").mockImplementation(async (from: string, to: string) => {
				if (from === source) {
					atRename.resolve();
					await release.promise;
				}
				return rename?.(from, to);
			});
			scope.defer(() => spy.mockRestore());
			const move = manager.moveTo(w.here, path.dirname(destination)).then(
				() => undefined,
				(err: unknown) => err,
			);
			await atRename.promise;
			manager.appendMessage(userTurn("during the refused move"));
			manager.flushSync();
			release.resolve();
			const error = await move;
			await manager.flush();
			expect({
				refused: error instanceof SessionMoveRefusedError,
				file: manager.getSessionFile(),
				kept: (await w.text(source))?.includes("during the refused move"),
				destination: await w.text(destination),
			}).toEqual({ refused: true, file: source, kept: true, destination: destinationBody });
		},
		60_000,
	);

	// If this regresses, a write after the rename of the session file goes back to the old key once the store's view
	// holds it again: another client's session written there takes the moved session's entries.
	it.skipIf(!store.url)(
		`after the rename on ${store.name} a write follows the moved session though another client writes the old key`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const source = path.resolve("a", "s.jsonl");
			const destination = path.resolve("b", "s.jsonl");
			const manager = await sessionAt(w, source);
			scope.defer(() => manager.close());
			const child = path.resolve("a", "s", "Sub.jsonl");
			await w.storage.writeText(child, transcript(crypto.randomUUID(), "sub", w.here));
			const atChild = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			scope.defer(() => release.resolve());
			const rename = w.storage.renameNoReplace?.bind(w.storage);
			const spy = spyOn(w.storage, "renameNoReplace").mockImplementation(async (from: string, to: string) => {
				if (from === child) {
					atChild.resolve();
					await release.promise;
				}
				return rename?.(from, to);
			});
			scope.defer(() => spy.mockRestore());
			const move = manager.moveTo(w.here, path.dirname(destination));
			await atChild.promise;
			const otherBody = transcript(crypto.randomUUID(), "another client's session", w.here);
			const peer = await w.peer();
			await peer.writeText(source, otherBody);
			await peer.drain();
			await w.storage.refresh?.({ paths: [source] });
			manager.appendMessage(userTurn("after the rename"));
			manager.flushSync();
			release.resolve();
			await move;
			await manager.flush();
			expect({
				file: manager.getSessionFile(),
				old: await w.text(source),
				moved: (await w.text(destination))?.includes("after the rename"),
			}).toEqual({ file: destination, old: otherBody, moved: true });
		},
		60_000,
	);

	// If this regresses, a directory refresh drops a relative key it never read from its view, or answers that a
	// relative key another client wrote is absent: a caller could then write over a stored session.
	it.skipIf(!store.url)(
		`a directory refresh on ${store.name} neither drops a relative key nor answers it absent`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			await w.storage.writeText("n/A.jsonl", transcript(crypto.randomUUID(), "a", w.here));
			await w.storage.drain();
			await w.storage.refresh?.({ dirs: [w.here] });
			const kept = w.storage.existsSync("n/A.jsonl");
			const peer = await w.peer();
			await peer.writeText("n/B.jsonl", transcript(crypto.randomUUID(), "b", w.here));
			await peer.drain();
			expect({ kept, found: await w.storage.exists("n/B.jsonl") }).toEqual({ kept: true, found: true });
		},
		60_000,
	);

	// If this regresses, a key the session's own prefix spells but whose `..` segment resolves elsewhere
	// (`./n/../m/C.jsonl`) is missed by the tree a move reads: it stays behind at the old prefix.
	it.skipIf(!store.url)(
		`a move on ${store.name} carries its own key that climbs out of the directory with a .. segment`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const manager = await sessionAt(w, "./n.jsonl");
			scope.defer(() => manager.close());
			const climbing = `.${path.sep}n${path.sep}..${path.sep}m${path.sep}C.jsonl`;
			const body = transcript(crypto.randomUUID(), "climbing child", w.here);
			await w.storage.writeText(climbing, body);
			await manager.moveTo(w.here, path.join(w.here, "moved"));
			const stem = (manager.getSessionFile() ?? "").slice(0, -".jsonl".length);
			const moved = `${stem}${path.sep}..${path.sep}m${path.sep}C.jsonl`;
			expect({ held: await w.held([climbing, moved]), body: await w.text(moved) }).toEqual({
				held: [false, true],
				body,
			});
		},
		60_000,
	);

	// If this regresses, a manager that switches from a relative key to a copy of its session at the absolute key
	// takes the switch as a reread of its own journal, keeps its claim of the relative key and then drops it without
	// giving it back: the next opener of the relative key in the same store is refused its writer claim and moves off
	// to a sibling. Redis claims nothing.
	it.skipIf(!store.url || store.kind === "redis")(
		`a switch on ${store.name} to a copy at the absolute key gives the relative key's claim back`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const id = crypto.randomUUID();
			const body = transcript(id, "the session", w.here);
			await w.storage.writeText("n.jsonl", body);
			await w.storage.writeText(path.resolve("n.jsonl"), body);
			await w.storage.drain();
			const first = await SessionManager.open("n.jsonl", undefined, w.storage, { suppressBreadcrumb: true });
			scope.defer(() => first.close());
			await first.claimOpenedSession();
			await first.setSessionFile(path.resolve("n.jsonl"), { claim: { waitMs: 0 } });
			const next = await SessionManager.open("n.jsonl", undefined, w.storage, { suppressBreadcrumb: true });
			scope.defer(() => next.close());
			await next.claimOpenedSession();
			next.appendMessage(userTurn("next opener"));
			await next.flush();
			expect({
				file: next.getSessionFile(),
				id: next.getSessionId(),
				landed: (await w.text("n.jsonl"))?.includes("next opener"),
			}).toEqual({ file: "n.jsonl", id, landed: true });
		},
		60_000,
	);

	// If this regresses, a claim of a relative key's session lands on the absolute key it resolves to: the write
	// fence then judges the absolute key's session by the relative session's lease, and a lease the relative
	// session lost no longer fences its own stale writes. A lease takeover needs a lease row, so SQLite (an OS
	// lock) and Redis (no claims) skip it.
	it.skipIf(!store.url || store.kind === "sqlite" || store.kind === "redis")(
		`a claim of a relative key on ${store.name} fences only that key`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const db = w.db!;
			const relative = "n.jsonl";
			const absolute = path.resolve(relative);
			const id = crypto.randomUUID();
			await w.storage.writeText(relative, transcript(id, "relative session", w.here));
			await w.storage.writeText(absolute, transcript(crypto.randomUUID(), "absolute session", w.here));
			await w.storage.drain();
			const held = await w.storage.acquireSessionClaim?.(id, relative, { writer: true });
			scope.defer(() => held?.());
			await db.ageLease(id, STILL.expiryMs + 1000);
			const other = await w.peer();
			const taken = await other.acquireSessionClaim?.(id, relative, { writer: true, waitMs: 1000 });
			scope.defer(() => taken?.());
			const append = async (file: string, text: string): Promise<unknown> => {
				await w.storage.load?.({ paths: [file] });
				const writer = w.storage.openWriter(file);
				try {
					await writer.append(`${JSON.stringify({ type: "custom", customType: "t", data: text })}\n`);
					return undefined;
				} catch (err) {
					return err;
				} finally {
					await writer.close().catch(() => undefined);
				}
			};
			const stale = await append(relative, "stale writer");
			const elsewhere = await append(absolute, "absolute writer");
			expect({
				claims: [typeof held, typeof taken],
				stale: stale instanceof SessionLeaseLostError,
				landed: (await db.row(relative))?.content.includes("stale writer"),
				elsewhere,
				absolute: (await db.row(absolute))?.content.includes("absolute writer"),
			}).toEqual({
				claims: ["function", "function"],
				stale: true,
				landed: false,
				elsewhere: undefined,
				absolute: true,
			});
		},
		60_000,
	);

	// If this regresses, a delete reads an absolute artifacts prefix but the directory listing refuses that loaded
	// absence. A listing must accept that same canonical range, without claiming to have read a relative spelling.
	it.skipIf(!store.url || store.kind === "redis")(
		`a raw-prefix delete on ${store.name} leaves its canonical directory listable without loading another spelling`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const key = path.join(w.here, "n.jsonl");
			const stem = key.slice(0, -".jsonl".length);
			const manager = await sessionAt(w, key);
			await manager.close();
			await w.storage.writeText(path.join(stem, "Child.jsonl"), transcript(crypto.randomUUID(), "own", w.here));
			const relative = `n${path.sep}Other.jsonl`;
			const writer = await w.peer();
			await writer.writeText(relative, transcript(crypto.randomUUID(), "other spelling", w.here));
			await writer.drain();

			await w.storage.deleteSessionWithArtifacts(key);
			const reader = await w.peer();
			await reader.refresh?.({ prefixes: [`${stem}${path.sep}`] });
			expect({
				deletedTree: listTranscriptTree(w.storage, stem),
				refreshedTree: listTranscriptTree(reader, stem),
				directories: reader.listDirsSync(stem),
			}).toEqual({ deletedTree: [], refreshedTree: [], directories: [] });
			expect(() => reader.existsSync(relative)).toThrow(SessionIndexScopeError);
			expect(await reader.exists(relative)).toBe(true);
		},
		60_000,
	);

	// If this regresses, a load of a relative session's artifacts directory reads only its resolved range: a listing
	// of the session's children (task output ids, sub-sessions, a restore) misses a new child stored under the
	// session's own spelling, so a later task takes its id again and writes over it.
	it.skipIf(!store.url)(
		`a directory load on ${store.name} lists the children a relative session stored under its own spelling`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const dir = `.${path.sep}n`;
			const child = `${dir}${path.sep}Child.jsonl`;
			await w.storage.writeText(child, transcript(crypto.randomUUID(), "child", w.here));
			await w.storage.drain();
			const peer = await w.peer();
			await peer.load?.({ dirs: [dir] });
			expect(peer.listFilesSync(dir, "*.jsonl")).toEqual([child]);
		},
		60_000,
	);

	for (const { stored, child, namesake } of [
		{ stored: "an earlier version forked", child: `n${path.sep}W.jsonl`, namesake: true },
		{ stored: "stored under its own spelling", child: `.${path.sep}n${path.sep}W.jsonl`, namesake: true },
		{ stored: "an earlier version forked", child: `n${path.sep}W.jsonl`, namesake: false },
	]) {
		it.skipIf(!store.url)(
			`history:// on ${store.name} gives a ./n.jsonl session the child ${stored}, ${namesake ? "not another session's agent of its name" : "with no agent of its name registered"}`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const w = await world(scope, store);
				const registry = useEmptyRegistry(scope);
				const parent = `.${path.sep}n.jsonl`;
				const other = path.join(w.here, "other", "main", "W.jsonl");
				await seedChildren(w, [parent, child, other]);
				await w.storage.drain();
				const reader = await w.peer();
				if (namesake) registerOtherW(registry, other, reader);

				expect(await shownAsW(parent, reader)).toBe(child);
			},
			60_000,
		);
	}

	it.skipIf(!store.url)(
		`a roster scan of ./n.jsonl on ${store.name} restores the child an earlier version forked`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const parent = `.${path.sep}n.jsonl`;
			const child = `n${path.sep}Old.jsonl`;
			await seedChildren(w, [parent, child]);
			await w.storage.drain();
			const registry = new AgentRegistry();

			await registerPersistedSubagents(registry, parent, { storage: await w.peer() });

			expect(registry.get("Old")?.sessionFile).toBe(child);
		},
		60_000,
	);

	it.skipIf(!store.url)(
		`the roster of an absolute session on ${store.name} reaches a grandchild through a relative child`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const parent = path.resolve("n.jsonl");
			const child = `n${path.sep}Old.jsonl`;
			const grandchild = path.resolve("n", "Old", "Deep.jsonl");
			await seedChildren(w, [parent, child, grandchild]);
			await w.storage.drain();
			const registry = new AgentRegistry();
			const reader = await w.peer();

			await ensurePersistedRoster(registry, parent, reader);

			expect(registry.get("Deep")?.sessionFile).toBe(grandchild);
		},
		60_000,
	);

	it.skipIf(!store.url)(
		`an absolute session on ${store.name} lists its relative child under the stored key`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			useEmptyRegistry(scope);
			const parent = path.resolve("n.jsonl");
			const child = `n${path.sep}Old.jsonl`;
			await seedChildren(w, [parent, child]);
			await w.storage.drain();
			const reader = await w.peer();

			const files = await transcriptFiles(parent, reader);

			expect(Object.fromEntries(files)).toEqual({ Old: child });
			const shown = await InternalUrlRouter.instance().resolve("history://Old", {
				sessionFile: parent,
				sessionStorage: reader,
			});
			expect(resourceText(shown)).toContain(`user: ${child}`);
		},
		60_000,
	);

	it.skipIf(!store.url)(
		`callers that alternate n.jsonl and ./n.jsonl on ${store.name} share the roster scan that read both spellings`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const dot = `.${path.sep}n.jsonl`;
			const child = path.resolve("n", "Old.jsonl");
			await seedChildren(w, [dot, child]);
			await w.storage.drain();
			const registry = new AgentRegistry();
			const reader = await w.peer();
			await ensurePersistedRoster(registry, dot, reader);
			expect(registry.get("Old")?.sessionFile).toBe(child);
			const refresh = spyOn(reader, "refresh");
			scope.defer(() => refresh.mockRestore());

			for (const caller of ["n.jsonl", dot, "n.jsonl"]) await ensurePersistedRoster(registry, caller, reader);

			expect(refresh.mock.calls).toEqual([]);
		},
		60_000,
	);

	for (const { stored, child, absoluteFirst } of [
		{ stored: "a forked child", child: `n${path.sep}Old.jsonl`, absoluteFirst: false },
		{ stored: "a forked child", child: `n${path.sep}Old.jsonl`, absoluteFirst: true },
		{ stored: "a child of its own spelling", child: `.${path.sep}n${path.sep}Old.jsonl`, absoluteFirst: true },
	]) {
		it.skipIf(!store.url)(
			`a grandchild at its absolute key below ${stored} is in the roster of ./n.jsonl on ${store.name}${absoluteFirst ? " after a scan for the absolute key" : ""}`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const w = await world(scope, store);
				const parent = `.${path.sep}n.jsonl`;
				const grandchild = path.resolve("n", "Old", "Deep.jsonl");
				await seedChildren(w, [parent, child, grandchild]);
				await w.storage.drain();
				const registry = new AgentRegistry();
				const reader = await w.peer();
				if (absoluteFirst) await ensurePersistedRoster(registry, path.resolve(parent), reader);

				await ensurePersistedRoster(registry, parent, reader);

				expect(registry.get("Deep")?.sessionFile).toBe(grandchild);
			},
			60_000,
		);
	}

	for (const { stored, child } of [
		{ stored: "a forked child", child: `n${path.sep}Old.jsonl` },
		{ stored: "a child of its own spelling", child: `.${path.sep}n${path.sep}Old.jsonl` },
	]) {
		it.skipIf(!store.url)(
			`a grandchild at its absolute key below ${stored} replaces another session's agent of its name for ./n.jsonl on ${store.name}`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const w = await world(scope, store);
				const registry = useEmptyRegistry(scope);
				const parent = `.${path.sep}n.jsonl`;
				const grandchild = path.resolve("n", "Old", "W.jsonl");
				const other = path.join(w.here, "other", "main", "W.jsonl");
				await seedChildren(w, [parent, child, grandchild, other]);
				await w.storage.drain();
				const reader = await w.peer();
				registerOtherW(registry, other, reader);
				await ensurePersistedRoster(registry, path.resolve(parent), reader);

				await InternalUrlRouter.instance().resolve("agent://W", { sessionFile: parent, sessionStorage: reader });

				expect(registry.get("W")?.sessionFile).toBe(grandchild);
			},
			60_000,
		);
	}

	it.skipIf(!store.url)(
		`a listing of a ./n.jsonl session's transcripts on ${store.name} finds the child an earlier version forked`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const parent = `.${path.sep}n.jsonl`;
			const child = `n${path.sep}Old.jsonl`;
			await seedChildren(w, [parent, child]);
			await w.storage.drain();

			const files = await transcriptFiles(parent, await w.peer());

			expect(Object.fromEntries(files)).toEqual({ Old: child });
		},
		60_000,
	);

	// A copy (a fork) and a move of a session's stored tree read the distinct key ranges of the four spellings
	// of its directory, each once, and never every key: the stem as its key spells it, its lexical normalization, its
	// absolute spelling and its path from the cwd. From the cwd `<here>/project`, the relative parent `./../project/n`
	// has four distinct ranges, and only the normalized one (`../project/n/`) reaches `../project/n/child.jsonl`. The
	// absolute parent `<here>/project/x/../n` has three (its normalization is its absolute spelling), so that child is
	// under another spelling and stays, as a `nested/../n/` child does for both. If this regresses, a copy or a move
	// strands a child an earlier writer stored under one of those spellings, takes another spelling's child, or reads
	// an unexpected range (including an empty whole-store prefix).
	for (const parent of ["relative", "absolute"] as const) {
		const expectedRangeCount = parent === "relative" ? 4 : 3;
		for (const operation of ["copy", "move"] as const) {
			it.skipIf(!store.url || (store.kind !== "sqlite" && store.kind !== "postgres"))(
				`a ${operation} of a ${parent} parent on ${store.name} takes its ${expectedRangeCount} distinct source ranges and no other`,
				async () => {
					await using scope = new AsyncDisposableStack();
					const w = await world(scope, store);
					const project = path.join(w.here, "project");
					await fs.mkdir(project);
					process.chdir(project);
					const sep = path.sep;
					const stem =
						parent === "relative" ? `.${sep}..${sep}project${sep}n` : `${project}${sep}x${sep}..${sep}n`;
					const normalized = `..${sep}project${sep}n${sep}`;
					const ranges =
						parent === "relative"
							? [`${stem}${sep}`, normalized, `${project}${sep}n${sep}`, `n${sep}`]
							: [`${stem}${sep}`, `${project}${sep}n${sep}`, `n${sep}`];
					const lexicalChild = `${normalized}child.jsonl`;
					const taken = [
						`${stem}${sep}own.jsonl`,
						`${project}${sep}n${sep}abs.jsonl`,
						`n${sep}rel.jsonl`,
						...(parent === "relative" ? [lexicalChild] : []),
					];
					const left = [`nested${sep}..${sep}n${sep}out.jsonl`, ...(parent === "absolute" ? [lexicalChild] : [])];

					const source = await sessionAt(w, `${stem}.jsonl`);
					scope.defer(() => source.close());
					await seedChildren(w, [...taken, ...left]);
					let placedStem = "";
					const reads = await readsDuring(w.storage, async () => {
						if (operation === "copy") {
							const fork = await SessionManager.forkFrom(
								`${stem}.jsonl`,
								project,
								path.join(w.here, "forks"),
								w.storage,
								{ suppressBreadcrumb: true },
							);
							scope.defer(() => fork.close());
							placedStem = (fork.getSessionFile() ?? "").slice(0, -".jsonl".length);
						} else {
							await source.moveTo(project, path.join(w.here, "destination"));
							placedStem = (source.getSessionFile() ?? "").slice(0, -".jsonl".length);
						}
					});
					const placed = [...taken, ...left].map(key => path.join(placedStem, path.basename(key)));
					const destinationRange = `${placedStem}${sep}`;
					const expectedRanges = [
						...ranges,
						...Array<string>(operation === "copy" ? 1 : 3).fill(destinationRange),
					];
					expect({
						whole: reads.whole,
						listings: reads.listings,
						ranges: [...reads.ranges].sort(),
						sources: await w.held([...taken, ...left]),
						placed: await w.held(placed),
					}).toEqual({
						whole: 0,
						listings: 0,
						ranges: expectedRanges.sort(),
						sources: [...taken.map(() => operation === "copy"), ...left.map(() => true)],
						placed: [...taken.map(() => true), ...left.map(() => false)],
					});
				},
				60_000,
			);
		}
	}

	// If this regresses, a move leaves the session's row under the key it was stored at, so the store holds the session
	// twice, or its id names the old key.
	for (const key of ["./../project/n.jsonl", "nested/../n.jsonl", "deep//n.jsonl", "deep/./n.jsonl"]) {
		it.skipIf(!store.url || store.kind === "redis")(
			`a move on ${store.name} of a session stored at ${key} leaves one row, at the destination`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const w = await world(scope, store);
				const project = path.join(w.here, "project");
				await fs.mkdir(project);
				process.chdir(project);
				const db = w.db;
				if (!db) throw new Error("no database");
				const source = await sessionAt(w, key);
				scope.defer(() => source.close());
				const rows = async () =>
					(await db.paths()).filter(stored => !stored.startsWith(path.join(w.here, "sources")));
				const named = async () =>
					(await db.sql(`SELECT path FROM ${db.table}_ids WHERE session_id = @1`, [source.getSessionId()])).map(
						row => row.path,
					);
				expect({ rows: await rows(), named: await named() }).toEqual({ rows: [key], named: [key] });

				await source.moveTo(project, path.join(w.here, "destination"));
				source.appendMessage(userTurn("after the move"));
				await source.flush();

				const moved = source.getSessionFile();
				expect(path.dirname(moved ?? "")).toBe(path.join(w.here, "destination"));
				expect({ rows: await rows(), named: await named() }).toEqual({ rows: [moved ?? ""], named: [moved] });
			},
			60_000,
		);
	}

	// The cwd stem: the session `..jsonl` has the cwd itself (`.`) as its artifacts directory. A copy and a move
	// read its own range (`./`) and its absolute one (`<cwd>/`), and its path from the cwd is empty, which is never
	// read, so a bare `child.jsonl` beside it (another session's key) stays where it is. The tree goes through the
	// storage's tree operations themselves: a SessionManager fork or move of this session would also copy or rename
	// its on-disk artifacts directory, which is the fixture's cwd. If this regresses, a copy or a move of a session
	// in the cwd reads an empty prefix and takes every relative or absolute key beside it.
	for (const operation of ["copy", "move"] as const) {
		it.skipIf(!store.url || (store.kind !== "sqlite" && store.kind !== "postgres"))(
			`a ${operation} of ..jsonl on ${store.name} reads no empty prefix and leaves a bare child`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const w = await world(scope, store);
				const project = path.join(w.here, "project");
				await fs.mkdir(project);
				process.chdir(project);
				const sep = path.sep;
				const taken = [`.${sep}own.jsonl`, path.join(project, "abs.jsonl")];
				const left = ["child.jsonl", path.join(w.here, "elsewhere", "bystander.jsonl")];
				await seedChildren(w, [...taken, ...left]);
				const destination = path.join(w.here, "destination");
				const reads = await readsDuring(w.storage, () =>
					operation === "copy"
						? copyTranscriptTree(w.storage, ".", destination)
						: moveTranscriptTree(w.storage, ".", destination),
				);

				expect({
					whole: reads.whole,
					listings: reads.listings,
					ranges: [...reads.ranges].sort(),
					sources: await w.held([...taken, ...left]),
					placed: await w.held(
						["own.jsonl", "abs.jsonl", "child.jsonl", "bystander.jsonl"].map(name =>
							path.join(destination, name),
						),
					),
				}).toEqual({
					whole: 0,
					listings: 0,
					ranges: [`.${sep}`, `${project}${sep}`, `${destination}${sep}`].sort(),
					sources: [...taken.map(() => operation === "copy"), true, true],
					placed: [true, true, false, false],
				});
			},
			60_000,
		);
	}

	// A delete removes the keys under the session key's own raw prefix, never another spelling's. From the cwd
	// `<here>/project`, deleting `./n.jsonl` removes `./n/child.jsonl` and keeps `<here>/project/n/child.jsonl`. If
	// this regresses, a delete removes a child another spelling's session holds.
	it.skipIf(!store.url || (store.kind !== "sqlite" && store.kind !== "postgres"))(
		`a delete of ./n.jsonl on ${store.name} takes its own raw prefix only`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const project = path.join(w.here, "project");
			await fs.mkdir(project);
			process.chdir(project);
			const key = `.${path.sep}n.jsonl`;
			const own = `.${path.sep}n${path.sep}child.jsonl`;
			const absolute = path.join(project, "n", "child.jsonl");
			const doomed = await sessionAt(w, key);
			await doomed.close();
			await seedChildren(w, [own, absolute]);
			await SessionManager.deleteSessionFile(key, w.storage);

			expect(await w.held([key, own, absolute])).toEqual([false, false, true]);
		},
		60_000,
	);

	// On POSIX a stored key can hold a backslash in its file or directory name. Public directory listings omit
	// non-segment names, while raw-prefix operations (listUnderSync, refresh, copy, move, delete) must include them.
	it.skipIf(!store.url || process.platform === "win32")(
		`raw-prefix enumeration on ${store.name} keeps POSIX keys with backslashes across refresh, copy, move and delete`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const stem = path.join(w.here, "bs");
			const sessionKey = `${stem}.jsonl`;
			const plain = `${stem}/plain.jsonl`;
			const bsFile = `${stem}/a\\b.jsonl`;
			const bsDirFile = `${stem}/sub\\dir/c.jsonl`;
			const sibling = `${stem}-keep.jsonl`;
			await w.storage.writeText(sessionKey, transcript(crypto.randomUUID(), "parent", w.here));
			await seedChildren(w, [plain, bsFile, bsDirFile, sibling]);
			await w.storage.drain();

			const reader = await w.peer();
			await reader.refresh?.({ prefixes: [`${stem}/`] });
			expect(reader.listFilesSync(stem, "*")).toEqual([plain]);
			expect(reader.listDirsSync(stem)).toEqual([]);
			expect(reader.listUnderSync?.(`${stem}/`, "*").sort()).toEqual([bsFile, plain, bsDirFile].sort());

			const copyDest = path.join(w.here, "bs-copy");
			await copyTranscriptTree(reader, stem, copyDest, "*");
			expect(
				await w.held([`${copyDest}/plain.jsonl`, `${copyDest}/a\\b.jsonl`, `${copyDest}/sub\\dir/c.jsonl`]),
			).toEqual([true, true, true]);

			const peerWriter = await w.peer();
			await peerWriter.unlink(bsFile);
			await peerWriter.drain();
			await reader.refresh?.({ prefixes: [`${stem}/`] });
			expect(reader.listUnderSync?.(`${stem}/`, "*").sort()).toEqual([plain, bsDirFile].sort());

			const moveDest = path.join(w.here, "bs-move");
			await moveTranscriptTree(reader, stem, moveDest, "*");
			expect(await w.held([plain, bsDirFile, `${moveDest}/plain.jsonl`, `${moveDest}/sub\\dir/c.jsonl`])).toEqual([
				false,
				false,
				true,
				true,
			]);

			await seedChildren(w, [bsFile, bsDirFile]);
			await w.storage.deleteSessionWithArtifacts(sessionKey);
			expect(await w.held([sessionKey, bsFile, bsDirFile, sibling])).toEqual([false, false, false, true]);
		},
		60_000,
	);

	// On a key-indexed store, a same-named file on disk must not make copySessionArtifacts resolve a relative key
	// onto the absolute key and skip copying its stored tree.
	it.skipIf(!store.url)(
		`copySessionArtifacts on ${store.name} keeps a relative key distinct from an existing same-named local file`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const w = await world(scope, store);
			const relativeKey = `.${path.sep}same.jsonl`;
			const absoluteKey = path.resolve("same.jsonl");
			await Bun.write(absoluteKey, "unrelated local disk file\n");
			const dotChild = `.${path.sep}same${path.sep}Dot.jsonl`;
			await w.storage.writeText(relativeKey, transcript(crypto.randomUUID(), "dot", w.here));
			await w.storage.writeText(dotChild, transcript(crypto.randomUUID(), "dot child", w.here));
			await w.storage.drain();

			const fork = await SessionManager.forkFrom(relativeKey, w.here, w.here, w.storage, {
				sessionFile: absoluteKey,
				suppressBreadcrumb: true,
			});
			scope.defer(() => fork.close());
			expect(await w.held([dotChild, path.join(path.resolve("same"), "Dot.jsonl")])).toEqual([true, true]);
		},
		60_000,
	);
}
