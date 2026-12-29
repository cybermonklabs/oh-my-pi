/**
 * An append states the size its store's index held for the session before it. When another writer appended since,
 * the stored size is another, and the store refuses the append with `SessionWriteConflictError`, storing nothing: SQL
 * storage that claims sessions checks it under the row lock, Redis storage in the append's own script, so no write
 * can land between the check and the append. A session manager then takes the other writer's record in and appends
 * after it, on every one of these stores.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

type StoreKind = "sqlite" | "postgres" | "mysql" | "redis" | "redis-cluster";
const STORES: { kind: StoreKind; url: string | undefined }[] = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
	{ kind: "redis-cluster", url: process.env.OMP_TEST_REDIS_CLUSTER_URL },
];

/**
 * `checked`, the store under test (on SQL one that claims sessions); `other`, a new store of the same backend, as
 * another writer's (on SQL one that claims nothing, as an older build); `stored`, the bytes the backend holds.
 */
interface Stores {
	checked: SessionStorage;
	other(): Promise<SessionStorage>;
	stored(file: string): Promise<string>;
}

async function openStores(kind: StoreKind, url: string, cleanup: AsyncDisposableStack): Promise<Stores> {
	if (kind === "redis" || kind === "redis-cluster") {
		const client = new RedisClient(url);
		// One hash tag in every key, so that each script's keys share a cluster slot.
		const prefix = `omp-append-size:{${crypto.randomUUID()}}:`;
		cleanup.defer(() => client.close());
		cleanup.defer(async () => {
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
		});
		const open = async (): Promise<SessionStorage> => {
			const store = await RedisSessionStorage.create({ client, prefix });
			cleanup.defer(() => store.drain().catch(() => undefined));
			return store;
		};
		const check = await open();
		return {
			checked: await open(),
			other: open,
			stored: async file => {
				await check.refresh?.({ paths: [file] });
				const read = await check.readText(file, "stored");
				return typeof read === "string" ? read : read.text;
			},
		};
	}
	const db = await openLeaseDb(kind, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const open = async (claims: boolean): Promise<SessionStorage> => {
		const store = await db.open({ claims });
		cleanup.defer(() => store.drain().catch(() => undefined));
		return store;
	};
	return {
		checked: await open(true),
		other: () => open(false),
		stored: async file => (await db.row(file))?.content ?? "",
	};
}

/** As another writer: append `line` to `file` through a store of its own, which reads the session's size first. */
async function appendAsOther(stores: Stores, file: string, line: string): Promise<void> {
	const other = await stores.other();
	await other.refresh?.({ paths: [file] });
	const handle = other.openWriter(file);
	try {
		await handle.append(line);
	} finally {
		await handle.close();
		await other.drain();
	}
}

function record(id: string, parentId: string, content: string): string {
	const timestamp = "2026-11-17T00:00:01.000Z";
	return `${JSON.stringify({ type: "message", id, parentId, timestamp, message: { role: "user", content, timestamp: 2 } })}\n`;
}

/** The ids of the message records `text` holds, in order, and "unparsed" for each line that is no JSON. */
function messageIds(text: string): string[] {
	const found: string[] = [];
	for (const line of text.split("\n")) {
		if (line.length === 0) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			found.push("unparsed");
			continue;
		}
		if (entry && typeof entry === "object" && "type" in entry && entry.type === "message" && "id" in entry) {
			found.push(String(entry.id));
		}
	}
	return found;
}

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-append-stale-size-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

describe("an append whose stated size another writer's append made stale", () => {
	for (const store of STORES) {
		it.skipIf(!store.url)(
			`${store.kind}: is refused with the sizes stated and found, and stores nothing; one with the current size lands`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				const stores = await openStores(store.kind, store.url ?? "", cleanup);
				const sid = "b1234567-1234-1234-1234-123456789abc";
				const file = `/sessions/append-size/2026-11-17T00-00-00-000Z_${sid}.jsonl`;
				const a = transcript(sid, "AAAA");
				const m2 = record("m2", "m1", "the other writer's turn");
				const m3 = record("m3", "m1", "the stale writer's turn");
				const m4 = record("m4", "m2", "a current writer's turn");
				await stores.checked.writeText(file, a);
				await stores.checked.drain();
				await appendAsOther(stores, file, m2);
				const handle = stores.checked.openWriter(file);
				const refused = await handle.append(m3).then(
					() => undefined,
					(err: unknown) => err,
				);
				await handle.close().catch(() => undefined);
				await stores.checked.drain().catch(() => undefined);
				const afterRefusal = await stores.stored(file);
				// The control: an append that states the current size lands.
				await appendAsOther(stores, file, m4);
				const conflict = refused instanceof SessionWriteConflictError ? refused : undefined;
				const seen = {
					refused: refused instanceof Error ? refused.name : String(refused),
					path: conflict?.path,
					expectedSize: conflict?.expectedSize,
					actualSize: conflict?.actualSize,
					storedNothing: afterRefusal === `${a}${m2}`,
					currentLands: (await stores.stored(file)) === `${a}${m2}${m4}`,
				};
				expect(seen, JSON.stringify(seen)).toEqual({
					refused: "SessionWriteConflictError",
					path: file,
					expectedSize: Buffer.byteLength(a),
					actualSize: Buffer.byteLength(`${a}${m2}`),
					storedNothing: true,
					currentLands: true,
				});
			},
			45_000,
		);

		it.skipIf(!store.url)(
			`${store.kind}: a session's next append after another writer's takes that writer's record in and lands after it`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				const stores = await openStores(store.kind, store.url ?? "", cleanup);
				using dir = TempDir.createSync("@omp-append-stale-size-session-");
				const sid = "c1234567-1234-1234-1234-123456789abc";
				const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
				const a = transcript(sid, "AAAA", dir.path());
				const m2 = record("m2", "m1", "the other writer's turn");
				await stores.checked.writeText(file, a);
				await stores.checked.drain();
				const manager = await SessionManager.open(file, undefined, stores.checked, { suppressBreadcrumb: true });
				try {
					await appendAsOther(stores, file, m2);
					const added = manager.appendMessage(userTurn("the next turn"));
					const flushed = await manager.flush().then(
						() => "resolved",
						(err: unknown) => `rejected: ${err instanceof Error ? err.message : String(err)}`,
					);
					await stores.checked.drain().catch(() => undefined);
					const seen = {
						flushed,
						// Every record is whole and stored once, in any order.
						stored: messageIds(await stores.stored(file)).sort(),
						adopted: manager.getEntry("m2") !== undefined,
					};
					expect(seen, JSON.stringify(seen)).toEqual({
						flushed: "resolved",
						stored: ["m1", "m2", added].sort(),
						adopted: true,
					});
				} finally {
					await manager.close();
				}
			},
			45_000,
		);
	}
});
