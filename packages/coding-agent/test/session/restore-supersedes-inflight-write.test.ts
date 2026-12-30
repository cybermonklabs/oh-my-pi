/**
 * A restore (`restoreState`, which a failed session switch or reload calls) puts back a view of the session whose
 * journal state the manager recorded before the transition. A whole-body write the transition started can already
 * be in the store (its commit guard passed) when the restore lands, and it settles after the restore. That late
 * write belongs to the view the restore replaced: it must not mark the restored view as current, record its size
 * as the restored file's, or report its failure to the restored session. Each case is red when the late write's
 * completion acts on the restored view.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { makeAssistantMessage } from "../session-manager/helpers";

/** An in-memory store whose next whole-body write can be held after the storage dispatched it. */
class GatedBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	gate: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
	async init(): Promise<void> {}
	async loadIndex(): Promise<[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(path: string): Promise<[string, string]> {
		return [this.files.get(path) ?? "", ""];
	}
	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string, _mtimeMs: number, _title?: unknown, expectedSize?: number | null) {
		const gate = this.gate;
		if (gate) {
			this.gate = undefined;
			gate.entered.resolve();
			// A rejected release is the store failing the write it was given.
			await gate.release.promise;
		}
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
	hold() {
		const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		this.gate = gate;
		return gate;
	}
}

const reply = (text: string) => ({
	...makeAssistantMessage(),
	content: [{ type: "text" as const, text }],
});

/** Each stored record as `type` or `role:text`, the header as `session`. */
const records = (body: string | undefined) =>
	(body ?? "")
		.split("\n")
		.filter(Boolean)
		.map(line => {
			const e = JSON.parse(line);
			if (e.type !== "message") return e.type;
			const c = e.message.content;
			return `${e.message.role}:${typeof c === "string" ? c : c.map((p: { text?: string }) => p.text ?? "").join("")}`;
		});
const messages = (body: string | undefined) => records(body).filter(r => r.includes(":"));

async function settle(manager: SessionManager) {
	const errors: string[] = [];
	await manager.flush().catch(e => errors.push(`flush: ${e}`));
	await manager.close().catch(e => errors.push(`close: ${e}`));
	return errors;
}

describe("a whole-body write of the session a failed switch left, settling after the restore", () => {
	for (const pState of ["draft", "persisted"] as const) {
		it(`leaves the journal of the restored ${pState} session as it was`, async () => {
			const backend = new GatedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const q = SessionManager.create("/cwd", "/sessions/proj", storage);
			q.appendMessage({ role: "user", content: "Q question", timestamp: 1 });
			q.appendMessage(reply("Q reply"));
			await q.flush();
			const qFile = q.getSessionFile()!;
			await q.close();

			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage({ role: "user", content: "P question", timestamp: 2 });
			if (pState === "persisted") {
				manager.appendMessage(reply("P reply"));
				await manager.flush();
			}
			const pFile = manager.getSessionFile()!;
			const snapshot = manager.captureState();

			await manager.setSessionFile(qFile);
			const gate = backend.hold();
			const qWrite = manager.setTaskPromptCacheKey("switch-target-key");
			await gate.entered.promise;
			manager.restoreState(snapshot);
			gate.release.resolve();
			await qWrite;

			manager.appendMessage({ role: "user", content: "P after rollback", timestamp: 3 });
			manager.appendMessage(reply("P reply after rollback"));
			expect(await settle(manager)).toEqual([]);

			// Q's body landed in Q's file only.
			const qHeader = backend.files
				.get(qFile)!
				.split("\n")
				.map(line => (line ? JSON.parse(line) : undefined))
				.find(record => record?.type === "session");
			expect(qHeader.taskPromptCacheKey).toBe("switch-target-key");
			expect(records(backend.files.get(pFile))).toContain("session");
			expect(messages(backend.files.get(pFile))).toEqual([
				"user:P question",
				...(pState === "persisted" ? ["assistant:P reply"] : []),
				"user:P after rollback",
				"assistant:P reply after rollback",
			]);
		});
	}

	it("reports its failure to the caller that started it, not to the restored session", async () => {
		const backend = new GatedBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const q = SessionManager.create("/cwd", "/sessions/proj", storage);
		q.appendMessage({ role: "user", content: "Q question", timestamp: 1 });
		q.appendMessage(reply("Q reply"));
		await q.flush();
		const qFile = q.getSessionFile()!;
		await q.close();

		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage({ role: "user", content: "P question", timestamp: 2 });
		manager.appendMessage(reply("P reply"));
		await manager.flush();
		const pFile = manager.getSessionFile()!;
		const snapshot = manager.captureState();

		await manager.setSessionFile(qFile);
		const gate = backend.hold();
		const qWrite = manager.setTaskPromptCacheKey("switch-target-key");
		await gate.entered.promise;
		manager.restoreState(snapshot);
		gate.release.reject(new Error("store refused Q's write"));
		expect(
			await qWrite.then(
				() => "resolved",
				(e: unknown) => String(e),
			),
		).toContain("store refused Q's write");

		manager.appendMessage({ role: "user", content: "P after rollback", timestamp: 3 });
		manager.appendMessage(reply("P reply after rollback"));
		expect(await settle(manager)).toEqual([]);
		expect(messages(backend.files.get(pFile))).toEqual([
			"user:P question",
			"assistant:P reply",
			"user:P after rollback",
			"assistant:P reply after rollback",
		]);
	});
});

describe("a whole-body write of the same session that a restore of an earlier view supersedes", () => {
	async function setup() {
		const backend = new GatedBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage({ role: "user", content: "A", timestamp: 1 });
		manager.appendMessage(reply("reply"));
		await manager.flush();
		manager.appendMessage({ role: "user", content: "X", timestamp: 2 });
		await manager.flush();
		return { backend, storage, manager, file: manager.getSessionFile()! };
	}

	async function reopenedBranch(file: string, storage: IndexedSessionStorage) {
		const session = await SessionManager.open(file, undefined, storage);
		try {
			return session.getBranch().flatMap(e => (e.type === "message" ? records(JSON.stringify(e)) : []));
		} finally {
			await session.close();
		}
	}

	it("lands in the store after the restore, and the next write publishes the restored view over it", async () => {
		const { backend, storage, manager, file } = await setup();
		const x = manager.getEntries().at(-1)!;
		const snapshot = manager.captureState();
		const gate = backend.hold();
		const discard = manager.discardEntryDurably(x.id);
		await gate.entered.promise;
		manager.restoreState(snapshot);
		gate.release.resolve();
		await discard;
		// The discard's body is what the store holds now.
		expect(messages(backend.files.get(file))).toEqual(["user:A", "assistant:reply"]);

		// Without the fix the restored view counts as current: Y is appended after the discard's body, its parent
		// X is not on disk, and a fresh open loses the branch.
		manager.appendMessage({ role: "user", content: "Y", timestamp: 3 });
		expect(await settle(manager)).toEqual([]);
		expect(messages(backend.files.get(file))).toEqual(["user:A", "assistant:reply", "user:X", "user:Y"]);
		expect(await reopenedBranch(file, storage)).toEqual(["user:A", "assistant:reply", "user:X", "user:Y"]);
	});

	it("is refused when it is still queued as the restore lands, and the previous bytes stay", async () => {
		const { backend, manager, file } = await setup();
		const x = manager.getEntries().at(-1)!;
		const snapshot = manager.captureState();
		// A header rewrite ahead of the discard holds the queue, so the discard has not reached the store.
		const gate = backend.hold();
		const keyWrite = manager.setTaskPromptCacheKey("reload-key");
		await gate.entered.promise;
		const discard = manager.discardEntryDurably(x.id);
		manager.restoreState(snapshot);
		gate.release.resolve();
		await keyWrite;
		await discard;
		expect(messages(backend.files.get(file))).toEqual(["user:A", "assistant:reply", "user:X"]);
		expect(await settle(manager)).toEqual([]);
		expect(messages(backend.files.get(file))).toEqual(["user:A", "assistant:reply", "user:X"]);
	});
});
