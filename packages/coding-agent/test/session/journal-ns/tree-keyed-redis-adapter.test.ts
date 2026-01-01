/**
 * The tree ledger's Redis adapter (build plan Task 12) and `IndexedSessionStorage.commitJournalMutation`, on the fake
 * Redis and on a Redis server: records naming a lone surrogate stay readable, a failed queued write is an answer, the
 * predecessor generation and the capability state are checked in the commit script, path-index keys stay exact, and
 * keys keep their exact spelling.
 */
import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { RedisClient } from "bun";
import {
	admitProducer,
	commitJournalMutation,
	type MutationReceipt,
	type ProducerCapability,
	readTreeScope,
	resolveTreeBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import type { IndexedSessionStorage } from "../../../src/session/indexed-session-storage";
import {
	__setRedisTreeFaultForTests,
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "../../../src/session/redis-session-storage";
import { createFakeRedis } from "../../helpers/fake-redis";
import { header, keyedFixture, type ManagedChild, record, type TreeFixture } from "../../helpers/journal-ns-tree";
import { admitted, begin, bound } from "../../helpers/journal-ns-tree-rows";

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

interface SentCommand {
	readonly marker: string;
	readonly keys: number;
}

interface RedisClients {
	readonly first: TreeFixture;
	readonly second: TreeFixture;
	readonly prefix: string;
	readonly raw: RedisSessionStorageClient;
	beforeSend: ((sent: SentCommand, args: readonly string[]) => Promise<void>) | undefined;
	/** A store on another prefix of the same server (or fake). */
	otherPrefix(prefix: string): Promise<TreeFixture>;
}

async function redisClients(url: string | undefined, options: { indexed?: boolean } = {}): Promise<RedisClients> {
	const prefix = `omp-test:tree:${randomUUID()}:`;
	const fake = url === undefined ? createFakeRedis() : undefined;
	const opened: RedisClient[] = [];
	const prefixes = [prefix];
	const connect = (): RedisSessionStorageClient => {
		if (fake) return fake;
		const client = new RedisClient(url!);
		opened.push(client);
		return client;
	};
	const raw = connect();
	if (options.indexed) await RedisSessionStorage.enablePathIndex({ client: raw, prefix });
	let beforeSend: RedisClients["beforeSend"];
	const recorded = (): RedisSessionStorageClient => {
		const client = connect();
		return new Proxy(client, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property !== "send") return typeof value === "function" ? value.bind(target) : value;
				return async (command: string, args: string[]) => {
					const marker = command === "EVAL" ? (args[0] ?? "").split("\n")[0]! : command;
					await beforeSend?.({ marker, keys: command === "EVAL" ? Number(args[1]) : 0 }, args);
					return target.send(command, args);
				};
			},
		});
	};
	const open = async (onPrefix = prefix) => {
		const storage = await RedisSessionStorage.create({ client: recorded(), prefix: onPrefix });
		await storage.refresh();
		return storage;
	};
	const dispose = async () => {
		__setRedisTreeFaultForTests(undefined);
		__setJournalNsHooksForTests(undefined);
		beforeSend = undefined;
		try {
			if (!fake) {
				for (const each of prefixes) {
					const found = (await raw.send("KEYS", [`${each}*`])) as string[];
					if (found.length > 0) await raw.send("DEL", found);
				}
			}
		} finally {
			for (const client of opened) client.close();
		}
	};
	return {
		prefix,
		raw,
		get beforeSend() {
			return beforeSend;
		},
		set beforeSend(hook) {
			beforeSend = hook;
		},
		first: keyedFixture(await open(), dispose),
		second: keyedFixture(await open(), async () => {}),
		otherPrefix: async other => {
			prefixes.push(other);
			return keyedFixture(await open(other), async () => {});
		},
	};
}

function strayCapability(childKey: string): ProducerCapability {
	return { __brand: "ProducerCapability", producerId: "p0", capabilityId: "c0", childKey, scopes: [] };
}

function isCommitScript(sent: SentCommand): boolean {
	return sent.marker === "-- OMP_COMMIT_MUTATION";
}

/** What a promise did: its value, or the text of what it threw. */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; threw?: string }> {
	try {
		return { value: await promise };
	} catch (error) {
		return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
	}
}

/** The path index of `prefix` names exactly its file keys, each with its byte length (redis-session-path-index.test.ts). */
async function pathIndexState(raw: RedisSessionStorageClient, prefix: string) {
	// The fake has no KEYS command; its string map is the same set.
	const fakeStrings = "strings" in raw && raw.strings instanceof Map ? raw.strings : undefined;
	const keys = fakeStrings
		? [...fakeStrings.keys()].filter(
				(key): key is string => typeof key === "string" && key.startsWith(`${prefix}file:`),
			)
		: ((await raw.send("KEYS", [`${prefix}file:*`])) as string[]);
	const files: Record<string, number> = {};
	for (const key of keys) files[key.slice(`${prefix}file:`.length)] = await raw.strlen(key);
	const paths = ((await raw.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[]).sort();
	const sizes = Object.fromEntries(
		Object.entries(await raw.hgetall(`${prefix}sizes`)).map(([path, size]) => [path, Number(size)]),
	);
	return { mark: await raw.get(`${prefix}path-index`), files, paths, sizes };
}

const REDIS_STORES = [
	{ name: "fake Redis", url: undefined, enabled: true },
	{ name: "Redis", url: REDIS_URL, enabled: REDIS_URL !== undefined },
];

for (const { name, url, enabled } of REDIS_STORES) {
	describe.skipIf(!enabled)(`journal-ns Redis adapter on ${name}`, () => {
		// P1. JSON.stringify writes a lone surrogate as an escape (`\ud800`); the Lua scripts decode each tree record
		// with cjson (`stale_against`), which refuses that escape. The row admits one producer whose ID holds one, then a
		// second producer, whose script decodes the record the first wrote, and reads the root's record back. Sibling:
		// the same with a plain producer ID.
		for (const producerId of ["p-plain", "p\uD800"]) {
			it(`a tree record that names producer ${JSON.stringify(producerId)} stays readable`, async () => {
				const clients = await redisClients(url);
				try {
					const { first } = clients;
					const rootKey = first.key("r.jsonl");
					await begin(first, rootKey, await first.put(rootKey, header("r")));
					const childKey = first.key("r", "c.jsonl");
					const admission = await admitProducer(first.scopeOf(childKey) as ManagedChild, { producerId });
					expect(admission.kind).toBe("admitted");
					const secondKey = first.key("r", "d.jsonl");
					const second = await admitProducer(first.scopeOf(secondKey) as ManagedChild, { producerId: "p-second" });
					expect(second.kind).toBe("admitted");
					const after = await resolveTreeBinding(first.store, rootKey);
					expect("kind" in after ? JSON.stringify(after) : "bound").toBe("bound");
					const producers = bound(after).record.producers;
					expect(producers.map(producer => producer.producerId).sort()).toEqual([producerId, "p-second"].sort());
				} finally {
					await clients.first.remove();
				}
			});
		}

		// P3. A backend write queued on the path fails while the mutation waits for its turn. D.11: the mutation answers
		// a refusal or unknown and writes nothing; it does not reject.
		it("a queued write on the path that fails makes the mutation answer, not throw, and write nothing", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const key = first.key("q.jsonl");
				const head = header("q");
				await first.put(key, head);
				const { promise: gate, resolve: release } = Promise.withResolvers<void>();
				clients.beforeSend = async sent => {
					if (sent.marker !== "-- OMP_APPEND") return;
					await gate;
					throw new Error("ERR injected: the queued append failed");
				};
				// Released just before the mutation takes its turn on the path, while the queued append is still in flight.
				__setJournalNsHooksForTests({
					treeStep: step => {
						if (step === "admission-checked") release();
					},
				});
				const writer = (first.storage as IndexedSessionStorage).openWriter(key);
				writer.appendSync!(record("queued"));
				const outcome = await settle(
					commitJournalMutation(first.store, key, Buffer.from(record("x")), strayCapability(key)),
				);
				__setJournalNsHooksForTests(undefined);
				clients.beforeSend = undefined;
				try {
					await writer.close();
				} catch {
					// the writer holds the injected failure
				}
				expect(outcome.threw).toBeUndefined();
				expect(outcome.value).toMatchObject({ kind: expect.stringMatching(/^(unknown|changed|busy)$/) });
				expect(await raw.get(`${prefix}file:${key}`)).toBe(head);
			} finally {
				await clients.first.remove();
			}
		});

		// P12 (control of P3). The mutation commits after every write queued on the path: its predecessor holds the
		// queued line, and the local index takes the committed size. A refused mutation leaves the index as it was.
		it("the mutation commits after the queued writes, and the local index takes the committed size", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const storage = first.storage as IndexedSessionStorage;
				const key = first.key("o.jsonl");
				const fileKey = `${prefix}file:${key}`;
				const head = header("o");
				await first.put(key, head);
				const writer = storage.openWriter(key);
				writer.appendSync!(record("queued"));
				const receipt = await commitJournalMutation(
					first.store,
					key,
					Buffer.from(record("x")),
					strayCapability(key),
				);
				await writer.close();
				if ("kind" in receipt) throw new Error(`not committed: ${JSON.stringify(receipt)}`);
				expect(receipt.predecessor.length).toBe(Buffer.byteLength(head + record("queued")));
				expect(await raw.get(fileKey)).toBe(head + record("queued") + record("x"));
				expect(storage.statSync(key).size).toBe(Buffer.byteLength(head + record("queued") + record("x")));
				// Refused: bytes appended around the store after the predecessor was read.
				const before = storage.statSync(key).size;
				clients.beforeSend = async sent => {
					if (!isCommitScript(sent)) return;
					clients.beforeSend = undefined;
					await raw.append(fileKey, record("around"));
				};
				const refused = await commitJournalMutation(
					first.store,
					key,
					Buffer.from(record("y")),
					strayCapability(key),
				);
				expect(refused).toMatchObject({ kind: "changed" });
				expect(storage.statSync(key).size).toBe(before);
			} finally {
				await clients.first.remove();
			}
		});

		// P14. OMP_COMMIT_MUTATION runs the APPEND body inside its own script. On a prefix whose path index is enabled,
		// a mutation that creates a managed child, one that appends to it, and one refused keep the index's set and
		// sizes equal to the file keys and their lengths.
		it("mutations on a prefix with the path index enabled keep the path set and the sizes exact", async () => {
			const clients = await redisClients(url, { indexed: true });
			try {
				const { first, raw, prefix } = clients;
				const rootKey = first.key("r.jsonl");
				await begin(first, rootKey, await first.put(rootKey, header("r")));
				const childKey = first.key("r", "c.jsonl");
				const capability = await admitted(first.scopeOf(childKey) as ManagedChild, "p1");
				const published = await commitJournalMutation(first.store, childKey, Buffer.from(header("c")), capability);
				const appended = await commitJournalMutation(first.store, childKey, Buffer.from(record("x")), capability);
				clients.beforeSend = async sent => {
					if (!isCommitScript(sent)) return;
					clients.beforeSend = undefined;
					await raw.append(`${prefix}file:${childKey}`, record("around"));
				};
				const refused = await commitJournalMutation(first.store, childKey, Buffer.from(record("y")), capability);
				const state = await pathIndexState(raw, prefix);
				expect((published as MutationReceipt).__brand).toBe("MutationReceipt");
				expect((appended as MutationReceipt).__brand).toBe("MutationReceipt");
				expect(refused).toMatchObject({ kind: "changed" });
				expect(state.mark).not.toBeNull();
				expect(Object.keys(state.files).length).toBeGreaterThan(1);
				expect(state.paths).toEqual(Object.keys(state.files).sort());
				// The append around the store is not the index's to see; every other length must match.
				const { [childKey]: aroundSize, ...others } = state.sizes;
				const { [childKey]: childLength, ...otherFiles } = state.files;
				expect(others).toEqual(otherFiles);
				expect(aroundSize).toBe(childLength! - Buffer.byteLength(record("around")));
			} finally {
				await clients.first.remove();
			}
		});

		// P5. Another writer rewrites the body to bytes of the same length between the predecessor read and the
		// script: only the write generation tells them apart. The script refuses and appends nothing.
		it("a same-length rewrite between the predecessor read and the script refuses, and appends nothing", async () => {
			const clients = await redisClients(url);
			try {
				const { first, second, raw, prefix } = clients;
				const key = first.key("w.jsonl");
				const fileKey = `${prefix}file:${key}`;
				const head = header("w");
				const other = header("v");
				expect(Buffer.byteLength(other)).toBe(Buffer.byteLength(head));
				await first.put(key, head);
				await second.storage.refresh?.();
				clients.beforeSend = async sent => {
					if (!isCommitScript(sent)) return;
					clients.beforeSend = undefined;
					await second.storage.writeText(key, other);
				};
				const refused = await commitJournalMutation(
					first.store,
					key,
					Buffer.from(record("x")),
					strayCapability(key),
				);
				expect(await raw.get(fileKey)).toBe(other);
				expect(refused).toMatchObject({ kind: "changed", path: key });
			} finally {
				await clients.first.remove();
			}
		});

		// P6. Only the child slot's capability state changes between the L1 check and the script (the chain records do
		// not): the script finds it changed, the check runs again on the revoked state, and refuses.
		it("a capability state changed alone between the check and the script refuses, and appends nothing", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const rootKey = first.key("r.jsonl");
				await begin(first, rootKey, await first.put(rootKey, header("r")));
				const childKey = first.key("r", "c.jsonl");
				const fileKey = `${prefix}file:${childKey}`;
				const capability = await admitted(first.scopeOf(childKey) as ManagedChild, "p1");
				const published = await commitJournalMutation(first.store, childKey, Buffer.from(header("c")), capability);
				expect((published as MutationReceipt).__brand).toBe("MutationReceipt");
				const revoked = JSON.stringify({
					producerId: "p1",
					capabilityId: capability.capabilityId,
					state: "revoked",
				});
				clients.beforeSend = async sent => {
					if (!isCommitScript(sent)) return;
					clients.beforeSend = undefined;
					await raw.send("HSET", [`${prefix}receipt:${childKey}`, "capability", revoked]);
				};
				const next = await commitJournalMutation(first.store, childKey, Buffer.from(record("x")), capability);
				expect(await raw.get(fileKey)).toBe(header("c"));
				expect(next).toEqual({ kind: "not-admitted", path: childKey, reason: "revoked" });
			} finally {
				await clients.first.remove();
			}
		});

		// Keys with glob and hash-tag characters stay exact keys: admission, commit and the scoped listing.
		it("keys with glob and hash-tag characters keep their exact spelling", async () => {
			const clients = await redisClients(url);
			try {
				const { first, raw, prefix } = clients;
				const rootKey = first.key("g[*?]{t}.jsonl");
				const binding = await begin(first, rootKey, await first.put(rootKey, header("g")));
				const decoy = first.key("gx", "d.jsonl");
				await first.put(decoy, header("d"));
				const childKey = first.key("g[*?]{t}", "c.jsonl");
				const capability = await admitted(first.scopeOf(childKey) as ManagedChild, "p1");
				const published = await commitJournalMutation(first.store, childKey, Buffer.from(header("c")), capability);
				expect((published as MutationReceipt).__brand).toBe("MutationReceipt");
				expect(await raw.get(`${prefix}file:${childKey}`)).toBe(header("c"));
				const scope = await readTreeScope(bound(await resolveTreeBinding(first.store, rootKey)), {
					dirs: [first.key("g[*?]{t}")],
				});
				if (scope.kind !== "certified") throw new Error(`not certified: ${JSON.stringify(scope)}`);
				expect(scope.members.map(member => member.key)).toEqual([childKey]);
				expect(binding.rootKey).toBe(rootKey);
			} finally {
				await clients.first.remove();
			}
		});

		// Another prefix of the same server is another namespace: it reads no record of this one.
		it("a store on another prefix reads no record of this prefix", async () => {
			const clients = await redisClients(url);
			try {
				const { first } = clients;
				const rootKey = first.key("r.jsonl");
				await begin(first, rootKey, await first.put(rootKey, header("r")));
				const other = await clients.otherPrefix(`${clients.prefix}x:`);
				const elsewhere = await resolveTreeBinding(other.store, rootKey);
				expect("record" in elsewhere).toBe(false);
				expect(bound(await resolveTreeBinding(first.store, rootKey)).rootKey).toBe(rootKey);
			} finally {
				await clients.first.remove();
			}
		});
	});
}
