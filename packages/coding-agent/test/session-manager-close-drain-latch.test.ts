import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const resolved = () => Promise.resolve();

async function managerWithFailingPublish() {
	const failure = new Error("backend publish failed");
	const backend: SessionStorageBackend = {
		init: resolved,
		loadIndex: () => Promise.resolve([]),
		readFull: () => Promise.resolve(null),
		readSlices: () => Promise.resolve(["", ""]),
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
	const observed: Error[] = [];
	manager.onPersistenceError(error => observed.push(error));
	return { failure, storage, manager, observed };
}

describe("SessionManager persistence latch on drain-only failures", () => {
	// A fire-and-forget publish failure surfaces only when drain() rejects (the Redis/SQL headless condition).
	// A drain reports only its own path's failures, so the publish is to this manager's file.
	it.each(["close", "flush"] as const)(
		"latches a %s() drain failure and notifies observers before rejecting",
		async method => {
			const { failure, storage, manager, observed } = await managerWithFailingPublish();

			storage.writeTextSync(manager.getSessionFile() as string, '{"type":"session"}\n');

			await expect(manager[method]()).rejects.toBe(failure);
			expect(observed).toEqual([failure]);
		},
	);

	// Every in-process session writes through one store: another session's refused write is that
	// session's to report, never this one's.
	it.each(["close", "flush"] as const)("does not latch another session's failed publish on %s()", async method => {
		const { failure, storage, manager, observed } = await managerWithFailingPublish();

		storage.writeTextSync("/sessions/headless.jsonl", '{"type":"session"}\n');

		await manager[method]();
		expect(observed).toEqual([]);
		await expect(storage.drain()).rejects.toBe(failure);
	});
});
