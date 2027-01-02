import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type AuthCredential, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * The order a caller writes a provider's accounts in is the order readers pick them in: `replaceAuthCredentials` with
 * the accounts reordered must be kept by the SQLite store across a fresh handle, as the broker store keeps it, while
 * each account keeps its row id (session pins, blocks and usage are keyed by it).
 */
const X = "openai";
const Y = "anthropic";
const A = "sk-order-a";
const B = "sk-order-b";
const C = "sk-order-c";
const login = (key: string): AuthCredential => ({ type: "api_key", key, source: "login" });
const a = login(A);
const b = login(B);
const c = login(C);
const y1 = login("sk-order-y1");
const y2 = login("sk-order-y2");

let dir: TempDir;
const opened: SqliteAuthCredentialStore[] = [];
beforeEach(async () => {
	dir = await TempDir.create("omp-auth-order-");
});
afterEach(async () => {
	for (const store of opened.splice(0)) store.close();
	await dir.remove();
});

async function open(): Promise<SqliteAuthCredentialStore> {
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	opened.push(store);
	return store;
}

/** The key of each stored API-key row, in the order the store lists them. */
const keys = (rows: readonly { credential: AuthCredential }[]) =>
	rows.map(row => (row.credential.type === "api_key" ? row.credential.key : row.credential.type));
/** Each stored row's id, by its key. */
const idsByKey = (store: SqliteAuthCredentialStore, provider?: string) =>
	Object.fromEntries(
		store
			.listAuthCredentials(provider)
			.map(row => [row.credential.type === "api_key" ? row.credential.key : String(row.id), row.id]),
	);

/** Stores `credentials` one sign-in at a time: each is a new row with the next id. */
async function signIn(store: SqliteAuthCredentialStore, ...entries: [string, AuthCredential][]): Promise<void> {
	for (const [provider, credential] of entries) await store.upsertAuthCredential(provider, credential);
}

/** A fresh AuthStorage over a fresh handle: its pool reloads from the store with no provider. */
async function freshStorage(): Promise<AuthStorage> {
	const storage = new AuthStorage(await open(), { usageProviderResolver: () => undefined });
	await storage.credentials.reload();
	return storage;
}

const selectedKey = (credential: AuthCredential | undefined) =>
	credential?.type === "api_key" ? credential.key : credential?.type;

describe("the SQLite store keeps the order a replace writes", () => {
	it("(P-auth-order) a reorder of two accounts is listed in the new order by a fresh handle, and each keeps its id", async () => {
		const first = await open();
		await signIn(first, [X, a], [X, b]);
		const before = idsByKey(first, X);
		await first.replaceAuthCredentials(X, [b, a]);
		first.close();
		opened.splice(opened.indexOf(first), 1);
		const reopened = await open();
		expect({ order: keys(reopened.listAuthCredentials(X)), ids: idsByKey(reopened, X) }).toEqual({
			order: [B, A],
			ids: before,
		});
	});

	it("(P-auth-order) a fresh pool, which reloads the all-active list, and a no-session key peek pick the account the reorder put first", async () => {
		const first = await open();
		await signIn(first, [X, a], [X, b]);
		await first.replaceAuthCredentials(X, [b, a]);
		const storage = await freshStorage();
		expect({
			pool: selectedKey(storage.credentials.get(X)),
			peek: await storage.keys.peek(X),
		}).toEqual({ pool: "sk-order-b", peek: "sk-order-b" });
	});

	it("(P-auth-order) the no-provider all-active list reorders a provider's rows within that provider's own positions", async () => {
		const store = await open();
		// Interleaved ids: y1 (1), a (2), y2 (3), b (4).
		await signIn(store, [Y, y1], [X, a], [Y, y2], [X, b]);
		const before = idsByKey(store);
		await store.replaceAuthCredentials(X, [b, a]);
		const reopened = await open();
		expect({ order: keys(reopened.listAuthCredentials()), ids: idsByKey(reopened) }).toEqual({
			order: ["sk-order-y1", "sk-order-b", "sk-order-y2", "sk-order-a"],
			ids: before,
		});
	});

	it("(P-auth-order) the broker-local snapshot lists a reordered broker-local provider in the new order", async () => {
		const store = await open();
		await signIn(store, [X, a], [X, b]);
		store.markBrokerLocalProvider(X);
		await store.replaceAuthCredentials(X, [b, a]);
		const reopened = await open();
		expect(keys(reopened.readBrokerLocalSnapshot([]).credentials)).toEqual(["sk-order-b", "sk-order-a"]);
	});

	it("(C-auth-same) a replace in the stored order keeps the order and every id", async () => {
		const store = await open();
		await signIn(store, [X, a], [X, b]);
		const before = idsByKey(store, X);
		await store.replaceAuthCredentials(X, [a, b]);
		const reopened = await open();
		expect({ order: keys(reopened.listAuthCredentials(X)), ids: idsByKey(reopened, X) }).toEqual({
			order: ["sk-order-a", "sk-order-b"],
			ids: before,
		});
	});

	it("(C-auth-append) rows never replaced list in id order, and a later sign-in lists last, with the earlier ids kept", async () => {
		const store = await open();
		await signIn(store, [X, a], [X, b]);
		expect(keys(store.listAuthCredentials(X))).toEqual(["sk-order-a", "sk-order-b"]);
		await store.replaceAuthCredentials(X, [b, a]);
		const before = idsByKey(store, X);
		await signIn(store, [X, c]);
		const reopened = await open();
		const rows = reopened.listAuthCredentials(X);
		const after = idsByKey(reopened, X);
		expect({ last: keys(rows).at(-1), count: rows.length, a: after[A], b: after[B] }).toEqual({
			last: C,
			count: 3,
			a: before[A],
			b: before[B],
		});
	});

	it("(C-auth-2prov) reordering one provider leaves another provider's order and the provider menu's order as they were", async () => {
		const store = await open();
		// The untouched provider holds the earliest ids, so a rank sort across providers would move the other ahead.
		await signIn(store, [Y, y1], [Y, y2], [X, a], [X, b]);
		const menu = store.listProviders();
		expect(menu).toEqual([Y, X]);
		await store.replaceAuthCredentials(X, [b, a]);
		const reopened = await open();
		expect({ menu: reopened.listProviders(), other: keys(reopened.listAuthCredentials(Y)) }).toEqual({
			menu: [Y, X],
			other: ["sk-order-y1", "sk-order-y2"],
		});
	});

	it("(C-auth-2prov) the combined active and disabled list stays in id order after a reorder", async () => {
		const store = await open();
		// Interleaved ids: y1 (1), a (2), y2 (3), b (4). A replace of X hard-deletes X's disabled API-key rows, so the
		// disabled row is the other provider's y2.
		await signIn(store, [Y, y1], [X, a], [Y, y2], [X, b]);
		const ids = idsByKey(store);
		expect(await store.deleteAuthCredential(ids["sk-order-y2"], "round-15 disabled row")).toBe(true);
		await store.replaceAuthCredentials(X, [b, a]);
		const reopened = await open();
		expect({
			all: reopened.listAllAuthCredentials().map(row => row.id),
			provider: reopened.listAllAuthCredentials(X).map(row => row.id),
			disabled: reopened.listAllAuthCredentials(Y).map(row => row.disabledCause !== null),
		}).toEqual({
			all: [ids["sk-order-y1"], ids[A], ids["sk-order-y2"], ids[B]],
			provider: [ids[A], ids[B]],
			disabled: [false, true],
		});
	});
});
