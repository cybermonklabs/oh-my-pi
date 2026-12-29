/**
 * `AuthStorage.revision` moves on every credential write and on no read, so a reader may keep an answer
 * derived from credentials while the revision stays where it was when the answer was read.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";

const PROVIDER = "unit-revision";

/** Every credential read a reader may keep an answer from; none of them writes. */
function readEverything(storage: AuthStorage): void {
	storage.keys.source(PROVIDER);
	storage.keys.source(PROVIDER, { env: "aliases" });
	storage.keys.keyless(PROVIDER);
	storage.keys.describe(PROVIDER);
	storage.credentials.getOAuth(PROVIDER);
	storage.credentials.get(PROVIDER);
	storage.credentials.has(PROVIDER);
	storage.credentials.hasOAuth(PROVIDER);
	storage.credentials.list(PROVIDER);
	storage.credentials.all();
	storage.credentials.snapshot();
}

describe("AuthStorage revision", () => {
	const opened: AuthStorage[] = [];

	afterEach(() => {
		for (const storage of opened.splice(0)) storage.close();
	});

	async function open(): Promise<AuthStorage> {
		const storage = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
		opened.push(storage);
		return storage;
	}

	test("moves on every credential write, and on no read", async () => {
		// If this regresses, a reader keeps an availability answer after the write that changed it
		// (runtime and config keys moved no counter before), or reads again after every read.
		const storage = await open();
		// Each write changes the state the one before it left.
		const writes: Array<[kind: string, write: () => unknown]> = [
			[
				"stored set",
				() =>
					storage.credentials.set(PROVIDER, [
						{ type: "oauth", access: "access-a", refresh: "refresh-a", expires: Date.now() + 3_600_000 },
						{ type: "api_key", key: "stored-b" },
					]),
			],
			["stored upsert", () => storage.credentials.upsert(PROVIDER, { type: "api_key", key: "stored-c" })],
			["stored disable", () => storage.credentials.disable(storage.credentials.list(PROVIDER)[0]!.id, "unit test")],
			[
				"stored remove by id",
				() => storage.credentials.removeById(PROVIDER, storage.credentials.list(PROVIDER)[0]!.id),
			],
			["stored remove", () => storage.credentials.remove(PROVIDER)],
			["store replace", async () => storage.replaceStore(await SqliteAuthCredentialStore.open(":memory:"))],
			["runtime set", () => storage.keys.setRuntime(PROVIDER, "runtime-key")],
			["runtime remove", () => storage.keys.removeRuntime(PROVIDER)],
			["config set", () => storage.keys.setConfig(PROVIDER, "config-key")],
			["config clear", () => storage.keys.clearConfig()],
			["fallback set", () => storage.keys.setConfig(PROVIDER, "fallback-key", { fallback: true })],
			["config remove", () => storage.keys.removeConfig(PROVIDER)],
			["resolver set", () => storage.keys.setResolver(async config => config)],
		];

		const writesThatMovedNothing: string[] = [];
		const readsThatMovedIt: string[] = [];
		for (const [kind, write] of writes) {
			const before = storage.revision;
			await write();
			const afterWrite = storage.revision;
			if (!(afterWrite > before)) writesThatMovedNothing.push(kind);
			readEverything(storage);
			if (storage.revision !== afterWrite) readsThatMovedIt.push(`reads after ${kind}`);
		}
		expect({ writesThatMovedNothing, readsThatMovedIt }).toEqual({
			writesThatMovedNothing: [],
			readsThatMovedIt: [],
		});
	});

	test("tells each revision listener the new revision until it unsubscribes", async () => {
		// If this regresses, a worker thread's mirror misses main's runtime-key writes.
		const storage = await open();
		const seen: number[] = [];
		const unsubscribe = storage.onRevision(revision => seen.push(revision));
		storage.keys.setRuntime(PROVIDER, "runtime-key");
		await storage.credentials.set(PROVIDER, { type: "api_key", key: "stored" });
		expect(seen.length).toBeGreaterThanOrEqual(2);
		expect(seen.at(-1)).toBe(storage.revision);

		unsubscribe();
		storage.keys.removeRuntime(PROVIDER);
		expect(seen.at(-1)).toBeLessThan(storage.revision);
	});
});
