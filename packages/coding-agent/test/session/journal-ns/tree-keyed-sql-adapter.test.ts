/**
 * The tree ledger's SQL adapter (build plan Task 11) on SQLite, PostgreSQL and MySQL (or MariaDB): long table names,
 * key spellings, lock order and conflicts, and byte-exact retained objects. Two rows hold each client's transaction at
 * its first locking read (a wrapped `SqlTreeBackend` behind `sqlTreeStore`), so two commits overlap in the database.
 */
import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
	admitProducer,
	beginTreeOperation,
	commitJournalMutation,
	type ProducerCapability,
	proofOfBytes,
	reserveCapture,
	resolveTreeBinding,
	retainFrontier,
	type TreeRecord,
} from "../../../src/session/journal-ns";
import { sqlTreeStore } from "../../../src/session/journal-ns/tree/sql-store";
import { adapterOf, freshRecord, nextRecord, type TreeAdapter } from "../../../src/session/journal-ns/tree/store";
import type { IndexedSessionStorage } from "../../../src/session/indexed-session-storage";
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageTransaction,
	SqlTreeBackend,
} from "../../../src/session/sql-session-storage";
import { spawnNsChild } from "../../helpers/journal-ns";
import { header, keyedFixture, type ManagedChild, record, type TreeFixture } from "../../helpers/journal-ns-tree";
import { begin, bound } from "../../helpers/journal-ns-tree-rows";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "../sql-session-lease-fixture";

async function sqlClients(adapter: SqlSessionStorageAdapter, url: string) {
	const db: LeaseDb = await openLeaseDb(adapter, url);
	const dispose = () => db[Symbol.asyncDispose]();
	const first = keyedFixture(await db.open({ claims: false }), dispose);
	const second = keyedFixture(await db.open({ claims: false }), async () => {});
	return { first, second, db };
}

function adapterFor(fx: TreeFixture): TreeAdapter {
	const adapter = adapterOf(fx.store);
	if ("kind" in adapter) throw new Error("the fixture's store has no adapter");
	return adapter;
}

/**
 * Resolves for every party once all `parties` arrived, or after `timeoutMs` for one that waits alone. The real wait is
 * the point: a party that never arrives is blocked inside the database on the other's row lock, which no event shows.
 */
function barrier(parties: number, timeoutMs: number): () => Promise<void> {
	let arrived = 0;
	const { promise, resolve } = Promise.withResolvers<void>();
	return async () => {
		arrived++;
		if (arrived >= parties) resolve();
		await Promise.race([promise, Bun.sleep(timeoutMs)]);
	};
}

/**
 * A second tree store over `fx`'s database whose transactions stop once, after their first locking read, at `meet`;
 * `attempts` counts the transactions it opened (a deadlock victim runs again).
 */
function heldStore(fx: TreeFixture, meet: () => Promise<void>) {
	const ns = (fx.storage as IndexedSessionStorage).journalNsBackend();
	if (!ns || ns.tree.kind !== "sql") throw new Error("no SQL tree backend");
	const real = ns.tree;
	const counts = { attempts: 0 };
	let waited = false;
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction =>
		new Proxy(executor, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property !== "unsafe") return typeof value === "function" ? value.bind(target) : value;
				return async (query: string, values?: unknown[]) => {
					const rows = await target.unsafe(query, values as never);
					if (!waited && / FOR UPDATE/.test(query)) {
						waited = true;
						await meet();
					}
					return rows;
				};
			},
		});
	const tree: SqlTreeBackend = {
		...real,
		write: work =>
			real.write(executor => {
				counts.attempts++;
				return work(wrap(executor));
			}),
	};
	const store = sqlTreeStore({ ...ns, tree }, tree);
	const adapter = adapterOf(store);
	if ("kind" in adapter) throw new Error("no adapter");
	return { adapter, counts };
}

/**
 * A second tree store over `fx`'s database that records when the first statement of its transaction returned, so a row
 * can say when this process read the database, not only when it asked to commit.
 */
function timedStore(fx: TreeFixture) {
	const ns = (fx.storage as IndexedSessionStorage).journalNsBackend();
	if (!ns || ns.tree.kind !== "sql") throw new Error("no SQL tree backend");
	const real = ns.tree;
	const times: { firstRead?: number } = {};
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction =>
		new Proxy(executor, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property !== "unsafe") return typeof value === "function" ? value.bind(target) : value;
				return async (query: string, values?: unknown[]) => {
					const rows = await target.unsafe(query, values as never);
					times.firstRead ??= Date.now();
					return rows;
				};
			},
		});
	const tree: SqlTreeBackend = { ...real, write: work => real.write(executor => work(wrap(executor))) };
	const store = sqlTreeStore({ ...ns, tree }, tree);
	const adapter = adapterOf(store);
	if ("kind" in adapter) throw new Error("no adapter");
	return { adapter, times };
}

/** When the timed store's transaction first returned from the database, or 0 where it never ran. */
function firstReadAt(store: { times: { firstRead?: number } }): number {
	return store.times.firstRead ?? 0;
}

async function* once(text: string) {
	yield Buffer.from(text);
}

const SRC = path.resolve(import.meta.dir, "../../../src/session");
/** How long the other process's commit holds after its first read, on its own clock: below the 5 s busy wait. */
const HOLD_MS = 1500;

/**
 * A process with its own SQLite store on `db` that commits a fresh record of `rootKey`, holds its transaction for
 * {@link HOLD_MS} after the first read of the tree record (saying "held"), then says the commit's answer, the record's
 * tree ID and the time the commit returned.
 */
function heldCommitScript(db: LeaseDb, rootKey: string, incarnation: string): string {
	return `
import { SQL } from "bun";
import { SqlSessionStorage } from ${JSON.stringify(path.join(SRC, "sql-session-storage.ts"))};
import { sqlTreeStore } from ${JSON.stringify(path.join(SRC, "journal-ns/tree/sql-store.ts"))};
import { adapterOf, freshRecord } from ${JSON.stringify(path.join(SRC, "journal-ns/tree/store.ts"))};
const client = new SQL(${JSON.stringify(db.dsn)}, { max: 1 });
const storage = await SqlSessionStorage.create({
	client,
	table: ${JSON.stringify(db.table)},
	leaseTable: ${JSON.stringify(db.leaseTable)},
	claims: false,
});
const backend = storage.journalNsBackend();
if (!backend || backend.tree.kind !== "sql") throw new Error("no SQL tree backend");
const real = backend.tree;
let held = false;
const holding = executor => new Proxy(executor, {
	get(target, property) {
		const value = Reflect.get(target, property, target);
		if (property !== "unsafe") return typeof value === "function" ? value.bind(target) : value;
		return async (query, values) => {
			const rows = await target.unsafe(query, values);
			if (!held && query.startsWith("SELECT revision, record FROM")) {
				held = true;
				say("held");
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOLD_MS});
			}
			return rows;
		};
	},
});
const tree = { ...real, write: work => real.write(executor => work(holding(executor))) };
const adapter = adapterOf(sqlTreeStore({ ...backend, tree }, tree));
const rootKey = ${JSON.stringify(rootKey)};
const next = freshRecord(rootKey, ${JSON.stringify(incarnation)});
const result = await adapter.commit({ operationId: "held", trees: [{ rootKey, expected: 0, next }] });
say({ result, treeId: next.treeId, at: Date.now() });
await client.end();
`;
}

// The short names are the control's (a product copy with short suffixes); dropping a table that is absent is harmless.
const TREE_SUFFIXES = [
	"trees",
	"retained_parts",
	"retained_refs",
	"retained",
	"receipts",
	"rtn",
	"rtnp",
	"rtnr",
	"rcpt",
	"capt",
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(url === undefined)(`journal-ns SQL tree ledger on ${adapter}`, () => {
		// P2. The table option allows 57 characters so that `<table>_<suffix>` fits the 63-character identifier limit
		// for suffixes of at most 6 characters: the tree tables add `_trees` (6), `_rtnp`, `_rtnr`, `_rcpt` (5) and
		// `_rtn` (4). Sibling: a 20-character table name.
		for (const length of [20, 57]) {
			it(`a store whose table name has ${length} characters retains, admits and references`, async () => {
				const db = await openLeaseDb(adapter, url!);
				const table = `t${randomUUID().replace(/-/g, "")}`.padEnd(length, "q").slice(0, length);
				try {
					const fx = keyedFixture(await db.open({ claims: false, table }), async () => {});
					const rootKey = fx.key("root.jsonl");
					const text = header("root");
					const incarnation = await fx.put(rootKey, text);
					const reservation = await reserveCapture(fx.store, {
						key: rootKey,
						incarnation,
						version: proofOfBytes(Buffer.from(text)),
					});
					const ref = "__brand" in reservation ? await retainFrontier(reservation, once(text)) : reservation;
					// Not toMatchObject with expect.any: Bun writes the matcher into the received object.
					expect("objectId" in ref && typeof ref.objectId === "string" ? "retained" : JSON.stringify(ref)).toBe(
						"retained",
					);
					if (!("objectId" in ref)) return;
					expect(await adapterFor(fx).addRef(ref, "holder-1")).toBe("added");
					const binding = await beginTreeOperation(fx.store, {
						rootKey,
						rootIncarnation: incarnation,
						operationId: "op-long",
						kind: "copy",
						scopes: [],
					});
					expect("record" in binding ? "bound" : JSON.stringify(binding)).toBe("bound");
					const childKey = fx.key("root", "c.jsonl");
					const admission = await admitProducer(fx.scopeOf(childKey) as ManagedChild, { producerId: "p1" });
					expect(admission.kind).toBe("admitted");
					expect(await adapterFor(fx).readCapability(childKey)).toMatchObject({ state: "admitted" });
				} finally {
					for (const suffix of TREE_SUFFIXES) {
						try {
							await db.sql(`DROP TABLE IF EXISTS ${table}_${suffix}`);
						} catch {
							// a name the server refuses was never made
						}
					}
					for (const suffix of ["parts", "blobs", "refs", "ids", "spend", "kept"]) {
						await db.sql(`DROP TABLE IF EXISTS ${table}_${suffix}`);
					}
					await db.sql(`DROP TABLE IF EXISTS ${table}`);
					await db[Symbol.asyncDispose]();
				}
			});
		}

		// P4. JavaScript keys that differ only in a lone surrogate reach the database as the same UTF-8 bytes (U+FFFD)
		// on a store that encodes them so. Design Part 2 per-store rules: "Reject aliases the primary key cannot
		// distinguish, even if JavaScript strings differ". Where the store holds the two keys as one row, the second
		// key is refused, or its slot is not a second slot (a second producer is not admitted).
		it("two keys the store holds as one row are not two child slots", async () => {
			const { first } = await sqlClients(adapter, url!);
			try {
				const rootKey = first.key("r.jsonl");
				await begin(first, rootKey, await first.put(rootKey, header("r")));
				const one = first.key("r", "c\uD800.jsonl");
				const two = first.key("r", "c\uDC00.jsonl");
				await first.put(one, header("one"));
				const store = adapterFor(first);
				const seen = await store.readBody(two);
				const aliased = seen !== undefined && !("kind" in seen);
				const canonical = store.canonicalKey(two);
				if (typeof canonical !== "string") return;
				const a1 = await admitProducer(first.scopeOf(one) as ManagedChild, { producerId: "p1" });
				expect(a1.kind).toBe("admitted");
				const a2 = await admitProducer(first.scopeOf(two) as ManagedChild, { producerId: "p2" });
				if (aliased) expect(a2.kind).not.toBe("admitted");
				else expect(a2.kind).toBe("admitted");
			} finally {
				await first.remove();
			}
		});

		// P7. Two commits over the same two roots, given in opposite orders, each held after its first locking read:
		// the adapter locks in one key order, so neither is a deadlock victim (each transaction runs once). Pair two
		// orders differently in JavaScript (UTF-16) and in byte order (PostgreSQL COLLATE "C", MySQL utf8mb4_bin).
		for (const [label, names] of [
			["ascii", ["a.jsonl", "b.jsonl"]],
			["utf16-vs-bytes", ["\uFFFF.jsonl", "\u{1F600}.jsonl"]],
		] as const) {
			it(`two commits over the same roots in opposite orders do not deadlock (${label})`, async () => {
				const { first, second } = await sqlClients(adapter, url!);
				try {
					const [a, b] = names.map(name => first.key(name)) as [string, string];
					for (const key of [a, b]) await begin(first, key, await first.put(key, header("x")));
					await second.storage.refresh?.();
					const meet = barrier(2, 1500);
					const x = heldStore(first, meet);
					const y = heldStore(second, meet);
					const records = new Map<string, TreeRecord>();
					for (const key of [a, b]) records.set(key, (await x.adapter.readTree(key)) as TreeRecord);
					const change = (order: readonly string[]) => ({
						operationId: randomUUID(),
						trees: order.map(key => ({
							rootKey: key,
							expected: records.get(key)!.revision,
							next: nextRecord(records.get(key)!, {}),
						})),
					});
					const results = await Promise.all([x.adapter.commit(change([a, b])), y.adapter.commit(change([b, a]))]);
					expect(results.filter(result => result === "committed")).toHaveLength(1);
					expect(results.find(result => result !== "committed")).toMatchObject({ kind: "changed" });
					expect([x.counts.attempts, y.counts.attempts]).toEqual([1, 1]);
				} finally {
					await first.remove();
				}
			});
		}

		// P8. Two clients insert one absent root, each held after its empty locking read: one commits, the other
		// conflicts at commit (`changed`), and the record is the winner's.
		it("an insertion after an empty locking read conflicts at commit when another client inserted", async () => {
			const { first, second } = await sqlClients(adapter, url!);
			try {
				const rootKey = first.key("r1.jsonl");
				const incarnation = await first.put(rootKey, header("r1"));
				await second.storage.refresh?.();
				const meet = barrier(2, 1500);
				const x = heldStore(first, meet);
				const y = heldStore(second, meet);
				const records = [freshRecord(rootKey, incarnation), freshRecord(rootKey, incarnation)];
				const results = await Promise.all(
					[x, y].map((client, index) =>
						client.adapter.commit({
							operationId: `insert-${index}`,
							trees: [{ rootKey, expected: 0, next: records[index]! }],
						}),
					),
				);
				const winners = results.flatMap((result, index) => (result === "committed" ? [index] : []));
				expect(winners).toHaveLength(1);
				expect(results[1 - winners[0]!]).toMatchObject({ kind: "changed" });
				expect(bound(await resolveTreeBinding(first.store, rootKey)).record.treeId).toBe(
					records[winners[0]!]!.treeId,
				);
			} finally {
				await first.remove();
			}
		});

		// P14. SQLite: a tree commit takes the database's write lock with its transaction (BEGIN IMMEDIATE), before its
		// first read. A commit in another process holds after that read; this process's commit waits for it, then reads
		// the other's record and answers changed. With a deferred BEGIN both read first and one of them cannot write
		// (unknown).
		it.skipIf(adapter !== "sqlite")(
			"a commit in another process holds the write lock from its first read: this one waits, then answers changed",
			async () => {
				const { first, db } = await sqlClients(adapter, url!);
				try {
					// The tree tables exist before either process commits.
					const made = first.key("made.jsonl");
					await begin(first, made, await first.put(made, header("made")));
					const rootKey = first.key("r.jsonl");
					const incarnation = await first.put(rootKey, header("r"));
					const child = spawnNsChild(heldCommitScript(db, rootKey, incarnation));
					try {
						expect(await child.next()).toBe("held");
						const started = Date.now();
						const mine = timedStore(first);
						const result = await mine.adapter.commit({
							operationId: "waiting",
							trees: [{ rootKey, expected: 0, next: freshRecord(rootKey, incarnation) }],
						});
						const theirs = (await child.next()) as { result: unknown; treeId: string; at: number };
						expect({ theirs: theirs.result, mine: result }).toMatchObject({
							theirs: "committed",
							mine: { kind: "changed" },
						});
						// The overlap this row is about: this commit began before the other one returned.
						expect(started).toBeLessThan(theirs.at);
						// And it waited: its own first statement returned only after the other process held the write
						// lock through its hold, not beside it. The hold is the measure, not `theirs.at`, which the
						// other process reads a moment after its commit returns.
						expect(firstReadAt(mine)).toBeGreaterThanOrEqual(started + HOLD_MS / 2);
						expect(bound(await resolveTreeBinding(first.store, rootKey)).record.treeId).toBe(theirs.treeId);
					} finally {
						await child.kill();
					}
				} finally {
					await first.remove();
				}
			},
		);

		// P9. commitJournalMutation on SQL answers sql-revision-pending and writes no row in any table.
		it("the refused SQL mutation writes no row in any table", async () => {
			const { first, db } = await sqlClients(adapter, url!);
			try {
				const rootKey = first.key("root.jsonl");
				await begin(first, rootKey, await first.put(rootKey, header("root")));
				const childKey = first.key("root", "c1.jsonl");
				const capability: ProducerCapability = {
					__brand: "ProducerCapability",
					producerId: "p1",
					capabilityId: "c1",
					childKey,
					scopes: [],
				};
				// -1 marks a table that does not exist (TREE_SUFFIXES names both spellings of the tree tables).
				const counts = async () => {
					const found: Record<string, number> = {};
					for (const name of [db.table, `${db.table}_parts`, ...TREE_SUFFIXES.map(s => `${db.table}_${s}`)]) {
						try {
							const [row] = await db.sql(`SELECT COUNT(*) AS n FROM ${name}`);
							found[name] = Number(row?.n);
						} catch {
							found[name] = -1;
						}
					}
					return found;
				};
				const before = await counts();
				// The row read the tree tables: the root's record is there.
				expect(before[`${db.table}_trees`]).toBeGreaterThanOrEqual(1);
				expect(Object.values(before).filter(n => n >= 0).length).toBeGreaterThanOrEqual(7);
				const result = await commitJournalMutation(first.store, childKey, Buffer.from(record("x")), capability);
				expect(result).toEqual({ kind: "unsupported", path: childKey, reason: "sql-revision-pending" });
				expect(await counts()).toEqual(before);
				expect(await db.row(childKey)).toBeUndefined();
				// Instrument control: a write the store does make shows in the same counts and row read.
				await first.put(childKey, header("c1"));
				expect((await counts())[db.table]).toBe(before[db.table]! + 1);
				expect(await db.row(childKey)).toMatchObject({ content: header("c1") });
			} finally {
				await first.remove();
			}
		});

		// P10. A retained object longer than two parts, whose part limit falls inside a 4-byte character, reads back
		// byte for byte, and every stored part is whole UTF-8.
		it("a retained object split inside a 4-byte character reads back byte for byte", async () => {
			const { first, db } = await sqlClients(adapter, url!);
			try {
				const key = first.key("big.jsonl");
				const lead = `${header("big")}{"type":"message","text":"`;
				let pad = 0;
				while ((Buffer.byteLength(lead) + pad) % 4 !== 2) pad++;
				const text = `${lead}${"x".repeat(pad)}${"\u{1F600}".repeat(160_000)}"}\n`;
				const incarnation = await first.put(key, text);
				const reservation = await reserveCapture(first.store, {
					key,
					incarnation,
					version: proofOfBytes(Buffer.from(text)),
				});
				if (!("__brand" in reservation)) throw new Error(`no capture: ${JSON.stringify(reservation)}`);
				const ref = await retainFrontier(reservation, once(text));
				if (!("objectId" in ref)) throw new Error(`not retained: ${JSON.stringify(ref)}`);
				const bytes = await adapterFor(first).readRetained(ref);
				expect(bytes instanceof Uint8Array && Buffer.from(bytes).equals(Buffer.from(text))).toBe(true);
				const parts = await db.sql(
					`SELECT start_offset, content FROM ${db.table}_rtnp WHERE object_id = @1 ORDER BY start_offset`,
					[ref.objectId],
				);
				expect(parts.length).toBeGreaterThanOrEqual(3);
				expect(Buffer.concat(parts.map(part => Buffer.from(String(part.content)))).equals(Buffer.from(text))).toBe(
					true,
				);
				for (const part of parts) expect(String(part.content).includes("\uFFFD")).toBe(false);
			} finally {
				await first.remove();
			}
		});

		// P13. Key spellings: a trailing tab and a case change are other keys (MySQL utf8mb4_bin pads only spaces), a
		// NUL is refused everywhere.
		it("a trailing tab and a case change are other trees, and a NUL is refused", async () => {
			const { first } = await sqlClients(adapter, url!);
			try {
				const plain = first.key("t.jsonl");
				const keys = [plain, `${plain}\t`, first.key("T.jsonl")];
				const trees: string[] = [];
				for (const [index, key] of keys.entries()) {
					trees.push((await begin(first, key, await first.put(key, header(`k${index}`)))).record.treeId);
				}
				expect(new Set(trees).size).toBe(3);
				for (const [index, key] of keys.entries()) {
					expect(bound(await resolveTreeBinding(first.store, key)).record.treeId).toBe(trees[index]!);
				}
				expect(adapterFor(first).canonicalKey(first.key("n\0.jsonl"))).toMatchObject({ kind: "unsupported" });
			} finally {
				await first.remove();
			}
		});
	});
}
