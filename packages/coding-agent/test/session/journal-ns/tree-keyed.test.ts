/**
 * The tree ledger on the keyed stores (build plan Tasks 11 and 12): the shared list in
 * `test/helpers/journal-ns-tree-rows.ts`; the keyed rows (two clients on one record, key aliases, nested admission
 * against a seal, exact key spellings); the SQL mutation refusal at C1; and the Redis rows (the mutation commit's
 * predecessor and L1 checks, the pending intent a stopped script leaves, key declaration). SQLite and the fake Redis
 * (`test/helpers/fake-redis.ts`) always; PostgreSQL, MySQL and a Redis server where `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway ones; the CROSSSLOT rows where
 * `OMP_TEST_REDIS_CLUSTER_URL` names a throwaway Redis Cluster node that serves every slot.
 */
import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { RedisClient } from "bun";
import {
	admitProducer,
	commitJournalMutation,
	isRefusal,
	type MutationReceipt,
	placeOrPay,
	type ProducerCapability,
	readSettledFrontier,
	rebindProducer,
	resolveTreeBinding,
	sealSourceScope,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { adapterOf, freshRecord } from "../../../src/session/journal-ns/tree/store";
import {
	__setRedisTreeFaultForTests,
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "../../../src/session/redis-session-storage";
import type { SqlSessionStorageAdapter } from "../../../src/session/sql-session-storage";
import { createFakeRedis } from "../../helpers/fake-redis";
import { header, keyedFixture, type ManagedChild, record, type TreeFixture } from "../../helpers/journal-ns-tree";
import { admitted, begin, bound, owed, treeLedgerRows } from "../../helpers/journal-ns-tree-rows";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "../sql-session-lease-fixture";

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
const REDIS_CLUSTER_URL = process.env.OMP_TEST_REDIS_CLUSTER_URL;

/** Two clients of one store, each with every key loaded; `first.remove()` releases both and the store's keys. */
interface Clients {
	readonly first: TreeFixture;
	readonly second: TreeFixture;
}

/** A keyed store the shared rows run on. */
interface KeyedBackend {
	readonly name: string;
	readonly kind: "sql" | "redis";
	readonly enabled: boolean;
	clients(): Promise<Clients>;
}

/** Two clients of one database; `dispose` drops the database's tables. */
async function sqlClients(adapter: SqlSessionStorageAdapter, url: string) {
	const db: LeaseDb = await openLeaseDb(adapter, url);
	const dispose = () => db[Symbol.asyncDispose]();
	const first = keyedFixture(await db.open({ claims: false }), dispose);
	const second = keyedFixture(await db.open({ claims: false }), async () => {});
	return { first, second, db };
}

/** A Redis command as a store client sends it: the script's marker line (EVAL) or the command, and its key count. */
interface SentCommand {
	readonly marker: string;
	readonly keys: number;
}

/** Clients of one Redis key prefix: the fake (`url` undefined) or a server. */
interface RedisClients extends Clients {
	readonly prefix: string;
	/** A client of the prefix around the stores: reads and writes the stores do not make. */
	readonly raw: RedisSessionStorageClient;
	/** Every command the stores' clients sent, in order. */
	readonly sent: SentCommand[];
	/** Run before each command a store's client sends; a throw is that command's failure. */
	beforeSend: ((sent: SentCommand, args: readonly string[]) => Promise<void>) | undefined;
	/** A store opened now, with every key loaded: a new process's first operation. */
	another(): Promise<TreeFixture>;
}

async function redisClients(url: string | undefined, prefix = `omp-test:tree:${randomUUID()}:`): Promise<RedisClients> {
	const fake = url === undefined ? createFakeRedis() : undefined;
	const opened: RedisClient[] = [];
	const connect = (): RedisSessionStorageClient => {
		if (fake) return fake;
		const client = new RedisClient(url!);
		opened.push(client);
		return client;
	};
	const raw = connect();
	const sent: SentCommand[] = [];
	let beforeSend: RedisClients["beforeSend"];
	// A store's client: each command recorded, after `beforeSend`, then sent on its own connection.
	const recorded = (): RedisSessionStorageClient => {
		const client = connect();
		return new Proxy(client, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property !== "send") return typeof value === "function" ? value.bind(target) : value;
				return async (command: string, args: string[]) => {
					const marker = command === "EVAL" ? (args[0] ?? "").split("\n")[0]! : command;
					const entry = { marker, keys: command === "EVAL" ? Number(args[1]) : 0 };
					sent.push(entry);
					await beforeSend?.(entry, args);
					return target.send(command, args);
				};
			},
		});
	};
	const open = async () => {
		const storage = await RedisSessionStorage.create({ client: recorded(), prefix });
		await storage.refresh();
		return storage;
	};
	const dispose = async () => {
		__setRedisTreeFaultForTests(undefined);
		__setJournalNsHooksForTests(undefined);
		beforeSend = undefined;
		try {
			if (!fake) {
				const found = (await raw.send("KEYS", [`${prefix}*`])) as string[];
				if (found.length > 0) await raw.send("DEL", found);
			}
		} finally {
			for (const client of opened) client.close();
		}
	};
	return {
		prefix,
		raw,
		sent,
		get beforeSend() {
			return beforeSend;
		},
		set beforeSend(hook) {
			beforeSend = hook;
		},
		first: keyedFixture(await open(), dispose),
		second: keyedFixture(await open(), async () => {}),
		another: async () => keyedFixture(await open(), async () => {}),
	};
}

function adapterFor(fx: TreeFixture) {
	const adapter = adapterOf(fx.store);
	if (isRefusal(adapter)) throw new Error("the fixture's store has no adapter");
	return adapter;
}

const BACKENDS: KeyedBackend[] = [
	...LEASE_BACKENDS.map(({ adapter, url }) => ({
		name: adapter,
		kind: "sql" as const,
		enabled: url !== undefined,
		clients: () => sqlClients(adapter, url!),
	})),
	{ name: "fake Redis", kind: "redis", enabled: true, clients: () => redisClients(undefined) },
	{ name: "Redis", kind: "redis", enabled: REDIS_URL !== undefined, clients: () => redisClients(REDIS_URL) },
];

for (const backend of BACKENDS) {
	describe.skipIf(!backend.enabled)(`${backend.name} tree ledger`, () => {
		// SQL commits no child publication until C1e, so the settle row runs on Redis only.
		treeLedgerRows(backend.name, async () => (await backend.clients()).first, {
			publishes: backend.kind === "redis",
		});

		describe(`journal-ns keyed rows on ${backend.name}`, () => {
			it("two clients read one record (cold and warm), and a stale revision from either refuses", async () => {
				const { first, second } = await backend.clients();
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
				const { first, second } = await backend.clients();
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
				const { first } = await backend.clients();
				try {
					const plain = first.key("alias.jsonl");
					const padded = `${plain} `;
					const long = first.key(`${"x".repeat(520)}.jsonl`);
					const store = adapterFor(first);
					if (backend.name === "mysql") {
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

			it("a nested key's admission locks every enclosing tree row in key order and a sealed outer scope refuses it", async () => {
				const { first, second } = await backend.clients();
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
				const { first } = await backend.clients();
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

			it("a key holding a lone surrogate is refused: it has no UTF-8 spelling the store can keep", async () => {
				const { first } = await backend.clients();
				try {
					const key = first.key("lone-\ud800.jsonl");
					expect(adapterFor(first).canonicalKey(key)).toMatchObject({ kind: "unsupported", path: key });
					expect(adapterFor(first).canonicalKey(first.key("pair-\ud83d\ude00.jsonl"))).toBe(
						first.key("pair-\ud83d\ude00.jsonl"),
					);
				} finally {
					await first.remove();
				}
			});
		});
	});
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(url === undefined)(`journal-ns SQL rows on ${adapter}`, () => {
		it("commitJournalMutation on SQL is unsupported until the revision base lands", async () => {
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
	});
}

/** A capability value no scope admitted. */
function strayCapability(childKey: string): ProducerCapability {
	return { __brand: "ProducerCapability", producerId: "p0", capabilityId: "c0", childKey, scopes: [] };
}

/** The pending intents of the prefix, by operation ID. */
function intentsOf(clients: RedisClients): Promise<Record<string, string>> {
	return clients.raw.hgetall(`${clients.prefix}tree-intents`);
}

/** Whether `sent` is the mutation commit's script. */
function isCommitScript(sent: SentCommand): boolean {
	return sent.marker === "-- OMP_COMMIT_MUTATION";
}

/**
 * The pending-intent rows' setup: `<root>` and its nested `<child>` scope, both with trees, and the grandchild's
 * capability, admitted in both. Its revocation (a rebind to a sibling slot, which writes both scope records and both
 * child receipt keys in one script) stops at the fault seam's `step` and answers unknown.
 */
async function nestedRevocation(clients: RedisClients, step: string) {
	const { first } = clients;
	const rootKey = first.key("r.jsonl");
	await begin(first, rootKey, await first.put(rootKey, header("r")));
	const childKey = first.key("r", "c.jsonl");
	await begin(first, childKey, await first.put(childKey, header("c")));
	const grandchild = first.key("r", "c", "g.jsonl");
	const sibling = first.key("r", "c", "g2.jsonl");
	await first.put(sibling, header("g2"));
	const capability = await admitted(first.scopeOf(grandchild) as ManagedChild, "p1");
	const before = await revisions(first, [rootKey, childKey]);
	__setRedisTreeFaultForTests(step);
	const revoked = await rebindProducer(capability, first.scopeOf(sibling) as ManagedChild);
	__setRedisTreeFaultForTests(undefined);
	expect(revoked).toMatchObject({ kind: "unknown" });
	return { rootKey, childKey, grandchild, capability, before };
}

async function revisions(fx: TreeFixture, rootKeys: readonly string[]): Promise<number[]> {
	const found: number[] = [];
	for (const rootKey of rootKeys) found.push(bound(await resolveTreeBinding(fx.store, rootKey)).record.revision);
	return found;
}

const REDIS_STORES = [
	{ name: "fake Redis", url: undefined, enabled: true },
	{ name: "Redis", url: REDIS_URL, enabled: REDIS_URL !== undefined },
];

for (const { name, url, enabled } of REDIS_STORES) {
	describe.skipIf(!enabled)(`journal-ns Redis rows on ${name}`, () => {
		it("commitJournalMutation commits body, predecessor and receipt in one transaction and refuses a stale predecessor", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const key = first.key("s.jsonl");
				const fileKey = `${prefix}file:${key}`;
				const head = header("s");
				await first.put(key, head);
				const receipt = await commitJournalMutation(
					first.store,
					key,
					Buffer.from(record("a")),
					strayCapability(key),
				);
				if ("kind" in receipt) throw new Error(`not committed: ${JSON.stringify(receipt)}`);
				expect(receipt.predecessor.length).toBe(Buffer.byteLength(head));
				expect(receipt.committed.length).toBe(Buffer.byteLength(head + record("a")));
				expect(await raw.get(fileKey)).toBe(head + record("a"));
				expect(await readSettledFrontier(first.store, key)).toEqual({ kind: "settled", receipt });
				// Bytes appended around the store after the predecessor was read: the script refuses and writes nothing.
				clients.beforeSend = async sent => {
					if (!isCommitScript(sent)) return;
					clients.beforeSend = undefined;
					await raw.append(fileKey, record("around"));
				};
				const stale = await commitJournalMutation(first.store, key, Buffer.from(record("b")), strayCapability(key));
				expect(stale).toMatchObject({ kind: "changed", path: key });
				expect(await raw.get(fileKey)).toBe(head + record("a") + record("around"));
				expect(await readSettledFrontier(first.store, key)).toEqual({ kind: "settled", receipt });
			} finally {
				await clients.first.remove();
			}
		});

		it("a body written by another writer since the predecessor refuses", async () => {
			const clients = await redisClients(url);
			try {
				const { first, second, raw, prefix } = clients;
				const key = first.key("w.jsonl");
				const fileKey = `${prefix}file:${key}`;
				const head = header("w");
				await first.put(key, head);
				await second.storage.refresh?.();
				clients.beforeSend = async sent => {
					if (!isCommitScript(sent)) return;
					clients.beforeSend = undefined;
					await second.appendRaw(key, record("w2"));
				};
				const refused = await commitJournalMutation(
					first.store,
					key,
					Buffer.from(record("x")),
					strayCapability(key),
				);
				expect(refused).toMatchObject({ kind: "changed", path: key });
				expect(await raw.get(fileKey)).toBe(head + record("w2"));
				// The next mutation reads the new predecessor and commits after it.
				const next = await commitJournalMutation(first.store, key, Buffer.from(record("x")), strayCapability(key));
				if ("kind" in next) throw new Error(`not committed: ${JSON.stringify(next)}`);
				expect(next.predecessor.length).toBe(Buffer.byteLength(head + record("w2")));
				expect(await raw.get(fileKey)).toBe(head + record("w2") + record("x"));
			} finally {
				await clients.first.remove();
			}
		});

		it("commitJournalMutation for a managed child key without a current capability refuses in the same script, and the body is not written", async () => {
			const clients = await redisClients(url);
			try {
				const { first, second, raw, prefix } = clients;
				const rootKey = first.key("r.jsonl");
				await begin(first, rootKey, await first.put(rootKey, header("r")));
				const childKey = first.key("r", "c.jsonl");
				const fileKey = `${prefix}file:${childKey}`;
				const stray = await commitJournalMutation(
					first.store,
					childKey,
					Buffer.from(header("c")),
					strayCapability(childKey),
				);
				expect(stray).toMatchObject({ kind: "not-admitted", path: childKey });
				expect(await raw.get(fileKey)).toBeNull();
				// Another client revokes the capability after this client's check passed, before its script runs: the
				// script finds the chain changed, the check runs again on what holds now, and refuses.
				const sibling = first.key("r", "d.jsonl");
				await first.put(sibling, header("d"));
				await second.storage.refresh?.();
				const capability = await admitted(second.scopeOf(childKey) as ManagedChild, "p1");
				let rebound: unknown;
				clients.beforeSend = async sent => {
					if (!isCommitScript(sent)) return;
					clients.beforeSend = undefined;
					rebound = await rebindProducer(capability, second.scopeOf(sibling) as ManagedChild);
				};
				const refused = await commitJournalMutation(first.store, childKey, Buffer.from(header("c")), capability);
				expect(rebound).toMatchObject({ kind: "rebound" });
				expect(refused).toEqual({ kind: "not-admitted", path: childKey, reason: "revoked" });
				expect(await raw.get(fileKey)).toBeNull();
			} finally {
				await clients.first.remove();
			}
		});

		it("a capability revoked by another client fails the next commit", async () => {
			const clients = await redisClients(url);
			try {
				const { first, second, raw, prefix } = clients;
				const rootKey = first.key("r.jsonl");
				await begin(first, rootKey, await first.put(rootKey, header("r")));
				const childKey = first.key("r", "c.jsonl");
				const sibling = first.key("r", "d.jsonl");
				await first.put(sibling, header("d"));
				await second.storage.refresh?.();
				const capability = await admitted(second.scopeOf(childKey) as ManagedChild, "p1");
				const published = await commitJournalMutation(first.store, childKey, Buffer.from(header("c")), capability);
				expect((published as MutationReceipt).__brand).toBe("MutationReceipt");
				expect(await rebindProducer(capability, second.scopeOf(sibling) as ManagedChild)).toMatchObject({
					kind: "rebound",
				});
				const next = await commitJournalMutation(first.store, childKey, Buffer.from(record("x")), capability);
				expect(next).toEqual({ kind: "not-admitted", path: childKey, reason: "revoked" });
				expect(await raw.get(`${prefix}file:${childKey}`)).toBe(header("c"));
			} finally {
				await clients.first.remove();
			}
		});

		it("a revocation stopped right after its intent is rolled forward by the next operation, and the append refuses", async () => {
			const clients = await redisClients(url);
			try {
				const { childKey, grandchild, capability } = await nestedRevocation(clients, "after-intent");
				expect(Object.keys(await intentsOf(clients))).toHaveLength(1);
				const next = await clients.another();
				const result = await commitJournalMutation(next.store, grandchild, Buffer.from(header("g")), capability);
				expect(result).toEqual({ kind: "not-admitted", path: grandchild, reason: "revoked" });
				expect(await clients.raw.get(`${clients.prefix}file:${grandchild}`)).toBeNull();
				const cold = await clients.another();
				const producers = bound(await resolveTreeBinding(cold.store, childKey)).record.producers;
				expect(producers.find(producer => producer.childKey === grandchild)?.state).toBe("revoked");
				expect(await intentsOf(clients)).toEqual({});
			} finally {
				await clients.first.remove();
			}
		});

		it("a revocation stopped after its first scope update is rolled forward by the next operation, and the append refuses", async () => {
			const clients = await redisClients(url);
			try {
				const { childKey, grandchild, capability } = await nestedRevocation(clients, "after-first-update");
				const next = await clients.another();
				const result = await commitJournalMutation(next.store, grandchild, Buffer.from(header("g")), capability);
				expect(result).toEqual({ kind: "not-admitted", path: grandchild, reason: "revoked" });
				expect(await clients.raw.get(`${clients.prefix}file:${grandchild}`)).toBeNull();
				const producers = bound(await resolveTreeBinding(next.store, childKey)).record.producers;
				expect(producers.find(producer => producer.childKey === grandchild)?.state).toBe("revoked");
				expect(await intentsOf(clients)).toEqual({});
			} finally {
				await clients.first.remove();
			}
		});

		it("a revocation stopped before deleting its intent is rolled forward without changing a record again", async () => {
			const clients = await redisClients(url);
			try {
				const { rootKey, childKey, grandchild, capability, before } = await nestedRevocation(
					clients,
					"after-updates",
				);
				const next = await clients.another();
				const result = await commitJournalMutation(next.store, grandchild, Buffer.from(header("g")), capability);
				expect(result).toEqual({ kind: "not-admitted", path: grandchild, reason: "revoked" });
				expect(await revisions(next, [rootKey, childKey])).toEqual(before.map(revision => revision + 1));
				expect(await intentsOf(clients)).toEqual({});
			} finally {
				await clients.first.remove();
			}
		});

		it("a revocation stopped before its intent changes nothing, and the append succeeds", async () => {
			const clients = await redisClients(url);
			try {
				const { rootKey, childKey, grandchild, capability, before } = await nestedRevocation(
					clients,
					"before-intent",
				);
				expect(await intentsOf(clients)).toEqual({});
				const next = await clients.another();
				const result = await commitJournalMutation(next.store, grandchild, Buffer.from(header("g")), capability);
				expect((result as MutationReceipt).__brand).toBe("MutationReceipt");
				expect(await clients.raw.get(`${clients.prefix}file:${grandchild}`)).toBe(header("g"));
				expect(await revisions(next, [rootKey, childKey])).toEqual(before);
			} finally {
				await clients.first.remove();
			}
		});

		it("a read-only script rolls a listed intent forward before it answers", async () => {
			const clients = await redisClients(url);
			try {
				const { rootKey, grandchild, before } = await nestedRevocation(clients, "after-intent");
				const next = await clients.another();
				const rootRecord = bound(await resolveTreeBinding(next.store, rootKey)).record;
				expect(rootRecord.revision).toBe(before[0]! + 1);
				expect(rootRecord.producers.find(producer => producer.childKey === grandchild)?.state).toBe("revoked");
				expect(await intentsOf(clients)).toEqual({});
			} finally {
				await clients.first.remove();
			}
		});

		it("a pending intent naming an undeclared key is discovered, then declared", async () => {
			const clients = await redisClients(url);
			try {
				const { childKey } = await nestedRevocation(clients, "after-intent");
				const next = await clients.another();
				clients.sent.length = 0;
				bound(await resolveTreeBinding(next.store, childKey));
				// The first script declares only `<child>`'s record and writes nothing; the second declares every key
				// the intent names and rolls it forward.
				const scripts = clients.sent.filter(sent => sent.marker === "-- OMP_TREE_CAS");
				expect(scripts.map(sent => sent.keys).slice(0, 2)).toEqual([2, 5]);
				expect(await intentsOf(clients)).toEqual({});
			} finally {
				await clients.first.remove();
			}
		});

		it("a discovery that keeps changing answers busy after TREE_REPEATS", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const rootKey = first.key("r.jsonl");
				const binding = await begin(first, rootKey, await first.put(rootKey, header("r")));
				let ghost = 0;
				// Before each script, another pending intent names the record and a key no script declared yet.
				clients.beforeSend = async sent => {
					if (sent.marker !== "-- OMP_TREE_CAS") return;
					ghost++;
					const writes = [
						{ op: "set", key: `${prefix}tree:${rootKey}`, value: "{}" },
						{ op: "set", key: `${prefix}tree:ghost-${ghost}`, value: "{}" },
					];
					await raw.send("HSET", [`${prefix}tree-intents`, `ghost-${ghost}`, JSON.stringify(writes)]);
				};
				// The store answers busy; resolveTreeBinding reports that as unknown.
				expect(await adapterFor(first).readTree(rootKey)).toEqual({ kind: "busy", path: rootKey });
				clients.beforeSend = undefined;
				expect(ghost).toBe(3);
				await raw.send("DEL", [`${prefix}tree-intents`]);
				expect(bound(await resolveTreeBinding(first.store, rootKey)).record).toEqual(binding.record);
			} finally {
				await clients.first.remove();
			}
		});

		it("a refused declaration answers unknown and writes nothing", async () => {
			const clients = await redisClients(url);
			try {
				const { first } = clients;
				const rootKey = first.key("r.jsonl");
				const binding = await begin(first, rootKey, await first.put(rootKey, header("r")));
				const scope = first.scopeOf(first.key("r", "c.jsonl")) as ManagedChild;
				clients.beforeSend = async sent => {
					if (sent.marker === "-- OMP_TREE_CAS" && sent.keys > 2) {
						throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
					}
				};
				expect(await admitProducer(scope, { producerId: "p1" })).toMatchObject({ kind: "unknown" });
				clients.beforeSend = undefined;
				expect(bound(await resolveTreeBinding(first.store, rootKey)).record).toEqual(binding.record);
				expect(await intentsOf(clients)).toEqual({});
			} finally {
				await clients.first.remove();
			}
		});

		it("a deployment that cannot guard the keys together reports unknown", async () => {
			const clients = await redisClients(url);
			try {
				const { first } = clients;
				const rootKey = first.key("r.jsonl");
				await first.put(rootKey, header("r"));
				clients.beforeSend = async sent => {
					if (sent.marker.startsWith("-- OMP_TREE")) throw new Error("ERR unknown command 'EVAL'");
				};
				expect(await resolveTreeBinding(first.store, rootKey)).toMatchObject({ kind: "unknown" });
			} finally {
				await clients.first.remove();
			}
		});

		it("a script error after a partial write leaves pending, not paid", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const { rootKey } = await owed(first);
				const targetKey = first.key("root", "t.jsonl");
				const admission = await admitted(first.scopeOf(targetKey) as ManagedChild, "p1");
				const binding = bound(await resolveTreeBinding(first.store, rootKey));
				// The script fails after the body's append, before the tree write and the settled receipt.
				__setRedisTreeFaultForTests("after-body");
				const placed = await placeOrPay(binding, "ob1", { kind: "publish", targetKey, admission });
				__setRedisTreeFaultForTests(undefined);
				expect(placed).toMatchObject({ kind: "unknown" });
				expect(await raw.get(`${prefix}file:${targetKey}`)).not.toBeNull();
				expect(await readSettledFrontier(first.store, targetKey)).toMatchObject({ kind: "pending" });
				const ob = bound(await resolveTreeBinding(first.store, rootKey)).record.obligations.find(
					candidate => candidate.obligationId === "ob1",
				);
				expect(ob?.status).not.toBe("paid");
				expect(ob?.producerId).toBeUndefined();
			} finally {
				await clients.first.remove();
			}
		});

		it("existing body keys keep their names", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const key = first.key("legacy.jsonl");
				const fileKey = `${prefix}file:${key}`;
				// A journal the base layout wrote, at the key it always had.
				await raw.set(fileKey, header("legacy"));
				const next = await clients.another();
				expect(await next.read(key)).toBe(header("legacy"));
				const receipt = await commitJournalMutation(
					next.store,
					key,
					Buffer.from(record("x")),
					strayCapability(key),
				);
				expect((receipt as MutationReceipt).__brand).toBe("MutationReceipt");
				expect(await raw.get(fileKey)).toBe(header("legacy") + record("x"));
				expect(await next.read(key)).toBe(header("legacy") + record("x"));
			} finally {
				await clients.first.remove();
			}
		});
	});
}

/** The hash slot of `key` on the cluster `raw` is a client of. */
function slotOf(raw: RedisSessionStorageClient, key: string): Promise<unknown> {
	return raw.send("CLUSTER", ["KEYSLOT", key]);
}

// Design I and the build plan's key declaration: on a cluster a store serves only a prefix whose keys share one hash
// slot (a hash tag); a declaration the cluster refuses before running it (CROSSSLOT) answers unknown, nothing written.
describe.skipIf(REDIS_CLUSTER_URL === undefined)("journal-ns Redis rows on Redis Cluster", () => {
	it("a declaration the cluster refuses (an intent names a key in another slot) answers unknown, writes nothing", async () => {
		const clients = await redisClients(REDIS_CLUSTER_URL, `omp-test:{tree:${randomUUID()}}:`);
		const foreign = `omp-test:foreign:${randomUUID()}`;
		try {
			const { first, raw, prefix } = clients;
			const rootKey = first.key("r.jsonl");
			await begin(first, rootKey, await first.put(rootKey, header("r")));
			const recordKey = `${prefix}tree:${rootKey}`;
			const stored = await raw.get(recordKey);
			// A pending intent that writes the record as it is and a key outside the store's hash tag.
			const writes = [
				{ op: "set", key: recordKey, value: stored },
				{ op: "set", key: foreign, value: "x" },
			];
			await raw.send("HSET", [`${prefix}tree-intents`, "foreign", JSON.stringify(writes)]);
			const scope = first.scopeOf(first.key("r", "c.jsonl")) as ManagedChild;
			const admission = await admitProducer(scope, { producerId: "p1" });
			expect(admission).toMatchObject({ kind: "unknown", reason: expect.stringContaining("CROSSSLOT") });
			expect(await raw.get(foreign)).toBeNull();
			expect(await raw.get(recordKey)).toBe(stored);
			expect(Object.keys(await intentsOf(clients))).toEqual(["foreign"]);
			expect(await slotOf(raw, foreign)).not.toEqual(await slotOf(raw, recordKey));
		} finally {
			await clients.raw.send("DEL", [foreign]);
			await clients.first.remove();
		}
	});

	it("a store whose prefix is hash-tagged commits a tree change: its keys share one slot", async () => {
		const clients = await redisClients(REDIS_CLUSTER_URL, `omp-test:{tree:${randomUUID()}}:`);
		try {
			const { first, raw, prefix } = clients;
			const rootKey = first.key("r.jsonl");
			const next = freshRecord(rootKey, "inc-r");
			const result = await adapterFor(first).commit({
				operationId: "insert",
				trees: [{ rootKey, expected: 0, next }],
			});
			expect(result).toBe("committed");
			expect(await adapterFor(first).readTree(rootKey)).toMatchObject({ treeId: next.treeId });
			expect(await slotOf(raw, `${prefix}tree-intents`)).toEqual(await slotOf(raw, `${prefix}tree:${rootKey}`));
		} finally {
			await clients.first.remove();
		}
	});
});
