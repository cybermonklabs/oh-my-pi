/**
 * C1.1 on the keyed and memory stores: a capture reservation is as durable as the store (SQL: a row of `<t>_capt`;
 * Redis: a field of the generation hash; memory: the process), and each operation of the store that ends the source's
 * bytes (an unlink, the session delete, a rename from or onto it, a rewrite, a title edit) refuses while the
 * reservation is live, from any client, in the same step as its change. A reservation whose store stopped renewing it
 * holds nothing once it expired, and a reservation the source check refuses is released.
 */
import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { RedisClient } from "bun";
import { proofOfBytes, reserveCapture, retainFrontier } from "../../../src/session/journal-ns";
import { RedisSessionStorage, type RedisSessionStorageClient } from "../../../src/session/redis-session-storage";
import { MemorySessionStorage } from "../../../src/session/session-storage";
import type { SqlSessionStorageClient } from "../../../src/session/sql-session-storage";
import { createFakeRedis } from "../../helpers/fake-redis";
import { header, keyedFixture, memoryFixture, type TreeFixture } from "../../helpers/journal-ns-tree";
import { LEASE_BACKENDS, openLeaseDb } from "../sql-session-lease-fixture";

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
/** The reserving store's lease in the expiry rows: it renews every 300 ms and lapses 1.5 s after its last renewal. */
const SHORT_LEASE = { expiryMs: 1500, heartbeatMs: 300 };

interface Stores {
	/** The store that reserves, on its own connection, with {@link SHORT_LEASE}. */
	readonly reserver: TreeFixture;
	/** Another client of the same store (memory: the same map, the only client a process-local store has). */
	readonly other: TreeFixture;
	/** Cut the reserver's connection: every later command of it fails, as a killed process's would. */
	cut(): void;
	dispose(): Promise<void>;
}

/** `target` with every method failing once `state.cut` is set; a reserved connection it hands out does too. */
function cuttable<T extends object>(target: T, state: { cut: boolean }): T {
	return new Proxy(target, {
		get(object, property) {
			const value = Reflect.get(object, property, object);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				if (state.cut) return Promise.reject(new Error("the reserving store's connection is gone"));
				const result = value.apply(object, args);
				if (property === "reserve" && result instanceof Promise) {
					return result.then(connection => cuttable(connection as object, state));
				}
				return result;
			};
		},
	});
}

async function memoryStores(): Promise<Stores> {
	const fx = memoryFixture(new MemorySessionStorage());
	return { reserver: fx, other: fx, cut: () => {}, dispose: () => fx.remove() };
}

async function redisStores(url: string | undefined): Promise<Stores> {
	const prefix = `omp-test:capture:${randomUUID()}:`;
	const fake = url === undefined ? createFakeRedis() : undefined;
	const opened: RedisClient[] = [];
	const connect = (): RedisSessionStorageClient => {
		if (fake) return fake;
		const client = new RedisClient(url!);
		opened.push(client);
		return client;
	};
	const raw = connect();
	const state = { cut: false };
	const reserving = await RedisSessionStorage.create({
		client: cuttable(connect(), state),
		prefix,
		captureLease: SHORT_LEASE,
	});
	await reserving.refresh();
	const other = await RedisSessionStorage.create({ client: connect(), prefix });
	await other.refresh();
	const dispose = async () => {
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
		reserver: keyedFixture(reserving, dispose),
		other: keyedFixture(other, async () => {}),
		cut: () => {
			state.cut = true;
		},
		dispose,
	};
}

async function sqlStores(adapter: (typeof LEASE_BACKENDS)[number]["adapter"], url: string): Promise<Stores> {
	const db = await openLeaseDb(adapter, url);
	const state = { cut: false };
	const reserving = await db.open({
		claims: false,
		lease: SHORT_LEASE,
		wrap: (client: SqlSessionStorageClient) => cuttable(client, state),
	});
	const other = await db.open({ claims: false });
	const dispose = () => db[Symbol.asyncDispose]();
	return {
		reserver: keyedFixture(reserving, dispose),
		other: keyedFixture(other, async () => {}),
		cut: () => {
			state.cut = true;
		},
		dispose,
	};
}

const STORES: ReadonlyArray<{
	readonly name: string;
	readonly enabled: boolean;
	readonly keyed: boolean;
	readonly open: () => Promise<Stores>;
}> = [
	{ name: "memory", enabled: true, keyed: false, open: memoryStores },
	{ name: "fake Redis", enabled: true, keyed: true, open: () => redisStores(undefined) },
	{ name: "Redis", enabled: REDIS_URL !== undefined, keyed: true, open: () => redisStores(REDIS_URL) },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({
		name: adapter,
		enabled: url !== undefined,
		keyed: true,
		open: () => sqlStores(adapter, url!),
	})),
];

/** What `run` did: "done", or the name of the error it threw (synchronously or not). */
async function outcome(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
		return "done";
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

/** The keyed store's view of every row, as another client may have changed them since it loaded. */
async function refreshed(fx: TreeFixture): Promise<void> {
	await fx.storage.refresh?.();
}

async function* once(text: string) {
	yield Buffer.from(text);
}

async function reserved(fx: TreeFixture, key: string, text: string) {
	const incarnation = await fx.put(key, text);
	const reservation = await reserveCapture(fx.store, { key, incarnation, version: proofOfBytes(Buffer.from(text)) });
	if (!("__brand" in reservation)) throw new Error(`not reserved: ${JSON.stringify(reservation)}`);
	return reservation;
}

const REFUSED = "SessionCaptureReservedError";

for (const { name, enabled, keyed, open } of STORES) {
	describe.skipIf(!enabled)(`journal-ns capture reservations on ${name}`, () => {
		it("a live reservation refuses every operation that ends its source, from any client", async () => {
			const stores = await open();
			try {
				const { reserver, other } = stores;
				const key = reserver.key("s.jsonl");
				const text = header("s");
				const reservation = await reserved(reserver, key, text);
				const neighbour = reserver.key("n.jsonl");
				await reserver.put(neighbour, header("n"));
				await refreshed(other);
				const storage = other.storage;
				const update = { title: "renamed", updatedAt: new Date().toISOString() };
				const ends: Record<string, () => Promise<unknown>> = {
					unlink: () => storage.unlink(key),
					"rename from it": () => storage.rename(key, reserver.key("moved.jsonl")),
					"rename onto it": () => storage.rename(neighbour, key),
					rewrite: () => storage.writeText(key, header("other")),
					"title edit": () => storage.updateSessionTitle(key, update),
					// Memory's session delete removes nothing (its artifacts live nowhere).
					...(keyed ? { "session delete": () => storage.deleteSessionWithArtifacts(key) } : {}),
				};
				const answers: Record<string, string> = {};
				for (const [operation, end] of Object.entries(ends)) answers[operation] = await outcome(end);
				expect(answers).toEqual(Object.fromEntries(Object.keys(ends).map(operation => [operation, REFUSED])));
				await refreshed(other);
				expect(await other.read(key)).toBe(text);
				expect(await other.read(neighbour)).toBe(header("n"));
				// Control: once the capture is retained, the reservation is released and the delete proceeds.
				const ref = await retainFrontier(reservation, once(text));
				expect("objectId" in ref ? "retained" : JSON.stringify(ref)).toBe("retained");
				await refreshed(other);
				expect(await outcome(() => storage.unlink(key))).toBe("done");
				expect(await other.read(key)).toBeUndefined();
			} finally {
				await stores.dispose();
			}
		});

		it("a reservation whose version the source does not hold answers changed and holds nothing", async () => {
			const stores = await open();
			try {
				const { reserver, other } = stores;
				const key = reserver.key("w.jsonl");
				const incarnation = await reserver.put(key, header("w"));
				const refused = await reserveCapture(reserver.store, {
					key,
					incarnation,
					version: proofOfBytes(Buffer.from(header("another"))),
				});
				expect(refused).toMatchObject({ kind: "changed" });
				await refreshed(other);
				expect(await outcome(() => other.storage.unlink(key))).toBe("done");
			} finally {
				await stores.dispose();
			}
		});

		it.skipIf(!keyed)(
			"a reservation lives while its store renews it, and a stopped store's expires: the delete then proceeds",
			async () => {
				const stores = await open();
				try {
					const { reserver, other } = stores;
					const key = reserver.key("d.jsonl");
					const text = header("d");
					await reserved(reserver, key, text);
					await refreshed(other);
					// Real waits: the expiry is on the database's or the Redis server's clock, which no fake timer moves.
					// Twice the expiry: only the renewals keep the reservation live.
					await Bun.sleep(2 * SHORT_LEASE.expiryMs);
					expect(await outcome(() => other.storage.unlink(key))).toBe(REFUSED);
					stores.cut();
					// The delete is refused until the last renewal's expiry passes, then proceeds.
					const deadline = Date.now() + SHORT_LEASE.expiryMs + 5000;
					let answer = REFUSED;
					while (answer === REFUSED && Date.now() < deadline) {
						await Bun.sleep(100);
						await refreshed(other);
						answer = await outcome(() => other.storage.unlink(key));
					}
					expect(answer).toBe("done");
					expect(await other.read(key)).toBeUndefined();
				} finally {
					await stores.dispose();
				}
			},
		);
	});
}
