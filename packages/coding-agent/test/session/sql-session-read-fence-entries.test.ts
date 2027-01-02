/**
 * A SQL store that takes receipts gives each read a ticket as it starts, and keeps a fence entry per path so that a
 * read which started before the path's last change, or before a newer read installed it, does not install what it
 * read. These rows check that the store keeps such an entry only while a read in flight may be refused by it, and
 * that dropping entries as reads end never lets an older read in flight install an older observation:
 * - With no read left in flight, the store keeps no entry for the paths it read and wrote while other reads ran: once
 *   those paths are removed, no string on the heap names them.
 * - A read held after it read a path's size does not install it when the path changed after the read started and
 *   another read of the store ended meanwhile.
 * SQLite, PostgreSQL, MySQL and MariaDB (MariaDB where the MySQL URL names one), unless a row names fewer and says why.
 */
import { describe, expect, it } from "bun:test";
import { SessionIndexUnconfirmedError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageOptions,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectGarbage, countHeapStringsMatching, takeV8HeapSnapshot } from "../helpers/heap-snapshot";
import { answerOf, journalWrite, line, seed } from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

/** How many paths the fence size row reads, writes and removes. */
const PATHS = 40;
/**
 * How long a heap count waits for a transient holder of a path's string to let it go: a database client holds its
 * last query's parameters until its next query, while a path the store still holds stays counted for the whole wait.
 */
const SETTLE_MS = 5_000;
/** The directory the stale read rows read whole, and a path outside it that the same read names by its key. */
const HELD_DIR = "/sessions/--read-fence--";
const OUTSIDE = "/sessions/--read-fence-outside--/2026-12-31T00-00-00-000Z_outside.jsonl";
/** An index read of the store: a whole load, a directory's, or one of paths by their keys. */
const INDEX_READ = /^SELECT path, mtime_ms, byte_len FROM /;

/** A path's name for a heap count: its two halves, joined only where a path is made, so no frame of the row holds the whole. */
type PathMarker = readonly [head: string, tag: string];

/** Whether `text` holds the path part `marker` names, found without joining its halves: a joined copy would be counted. */
function namesPath(text: string, [head, tag]: PathMarker): boolean {
	for (let at = text.indexOf(tag, head.length); at >= 0; at = text.indexOf(tag, at + 1)) {
		if (text.startsWith(head, at - head.length)) return true;
	}
	return false;
}

/** The paths the fence size row works on; each caller makes them in its own frame. */
function markedPaths(db: LeaseDb, [head, tag]: PathMarker): string[] {
	return Array.from({ length: PATHS }, (_, index) => db.dir.join("fenced", `${head}${tag}-${index}.jsonl`));
}

/** How many strings of the heap name `marker`'s paths, after full collections. */
async function pathCount(marker: PathMarker): Promise<number> {
	await collectGarbage();
	return countHeapStringsMatching(takeV8HeapSnapshot(), text => namesPath(text, marker));
}

/** How many strings of the heap name `marker`'s paths: once none does, or {@link SETTLE_MS} passed. */
async function settledPathCount(marker: PathMarker): Promise<number> {
	for (const deadline = Date.now() + SETTLE_MS; ;) {
		const count = await pathCount(marker);
		if (count === 0 || Date.now() >= deadline) return count;
		// A real wait: a transient holder lets go on its own schedule, which no fake timer drives.
		await Bun.sleep(100);
	}
}

/**
 * Writes every path of `marker` and reads each by its key, all at once, then reads each again, all at once: each read
 * ends while other reads are in flight, and each write lands while reads are in flight.
 */
async function writeAndRead(store: SqlSessionStorage, db: LeaseDb, marker: PathMarker): Promise<void> {
	const paths = markedPaths(db, marker);
	await Promise.all(
		paths.flatMap((file, index) => [
			store.writeText(file, transcript(`fenced-${index}`, "its turn")),
			store.refresh({ paths: [file] }),
		]),
	);
	await Promise.all(paths.map(file => store.refresh({ paths: [file] })));
	await store.drain();
}

/** Removes every path of `marker` while reads of each run, all at once. */
async function removeAndRead(store: SqlSessionStorage, db: LeaseDb, marker: PathMarker): Promise<void> {
	const paths = markedPaths(db, marker);
	await Promise.all(paths.flatMap(file => [store.unlink(file), store.refresh({ paths: [file] })]));
	await store.drain();
}

/**
 * The first index read the store sends while `armed` is held after it ran, until `release`; every index read's bound
 * values are kept in the order the reads returned.
 */
interface HeldIndexRead {
	armed: boolean;
	/** Resolves with the rows the held read returned, once it ran. */
	readonly reached: PromiseWithResolvers<SqlSessionStorageResult>;
	readonly release: PromiseWithResolvers<void>;
	readonly returned: Array<readonly unknown[]>;
}

function heldIndexRead(): HeldIndexRead {
	return { armed: false, reached: Promise.withResolvers(), release: Promise.withResolvers(), returned: [] };
}

/** `client` with `plan` on every path a store sends a statement on: the client, its transactions, reserved connections. */
function holdingIndexRead(client: SqlSessionStorageClient, plan: HeldIndexRead): SqlSessionStorageClient {
	const on = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			const rows = await executor.unsafe(query, values);
			if (INDEX_READ.test(query)) {
				plan.returned.push(values ?? []);
				if (plan.armed) {
					plan.armed = false;
					plan.reached.resolve(rows);
					await plan.release.promise;
				}
			}
			return rows;
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: on(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(on(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: on(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/**
 * A peer store of `db`, as a store in another process is: on SQLite its client hides the file's name, so the store
 * gets a call queue of its own (sql-session-storage.ts `sqliteQueue`) and writes while this process's queue for the
 * file waits on a held read.
 */
function apartPeer(db: LeaseDb, options?: Pick<SqlSessionStorageOptions, "maxBlobBytes">): Promise<SqlSessionStorage> {
	return db.open({
		...options,
		claims: false,
		wrap: client => {
			const reserve = client.reserve?.bind(client);
			return {
				options: { ...client.options, filename: undefined },
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...(reserve && { reserve }),
			};
		},
	});
}

/** A peer store of `db` that appends `text` to `file` and waits until it is stored. */
async function peerAppends(db: LeaseDb, file: string, text: string): Promise<void> {
	const peer = await apartPeer(db);
	await peer.refresh({ paths: [file] });
	const writer = peer.openWriter(file);
	await writer.append(text);
	await writer.close();
	await peer.drain(file);
}

/** What `store`'s index answers for `file`: its size, or the error's name (`SessionIndexUnconfirmedError`). */
function statOf(store: SqlSessionStorage, file: string): number | string {
	try {
		return store.statSync(file).size;
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

/** The byte lengths a held index read returned; a row with no `byte_len` reads as NaN. */
function sizesRead(rows: SqlSessionStorageResult): number[] {
	return rows.map(row => (row && typeof row === "object" && "byte_len" in row ? Number(row.byte_len) : Number.NaN));
}

/** Where in `plan`'s returned reads the first read by key of `file` is, or -1. */
function readOf(plan: HeldIndexRead, file: string): number {
	return plan.returned.findIndex(values => values.includes(file));
}

/** The session the stale read rows hold a read of, in {@link HELD_DIR}. */
function heldSession(n: number): { id: string; file: string } {
	const id = `01a1f900-0000-7000-8000-f${n.toString().padStart(11, "0")}`;
	return { id, file: `${HELD_DIR}/2026-12-31T00-00-${n.toString().padStart(2, "0")}-000Z_${id}.jsonl` };
}

/** A store of `db` whose client holds an index read as `plan` says and loses the answer of a journal write of `file`. */
async function faultedHolding(db: LeaseDb, adapter: SqlSessionStorageAdapter, file: string, plan: HeldIndexRead) {
	const fault = lostReplyFault(adapter, journalWrite(file), { sqliteAfterCommit: true });
	const store = await db.open({
		claims: false,
		wrap: client => lostReplyClient(holdingIndexRead(client, plan), adapter, fault),
	});
	return { store, fault };
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SQL store read fence entries (${adapter})`, () => {
		it("keeps no fence entry for paths it wrote and read while other reads ran, once no read is in flight: after the paths are removed, no string on the heap names them", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const store = await db.open({ claims: false });
			const marker: PathMarker = ["fenced-path-", Math.random().toString(36).slice(2, 12)];
			await writeAndRead(store, db, marker);
			// The count sees the paths while the store holds them as stored: the probe can fail.
			const whileStored = await pathCount(marker);
			await removeAndRead(store, db, marker);
			expect({ seenWhileStored: whileStored > 0, afterRemoval: await settledPathCount(marker) }).toEqual({
				seenWhileStored: true,
				afterRemoval: 0,
			});
		}, 60_000);

		// On SQLite every statement of the stores of one file in this process goes through one queue
		// (sql-session-storage.ts `sqliteQueue`), so while the held read waits, the later read of the path waits in the
		// queue behind it and runs first once the held read returns, before the held read's next statement: the held
		// read is still in flight when the later read ends. The peer store has a queue of its own and writes meanwhile.
		it("a directory read held after it read a path's size does not install that size: another store appended to the path, and a later read installed the new size and ended while the held read was in flight", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = heldSession(1);
			const seeded = await seed(db, s.file, s.id);
			const plan = heldIndexRead();
			const store = await db.open({ claims: false, wrap: client => holdingIndexRead(client, plan) });
			plan.armed = true;
			const held = store.refresh({ dirs: [HELD_DIR], paths: [OUTSIDE] });
			const read = sizesRead(await plan.reached.promise);
			const M = line("m1", "another store's line");
			await peerAppends(db, s.file, M);
			const later = store.refresh({ paths: [s.file] });
			// Off SQLite the later read runs on another connection of the pool and ends before the held read returns.
			if (adapter !== "sqlite") await later;
			plan.release.resolve();
			await Promise.all([held, later]);
			const order = { later: readOf(plan, s.file), heldRest: readOf(plan, OUTSIDE) };
			if (order.later < 0 || order.heldRest < 0 || order.later > order.heldRest) {
				throw new Error(
					`UNKNOWN: the later read did not end before the held read's last statement (${JSON.stringify(order)})`,
				);
			}
			const n = Buffer.byteLength(seeded);
			expect({ read, stat: statOf(store, s.file) }).toEqual({ read: [n], stat: n + Buffer.byteLength(M) });
		}, 60_000);

		// Not on SQLite: this store's own append waits in the same queue as the held read (see the row above), so it
		// cannot be marked while the read is held.
		it.skipIf(adapter === "sqlite")(
			"a directory read held after it read a path's size does not install that size: this store's append to the path lost its answer and was marked, and a read of another path ended while the held read was in flight",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = heldSession(2);
				const seeded = await seed(db, s.file, s.id);
				const plan = heldIndexRead();
				const { store, fault } = await faultedHolding(db, adapter, s.file, plan);
				plan.armed = true;
				const held = store.refresh({ dirs: [HELD_DIR], paths: [OUTSIDE] });
				const read = sizesRead(await plan.reached.promise);
				fault.armed = true;
				const X = line("x2", "the append whose answer is lost");
				const writer = store.openWriter(s.file);
				const appended = await answerOf(writer.append(X));
				const marked = statOf(store, s.file);
				await store.refresh({ paths: [db.dir.join("another.jsonl")] });
				plan.release.resolve();
				await held;
				if (fault.lost !== 1) throw new Error(`UNKNOWN: the append's answer was not lost (${appended.answer})`);
				expect({ read, appended: appended.answer, marked, stat: statOf(store, s.file) }).toEqual({
					read: [Buffer.byteLength(seeded)],
					appended: "replayed",
					marked: SessionIndexUnconfirmedError.name,
					stat: SessionIndexUnconfirmedError.name,
				});
				await writer.close();
			},
			60_000,
		);
	});
}
