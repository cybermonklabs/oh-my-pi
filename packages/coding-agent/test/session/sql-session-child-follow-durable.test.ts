/**
 * A subagent transcript (`<parent stem>/Worker.jsonl`) is written under its parent's lease. Once that lease is lost it
 * writes nothing more at its own key: it follows the parent, and the follow publishes its entries where the parent goes
 * on, or beside the parent when the parent does not go on in this process. `ensureOnDisk()` and `flush()` cover those
 * writes: each resolves only once the entry is durable, and rejects with the failure when it did not land. Neither
 * resolves while the entry is neither durable nor refused.
 *
 * Each row appends one entry to the child, then calls `ensureOnDisk()`, then `flush()`. On PostgreSQL and MySQL another
 * store takes the parent's lease over, so the store's lease fence refuses the child's writes at its own key; the child
 * notices the loss first, or its own write finds it, or only the fence's refusal tells it. With every write of the
 * child refused, both calls reject and no store key holds the entry. With the store taking every write while the child
 * follows, `ensureOnDisk()` resolves only once the follow has published; under the fence, the entry is stored where the
 * follow lands (under the parent's sibling when the parent moved off, or beside the parent) and nowhere under the lost
 * lease. The control loses nothing.
 *
 * The rows after those take the follow through what a dispose and later writes do to it. A seal for the close while
 * the follow waits for the parent leaves the follow's publish to that close: `ensureOnDisk()` stays pending while the
 * close's write is held, and also, when the close starts only after the follow ended, until that close starts; it
 * resolves when the store takes the close's write and rejects with the close's failure when the store refuses it, also
 * over an earlier entry's refused append, which ensureOnDisk's own flush reports before a late close starts. A
 * `flush()` whose entries were stored before the loss resolves while a later entry's follow still runs, also when the
 * store refused that later entry's append with an ordinary failure before the follow began. A `close()` waits for
 * every follow a refused publish starts, the fifth and sixth too, and resolves only once the entry is stored.
 *
 * SQLite always (its lease is an OS lock, which one process cannot contend, so the fence rows skip there); PostgreSQL
 * and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionLeaseId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const MARK = "the child's entry while its parent's lease is lost";
const REFUSAL = "Cannot write the child's replacement transcript";
const LATER = "the child's entry appended while a flush runs";
const EARLIER = "the child's entry whose append the store refused before the loss";
const EARLIER_REFUSAL = "The store refused the child's earlier append";
const LATER_REFUSAL = "The store refused the child's later append";
/** How many follows one close waits through in a row: more than the four passes a close once stopped at. */
const FOLLOWS = 6;
/**
 * How the rows that seal the child while its follow waits end: the store takes (`taken`) or refuses (`refused`) the
 * close's write. `start`: the close starts at once after the seal, as a dispose does (`at once`); only once the follow
 * has ended (`late`), when nothing else writes the entry; or just before the seal (`before the seal`), when a close
 * already runs. `earlier`: an earlier entry's append was refused at the child's own key before the loss, a failure
 * that still stands when the follow ends; with a late close, ensureOnDisk's own flush reports it before the close.
 */
const SEALED_CLOSES = [
	{ terminal: "taken", start: "at once", earlier: false },
	{ terminal: "refused", start: "at once", earlier: false },
	{ terminal: "taken", start: "late", earlier: false },
	{ terminal: "refused", start: "late", earlier: false },
	{ terminal: "taken", start: "before the seal", earlier: false },
	{ terminal: "refused", start: "before the seal", earlier: false },
	{ terminal: "taken", start: "at once", earlier: true },
	{ terminal: "refused", start: "at once", earlier: true },
	{ terminal: "taken", start: "late", earlier: true },
	{ terminal: "refused", start: "late", earlier: true },
] as const;

/**
 * How the child learns that its parent's lease is lost: `noticed`, it asks whether its transcript is owned elsewhere
 * before the append; `found`, its own write asks the store; `fence`, only the store's refusal of its write tells it;
 * `none`, nothing is lost.
 */
type Signal = "noticed" | "found" | "fence" | "none";

/**
 * What the store does with the child's writes: `refused`, every write at any key but the parent's fails; `fenced`,
 * another store holds the parent's lease, so the fence refuses the writes under it; `taken`, the store takes them all.
 */
type Writes = "refused" | "fenced" | "taken";

interface Case {
	name: string;
	signal: Signal;
	writes: Writes;
}

const CASES: Case[] = [
	{ name: "rejects both calls and stores nothing when no write can land", signal: "noticed", writes: "refused" },
	{ name: "stores it where the follow lands before ensureOnDisk resolves", signal: "noticed", writes: "fenced" },
	{ name: "stores it where the follow lands when its own write finds the loss", signal: "found", writes: "fenced" },
	{ name: "stores it where the follow lands when only the fence refuses it", signal: "fence", writes: "fenced" },
	{ name: "resolves ensureOnDisk only once the follow has published", signal: "noticed", writes: "taken" },
	{ name: "stores the entry when no lease is lost (control)", signal: "none", writes: "taken" },
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent transcript that follows its parent (${adapter})`, () => {
		for (const { name, signal, writes } of CASES) {
			// Another store's lease needs a lease row: SQLite's lease is an OS lock, which one process cannot contend.
			it.skipIf(writes === "fenced" && adapter === "sqlite")(name, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const storage = await db.open({ lease: STILL });
				const cwd = db.dir.path();
				const parent = SessionManager.create(cwd, db.dir.join("source"), storage, { suppressBreadcrumb: true });
				scope.defer(async () => {
					await parent.close().catch(() => undefined);
				});
				parent.appendMessage(userTurn("the parent's turn"));
				await parent.ensureOnDisk();
				const root = parent.getSessionFile();
				if (!root) throw new Error("Expected the parent's journal");
				const rootId = parent.getSessionId();
				const childFile = path.join(root.slice(0, -".jsonl".length), "Worker.jsonl");
				expect(sessionLeaseId(childFile)).toBe(rootId);
				await storage.writeText(childFile, transcript("worker", "the child's earlier turn", cwd));
				await storage.drain();
				const child = await SessionManager.open(childFile, undefined, storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				scope.defer(async () => {
					await child.close().catch(() => undefined);
				});
				await child.claimOpenedSession();

				if (writes === "fenced") {
					// Another store takes the parent's lease over once it aged past its expiry: the fence of this store
					// refuses every write under it from then on.
					const peer = await db.open({ lease: STILL });
					await db.ageLease(rootId, STILL.expiryMs + 30_000);
					const release = await peer.acquireSessionClaim?.(rootId, root);
					if (!release) throw new Error("Expected the other store to take the parent's lease over");
					scope.defer(release);
				}
				let claimChecks = 0;
				let refusals = 0;
				const claimLost = storage.sessionClaimLost?.bind(storage);
				const losses = spyOn(storage, "sessionClaimLost").mockImplementation(id => {
					if ((signal === "noticed" || signal === "found") && id === rootId) {
						claimChecks++;
						return true;
					}
					return claimLost?.(id) === true;
				});
				const refuse = (file: string) => {
					if (writes === "refused" && file !== root && file.endsWith(".jsonl")) {
						refusals++;
						throw new Error(REFUSAL);
					}
				};
				const writeSync = storage.writeLinesSync.bind(storage);
				const syncWrites = spyOn(storage, "writeLinesSync").mockImplementation((file, lines, options) => {
					refuse(file);
					return writeSync(file, lines, options);
				});
				const writeAtomic = storage.writeLinesAtomic.bind(storage);
				const atomicWrites = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
					refuse(file);
					await writeAtomic(file, lines, options);
				});
				const openWriter = storage.openWriter.bind(storage);
				const writers = spyOn(storage, "openWriter").mockImplementation((file, options) => {
					refuse(file);
					return openWriter(file, options);
				});
				scope.defer(() => {
					writers.mockRestore();
					atomicWrites.mockRestore();
					syncWrites.mockRestore();
					losses.mockRestore();
				});
				/** The store keys whose transcript holds the child's entry. */
				const storedAt = async () => {
					const keys = await db.paths();
					const rows = await Promise.all(keys.map(key => db.row(key)));
					return keys.filter((_, index) => rows[index]?.content.includes(MARK));
				};

				// The child learns of the loss as a write would, and starts following its parent.
				if (signal === "noticed") child.isOwnedElsewhere();
				child.appendMessage(userTurn(MARK));
				const ensured = await child.ensureOnDisk().then(
					() => "resolved",
					(error: Error) => error.message,
				);
				const atEnsure = child.getSessionFile();
				const storedAtEnsure = await storedAt();
				const flushed = await child.flush().then(
					() => "resolved",
					(error: Error) => error.message,
				);
				const stored = await storedAt();

				const signals = { lossSignalled: claimChecks > 0, refusalSeen: refusals > 0 };
				expect(signals).toEqual({
					lossSignalled: signal === "noticed" || signal === "found",
					refusalSeen: writes === "refused",
				});
				// If a row below fails with `ensured` "resolved" and the entry stored nowhere, or only at the child's own
				// key, when ensureOnDisk resolved, ensureOnDisk returned while the entry was neither durable where the
				// follow publishes it nor refused.
				if (writes === "refused") {
					expect({ ensured, flushed, stored }).toEqual({ ensured: REFUSAL, flushed: REFUSAL, stored: [] });
				} else if (signal === "none") {
					expect({ ensured, flushed, stored }).toEqual({
						ensured: "resolved",
						flushed: "resolved",
						stored: [childFile],
					});
				} else {
					const fork = atEnsure ?? "";
					expect({
						ensured,
						followed: fork !== childFile,
						storedAtEnsure: storedAtEnsure.includes(fork),
						flushed,
						// Under a fenced lease the child's own key holds nothing: the fence refused the entry there.
						storedAt: writes === "fenced" ? stored : [fork],
					}).toEqual({
						ensured: "resolved",
						followed: true,
						storedAtEnsure: true,
						flushed: "resolved",
						storedAt: [fork],
					});
				}
			});
		}
	});
}

/** `file`'s artifacts directory, under which its subagent transcripts are keyed. */
function stemOf(file: string): string {
	return file.slice(0, -".jsonl".length);
}

/** How `promise` has settled so far: "pending", "resolved", or the message it rejected with. */
function watch(promise: Promise<unknown>): { readonly state: string } {
	const watched = { state: "pending" };
	promise.then(
		() => {
			watched.state = "resolved";
		},
		(error: unknown) => {
			watched.state = error instanceof Error ? error.message : String(error);
		},
	);
	return watched;
}

/**
 * A parent session with one stored turn and its subagent transcript `<parent stem>/Worker.jsonl`, open and claimed, on
 * one store. The store reports the lease of each session id in `lost` lost. Both close with `scope`.
 */
async function parentAndChild(db: LeaseDb, scope: AsyncDisposableStack) {
	const storage = await db.open({ lease: STILL });
	const cwd = db.dir.path();
	const parent = SessionManager.create(cwd, db.dir.join("source"), storage, { suppressBreadcrumb: true });
	scope.defer(async () => {
		await parent.close().catch(() => undefined);
	});
	parent.appendMessage(userTurn("the parent's turn"));
	await parent.ensureOnDisk();
	const root = parent.getSessionFile();
	if (!root) throw new Error("Expected the parent's journal");
	const childFile = path.join(stemOf(root), "Worker.jsonl");
	await storage.writeText(childFile, transcript("worker", "the child's earlier turn", cwd));
	await storage.drain();
	const child = await SessionManager.open(childFile, undefined, storage, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	scope.defer(async () => {
		await child.close().catch(() => undefined);
	});
	await child.claimOpenedSession();
	const lost = new Set<string>();
	const claimLost = storage.sessionClaimLost?.bind(storage);
	const losses = spyOn(storage, "sessionClaimLost").mockImplementation(id => lost.has(id) || claimLost?.(id) === true);
	scope.defer(() => losses.mockRestore());
	/** The store keys whose transcript holds `text`, sorted. */
	const storedAt = async (text: string) => {
		const keys = await db.paths();
		const rows = await Promise.all(keys.map(key => db.row(key)));
		return keys.filter((_, index) => rows[index]?.content.includes(text)).sort();
	};
	return { storage, parent, root, rootId: parent.getSessionId(), childFile, child, lost, storedAt };
}

/**
 * Another store of `db`, and a function with which it takes session `id` (at `file`) over once its lease aged past its
 * expiry, as another process does: the fence refuses the first store's writes under it, and `lost` reports it lost.
 */
async function otherStore(db: LeaseDb, scope: AsyncDisposableStack, lost: Set<string>) {
	const peer = await db.open({ lease: STILL });
	return async (id: string, file: string): Promise<void> => {
		await db.ageLease(id, STILL.expiryMs + 30_000);
		const release = await peer.acquireSessionClaim?.(id, file);
		if (!release) throw new Error(`Expected the other store to take ${file} over`);
		scope.defer(release);
		lost.add(id);
	};
}

/**
 * Append a turn to `parent`, whose lease at `from` another store took over, and wait until that write moved it off
 * `from`; returns the sibling it went on in, which a follow of `parent` then finds.
 */
async function moveParentOff(parent: SessionManager, from: string, turn: string): Promise<string> {
	parent.appendMessage(userTurn(turn));
	await parent.flush().catch(() => undefined);
	await until(() => parent.getSessionFile() !== from, 20_000, {
		what: `the parent to move off ${path.basename(from)}`,
	});
	return parent.getSessionFile() ?? "";
}

/**
 * Hold each parent follow's load of the child's key under a sibling of the parent (a `Worker.jsonl` other than
 * `childFile`) until the row releases it; returns the held loads in the order the follows made them. The parent's copy
 * of its artifacts to that sibling loads the key too, before it writes it there. A follow loads it only once that copy
 * landed, so only a load of a key the store holds is a follow's.
 */
function holdFollowLoads(db: LeaseDb, storage: SqlSessionStorage, childFile: string, scope: AsyncDisposableStack) {
	const held: Array<{ file: string; release: PromiseWithResolvers<void> }> = [];
	const load = storage.load.bind(storage);
	const loads = spyOn(storage, "load").mockImplementation(async scopeOfLoad => {
		const next = scopeOfLoad.paths?.find(file => file !== childFile && path.basename(file) === "Worker.jsonl");
		if (next && (await db.row(next)) !== undefined && !held.some(follow => follow.file === next)) {
			const release = Promise.withResolvers<void>();
			held.push({ file: next, release });
			await release.promise;
		}
		await load(scopeOfLoad);
	});
	scope.defer(() => loads.mockRestore());
	scope.defer(() => {
		for (const follow of held) follow.release.resolve();
	});
	return held;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent transcript while its follow runs (${adapter})`, () => {
		for (const { terminal, start, earlier } of SEALED_CLOSES) {
			const name = earlier
				? start === "late"
					? `ensureOnDisk waits for a close that starts after the follow ended, over an append refused before the loss (${terminal})`
					: `ensureOnDisk waits for the close's write over an append refused before the loss (${terminal})`
				: start === "late"
					? `ensureOnDisk waits for a close that starts after the follow ended (${terminal})`
					: start === "before the seal"
						? `ensureOnDisk waits for a close that started before the seal (${terminal})`
						: `ensureOnDisk waits for the close's write when sealed during the follow (${terminal})`;
			it(name, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const { storage, root, rootId, childFile, child, lost, storedAt } = await parentAndChild(db, scope);
				// With `earlier`, the store refuses every write at the child's own key from before the loss on.
				let refusingOwnKey = false;
				const refuseOwnKey = (file: string) => {
					if (refusingOwnKey && file === childFile) throw new Error(EARLIER_REFUSAL);
				};
				const openWriter = storage.openWriter.bind(storage);
				const writeLinesSync = storage.writeLinesSync.bind(storage);
				const writeTextSync = storage.writeTextSync.bind(storage);
				const ownKeyWrites = [
					spyOn(storage, "openWriter").mockImplementation((file, options) => {
						refuseOwnKey(file);
						return openWriter(file, options);
					}),
					spyOn(storage, "writeLinesSync").mockImplementation((file, lines, options) => {
						refuseOwnKey(file);
						writeLinesSync(file, lines, options);
					}),
					spyOn(storage, "writeTextSync").mockImplementation((file, content, options) => {
						refuseOwnKey(file);
						writeTextSync(file, content, options);
					}),
				];
				scope.defer(() => {
					for (const spy of ownKeyWrites) spy.mockRestore();
				});
				// The write of the transcript where the follow moved it waits until the row lets it go on.
				const release = Promise.withResolvers<void>();
				let held: string | undefined;
				const writeAtomic = storage.writeLinesAtomic.bind(storage);
				const atomicWrites = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
					refuseOwnKey(file);
					if (file !== root && file !== childFile && file.endsWith(".jsonl")) {
						held ??= file;
						await release.promise;
						if (terminal === "refused") throw new Error(REFUSAL);
					}
					await writeAtomic(file, lines, options);
				});
				scope.defer(() => atomicWrites.mockRestore());
				scope.defer(() => release.resolve());

				// The store only reports the parent's lease lost here, so the child's own key can take the entry: that key
				// is under the lost lease, and only where the follow lands counts.
				const landed = async (text = MARK) => (await storedAt(text)).filter(key => key !== childFile);

				// The setup holds only if the flush reports the refusal of the earlier entry's append: the failure then
				// stands when the follow below ends.
				let earlierFlush: string | undefined;
				if (earlier) {
					refusingOwnKey = true;
					child.appendMessage(userTurn(EARLIER));
					earlierFlush = await child.flush().then(
						() => "resolved",
						(error: Error) => error.message,
					);
				}
				// With a late close, ensureOnDisk's own flush ends before the close starts: the setup holds only if that
				// flush reports the earlier refusal, which ensureOnDisk must then leave to the close.
				let ensureFlush: string | undefined;
				if (earlier && start === "late") {
					const flush = child.flush.bind(child);
					const flushes = spyOn(child, "flush").mockImplementation(async options => {
						try {
							await flush(options);
							ensureFlush ??= "resolved";
						} catch (error) {
							ensureFlush ??= error instanceof Error ? error.message : String(error);
							throw error;
						}
					});
					scope.defer(() => flushes.mockRestore());
				}
				// The child learns that its parent's lease is lost and follows the parent, which goes on in no sibling
				// here: the follow waits for one, then forks beside the parent.
				lost.add(rootId);
				child.isOwnedElsewhere();
				child.appendMessage(userTurn(MARK));
				const ensuring = child.ensureOnDisk();
				const ensured = watch(ensuring);
				// A close already running when the seal comes writes what the seal leaves to a close, as one after it does.
				let closing = start === "before the seal" ? child.close() : undefined;
				// As a dispose does, while the follow still waits: seal for the close, then close.
				child.seal();
				// A late close starts only once the follow has ended: it found no sibling of the parent and forked beside
				// it, and, sealed, left its publish to the close. Until the close runs nothing writes the entry.
				let beforeClose: { ensured: string; stored: string[] } | undefined;
				if (start === "late") {
					await until(() => child.getSessionFile() !== childFile, 20_000, { what: "the follow to fork" });
					// Time for a call that does not wait for the close to settle (real time, as below).
					await Bun.sleep(250);
					beforeClose = { ensured: ensured.state, stored: await landed() };
				}
				closing ??= child.close();
				const closed = watch(closing);
				await until(() => held !== undefined, 20_000, { what: "the close's write of the followed transcript" });
				// Time for a call that does not wait for that write to settle: nothing signals that a call stays pending,
				// and what it would wait on instead is the store's round trips, so only real time can show it.
				await Bun.sleep(250);
				const whileHeld = { ensured: ensured.state, closed: closed.state, stored: await landed() };
				release.resolve();
				await closing.catch(() => undefined);
				// Once the close has ended ensureOnDisk settles; one still pending here waits for a close that never comes.
				await until(() => ensured.state !== "pending", 5_000).catch(() => undefined);
				const fork = child.getSessionFile() ?? "";
				const settled = (state: string) => (state === "resolved" || state === "pending" ? state : "rejected");
				// If `beforeClose.ensured` or `whileHeld.ensured` is "resolved", ensureOnDisk returned while the entry was
				// not stored where the follow lands; if it is the earlier refusal, ensureOnDisk did not wait for the close.
				expect({
					earlierFlush,
					ensureFlush,
					beforeClose,
					whileHeld,
					followed: fork !== childFile,
					heldWrite: held,
					ensured: settled(ensured.state),
					closed: settled(closed.state),
					sameOutcome: ensured.state === closed.state,
					stored: await landed(),
					earlierStored: earlier ? await landed(EARLIER) : undefined,
				}).toEqual({
					earlierFlush: earlier ? EARLIER_REFUSAL : undefined,
					ensureFlush: earlier && start === "late" ? EARLIER_REFUSAL : undefined,
					beforeClose: start === "late" ? { ensured: "pending", stored: [] } : undefined,
					whileHeld: { ensured: "pending", closed: "pending", stored: [] },
					followed: true,
					heldWrite: fork,
					ensured: terminal === "taken" ? "resolved" : "rejected",
					closed: terminal === "taken" ? "resolved" : "rejected",
					sameOutcome: true,
					stored: terminal === "taken" ? [fork] : [],
					earlierStored: earlier ? (terminal === "taken" ? [fork] : []) : undefined,
				});
			});
		}

		// Another store's lease needs a lease row: SQLite's lease is an OS lock, which one process cannot contend.
		it.skipIf(adapter === "sqlite")(
			"flush resolves once its entries are stored while a later entry's follow runs",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const { storage, parent, root, rootId, childFile, child, lost, storedAt } = await parentAndChild(db, scope);
				const takeOver = await otherStore(db, scope, lost);
				child.appendMessage(userTurn(MARK));
				await child.flush();
				// The child's follow waits to load its key under the parent's sibling until the row lets it go on. Held
				// from before the takeover: the store tells every holder of the parent's lease of its loss, so the child
				// may start following while the parent moves off, before the flush below.
				const follows = holdFollowLoads(db, storage, childFile, scope);
				// Another store takes the parent over, and the parent's next write moves it off to a sibling.
				await takeOver(rootId, root);
				const sibling = await moveParentOff(parent, root, "the parent's turn after the takeover");

				const flushing = child.flush();
				const flushed = watch(flushing);
				// An entry appended while that flush runs starts the follow, unless the loss started it already: either
				// way the flush's entry was stored before the follow found the parent's lease lost.
				child.isOwnedElsewhere();
				child.appendMessage(userTurn(LATER));
				await until(() => follows.length > 0, 20_000, { what: "the follow to load the child's key" });
				await until(() => flushed.state !== "pending", 5_000).catch(() => undefined);
				// If `flushed` is "pending" here, the later entry's follow kept a flush waiting whose entries were stored.
				const whileFollowing = { flushed: flushed.state, file: child.getSessionFile() };
				for (const follow of follows) follow.release.resolve();
				await flushing.catch(() => undefined);
				await child.flush();
				const moved = path.join(stemOf(sibling), "Worker.jsonl");
				expect({
					whileFollowing,
					held: follows.map(follow => follow.file),
					file: child.getSessionFile(),
					mark: await storedAt(MARK),
					later: await storedAt(LATER),
				}).toEqual({
					whileFollowing: { flushed: "resolved", file: childFile },
					held: [moved],
					file: moved,
					mark: [childFile, moved].sort(),
					later: [moved],
				});
			},
		);

		it.skipIf(adapter === "sqlite")(
			"flush resolves once its entries are stored while a follow runs over a later append the store refused",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const { storage, parent, root, rootId, childFile, child, lost, storedAt } = await parentAndChild(db, scope);
				const takeOver = await otherStore(db, scope, lost);
				// Once `refusingOwnKey` holds, the store refuses the child's writes at its own key with an ordinary failure,
				// not the lease fence's.
				let refusingOwnKey = false;
				let refusals = 0;
				const refuseOwnKey = (file: string) => {
					if (!refusingOwnKey || file !== childFile) return;
					refusals++;
					throw new Error(LATER_REFUSAL);
				};
				const openWriter = storage.openWriter.bind(storage);
				const writeLinesSync = storage.writeLinesSync.bind(storage);
				const writeTextSync = storage.writeTextSync.bind(storage);
				const ownKeyWrites = [
					spyOn(storage, "openWriter").mockImplementation((file, options) => {
						refuseOwnKey(file);
						return openWriter(file, options);
					}),
					spyOn(storage, "writeLinesSync").mockImplementation((file, lines, options) => {
						refuseOwnKey(file);
						writeLinesSync(file, lines, options);
					}),
					spyOn(storage, "writeTextSync").mockImplementation((file, content, options) => {
						refuseOwnKey(file);
						writeTextSync(file, content, options);
					}),
				];
				scope.defer(() => {
					for (const spy of ownKeyWrites) spy.mockRestore();
				});
				// The first drain of the child's key waits until the row lets it go on: the flush below waits there while
				// the later entry is refused and the follow starts.
				const drainHeld = Promise.withResolvers<void>();
				const drainRelease = Promise.withResolvers<void>();
				let holdDrain = true;
				const drainQueued = storage.drainQueued.bind(storage);
				const drains = spyOn(storage, "drainQueued").mockImplementation(async file => {
					if (holdDrain && file === childFile) {
						holdDrain = false;
						drainHeld.resolve();
						await drainRelease.promise;
					}
					await drainQueued(file);
				});
				scope.defer(() => drains.mockRestore());
				scope.defer(() => drainRelease.resolve());
				const follows = holdFollowLoads(db, storage, childFile, scope);

				// The flush's entries are the child's stored turns, which the load found at its key; no follow runs yet.
				const flushing = child.flush();
				const flushed = watch(flushing);
				await drainHeld.promise;
				// A later entry's append is refused at the child's own key before anything tells the child of a loss: an
				// ordinary failure, latched.
				refusingOwnKey = true;
				child.appendMessage(userTurn(LATER));
				// Another store takes the parent over, the parent moves off, and the child follows it: the follow waits to
				// load the child's key under the parent's sibling.
				await takeOver(rootId, root);
				const sibling = await moveParentOff(parent, root, "the parent's turn after the takeover");
				child.isOwnedElsewhere();
				await until(() => follows.length > 0, 20_000, { what: "the follow to load the child's key" });
				drainRelease.resolve();
				await until(() => flushed.state !== "pending", 5_000).catch(() => undefined);
				// If `flushed` is the later refusal, the flush reported the failure of an entry appended after it while its
				// own entries were stored; if "pending", the later entry's follow kept it waiting.
				const whileFollowing = { flushed: flushed.state, file: child.getSessionFile(), refused: refusals > 0 };
				for (const follow of follows) follow.release.resolve();
				await flushing.catch(() => undefined);
				await child.flush();
				const moved = path.join(stemOf(sibling), "Worker.jsonl");
				expect({
					whileFollowing,
					held: follows.map(follow => follow.file),
					file: child.getSessionFile(),
					later: await storedAt(LATER),
				}).toEqual({
					whileFollowing: { flushed: "resolved", file: childFile, refused: true },
					held: [moved],
					file: moved,
					later: [moved],
				});
			},
		);

		it.skipIf(adapter === "sqlite")(
			"close waits for every follow a refused publish starts, past the fourth",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const { storage, parent, root, rootId, childFile, child, lost, storedAt } = await parentAndChild(db, scope);
				const takeOver = await otherStore(db, scope, lost);
				// Each follow waits to load the child's key under the parent's newest sibling until the row lets it go on.
				const follows = holdFollowLoads(db, storage, childFile, scope);

				// Another store takes the parent over, and the parent moves off; the child notices, and its entry waits
				// for the follow.
				await takeOver(rootId, root);
				let sibling = await moveParentOff(parent, root, "the parent's turn 1");
				child.isOwnedElsewhere();
				child.appendMessage(userTurn(MARK));
				const closing = child.close();
				const closed = watch(closing);
				const keys: string[] = [];
				for (let follow = 1; follow <= FOLLOWS; follow++) {
					keys.push(path.join(stemOf(sibling), "Worker.jsonl"));
					await until(() => follows.length >= follow || closed.state !== "pending", 20_000, {
						what: `follow ${follow} to load the child's key`,
					});
					// A close that settled here stopped waiting for the follows.
					if (closed.state !== "pending" || follow === FOLLOWS) break;
					// The other store takes that sibling over too, and the parent moves off it again: the child's publish
					// there is refused, which starts the next follow, and that follow finds the parent's newest sibling.
					await takeOver(parent.getSessionId(), sibling);
					sibling = await moveParentOff(parent, sibling, `the parent's turn ${follow + 1}`);
					follows[follow - 1]?.release.resolve();
				}
				// Time for a close that stops waiting for the last follow to settle (real time, as above: nothing
				// signals that the close goes on waiting).
				await until(() => closed.state !== "pending", 3_000).catch(() => undefined);
				// If `whileLastFollows.closed` is "resolved", the close returned while a follow still owed the entry.
				const whileLastFollows = { closed: closed.state, follows: follows.length };
				for (const follow of follows) follow.release.resolve();
				await closing.catch(() => undefined);
				const last = keys.at(-1);
				if (last === undefined) throw new Error("the row recorded no follow key");
				expect({
					whileLastFollows,
					held: follows.map(follow => follow.file),
					closed: closed.state,
					file: child.getSessionFile(),
					stored: await storedAt(MARK),
				}).toEqual({
					whileLastFollows: { closed: "pending", follows: FOLLOWS },
					held: keys,
					closed: "resolved",
					file: last,
					stored: [last],
				});
			},
		);
	});
}
