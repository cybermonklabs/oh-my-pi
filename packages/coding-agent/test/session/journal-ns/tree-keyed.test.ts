/**
 * The tree ledger on the keyed stores (build plan Task 11): the shared list in `test/helpers/journal-ns-tree-rows.ts`
 * and the keyed rows (two clients on one record, key aliases, the SQL mutation refusal at C1, nested admission against
 * a seal, exact key spellings). SQLite always; PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway ones.
 */
import { describe, expect, it } from "bun:test";
import {
	admitProducer,
	commitJournalMutation,
	isRefusal,
	type ProducerCapability,
	resolveTreeBinding,
	sealSourceScope,
} from "../../../src/session/journal-ns";
import { adapterOf, freshRecord } from "../../../src/session/journal-ns/tree/store";
import type { SqlSessionStorageAdapter } from "../../../src/session/sql-session-storage";
import { header, keyedFixture, type ManagedChild, record, type TreeFixture } from "../../helpers/journal-ns-tree";
import { begin, bound, treeLedgerRows } from "../../helpers/journal-ns-tree-rows";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "../sql-session-lease-fixture";

/** Two clients of one database, each a store with every key loaded; `dispose` drops the database's tables. */
async function twoClients(adapter: SqlSessionStorageAdapter, url: string) {
	const db: LeaseDb = await openLeaseDb(adapter, url);
	const dispose = () => db[Symbol.asyncDispose]();
	const first = keyedFixture(await db.open({ claims: false }), dispose);
	const second = keyedFixture(await db.open({ claims: false }), async () => {});
	return { first, second, db };
}

function adapterFor(fx: TreeFixture) {
	const adapter = adapterOf(fx.store);
	if (isRefusal(adapter)) throw new Error("the fixture's store has no adapter");
	return adapter;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(url === undefined)(`${adapter} tree ledger`, () => {
		treeLedgerRows(
			adapter,
			async () => {
				const db = await openLeaseDb(adapter, url!);
				return keyedFixture(await db.open({ claims: false }), () => db[Symbol.asyncDispose]());
			},
			{ publishes: false },
		);

		describe(`journal-ns keyed rows on ${adapter}`, () => {
			it("two clients read one record (cold and warm), and a stale revision from either refuses", async () => {
				const { first, second } = await twoClients(adapter, url!);
				try {
					const rootKey = first.key("root.jsonl");
					const binding = await begin(first, rootKey, await first.put(rootKey, header("root")));
					// Cold: the second client never read this key, and its index loaded before the journal was written.
					const cold = bound(await resolveTreeBinding(second.store, rootKey));
					expect(cold.record).toEqual(binding.record);
					// Warm: after the first client commits, the second reads the new revision, not what it read before.
					const sealed = await sealSourceScope(binding, 1);
					if (sealed.kind !== "sealed") throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
					const warm = bound(await resolveTreeBinding(second.store, rootKey));
					expect(warm.record.revision).toBe(sealed.binding.record.revision);
					expect(warm.record).toEqual(sealed.binding.record);
					// The second client's binding from before the seal is stale: its commit refuses and writes nothing.
					const stale = await sealSourceScope(cold, 1);
					expect(isRefusal(stale) && stale.kind).toBe("changed");
					expect(bound(await resolveTreeBinding(first.store, rootKey)).record).toEqual(sealed.binding.record);
				} finally {
					await first.remove();
				}
			});

			it("a concurrent insertion by two clients conflicts at commit instead of escaping a prior empty read", async () => {
				const { first, second } = await twoClients(adapter, url!);
				try {
					const rootKey = first.key("r1.jsonl");
					const incarnation = await first.put(rootKey, header("r1"));
					const [a, b] = [adapterFor(first), adapterFor(second)];
					expect(await a.readTree(rootKey)).toBeUndefined();
					expect(await b.readTree(rootKey)).toBeUndefined();
					const records = [freshRecord(rootKey, incarnation), freshRecord(rootKey, incarnation)];
					const results = await Promise.all(
						[a, b].map((client, index) =>
							client.commit({
								operationId: `insert-${index}`,
								trees: [{ rootKey, expected: 0, next: records[index]! }],
							}),
						),
					);
					const winners = results.flatMap((result, index) => (result === "committed" ? [index] : []));
					expect(winners).toHaveLength(1);
					expect(results[1 - winners[0]!]).toMatchObject({ kind: "changed" });
					expect(bound(await resolveTreeBinding(second.store, rootKey)).record.treeId).toBe(
						records[winners[0]!]!.treeId,
					);
				} finally {
					await first.remove();
				}
			});

			it("MySQL rejects key aliases its primary key cannot distinguish", async () => {
				const { first } = await twoClients(adapter, url!);
				try {
					const plain = first.key("alias.jsonl");
					const padded = `${plain} `;
					const long = first.key(`${"x".repeat(520)}.jsonl`);
					const store = adapterFor(first);
					if (adapter === "mysql") {
						for (const key of [padded, long]) {
							expect(store.canonicalKey(key)).toMatchObject({ kind: "unsupported", path: key });
							const refused = await resolveTreeBinding(first.store, key);
							expect(refused).toMatchObject({ kind: "unknown" });
						}
						expect(store.canonicalKey(plain)).toBe(plain);
						return;
					}
					// The other stores keep every spelling apart: two keys, two trees.
					const a = await begin(first, plain, await first.put(plain, header("a")));
					const b = await begin(first, padded, await first.put(padded, header("b")));
					expect(a.record.treeId).not.toBe(b.record.treeId);
					expect(bound(await resolveTreeBinding(first.store, plain)).record.treeId).toBe(a.record.treeId);
				} finally {
					await first.remove();
				}
			});

			it("commitJournalMutation on SQL is unsupported until the revision base lands", async () => {
				const { first, db } = await twoClients(adapter, url!);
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
					const standalone = first.key("solo.jsonl");
					await first.put(standalone, header("solo"));
					for (const key of [childKey, standalone]) {
						const before = await db.row(key);
						const result = await commitJournalMutation(first.store, key, Buffer.from(record("x")), capability);
						expect(result).toEqual({ kind: "unsupported", path: key, reason: "sql-revision-pending" });
						expect(await db.row(key)).toEqual(before);
					}
					expect(await db.row(childKey)).toBeUndefined();
				} finally {
					await first.remove();
				}
			});

			it("a nested key's admission locks every enclosing tree row in key order and a sealed outer scope refuses it", async () => {
				const { first, second } = await twoClients(adapter, url!);
				try {
					const rootKey = first.key("r.jsonl");
					const outer = await begin(first, rootKey, await first.put(rootKey, header("r")));
					const childKey = first.key("r", "c.jsonl");
					const inner = await begin(first, childKey, await first.put(childKey, header("c")));
					// The second client's index learns the roots the first wrote: its candidates for a scope chain.
					await second.storage.refresh?.();
					const scope = second.scopeOf(first.key("r", "c", "g1.jsonl")) as ManagedChild;
					expect(scope.chain.map(entry => entry.rootKey)).toEqual([childKey, rootKey]);
					// The seals run innermost first beside an admission that locks in key order (the outer root first):
					// each answers, none deadlocks, and the admission is in both records or in neither.
					const [admission, innerSeal, outerSeal] = await Promise.all([
						admitProducer(scope, { producerId: "p1" }),
						sealSourceScope(inner, 1),
						sealSourceScope(outer, 1),
					]);
					expect(["sealed", "changed"]).toContain(innerSeal.kind);
					expect(["sealed", "changed"]).toContain(outerSeal.kind);
					expect(["admitted", "sealed", "busy"]).toContain(admission.kind);
					for (const key of [rootKey, childKey]) {
						const producers = bound(await resolveTreeBinding(first.store, key)).record.producers;
						expect(producers.map(producer => producer.producerId)).toEqual(
							admission.kind === "admitted" ? ["p1"] : [],
						);
					}
					// Only the outer scope sealed: a nested admission under it refuses, naming the outer root.
					const lone = first.key("s.jsonl");
					const loneBinding = await begin(first, lone, await first.put(lone, header("s")));
					const loneChild = first.key("s", "c.jsonl");
					await begin(first, loneChild, await first.put(loneChild, header("c")));
					expect((await sealSourceScope(loneBinding, 1)).kind).toBe("sealed");
					await second.storage.refresh?.();
					const late = second.scopeOf(first.key("s", "c", "g.jsonl")) as ManagedChild;
					expect(await admitProducer(late, { producerId: "p2" })).toEqual({ kind: "sealed", rootKey: lone });
					expect(bound(await resolveTreeBinding(first.store, loneChild)).record.producers).toEqual([]);
				} finally {
					await first.remove();
				}
			});

			it("exact key spellings are different chains", async () => {
				const { first } = await twoClients(adapter, url!);
				try {
					const rootKey = first.key("b.jsonl");
					await begin(first, rootKey, await first.put(rootKey, header("b")));
					const plain = first.key("b", "Nested", "Worker.jsonl");
					const dotted = `./${plain}`;
					const managed = first.scopeOf(plain);
					expect(managed.kind).toBe("managed-child");
					expect((managed as ManagedChild).chain.map(entry => entry.rootKey)).toEqual([rootKey]);
					expect(first.scopeOf(dotted).kind).toBe("standalone");
				} finally {
					await first.remove();
				}
			});
		});
	});
}
