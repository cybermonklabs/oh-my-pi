/**
 * `close()` -- the method `AgentSession#doDispose` actually calls, via
 * `seal()` then `close()` -- must not report a durably-recoverable session as
 * lost just because two synchronous rewrites (`flushSync`) for the same path
 * raced a deferred-publish backend's (any indexed/SQL storage) confirm.
 * `writeTextSync` only queues the backend publish, and `SessionManager`'s own
 * `#expectedDiskSize` only advances once that publish is confirmed (an async
 * step) -- so a second synchronous rewrite for the same path, issued before
 * that confirm, queues nothing and leaves the transcript to the confirmation,
 * which re-issues it. No artificial delay is needed to reproduce this: it is
 * deterministic whenever two `flushSync`-driven rewrites for one path have no
 * `await` between them.
 *
 * This is exactly the shape `AgentSession#recordSessionExit` produces at
 * dispose: it appends the session-exit bookkeeping entry and calls
 * `flushSync()` immediately after the final turn's own message-persist, and
 * `seal()` then refuses the re-issue the late confirmation owes. `close()`
 * must publish the whole transcript itself -- not merely the exit-record
 * bookkeeping -- or that transcript is lost.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistantMessage, sonnet } from "../helpers/agent-session-9";

/** Empty-at-start backend enforcing `expectedSize` the way SQL/Redis backends do. */
class FakeIndexedBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();

	async init(): Promise<void> {}
	async loadIndex(): Promise<[]> {
		return [];
	}

	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return text === undefined ? null : { text, title: undefined };
	}

	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.files.get(path) ?? "", "utf8");
		const prefix = bytes.subarray(0, prefixBytes).toString("utf8");
		const suffix = suffixBytes > 0 ? bytes.subarray(Math.max(0, bytes.length - suffixBytes)).toString("utf8") : "";
		return [prefix, suffix, undefined];
	}
	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string, _mtimeMs: number, _title?: unknown, expectedSize?: number | null) {
		const current = this.files.get(path);
		const actualSize = current === undefined ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		this.files.set(path, content);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(path: string): Promise<void> {
		this.files.set(path, "");
	}
	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}
	async move(): Promise<void> {
		throw new Error("unexpected move");
	}
}

const message = (text: string) => assistantMessage(sonnet(), [{ type: "text", text }]);

/** Reproduce recordSessionExit's immediate append+flushSync, then seal before its first publish confirms. */
async function raceExitRecord() {
	const backend = new FakeIndexedBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	manager.appendMessage(message("FINAL MESSAGE"));
	let exitRecordError: unknown;
	try {
		manager.appendCustomEntry("session_exit", { reason: "dispose" });
		manager.flushSync();
	} catch (err) {
		exitRecordError = err;
	}
	manager.seal();
	return { backend, storage, manager, exitRecordError };
}

describe("SessionManager seal()+close() lands a transcript whose publish raced dispose on a deferred-publish backend", () => {
	it("dispose's seal-then-close still lands the final message and the exit record", async () => {
		const { backend, manager, exitRecordError } = await raceExitRecord();
		// The exit record's rewrite waits for the first publish's confirmation instead of conflicting with it.
		expect(exitRecordError).toBeUndefined();
		await manager.close();

		const body = backend.files.get(manager.getSessionFile()!) ?? "";
		expect(body).toContain("FINAL MESSAGE");
		expect(body).toContain("session_exit");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
	});

	it("still rejects when close()'s publish of the exit record cannot reach the backend", async () => {
		const { backend, storage, manager } = await raceExitRecord();
		// The first publish confirms after the seal, so the exit record is left for close() to publish.
		await storage.drain();
		const body = backend.files.get(manager.getSessionFile()!) ?? "";
		expect(body).toContain("FINAL MESSAGE");
		expect(body).not.toContain("session_exit");

		// The backend is genuinely gone now: close() must surface the failure of its own publish
		// rather than report the exit record durable.
		backend.writeFull = (): Promise<void> => {
			throw new Error("connection reset");
		};
		// Every write path is gone, appends included: close() may land the exit
		// record by appending it past the confirmed body instead of republishing.
		backend.append = (): Promise<void> => {
			throw new Error("connection reset");
		};
		await expect(manager.close()).rejects.toThrow();
	});

	it("close()'s terminal rewrite tolerates an ack-lost write that landed durably anyway", async () => {
		// Memory storage has no readback of its own, so the ack-loss tolerance is SessionManager's.
		const storage = new (class extends MemorySessionStorage {
			readonly defersSyncPublish = true;
		})();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(message("FINAL MESSAGE"));
		manager.appendCustomEntry("session_exit", { reason: "dispose" });

		// Latch `#diskFailure` via an unresolvable outage (write fails, readback is stale).
		const { readText } = storage;
		storage.writeTextAtomic = async () => {
			throw new Error("transient backend outage");
		};
		storage.readText = async () => "stale content that does not match";
		await manager.recoverPersistenceFromCurrentState().catch(() => undefined);
		storage.readText = readText;

		// close()'s retry lands, but its acknowledgment is lost once.
		let ackLost = true;
		storage.writeTextAtomic = async (path, content) => {
			storage.writeTextSync(path, content);
			if (ackLost) {
				ackLost = false;
				throw new Error("connection reset after commit");
			}
		};

		manager.seal();
		await manager.close();
		const body = await storage.readText(manager.getSessionFile()!);
		expect(body).toContain("FINAL MESSAGE");
		expect(body).toContain("session_exit");
	});
});
