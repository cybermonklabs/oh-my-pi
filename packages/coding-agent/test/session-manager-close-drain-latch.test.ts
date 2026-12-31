import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const resolved = () => Promise.resolve();

async function createManagerWithFailingPublish(): Promise<{
	failure: Error;
	storage: IndexedSessionStorage;
	manager: SessionManager;
}> {
	const failure = new Error("backend publish failed");
	const backend: SessionStorageBackend = {
		init: resolved,
		loadIndex: () => Promise.resolve([]),
		readFull: () => Promise.resolve(null),
		readSlices: () => Promise.resolve(["", "", undefined]),
		writeFull: () => Promise.reject(failure),
		append: resolved,
		updateSessionTitle: resolved,
		truncate: resolved,
		remove: resolved,
		move: resolved,
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions", storage);
	return { failure, storage, manager };
}

describe("SessionManager persistence latch on drain-only failures", () => {
	// A fire-and-forget publish failure surfaces only when drain() rejects (the Redis/SQL headless condition). A drain
	// reports only its own path's failures, so the publish is to this manager's file.
	it.each(["close", "flush"] as const)(
		"latches a %s() drain failure and notifies observers before rejecting",
		async method => {
			const { failure, storage, manager } = await createManagerWithFailingPublish();
			const observed: Error[] = [];
			manager.onPersistenceError(error => observed.push(error));

			storage.writeTextSync(manager.getSessionFile() as string, '{"type":"session"}\n');

			await expect(manager[method]()).rejects.toBe(failure);
			expect(observed).toEqual([failure]);
		},
	);

	it("leaves another session's failed publish to that session's own drain", async () => {
		// If this regresses, a flush or close of one session takes the refused write of another
		// session that shares the store as its own: it rejects, and the session the write
		// belongs to never hears of it.
		const { failure, storage, manager } = await createManagerWithFailingPublish();
		const observed: Error[] = [];
		manager.onPersistenceError(error => observed.push(error));

		storage.writeTextSync("/sessions/headless.jsonl", '{"type":"session"}\n');

		await expect(manager.flush()).resolves.toBeUndefined();
		await expect(manager.close()).resolves.toBeUndefined();
		expect(observed).toEqual([]);
		await expect(storage.drain("/sessions/headless.jsonl")).rejects.toBe(failure);
	});
});
