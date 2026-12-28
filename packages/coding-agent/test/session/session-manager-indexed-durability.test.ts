/**
 * Durability boundary for indexed backends (`IndexedSessionStorage`), exercised through `SessionManager`.
 * These backends update a local index immediately and queue the remote publish, so the manager's
 * durable-size record must never run ahead of what the backend confirmed: an inflated record feeds the
 * next recovery rewrite an impossible `expectedSize` and the CAS rejects it, losing in-memory entries.
 */

import { setImmediate } from "node:timers/promises";
import { describe, expect, it, spyOn, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry, UsageStatistics } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SESSION_TAIL_APPEND_CHUNK_BYTES, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage as assistantMessage } from "../helpers/agent-session-setup";
import * as piUtils from "@oh-my-pi/pi-utils";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { elapse, flush } from "../helpers/fake-clock";

/** Ids of records in `content` whose parent the content does not hold: a reload cannot attach them. */
function orphanedRecords(content: string): string[] {
	const records = parseSessionContent(content).entries.slice(1) as SessionEntry[];
	const ids = new Set(records.map(record => record.id));
	return records.filter(record => record.parentId !== null && !ids.has(record.parentId)).map(record => record.id);
}

/** In-memory backend driving the REAL `IndexedSessionStorage` path, with injectable transient failures. */
class FakeBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	/** Number of append publishes the remote backend observed. */
	appendCalls = 0;
	/** Number of whole-journal publishes the remote backend observed. */
	fullWriteCalls = 0;
	/** Reject the next N append calls with a transient failure. */
	failAppends = 0;
	/** When set, let this many append calls land, then reject the next one. */
	rejectAppendAfter: number | undefined;
	/** UTF-8 bytes of every append publish that landed. */
	readonly appendBytes: number[] = [];
	/** Reject the next N whole-file publishes with a transient failure. */
	failWrites = 0;
	/** When set, the next whole-journal publish waits for it before landing; `writeHeld` resolves once one waits. */
	holdNextWrite: PromiseWithResolvers<void> | undefined;
	readonly writeHeld = Promise.withResolvers<void>();

	async init(): Promise<void> {}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [...this.files].map(([path, content]) => ({ path, size: Buffer.byteLength(content, "utf8"), mtimeMs: 0 }));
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
		this.appendCalls += 1;
		if (this.failAppends > 0) {
			this.failAppends -= 1;
			throw new Error("transient backend append failure");
		}
		if (this.rejectAppendAfter !== undefined && this.rejectAppendAfter-- === 0) {
			this.rejectAppendAfter = undefined;
			throw new Error("transient backend append failure");
		}
		this.appendBytes.push(Buffer.byteLength(line, "utf8"));
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(
		path: string,
		content: string,
		_mtimeMs: number,
		_title?: unknown,
		expectedSize?: number | null,
	): Promise<void> {
		this.fullWriteCalls += 1;
		if (this.failWrites > 0) {
			this.failWrites -= 1;
			throw new Error("transient backend write failure");
		}
		const hold = this.holdNextWrite;
		if (hold) {
			this.holdNextWrite = undefined;
			this.writeHeld.resolve();
			await hold.promise;
		}
		const current = this.files.get(path);
		const actualSize = current === undefined ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		this.files.set(path, content);
	}
	// Title changes are represented by journal entries; no separate title metadata is needed in this fixture.
	async updateSessionTitle(): Promise<void> {}
	async truncate(path: string): Promise<void> {
		this.files.set(path, "");
	}
	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}
	async move(src: string, dst: string): Promise<void> {
		const content = this.files.get(src);
		if (content === undefined) throw new Error(`ENOENT: ${src}`);
		this.files.delete(src);
		this.files.set(dst, content);
	}
}

/** An indexed writer whose accepted append rejects only when a switch drains and closes it. */
class DrainRejectingIndexedStorage extends IndexedSessionStorage {
	#publication = Promise.withResolvers<void>();
	#failure = new Error("transient backend append failure");

	override openWriter(_path: string, _options?: { flags?: "a" | "w"; onError?: (err: Error) => void }) {
		let open = true;
		return {
			append: async (_line: string) => await this.#publication.promise,
			appendSync: (_line: string) => {},
			flush: () => this.#publication.promise,
			isOpen: () => open,
			close: async () => {
				open = false;
				this.#publication.reject(this.#failure);
				await this.#publication.promise;
			},
			getError: () => undefined,
		};
	}
}

/** An indexed store that vouches for what its backend confirmed, as one must before a session confirms rows on it. */
class DurableIndexedStorage extends IndexedSessionStorage {
	readonly volatile = false;
}

/** `materialize` puts the file on disk first; otherwise the first assistant message materializes it. */
async function setup(materialize: boolean) {
	const backend = new FakeBackend();
	const storage = new DurableIndexedStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	if (materialize) {
		await manager.ensureOnDisk();
		await storage.drain();
	}
	const sessionFile = manager.getSessionFile()!;
	const user = (...texts: string[]) => {
		for (const content of texts) manager.appendMessage({ role: "user", content, timestamp: Date.now() });
	};
	const assistant = (text: string) => manager.appendMessage(assistantMessage(text));
	/** Flush and drain, tolerating the injected failures. */
	const settle = async () => {
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});
	};
	const durableSize = () => manager.captureState().expectedDiskSize;
	/** The backend holds every `texts` and the durable record describes exactly its bytes. */
	const expectDurable = async (...texts: string[]) => {
		const body = backend.files.get(sessionFile) ?? "";
		for (const text of texts) expect(body).toContain(text);
		expect(durableSize()).toBe(Buffer.byteLength(body, "utf8"));
		await manager.close();
	};
	return { backend, storage, manager, sessionFile, user, assistant, settle, durableSize, expectDurable };
}

describe("SessionManager + indexed backend durability", () => {
	it("waits for the addressed append before provider and extension receipt", async () => {
		await using cleanup = new AsyncDisposableStack();
		const dir = cleanup.adopt(TempDir.createSync("@omp-confirmed-input-"), temp => temp.removeSync());
		const auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		auth.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const backend = new FakeBackend();
		const storage = new DurableIndexedStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const runtime = new ExtensionRuntime();
		let api: ExtensionAPI | undefined;
		const extension = await loadExtensionFromFactory(
			loaded => {
				api = loaded;
			},
			dir.path(),
			new EventBus(),
			runtime,
			"confirmed-input-probe",
		);
		const providerReached = Promise.withResolvers<void>();
		const finishResponse = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				providerReached.resolve();
				await finishResponse.promise;
				return { content: ["done"] };
			},
		});
		const session = cleanup.adopt(
			new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					convertToLlm,
					initialState: { model, systemPrompt: ["Test"], tools: [] },
					streamFn: async (requestModel, context, options) => {
						await options?.beforeDispatch?.();
						return mock.stream(requestModel, context, options);
					},
				}),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
				modelRegistry: registry,
				extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), manager, registry),
			}),
			started => started.dispose(),
		);
		const releaseAppend = Promise.withResolvers<void>();
		cleanup.defer(() => {
			releaseAppend.resolve();
			finishResponse.resolve();
		});
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: (_source, error) => errors.push(error),
			reportRuntimeError: error => errors.push(error),
		});
		const binding = manager.getJournalBinding();
		await manager.ensureOnDisk();
		await manager.flush();
		if (!api?.sendMessageConfirmed) throw new Error("Expected confirmed extension API");
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a session file");
		const appendHeld = Promise.withResolvers<string>();
		const append = backend.append.bind(backend);
		const heldAppend = spyOn(backend, "append").mockImplementationOnce(async (file, line) => {
			appendHeld.resolve(file);
			await releaseAppend.promise;
			await append(file, line);
		});
		cleanup.defer(() => heldAppend.mockRestore());
		let received = false;
		const receipt = api.sendMessageConfirmed(
			{
				customType: "durability-probe",
				content: "Newly delivered input",
				display: true,
				details: { eventId: "held-input" },
			},
			{ binding, triggerTurn: true },
		);
		const confirmed = receipt.durable.then(() => {
			received = true;
		});
		confirmed.catch(() => {});
		await receipt.admitted;
		expect(await appendHeld.promise).toBe(sessionFile);
		const entry = manager
			.getEntries()
			.find(record => record.type === "custom_message" && record.customType === "durability-probe");
		if (!entry) throw new Error("Expected the addressed custom-message entry");
		vi.useFakeTimers();
		cleanup.defer(() => {
			vi.useRealTimers();
		});
		await flush();
		await elapse(1);
		vi.useRealTimers();
		expect({
			received,
			providerInputs: mock.calls.map(call => call.context.messages),
			stored: parseSessionContent(backend.files.get(sessionFile) ?? "").entries.filter(
				record => record.id === entry.id,
			),
		}).toEqual({ received: false, providerInputs: [], stored: [] });

		releaseAppend.resolve();
		await confirmed;
		await providerReached.promise;
		expect(manager.getSessionId()).toBe(sessionId);
		expect(manager.getSessionFile()).toBe(sessionFile);
		expect(
			parseSessionContent(backend.files.get(sessionFile) ?? "").entries.filter(record => record.id === entry.id),
		).toMatchObject([
			{
				id: entry.id,
				type: "custom_message",
				customType: "durability-probe",
				content: "Newly delivered input",
				details: { eventId: "held-input" },
			},
		]);
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("Newly delivered input");
		finishResponse.resolve();
		await session.waitForIdle();
		expect(errors).toEqual([]);
	});

	it("sends a person's prompt while the store is held and no confirmed message is pending", async () => {
		await using cleanup = new AsyncDisposableStack();
		const dir = cleanup.adopt(TempDir.createSync("@omp-held-store-"), temp => temp.removeSync());
		const auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		auth.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const backend = new FakeBackend();
		const storage = new DurableIndexedStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		const finishResponse = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				await finishResponse.promise;
				return { content: ["done"] };
			},
		});
		const session = cleanup.adopt(
			new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					convertToLlm,
					initialState: { model, systemPrompt: ["Test"], tools: [] },
					streamFn: async (requestModel, context, options) => {
						await options?.beforeDispatch?.();
						return mock.stream(requestModel, context, options);
					},
				}),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
				modelRegistry: new ModelRegistry(auth, dir.join("models.yml")),
			}),
			started => started.dispose(),
		);
		const releaseAppend = Promise.withResolvers<void>();
		cleanup.defer(() => {
			releaseAppend.resolve();
			finishResponse.resolve();
		});
		await manager.ensureOnDisk();
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a session file");
		const appendHeld = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		const heldAppend = spyOn(backend, "append").mockImplementationOnce(async (file, line) => {
			appendHeld.resolve();
			await releaseAppend.promise;
			await append(file, line);
		});
		cleanup.defer(() => heldAppend.mockRestore());
		let sent = false;
		const send = session
			.sendCustomMessage({ customType: "ordinary-probe", content: "Ordinary input", display: true })
			.then(() => {
				sent = true;
			});
		send.catch(() => {});
		await appendHeld.promise;
		vi.useFakeTimers();
		cleanup.defer(() => {
			vi.useRealTimers();
		});
		const prompt = session.prompt("A person's question");
		prompt.catch(() => {});
		cleanup.defer(async () => {
			await prompt.catch(() => {});
		});
		await flush();
		await elapse(1);
		vi.useRealTimers();
		expect({
			sent,
			requests: mock.calls.length,
			stored: parseSessionContent(backend.files.get(sessionFile) ?? "").entries.some(
				record => record.type === "custom_message",
			),
		}).toEqual({ sent: true, requests: 1, stored: false });
		const request = JSON.stringify(mock.calls[0]!.context.messages);
		expect(request).toContain("Ordinary input");
		expect(request).toContain("A person's question");

		releaseAppend.resolve();
		finishResponse.resolve();
		await send;
		await prompt;
		await session.waitForIdle();
	});

	it("materializes and confirms a lazy first custom entry in its original journal", async () => {
		const backend = new FakeBackend();
		const storage = new DurableIndexedStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const binding = manager.getJournalBinding();
		const file = manager.getSessionFile()!;
		expect(backend.files.has(file)).toBe(false);
		const receipt = await manager.appendEntryConfirmed(binding, "reservation", { state: "started" });
		expect(receipt.binding).toEqual(binding);
		expect(parseSessionContent(backend.files.get(file)!).entries).toMatchObject([
			{ id: binding.sessionId, journalId: binding.journalId },
			{ id: receipt.entryId, customType: "reservation", data: { state: "started" } },
		]);
		const writes = backend.fullWriteCalls;
		await manager.appendEntryConfirmed(binding, "answer", { state: "finished" });
		expect(backend.fullWriteCalls).toBe(writes);
		await manager.close();
	});

	it("confirms a recovered entry without appending another row", async () => {
		const { backend, manager } = await setup(true);
		const binding = manager.getJournalBinding();
		const receipt = await manager.appendEntryConfirmed(binding, "effect", { id: "original" });
		const file = manager.getSessionFile()!;
		await manager.close();
		const reopenedStorage = new DurableIndexedStorage(backend);
		await reopenedStorage.initialize();
		const reopened = await SessionManager.open(file, undefined, reopenedStorage);
		const before = backend.appendCalls;
		const reference = reopened.getEntryReference(reopened.getJournalBinding(), receipt.entryId);
		expect((await reopened.confirmEntry(reference)).entryId).toBe(receipt.entryId);
		expect(backend.appendCalls).toBe(before);
		const stored = parseSessionContent(backend.files.get(file)!).entries;
		expect(stored.filter(entry => entry.id === receipt.entryId)).toHaveLength(1);
		await reopened.close();
	});

	it("refuses a reference whose entry revision changed during a rewrite", async () => {
		const { manager } = await setup(true);
		const binding = manager.getJournalBinding();
		const receipt = await manager.appendEntryConfirmed(binding, "state", { value: "before" });
		const reference = manager.getEntryReference(binding, receipt.entryId);
		manager.updateEntryBody(receipt.entryId, entry => {
			if (entry.type === "custom") entry.data = { value: "after" };
		});
		await manager.rewriteEntries();
		await expect(manager.confirmEntry(reference)).rejects.toThrow("changed after it was referenced");
		const revised = manager.getEntryReference(binding, receipt.entryId);
		expect((await manager.confirmEntry(revised)).entryId).toBe(receipt.entryId);
		await manager.close();
	});

	it("does not confirm an addressed append after an unrelated journal flush", async () => {
		const { backend, storage, manager } = await setup(true);
		const binding = manager.getJournalBinding();
		await manager.appendEntryConfirmed(binding, "seed");
		const hold = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		const spy = spyOn(backend, "append").mockImplementationOnce(async (file, line) => {
			entered.resolve();
			await hold.promise;
			await append(file, line);
		});
		let confirmed = false;
		const pending = manager.appendEntryConfirmed(binding, "held").then(value => {
			confirmed = true;
			return value;
		});
		try {
			await entered.promise;
			const other = SessionManager.create("/other", "/sessions/other", storage);
			await other.ensureOnDisk();
			const otherFile = other.getSessionFile()!;
			expect(backend.files.has(otherFile)).toBe(true);
			// A flush waits for every write queued on the store, the held one too: that one is released after the check.
			const flushed = other.flush();
			await storage.confirmWrites(otherFile);
			expect(confirmed).toBe(false);
			hold.resolve();
			await flushed;
			await other.close();
		} finally {
			hold.resolve();
			await pending;
			spy.mockRestore();
			await manager.close();
		}
	});

	describe("a confirmation beside other sessions on the same store", () => {
		/** Another session of the store, whose next append stays at the backend until `release`. */
		async function stuckSession(backend: FakeBackend, storage: DurableIndexedStorage) {
			const other = SessionManager.create("/other", "/sessions/other", storage);
			await other.ensureOnDisk();
			const hold = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const append = backend.append.bind(backend);
			const spy = spyOn(backend, "append").mockImplementationOnce(async (file, line) => {
				entered.resolve();
				await hold.promise;
				await append(file, line);
			});
			other.appendCustomEntry("stuck");
			await entered.promise;
			return {
				release: async () => {
					hold.resolve();
					await other.close();
					spy.mockRestore();
				},
			};
		}

		for (const { name, seeded, flushing } of [
			{ name: "confirms a row", seeded: true, flushing: false },
			{ name: "confirms the first row of a journal", seeded: false, flushing: false },
			{ name: "confirms a row behind a flush of its own session that waits", seeded: true, flushing: true },
		]) {
			it(`${name} while a write of another session does not end`, async () => {
				const { backend, storage, manager, sessionFile } = await setup(true);
				const binding = manager.getJournalBinding();
				if (seeded) await manager.appendEntryConfirmed(binding, "seed");
				const other = await stuckSession(backend, storage);
				const flushed = flushing ? manager.flush() : undefined;
				const receipt = manager.appendEntryConfirmed(binding, "row");
				try {
					await flush(60);
					expect(Bun.peek.status(receipt)).toBe("fulfilled");
					expect(backend.files.get(sessionFile)).toContain((await receipt).entryId);
					if (flushed) expect(Bun.peek.status(flushed)).toBe("pending");
				} finally {
					await other.release();
					await receipt;
					await flushed;
					await manager.close();
				}
			});
		}

		it("confirms a row while other sessions write all the time", async () => {
			const { backend, storage, manager } = await setup(true);
			const binding = manager.getJournalBinding();
			await manager.appendEntryConfirmed(binding, "seed");
			const others = Array.from({ length: 3 }, (_, index) =>
				SessionManager.create("/other", `/sessions/other-${index}`, storage),
			);
			for (const other of others) await other.ensureOnDisk();
			const append = backend.append.bind(backend);
			const spy = spyOn(backend, "append").mockImplementation(async (file, line) => {
				// Writes of different lengths: some session always has one on the way.
				const turns = 1 + others.findIndex(other => other.getSessionFile() === file);
				for (let turn = 0; turn < turns; turn++) await setImmediate();
				await append(file, line);
			});
			let writing = true;
			const writers = others.map(async other => {
				while (writing) {
					other.appendCustomEntry("note");
					await storage.confirmWrites(other.getSessionFile()!);
				}
			});
			const receipt = manager.appendEntryConfirmed(binding, "row");
			try {
				await flush(200);
				expect(Bun.peek.status(receipt)).toBe("fulfilled");
			} finally {
				writing = false;
				await Promise.all(writers);
				await receipt;
				spy.mockRestore();
				for (const session of [manager, ...others]) await session.close();
			}
		});
	});

	it("confirms a stored row beside a rewrite of its own journal, once that has ended", async () => {
		const { storage, manager } = await setup(true);
		const binding = manager.getJournalBinding();
		const { entryId } = await manager.appendEntryConfirmed(binding, "row");
		const hold = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const write = storage.writeLinesAtomic.bind(storage);
		// The body is still being prepared: the store has queued nothing for the file yet.
		const spy = spyOn(storage, "writeLinesAtomic").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await hold.promise;
			await write(...args);
		});
		const rewriting = manager.setTaskPromptCacheKey("another-key");
		await entered.promise;
		const receipt = manager.confirmEntry(manager.getEntryReference(binding, entryId));
		receipt.catch(() => {});
		try {
			await flush(60);
			expect(Bun.peek.status(receipt)).toBe("pending");
		} finally {
			hold.resolve();
			await rewriting;
			spy.mockRestore();
		}
		expect((await receipt).entryId).toBe(entryId);
		await manager.close();
	});

	it("rejects original entry confirmation after a fork changes its journal", async () => {
		const { manager } = await setup(true);
		const binding = manager.getJournalBinding();
		const receipt = await manager.appendEntryConfirmed(binding, "effect");
		const reference = manager.getEntryReference(binding, receipt.entryId);
		await manager.fork();
		expect(manager.getJournalBinding().journalId).not.toBe(binding.journalId);
		await expect(manager.confirmEntry(reference)).rejects.toThrow("no longer written here");
		await expect(manager.appendEntryConfirmed(binding, "wrong-journal")).rejects.toThrow("no longer written here");
		expect(manager.getEntries().filter(entry => entry.type === "custom")).toMatchObject([{ customType: "effect" }]);
		await manager.close();
	});

	it("does not mint a durable receipt for an explicit in-memory session", async () => {
		const manager = SessionManager.inMemory();
		expect(manager.confirmsRows).toBe(false);
		const binding = manager.getJournalBinding();
		await expect(manager.appendEntryConfirmed(binding, "memory")).rejects.toThrow();
		await manager.close();
	});

	it("does not advance the durable size before the backend confirms the append", async () => {
		const { backend, storage, manager } = await setup(true);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");
		const before = manager.captureState().expectedDiskSize;

		manager.appendMessage({ role: "user", content: "queued turn", timestamp: Date.now() });
		// The publish is still on the wire: the durable record must not lead it.
		expect(manager.captureState().expectedDiskSize).toBe(before);

		await manager.flush();
		await storage.drain();
		expect(manager.captureState().expectedDiskSize).toBe(
			Buffer.byteLength(backend.files.get(sessionFile) ?? "", "utf8"),
		);
		await manager.close();
	});

	it("keeps a rejected append out of the durable size until a later turn recovers it", async () => {
		const { backend, storage, manager, sessionFile, user, durableSize } = await setup(true);
		const before = durableSize();
		const storedBefore = backend.files.get(sessionFile);
		backend.failAppends = 1;
		user("lost turn");

		// Settle the backend rejection without flush()'s missing-entry recovery.
		await expect(storage.drain()).rejects.toThrow("transient backend append failure");
		expect(backend.appendCalls).toBe(1);
		expect(durableSize()).toBe(before);
		expect(backend.files.get(sessionFile)).toBe(storedBefore);

		user("recovered turn");
		await manager.flush();
		await storage.drain();
		expect(durableSize()).toBe(Buffer.byteLength(backend.files.get(sessionFile) ?? "", "utf8"));
		const reopened = await reopenIndexed(backend, sessionFile);
		expect(userTurnsOf(reopened.getBranch())).toEqual(["lost turn", "recovered turn"]);
		expect(userTurnsOf(reopened.getEntries())).toEqual(["lost turn", "recovered turn"]);
		await reopened.close();
		await manager.close();
	});

	it("refuses one switch when an indexed append rejects during its writer drain", async () => {
		const backend = new FakeBackend();
		const storage = new DrainRejectingIndexedStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		await manager.ensureOnDisk();
		await storage.drain();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");
		manager.appendMessage({ role: "user", content: "pending turn", timestamp: Date.now() });

		await expect(manager.newSession()).rejects.toThrow("transient backend append failure");

		const nextSessionFile = await manager.newSession();
		expect(nextSessionFile).not.toBe(sessionFile);
	});

	it("continues appending after a rejected maintenance rewrite when earlier turns are durable", async () => {
		const { backend, storage, manager } = await setup(true);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");

		manager.appendMessage({ role: "user", content: "durable turn", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();
		const durableEntry = manager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		if (!durableEntry || durableEntry.type !== "message" || durableEntry.message.role !== "user") {
			throw new Error("expected durable user entry");
		}
		// Maintenance mutates a turn in place before it requests a full rewrite.
		(durableEntry.message as UserMessage).content = "rewritten durable turn";

		backend.failWrites = 1;
		await expect(manager.rewriteEntries()).rejects.toThrow("transient backend write failure");
		await storage.drain().catch(() => {});
		const fullWritesBeforeRecovery = backend.fullWriteCalls;
		const appendsBeforeRecovery = backend.appendCalls;

		// Every append-only entry predates the failed rewrite. The next turn must
		// reach the backend as an append, rather than republishing the journal.
		manager.appendMessage({ role: "user", content: "recovered turn", timestamp: Date.now() });
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});

		expect(backend.fullWriteCalls).toBe(fullWritesBeforeRecovery);
		expect(backend.appendCalls).toBe(appendsBeforeRecovery + 1);
		const body = backend.files.get(sessionFile) ?? "";
		expect(body).toContain("durable turn");
		expect(body).toContain("recovered turn");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
		manager.seal();
		await manager.close();
		expect(backend.fullWriteCalls).toBe(fullWritesBeforeRecovery);
	});

	it("keeps a hot append durable through a following atomic batch", async () => {
		const { manager, user, settle, expectDurable } = await setup(true);
		user("hot turn");
		await manager.appendEntriesAtomically(() => manager.appendCustomEntry("probe", { ok: true }));
		await settle();
		await expectDurable("hot turn", "probe");
	});

	it("recovers a rejected indexed full rewrite instead of staying on an unpublished size", async () => {
		const { backend, user, assistant, settle, expectDurable } = await setup(false);
		backend.failWrites = 1;
		assistant("first turn");
		await settle();
		user("second turn");
		await settle();
		await expectDurable("first turn", "second turn");
	});

	it("keeps a rewrite racing an unconfirmed publish on the confirmed size (hV-oB)", async () => {
		const { backend, manager, sessionFile, user, assistant, settle, durableSize, expectDurable } = await setup(false);
		// The rejected cold rewrite is only a promise: nothing is recorded or exposed as current.
		backend.failWrites = 1;
		assistant("first turn");
		expect(durableSize()).toBeNull();
		expect(manager.captureState().onDisk).toBe(false);
		// The racing turn's cold rewrite carries the last confirmed token and fail-fasts rather than
		// landing as a bare append on the unconfirmed body.
		user("second turn");
		await settle();
		expect(durableSize()).toBeNull();
		expect(backend.files.get(sessionFile)).toBeUndefined();
		user("third turn");
		await settle();
		await expectDurable("first turn", "second turn", "third turn");
	});

	it("rolls back a chained indexed append failure instead of stranding later rewrites (rJDg)", async () => {
		const { backend, user, assistant, settle, expectDurable } = await setup(false);
		assistant("base turn");
		await settle();
		// Two hot appends queue before the first publish fails: the second must not land without the first.
		backend.failAppends = 1;
		user("first queued turn", "second queued turn");
		await settle();
		user("healer turn");
		await settle();
		await expectDurable("base turn", "first queued turn", "second queued turn", "healer turn");
	});

	it("does not mark a superseded deferred rewrite current on confirm (rvEW)", async () => {
		const { backend, manager, sessionFile, user, assistant, settle } = await setup(false);
		assistant("first turn");
		user("second turn");
		await settle();
		await manager.close();
		const body = backend.files.get(sessionFile) ?? "";
		expect(body).toContain("first turn");
		expect(body).toContain("second turn");
	});

	// A maintenance rewrite holds the fence while its publish is on the wire.
	// On a store that publishes later its body is already in the store's index,
	// so an entry recorded then waits and follows the rewrite as one append once
	// it lands (real SQL backends: sql-session-storage-manager.test.ts). When that
	// append fails, the entry's successor (parented to it) must not reach the
	// backend as a bare append: a reload would find a record whose parent is
	// gone. When nothing fails, nothing is reported: the store held the
	// rewrite's own body, not another writer's.
	it.each([
		{ when: "the append that follows the rewrite is refused", rewritesContent: false, failAppends: 1, reports: true },
		{
			// Tool-output pruning changes a durable turn's length in place, so the held
			// publish moves the optimistic index past the last confirmed size.
			when: "the held rewrite moved the store's index past the last confirmed size",
			rewritesContent: true,
			failAppends: 0,
			reports: false,
		},
	])(
		"never lands a successor of an entry recorded during a held rewrite without that entry when $when",
		async ({ rewritesContent, failAppends, reports }) => {
			const { backend, manager, sessionFile, user, assistant, settle, expectDurable } = await setup(true);
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			assistant("seed reply");
			user("before rewrite");
			await settle();
			if (rewritesContent) {
				const durable = manager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "user");
				if (durable?.type !== "message" || durable.message.role !== "user") {
					throw new Error("expected durable user entry");
				}
				(durable.message as UserMessage).content = "pruned before rewrite";
			}
			const hold = Promise.withResolvers<void>();
			backend.holdNextWrite = hold;
			const rewritePublished = manager.rewriteEntries();
			await backend.writeHeld.promise;
			backend.failAppends = failAppends;
			user("fenced append", "after fenced append");
			hold.resolve();
			await rewritePublished.catch(() => {});
			await settle();
			user("later turn 1", "later turn 2");
			await settle();
			// The rejected append the first row is named for ran.
			expect(backend.failAppends).toBeLessThanOrEqual(0);
			const body = backend.files.get(sessionFile) ?? "";
			expect({
				orphaned: orphanedRecords(body),
				stored: ["fenced append", "after fenced append", "later turn 1"].map(text => body.includes(text)),
				reported: errors.length > 0,
			}).toEqual({ orphaned: [], stored: [true, true, true], reported: reports });
			await expectDurable("fenced append", "after fenced append", "later turn 1", "later turn 2");
		},
	);

	// Indexed appends wait for a fenced publish on U instead of racing its
	// optimistic index with a synchronous rewrite. Both rejection and a
	// size-changing successful publish must preserve their successors.
	it.each([
		{ outcome: "the backend rejects the held publish", rejectPublish: true },
		{ outcome: "the edited publish succeeds without a self-conflict", rejectPublish: false },
	])("keeps fenced entries and their successors when $outcome", async ({ rejectPublish }) => {
		const { backend, storage, manager } = await setup(true);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		manager.appendMessage(assistantMessage("seed turn"));
		manager.appendMessage({ role: "user", content: "before rewrite", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();
		// An unchanged body is already durable on readback even when its publish
		// rejects. Publish an edit so the rejection row reaches a real failure.
		const durable = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
		if (!durable || durable.type !== "message" || durable.message.role !== "user") {
			throw new Error("expected durable user entry");
		}
		(durable.message as UserMessage).content = "pruned before rewrite";

		const fullWritesBefore = backend.fullWriteCalls;
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		const rewritePublished = manager.rewriteEntries();
		await backend.writeHeld.promise;
		manager.appendMessage({ role: "user", content: "fenced append", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "after fenced append", timestamp: Date.now() });
		if (rejectPublish) hold.reject(new Error("transient backend write failure"));
		else hold.resolve();
		if (rejectPublish) await expect(rewritePublished).rejects.toThrow("transient backend write failure");
		else await rewritePublished;
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});
		manager.appendMessage({ role: "user", content: "next turn", timestamp: Date.now() });
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});
		await manager.close().catch(() => {});

		expect(orphanedRecords(backend.files.get(sessionFile) ?? "")).toEqual([]);
		const turns = userTurnsOf((await reopenIndexed(backend, sessionFile)).getBranch());
		expect(turns.slice(-3)).toEqual(["fenced append", "after fenced append", "next turn"]);
		if (rejectPublish) expect(errors.length).toBeGreaterThan(0);
		else {
			expect(errors).toEqual([]);
			expect(backend.fullWriteCalls).toBe(fullWritesBefore + 1);
			expect(turns).toEqual(["pruned before rewrite", "fenced append", "after fenced append", "next turn"]);
		}
	});

	it.each(["confirmed", "rejected once"] as const)(
		"reopens the stored title when seal supersedes the rename's second rewrite and close is %s",
		async outcome => {
			const { backend, storage, manager, sessionFile, user } = await setup(true);
			user("before rewrite");
			await manager.flush();
			const hold = Promise.withResolvers<void>();
			const secondWriteStarted = Promise.withResolvers<void>();
			const sealed = Promise.withResolvers<void>();
			const writeTextAtomic = storage.writeTextAtomic.bind(storage);
			let fullWrites = 0;
			const publish = spyOn(storage, "writeTextAtomic").mockImplementation(async (requested, content, options) => {
				if (requested === sessionFile && ++fullWrites === 2) {
					secondWriteStarted.resolve();
					await sealed.promise;
				}
				return writeTextAtomic(requested, content, options);
			});
			backend.holdNextWrite = hold;
			const rewrite = manager.rewriteEntries();
			try {
				await backend.writeHeld.promise;
				user("waiting turn");
				const renamed = manager.setSessionName("renamed during the rewrite", "user").catch(() => false);
				hold.resolve();
				const sealedAtSecondWrite = await Promise.race([
					secondWriteStarted.promise.then(() => true),
					rewrite.then(() => false),
				]);
				manager.seal();
				sealed.resolve();
				await rewrite;
				expect(await renamed).toBe(true);
				expect(sealedAtSecondWrite).toBe(true);
				if (outcome === "rejected once") {
					backend.failWrites = 1;
					await expect(manager.close()).rejects.toThrow("indeterminate");
				}
				await manager.close();

				const body = backend.files.get(sessionFile) ?? "";
				const stored = parseSessionContent(body);
				expect(stored.titleSlot).toMatchObject({ title: "renamed during the rewrite", source: "user" });
				// The parser overlays the slot on the header, so inspect the physical header separately.
				expect(JSON.parse(body.split("\n")[1]!)).toMatchObject({
					type: "session",
					title: "renamed during the rewrite",
					titleSource: "user",
				});
				const reopened = await reopenIndexed(backend, sessionFile);
				expect(reopened.getSessionName()).toBe("renamed during the rewrite");
				expect(reopened.getHeader()).toMatchObject({
					title: "renamed during the rewrite",
					titleSource: "user",
				});
				expect(userTurnsOf(reopened.getBranch())).toEqual(["before rewrite", "waiting turn"]);
				expect(reopened.getEntries().filter(entry => entry.type === "title_change")).toHaveLength(1);
				expect(orphanedRecords(body)).toEqual([]);
				await reopened.close();
			} finally {
				hold.resolve();
				sealed.resolve();
				await rewrite.catch(() => undefined);
				publish.mockRestore();
				await manager.close().catch(() => undefined);
			}
		},
	);

	it("refuses a fail-closed open whose row another process deleted during the cwd probe", async () => {
		const { backend, storage, manager } = await setup(true);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");
		manager.appendMessage(assistantMessage("parked turn"));
		await manager.flush();
		await storage.drain();
		await manager.close();

		// A reviver in another process loads its index while the row still exists.
		const reviverStorage = new IndexedSessionStorage(backend);
		await reviverStorage.initialize();
		// The row is deleted while open() awaits the recorded-cwd probe.
		const probe = spyOn(piUtils, "directoryIsEnterable").mockImplementationOnce(async () => {
			backend.files.delete(sessionFile);
			return true;
		});
		let failure: unknown;
		let probes = 0;
		try {
			await SessionManager.open(sessionFile, "/sessions/proj", reviverStorage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
		} catch (error) {
			failure = error;
		} finally {
			probes = probe.mock.calls.length;
			probe.mockRestore();
		}
		expect(probes).toBe(1);
		expect(piUtils.isEnoent(failure), String(failure)).toBe(true);
		// Failing closed mints nothing at the deleted path.
		await reviverStorage.drain();
		expect(backend.files.has(sessionFile)).toBe(false);
	});
});

/** What a restart of `sessionFile` reads from `backend`, through a fresh index. */
async function reopenIndexed(backend: FakeBackend, sessionFile: string): Promise<SessionManager> {
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return SessionManager.open(sessionFile, "/sessions/proj", storage, { suppressBreadcrumb: true });
}

const userTurnsOf = (entries: readonly SessionEntry[]) =>
	entries.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));

/** An indexed session whose backend holds an assistant turn and the user turn "before". */
async function seededIndexedSession() {
	const made = await setup(true);
	made.manager.appendMessage(assistantMessage("seed"));
	made.manager.appendMessage({ role: "user", content: "before", timestamp: Date.now() });
	await made.manager.flush();
	await made.storage.drain();
	const sessionFile = made.manager.getSessionFile();
	if (!sessionFile) throw new Error("expected a session file");
	return { ...made, sessionFile };
}

async function settle(manager: SessionManager, storage: IndexedSessionStorage): Promise<void> {
	await manager.flush().catch(() => {});
	await storage.drain().catch(() => {});
}

describe("indexed session turns while every whole-journal publish fails", () => {
	it.each([
		{
			change: "an in-place entry edit followed by rewriteEntries()",
			apply: async (manager: SessionManager) => {
				const entry = manager.getEntries().find(e => e.type === "message" && e.message.role === "user");
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("expected a user entry");
				(entry.message as UserMessage).content = "edited in place";
				await manager.rewriteEntries().catch(() => {});
			},
		},
		{
			change: "a header change",
			apply: async (manager: SessionManager) => {
				await manager.addWorkspaceDirectory("/extra-workspace-root").catch(() => {});
			},
		},
	])("saves the next turns after $change", async ({ apply }) => {
		const { backend, storage, manager, sessionFile } = await seededIndexedSession();
		backend.failWrites = Number.POSITIVE_INFINITY;
		await apply(manager);
		await storage.drain().catch(() => {});

		for (const turn of ["t1", "t2", "t3"])
			manager.appendMessage({ role: "user", content: turn, timestamp: Date.now() });
		await settle(manager, storage);

		const reopened = await reopenIndexed(backend, sessionFile);
		expect(userTurnsOf(reopened.getBranch()).slice(-3)).toEqual(["t1", "t2", "t3"]);
	});
});

describe("indexed entries that missed the backend while whole-journal publishes fail", () => {
	it("appends a turn whose append the backend rejected before the next turn", async () => {
		const { backend, storage, manager, sessionFile } = await seededIndexedSession();
		backend.failWrites = Number.POSITIVE_INFINITY;
		backend.failAppends = 1;
		manager.appendMessage({ role: "user", content: "missing", timestamp: Date.now() });
		await settle(manager, storage);
		manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
		await settle(manager, storage);

		const reopened = await reopenIndexed(backend, sessionFile);
		expect(userTurnsOf(reopened.getBranch())).toEqual(["before", "missing", "after"]);
		expect(orphanedRecords(backend.files.get(sessionFile) ?? "")).toEqual([]);
	});

	it("records two turns appended before the first confirms exactly once each", async () => {
		const { backend, storage, manager, sessionFile } = await seededIndexedSession();
		manager.appendMessage({ role: "user", content: "t1", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "t2", timestamp: Date.now() });
		await settle(manager, storage);
		manager.appendMessage({ role: "user", content: "t3", timestamp: Date.now() });
		await settle(manager, storage);

		const reopened = await reopenIndexed(backend, sessionFile);
		expect(userTurnsOf(reopened.getEntries())).toEqual(["before", "t1", "t2", "t3"]);
		expect(userTurnsOf(reopened.getBranch())).toEqual(["before", "t1", "t2", "t3"]);
	});

	it("re-appends both of two unconfirmed turns once the first one's append is rejected", async () => {
		const { backend, storage, manager, sessionFile } = await seededIndexedSession();
		backend.failWrites = Number.POSITIVE_INFINITY;
		backend.failAppends = 1;
		manager.appendMessage({ role: "user", content: "t1", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "t2", timestamp: Date.now() });
		await settle(manager, storage);
		manager.appendMessage({ role: "user", content: "t3", timestamp: Date.now() });
		await settle(manager, storage);

		const reopened = await reopenIndexed(backend, sessionFile);
		expect(userTurnsOf(reopened.getEntries())).toEqual(["before", "t1", "t2", "t3"]);
		expect(userTurnsOf(reopened.getBranch())).toEqual(["before", "t1", "t2", "t3"]);
	});

	it("lets close() append a turn whose append the backend rejected, while whole-journal publishes fail", async () => {
		const { backend, manager, sessionFile } = await seededIndexedSession();
		backend.failWrites = Number.POSITIVE_INFINITY;
		backend.failAppends = 1;
		manager.appendMessage({ role: "user", content: "missing", timestamp: Date.now() });

		await expect(manager.close()).resolves.toBeUndefined();
		const reopened = await reopenIndexed(backend, sessionFile);
		expect(userTurnsOf(reopened.getBranch())).toEqual(["before", "missing"]);
	});

	it("keeps a title change on the branch after its append and fallback publish both failed", async () => {
		const { backend, storage, manager, sessionFile } = await seededIndexedSession();
		backend.failWrites = Number.POSITIVE_INFINITY;
		backend.failAppends = 1;
		await manager.setSessionName("new title", "user").catch(() => false);
		await settle(manager, storage);
		manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
		await settle(manager, storage);

		const branch = (await reopenIndexed(backend, sessionFile)).getBranch();
		expect(userTurnsOf(branch)).toEqual(["before", "after"]);
		expect(branch.at(-2)).toMatchObject({ type: "title_change", title: "new title" });
	});
});

describe("an indexed session started while the previous session's publish is still on the wire", () => {
	it("keeps saving its turns after the previous session's publish confirms, while whole-journal publishes fail", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		manager.appendMessage(assistantMessage("previous session"));
		await backend.writeHeld.promise;

		const next = await manager.newSession();
		if (!next) throw new Error("expected a new session file");
		manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		await storage.confirmWrites(next);
		// The previous session's publish confirms only now, after the new
		// session has its own durable frontier.
		hold.resolve();
		await storage.drain().catch(() => {});

		backend.failWrites = Number.POSITIVE_INFINITY;
		manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
		await expect(manager.flush()).resolves.toBeUndefined();
		expect(userTurnsOf((await reopenIndexed(backend, next)).getBranch())).toEqual(["first", "second"]);
	});
});

/**
 * Holds the next writer flush's confirmation until released, after the append
 * itself landed; `undelayedConfirmed` resolves once a flush confirms while
 * that one is held. `confirmations` holds every flush the manager awaited.
 */
class DelayedConfirmationStorage extends IndexedSessionStorage {
	delayNextConfirmation = false;
	readonly confirmationHeld = Promise.withResolvers<void>();
	readonly releaseConfirmation = Promise.withResolvers<void>();
	readonly undelayedConfirmed = Promise.withResolvers<void>();
	readonly confirmations: Promise<void>[] = [];
	#holding = false;

	override openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }) {
		const writer = super.openWriter(path, options);
		const flush = writer.flush.bind(writer);
		writer.flush = () => {
			const delayed = this.delayNextConfirmation;
			this.delayNextConfirmation = false;
			const confirmation = (async () => {
				await flush();
				if (!delayed) {
					if (this.#holding) queueMicrotask(() => this.undelayedConfirmed.resolve());
					return;
				}
				this.#holding = true;
				this.confirmationHeld.resolve();
				await this.releaseConfirmation.promise;
				this.#holding = false;
			})();
			this.confirmations.push(confirmation);
			return confirmation;
		};
		return writer;
	}
}

describe("indexed append confirmations that arrive out of order", () => {
	it("keep both confirmed turns when a later append fails and whole-journal publishes fail", async () => {
		const backend = new FakeBackend();
		const storage = new DelayedConfirmationStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		await manager.ensureOnDisk();
		manager.appendMessage(assistantMessage("seed"));
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");

		storage.delayNextConfirmation = true;
		manager.appendMessage({ role: "user", content: "confirmed late", timestamp: Date.now() });
		await storage.confirmationHeld.promise;
		manager.appendMessage({ role: "user", content: "confirmed early", timestamp: Date.now() });
		// The second append's confirmation settles before the first one's.
		await storage.undelayedConfirmed.promise;
		storage.releaseConfirmation.resolve();
		await manager.flush();

		backend.failWrites = Number.POSITIVE_INFINITY;
		backend.failAppends = 1;
		manager.appendMessage({ role: "user", content: "rejected", timestamp: Date.now() });
		await storage.drain().catch(() => {});
		manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });

		await expect(manager.flush()).resolves.toBeUndefined();
		expect(userTurnsOf((await reopenIndexed(backend, sessionFile)).getBranch())).toEqual([
			"confirmed late",
			"confirmed early",
			"rejected",
			"after",
		]);
	});

	it.each(["working", "failing"] as const)(
		"keep a turn that confirmed ahead of a held one when a later append is rejected (whole-journal publishes %s)",
		async rewrites => {
			const backend = new FakeBackend();
			const storage = new DelayedConfirmationStorage(backend);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			await manager.ensureOnDisk();
			manager.appendMessage(assistantMessage("seed"));
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("expected a session file");
			if (rewrites === "failing") backend.failWrites = Number.POSITIVE_INFINITY;

			storage.delayNextConfirmation = true;
			manager.appendMessage({ role: "user", content: "confirmed late", timestamp: Date.now() });
			await storage.confirmationHeld.promise;
			manager.appendMessage({ role: "user", content: "confirmed early", timestamp: Date.now() });
			await storage.undelayedConfirmed.promise;
			// The backend rejects the next append while the first confirmation is still held.
			const held = storage.confirmations.length - 2;
			backend.failAppends = 1;
			manager.appendMessage({ role: "user", content: "rejected", timestamp: Date.now() });
			await Promise.allSettled(storage.confirmations.slice(held + 1));
			storage.releaseConfirmation.resolve();
			await Promise.allSettled(storage.confirmations);

			manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
			await settle(manager, storage);
			manager.appendMessage({ role: "user", content: "after2", timestamp: Date.now() });
			await expect(manager.flush()).resolves.toBeUndefined();
			expect(userTurnsOf((await reopenIndexed(backend, sessionFile)).getBranch())).toEqual([
				"confirmed late",
				"confirmed early",
				"rejected",
				"after",
				"after2",
			]);
		},
	);
});

describe("an indexed durably discarded entry", () => {
	async function sessionWithDiscardableTurn() {
		const session = await seededIndexedSession();
		const discardedId = session.manager.appendMessage(assistantMessage("discarded turn"));
		session.manager.appendServiceTierChange({ openai: "priority" });
		await settle(session.manager, session.storage);
		return { ...session, discardedId };
	}

	/**
	 * What a restart reads after the discard: a branch without the discarded
	 * turn that keeps its service tier and every later turn, and totals that
	 * still count the discarded turn's billed usage, because the turn stays in
	 * the journal off the branch.
	 */
	async function expectDiscardSurvivesRestart(
		backend: FakeBackend,
		sessionFile: string,
		discardedId: string,
		usageBeforeDiscard: UsageStatistics,
	) {
		const reopened = await reopenIndexed(backend, sessionFile);
		const branch = reopened.getBranch();
		expect(branch.some(entry => entry.id === discardedId)).toBe(false);
		expect(branch.flatMap(entry => (entry.type === "service_tier_change" ? [entry.serviceTier] : []))).toContainEqual(
			{
				openai: "priority",
			},
		);
		expect(userTurnsOf(branch)).toEqual(["before", "after", "after2"]);
		expect(reopened.getEntries().some(entry => entry.id === discardedId)).toBe(true);
		expect(reopened.getUsageStatistics()).toEqual(usageBeforeDiscard);
	}

	it("is appended alone, so it survives a restart while every whole-journal publish fails", async () => {
		const { backend, storage, manager, sessionFile, discardedId } = await sessionWithDiscardableTurn();
		const usageBeforeDiscard = manager.getUsageStatistics();
		backend.failWrites = Number.POSITIVE_INFINITY;
		const fullWritesBefore = backend.fullWriteCalls;
		await expect(manager.discardEntryDurably(discardedId)).resolves.toBeUndefined();
		await settle(manager, storage);
		expect(backend.fullWriteCalls).toBe(fullWritesBefore);
		manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "after2", timestamp: Date.now() });
		await settle(manager, storage);

		await expectDiscardSurvivesRestart(backend, sessionFile, discardedId, usageBeforeDiscard);
	});

	it("stays discarded after its publish failed once and the backend healed", async () => {
		const { backend, storage, manager, sessionFile, discardedId } = await sessionWithDiscardableTurn();
		const usageBeforeDiscard = manager.getUsageStatistics();
		backend.failWrites = 1;
		await manager.discardEntryDurably(discardedId).catch(() => {});
		await settle(manager, storage);
		manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "after2", timestamp: Date.now() });
		await settle(manager, storage);

		await expectDiscardSurvivesRestart(backend, sessionFile, discardedId, usageBeforeDiscard);
	});

	it("stays discarded when queued behind a held publish and its own publish failed", async () => {
		const { backend, storage, manager, sessionFile, discardedId } = await sessionWithDiscardableTurn();
		const usageBeforeDiscard = manager.getUsageStatistics();
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		const unrelated = manager.rewriteEntries();
		await backend.writeHeld.promise;
		const discard = manager.discardEntryDurably(discardedId);
		backend.failWrites = 1;
		hold.resolve();
		await unrelated.catch(() => {});
		await discard.catch(() => {});
		await settle(manager, storage);
		manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "after2", timestamp: Date.now() });
		await settle(manager, storage);

		await expectDiscardSurvivesRestart(backend, sessionFile, discardedId, usageBeforeDiscard);
	});
});

describe("an indexed backlog of entries the backend rejected", () => {
	/** About half a MiB serialized: whole entries, several to a chunk. */
	const payload = "x".repeat(499_000);
	/** Enough entries for about three chunks. */
	const backlog = Math.ceil((3 * SESSION_TAIL_APPEND_CHUNK_BYTES) / payload.length);
	const wholeBacklog = Array.from({ length: backlog }, (_, i) => i);

	/** The backlog indexes the backend holds, in file order, duplicates included. */
	function backlogOnBackend(backend: FakeBackend, sessionFile: string): number[] {
		return parseSessionContent(backend.files.get(sessionFile) ?? "").entries.flatMap(entry => {
			if (entry.type !== "custom" || entry.customType !== "backlog") return [];
			const data = entry.data;
			return data && typeof data === "object" && "i" in data && typeof data.i === "number" ? [data.i] : [];
		});
	}

	it("is appended in confirmed chunks, and a rejected middle chunk is re-sent from the last confirmed one", async () => {
		const { backend, storage, manager, sessionFile } = await seededIndexedSession();
		backend.failWrites = Number.POSITIVE_INFINITY;
		backend.failAppends = 1;
		for (let i = 0; i < backlog; i++) manager.appendCustomEntry("backlog", { i, payload });
		backend.appendBytes.length = 0;
		// The heal's first chunk lands and its second is rejected.
		backend.rejectAppendAfter = 1;

		await expect(manager.flush()).rejects.toThrow("transient backend append failure");
		const kept = backlogOnBackend(backend, sessionFile);
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.length).toBeLessThan(backlog);
		expect(kept).toEqual(wholeBacklog.slice(0, kept.length));

		await expect(manager.flush()).resolves.toBeUndefined();
		expect(backlogOnBackend(backend, sessionFile)).toEqual(wholeBacklog);
		expect(Math.max(...backend.appendBytes)).toBeLessThanOrEqual(
			SESSION_TAIL_APPEND_CHUNK_BYTES + payload.length + 1024,
		);

		// The frontier covers the whole journal, so the next turn is a plain
		// append although every whole-journal publish still fails.
		manager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
		await expect(manager.flush()).resolves.toBeUndefined();
		await storage.drain();
		const branch = (await reopenIndexed(backend, sessionFile)).getBranch();
		expect(userTurnsOf(branch)).toEqual(["before", "after"]);
		expect(branch.at(-2)).toMatchObject({ type: "custom", data: { i: backlog - 1 } });
	});
});
