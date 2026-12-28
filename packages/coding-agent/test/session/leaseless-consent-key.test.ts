/**
 * An opt-in to resume a session on a store that takes no ownership lease (Redis) is for the session, by the id its
 * header named when the opt-in was given, not for its key. Another omp process may store a different session at that
 * key afterwards: every write this process makes through the opt-in (the live manager's own entries and title, a
 * path-aimed rename or custom-entry append) re-checks that the key still holds that session, and is refused, with
 * nothing written and no move to a sibling, when it does not.
 *
 * One process; a second Redis store under the same prefix stands for the other omp process.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { transcript } from "./sql-session-lease-fixture";

setDefaultTimeout(60_000);

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function sharedStore(prefix: string): Promise<RedisSessionStorage> {
	const client = new RedisClient(REDIS_URL);
	const storage = await RedisSessionStorage.create({ client, prefix });
	cleanups.push(async () => {
		await storage.drain().catch(() => undefined);
		client.close();
	});
	return storage;
}

/** What a fresh reader of the store holds at `key` now. */
async function freshRead(prefix: string, key: string): Promise<string | null> {
	const client = new RedisClient(REDIS_URL);
	try {
		const reader = await RedisSessionStorage.create({ client, prefix });
		await reader.refresh?.();
		return (await reader.exists(key)) ? await reader.readText(key) : null;
	} finally {
		client.close();
	}
}

/**
 * Session A stored on Redis, resumed by a writer manager of this thread with the opt-in for A, and a second store
 * (`elsewhere`) under the same prefix for the other process.
 */
async function resumedWithOptIn() {
	const dir = TempDir.createSync("@omp-consent-key-");
	cleanups.push(() => dir.remove());
	const prefix = `omp-consent-key:${crypto.randomUUID()}:`;
	const storage = await sharedStore(prefix);
	const elsewhere = await sharedStore(prefix);
	const storageBefore = defaultSessionStorage();
	cleanups.push(() => setDefaultSessionStorage(storageBefore));
	setDefaultSessionStorage(storage);
	const id = Bun.randomUUIDv7();
	const file = path.join(dir.path(), "sessions", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	storage.ensureDirSync(path.dirname(file));
	await storage.writeText(file, transcript(id, "stored", dir.path()));
	await storage.drain();
	const consent = { allowUnleasedResume: id, entryPoint: true };
	const manager = await SessionManager.open(file, path.dirname(file), storage, {
		suppressBreadcrumb: true,
		...consent,
	});
	cleanups.push(() => manager.close().catch(() => undefined));
	manager.claimForWriting(consent);
	expect(manager.resumedWithUnleasedConsent()).toBe(true);
	/** Store session `other` at `key` from the other process; returns the bytes it stored. */
	const storeElsewhere = async (key: string, other = Bun.randomUUIDv7()) => {
		const body = transcript(other, "new writer", dir.path());
		elsewhere.ensureDirSync(path.dirname(key));
		await elsewhere.writeText(key, body);
		await elsewhere.drain();
		return { other, body };
	};
	return { dir, prefix, storage, id, file, manager, storeElsewhere };
}

/** The keys the store holds under `dir`. */
async function keysUnder(prefix: string, dir: string): Promise<string[]> {
	const client = new RedisClient(REDIS_URL);
	try {
		const reader = await RedisSessionStorage.create({ client, prefix });
		await reader.refresh?.({ dirs: [dir] });
		return reader.listFilesSync(dir, "*.jsonl").sort();
	} finally {
		client.close();
	}
}

describe.skipIf(!REDIS_URL)("writes through an opt-in, once another process stored a session at the key", () => {
	it("goes on while the key still holds the session the opt-in named", async () => {
		// The control: the check lets this process's own writes through, so a refusal below is the key's.
		const { prefix, file, manager } = await resumedWithOptIn();
		expect(await manager.setSessionName("own title", "user")).toBe(true);
		manager.appendCustomEntry("own-entry", {});
		await manager.flush();
		const stored = (await freshRead(prefix, file)) ?? "";
		expect(stored).toContain("own title");
		expect(stored).toContain("own-entry");
	});

	it("refuses a path-aimed title rename, and writes nothing", async () => {
		const { prefix, file, storeElsewhere } = await resumedWithOptIn();
		const { body } = await storeElsewhere(file);
		expect(await SessionManager.renameSessionTitle(file, "a title for A only")).toBeNull();
		expect(await freshRead(prefix, file)).toBe(body);
	});

	it("refuses a path-aimed custom-entry append, and writes nothing", async () => {
		const { prefix, storage, file, storeElsewhere } = await resumedWithOptIn();
		const { other, body } = await storeElsewhere(file);
		expect(
			await SessionManager.appendCustomEntriesToFile(other, file, [{ customType: "probe", data: {} }], storage),
		).toBe("refused");
		expect(await freshRead(prefix, file)).toBe(body);
	});

	it("refuses the live manager's title, writes nothing, and moves the session nowhere", async () => {
		const { prefix, id, file, manager, storeElsewhere } = await resumedWithOptIn();
		const keysBefore = await keysUnder(prefix, path.dirname(file));
		const { body } = await storeElsewhere(file);
		const failure = await manager
			.setSessionName("a title for A only", "user")
			.then(() => manager.flush())
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
		expect(await freshRead(prefix, file)).toBe(body);
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual({ id, file });
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
		// The close still makes the writes the refusal left owed; they go through the same opt-in, and are refused.
		await manager.close().catch(() => undefined);
		expect(await freshRead(prefix, file)).toBe(body);
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
	});

	it("refuses the live manager's next entry, writes nothing, and moves the session nowhere", async () => {
		const { prefix, id, file, manager, storeElsewhere } = await resumedWithOptIn();
		const keysBefore = await keysUnder(prefix, path.dirname(file));
		const { body } = await storeElsewhere(file);
		manager.appendCustomEntry("for-A-only", {});
		const failure = await manager.flush().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
		expect(await freshRead(prefix, file)).toBe(body);
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual({ id, file });
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
		await manager.close().catch(() => undefined);
		expect(await freshRead(prefix, file)).toBe(body);
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
	});
});
