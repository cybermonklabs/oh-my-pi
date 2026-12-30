import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";

/**
 * Backend that accepts every lookup but fails the fire-and-forget publish.
 * `IndexedSessionStorage.writeTextSync` records this failure in `#firstDrainError`
 * and surfaces it only when `drain()` rejects — the Redis/SQL headless condition
 * behind upstream thread 3979817568.
 */
class FailingPublishBackend implements SessionStorageBackend {
	readonly failure = new Error("backend publish failed");

	init(): Promise<void> {
		return Promise.resolve();
	}

	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([]);
	}

	readFull(): Promise<null> {
		return Promise.resolve(null);
	}

	readSlices(): Promise<[string, string, undefined]> {
		return Promise.resolve(["", "", undefined]);
	}

	writeFull(): Promise<void> {
		return Promise.reject(this.failure);
	}

	append(): Promise<void> {
		return Promise.resolve();
	}

	updateSessionTitle(): Promise<void> {
		return Promise.resolve();
	}

	truncate(): Promise<void> {
		return Promise.resolve();
	}

	remove(): Promise<void> {
		return Promise.resolve();
	}

	move(): Promise<void> {
		return Promise.resolve();
	}
}

async function createManagerWithFailingPublish(): Promise<{
	backend: FailingPublishBackend;
	storage: IndexedSessionStorage;
	manager: SessionManager;
}> {
	const backend = new FailingPublishBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions", storage);
	return { backend, storage, manager };
}

describe("SessionManager persistence latch on drain-only failures", () => {
	it("latches a close() drain failure and notifies observers before rejecting", async () => {
		const { backend, storage, manager } = await createManagerWithFailingPublish();

		const observed: Error[] = [];
		manager.onPersistenceError(error => observed.push(error));

		// A real fire-and-forget publish of the session's own file recorded by
		// `writeTextSync`; its rejection stays invisible until `close()` drains
		// the storage. A drain reports only its own path's failures, so the
		// publish is to this manager's file.
		storage.writeTextSync(manager.getSessionFile() as string, '{"type":"session"}\n');

		const closed = await manager.close().then(
			() => undefined,
			(error: unknown) => error,
		);
		// The drain's failure is latched and observed first. The close's terminal
		// write then meets the same refusing backend and cannot read back a file
		// the store never took, so the close rejects as indeterminate over it.
		expect(observed).toEqual([backend.failure]);
		expect(closed).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect((closed as SessionPersistenceIndeterminateError).operationError).toBe(backend.failure);
	});

	it("latches a flush() drain failure and notifies observers before rejecting", async () => {
		const { backend, storage, manager } = await createManagerWithFailingPublish();

		const observed: Error[] = [];
		manager.onPersistenceError(error => observed.push(error));

		storage.writeTextSync(manager.getSessionFile() as string, '{"type":"session"}\n');

		await expect(manager.flush()).rejects.toBe(backend.failure);
		expect(observed).toEqual([backend.failure]);
	});

	it("leaves another session's failed publish to that session's own drain", async () => {
		// If this regresses, a flush or close of one session takes the refused write of another
		// session that shares the store as its own: it rejects, and the session the write
		// belongs to never hears of it.
		const { backend, storage, manager } = await createManagerWithFailingPublish();
		const observed: Error[] = [];
		manager.onPersistenceError(error => observed.push(error));

		storage.writeTextSync("/sessions/headless.jsonl", '{"type":"session"}\n');

		await expect(manager.flush()).resolves.toBeUndefined();
		await expect(manager.close()).resolves.toBeUndefined();
		expect(observed).toEqual([]);
		await expect(storage.drain("/sessions/headless.jsonl")).rejects.toBe(backend.failure);
	});
});
