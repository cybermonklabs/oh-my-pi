/** Test-build instrumentation only. No runtime SDK import and no production telemetry option. */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import type {
	SessionStorageChunk,
	SessionStorageFullRead,
	SessionStorageReadTitle,
} from "../../src/session/indexed-session-storage";
import type { SessionManager } from "../../src/session/session-manager";
import type { SessionStorage } from "../../src/session/session-storage";

export interface ResumeHostEvent {
	event:
		| "admission"
		| "hook.begin"
		| "hook.end"
		| "provider.request"
		| "read.begin"
		| "read.end"
		| "load.begin"
		| "load.held"
		| "load.end";
	sessionId: string;
	loaded: boolean;
	loads: { partial: number; full: number; history: number; recovery: number };
	fences: number;
	fenceOperations: Readonly<Record<string, number>>;
	fallbacks: Readonly<Record<string, number>>;
	hook?: string;
	extension?: string;
	/**
	 * `metadata`: a read that asks for no bytes (`readTextFrom` with `maxBytes` 0), such as the claim's check of the
	 * stored size. It returns none and is no head, suffix, prefix or full read.
	 */
	operation?: "head" | "suffix" | "prefix" | "full" | "metadata";
	file?: string;
	offset?: number;
	bytes?: number;
	rows?: number;
	/** Actual returned part-body bytes of the SQL part rows `rows` counts; present exactly when `rows` is. */
	partBytes?: number;
	reason?: string;
}

type Details = Omit<ResumeHostEvent, "sessionId" | "loaded" | "loads" | "fences" | "fenceOperations" | "fallbacks">;
type Operation = NonNullable<ResumeHostEvent["operation"]>;
interface LoadScope {
	manager: SessionManager;
	file?: string;
	reason?: string;
	bytes: number;
	rows?: number;
	partBytes?: number;
	held: boolean;
}
interface ReadScope {
	storage: SessionStorage;
	file: string;
	operation: Operation;
	load?: LoadScope;
	partRows: Partial<Record<Operation, number>>;
	partBytes: Partial<Record<Operation, number>>;
}

const loads = new AsyncLocalStorage<LoadScope>();
const reads = new AsyncLocalStorage<ReadScope>();
const managers = new WeakMap<SessionStorage, Map<string, WeakRef<SessionManager>>>();
const pending = new WeakMap<SessionStorage, Map<string, Details[]>>();
const installedManagers = new WeakMap<typeof SessionManager, () => void>();
const installedStorage = new WeakMap<object, () => void>();
const wrappedReads = new WeakSet<Function>();

interface LateAdmissionGate {
	manager: SessionManager;
	released: boolean;
	promise: Promise<void>;
	release: () => void;
}

/** The started actual pre-hook admission of the late-admission control. */
export interface ResumeHostLateAdmission {
	/** Release the held load, then await the actual admission; its own failure propagates here. */
	complete(): Promise<void>;
	/** Release without awaiting, when the broadcast ends abnormally, so the held load cannot wedge later readers. */
	release(): void;
}

const lateAdmissions = new AsyncLocalStorage<LateAdmissionGate>();
const pendingLateAdmissions = new WeakSet<SessionManager>();
let lateAdmissionStarted = false;

function enabled(): boolean {
	return Boolean(process.env.OMP_TEST_RESUME_HOST_TRACE);
}

export function resumeHostEvent(manager: SessionManager, details: Details): void {
	const output = process.env.OMP_TEST_RESUME_HOST_TRACE;
	if (!output) return;
	const host = manager.constructor as typeof SessionManager;
	if (
		typeof host.transcriptLoads?.partial !== "number" ||
		typeof host.transcriptLoads.full !== "number" ||
		typeof host.transcriptLoads.history !== "number" ||
		typeof host.transcriptLoads.recovery !== "number" ||
		typeof host.historyFenceHits?.total !== "number" ||
		!host.historyFenceHits.byOperation ||
		typeof host.historyFenceHits.byOperation !== "object" ||
		!host.historyFallbacks ||
		typeof host.historyFallbacks !== "object"
	) {
		throw new Error("Resume host trace requires counters on the actual manager constructor");
	}
	const event: ResumeHostEvent = {
		...details,
		file: details.file ?? manager.getSessionFile(),
		sessionId: manager.getSessionId(),
		loaded: manager.isHistoryLoaded(),
		loads: { ...host.transcriptLoads },
		fences: host.historyFenceHits.total,
		fenceOperations: { ...host.historyFenceHits.byOperation },
		fallbacks: { ...host.historyFallbacks },
	};
	// Hook entry is synchronous. Do not yield before invoking the real handler.
	fs.appendFileSync(output, `${JSON.stringify(event)}\n`);
}

function readEvent(scope: ReadScope, details: Details): void {
	const manager = scope.load?.manager ?? managers.get(scope.storage)?.get(scope.file)?.deref();
	if (manager) {
		resumeHostEvent(manager, details);
		return;
	}
	let files = pending.get(scope.storage);
	if (!files) pending.set(scope.storage, (files = new Map()));
	let events = files.get(scope.file);
	if (!events) files.set(scope.file, (events = []));
	events.push(details);
}

/** Initial I/O precedes construction. Attach its real returned manager immediately after open. */
export function bindResumeHostManager(manager: SessionManager, requestedFile?: string): void {
	if (!enabled()) return;
	const storage = manager.getStorage();
	let files = managers.get(storage);
	if (!files) managers.set(storage, (files = new Map()));
	for (const file of new Set(
		[requestedFile, manager.getSessionFile()].filter((value): value is string => value !== undefined),
	)) {
		files.set(file, new WeakRef(manager));
		const events = pending.get(storage)?.get(file);
		if (events) {
			pending.get(storage)!.delete(file);
			for (const event of events) resumeHostEvent(manager, event);
		}
	}
}

export function resumeHostOpen<T extends SessionManager>(
	file: string,
	storage: SessionStorage,
	open: () => Promise<T>,
): Promise<T> {
	if (!enabled()) return open();
	instrumentResumeHostStorage(storage);
	return open().then(manager => {
		bindResumeHostManager(manager, file);
		return manager;
	});
}

function startRead(storage: SessionStorage, file: string, operation: Operation, offset?: number): ReadScope {
	const load = loads.getStore();
	// Non-persisting clones have no public sessionFile; their real first prefix read supplies its source path.
	if (load && load.file === undefined) load.file = file;
	const scope: ReadScope = {
		storage,
		file,
		// A metadata read returns no bytes, so even inside a load it reads none of the prefix.
		operation: load?.file === file && operation !== "metadata" ? "prefix" : operation,
		load: load?.file === file ? load : undefined,
		partRows: {},
		partBytes: {},
	};
	readEvent(scope, { event: "read.begin", operation: scope.operation, file, offset });
	return scope;
}

/**
 * The operation of a read from `offset` of at most `maxBytes` bytes, as `readTextFrom` gives its windows and
 * `readChunks` its views: one that asks for no bytes is metadata, one from an offset a suffix, and one from the start
 * the whole file or, with a limit, its head.
 */
function windowOperation(offset: number, maxBytes: number | undefined): Operation {
	if (maxBytes === 0) return "metadata";
	if (offset > 0) return "suffix";
	return maxBytes === undefined ? "full" : "head";
}

/**
 * Invoked only after a real SQL result array has returned, with its part-body rows and their actual returned byte
 * buffers (metadata rows excluded). File backends leave rows and part bytes absent.
 */
export function resumeHostPartRows(file: string, count: number, bytes: number, operation?: Operation): void {
	const scope = reads.getStore();
	if (!scope || scope.file !== file) return;
	const key = scope.operation === "prefix" ? "prefix" : (operation ?? scope.operation);
	scope.partRows[key] = (scope.partRows[key] ?? 0) + count;
	scope.partBytes[key] = (scope.partBytes[key] ?? 0) + bytes;
}

/** The optional SQL part metrics of a read or load: both present, or both absent. */
function partMetrics(rows: number | undefined, partBytes: number | undefined): Pick<Details, "rows" | "partBytes"> {
	return rows === undefined ? {} : { rows, partBytes: partBytes ?? 0 };
}

async function holdPrefix(scope: ReadScope): Promise<void> {
	const load = scope.load;
	const url = process.env.OMP_TEST_RESUME_PREFIX_GATE_URL;
	if (!load || !url || load.held) return;
	if (load.file === undefined) throw new Error("The real prefix read has not identified its source file");
	load.held = true;
	const endpoint = new URL(url);
	if (endpoint.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
		throw new Error("Resume prefix gate must be a loopback HTTP endpoint");
	}
	resumeHostEvent(load.manager, {
		event: "load.held",
		file: load.file,
		reason: load.reason,
		bytes: load.bytes,
		...partMetrics(load.rows, load.partBytes),
	});
	const response = await fetch(endpoint, {
		method: "POST",
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			sessionId: load.manager.getSessionId(),
			file: load.file,
			reason: load.reason ?? "loadHistory",
		}),
	});
	if (!response.ok) throw new Error(`Resume prefix gate refused release: HTTP ${response.status}`);
	await response.arrayBuffer();
}

function endRead(scope: ReadScope, bytes: number, offset?: number, operation = scope.operation): void {
	const rows = scope.partRows[operation];
	const partBytes = scope.partBytes[operation];
	readEvent(scope, { event: "read.end", file: scope.file, operation, offset, bytes, ...partMetrics(rows, partBytes) });
	if (scope.load) {
		scope.load.bytes += bytes;
		if (rows !== undefined) {
			scope.load.rows = (scope.load.rows ?? 0) + rows;
			scope.load.partBytes = (scope.load.partBytes ?? 0) + (partBytes ?? 0);
		}
	}
}

/**
 * The items of `chunks`, passed on as the read yields them; only byte chunks count as bytes read: a stored read's
 * start record carries title metadata, no stored byte.
 */
async function* observedChunks(
	scope: ReadScope,
	chunks: AsyncIterable<SessionStorageChunk>,
	offset: number,
): AsyncGenerator<SessionStorageChunk> {
	const iterator = chunks[Symbol.asyncIterator]();
	let bytes = 0;
	let done = false;
	let failed = false;
	try {
		while (true) {
			let next: IteratorResult<SessionStorageChunk>;
			try {
				next = await reads.run(scope, () => iterator.next());
			} catch (error) {
				done = true;
				failed = true;
				throw error;
			}
			if (next.done) {
				done = true;
				break;
			}
			if (next.value instanceof Uint8Array) bytes += next.value.byteLength;
			yield next.value;
		}
	} finally {
		try {
			if (!done && iterator.return) await reads.run(scope, () => iterator.return!());
		} catch (error) {
			failed = true;
			throw error;
		} finally {
			endRead(scope, bytes, offset);
			// Iterator close is awaited by the prefix parser before validation/splicing and load resolution.
			if (!failed && scope.load && process.env.OMP_TEST_RESUME_PREFIX_GATE_URL) await holdPrefix(scope);
		}
	}
}

/** Wrap actual public storage calls, retaining their receiver, values, failures and lazy iterator close. */
export function instrumentResumeHostStorage(storage: SessionStorage): () => void {
	if (!enabled()) return () => {};
	const prior = installedStorage.get(storage);
	if (prior) return prior;
	const restore: (() => void)[] = [];
	const replace = <K extends keyof SessionStorage>(name: K, value: SessionStorage[K]) => {
		const descriptor = Object.getOwnPropertyDescriptor(storage, name);
		Object.defineProperty(storage, name, {
			value,
			writable: descriptor?.writable ?? true,
			configurable: descriptor?.configurable ?? true,
			enumerable: descriptor?.enumerable ?? false,
		});
		if (typeof value === "function") wrappedReads.add(value);
		restore.push(() => {
			if (Reflect.get(storage, name) !== value) return;
			if (descriptor) Object.defineProperty(storage, name, descriptor);
			else Reflect.deleteProperty(storage, name);
		});
	};
	const textSync = storage.readTextSync;
	if (textSync && !wrappedReads.has(textSync))
		replace("readTextSync", function (this: SessionStorage, file) {
			if (!enabled() || reads.getStore()?.storage === this) return textSync.call(this, file);
			const scope = startRead(this, file, "full", 0);
			let bytes = 0;
			try {
				const result = reads.run(scope, () => textSync.call(this, file));
				bytes = Buffer.byteLength(result, "utf8");
				if (scope.load && process.env.OMP_TEST_RESUME_PREFIX_GATE_URL)
					throw new Error("A prefix gate cannot hold synchronous storage I/O");
				return result;
			} finally {
				endRead(scope, bytes, 0);
			}
		});
	const range = storage.readTextRangeSync;
	if (range && !wrappedReads.has(range))
		replace("readTextRangeSync", function (this: SessionStorage, file, start, end) {
			if (!enabled() || reads.getStore()?.storage === this) return range.call(this, file, start, end);
			const scope = startRead(this, file, start > 0 ? "suffix" : "head", start);
			let bytes = 0;
			try {
				const result = reads.run(scope, () => range.call(this, file, start, end));
				bytes = Buffer.byteLength(result, "utf8");
				if (scope.load && process.env.OMP_TEST_RESUME_PREFIX_GATE_URL)
					throw new Error("A prefix gate cannot hold synchronous storage I/O");
				return result;
			} finally {
				endRead(scope, bytes, start);
			}
		});
	const text = storage.readText;
	if (text && !wrappedReads.has(text)) {
		function observedText(this: SessionStorage, file: string): Promise<string>;
		function observedText(
			this: SessionStorage,
			file: string,
			view: "stored",
		): Promise<string | SessionStorageFullRead>;
		async function observedText(
			this: SessionStorage,
			file: string,
			...rest: [view?: "stored"]
		): Promise<string | SessionStorageFullRead> {
			// Every argument goes on as given: a load's `"stored"` read gets the stored text and its title.
			if (!enabled() || reads.getStore()?.storage === this) return Reflect.apply(text!, this, [file, ...rest]);
			const scope = startRead(this, file, "full", 0);
			let bytes = 0;
			let success = false;
			try {
				const result: string | SessionStorageFullRead = await reads.run(scope, () =>
					Reflect.apply(text!, this, [file, ...rest]),
				);
				bytes = Buffer.byteLength(typeof result === "string" ? result : result.text, "utf8");
				success = true;
				return result;
			} finally {
				endRead(scope, bytes, 0);
				if (success && scope.load && process.env.OMP_TEST_RESUME_PREFIX_GATE_URL) await holdPrefix(scope);
			}
		}
		replace("readText", observedText);
	}
	const slices = storage.readTextSlices;
	if (slices && !wrappedReads.has(slices))
		replace("readTextSlices", async function (this: SessionStorage, file, head, tail, keepBom) {
			if (!enabled() || reads.getStore()?.storage === this) return slices.call(this, file, head, tail, keepBom);
			const scope: ReadScope = { storage: this, file, operation: "head", partRows: {}, partBytes: {} };
			if (head > 0) readEvent(scope, { event: "read.begin", operation: "head", file, offset: 0 });
			if (tail > 0) readEvent(scope, { event: "read.begin", operation: "suffix", file });
			let result: [string, string] | undefined;
			try {
				result = await reads.run(scope, () => slices.call(this, file, head, tail, keepBom));
				return result;
			} finally {
				if (head > 0) endRead(scope, result ? Buffer.byteLength(result[0], "utf8") : 0, 0, "head");
				if (tail > 0) endRead(scope, result ? Buffer.byteLength(result[1], "utf8") : 0, undefined, "suffix");
			}
		});
	// The stored head and tail a claim's header check and a lookup's candidate read take: head and suffix reads too.
	const stored = storage.readStoredSlices;
	if (stored && !wrappedReads.has(stored))
		replace("readStoredSlices", async function (this: SessionStorage, file: string, head: number, tail: number) {
			if (!enabled() || reads.getStore()?.storage === this) return stored.call(this, file, head, tail);
			const scope: ReadScope = { storage: this, file, operation: "head", partRows: {}, partBytes: {} };
			if (head > 0) readEvent(scope, { event: "read.begin", operation: "head", file, offset: 0 });
			if (tail > 0) readEvent(scope, { event: "read.begin", operation: "suffix", file });
			let result: [string, string, SessionStorageReadTitle] | undefined;
			try {
				result = await reads.run(scope, () => stored.call(this, file, head, tail));
				return result;
			} finally {
				if (head > 0) endRead(scope, result ? Buffer.byteLength(result[0], "utf8") : 0, 0, "head");
				if (tail > 0) endRead(scope, result ? Buffer.byteLength(result[1], "utf8") : 0, undefined, "suffix");
			}
		});
	const from = storage.readTextFrom;
	if (from && !wrappedReads.has(from))
		replace("readTextFrom", async function (this: SessionStorage, file, offset, maxBytes) {
			if (!enabled() || reads.getStore()?.storage === this) return from.call(this, file, offset, maxBytes);
			const scope = startRead(this, file, windowOperation(offset, maxBytes), offset);
			let bytes = 0;
			try {
				const result = await reads.run(scope, () => from.call(this, file, offset, maxBytes));
				bytes = Buffer.byteLength(result.text, "utf8");
				if (scope.load && process.env.OMP_TEST_RESUME_PREFIX_GATE_URL) {
					throw new Error("A prefix gate requires the real readChunks or whole-text read path");
				}
				return result;
			} finally {
				endRead(scope, bytes, offset);
			}
		});
	const chunks = storage.readChunks;
	if (chunks && !wrappedReads.has(chunks)) {
		function observedRead(this: SessionStorage, file: string, offset?: number): AsyncIterable<Uint8Array>;
		function observedRead(
			this: SessionStorage,
			file: string,
			offset: number,
			view: "stored",
			maxBytes?: number,
		): AsyncIterable<SessionStorageChunk>;
		function observedRead(
			this: SessionStorage,
			file: string,
			...rest: [offset?: number, view?: "stored", maxBytes?: number]
		): AsyncIterable<SessionStorageChunk> {
			// Every argument goes on as given: the view, and the limit the history prefix read stops at.
			const read = (): AsyncIterable<SessionStorageChunk> => Reflect.apply(chunks!, this, [file, ...rest]);
			if (!enabled() || reads.getStore()?.storage === this) return read();
			const [offset = 0, , maxBytes] = rest;
			// Classified as `readTextFrom` classifies its windows; inside a history load a read of its file is the prefix.
			const scope = startRead(this, file, windowOperation(offset, maxBytes), offset);
			try {
				return observedChunks(scope, reads.run(scope, read), offset);
			} catch (error) {
				endRead(scope, 0, offset);
				throw error;
			}
		}
		replace("readChunks", observedRead);
	}
	// A resume's read from a cut: its start record gives the head, and its bytes, from `fromByte` on, are classified as
	// `readChunks` classifies a window that starts there.
	const withHead = storage.readChunksWithHead;
	if (withHead && !wrappedReads.has(withHead))
		replace("readChunksWithHead", function (this: SessionStorage, file: string, fromByte: number, headBytes: number) {
			const read = (): AsyncIterable<SessionStorageChunk> => withHead.call(this, file, fromByte, headBytes);
			if (!enabled() || reads.getStore()?.storage === this) return read();
			const scope = startRead(this, file, windowOperation(fromByte, undefined), fromByte);
			try {
				return observedChunks(scope, reads.run(scope, read), fromByte);
			} catch (error) {
				endRead(scope, 0, fromByte);
				throw error;
			}
		});
	const dispose = () => {
		for (const undo of restore.reverse()) undo();
		installedStorage.delete(storage);
	};
	installedStorage.set(storage, dispose);
	return dispose;
}

export function installResumeHostManager(Manager: typeof SessionManager): () => void {
	if (!enabled()) return () => {};
	const installed = installedManagers.get(Manager);
	if (installed) return installed;
	const original = Manager.prototype.loadHistory;
	const active = new WeakMap<SessionManager, Promise<void>>();
	const wrapped = function (this: SessionManager, reason?: string): Promise<void> {
		if (!enabled() || this.isHistoryLoaded()) return original.call(this, reason);
		const prior = active.get(this);
		if (prior) return prior;
		bindResumeHostManager(this);
		instrumentResumeHostStorage(this.getStorage());
		const file = this.getSessionFile();
		const scope: LoadScope = { manager: this, file, reason, bytes: 0, held: false };
		resumeHostEvent(this, { event: "load.begin", file, reason });
		const loading = loads
			.run(scope, () => original.call(this, reason))
			.finally(() => {
				try {
					resumeHostEvent(this, {
						event: "load.end",
						file: scope.file,
						reason,
						bytes: scope.bytes,
						...partMetrics(scope.rows, scope.partBytes),
					});
				} finally {
					active.delete(this);
				}
			});
		active.set(this, loading);
		return loading;
	};
	Manager.prototype.loadHistory = wrapped;
	const dispose = () => {
		if (Manager.prototype.loadHistory === wrapped) Manager.prototype.loadHistory = original;
		installedManagers.delete(Manager);
	};
	installedManagers.set(Manager, dispose);
	return dispose;
}

/** Called at the actual centralized invocation, inside its existing timeout/abort/settings scope. */
export function resumeHostHandler<T>(
	manager: SessionManager,
	hook: string,
	extension: string,
	invoke: () => T,
): T | Promise<Awaited<T>> {
	if (!enabled()) return invoke();
	resumeHostEvent(manager, { event: "hook.begin", hook, extension });
	return observeHandlerCompletion(manager, hook, extension, invoke);
}

async function observeHandlerCompletion<T>(
	manager: SessionManager,
	hook: string,
	extension: string,
	invoke: () => T,
): Promise<Awaited<T>> {
	try {
		return await invoke();
	} finally {
		resumeHostEvent(manager, { event: "hook.end", hook, extension });
	}
}

/** The control bypasses only admission at the shared startup gate; the pending prompt still applies. */
export function resumeHostAdmissionIsLate(manager: SessionManager): boolean {
	return pendingLateAdmissions.has(manager);
}

/**
 * Late-admission control build only (`build-resume-host.ts --late-admission`), one deliberate ordering mutation.
 * The main runner's first `session_start` broadcast starts its actual pre-hook admission and history load without
 * awaiting them. That load reads and builds its real prefix, then waits at the splice until the broadcast's first
 * real handler has settled. The shared startup gate also skips admission during that interval, but still applies
 * any pending prompt. Every other broadcast awaits `admit` exactly as the source does.
 */
export async function resumeHostLateAdmission(
	manager: SessionManager,
	eventType: string,
	agentKind: string,
	admit: () => Promise<void>,
): Promise<ResumeHostLateAdmission | undefined> {
	if (lateAdmissionStarted || eventType !== "session_start" || agentKind !== "main") {
		await admit();
		return undefined;
	}
	lateAdmissionStarted = true;
	pendingLateAdmissions.add(manager);
	const { promise, resolve } = Promise.withResolvers<void>();
	const gate: LateAdmissionGate = {
		manager,
		released: false,
		promise,
		release: () => {
			pendingLateAdmissions.delete(manager);
			gate.released = true;
			resolve();
		},
	};
	// Only a load this admission starts carries the gate; a load started elsewhere is not held.
	const admitted = lateAdmissions.run(gate, admit);
	// A failure reaches complete(), after the first handler, where the unmutated broadcast threw it before handlers.
	admitted.catch(() => {});
	return {
		complete: () => {
			gate.release();
			return admitted;
		},
		release: gate.release,
	};
}

/** Inserted at the real splice point of `#readHistory`, after the prefix was read and built, in the control build. */
export async function resumeHostLateHold(manager: SessionManager): Promise<void> {
	const gate = lateAdmissions.getStore();
	if (!gate || gate.manager !== manager || gate.released) return;
	const load = loads.getStore();
	if (load?.manager === manager && !load.held) {
		load.held = true;
		resumeHostEvent(manager, {
			event: "load.held",
			file: load.file,
			reason: load.reason,
			bytes: load.bytes,
			...partMetrics(load.rows, load.partBytes),
		});
	}
	await gate.promise;
}
