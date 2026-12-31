import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";

const resolved = () => Promise.resolve();

/** A manager on an indexed store whose backend refuses every whole write, at once or once `heldUntil` settles. */
async function createManagerWithFailingPublish(heldUntil?: Promise<void>): Promise<{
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
		writeFull: () => (heldUntil ? heldUntil.then(() => Promise.reject(failure)) : Promise.reject(failure)),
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

/**
 * Wait until the store took the refused publish of `file` back: its index entry goes once the backend's refusal
 * reaches the queue. How many promise turns that takes is the store's business, not the test's.
 */
async function untilTakenBack(storage: IndexedSessionStorage, file: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (await storage.exists(file)) {
		if (Date.now() > deadline) throw new Error(`The store did not take the refused publish of ${file} back.`);
		await Bun.sleep(1);
	}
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

			const file = manager.getSessionFile() as string;
			storage.writeTextSync(file, '{"type":"session"}\n');
			// The refusal is settled before the close or flush starts: what they meet is the drain's report of it.
			await untilTakenBack(storage, file);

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

	it("latches a close() as indeterminate when a refused publish is still unanswered as the close starts", async () => {
		// The close cannot tell that the publish will be refused: the file counts as this session's, so the close
		// publishes the transcript itself, and that write is refused too. The store then holds no file at the path,
		// but only because it took both refused writes back; a refused write's outcome is unknown (its answer may be
		// what was lost), so the read-back's ENOENT does not show that nothing landed, and the latch stays.
		let answer!: () => void;
		const answered = new Promise<void>(resolve => {
			answer = resolve;
		});
		const { manager, storage } = await createManagerWithFailingPublish(answered);
		// The backend answers the first publish, a refusal, only once the close waits for the store's work on the
		// path: when the close decided whether the file is this session's, the publish was still unanswered.
		const drain = storage.drain.bind(storage);
		storage.drain = file => {
			answer();
			return drain(file);
		};
		let ownPublishes = 0;
		const writeText = storage.writeTextAtomic.bind(storage);
		storage.writeTextAtomic = (file, content, options) => {
			ownPublishes++;
			return writeText(file, content, options);
		};
		const writeLines = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = (file, lines, options) => {
			ownPublishes++;
			return writeLines(file, lines, options);
		};
		storage.writeTextSync(manager.getSessionFile() as string, '{"type":"session"}\n');

		const closed = await manager.close().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(ownPublishes).toBe(1);
		expect(closed).toBeInstanceOf(SessionPersistenceIndeterminateError);
	});
});
