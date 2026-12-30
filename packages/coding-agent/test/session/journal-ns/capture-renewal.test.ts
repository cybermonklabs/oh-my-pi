/**
 * C1.1, the renewals of a capture reservation: a reservation lives for its expiry past each renewal that reached the
 * store, so a renewal that fails, and one that never runs, both end it at that moment. The store then holds nothing:
 * another client's delete of the source goes through, and the capture is refused rather than retained. The controls
 * are the same cases with the renewals reaching the store.
 */
import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { RedisClient } from "bun";
import type { IndexedSessionStorage } from "../../../src/session/indexed-session-storage";
import { proofOfBytes, reserveCapture, retainFrontier } from "../../../src/session/journal-ns";
import { RedisSessionStorage, type RedisSessionStorageClient } from "../../../src/session/redis-session-storage";
import type { SqlSessionStorageClient } from "../../../src/session/sql-session-storage";
import { createFakeRedis } from "../../helpers/fake-redis";
import { header, keyedFixture, type TreeFixture } from "../../helpers/journal-ns-tree";
import { LEASE_BACKENDS, openLeaseDb } from "../sql-session-lease-fixture";

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
/** The lease of the rows that let the reservation lapse: it renews every 300 ms and lapses 1.5 s after the last one. */
const SHORT_LEASE = { expiryMs: 1500, heartbeatMs: 300 };
/**
 * The lease of the control rows, which need the reservation live while the renewals run: the same heartbeat with an
 * expiry no late renewal can pass. Measured on this pod: a renewal transaction under a loaded database can be later
 * than a 1.5 s expiry, and the reservation is then gone for the store's own reasons, not the row's.
 */
const LIVE_LEASE = { expiryMs: 30_000, heartbeatMs: 300 };

/** The renewal traffic of the reserving store, as the fixture sees and steers it. */
interface Renewals {
	/** Every capture renewal from now on fails before it reaches the store, as a dropped connection fails it. */
	fail(): void;
	/** How many renewals failed that way. */
	failed(): number;
	/** How many renewals reached the store. */
	through(): number;
}

/** The reserving store's own reservations and the signal of whether it still holds one. */
interface CaptureSignal {
	reserveCapture(path: string): Promise<string>;
	releaseCapture(token: string): Promise<void>;
	captureHeld(token: string): boolean;
}

interface Stores {
	/** The store that reserves, with {@link SHORT_LEASE} and its renewals under the fixture's control. */
	readonly reserver: TreeFixture;
	/** Another client of the same store. */
	readonly other: TreeFixture;
	readonly renewals: Renewals;
	readonly signal: CaptureSignal;
	dispose(): Promise<void>;
}

interface RenewalState {
	fail: boolean;
	failed: number;
	through: number;
}

function renewals(state: RenewalState): Renewals {
	return {
		fail: () => {
			state.fail = true;
		},
		failed: () => state.failed,
		through: () => state.through,
	};
}

function signalOf(storage: IndexedSessionStorage): CaptureSignal {
	const keyed = storage.journalNsBackend();
	if (!keyed) throw new Error("the store has no journal-ns tree backend");
	return keyed.tree;
}

function lost(): Promise<never> {
	return Promise.reject(new Error("ECONNRESET: the renewal did not reach the store"));
}

/** `value` wrapped when a statement can run on it: MySQL's transaction handle is a function, not an object. */
function reachable(value: unknown): value is object {
	return value !== null && (typeof value === "object" || typeof value === "function");
}

/**
 * `target`, and every transaction or reserved connection it hands out, with the capture renewal's statement (the
 * `UPDATE <t>_capt SET expires_ms`) failing once the fixture asks for it. Every other statement runs. The statement
 * reaches the store on a handle of its own on each adapter: the client itself on SQLite, a reserved connection on
 * PostgreSQL, and the handle MySQL's `transaction` hands its callback.
 */
function sqlRenewals<T extends object>(target: T, state: RenewalState): T {
	return new Proxy(target, {
		get(object, property) {
			const value = Reflect.get(object, property, object);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				if (property === "unsafe" && typeof args[0] === "string" && /_capt SET expires_ms\b/.test(args[0])) {
					if (state.fail) {
						state.failed++;
						return lost();
					}
					state.through++;
				}
				const mapped = args.map(argument =>
					typeof argument === "function"
						? (...inner: unknown[]) =>
								(argument as (...rest: unknown[]) => unknown)(
									...inner.map(value => (reachable(value) ? sqlRenewals(value, state) : value)),
								)
						: argument,
				);
				const result = value.apply(object, mapped);
				if (property === "reserve" && result instanceof Promise) {
					return result.then(connection => sqlRenewals(connection as object, state));
				}
				return result;
			};
		},
	});
}

/** The same for a Redis client: the renewal is `CAPTURE_SCRIPT` with the operation "renew". */
function redisRenewals(client: RedisSessionStorageClient, state: RenewalState): RedisSessionStorageClient {
	return new Proxy(client, {
		get(object, property) {
			const value = Reflect.get(object, property, object);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const argv = args[1];
				const renewal =
					args[0] === "EVAL" &&
					Array.isArray(argv) &&
					typeof argv[0] === "string" &&
					argv[0].includes("-- OMP_CAPTURE") &&
					argv[3] === "renew";
				if (renewal) {
					if (state.fail) {
						state.failed++;
						return lost();
					}
					state.through++;
				}
				return value.apply(object, args);
			};
		},
	}) as RedisSessionStorageClient;
}

async function sqlStores(
	adapter: (typeof LEASE_BACKENDS)[number]["adapter"],
	url: string,
	lease: { expiryMs: number; heartbeatMs: number },
): Promise<Stores> {
	const db = await openLeaseDb(adapter, url);
	const state: RenewalState = { fail: false, failed: 0, through: 0 };
	const reserving = await db.open({
		claims: false,
		lease,
		wrap: (client: SqlSessionStorageClient) => sqlRenewals(client, state),
	});
	const other = await db.open({ claims: false });
	const dispose = () => db[Symbol.asyncDispose]();
	return {
		reserver: keyedFixture(reserving, dispose),
		other: keyedFixture(other, async () => {}),
		renewals: renewals(state),
		signal: signalOf(reserving),
		dispose,
	};
}

async function redisStores(url: string | undefined, lease: { expiryMs: number; heartbeatMs: number }): Promise<Stores> {
	const prefix = `omp-test:renewal:${randomUUID()}:`;
	const fake = url === undefined ? createFakeRedis() : undefined;
	const opened: RedisClient[] = [];
	const connect = (): RedisSessionStorageClient => {
		if (fake) return fake;
		const client = new RedisClient(url!);
		opened.push(client);
		return client;
	};
	const raw = connect();
	const state: RenewalState = { fail: false, failed: 0, through: 0 };
	const reserving = await RedisSessionStorage.create({
		client: redisRenewals(connect(), state),
		prefix,
		captureLease: lease,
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
		renewals: renewals(state),
		signal: signalOf(reserving),
		dispose,
	};
}

const STORES: ReadonlyArray<{
	readonly name: string;
	readonly enabled: boolean;
	readonly open: (lease: { expiryMs: number; heartbeatMs: number }) => Promise<Stores>;
}> = [
	{ name: "fake Redis", enabled: true, open: lease => redisStores(undefined, lease) },
	{ name: "Redis", enabled: REDIS_URL !== undefined, open: lease => redisStores(REDIS_URL, lease) },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({
		name: adapter,
		enabled: url !== undefined,
		open: (lease: { expiryMs: number; heartbeatMs: number }) => sqlStores(adapter, url!, lease),
	})),
];

/** What `run` did: "done", or the name of the error it threw. */
async function outcome(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
		return "done";
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

async function* once(text: string) {
	yield Buffer.from(text);
}

/** The reservations a case holds: one its holder drops releases itself, so a dropped one would hold nothing. */
const kept: object[] = [];

async function reserved(fx: TreeFixture, key: string, text: string) {
	const incarnation = await fx.put(key, text);
	const reservation = await reserveCapture(fx.store, { key, incarnation, version: proofOfBytes(Buffer.from(text)) });
	if (!("__brand" in reservation)) throw new Error(`not reserved: ${JSON.stringify(reservation)}`);
	kept.push(reservation);
	return reservation;
}

const REFUSED = "SessionCaptureReservedError";
/** Long enough that the reservation has lapsed: its expiry, and four heartbeats for the renewals that would hold it. */
const PAST_EXPIRY = SHORT_LEASE.expiryMs + 4 * SHORT_LEASE.heartbeatMs;

for (const { name, enabled, open } of STORES) {
	describe.skipIf(!enabled)(`a capture whose renewals stop reaching ${name}`, () => {
		it("is refused, and the source it no longer holds is deleted by the other client", async () => {
			const stores = await open(SHORT_LEASE);
			try {
				const { reserver, other, renewals: beats } = stores;
				const key = reserver.key("renewals-lost.jsonl");
				const bytes = header("renewals-lost");
				const capture = await reserved(reserver, key, bytes);
				await other.storage.refresh?.();
				expect(await outcome(() => other.storage.unlink(key))).toBe(REFUSED);
				beats.fail();
				await Bun.sleep(PAST_EXPIRY);
				await other.storage.refresh?.();
				const deleted = await outcome(() => other.storage.unlink(key));
				const answer = await retainFrontier(capture, once(bytes));
				expect({ deleted, retained: "objectId" in answer, failed: beats.failed() > 0 }).toEqual({
					deleted: "done",
					retained: false,
					failed: true,
				});
			} finally {
				kept.length = 0;
				await stores.dispose();
			}
		});

		it("retains while its renewals reach the store, and the other client's delete still refuses (control)", async () => {
			const stores = await open(LIVE_LEASE);
			try {
				const { reserver, other, renewals: beats } = stores;
				const key = reserver.key("renewals-through.jsonl");
				const bytes = header("renewals-through");
				const capture = await reserved(reserver, key, bytes);
				await Bun.sleep(3 * SHORT_LEASE.heartbeatMs);
				await other.storage.refresh?.();
				const deleted = await outcome(() => other.storage.unlink(key));
				const answer = await retainFrontier(capture, once(bytes));
				expect({ deleted, retained: "objectId" in answer, through: beats.through() > 0 }).toEqual({
					deleted: REFUSED,
					retained: true,
					through: true,
				});
			} finally {
				kept.length = 0;
				await stores.dispose();
			}
		});

		it("leaves the store holding no reservation once its expiry passed with no renewal through", async () => {
			const stores = await open(SHORT_LEASE);
			try {
				const { reserver, renewals: beats, signal } = stores;
				const key = reserver.key("renewal-signal.jsonl");
				await reserver.put(key, header("renewal-signal"));
				const token = await signal.reserveCapture(key);
				try {
					expect(signal.captureHeld(token)).toBe(true);
					beats.fail();
					await Bun.sleep(PAST_EXPIRY);
					expect({ held: signal.captureHeld(token), failed: beats.failed() > 0 }).toEqual({
						held: false,
						failed: true,
					});
				} finally {
					await signal.releaseCapture(token);
				}
			} finally {
				await stores.dispose();
			}
		});

		it("holds its reservation while the renewals reach the store (control)", async () => {
			const stores = await open(LIVE_LEASE);
			try {
				const { reserver, renewals: beats, signal } = stores;
				const key = reserver.key("renewal-signal-live.jsonl");
				await reserver.put(key, header("renewal-signal-live"));
				const token = await signal.reserveCapture(key);
				try {
					await Bun.sleep(3 * SHORT_LEASE.heartbeatMs);
					expect({ held: signal.captureHeld(token), through: beats.through() > 0 }).toEqual({
						held: true,
						through: true,
					});
				} finally {
					await signal.releaseCapture(token);
				}
			} finally {
				await stores.dispose();
			}
		});
	});
}
