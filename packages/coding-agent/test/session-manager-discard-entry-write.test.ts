/**
 * `SessionManager.discardEntry` writes a drop's marker through the manager's synchronous write path and returns
 * what storage established about the marker's FIRST journal write: the store's own mark on the first storage call
 * whose payload carried it. `discardEntryInWriteOrder` goes on without the journal rewrite `discardEntryDurably`
 * awaits, except after a refusal of that first write, where it awaits the same rewrite.
 *
 * These rows need the new API, so they run only on a tree that has it.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { BLOB_PREFIX } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { JournalOutcome } from "@oh-my-pi/pi-coding-agent/session/journal-publication";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	SessionLockError,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

afterEach(() => {
	vi.restoreAllMocks();
});

const MARKER_KIND = '"kind":"discarded-entry-branch"';
const DROP_FAILED = "The store did not take the drop of a failed turn";

function noSpace(detail: string): Error {
	return Object.assign(new Error(`ENOSPC: no space left on device, ${detail}`), { code: "ENOSPC" });
}

type WriteKind = "append" | "sync" | "atomic";

/** The receipt a storage call carries, as the store marks it. */
type Evidence = { refused(error: unknown): void } | undefined;

/**
 * A memory store whose writes a row scripts: `decide` returns the error a write is refused with (the store marks
 * the write's receipt refused, then throws it), `"unmarked"` to throw without marking (a store that reports
 * nothing), `"conflict"` or `"lock"` to throw a write conflict or a held publish lock the store marks refused, or
 * undefined to take it. Every write is recorded with what happened to it. `holdAtomic` holds the next whole-journal
 * rewrite until `release()`.
 */
class ScriptedStore extends MemorySessionStorage {
	decide: ((kind: WriteKind, payload: string) => Error | "unmarked" | "conflict" | "lock" | undefined) | undefined;
	readonly writes: { kind: WriteKind; marker: boolean; result: string }[] = [];
	/** Every error a synchronous whole write threw, the memory store's own size conflicts included. */
	readonly thrown: Error[] = [];
	/** Called inside the writer's failing call, as a writer that reports its failure to `onError` does. */
	reportInsideCall = false;
	holdAtomic = false;
	#gate: PromiseWithResolvers<void> | undefined;
	readonly atomicHeld = Promise.withResolvers<void>();

	release(): void {
		this.#gate?.resolve();
	}

	#apply(kind: WriteKind, p: string, payload: string, receipt: Evidence, onError?: (error: Error) => void): void {
		const verdict = this.decide?.(kind, payload);
		const marker = payload.includes(MARKER_KIND);
		if (verdict === undefined) {
			this.writes.push({ kind, marker, result: "taken" });
			return;
		}
		const error =
			verdict === "conflict"
				? new SessionWriteConflictError(p, 0, 1)
				: verdict === "lock"
					? new SessionLockError(p, "held by another process")
					: verdict === "unmarked"
						? noSpace("unmarked")
						: verdict;
		this.writes.push({ kind, marker, result: verdict === "unmarked" ? "unmarked" : error.message });
		if (verdict !== "unmarked") receipt?.refused(error);
		if (this.reportInsideCall) onError?.(error);
		throw error;
	}

	override writeTextSync(p: string, content: string, options?: SessionStorageWriteOptions): void {
		try {
			this.#apply("sync", p, content, options?.receipt);
			super.writeTextSync(p, content, options);
		} catch (error) {
			this.thrown.push(error as Error);
			throw error;
		}
	}

	override async writeTextAtomic(p: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (this.holdAtomic) {
			this.holdAtomic = false;
			this.#gate = Promise.withResolvers<void>();
			this.atomicHeld.resolve();
			await this.#gate.promise;
		}
		if (options?.commitGuard && !options.commitGuard()) return super.writeTextAtomic(p, content, options);
		this.#apply("atomic", p, content, options?.receipt);
		// The synchronous write the memory store's atomic one runs is this one's, already decided above.
		const decide = this.decide;
		this.decide = undefined;
		try {
			return await super.writeTextAtomic(p, content, options);
		} finally {
			this.decide = decide;
		}
	}

	override openWriter(
		p: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(p, options);
		const appendSync = writer.appendSync!.bind(writer);
		writer.appendSync = (line, appendOptions) => {
			this.#apply("append", p, line, appendOptions?.receipt, options?.onError);
			appendSync(line, appendOptions);
		};
		return writer;
	}
}

interface Session {
	store: ScriptedStore;
	manager: SessionManager;
	file: string;
	/** The assistant turn the row drops. */
	droppedId: string;
}

/** A persisted session with one ordinary turn and a failed assistant turn after it, all on the store. */
function session(): Session {
	const store = new ScriptedStore();
	const manager = SessionManager.create("/cwd", "/sessions/proj", store);
	manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
	manager.appendMessage(createAssistantMessage("seeded"));
	manager.appendMessage({ role: "user", content: "go", timestamp: Date.now() });
	const droppedId = manager.appendMessage({ ...createAssistantMessage(""), content: [], stopReason: "stop" });
	return { store, manager, file: manager.getSessionFile()!, droppedId };
}

/** The journal's record types in order, with the marker and the dropped turn named. */
function journal(s: Session): string[] {
	return s.store
		.readTextSync(s.file)
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as { type: string; id?: string; details?: { kind?: string } })
		.filter(record => record.type !== "title" && record.type !== "session")
		.map(record =>
			record.id === s.droppedId
				? "dropped"
				: record.details?.kind === "discarded-entry-branch"
					? "marker"
					: record.type,
		);
}

/** One turn of the event loop: every microtask queued before it has run. No duration. */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Whether `promise` settles within `turns` event-loop turns (counted, never timed). */
async function settlesWithin(promise: Promise<unknown>, turns = 200): Promise<boolean> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let turn = 0; turn < turns && !settled; turn++) await nextTurn();
	return settled;
}

const refusesMarker =
	(times: number) =>
	(_kind: WriteKind, payload: string): Error | undefined => {
		if (!payload.includes(MARKER_KIND) || times <= 0) return undefined;
		times--;
		return noSpace("marker");
	};

describe("discardEntry: the outcome of the marker's first journal write", () => {
	it("a marker that lands reads committed, after the dropped turn and its usage in the journal", () => {
		const s = session();
		const outcome = s.manager.discardEntry(s.droppedId);
		expect(outcome).toEqual({ kind: "committed" });
		expect(journal(s).slice(-3)).toEqual(["dropped", "model_usage", "marker"]);
		expect(s.manager.getBranch().map(entry => entry.id)).not.toContain(s.droppedId);
	});

	it("a marker the store refuses reads refused, with the store's own error", () => {
		const s = session();
		s.store.decide = refusesMarker(1);
		const outcome = s.manager.discardEntry(s.droppedId) as Extract<JournalOutcome, { kind: "refused" }>;
		expect(outcome.kind).toBe("refused");
		expect(outcome.error.message).toBe("ENOSPC: no space left on device, marker");
	});

	it("an observer's later write that sends the marker again does not change a refusal", () => {
		const s = session();
		s.store.decide = refusesMarker(1);
		let observerWrote = false;
		s.manager.onPersistenceError(() => {
			if (observerWrote) return;
			observerWrote = true;
			s.manager.appendCustomEntry("observer", {});
		});
		const outcome = s.manager.discardEntry(s.droppedId);
		expect(observerWrote).toBe(true);
		// The observer's write was a whole rewrite that carried the marker, and the store took it.
		expect(s.store.writes.filter(write => write.marker).map(write => `${write.kind}:${write.result}`)).toEqual([
			"append:ENOSPC: no space left on device, marker",
			"sync:taken",
		]);
		expect(outcome?.kind).toBe("refused");
	});

	it("a write the store makes inside the marker's own failing call does not decide it", () => {
		const s = session();
		// The store marks nothing on the marker's append and reports the failure from inside the call, where the
		// manager's persistence observer writes the marker again and the store takes that write.
		let first = true;
		s.store.decide = (kind, payload) => {
			if (kind !== "append" || !payload.includes(MARKER_KIND) || !first) return undefined;
			first = false;
			return "unmarked";
		};
		s.store.reportInsideCall = true;
		let observerWrote = false;
		s.manager.onPersistenceError(() => {
			if (observerWrote) return;
			observerWrote = true;
			s.manager.appendCustomEntry("observer", {});
		});
		const outcome = s.manager.discardEntry(s.droppedId);
		expect(observerWrote).toBe(true);
		expect(s.store.writes.filter(write => write.marker).map(write => `${write.kind}:${write.result}`)).toEqual([
			"append:unmarked",
			"sync:taken",
		]);
		expect(outcome?.kind).toBe("unresolved");
	});

	it("an append observer's refused write after the marker landed does not make it a refusal", () => {
		const s = session();
		let refuseNext = false;
		s.store.decide = () => {
			if (!refuseNext) return undefined;
			refuseNext = false;
			return noSpace("observer");
		};
		s.manager.onEntryAppended = entry => {
			if (entry.type !== "branch_summary") return;
			refuseNext = true;
			s.manager.appendCustomEntry("observer", {});
		};
		const outcome = s.manager.discardEntry(s.droppedId);
		expect(s.store.writes.at(-1)).toEqual({
			kind: "append",
			marker: false,
			result: "ENOSPC: no space left on device, observer",
		});
		expect(outcome).toEqual({ kind: "committed" });
	});

	it("an older latched failure does not hide a marker whose own write lands", () => {
		const s = session();
		// The store refuses every write until the first that carries the marker: the latch is older than it.
		let refusing = true;
		s.store.decide = (_kind, payload) => {
			if (payload.includes(MARKER_KIND)) refusing = false;
			return refusing ? noSpace("before the marker") : undefined;
		};
		const from = s.store.writes.length;
		s.manager.appendCustomEntry("before", {});
		const outcome = s.manager.discardEntry(s.droppedId);
		// The refused append latched the failure; the marker's first write is then the whole rewrite that heals it.
		expect(s.store.writes.slice(from).map(write => `${write.kind}:${write.marker}:${write.result}`)).toEqual([
			"append:false:ENOSPC: no space left on device, before the marker",
			"sync:true:taken",
		]);
		expect(outcome).toEqual({ kind: "committed" });
	});

	it("an older latched failure does not stand in for the marker's own refusal", () => {
		const s = session();
		s.store.decide = (_kind, payload) => noSpace(payload.includes(MARKER_KIND) ? "marker" : "before the marker");
		s.manager.appendCustomEntry("before", {});
		const outcome = s.manager.discardEntry(s.droppedId) as Extract<JournalOutcome, { kind: "refused" }>;
		expect(outcome.kind).toBe("refused");
		expect(outcome.error.message).toBe("ENOSPC: no space left on device, marker");
	});

	it("a write conflict a recovery takes over is no refusal: the retried write decides", () => {
		const s = session();
		// A failure latched before the drop makes the marker's first write a whole rewrite.
		let refusing = true;
		s.store.decide = (_kind, payload) => {
			if (payload.includes(MARKER_KIND)) refusing = false;
			return refusing ? noSpace("before the marker") : undefined;
		};
		s.manager.appendCustomEntry("before", {});
		// Another writer appended to the journal: the marker's rewrite meets a size conflict and adopts its entry.
		const header = JSON.parse(
			s.store
				.readTextSync(s.file)
				.split("\n")
				.find(line => line.includes('"type":"session"'))!,
		) as { id: string };
		expect(header.id).toBe(s.manager.getSessionId());
		s.store.appendSync(
			s.file,
			`${JSON.stringify({ type: "custom", customType: "foreign", id: "foreign01", parentId: null, timestamp: new Date().toISOString() })}\n`,
		);
		const outcome = s.manager.discardEntry(s.droppedId);
		expect(s.store.writes.filter(write => write.marker).map(write => `${write.kind}:${write.result}`)).toEqual([
			"sync:taken",
			"sync:taken",
		]);
		expect(s.manager.getEntries().some(entry => entry.id === "foreign01")).toBe(true);
		expect(outcome).toEqual({ kind: "committed" });
	});

	it("a write conflict no recovery takes over, which the session latches, reads refused with the conflict", () => {
		const s = session();
		s.store.decide = (kind, payload) => (kind === "append" && payload.includes(MARKER_KIND) ? "conflict" : undefined);
		const failures: Error[] = [];
		s.manager.onPersistenceError(error => failures.push(error));
		const outcome = s.manager.discardEntry(s.droppedId) as Extract<JournalOutcome, { kind: "refused" }>;
		expect(failures).toHaveLength(1);
		expect(failures[0]).toBeInstanceOf(SessionWriteConflictError);
		expect(outcome.kind).toBe("refused");
		expect(outcome.error).toBe(failures[0]!);
	});

	it("a held lock no recovery takes over, which the session latches, reads refused with the lock error", () => {
		const s = session();
		s.store.decide = (kind, payload) => (kind === "append" && payload.includes(MARKER_KIND) ? "lock" : undefined);
		const outcome = s.manager.discardEntry(s.droppedId) as Extract<JournalOutcome, { kind: "refused" }>;
		expect(outcome.kind).toBe("refused");
		expect(outcome.error).toBeInstanceOf(SessionLockError);
	});

	it.each([
		["append", "write conflict", "no persistence observer writes after it"],
		["append", "write conflict", "a persistence observer's write after it lands the marker"],
		["append", "held lock", "no persistence observer writes after it"],
		["append", "held lock", "a persistence observer's write after it lands the marker"],
		["whole rewrite", "held lock", "no persistence observer writes after it"],
		["whole rewrite", "held lock", "a persistence observer's write after it lands the marker"],
	] as const)(
		"a marker's %s meets a %s no recovery takes over, and %s: refused with that fault",
		async (path, fault, observer) => {
			const s = session();
			const kind: WriteKind = path === "append" ? "append" : "sync";
			const lands = observer.startsWith("a persistence observer");
			let faulted = false;
			s.store.decide = (writeKind, payload) => {
				if (faulted || writeKind !== kind || !payload.includes(MARKER_KIND)) return undefined;
				faulted = true;
				return fault === "write conflict" ? "conflict" : "lock";
			};
			const heard: Error[] = [];
			s.manager.onPersistenceError(error => {
				heard.push(error);
				// The observer's own entry goes out in a whole rewrite that carries the marker, and the store takes it.
				if (lands && heard.length === 1) s.manager.appendCustomEntry("observer-after-fault", {});
			});
			// The dropped entry has no usage entry to write first, so a header change, which marks the journal for a
			// whole rewrite and runs it later, makes the marker's write a whole synchronous rewrite.
			const droppedId = path === "append" ? s.droppedId : s.manager.appendCustomEntry("discarded-entry", {});
			const headerRewrite =
				path === "whole rewrite"
					? s.manager.setTaskPromptCacheKey("whole-rewrite").catch(() => undefined)
					: undefined;
			const outcome = s.manager.discardEntry(droppedId);
			await headerRewrite;

			// The controls: the marker's first write met the fault, the session latched it once and its observers heard
			// it, and the observer's write, where it ran, took the marker to the journal.
			const markerWrites = s.store.writes.filter(write => write.marker);
			expect(markerWrites[0]?.kind).toBe(kind);
			expect(markerWrites[0]?.result).toBe(heard[0]?.message);
			expect(heard.map(error => error.name)).toEqual([
				fault === "write conflict" ? "SessionWriteConflictError" : "SessionLockError",
			]);
			expect(markerWrites.slice(1).map(write => write.result)).toEqual(lands ? ["taken"] : []);
			expect(journal(s).includes("marker")).toBe(lands);
			// No recovery took the fault over: it decides. The observer's write after it is the observer's.
			expect(outcome).toEqual({ kind: "refused", error: heard[0] });
		},
	);

	it("a session that writes nothing leaves the marker unresolved; an unknown entry reads undefined", () => {
		const manager = SessionManager.inMemory("/cwd");
		manager.appendMessage({ role: "user", content: "go", timestamp: Date.now() });
		const droppedId = manager.appendMessage(createAssistantMessage("x"));
		expect(manager.discardEntry("no-such-entry")).toBeUndefined();
		expect(manager.discardEntry(droppedId)).toEqual({ kind: "unresolved" });
	});
});

/** An indexed backend in memory whose next whole-journal write can be held. */
class HoldingBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	holdNextWrite: PromiseWithResolvers<void> | undefined;
	readonly writeHeld = Promise.withResolvers<void>();
	async init(): Promise<void> {}
	async loadIndex() {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(): Promise<[string, string]> {
		throw new Error("not exercised");
	}
	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string, _mtimeMs: number, _title?: unknown, expectedSize?: number | null) {
		const hold = this.holdNextWrite;
		if (hold && content.includes(MARKER_KIND)) {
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
	async updateSessionTitle(): Promise<void> {
		throw new Error("not exercised");
	}
	async truncate(): Promise<void> {
		throw new Error("not exercised");
	}
	async remove(): Promise<void> {
		throw new Error("not exercised");
	}
	async move(): Promise<void> {
		throw new Error("not exercised");
	}
}

describe("discardEntryInWriteOrder: what the drop waits for", () => {
	it("goes on while the store holds the rewrite of a marker that landed; the rewrite lands after", async () => {
		const s = session();
		s.store.holdAtomic = true;
		const drop = s.manager.discardEntryInWriteOrder(s.droppedId);
		await s.store.atomicHeld.promise;
		expect(await settlesWithin(drop)).toBe(true);
		const next = s.manager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
		s.store.release();
		await s.manager.flush();
		const records = journal(s);
		expect(records.indexOf("marker")).toBeLessThan(records.lastIndexOf("message"));
		expect(s.manager.getEntries().at(-1)?.id).toBe(next);
	});

	it("goes on while the rewrite is held on a store that defers its publishes (an unresolved marker)", async () => {
		const backend = new HoldingBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("seeded"));
		await manager.flush();
		const droppedId = manager.appendMessage(createAssistantMessage("dropped"));
		await manager.flush();
		expect(manager.discardEntry(droppedId)?.kind).toBe("unresolved");
		await manager.flush();

		const secondId = manager.appendMessage(createAssistantMessage("dropped too"));
		await manager.flush();
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		const drop = manager.discardEntryInWriteOrder(secondId);
		await backend.writeHeld.promise;
		expect(await settlesWithin(drop)).toBe(true);
		hold.resolve();
		await manager.flush();
		await storage.drain();
		expect(backend.files.get(manager.getSessionFile()!)).toContain(MARKER_KIND);
	});

	it("a marker the store refused waits for the held rewrite, then goes on when the store took a later write", async () => {
		const s = session();
		s.store.decide = refusesMarker(1);
		let observerWrote = false;
		s.manager.onPersistenceError(() => {
			if (observerWrote) return;
			observerWrote = true;
			s.manager.appendCustomEntry("observer", {});
		});
		s.store.holdAtomic = true;
		const drop = s.manager.discardEntryInWriteOrder(s.droppedId);
		await s.store.atomicHeld.promise;
		expect(await settlesWithin(drop)).toBe(false);
		s.store.release();
		await drop;
		expect(journal(s)).toContain("marker");
	});

	it("a marker the store keeps refusing throws where discardEntryDurably throws", async () => {
		const s = session();
		s.store.decide = (_kind, payload) => (payload.includes(MARKER_KIND) ? noSpace("marker") : undefined);
		await expect(s.manager.discardEntryInWriteOrder(s.droppedId)).rejects.toThrow(
			"ENOSPC: no space left on device, marker",
		);
		const t = session();
		t.store.decide = (_kind, payload) => (payload.includes(MARKER_KIND) ? noSpace("marker") : undefined);
		await expect(t.manager.discardEntryDurably(t.droppedId)).rejects.toThrow(
			"ENOSPC: no space left on device, marker",
		);
	});

	it("a write conflict the session latches at the marker throws where discardEntryDurably throws", async () => {
		const conflictAtMarker = (kind: WriteKind, payload: string) =>
			kind === "append" && payload.includes(MARKER_KIND) ? ("conflict" as const) : undefined;
		const s = session();
		s.store.decide = conflictAtMarker;
		await expect(s.manager.discardEntryInWriteOrder(s.droppedId)).rejects.toThrow(
			"Session file changed before rewrite",
		);
		const t = session();
		t.store.decide = conflictAtMarker;
		await expect(t.manager.discardEntryDurably(t.droppedId)).rejects.toThrow("Session file changed before rewrite");
	});

	it("a rewrite that fails is logged with the session id and latched, and the drop does not reject", async () => {
		const warnings: { message: string; fields: unknown }[] = [];
		vi.spyOn(logger, "warn").mockImplementation(((message: string, fields?: unknown) => {
			warnings.push({ message, fields });
		}) as typeof logger.warn);
		const s = session();
		s.store.decide = kind => (kind === "atomic" ? noSpace("rewrite") : undefined);
		const failures: string[] = [];
		s.manager.onPersistenceError(error => failures.push(error.message));
		await s.manager.discardEntryInWriteOrder(s.droppedId);
		await expect(s.manager.flush()).rejects.toThrow("ENOSPC: no space left on device, rewrite");
		expect(warnings.find(warning => warning.message === DROP_FAILED)?.fields).toEqual({
			sessionId: s.manager.getSessionId(),
			error: "ENOSPC: no space left on device, rewrite",
		});
		expect(failures).toEqual(["ENOSPC: no space left on device, rewrite"]);
	});

	it("discardEntryDurably still waits for the rewrite", async () => {
		const s = session();
		s.store.holdAtomic = true;
		const drop = s.manager.discardEntryDurably(s.droppedId);
		await s.store.atomicHeld.promise;
		expect(await settlesWithin(drop)).toBe(false);
		s.store.release();
		await drop;
		expect(journal(s)).not.toContain("dropped");
	});
});

/**
 * Sol's probe from D2 review round 1, finding 2 (`d2-writer-fault-order.probe.test.ts`), on this line's memory store:
 * another writer appended to the journal, so the marker's whole rewrite meets a size conflict; the recovery adopts
 * that writer's entry and writes again, and that retry meets a held publish lock or lands. A fault a recovery took
 * over decides nothing; the fault the session latched does. Round 2, finding 2 (`d2-recovery-fault.probe.test.ts`):
 * a recovery that throws before its retry took the conflict over too, so the marker's write stays unresolved.
 */
describe("a size conflict a recovery takes over, then the retry (Sol's D2 round-1 and round-2 probes)", () => {
	it.each([
		["lands: the retry decides", false],
		["meets a held publish lock: the lock the session latches decides", true],
	] as const)(
		"a marker's whole rewrite meets a size conflict its recovery takes over, and the retry %s",
		async (_retry, holdLock) => {
			const store = new ScriptedStore();
			const manager = SessionManager.create("/cwd", "/sessions/proj", store);
			manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
			manager.appendMessage(createAssistantMessage("seeded"));
			const discardedId = manager.appendCustomEntry("discarded-entry", {});
			await manager.flush();
			const file = manager.getSessionFile()!;
			const foreign = {
				type: "custom",
				customType: "foreign-appended-entry",
				id: "f13edaa1",
				parentId: discardedId,
				timestamp: new Date().toISOString(),
				data: {},
			};
			store.appendSync(file, `${JSON.stringify(foreign)}\n`);
			let markerRewrites = 0;
			store.decide = (kind, payload) => {
				if (kind !== "sync" || !payload.includes(MARKER_KIND)) return undefined;
				markerRewrites++;
				return holdLock && markerRewrites === 2 ? "lock" : undefined;
			};
			const failures: Error[] = [];
			manager.onPersistenceError(error => failures.push(error));
			// A header change marks the journal for a whole rewrite and runs it later, on the disk queue: until then the
			// next entry's write, the marker's, is a whole synchronous rewrite.
			const headerRewrite = manager.setTaskPromptCacheKey("whole-rewrite").catch(() => undefined);
			const outcome = manager.discardEntry(discardedId);
			await headerRewrite;
			expect(store.writes.filter(write => write.marker).map(write => write.kind)).toEqual(["sync", "sync"]);
			expect(store.thrown.map(error => error.name)).toEqual(
				holdLock ? ["SessionWriteConflictError", "SessionLockError"] : ["SessionWriteConflictError"],
			);
			expect(manager.getEntries().some(entry => entry.id === foreign.id)).toBe(true);
			const text = store.readTextSync(file);
			expect(text).toContain(foreign.customType);
			expect(text.includes(MARKER_KIND)).toBe(!holdLock);
			if (holdLock) {
				// The session latched the lock: the drop reads that refusal, not the conflict the recovery took over.
				expect(failures).toHaveLength(1);
				expect(failures[0]).toBe(store.thrown[1]!);
				expect(outcome?.kind).toBe("refused");
				expect((outcome as Extract<JournalOutcome, { kind: "refused" }>).error).toBe(store.thrown[1]!);
			} else {
				expect(failures).toEqual([]);
				expect(outcome).toEqual({ kind: "committed" });
			}
		},
	);

	it.each([
		["reads the other writer's image, and the retry lands: committed", false],
		["fails to read the other writer's image: unresolved, though the session latched that failure", true],
	] as const)("a marker's whole rewrite meets a size conflict whose recovery %s", async (_recovery, unreadable) => {
		// Sol's D2 round-2 finding: a recovery that threw before its retry left the conflict it took over to decide.
		const store = new ScriptedStore();
		const manager = SessionManager.create("/cwd", "/sessions/proj", store);
		manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("seeded"));
		const discardedId = manager.appendCustomEntry("discarded-entry", {});
		await manager.flush();
		const file = manager.getSessionFile()!;
		// The other writer's entry names an image blob, which the recovery reads before it retries. The agent
		// directory is not the test's own, so the blob is never put on disk: the blob store's read is scripted.
		const hash = "c".repeat(64);
		const blobError = Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${hash}'`), {
			code: "EISDIR",
		});
		let reads = 0;
		const getSync = BlobStore.prototype.getSync;
		vi.spyOn(BlobStore.prototype, "getSync").mockImplementation(function (this: BlobStore, wanted: string) {
			if (wanted !== hash) return getSync.call(this, wanted);
			reads++;
			if (unreadable) throw blobError;
			return Buffer.from([1, 2, 3]);
		});
		const foreign = {
			type: "custom",
			customType: "foreign-entry-with-image",
			id: "f13edaa1",
			parentId: discardedId,
			timestamp: new Date().toISOString(),
			data: { images: [{ type: "image", mimeType: "image/png", data: `${BLOB_PREFIX}${hash}` }] },
		};
		store.appendSync(file, `${JSON.stringify(foreign)}\n`);
		store.decide = () => undefined;
		const failures: Error[] = [];
		manager.onPersistenceError(error => failures.push(error));
		const headerRewrite = manager.setTaskPromptCacheKey("whole-rewrite").catch(() => undefined);
		const outcome = manager.discardEntry(discardedId);
		await headerRewrite;
		// The controls: the recovery read the other writer's image; where it could, the retry published the marker,
		// and where it could not, nothing was retried and the session latched the read's failure.
		expect(reads).toBeGreaterThan(0);
		expect(store.writes.filter(write => write.marker).map(write => write.kind)).toEqual(
			unreadable ? ["sync"] : ["sync", "sync"],
		);
		expect(store.thrown.map(error => error.name)).toEqual(["SessionWriteConflictError"]);
		expect(store.readTextSync(file).includes(MARKER_KIND)).toBe(!unreadable);
		expect(failures).toEqual(unreadable ? [blobError] : []);
		// The recovery took the conflict over. Where it failed before any write of its own, what the marker's write
		// did is unknown: the conflict it took over does not decide.
		expect(outcome).toEqual(unreadable ? { kind: "unresolved" } : { kind: "committed" });
	});
});
