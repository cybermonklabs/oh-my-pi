import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import type { SessionStorageChunk, SessionStorageReadTitle } from "../../../src/session/indexed-session-storage";
import type { CompactionSettings } from "../../../src/session/context-settings";
import type { ResumeRecord, SessionEntry } from "../../../src/session/session-entries";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageOptions,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "../../../src/session/sql-session-storage";
import type { DataRowField } from "../../helpers/postgres-counting-proxy";
import { isSessionReducerRead } from "../session-read-methods";
import type {
	ByteRange,
	OpenEvent,
	ReplayEvent,
	ReplayEventBase,
	ReplayLine,
	ReplayManifest,
	ReplayModelCaller,
	ReplayOperationSnapshot,
	ReplayPartLayout,
	ReplayPhase,
	ReplayProcessInput,
	ReplayStop,
	RequestEvent,
} from "./contracts";
import { CompactionFinalSectionTripwire } from "./compaction-final-section-tripwire";
import { confined, replayErrorRecord } from "./services";

type EventFields = ReplayEvent extends infer Event
	? Event extends ReplayEvent
		? Omit<Event, keyof ReplayEventBase>
		: never
	: never;
type Callable = (this: unknown, ...args: unknown[]) => unknown;
interface Context {
	operation: number;
	parentOperation?: number;
	phase: ReplayPhase;
	operationName?: string;
	reducer?: string;
	readId?: number;
	causeErrorId?: number;
	appendEpoch?: number;
	purpose?: ReplayOperationSnapshot["purpose"];
	guard?: "clock" | "digest";
}

interface CandidateSource {
	holdsEveryEntry?: boolean;
	entries?: readonly SessionEntry[];
	sessionId?: string;
	compaction?: { id: string; firstKeptEntryId?: string };
}

interface CandidateReservation {
	file: string;
	key: string;
	source: CandidateSource;
	record: ResumeRecord;
}

interface FiledCandidateSource {
	sourceFile: string;
	sourceSha256: string;
	inputEntryCount: number;
	wallMs: number;
	activeMs: number;
}
interface ManagerSnapshot {
	history: {
		compactionId: string;
		cutEntry: { id: string };
		record: { states?: unknown; builtAt: number };
		cutOffset: number;
	} | null;
	claim: object | null;
	confirmed: boolean;
	lost: boolean;
	path: string | null;
	state?: unknown;
}
interface ObservedManager {
	__replaySnapshot(reducer?: unknown): ManagerSnapshot;
	getSessionId(): string;
	getSessionFile(): string | undefined;
	getStorage(): object;
	isHistoryLoaded(): boolean;
}
interface PassiveMemory {
	__replayIdle(): boolean;
	__replayScope(): string;
	client: { getBankConfig(bank: string): Promise<unknown> };
	bankId: string;
	config: { autoRetain: boolean; retainMode: string; retainEveryNTurns: number; retainOverlapTurns: number };
	retainQueue: { __replayIdle(): boolean };
}
interface MaintenanceSnapshot {
	model: Model;
	settings: CompactionSettings;
	window: number;
}
interface ObservedMaintenance {
	__replaySnapshot(): MaintenanceSnapshot;
}
interface SqlJoin {
	reservation: number;
	ordinal: number;
	context: Context;
	sqlDigest: string;
	/** The statement's bound values: numbers, booleans, nulls and the bound path as given, any other by byte count and digest. */
	valuesFile: string;
	readId?: number;
	path: string | null;
	requested: ByteRange | null;
}
interface SqlStorageFactory {
	create(options: SqlSessionStorageOptions): Promise<object>;
	createOnFirstUse(options: SqlSessionStorageOptions, failed: (error: unknown) => Error): object;
}
interface ObservedAgent {
	setHindsightSessionState(state: PassiveMemory | undefined): unknown;
}
/** A SQL backend with the accessors the preload gives it under control `prefetch-session-parts`. */
interface PrefetchingBackend {
	__replayReadFull(path: string): Promise<SqlSessionStorageResult>;
	__replayStart(path: string, row: object): { size: number; title: SessionStorageReadTitle };
}
export interface WireField {
	name: string;
	typeOid: number;
	format: number;
	wireBytes: number;
	value: unknown;
	payload: boolean;
	bytes: number | null;
	digest: string | null;
}
interface WireReceipt {
	point: "statement" | "row" | "end" | "error";
	connection: number;
	execution: number;
	reservation: number;
	ordinal: number;
	backendPid: number;
	row?: number;
	fields?: WireField[];
}
type SourceTransform = (source: string, file: string) => string;

export const REPLAY_OBSERVER = Symbol.for("omp.resume-replay.observer");
export const digest = (value: string | Uint8Array): string =>
	new Bun.CryptoHasher("sha256").update(value).digest("hex");

function bytesOf(value: unknown): Uint8Array | undefined {
	if (typeof value === "string") return Buffer.from(value);
	if (value instanceof Uint8Array) return value;
	if (value && typeof value === "object" && typeof Reflect.get(value, "text") === "string")
		return Buffer.from(Reflect.get(value, "text") as string);
	return undefined;
}

/** The columns whose values are transcript bytes, by name, in every statement the observer places. */
const PAYLOAD_COLUMNS = ["content", "cut", "head", "tail", "bytes"] as const;
const PAYLOAD_COLUMN_NAMES: ReadonlySet<string> = new Set(PAYLOAD_COLUMNS);
/** PostgreSQL types whose values are numbers or booleans: bool, int8, int2, int4, oid, float4, float8 and numeric. */
const SCALAR_TYPES = new Set([16, 20, 21, 23, 26, 700, 701, 1700]);

/**
 * A returned column as the wire receipt keeps it. A null, a number, a boolean and the row's `path` keep their value;
 * any other value (a payload, a title, a hash, any text or bytes a session gave) only its byte count and digest.
 */
export function wireField(field: DataRowField): WireField {
	const payload = PAYLOAD_COLUMN_NAMES.has(field.name);
	const kept = !payload && (field.value === null || field.name === "path" || SCALAR_TYPES.has(field.typeOid));
	const bytes = kept ? undefined : bytesOf(field.value);
	return {
		name: field.name,
		typeOid: field.typeOid,
		format: field.format,
		wireBytes: field.wireBytes,
		payload,
		bytes: bytes ? bytes.byteLength : null,
		digest: bytes ? digest(bytes) : null,
		value: kept ? (typeof field.value === "bigint" ? String(field.value) : field.value) : null,
	};
}

/** How a service stand-in's answer is recorded: refused for the stand-ins' 404 of an unregistered route. */
export function serviceAnswer(status: number, body: Uint8Array): "answered" | "refused" | "failed" {
	if (status === 404) {
		try {
			const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
			if (parsed && typeof parsed === "object" && Reflect.get(parsed, "error") === "unregistered-fixture-route")
				return "refused";
		} catch {}
		return "answered";
	}
	return status >= 200 && status < 300 ? "answered" : "failed";
}

/**
 * The function and module (its last three path segments) that called the function calling the stack's taker: past
 * the taker's frame and the next one outside this file, the first frame outside this file and the runtime's own.
 * JavaScriptCore drops the frame of a function that tail-called on, so it is the nearest frame the stack keeps.
 */
function callerOf(stack: string | undefined): string | undefined {
	const frames = (stack ?? "").split("\n").flatMap(line => {
		const match = /^\s+at (?:(.+?) \()?(.+?):\d+:\d+\)?$/.exec(line);
		return match ? [{ name: match[1] ?? "<anonymous>", file: match[2]!.split("?")[0]! }] : [];
	});
	const outside = (file: string): boolean => file.startsWith("/") && file !== import.meta.path;
	const holder = frames.findIndex(frame => outside(frame.file));
	const caller = holder === -1 ? undefined : frames.slice(holder + 1).find(frame => outside(frame.file));
	return caller && `${caller.name} (${caller.file.split("/").slice(-3).join("/")})`;
}

/** Whether a target the network guard refused (an origin, a host and its port, or a host name) is `url`'s address. */
function sameAddress(target: string, url: URL): boolean {
	const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");
	return target === url.origin || target === url.hostname || target === `${url.hostname}:${port}`;
}

/**
 * The operation an operation begun in `context` runs within. Operation 0 is no operation: a caused context outside
 * every operation holds it, and no event begins it, so it is never a parent.
 */
function parentOf(context: Context | undefined): number | undefined {
	return context?.operation === 0 ? undefined : context?.operation;
}

/** The argument each storage read takes its view in; a read that names the stored view reads only it. */
const VIEW_ARGUMENT: Readonly<Record<string, number>> = {
	readText: 1,
	readTextRefreshing: 1,
	readChunksRefreshing: 1,
	readChunks: 2,
	readTextRefreshingCapped: 2,
};
const STORED_VIEW_READS: Readonly<Record<string, true>> = {
	readStoredSlices: true,
	readStoredHeads: true,
	readBytesRange: true,
};

export class ReplayObserver {
	readonly input: ReplayProcessInput;
	readonly manifest: ReplayManifest;
	readonly stop: ReplayStop;
	readonly context = new AsyncLocalStorage<Context>();
	readonly #catalogCaller = new AsyncLocalStorage<string>();
	readonly #discoveryProvider = new AsyncLocalStorage<string>();
	readonly #started = performance.now();
	/** Each typed error's id, and the reducer of the read that first threw it, which a rethrow outside that read keeps. */
	readonly #errors = new WeakMap<object, { id: number; reducer: string | undefined }>();
	readonly #claims = new WeakMap<object, number>();
	readonly #loads = new WeakMap<object, { id: number; promise: unknown }>();
	readonly #wrapped = new WeakSet<object>();
	readonly #minted = new Set<string>();
	readonly #mintedSuffixes = new Set<string>();
	readonly #firstWrites = new Set<string>();
	/** Every entry of the exported prefix the stop resumes (the manifest's lines through `stop.end`), by id: its line's start. */
	readonly #prefixStarts = new Map<string, number>();
	/** Each typed error a reducer read the clock or digest guard refused threw, with the guard. */
	readonly #guardErrors = new WeakMap<object, "clock" | "digest">();
	/** Each manager's record and cut as it held them when its first history load began. */
	readonly #adopted = new WeakMap<object, { recordId: string; cutId: string }>();
	/** Control `hindsight-stream-from-zero`: the reducer streams of plans an append query made. */
	readonly #appendStreams = new WeakSet<object>();
	/** Set while the product's Hindsight client sends a request. */
	readonly #hindsightClient = new AsyncLocalStorage<true>();
	/** Set while the head's transport dispatches a model request: the model it dispatches for. */
	readonly #modelCaller = new AsyncLocalStorage<ReplayModelCaller>();
	/** Set while the skill-description compressor sends its background request. */
	readonly #skillDescription = new AsyncLocalStorage<true>();
	/** Every scope this process's Hindsight has retained under. */
	readonly #scopes = new Set<string>();
	/** Every target the network guard refused, in order. */
	readonly #attempts: string[] = [];
	/** Stream mismatches by error id, with the context they were thrown in, until the fallback read they cause begins. */
	readonly #unansweredMismatches = new Map<number, Context | undefined>();
	readonly #entryKinds = new Map<string, number>();
	readonly #unrecordedCompactions = new Set<string>();
	readonly #joinFile: string;
	readonly #layout: ReplayPartLayout;
	/**
	 * The parts each reserved connection's transaction appended, by reservation, until its COMMIT answers COMMIT. Its
	 * statements see them, as PostgreSQL shows a transaction its own rows; no other does. A transaction PostgreSQL ended
	 * (idle past its timeout, or aborted, so its COMMIT answers ROLLBACK) stored none, and a later append may land other
	 * bytes at the same start.
	 */
	readonly #pendingParts = new Map<number, ReplayPartLayout["parts"]>();
	readonly #requests = new Map<number, ByteRange | null>();
	readonly #written = new Set<string>();
	readonly #parameterNames = new Map<string, readonly string[]>();
	readonly #pendingWrites = new Map<number, { entry: SessionEntry; line: string }>();
	readonly #candidateSources = new WeakSet<object>();
	readonly #filedCandidateSources = new WeakMap<object, FiledCandidateSource>();
	#phase: ReplayPhase = "open";
	readonly #reservedRecords = new Map<string, CandidateReservation>();
	readonly #attachedRecords = new Map<string, CandidateReservation>();
	readonly #candidateRecords = new WeakMap<ResumeRecord, CandidateReservation>();
	readonly #preparedCandidates = new WeakMap<
		ResumeRecord,
		{ original: ResumeRecord; reserved: CandidateReservation | undefined }
	>();
	readonly #recordedRecords = new Map<string, CandidateReservation>();
	#nextOperation = 0;
	#nextError = 0;
	#nextClaim = 0;
	#nextRead = 0;
	#nextLoad = 0;
	#nextSnapshot = 0;
	#nextReservation = 0;
	#nextRequest = 0;
	#order = 0;
	#appendEpoch = 0;
	#writeOffset: number;
	#writeIndex: number;
	#typedError: (new (...args: never[]) => Error) | undefined;
	#manager: ObservedManager | undefined;
	#memory: PassiveMemory | undefined;
	#memoryProbe: Promise<void> | undefined;
	#memoryRuns = new Set<Promise<unknown>>();
	#retainReceived = 0;
	#clientInstances = 0;
	#turn = false;
	#maintenance: { context: Context; snapshot: MaintenanceSnapshot } | undefined;
	#observing = false;
	#walkRepeated = false;
	#prefetched: { file: string; backend: PrefetchingBackend; rows: SqlSessionStorageResult } | undefined;
	/** The `getEntry` fence being thrown: the id asked for and the function that called `getEntry`. */
	#fenceEntry: { id: string; caller: string | undefined } | undefined;
	/** Why the product read the session whole in the open running now, where its decision says. */
	#openRefusal: OpenEvent["cause"] | undefined;
	#probeOperation: number | undefined;
	#nextUuidV7 = 0;
	readonly #compactionTripwire = new CompactionFinalSectionTripwire(label => {
		this.emit({ kind: "status", name: "compaction-final-section-callback", ok: false, detail: label });
	});

	constructor(input: ReplayProcessInput, manifest: ReplayManifest) {
		this.input = input;
		this.manifest = manifest;
		const stop = manifest.stops.find(item => item.k === input.stop);
		if (!stop) throw new Error("replay-stop-missing");
		this.stop = stop;
		this.#writeOffset = stop.end;
		this.#writeIndex = stop.entryIndex + 1;
		this.#joinFile = path.join(input.processDir, "sql-joins.jsonl");
		for (const text of fs.readFileSync(manifest.linesFile, "utf8").split("\n")) {
			if (!text) continue;
			const line = JSON.parse(text) as ReplayLine;
			if (line.id && line.start + line.bytes <= stop.end) this.#prefixStarts.set(line.id, line.start);
		}
		this.#layout = input.partLayoutFile
			? (JSON.parse(fs.readFileSync(input.partLayoutFile, "utf8")) as ReplayPartLayout)
			: { version: 1, parts: [] };
		for (const file of [input.eventsFile, input.writesFile, this.#joinFile]) {
			confined(input.runDir, file);
			fs.writeFileSync(file, "", { mode: 0o600 });
		}
		// Events count `elapsedMs` from `#started`; its wall-clock time lets a receipt's events be matched to what else
		// ran on the machine.
		fs.writeFileSync(
			path.join(input.processDir, "clock.json"),
			JSON.stringify({ originEpochMs: performance.timeOrigin + this.#started }),
			{ mode: 0o600 },
		);
		this.context.enterWith({ operation: ++this.#nextOperation, phase: "open", purpose: "lookup-header" });
		this.emit({
			kind: "operation",
			point: "begin",
			name: "cli",
			snapshotFile: this.snapshot("operation", { state: null, purpose: "lookup-header" }),
		});
	}

	emit(fields: EventFields, context = this.context.getStore()): ReplayEvent {
		const event = {
			process: this.input.process,
			stop: this.input.stop,
			way: this.input.way,
			order: ++this.#order,
			phase: context?.phase ?? "startup",
			operation: context?.operation ?? 0,
			parentOperation: context?.parentOperation,
			appendEpoch: context?.appendEpoch,
			guard: context?.guard,
			elapsedMs: this.#elapsedMs(),
			rssBytes: process.memoryUsage().rss,
			...fields,
		} as ReplayEvent;
		fs.appendFileSync(this.input.eventsFile, `${JSON.stringify(event)}\n`);
		return event;
	}

	#elapsedMs(): number {
		return performance.now() - this.#started;
	}

	snapshot(name: string, value: unknown): string {
		const file = path.join(this.input.processDir, "snapshots", `${++this.#nextSnapshot}-${name}.json`);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		// `JSON.stringify(undefined)` is not text: an absent answer is written as its own marker so both ways still compare it.
		const text =
			value === undefined
				? '{"$undefined":true}'
				: JSON.stringify(value, (_key, item: unknown) =>
						item instanceof Map
							? [...item]
							: item instanceof Set
								? [...item]
								: typeof item === "bigint"
									? String(item)
									: item,
					);
		fs.writeFileSync(file, text, { mode: 0o600 });
		return file;
	}

	setErrorType(type: new (...args: never[]) => Error): void {
		this.#typedError = type;
	}

	thrown(error: unknown, caller: string): unknown {
		if (this.#observing || !this.#typedError || !(error instanceof this.#typedError)) return error;
		const object = error as Error;
		let known = this.#errors.get(object);
		if (!known) {
			known = { id: ++this.#nextError, reducer: this.context.getStore()?.reducer };
			this.#errors.set(object, known);
		}
		if (caller === "observer-boundary") return error;
		const fence = this.#fenceEntry;
		this.#fenceEntry = undefined;
		this.emit({
			kind: "throw",
			errorId: known.id,
			caller: fence?.caller ?? caller,
			reducer: known.reducer,
			reason: digest(object.message),
			...(fence && { entryId: fence.id, entryLocation: this.#entryLocation(fence.id) }),
		});
		fs.appendFileSync(
			path.join(this.input.processDir, "thrown.jsonl"),
			`${JSON.stringify({ errorId: known.id, ...replayErrorRecord(object, this.input.diagnose) })}\n`,
			{ mode: 0o600 },
		);
		return error;
	}

	cause(error: unknown): number | undefined {
		return error && typeof error === "object" ? this.#errors.get(error)?.id : undefined;
	}

	caused<T>(error: unknown, invoke: () => T): T {
		const parent = this.context.getStore();
		return this.context.run(
			{
				...parent,
				operation: parent?.operation ?? 0,
				phase: parent?.phase ?? this.#phase,
				causeErrorId: this.cause(error),
				guard: this.#guardOf(error) ?? parent?.guard,
			},
			invoke,
		);
	}

	call(target: unknown, name: string, args: unknown[], invoke: () => unknown): unknown {
		const parent = this.context.getStore();
		const reducer = args[0] && typeof args[0] === "object" ? Reflect.get(args[0], "id") : undefined;
		const isReader = name.startsWith("SessionManager.") && isSessionReducerRead(name) && typeof reducer === "string";
		const retain = name === "HindsightSessionState.maybeRetainOnAgentEnd";
		const maintenance = name === "SessionMaintenance.runAutoCompaction" && args[0] === "threshold";
		const context: Context = {
			...parent,
			parentOperation: parentOf(parent),
			operation: ++this.#nextOperation,
			operationName: name,
			phase: maintenance
				? "compaction"
				: retain
					? "retain"
					: parent?.phase === "compaction" || parent?.phase === "retain"
						? parent.phase
						: this.#turn
							? "turn"
							: (parent?.phase ?? this.#phase),
			reducer: isReader ? String(reducer) : parent?.reducer,
			appendEpoch: retain ? ++this.#appendEpoch : parent?.appendEpoch,
			purpose: retain || name.startsWith("Hindsight") ? "hindsight" : parent?.purpose,
		};
		const queryFile = isReader ? this.snapshot("query", args[1] ?? null) : undefined;
		const reasonValue =
			name === "SessionManager.loadHistory"
				? args[0]
				: name.endsWith(".#memoryReducerFallback")
					? args[6]
					: undefined;
		context.causeErrorId = this.cause(reasonValue) ?? parent?.causeErrorId;
		const staticReasons: Record<string, true> = {
			"prepare a compaction that starts before the cut": true,
			"give session_before_compact handlers the whole branch": true,
			"shake the whole branch": true,
			"drop images from the whole branch": true,
		};
		const reason =
			typeof reasonValue === "string"
				? staticReasons[reasonValue]
					? reasonValue
					: digest(reasonValue)
				: maintenance
					? "threshold"
					: undefined;
		// The pre-read state is observation only: a state the product itself cannot capture yet is recorded as absent, and its refusal is never the product's throw.
		let snapshot: ManagerSnapshot | undefined;
		if (isReader && this.#manager) {
			this.#observing = true;
			try {
				snapshot = this.#manager.__replaySnapshot(args[0]);
			} catch {
				snapshot = undefined;
			} finally {
				this.#observing = false;
			}
		}
		const snapshotFile = this.snapshot("operation", {
			state: snapshot?.state ?? null,
			appendEpoch: context.appendEpoch,
			purpose: context.purpose ?? "other",
		});
		return this.context.run(context, () => {
			this.emit({
				kind: "operation",
				point: "begin",
				name,
				reducer: context.reducer,
				queryFile,
				queryDigest: queryFile ? digest(fs.readFileSync(queryFile)) : undefined,
				snapshotFile,
				reason,
				causeErrorId: context.causeErrorId,
			});
			if (isReader) this.emit({ kind: "reader", reader: String(reducer), point: "begin", queryFile });
			if (maintenance) {
				const observed = target as ObservedMaintenance;
				this.#maintenance = { context, snapshot: observed.__replaySnapshot() };
				this.compaction("threshold");
				this.compaction("begin");
			}
			if (retain) this.#scope(target as PassiveMemory);
			let load: { id: number; promise: unknown } | undefined;
			if (name === "SessionManager.loadHistory" && target && typeof target === "object") {
				load = this.#loads.get(target);
				if (!load) {
					load = { id: ++this.#nextLoad, promise: undefined };
					this.#loads.set(target, load);
				}
				// loadHistory is a SessionManager method, which the preload gives `__replaySnapshot`.
				const manager = target as ObservedManager;
				const history = manager.__replaySnapshot().history;
				if (history && !this.#adopted.has(target))
					this.#adopted.set(target, { recordId: history.compactionId, cutId: history.cutEntry.id });
				this.emit({
					kind: "load",
					point: load.promise ? "join" : "begin",
					loadId: load.id,
					reason: reason ?? null,
					causeErrorId: context.causeErrorId,
				});
			}
			const done = (value: unknown): unknown => {
				if (name === "HindsightSessionState.beforeAgentStartPrompt")
					this.emit({
						kind: "status",
						name: "recall-reuse",
						ok: true,
						reused: value !== null && typeof value === "object" && Reflect.get(value, "reused") === true,
					});
				if (isReader)
					this.emit({
						kind: "reader",
						reader: String(reducer),
						point: "end",
						queryFile,
						answerFile: this.snapshot("answer", value),
					});
				if (load) {
					this.emit({
						kind: "load",
						point: "end",
						loadId: load.id,
						reason: reason ?? null,
						causeErrorId: context.causeErrorId,
					});
					this.#loads.delete(target as object);
				}
				if (maintenance) this.compaction("end");
				this.emit({
					kind: "operation",
					point: "end",
					name,
					reducer: context.reducer,
					reason,
					causeErrorId: context.causeErrorId,
				});
				return value;
			};
			const failed = (error: unknown): never => {
				this.thrown(error, "observer-boundary");
				if (this.cause(error) === undefined)
					fs.appendFileSync(
						path.join(this.input.processDir, "operation-errors.jsonl"),
						`${JSON.stringify({ operation: context.operation, operationName: name, ...replayErrorRecord(error, this.input.diagnose) })}\n`,
						{ mode: 0o600 },
					);
				const errorId = this.cause(error);
				if (isReader) this.emit({ kind: "reader", reader: String(reducer), point: "error", queryFile, errorId });
				if (load) {
					this.emit({ kind: "load", point: "error", loadId: load.id, reason: reason ?? null, errorId });
					this.#loads.delete(target as object);
				}
				this.emit({ kind: "operation", point: "error", name, reducer: context.reducer, errorId });
				throw error;
			};
			try {
				const value = invoke();
				if (value instanceof Promise) {
					if (load) load.promise = value;
					const result = value.then(done, failed);
					if (retain) {
						this.#memoryRuns.add(result);
						void result.finally(() => this.#memoryRuns.delete(result)).catch(() => undefined);
					}
					return result;
				}
				return done(value);
			} catch (error) {
				return failed(error);
			}
		});
	}

	compactionFinalSection(enter: boolean): void {
		if (enter) this.#compactionTripwire.enter();
		else this.#compactionTripwire.leave();
	}

	compactionPayload<T>(value: T): T {
		return this.#compactionTripwire.payload(value, "payload");
	}

	compactionJournalEntry<T extends { type: string; customType?: string; data?: unknown }>(entry: T): T {
		return this.#compactionTripwire.journalEntry(entry);
	}

	compactionInserted(type: string): void {
		if (type === "compaction") this.#compactionTripwire.inserted();
	}

	compactionSettings<T>(id: string, read: () => T): T {
		return this.#compactionTripwire.settings(id, read);
	}

	compactionSerialization<T>(value: T, label: string): T {
		return this.#compactionTripwire.serialization(value, label);
	}

	compactionExposed<T>(value: T): T {
		return this.#compactionTripwire.expose(value);
	}

	instrumentClass(type: { prototype: object }, label: string, methods?: readonly string[]): void {
		for (const name of methods ?? Object.getOwnPropertyNames(type.prototype)) {
			if (name === "constructor" || name.startsWith("__replay")) continue;
			const descriptor = Object.getOwnPropertyDescriptor(type.prototype, name);
			if (!descriptor || typeof descriptor.value !== "function") continue;
			const original = descriptor.value as Callable;
			const observer = this;
			Object.defineProperty(type.prototype, name, {
				...descriptor,
				value: function (this: unknown, ...args: unknown[]) {
					return observer.call(this, `${label}.${name}`, args, () => original.apply(this, args));
				},
			});
		}
	}

	manager(manager: ObservedManager): void {
		this.#manager = manager;
		this.storage(manager.getStorage());
	}

	opened(manager: ObservedManager): void {
		this.manager(manager);
		const snapshot = manager.__replaySnapshot();
		const history = snapshot.history
			? { recordId: snapshot.history.compactionId, cutId: snapshot.history.cutEntry.id }
			: this.#adopted.get(manager);
		this.emit({
			kind: "open",
			path: history ? "partial" : "full",
			recordId: history?.recordId ?? null,
			cutId: history?.cutId ?? null,
			cause: history || this.input.way === "full" ? "record" : (this.#openRefusal ?? "other"),
		});
	}

	/** The product's decision in the running open to read the session whole for `cause`. */
	openRefused(cause: OpenEvent["cause"]): void {
		this.#openRefusal = cause;
	}

	/** `admitHistory`'s load, which the clock or digest guard starts: every event of the load carries the guard. */
	guarded<T>(manager: ObservedManager, load: () => T): T {
		const parent = this.context.getStore();
		return this.context.run(
			{
				...parent,
				operation: parent?.operation ?? 0,
				phase: parent?.phase ?? this.#phase,
				guard: this.#guardKind(manager),
			},
			load,
		);
	}

	/** `error`, which a reducer read the clock or digest guard refused threw: the read that answers it carries the guard. */
	guardRefused<T>(manager: ObservedManager, error: T): T {
		if (error !== null && typeof error === "object") this.#guardErrors.set(error, this.#guardKind(manager));
		return error;
	}

	#guardOf(error: unknown): "clock" | "digest" | undefined {
		return error !== null && typeof error === "object" ? this.#guardErrors.get(error) : undefined;
	}

	/** `clock` where the replay's clock is before the manager's record was built, the rules or states' `digest` otherwise. */
	#guardKind(manager: ObservedManager | undefined): "clock" | "digest" {
		const builtAt = manager?.__replaySnapshot().history?.record.builtAt;
		return builtAt !== undefined && Date.now() < builtAt ? "clock" : "digest";
	}

	/**
	 * The product's `getEntry` fence for `id`, which `fence` throws: its throw event names the id, where the export
	 * puts it, and the function that called `getEntry`.
	 */
	entryFence(id: string, fence: () => never): never {
		const limit = Error.stackTraceLimit;
		Error.stackTraceLimit = 64;
		const stack = new Error("replay-entry-fence").stack;
		Error.stackTraceLimit = limit;
		this.#fenceEntry = { id, caller: callerOf(stack) };
		try {
			return fence();
		} finally {
			this.#fenceEntry = undefined;
		}
	}

	#entryLocation(id: string): "absent" | "before-cut" | "held" {
		const start = this.#prefixStarts.get(id);
		return start === undefined ? "absent" : start < this.stop.cut.start ? "before-cut" : "held";
	}

	claim(
		point: "acquire" | "heartbeat" | "before-read" | "after-read" | "release",
		manager = this.#manager,
	): number | undefined {
		if (!manager || manager.getSessionId() !== this.manifest.sessionId) return undefined;
		const state = manager.__replaySnapshot();
		let claimId = state.claim ? this.#claims.get(state.claim) : undefined;
		if (!claimId && state.claim) {
			claimId = ++this.#nextClaim;
			this.#claims.set(state.claim, claimId);
		}
		this.emit({ kind: "claim", point, claimId: claimId ?? 0, confirmed: state.confirmed, lost: state.lost });
		return claimId;
	}

	storage(storage: object): void {
		if (this.#wrapped.has(storage)) return;
		this.#wrapped.add(storage);
		for (const name of [
			"readText",
			"readTextSync",
			"readTextRangeSync",
			"readTextSlices",
			"readStoredSlices",
			"readTextHeads",
			"readStoredHeads",
			"readTextFrom",
			"readBytesRange",
			"readChunks",
			"readChunksRefreshing",
			"readTextRefreshing",
			"readTextRefreshingCapped",
		])
			this.#wrapRead(storage, name, false);
	}

	/**
	 * Makes each call of `owner[name]` one storage read: a read id, its requested range, every range it
	 * yields and the writer claim around it. `selfReadsOnly` wraps a backend method, which a storage read
	 * also calls: there only a call outside any storage read (the backend's own lease-header check)
	 * becomes a read, so no bytes are counted twice.
	 */
	#wrapRead(owner: object, name: string, selfReadsOnly: boolean): void {
		const observer = this;
		const original = Reflect.get(owner, name) as unknown;
		if (typeof original !== "function") return;
		Object.defineProperty(owner, name, {
			configurable: true,
			value: function (this: unknown, ...args: unknown[]) {
				const parent = observer.context.getStore();
				if (selfReadsOnly && parent?.readId !== undefined) return Reflect.apply(original, this, args);
				const target = this;
				const readId = ++observer.#nextRead;
				const file = typeof args[0] === "string" ? args[0] : "multiple-paths";
				const requested =
					selfReadsOnly && name === "readChunks"
						? (() => {
								const from = Math.min(Number(args[1] ?? 0), observer.#writeOffset);
								return {
									start: from,
									bytes: typeof args[2] === "number" ? args[2] : observer.#writeOffset - from,
								};
							})()
						: observer.requested(name, args);
				const context: Context = {
					...parent,
					operation: parent?.operation ?? 0,
					phase: parent?.phase ?? "open",
					readId,
				};
				observer.#requests.set(readId, requested);
				const claimId = observer.claim("before-read");
				const joinTag = `read:${readId}`;
				const viewArgument = VIEW_ARGUMENT[name];
				const stored =
					selfReadsOnly ||
					STORED_VIEW_READS[name] === true ||
					(viewArgument !== undefined && args[viewArgument] === "stored");
				const fields = {
					kind: "storage" as const,
					readId,
					method: name,
					path: file,
					requested,
					claimId,
					causeErrorId: context.causeErrorId,
					joinTag,
					...(stored && { view: "stored" as const }),
				};
				observer.#answerMismatch(context.causeErrorId, readId);
				observer.emit({ ...fields, point: "begin" }, context);
				let offset = requested?.start ?? 0;
				const yielded = (value: unknown, start = offset): void => {
					const bytes = bytesOf(value);
					if (!bytes) return;
					observer.emit(
						{ ...fields, point: "yield", returned: { start, bytes: bytes.byteLength }, digest: digest(bytes) },
						context,
					);
					offset = start + bytes.byteLength;
				};
				let ended = false;
				const end = (): void => {
					if (ended) return;
					ended = true;
					observer.emit({ ...fields, point: "end" }, context);
					observer.claim("after-read");
				};
				const error = (failure: unknown): never => {
					observer.thrown(failure, `storage.${name}`);
					observer.emit({ ...fields, point: "error", errorId: observer.cause(failure) }, context);
					throw failure;
				};
				const complete = (value: unknown): unknown => {
					if (value && typeof value === "object" && Symbol.asyncIterator in value) {
						const iterator = (value as AsyncIterable<unknown>)[Symbol.asyncIterator]();
						return {
							[Symbol.asyncIterator]() {
								return this;
							},
							next: async (...nextArgs: [] | [unknown]) =>
								observer.context.run(context, async () => {
									try {
										const step = await iterator.next(...nextArgs);
										if (step.done) end();
										else yielded(step.value);
										return step;
									} catch (failure) {
										return error(failure);
									}
								}),
							return: async (value?: unknown) =>
								observer.context.run(context, async () => {
									try {
										return iterator.return ? await iterator.return(value) : { done: true as const, value };
									} finally {
										end();
									}
								}),
							throw: async (failure?: unknown) =>
								observer.context.run(context, async () => {
									if (!iterator.throw) return error(failure);
									return iterator.throw(failure);
								}),
						};
					}
					if (Array.isArray(value)) {
						yielded(value[0], 0);
						const tail = bytesOf(value[1]);
						if (tail) yielded(value[1], Math.max(0, observer.stop.end - tail.length));
					} else if (value instanceof Map) {
						for (const [returnedPath, text] of value) {
							const bytes = bytesOf(text);
							if (!bytes) continue;
							observer.emit(
								{
									...fields,
									path: String(returnedPath),
									point: "yield",
									returned: { start: 0, bytes: bytes.length },
									digest: digest(bytes),
								},
								context,
							);
						}
					} else yielded(value);
					end();
					return value;
				};
				try {
					const value: unknown = observer.context.run(context, () => Reflect.apply(original, target, args));
					return value instanceof Promise ? value.then(complete, error) : complete(value);
				} catch (failure) {
					return error(failure);
				}
			},
		});
	}

	requested(name: string, args: unknown[]): ByteRange | null {
		if (name.endsWith("Slices")) return { start: 0, bytes: Math.min(this.#writeOffset, Number(args[1] ?? 0)) };
		if (name.endsWith("Heads")) return { start: 0, bytes: Math.min(this.#writeOffset, Number(args[1] ?? 0)) };
		if (name.includes("RangeSync")) return { start: Number(args[1]), bytes: Number(args[2]) - Number(args[1]) };
		if (name.endsWith("Range")) return { start: Number(args[1]), bytes: Number(args[2]) };
		// A read from an offset past the stored end (the product asks from Number.MAX_SAFE_INTEGER to
		// probe the end) starts at the end and yields nothing.
		const from = Math.min(Number(args[1] ?? 0), this.#writeOffset);
		if (name.includes("Chunks"))
			return { start: from, bytes: typeof args[3] === "number" ? args[3] : this.#writeOffset - from };
		if (name.endsWith("From"))
			return { start: from, bytes: typeof args[2] === "number" ? args[2] : this.#writeOffset - from };
		return { start: 0, bytes: this.#writeOffset };
	}

	client(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const observer = this;
		const reserve = client.reserve?.bind(client);
		if (!reserve) throw new Error("replay-sql-reservation-required");
		return {
			options: client.options,
			unsafe: () => Promise.reject(new Error("replay-unreserved-sql")),
			transaction: () => Promise.reject(new Error("replay-unreserved-transaction")),
			end: client.end?.bind(client),
			async reserve() {
				const connection = await reserve();
				const reservation = ++observer.#nextReservation;
				let ordinal = 0;
				const execute = async (query: string, values?: unknown[]): Promise<SqlSessionStorageResult> => {
					const current = ++ordinal;
					if (current === 1 && !/^BEGIN\b/.test(query)) throw new Error("replay-reservation-missing-begin");
					const sql = current === 1 ? `/* replay-reservation:${reservation} */ ${query}` : query;
					const context = observer.context.getStore() ?? { operation: 0, phase: "startup" as const };
					const read = context.readId;
					const fromZero = observer.#fromZero(query, values);
					const sent = fromZero?.values ?? values;
					const join: SqlJoin = {
						reservation,
						ordinal: current,
						context,
						sqlDigest: digest(query),
						valuesFile: observer.snapshot("sql-values", observer.#boundValues(query, sent ?? [])),
						readId: read,
						path: observer.#manager?.getSessionFile() ?? null,
						requested: read ? (observer.#requests.get(read) ?? null) : null,
					};
					fs.appendFileSync(observer.#joinFile, `${JSON.stringify(join)}\n`);
					const ends = /^(?:COMMIT|ROLLBACK)\s*$/i.test(query);
					let rows: SqlSessionStorageResult;
					const sentMs = observer.#elapsedMs();
					try {
						rows = await connection.unsafe(sql, sent);
					} catch (error) {
						if (ends) observer.#pendingParts.delete(reservation);
						if (!observer.#unsent(join, error, sentMs))
							observer.consumeSql(join, query, sent ?? [], undefined, sentMs);
						throw error;
					}
					observer.consumeSql(join, query, sent ?? [], rows, sentMs);
					if (ends) observer.#endTransaction(reservation, /^COMMIT/i.test(query) && rows.command === "COMMIT");
					observer.reconcileRows(reservation, current, rows);
					if (observer.input.control === "page-repeat" && /^SELECT start_offset,/i.test(query)) {
						const repeated = ++ordinal;
						fs.appendFileSync(observer.#joinFile, `${JSON.stringify({ ...join, ordinal: repeated })}\n`);
						const repeatSentMs = observer.#elapsedMs();
						const discarded = await connection.unsafe(query, values);
						observer.consumeSql({ ...join, ordinal: repeated }, query, values ?? [], discarded, repeatSentMs);
						observer.reconcileRows(reservation, repeated, discarded);
					}
					// The heartbeat's UPDATE is a message of its own, or one statement of a query that opens its transaction.
					if (/(?:^|; )UPDATE (?:"[^"]+"\.)?omp_session_leases SET heartbeat_at = /.test(query))
						observer.claim("heartbeat");
					return fromZero ? fromZero.rows(rows) : rows;
				};
				const wrapped: SqlSessionStorageTransaction = { unsafe: execute };
				return {
					...wrapped,
					release: () => {
						observer.#pendingParts.delete(reservation);
						return connection.release();
					},
					close: () => {
						observer.#pendingParts.delete(reservation);
						return connection.close();
					},
				};
			},
		};
	}

	#endTransaction(reservation: number, committed: boolean): void {
		const parts = this.#pendingParts.get(reservation) ?? [];
		this.#pendingParts.delete(reservation);
		if (!committed) return;
		for (const part of parts) {
			const previous = this.#layout.parts.find(
				item => item.path === part.path && item.start === part.start && item.source === "part",
			);
			if (previous && (previous.bytes !== part.bytes || previous.digest !== part.digest))
				throw new Error("replay-committed-part-rewritten");
			if (!previous) this.#layout.parts.push(part);
		}
	}

	/**
	 * Whether `join`'s statement failed in the client before it reached the server, recorded as `sql-unsent`: no wire
	 * receipt names the statement, and the error is the client's closed-connection error or the FATAL with which
	 * PostgreSQL ended the connection (25P03, a transaction idle past its timeout; 57P01, a terminated backend), which
	 * Bun's reserved connection gives each later statement there. The store must get that error rather than a missing
	 * receipt's: what it does with the connection follows from the error it gets.
	 */
	#unsent(join: SqlJoin, error: unknown, sentMs: number): boolean {
		if (!(error instanceof Error)) return false;
		// Bun keeps a server error's SQLSTATE in `errno`, where the store reads it.
		const sqlstate = Reflect.get(error, "errno");
		const ended =
			Reflect.get(error, "code") === "ERR_POSTGRES_CONNECTION_CLOSED" ||
			(Reflect.get(error, "severity") === "FATAL" && (sqlstate === "25P03" || sqlstate === "57P01"));
		if (!ended || fs.existsSync(this.#receiptFile(join))) return false;
		this.emit(
			{
				kind: "status",
				name: "sql-unsent",
				ok: false,
				digest: join.sqlDigest,
				detail: `${join.reservation}-${join.ordinal}`,
				sentMs,
			},
			join.context,
		);
		return true;
	}

	#receiptFile(join: SqlJoin): string {
		return path.join(this.input.processDir, "wire", `${join.reservation}-${join.ordinal}.jsonl`);
	}

	/** A statement's bound values as its join record keeps them: no bound text or bytes but the path, only their digests. */
	#boundValues(query: string, values: readonly unknown[]): unknown[] {
		const names = this.#parameterNames.get(query) ?? [];
		return values.map((value, index) => {
			if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean")
				return value ?? null;
			if (typeof value === "bigint") return String(value);
			if (names[index] === "path" && typeof value === "string") return value;
			const bytes = bytesOf(value) ?? Buffer.from(JSON.stringify(value) ?? "");
			return { bytes: bytes.byteLength, digest: digest(bytes) };
		});
	}

	reconcileRows(reservation: number, ordinal: number, rows: SqlSessionStorageResult): void {
		const shape = (value: unknown): unknown => {
			if (value instanceof Uint8Array) return { bytes: value.byteLength, digest: digest(value) };
			if (typeof value === "string") return { bytes: Buffer.byteLength(value), digest: digest(value) };
			if (Array.isArray(value)) return value.map(shape);
			if (value && typeof value === "object")
				return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]));
			return typeof value === "bigint" ? String(value) : value;
		};
		fs.appendFileSync(
			path.join(this.input.processDir, "sql-returned.jsonl"),
			`${JSON.stringify({ reservation, ordinal, rows: shape(rows) })}\n`,
		);
	}

	/**
	 * Controls `range-from-zero` and `prefix-fetch-discard`: the values a nonzero-offset statement runs with from byte 0
	 * (an exact-range statement's `@offset`, a chunked read's first page's `@next`), and the rows the product then gets,
	 * the bytes or parts before its own start dropped, as SQL storage would discard them before yielding.
	 */
	#fromZero(
		query: string,
		values: unknown[] | undefined,
	): { values: unknown[]; rows(rows: SqlSessionStorageResult): SqlSessionStorageResult } | undefined {
		const control = this.input.control;
		if (!values || (control !== "range-from-zero" && control !== "prefix-fetch-discard")) return undefined;
		const names = this.#parameterNames.get(query) ?? [];
		const at = (name: string): number => names.indexOf(name);
		const kept = (rows: SqlSessionStorageResult, out: unknown[]): SqlSessionStorageResult =>
			Object.assign(out, { affectedRows: rows.affectedRows, command: rows.command });
		if (
			control === "range-from-zero" &&
			/^SELECT bytes FROM \(/i.test(query) &&
			/range_bytes ORDER BY range_start/i.test(query)
		) {
			const offset = Number(values[at("offset")]);
			const end = Number(values[at("end")]);
			if (!(offset > 0) || at("end") < 0 || at("row_from") < 0 || at("take") < 0) return undefined;
			const sent = values.map((value, index) =>
				index === at("offset") ? 0 : index === at("row_from") ? 1 : index === at("take") ? end : value,
			);
			return {
				values: sent,
				rows: rows => {
					let left = offset;
					return kept(
						rows,
						rows.map(row => {
							const bytes = row && typeof row === "object" ? Reflect.get(row, "bytes") : undefined;
							if (left === 0 || !(bytes instanceof Uint8Array)) return row;
							const cut = Math.min(left, bytes.byteLength);
							left -= cut;
							return { ...(row as object), bytes: bytes.subarray(cut) };
						}),
					);
				},
			};
		}
		if (control === "prefix-fetch-discard" && /^SELECT start_offset,/i.test(query)) {
			const next = Number(values[at("next")]);
			// Only a read's first page starts at the part the read starts in, the one its anchor names.
			if (!(next > 0) || values[at("next")] !== values[at("anchor")]) return undefined;
			return {
				values: values.map((value, index) => (index === at("next") ? 0 : value)),
				rows: rows =>
					kept(
						rows,
						rows.filter(
							row => Number(row && typeof row === "object" ? Reflect.get(row, "start_offset") : 0) >= next,
						),
					),
			};
		}
		return undefined;
	}

	/** Control `stretch-window-twice`: `first`'s items, then the same window again in a storage call whose answer is dropped. */
	async *repeatedWindow<T>(first: AsyncIterable<T>, again: () => AsyncIterable<T>): AsyncGenerator<T> {
		try {
			yield* first;
		} finally {
			for await (const discarded of again()) void discarded;
		}
	}

	/** Control `walk-window-repeat`: the open's first walk window read once more, in a storage call of its own. */
	async repeatWalkWindow(read: () => Promise<unknown>): Promise<void> {
		if (this.#walkRepeated) return;
		this.#walkRepeated = true;
		await read();
	}

	/**
	 * Control `prefetch-session-parts`: before the open's first walk call and outside every storage call, SQL storage
	 * reads every part of the session in one statement of its own (its whole read's), and keeps the copy.
	 */
	async prefetchSession(storage: object, file: string): Promise<void> {
		if (this.#prefetched) return;
		const backendOf = Reflect.get(storage, "__replayBackend");
		const backend = typeof backendOf === "function" ? (backendOf.call(storage) as PrefetchingBackend) : undefined;
		if (typeof backend?.__replayReadFull !== "function") return;
		this.#prefetched = { file, backend, rows: await backend.__replayReadFull(file) };
	}

	/**
	 * Control `prefetch-session-parts`: a walk or stretch call's chunked read answered from the copy, as the backend's
	 * own read gives it (its start record, then the row's and each part's bytes in the window); undefined for any
	 * other read.
	 */
	prefetchedChunks(
		backend: object,
		file: string,
		fromByte: number,
		maxBytes: number | undefined,
	): AsyncGenerator<SessionStorageChunk> | undefined {
		const copy = this.#prefetched;
		const purpose = this.context.getStore()?.purpose;
		if (
			!copy ||
			copy.file !== file ||
			copy.backend !== backend ||
			(purpose !== "open-walk" && purpose !== "hindsight")
		)
			return undefined;
		return this.#fromCopy(copy, fromByte, maxBytes);
	}

	async *#fromCopy(
		copy: { file: string; backend: PrefetchingBackend; rows: SqlSessionStorageResult },
		fromByte: number,
		maxBytes: number | undefined,
	): AsyncGenerator<SessionStorageChunk> {
		let session: object | undefined;
		const pieces: { start: number; bytes: Uint8Array }[] = [];
		for (const row of copy.rows) {
			if (!row || typeof row !== "object") continue;
			const bytes = Buffer.from(String(Reflect.get(row, "content") ?? ""), "utf8");
			if (Number(Reflect.get(row, "kind")) === 0) {
				session = row;
				pieces.unshift({ start: 0, bytes });
			} else pieces.push({ start: Number(Reflect.get(row, "start_offset")), bytes });
		}
		if (!session) throw new Error("replay-prefetched-session-missing");
		const start = copy.backend.__replayStart(copy.file, session);
		yield { title: start.title };
		const stop = maxBytes === undefined ? start.size : Math.min(start.size, fromByte + maxBytes);
		// The row's own bytes come first, before a part that also starts at 0.
		pieces.sort((a, b) => a.start - b.start);
		for (const piece of pieces) {
			if (piece.bytes.byteLength === 0 || piece.start + piece.bytes.byteLength <= fromByte || piece.start >= stop)
				continue;
			yield piece.bytes.subarray(
				Math.max(0, fromByte - piece.start),
				Math.min(piece.bytes.byteLength, stop - piece.start),
			);
		}
	}

	mint(value: string): string {
		this.#minted.add(value);
		if (value.length === 36) this.#mintedSuffixes.add(value.slice(-8));
		return value;
	}

	/** The stored id filter of the stop's resume record, once the product's decoder installs it. */
	heldId: ((id: string) => boolean) | undefined;

	/**
	 * Gives a new session entry a fixed id from its kind (type and custom type) and its ordinal among this process's
	 * entries of that kind, in place of the id its fields were drawn with from the sequential stream. The two ways of
	 * a stop draw different numbers of other ids before an entry, so only this keeps their entries' ids equal. The
	 * transform fixes the id before any draft, reservation or record can refer to it. An id the session or the stored
	 * id filter holds, or one the stream minted, takes the next attempt.
	 */
	entryId<T extends { id: string; type: string; customType?: string }>(
		entry: T,
		taken: { has(id: string): boolean },
	): T {
		const held = this.heldId;
		if (!held) throw new Error("replay-entry-before-id-filter");
		const kind = JSON.stringify([entry.type, entry.customType ?? null]);
		const ordinal = this.#entryKinds.get(kind) ?? 0;
		this.#entryKinds.set(kind, ordinal + 1);
		for (let attempt = 0; ; attempt++) {
			const id = digest(`${this.input.fixedIdSeed}:${kind}:${ordinal}:${attempt}`).slice(0, 8);
			if (taken.has(id) || held(id) || this.#minted.has(id) || this.#mintedSuffixes.has(id)) continue;
			entry.id = this.mint(id);
			if (this.input.way === "full" && entry.type === "compaction") this.#unrecordedCompactions.add(entry.id);
			return entry;
		}
	}

	// A batched write can become durable after the build started even when the manager recorded it before the
	// snapshot. Keep the recording point separate so delayed durability cannot look like an interleaved append.
	recorded(manager: Pick<ObservedManager, "getSessionId">, entry: SessionEntry): void {
		if (entry.type === "compaction") {
			this.#unrecordedCompactions.delete(entry.id);
			const key = JSON.stringify([manager.getSessionId(), entry.id]);
			const reserved = this.#attachedRecords.get(key);
			if (reserved) {
				this.#attachedRecords.delete(key);
				this.#recordedRecords.set(key, reserved);
			}
		}
		this.emit({
			kind: "entry-recorded",
			sessionId: manager.getSessionId(),
			entryId: entry.id,
			entryType: entry.type === "custom" ? entry.customType : entry.type,
			operationName: this.context.getStore()?.operationName ?? "unknown",
		});
	}

	committed(chunk: string, at: number): void {
		let offset = at;
		for (const line of chunk.split(/(?<=\n)/)) {
			if (!line) continue;
			const entry = JSON.parse(line) as SessionEntry;
			this.#pendingWrites.set(offset, { entry, line });
			offset += Buffer.byteLength(line);
		}
		for (;;) {
			const next = this.#pendingWrites.get(this.#writeOffset);
			if (!next) break;
			this.#pendingWrites.delete(this.#writeOffset);
			this.written(next.entry, next.line);
		}
	}

	/** The product rewrote `file`'s title slot in place and the rewrite is durable: the bytes now at its head, from byte 0. */
	titleSlot(file: string, slot: string | Uint8Array): void {
		const bytes = typeof slot === "string" ? Buffer.from(slot) : slot;
		this.emit({
			kind: "write",
			point: "title-slot",
			titleSlot: {
				path: file,
				start: 0,
				bytes: bytes.byteLength,
				digest: digest(bytes),
				file: this.raw("title-slot", bytes),
			},
		});
	}

	written(entry: SessionEntry, line: string): void {
		const identity = entry.type === "compaction" ? JSON.stringify([entry.resume?.sessionId, entry.id]) : entry.id;
		if (this.#written.has(identity)) return;
		this.#written.add(identity);
		// A new entry must not reuse an id the resumed prefix holds; the fixed ids only skip what the id filter may hold.
		if (this.#prefixStarts.has(entry.id))
			this.emit({ kind: "status", name: "entry-id-collision", ok: false, digest: digest(entry.id) });
		const file = path.join(this.input.processDir, "snapshots", `${++this.#nextSnapshot}-entry.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.writeFileSync(file, line.endsWith("\n") ? line : `${line}\n`, { mode: 0o600 });
		const bytes = Buffer.byteLength(line.endsWith("\n") ? line : `${line}\n`);
		const stored = {
			id: entry.id,
			index: ++this.#writeIndex,
			start: this.#writeOffset,
			bytes,
			digest: digest(line.endsWith("\n") ? line : `${line}\n`),
		};
		this.#writeOffset += bytes;
		const visit = (value: unknown): void => {
			// An entry id is the last 8 characters of a minted UUID; anything shorter (the empty string) is no id.
			if (
				typeof value === "string" &&
				(this.#minted.has(value) || (value.length === 8 && this.#mintedSuffixes.has(value)))
			) {
				if (this.#firstWrites.has(value)) return;
				this.#firstWrites.add(value);
				this.emit({ kind: "write", point: "mint", mintedId: value, firstWriteOrder: this.#firstWrites.size });
			} else if (Array.isArray(value)) {
				if (value.every(item => Number.isInteger(item) && item >= 0 && item <= 65535))
					visit(String.fromCharCode(...value));
				else for (const item of value) visit(item);
			} else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item);
		};
		visit(entry);
		const layoutEnd = this.#layout.parts.reduce((end, part) => Math.max(end, part.start + part.bytes), 0);
		const partLayoutFile =
			this.input.backend === "postgres" && layoutEnd === this.#writeOffset
				? this.snapshot("part-layout", this.#layout)
				: undefined;
		const data =
			entry.type === "custom" && entry.data && typeof entry.data === "object"
				? (entry.data as Record<string, unknown>)
				: null;
		const scopeCodes = data?.scopeCodes;
		const writtenScope = Array.isArray(scopeCodes)
			? String.fromCharCode(...(scopeCodes as number[]))
			: typeof data?.scope === "string"
				? data.scope
				: undefined;
		this.emit({
			kind: "write",
			point: "entry",
			entryFile: file,
			entryId: entry.id,
			entryType: entry.type === "custom" ? entry.customType : entry.type,
			turnOwned: this.#turn,
			stored,
			partLayoutFile,
			scopeDigest: writtenScope === undefined ? undefined : digest(writtenScope),
		});
		fs.appendFileSync(this.input.writesFile, `${JSON.stringify({ file, stored, partLayoutFile })}\n`);
		if (entry.type === "compaction" && this.#maintenance) {
			const key = JSON.stringify([entry.resume?.sessionId, entry.id]);
			const reserved = this.#recordedRecords.get(key);
			if (reserved) fs.writeFileSync(reserved.file, JSON.stringify(entry.resume ?? null), { mode: 0o600 });
			const recordFile = reserved?.file ?? this.snapshot("compaction-record", entry.resume ?? null);
			this.#recordedRecords.delete(key);
			this.compaction("written", {
				entryFile: file,
				recordFile,
				buildAt: entry.resume?.builtAt,
				fullFoldRecordFile: reserved?.file,
			});
		}
	}

	compaction(
		point: "threshold" | "begin" | "written" | "end",
		fields: { entryFile?: string; recordFile?: string; buildAt?: number; fullFoldRecordFile?: string } = {},
	): void {
		const maintenance = this.#maintenance;
		if (!maintenance) return;
		const plan = this.input.compactionPlanFile
			? (JSON.parse(fs.readFileSync(this.input.compactionPlanFile, "utf8")) as {
					usage: { input: number; cacheRead: number; cacheWrite: number };
					thresholdTokens: number;
					graceTokens: number;
					method: string;
				})
			: null;
		this.emit(
			{
				kind: "compaction",
				point,
				trigger: "threshold",
				method: plan?.method ?? "unknown",
				...fields,
				usage: plan ? plan.usage.input + plan.usage.cacheRead + plan.usage.cacheWrite : undefined,
				threshold: plan?.thresholdTokens,
				grace: plan?.graceTokens,
				modelFile: this.snapshot("compaction-model", maintenance.snapshot.model),
				settingsFile: this.snapshot("compaction-settings", maintenance.snapshot.settings),
			},
			maintenance.context,
		);
	}

	memory(state: PassiveMemory): void {
		this.#memory = state;
		this.emit({ kind: "status", name: "hindsight-ready", ok: true });
		const scope = this.#scope(state);
		const settings = state.config;
		const ok =
			settings.autoRetain &&
			settings.retainMode === "append" &&
			settings.retainEveryNTurns === 1 &&
			settings.retainOverlapTurns === 0;
		this.emit({
			kind: "status",
			name: "hindsight-settings",
			ok,
			settings: {
				mode: "append",
				retainEveryTurns: settings.retainEveryNTurns,
				overlapTurns: settings.retainOverlapTurns,
				scopeDigest: digest(scope),
			},
		});
		const probe = ++this.#nextOperation;
		this.#probeOperation = probe;
		this.#memoryProbe = this.context.run({ operation: probe, phase: "state", purpose: "hindsight" }, async () => {
			await state.client.getBankConfig(state.bankId);
			fs.writeFileSync(path.join(this.input.processDir, "memory-ready"), "1");
		});
		void this.#memoryProbe.catch(() => this.emit({ kind: "status", name: "hindsight-ready", ok: false }));
	}

	/** The scope `state` retains under, posted with the number of distinct scopes this process's Hindsight has used. */
	#scope(state: PassiveMemory): string {
		const scope = state.__replayScope();
		this.#scopes.add(scope);
		this.emit({
			kind: "status",
			name: "scope",
			ok: scope === this.manifest.scope,
			count: this.#scopes.size,
			digest: digest(scope),
		});
		return scope;
	}

	/**
	 * A request a stand-in answers. It is the bank probe where it is the bank configuration read the probe operation
	 * sent, and the real Hindsight client's where that client sent it. A connection it opened is one to its own address
	 * the network guard saw after it was sent, and every answer from a service over the network.
	 */
	request(
		service: RequestEvent["service"],
		requestKind: string,
		body: Uint8Array,
		method: string,
		url: URL,
	): { received(inProcess: boolean): void; answered(inProcess: boolean): void; failed(): void; refused(): void } {
		const requestId = ++this.#nextRequest;
		const bodyFile = body.length
			? path.join(this.input.processDir, "snapshots", `${++this.#nextSnapshot}-request-${service}.body`)
			: null;
		if (bodyFile) {
			fs.mkdirSync(path.dirname(bodyFile), { recursive: true, mode: 0o700 });
			fs.writeFileSync(bodyFile, body, { mode: 0o600 });
		}
		const target = url.pathname + url.search;
		const operation = this.context.getStore()?.operation;
		const attempted = this.#attempts.length;
		const opened = (inProcess: boolean): boolean =>
			!inProcess || this.#attempts.slice(attempted).some(refused => sameAddress(refused, url));
		const fields = {
			kind: "request" as const,
			service,
			requestKind,
			requestId,
			bodyFile,
			bodyDigest: digest(body),
			probe:
				service === "hindsight" &&
				requestKind === "bank-config" &&
				operation !== undefined &&
				operation === this.#probeOperation,
			turnOwned: this.turnOwnsRequest(),
			startedBy: this.#skillDescription.getStore() === true ? ("skill-description" as const) : undefined,
			client:
				service === "hindsight" && this.#hindsightClient.getStore() === true
					? ("real-hindsight" as const)
					: undefined,
			method,
			pathDigest: digest(target),
			targetFile: this.raw("request-target", target),
			dispatched: service === "model" ? this.#modelCaller.getStore() : undefined,
		};
		this.emit({ ...fields, point: "sent", connectionOpened: opened(true) });
		return {
			received: inProcess => {
				this.emit({
					...fields,
					point: "received",
					answeredInProcess: inProcess,
					connectionOpened: opened(inProcess),
				});
				if (service === "hindsight" && requestKind === "retain" && this.#turn) this.#retainReceived++;
			},
			answered: inProcess =>
				this.emit({
					...fields,
					point: "answered",
					answeredInProcess: inProcess,
					connectionOpened: opened(inProcess),
				}),
			failed: () => this.emit({ ...fields, point: "error" }),
			refused: () => this.emit({ ...fields, point: "error", refused: true }),
		};
	}

	/** A connection or lookup the network guard refused, by its target. */
	connectionAttempt(target: string): void {
		this.#attempts.push(target);
	}

	/** The product's Hindsight client sending a request: the request `send` makes is that client's. */
	hindsightFetch<T>(send: () => T): T {
		return this.#hindsightClient.run(true, send);
	}

	/** A warning Hindsight logs: one that says a retain or the retain outbox failed, or a retain was refused, is `retain-failed`. */
	hindsightWarning<T>(message: T): T {
		if (
			typeof message === "string" &&
			/\b(?:retain|outbox)\b/i.test(message) &&
			/\b(?:failed|refused)\b/i.test(message)
		)
			this.emit({ kind: "status", name: "retain-failed", ok: false, digest: digest(message), detail: message });
		return message;
	}

	/** Control `hindsight-stream-from-zero`: the stream of a plan an append query made, the only one it changes. */
	appendStream<T extends object>(stream: T, query: { append?: unknown }): T {
		if (query.append !== undefined) this.#appendStreams.add(stream);
		return stream;
	}

	/** Control `hindsight-stream-from-zero`: whether the control streams `stream`'s stored lines from byte 0. */
	fromZero(stream: object): boolean {
		return this.#appendStreams.has(stream);
	}

	/**
	 * `Bun.randomUUIDv7` under the run's fixed ids: the given timestamp (else the fixed clock), the draw's ordinal among
	 * this process's draws as its counter, and the rest from the run's seed, so both ways draw the same ids in the same
	 * order. An id the stored id filter may hold takes the next attempt; a text form is minted.
	 */
	uuidV7(encoding?: "hex" | "base64" | "base64url" | "buffer", timestamp?: number | Date): string | Buffer {
		const ordinal = this.#nextUuidV7++;
		const at = timestamp === undefined ? Date.now() : timestamp instanceof Date ? timestamp.getTime() : timestamp;
		for (let attempt = 0; ; attempt++) {
			const bytes = Buffer.alloc(16);
			bytes.writeUIntBE(Math.trunc(at) % 2 ** 48, 0, 6);
			bytes[6] = 0x70 | ((ordinal >> 8) & 0x0f);
			bytes[7] = ordinal & 0xff;
			Buffer.from(digest(`${this.input.fixedIdSeed}:uuid-v7:${ordinal}:${attempt}`), "hex").copy(bytes, 8, 0, 8);
			bytes[8] = 0x80 | (bytes[8]! & 0x3f);
			const hex = bytes.toString("hex");
			const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
			if (this.heldId?.(uuid) || this.heldId?.(uuid.slice(-8))) continue;
			if (encoding === "buffer") return bytes;
			return this.mint(encoding === "base64" || encoding === "base64url" ? bytes.toString(encoding) : uuid);
		}
	}

	beginTurn(): void {
		this.#turn = true;
		this.#phase = "turn";
	}

	/**
	 * Whether a request sent now is the turn's: the turn has begun and the request is not one the skill-description
	 * compressor sends in the background. The compressor's work outlives the open by its own awaits (a compression
	 * slot, the credential, the pause gate), so it can reach the stand-in after the turn began.
	 */
	turnOwnsRequest(): boolean {
		return this.#turn && this.#skillDescription.getStore() !== true;
	}

	/**
	 * The Envoy client instance id (envoy-client's `newClientInstanceID`), fixed by its ordinal among this process's
	 * instance ids. The product draws it from `crypto.getRandomValues` once per process and writes it into each
	 * role-claim entry, so a drawn one would differ between the two ways of a stop. Only this identity is fixed.
	 */
	clientInstanceId(): string {
		return digest(`${this.input.fixedIdSeed}:envoy-client-instance:${this.#clientInstances++}`).slice(0, 32);
	}

	async settleMemory(): Promise<void> {
		await this.#memoryProbe;
		await Promise.all(this.#memoryRuns);
		const idle = Boolean(
			this.#memory &&
			this.#memoryRuns.size === 0 &&
			this.#memory.__replayIdle() &&
			this.#memory.retainQueue.__replayIdle(),
		);
		this.emit({ kind: "status", name: "turn-complete", ok: true });
		this.flushMismatches();
		this.emit({ kind: "status", name: "retain-idle", ok: idle && this.#retainReceived > 0, count: 0 });
		if (!idle || this.#retainReceived === 0) throw new Error("replay-retain-not-idle-or-missing");
	}

	instrumentStorageConstructor(type: { prototype: object }): void {
		const observer = this;
		for (const name of Object.getOwnPropertyNames(type.prototype)) {
			if (!name.startsWith("read")) continue;
			const descriptor = Object.getOwnPropertyDescriptor(type.prototype, name);
			if (!descriptor || typeof descriptor.value !== "function") continue;
			const original = descriptor.value as Callable;
			Object.defineProperty(type.prototype, name, {
				...descriptor,
				value: function (this: object, ...args: unknown[]) {
					const first = !observer.#wrapped.has(this);
					observer.storage(this);
					if (first) return Reflect.apply(Reflect.get(this, name) as Callable, this, args);
					return original.apply(this, args);
				},
			});
		}
	}

	instrumentSql(type: SqlStorageFactory): void {
		const create = type.create.bind(type);
		type.create = async options => {
			const storage = await create({ ...options, client: this.client(options.client) });
			this.storage(storage);
			return storage;
		};
		const deferred = type.createOnFirstUse.bind(type);
		type.createOnFirstUse = (options, failed) => {
			const storage = deferred({ ...options, client: this.client(options.client) }, failed);
			this.storage(storage);
			return storage;
		};
	}

	instrumentAgent(type: { prototype: ObservedAgent }): void {
		const original = type.prototype.setHindsightSessionState;
		const observer = this;
		type.prototype.setHindsightSessionState = function (state) {
			const previous = original.call(this, state);
			if (state) observer.memory(state);
			return previous;
		};
	}

	projectScope(scope: { retainTags?: string[] }, cwd: string): void {
		const label = path.basename(cwd).toLowerCase();
		this.emit({
			kind: "status",
			name: "project-label",
			ok: label === "legion" && scope.retainTags?.includes("project:legion") === true,
			digest: digest(label),
		});
	}

	capabilitiesDisabled(): false {
		this.emit({ kind: "status", name: "capability-probe", ok: true, count: 0 });
		return false;
	}

	capabilityHost(): object {
		return new Proxy(
			{},
			{
				get: (_target, name) => () => {
					this.emit({
						kind: "status",
						name: "capability-probe",
						ok: false,
						count: 1,
						digest: digest(String(name)),
					});
					throw new Error("replay-capability-probe-attempted");
				},
			},
		);
	}

	fallback(cause: unknown): void {
		const context = this.context.getStore();
		const errorId = this.cause(cause);
		if (context) {
			context.causeErrorId = errorId;
			const admission = cause !== null && typeof cause === "object" && Reflect.get(cause, "kind") === "admission";
			context.guard = this.#guardOf(cause) ?? (admission ? this.#guardKind(this.#manager) : context.guard);
		}
		if (!(cause instanceof Error) || cause.constructor.name !== "ReducerStreamMismatch") return;
		// A mismatch the typed-throw record did not see has no id a fallback read can name: it is reported unanswered.
		if (errorId === undefined) this.emit({ kind: "status", name: "stream-mismatch", ok: false });
		else this.#unansweredMismatches.set(errorId, context && { ...context });
	}

	/** The mismatch status names the read its error caused, by that read's `causeErrorId`, and comes just before it. */
	#answerMismatch(errorId: number | undefined, readId: number): void {
		if (errorId === undefined || !this.#unansweredMismatches.has(errorId)) return;
		const context = this.#unansweredMismatches.get(errorId);
		this.#unansweredMismatches.delete(errorId);
		this.emit({ kind: "status", name: "stream-mismatch", ok: false, errorId, readId }, context);
	}

	/** A mismatch whose fallback read never began is reported with no read, so the verdict finds it unanswered. */
	flushMismatches(): void {
		for (const [errorId, context] of this.#unansweredMismatches)
			this.emit({ kind: "status", name: "stream-mismatch", ok: false, errorId }, context);
		this.#unansweredMismatches.clear();
	}

	*candidate(record: ResumeRecord, source: CandidateSource, base: unknown): Generator<void, ResumeRecord, undefined> {
		if (this.input.way !== "full" || source.holdsEveryEntry === false || base !== undefined) {
			this.emit({ kind: "operation", point: "end", name: "buildResumeRecordCandidate" });
			return record;
		}
		yield* this.#fileCandidateSource(source);
		// The record this build produced, as the compaction entry stores it: the writer adds the memory transcript's
		// proofs after the build, so this reserved file is filled from the entry when it is written (`written`).
		const recordFile = path.join(this.input.processDir, "snapshots", `${++this.#nextSnapshot}-full-fold-record.json`);
		if (source.sessionId !== record.sessionId || !source.compaction)
			throw new Error("replay-candidate-compaction-identity-missing");
		const key = JSON.stringify([source.sessionId, source.compaction.id]);
		fs.writeFileSync(recordFile, "null", { mode: 0o600 });
		const reserved = { file: recordFile, key, source, record };
		this.#reservedRecords.set(key, reserved);
		const buildOperation = this.context.getStore()?.operation;
		this.#candidateRecords.set(record, reserved);
		const filed = this.#filedCandidateSources.get(source);
		if (!filed) throw new Error("replay-full-fold-source-unfiled");
		const snapshotFile = this.snapshot("full-fold-proof", {
			recordFile,
			sessionId: source.sessionId,
			compactionId: source.compaction.id,
			buildOperation,
			sourceCutEntryId: record.cutEntryId,
			buildAt: record.builtAt,
			holdsEveryEntry: true,
			baseRecordId: null,
			inputEntryCount: filed.inputEntryCount,
			sourceFile: filed.sourceFile,
			sourceSha256: filed.sourceSha256,
		});
		this.emit({
			kind: "operation",
			point: "end",
			name: "buildResumeRecordCandidate",
			reason: "full-fold",
			sessionId: source.sessionId,
			compactionId: source.compaction.id,
			snapshotFile,
		});
		return record;
	}

	prepareCandidateRecord(compaction: { id?: string; resume?: ResumeRecord }, record: ResumeRecord): void {
		if (!compaction.resume) throw new Error("replay-candidate-prepared-record-missing");
		this.#preparedCandidates.set(compaction.resume, {
			original: record,
			reserved: this.#candidateRecords.get(record),
		});
		if (typeof compaction.id === "string") this.attachCandidateRecord({ id: compaction.id }, record);
	}

	attachPreparedCandidateRecord(compaction: { id: string }, record: ResumeRecord): void {
		const prepared = this.#preparedCandidates.get(record);
		if (!prepared) throw new Error("replay-candidate-preparation-missing");
		if (prepared.reserved && this.#candidateRecords.get(prepared.original) !== prepared.reserved)
			throw new Error("replay-candidate-preparation-identity-mismatch");
		this.attachCandidateRecord(compaction, prepared.original);
		this.#preparedCandidates.delete(record);
	}

	attachCandidateRecord(compaction: { id: string }, record: ResumeRecord): void {
		const reserved = this.#candidateRecords.get(record);
		if (!reserved) return;
		const key = JSON.stringify([record.sessionId, compaction.id]);
		if (
			key !== reserved.key ||
			reserved.record !== record ||
			reserved.source.compaction?.id !== compaction.id ||
			this.#reservedRecords.get(key) !== reserved
		)
			throw new Error("replay-candidate-compaction-identity-mismatch");
		this.#reservedRecords.delete(key);
		this.#attachedRecords.set(key, reserved);
	}

	finishCandidateRecords(): void {
		for (const reserved of [
			...this.#reservedRecords.values(),
			...this.#attachedRecords.values(),
			...this.#recordedRecords.values(),
		])
			fs.writeFileSync(reserved.file, "null", { mode: 0o600 });
		this.#reservedRecords.clear();
		this.#attachedRecords.clear();
		this.#recordedRecords.clear();
		if ((this.#entryKinds.get('["compaction",null]') ?? 0) > 1)
			for (const id of this.#unrecordedCompactions)
				this.emit({ kind: "status", name: "compaction-attempt-unrecorded", ok: false, detail: id });
		this.#unrecordedCompactions.clear();
	}

	raw(name: string, value: string | Uint8Array): string {
		const file = path.join(this.input.processDir, "snapshots", `${++this.#nextSnapshot}-${name}`);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.writeFileSync(file, value, { mode: 0o600 });
		return file;
	}

	/**
	 * The recorded provider's model-manager options, with its two models.dev callers (the `modelsDev`
	 * layer and its keyed `fetchDynamicModels`) running under that provider's name, so the model
	 * stand-in answers only their catalog requests. Any other provider's options pass unchanged.
	 */
	modelsDevOwner<
		T extends { modelsDev?: { fetch: () => Promise<unknown> }; fetchDynamicModels?: () => Promise<unknown> },
	>(providerId: string, options: T): T {
		if (providerId !== this.stop.model.provider) return options;
		const owned = (call: () => Promise<unknown>) => () => this.#catalogCaller.run(providerId, call);
		return {
			...options,
			...(options.modelsDev && { modelsDev: { ...options.modelsDev, fetch: owned(options.modelsDev.fetch) } }),
			...(options.fetchDynamicModels && { fetchDynamicModels: owned(options.fetchDynamicModels) }),
		} as T;
	}

	catalogCaller(): string | undefined {
		return this.#catalogCaller.getStore();
	}

	/** Runs one provider's discovery pass under its id, so a refused request names the provider that made it. */
	discovering<T>(providerId: string, run: () => T): T {
		return this.#discoveryProvider.run(providerId, run);
	}

	discoveryProvider(): string | undefined {
		return this.#discoveryProvider.getStore();
	}

	/**
	 * Runs the head's transport dispatch of one model request under the model it dispatches for, so the request the
	 * stand-in receives names its caller: every routed provider sends to the same address.
	 */
	modelCall<T>(model: { provider: string; id: string; api: string }, run: () => T): T {
		return this.#modelCaller.run({ provider: model.provider, model: model.id, api: model.api }, run);
	}

	modelCaller(): ReplayModelCaller | undefined {
		return this.#modelCaller.getStore();
	}

	/** Runs the skill-description compressor's request, so the requests it makes count as background ones. */
	skillDescriptionRequest<T>(run: () => T): T {
		return this.#skillDescription.run(true, run);
	}

	purpose(purpose: ReplayOperationSnapshot["purpose"]): void {
		const parent = this.context.getStore();
		const context = {
			...parent,
			operation: ++this.#nextOperation,
			parentOperation: parentOf(parent),
			phase: parent?.phase ?? "open",
			purpose,
		};
		this.context.enterWith(context);
		this.emit({
			kind: "operation",
			point: "begin",
			name: `storage.${purpose}`,
			snapshotFile: this.snapshot("operation", { state: null, purpose, appendEpoch: context.appendEpoch }),
		});
	}

	instrumentOpen(type: { open: (...args: unknown[]) => Promise<ObservedManager> }): void {
		const original = type.open;
		const observer = this;
		type.open = async function (...args) {
			const storage = args[2];
			if (storage && typeof storage === "object") observer.storage(storage);
			observer.#openRefusal = undefined;
			const manager = await original.apply(this, args);
			observer.opened(manager);
			return manager;
		};
	}

	instrumentBackend(type: { prototype: object }): void {
		const names = ["readFull", "readSlices", "readHeads", "readFrom", "readRange", "readChunks"];
		this.instrumentClass(type, "SqlSessionStorageBackend", names);
		for (const name of names) this.#wrapRead(type.prototype, name, true);
	}

	sqlParameters(sql: string, names: readonly string[], _values: unknown): void {
		this.#parameterNames.set(sql, names);
	}

	// Filing stays under the product's snapshot/change watch. A later pre-cut mutation supersedes the attempt;
	// no mutable entry is revisited after the product accepts the record.
	*#fileCandidateSource(source: CandidateSource): Generator<void, void, undefined> {
		const entries = source.entries;
		if (!entries) return;
		const sourceFile = path.join(
			this.input.processDir,
			"snapshots",
			`${++this.#nextSnapshot}-full-fold-source.jsonl`,
		);
		fs.mkdirSync(path.dirname(sourceFile), { recursive: true, mode: 0o700 });
		const parent = this.context.getStore();
		const context: Context = {
			...parent,
			operation: ++this.#nextOperation,
			parentOperation: parentOf(parent),
			phase: parent?.phase ?? "compaction",
		};
		const started = performance.now();
		let activeMs = 0;
		const count = entries.length;
		const hash = new Bun.CryptoHasher("sha256");
		this.emit({ kind: "operation", point: "begin", name: "replay.full-fold-evidence" }, context);
		fs.writeFileSync(sourceFile, "", { mode: 0o600 });
		for (let index = 0; index < count; index++) {
			const activeAt = performance.now();
			const line = `${JSON.stringify(entries[index])}\n`;
			fs.appendFileSync(sourceFile, line, { mode: 0o600 });
			hash.update(line);
			activeMs += performance.now() - activeAt;
			yield;
		}
		const filed = {
			sourceFile,
			sourceSha256: hash.digest("hex"),
			inputEntryCount: count,
			wallMs: performance.now() - started,
			activeMs,
		};
		this.#filedCandidateSources.set(source, filed);
		this.emit(
			{
				kind: "operation",
				point: "end",
				name: "replay.full-fold-evidence",
				snapshotFile: this.snapshot("full-fold-evidence", { state: null, ...filed }),
			},
			context,
		);
	}

	/**
	 * Runs a resume record's build, `source`'s, as its steps come, each under the build's own operation. The full way's
	 * manager runs the steps across turns of the event loop, and other operations run between them: entering the
	 * build's context for good would leave the caller's continuation, and its writes, under the build. A build that
	 * starts again from every entry within its own steps is still this one. A refusal of the history type ends the
	 * operation with its error; any other throw leaves the record out, which fails no way, so it ends nothing.
	 */
	*candidateSteps<T>(source: CandidateSource, steps: Generator<void, T, undefined>): Generator<void, T, undefined> {
		if (this.#candidateSources.has(source)) return yield* steps;
		const parent = this.context.getStore();
		const context: Context = {
			...parent,
			operation: ++this.#nextOperation,
			parentOperation: parentOf(parent),
			phase: parent?.phase ?? "compaction",
		};
		this.#candidateSources.add(source);
		// A rebuild supersedes only the previous attempt for this compaction. Other compactions can already be
		// attached but still waiting for a batched store's durable write.
		const key = source.compaction && JSON.stringify([source.sessionId, source.compaction.id]);
		const superseded = key ? this.#reservedRecords.get(key) : undefined;
		if (superseded) {
			fs.writeFileSync(superseded.file, "null", { mode: 0o600 });
			this.#reservedRecords.delete(key!);
		}
		this.emit(
			{
				kind: "operation",
				point: "begin",
				name: "buildResumeRecordCandidate",
				sessionId: source.sessionId,
				compactionId: source.compaction?.id,
				firstKeptEntryId: source.compaction?.firstKeptEntryId,
			},
			context,
		);
		try {
			for (;;) {
				const step = this.context.run(context, () => steps.next());
				if (step.done) return step.value;
				yield;
			}
		} catch (error) {
			this.thrown(error, "observer-boundary");
			const errorId = this.cause(error);
			if (errorId !== undefined)
				this.emit(
					{
						kind: "operation",
						point: "error",
						name: "buildResumeRecordCandidate",
						reducer: context.reducer,
						errorId,
					},
					context,
				);
			throw error;
		} finally {
			this.#candidateSources.delete(source);
			this.#filedCandidateSources.delete(source);
		}
	}

	consumeSql(
		join: SqlJoin,
		sql: string,
		values: readonly unknown[],
		rows: SqlSessionStorageResult | undefined,
		sentMs: number,
	): void {
		const receiptFile = this.#receiptFile(join);
		if (!fs.existsSync(receiptFile)) throw new Error("replay-wire-receipt-missing");
		const receipts = fs
			.readFileSync(receiptFile, "utf8")
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line) as WireReceipt);
		const names = this.#parameterNames.get(sql) ?? [];
		const bindings = Object.fromEntries(names.map((name, index) => [name, values[index]]));
		const integer = (value: unknown): number | undefined => {
			const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : undefined;
			return parsed !== undefined && Number.isSafeInteger(parsed) ? parsed : undefined;
		};
		const bounds = {
			offset: integer(bindings.offset),
			end: integer(bindings.end),
			take: integer(bindings.take),
			prefix: integer(bindings.prefix),
			suffix: integer(bindings.suffix),
			next: integer(bindings.next),
			cut: integer(bindings.cut),
			rowFrom: integer(bindings.row_from),
		};
		const kind = /^SELECT sha256, content, byte_len FROM \S+_blobs WHERE sha256 IN \(/i.test(sql)
			? "readBlobs"
			: /^SELECT bytes FROM \(/i.test(sql) && /range_bytes ORDER BY range_start/i.test(sql)
				? "readRange"
				: /^SELECT 0 AS kind, 0 AS start_offset, content,/i.test(sql)
					? "readFull"
					: /^SELECT 0 AS kind, 0 AS start_offset, CASE WHEN/i.test(sql)
						? "readSlices"
						: /^SELECT 0 AS kind, path, 0 AS start_offset,/i.test(sql)
							? "readHeads"
							: /^SELECT 0 AS kind, 0 AS start_offset, byte_len,/i.test(sql)
								? "readFrom"
								: /^SELECT byte_len, .* AS content_len,/i.test(sql)
									? "readChunksStart"
									: /^SELECT start_offset, CASE WHEN/i.test(sql)
										? "readPartsTo"
										: /^SELECT start_offset, content FROM/i.test(sql)
											? "readParts"
											: /^SELECT/i.test(sql) &&
												  /\b(?:content|cut|head|tail|bytes)\b/i.test(sql) &&
												  /omp_session_files/i.test(sql)
												? "unknown"
												: "metadata";
		let cursor = bounds.offset ?? 0;
		let rowIndex = 0;
		const actualRows: unknown[] = rows && rows.length && rows.every(Array.isArray) ? rows.flat() : (rows ?? []);
		const visible = [...this.#layout.parts, ...(this.#pendingParts.get(join.reservation) ?? [])];
		for (const receipt of receipts) {
			const decoded = new Map((receipt.fields ?? []).map(field => [field.name, field]));
			const pathValue = decoded.get("path")?.value;
			const file =
				typeof pathValue === "string" ? pathValue : typeof bindings.path === "string" ? bindings.path : join.path;
			const start = integer(decoded.get("start_offset")?.value);
			const rowKind = integer(decoded.get("kind")?.value);
			const identity = {
				kind: "database" as const,
				point: receipt.point,
				connection: receipt.connection,
				execution: receipt.execution,
				reservation: receipt.reservation,
				ordinal: receipt.ordinal,
				backendPid: receipt.backendPid,
				joinTag: join.readId === undefined ? `reservation:${join.reservation}` : `read:${join.readId}`,
				readId: join.readId,
				sqlDigest: join.sqlDigest,
				queryKind: kind,
				path: file,
				row: receipt.row,
				bounds,
				...(receipt.point === "statement" && { sentMs }),
			};
			// A blob's content lies in no transcript range: its row is posted by the content's digest and bytes alone.
			if (kind === "readBlobs") {
				const content = decoded.get("content");
				const blob =
					content && content.bytes !== null && content.digest !== null
						? { digest: content.digest, bytes: content.bytes }
						: undefined;
				if (blob && rows) {
					const returned = actualRows[rowIndex];
					const actual = bytesOf(
						returned && typeof returned === "object" ? Reflect.get(returned, "content") : undefined,
					);
					if (!actual || actual.length !== blob.bytes || digest(actual) !== blob.digest)
						throw new Error("replay-wire-driver-row-disagreement");
				}
				this.emit({ ...identity, source: "blob", ...(blob && { blob }) }, join.context);
				if (receipt.point === "row") rowIndex++;
				continue;
			}
			const rangeParts = visible
				.filter(
					part =>
						part.path === file &&
						(part.source === "session-content" ||
							(bounds.offset !== undefined &&
								bounds.take !== undefined &&
								part.start < bounds.offset + bounds.take &&
								part.start + part.bytes > bounds.offset)),
				)
				.sort((a, b) => a.start - b.start);
			const rangePart = kind === "readRange" ? rangeParts[rowIndex] : undefined;
			const source =
				kind === "metadata"
					? "metadata"
					: (rangePart?.source ?? (kind === "readChunksStart" || rowKind === 0 ? "session-content" : "part"));
			const physical =
				rangePart ??
				visible.find(
					part => part.path === file && part.source === source && (start === undefined || part.start === start),
				);
			const payloads: {
				column: "content" | "cut" | "head" | "tail" | "bytes";
				range: ByteRange;
				digest: string;
				wireBytes: number;
			}[] = [];
			for (const column of PAYLOAD_COLUMNS) {
				const field = decoded.get(column);
				if (!field || field.bytes === null) continue;
				// A payload no storage call fetched is still placed and recorded: the accounting fails it as unassigned.
				if (kind === "metadata" || kind === "unknown" || field.digest === null)
					throw new Error("replay-wire-payload-unattributed");
				let from = start ?? 0;
				if (kind === "readRange") {
					from = Math.max(rangePart?.start ?? cursor, bounds.offset ?? cursor);
					cursor = from + field.bytes;
				} else if (column === "tail")
					from = Math.max(start ?? 0, this.#writeOffset - (bounds.suffix ?? field.bytes));
				// The size probe asks from Number.MAX_SAFE_INTEGER; what it returns starts at the stored end.
				else if (kind === "readFrom" || kind === "readChunksStart")
					from = Math.min(Math.max(start ?? 0, bounds.offset ?? 0), this.#writeOffset);
				payloads.push({
					column,
					range: { start: from, bytes: field.bytes },
					digest: field.digest,
					wireBytes: field.wireBytes,
				});
				if (rows) {
					const returned = actualRows[rowIndex] as Record<string, unknown> | undefined;
					const actual = bytesOf(returned?.[column]);
					if (!actual || actual.length !== field.bytes || digest(actual) !== field.digest)
						throw new Error("replay-wire-driver-row-disagreement");
				}
			}
			this.emit(
				{ ...identity, source, partStart: physical?.start ?? start, partStoredBytes: physical?.bytes, payloads },
				join.context,
			);
			if (receipt.point === "row") rowIndex++;
		}
		if (rows && typeof bindings.path === "string") {
			const committed = actualRows.find(
				row => row && typeof row === "object" && Reflect.get(row, "byte_len") !== undefined,
			) as Record<string, unknown> | undefined;
			const total = integer(committed?.byte_len);
			const length = integer(bindings.len);
			const landed = total !== undefined && length !== undefined ? total - length : undefined;
			const addPart = (start: number, content: string): void => {
				const part = {
					path: bindings.path as string,
					start,
					bytes: Buffer.byteLength(content),
					digest: digest(content),
					source: "part" as const,
				};
				if (part.bytes === 0) return;
				const appended = this.#pendingParts.get(join.reservation);
				if (appended) appended.push(part);
				else this.#pendingParts.set(join.reservation, [part]);
			};
			if (landed !== undefined)
				for (let index = 0; bindings[`o${index}`] !== undefined; index++) {
					const offset = integer(bindings[`o${index}`]);
					const content = bindings[`c${index}`];
					if (offset !== undefined && typeof content === "string") addPart(landed + offset, content);
				}
			if (
				/^INSERT INTO .*_parts\b/i.test(sql) &&
				typeof bindings.content === "string" &&
				integer(bindings.offset) !== undefined
			)
				addPart(integer(bindings.offset)!, bindings.content);
		}
		fs.writeFileSync(`${receiptFile}.consumed`, digest(fs.readFileSync(receiptFile)), { mode: 0o600 });
	}

	extensionSource(source: string, importer: string): string {
		const transform = (globalThis as Record<symbol, unknown>)[Symbol.for("omp.resume-replay.transform")] as
			| SourceTransform
			| undefined;
		if (!transform) throw new Error("replay-extension-transform-missing");
		return transform(source, importer);
	}
}
