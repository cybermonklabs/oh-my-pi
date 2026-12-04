/**
 * The harness of the Hindsight retain rows: a fake bank that stores each retain under its
 * document id and can hold or lose a call, one omp process's Hindsight state over a session
 * manager, the test clock, the session helpers, and readers of the session's retain markers
 * and pending records. A row file calls {@link cleanUp} after each row.
 */
import { expect, setSystemTime, vi } from "bun:test";
import type {
	BankProfileResponse,
	CreateBankOptions,
	RetainOptions,
	RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi, HindsightError } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";

/** `hindsight.recallCooldownMs`, spread so that a config type without the field still accepts it. */
const RECALL_COOLDOWN = { recallCooldownMs: 60_000 };

export const makeConfig = (overrides: Partial<HindsightConfig> = {}): HindsightConfig => ({
	hindsightApiUrl: "http://localhost:8888",
	hindsightApiToken: null,
	bankId: null,
	bankIdPrefix: "",
	scoping: "global",
	globalScope: false,
	bankMission: "",
	retainMission: null,
	autoRecall: false,
	autoRetain: true,
	retainMode: "last-turn",
	retainEveryNTurns: 1,
	retainOverlapTurns: 0,
	retainContext: "omp",
	recallBudget: "mid",
	recallMaxTokens: 1024,
	recallTypes: [],
	recallContextTurns: 1,
	recallMaxQueryChars: 800,
	recallPromptPreamble: "preamble",
	debug: false,
	requestTimeoutMs: 30_000,
	reflectTimeoutMs: 30_000,
	recallTimeoutMs: 30_000,
	retainTimeoutMs: 30_000,
	mentalModelsEnabled: false,
	mentalModelAutoSeed: false,
	mentalModelMaxRenderChars: 16_000,
	...RECALL_COOLDOWN,
	...overrides,
});

/** The custom entry a retain appends after the bank answers. */
export const RETAIN_MARKER = "hindsight_retain";
/** The custom entry a retain appends before it sends: the window it is about to send. */
export const RETAIN_PENDING = "hindsight_retain_pending";

/** The instant each row of a block with the controlled clock starts at. */
export const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
/** Whether the harness moves the clock on before a call that can start a retain; off in a row that sets the clock itself. */
let clockTicks = true;

export function startClock(): void {
	clockTicks = true;
	setSystemTime(new Date(T0));
}

export function stopClock(): void {
	clockTicks = true;
	setSystemTime();
}

/** The row sets the clock itself: the harness no longer moves it on, until the next {@link startClock} or {@link stopClock}. */
export function stopTicking(): void {
	clockTicks = false;
}

/**
 * One second on, before each call that can start a retain, so each send reads its own
 * millisecond: a document id built from the clock alone would otherwise repeat in a row.
 */
function tick(): void {
	if (clockTicks) setSystemTime(new Date(Date.now() + 1000));
}

/** One `retain` call as the bank received it. */
export interface BankRequest {
	documentId?: string;
	transcript: string;
	context?: string;
	timestamp?: Date | string;
	tags?: string[];
	metadata?: Record<string, string>;
}

/** What the bank does with a held call before it waits: keep the document, or lose it. */
export type HoldMode = "store-and-hold" | "drop-and-hold";

/** What the bank does with one coming retain call: hold it as {@link HoldMode} says, or refuse it at once with that HTTP status. */
export type NextMode = HoldMode | `status:${number}`;

/**
 * A retain call that {@link FakeBank.next} names: held until it is released (a row that models
 * a stop never releases it), or refused at once.
 */
export interface HeldCall {
	/** Resolves when the call arrives. */
	readonly received: Promise<void>;
	/** The call, once it arrived. */
	readonly request: BankRequest | undefined;
	/** Answers this call alone. */
	release(): void;
}

export class HeldRetain implements HeldCall {
	request: BankRequest | undefined;
	readonly #arrival = Promise.withResolvers<void>();
	readonly #gate = Promise.withResolvers<void>();

	/** `status`: the HTTP status the bank refuses this call with, at once; undefined for a held call. */
	constructor(
		readonly stores: boolean,
		readonly status?: number,
	) {}

	get received(): Promise<void> {
		return this.#arrival.promise;
	}

	release(): void {
		this.#gate.resolve();
	}

	/** The call arrived: records it and resolves {@link received}. */
	arrive(request: BankRequest): void {
		this.request = request;
		this.#arrival.resolve();
	}

	/** The call arrived: resolves {@link received}, then waits for {@link release}. */
	hold(request: BankRequest): Promise<void> {
		this.arrive(request);
		return this.#gate.promise;
	}
}

/**
 * The bank: logs each retain call on arrival, stores its transcript under its document id (a
 * second store under one id replaces the first, as Hindsight does), and can fail, hold each
 * retain until released, or hold or refuse one call as {@link next} says.
 */
export class FakeBank extends HindsightApi {
	/** Each answered retain, after its gate. */
	retains: { transcript: string; options?: RetainOptions }[] = [];
	/** Each retain call, logged on arrival: before its gate and before its outcome. */
	readonly requests: BankRequest[] = [];
	/** The last transcript stored under each document id, in the order the ids were first stored. */
	readonly documents = new Map<string, string>();
	/** The metadata of the last store under each document id. */
	readonly documentMetadata = new Map<string, Record<string, string> | undefined>();
	/** Awaited at the start of each retain call. */
	onRequest: ((request: BankRequest) => void | Promise<void>) | undefined;
	/** When set, any retain call for which this returns an HTTP status throws {@link HindsightError} with it. */
	refuseStatus: ((request: BankRequest) => number | undefined) | undefined;
	failing = false;
	blocking = false;
	inFlight = 0;
	maxInFlight = 0;
	#gates: PromiseWithResolvers<void>[] = [];
	readonly #holds: HeldRetain[] = [];
	#nextHold = 0;

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(_bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return {};
	}

	override async retain(_bankId: string, transcript: string, options?: RetainOptions): Promise<RetainResponse> {
		const request: BankRequest = {
			documentId: options?.documentId,
			transcript,
			context: options?.context,
			timestamp: options?.timestamp,
			tags: options?.tags,
			metadata: options?.metadata,
		};
		this.requests.push(request);
		await this.onRequest?.(request);
		if (this.failing) throw new Error("bank unavailable");
		const hold = this.#holds.at(this.#nextHold);
		if (hold) this.#nextHold++;
		if (hold?.status !== undefined) {
			hold.arrive(request);
			throw new HindsightError(`retain failed: HTTP ${hold.status}`, hold.status);
		}
		const refusedStatus = this.refuseStatus?.(request);
		if (refusedStatus !== undefined) {
			throw new HindsightError(`retain failed: HTTP ${refusedStatus}`, refusedStatus);
		}
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (hold) {
				if (hold.stores) this.#keep(request);
				await hold.hold(request);
			} else {
				if (this.blocking) {
					const gate = Promise.withResolvers<void>();
					this.#gates.push(gate);
					await gate.promise;
				}
				this.#keep(request);
			}
			this.retains.push({ transcript, options });
			return {};
		} finally {
			this.inFlight--;
		}
	}

	/**
	 * The coming retain calls, one for each `next`, are held or refused as `mode` says; each later
	 * call is answered. `status:<code>` throws the client's {@link HindsightError} with that
	 * `statusCode`, as the client does for that HTTP answer, and stores nothing.
	 */
	next(mode: NextMode): HeldCall {
		const status = mode.startsWith("status:") ? Number(mode.slice("status:".length)) : undefined;
		const hold = new HeldRetain(mode === "store-and-hold", status);
		this.#holds.push(hold);
		return hold;
	}

	/** Resolves when the next held call arrives (at once when every held call has). */
	get received(): Promise<void> {
		const hold = this.#holds.find(candidate => candidate.request === undefined) ?? this.#holds.at(-1);
		if (!hold) throw new Error("no retain is held");
		return hold.received;
	}

	/** Opens every gate: the blocked retains and every held call. */
	release(): void {
		for (const gate of this.#gates.splice(0)) gate.resolve();
		for (const hold of this.#holds) hold.release();
	}

	/** Stores `transcript` under `documentId`, replacing what that id held. */
	store(documentId: string, transcript: string, metadata?: Record<string, string>): void {
		this.documents.set(documentId, transcript);
		this.documentMetadata.set(documentId, metadata);
	}

	/** The message texts of each retain, in order. */
	sent(): string[][] {
		return this.retains.map(retain => messageTexts(retain.transcript));
	}

	/** The message texts of each stored document, in the order its id was first stored. */
	documentTexts(): string[][] {
		return [...this.documents.values()].map(messageTexts);
	}

	#keep(request: BankRequest): void {
		const documentId = request.documentId ?? `no document id ${this.requests.indexOf(request)}`;
		this.store(documentId, request.transcript, request.metadata);
	}
}

/** The message texts a retained transcript holds (`[role: x]`, optional timestamp line, text, `[x:end]`). */
export function messageTexts(transcript: string): string[] {
	const texts: string[] = [];
	for (const match of transcript.matchAll(/\[role: (\w+)\]\n(?:\[timestamp: [^\]\n]*\]\n)?([\s\S]*?)\n\[\1:end\]/g)) {
		texts.push(match[2]);
	}
	return texts;
}

/** A transcript in the client's format, for a document a row puts in the bank by hand. */
export function transcriptOf(messages: [role: string, text: string][]): string {
	return messages.map(([role, text]) => `[role: ${role}]\n${text}\n[${role}:end]`).join("\n\n");
}

/** The state's `maybeRetainOnAgentEnd()`, the call its `agent_end` listener makes, where the state has one. */
interface AgentEndRetain {
	readonly sessionId: string;
	maybeRetainOnAgentEnd?(): Promise<void>;
}

/** One omp process's Hindsight state over `sessionManager`, with its listener on turn ends. */
export class Process {
	readonly state: HindsightSessionState;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(
		readonly sessionManager: SessionManager,
		readonly bank: FakeBank,
		config: Partial<HindsightConfig> = {},
	) {
		const session = {
			sessionManager,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				this.#listeners.add(listener);
				return () => this.#listeners.delete(listener);
			},
			emitNotice: () => {},
		} as object as AgentSession;
		this.state = new HindsightSessionState({
			sessionId: sessionManager.getSessionId(),
			client: bank,
			bankId: "bank",
			config: makeConfig(config),
			session,
			banksSet: new Set<string>(),
		});
		// Tool retains are not under test; keep their queue off the bank.
		this.state.retainQueue.flush = async () => {};
		this.state.attachSessionListeners();
	}

	userTurn(text: string): void {
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		this.reply(`reply to ${text}`);
	}

	/** A turn a notification card starts: a custom message, no user message, then the reply. */
	cardTurn(card: string): void {
		this.sessionManager.appendCustomMessageEntry("notification-card", card, true);
		this.reply(`reply to ${card}`);
	}

	reply(text: string): void {
		this.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
	}

	/**
	 * The run's `agent_end`, and the retain it starts run to completion: the state's own
	 * agent-end retain where it has one, so a retain that awaits the session's flush has ended.
	 */
	async endTurn(): Promise<void> {
		tick();
		const state: AgentEndRetain = this.state;
		if (state.maybeRetainOnAgentEnd) {
			await state.maybeRetainOnAgentEnd();
			return;
		}
		this.#emitEnd();
		await settle();
	}

	/** The run's `agent_end` alone: the retain it starts goes on while the caller does not wait. */
	emitEnd(): void {
		tick();
		this.#emitEnd();
	}

	/** Waits for the retain in flight and the one queued behind it. */
	async retainsSettled(): Promise<void> {
		tick();
		const state: AgentEndRetain = this.state;
		if (state.maybeRetainOnAgentEnd) await state.maybeRetainOnAgentEnd();
		else await settle();
	}

	/** `/memory enqueue`. */
	enqueue(): Promise<void> {
		tick();
		return this.state.forceRetainCurrentSession();
	}

	/** What the session does on `/clear`: a new provider session id, reset counters, a reset boundary. */
	clear(providerSessionId: string): void {
		this.state.setSessionId(providerSessionId);
		this.state.resetConversationTracking();
		this.sessionManager.appendResetBoundary();
	}

	/** Ends the process: the session file is written and closed. */
	async exit(): Promise<void> {
		this.state.dispose();
		await this.sessionManager.flush();
		await this.sessionManager.close();
	}

	/** Ends the process as SIGTERM does while a retain is held: the held call is never answered. */
	async stop(): Promise<void> {
		this.state.dispose();
		await this.sessionManager.close();
	}

	#emitEnd(): void {
		for (const listener of this.#listeners) listener({ type: "agent_end", messages: [] });
	}
}

/**
 * Listeners start retains without exposing a promise; each `Bun.sleep(0)` drains every
 * microtask the fake bank chains, and five bound the wait.
 */
export async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Bun.sleep(0);
}

/** How long a row waits for a held call: a tree without the change may never make it. */
export const ARRIVAL_BOUND_MS = 2_000;

/**
 * Waits for `call` to arrive, bounded, so that a call that never comes fails the row on an
 * assertion. The bound is real time: the call comes from the state's own async work, which no
 * fake clock drives, and the row ends as soon as the call arrives.
 */
export async function arrival(call: HeldCall, what: string): Promise<void> {
	const arrived = await Promise.race([call.received.then(() => true), Bun.sleep(ARRIVAL_BOUND_MS).then(() => false)]);
	expect(arrived ? what : `${what} never arrived`).toBe(what);
}

/** The request `call` held; the row waited for its {@link arrival} first. */
export function heldRequest(call: HeldCall): BankRequest {
	if (!call.request) throw new Error("the held retain never arrived");
	return call.request;
}

const dirs: TempDir[] = [];

/** After each row: restores every spy and removes the row's temporary directories. */
export async function cleanUp(): Promise<void> {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) await dir.remove();
}

export function tempDir(): TempDir {
	const dir = TempDir.createSync("@hindsight-retain-position-");
	dirs.push(dir);
	return dir;
}

export function newSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.join("sessions"));
}

export async function reopen(dir: TempDir, sessionFile: string): Promise<SessionManager> {
	return SessionManager.open(sessionFile, dir.join("sessions"));
}

export function sessionFileOf(sessionManager: SessionManager): string {
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("session was not persisted");
	return file;
}

/** The messages of the user turn `question <n>`: the question and its reply. */
export function turn(n: string): string[] {
	return [`question ${n}`, `reply to question ${n}`];
}

/** Each of `messages` is in exactly one of the bank's documents, and the bank holds no other message. */
export function expectEachOnce(bank: FakeBank, messages: string[]): void {
	expect(bank.documentTexts().flat().sort()).toEqual([...messages].sort());
}

/** UTF-16 code units of `text`, the form in which a pending record keeps an id or a scope. */
export function codesOf(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

/**
 * A pending record's `data`, as the session file holds it. Its window's text is one string
 * (`transcript`), or parts that a resend joins (`transcriptParts`), so that no part reaches the
 * session file's limit on one stored string.
 */
export interface PendingRecord {
	version: number;
	scopeCodes: number[];
	firstEntryCodes: number[];
	lastEntryCodes: number[];
	transcript?: string;
	transcriptParts?: string[];
	documentTime: number;
	sourceTime: number;
	sessionIdCodes: number[];
}

function isCodes(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(code => typeof code === "number");
}

function isTexts(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(text => typeof text === "string");
}

export function isPendingRecord(data: unknown): data is PendingRecord {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		typeof data.version === "number" &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"firstEntryCodes" in data &&
		isCodes(data.firstEntryCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		(("transcript" in data && typeof data.transcript === "string") ||
			("transcriptParts" in data && isTexts(data.transcriptParts))) &&
		"documentTime" in data &&
		typeof data.documentTime === "number" &&
		"sourceTime" in data &&
		typeof data.sourceTime === "number" &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes)
	);
}

/** The document id a pending record's numbers and code units give. */
export function documentIdOf(record: PendingRecord): string {
	return `${String.fromCharCode(...record.sessionIdCodes)}-r-${record.documentTime}`;
}

/** The `data` of `entry` when it is a custom entry of `customType`; undefined otherwise. */
export function customData(entry: unknown, customType: string): unknown {
	if (typeof entry !== "object" || entry === null) return undefined;
	if (!("type" in entry) || entry.type !== "custom") return undefined;
	if (!("customType" in entry) || entry.customType !== customType) return undefined;
	return "data" in entry ? entry.data : undefined;
}

/** The pending records among `entries`, in file order. */
export function pendingRecords(entries: readonly unknown[]): PendingRecord[] {
	return entries.flatMap(entry => {
		const data = customData(entry, RETAIN_PENDING);
		return isPendingRecord(data) ? [data] : [];
	});
}

/** The `documentTime` of a marker's or a record's `data`, if it has one. */
export function documentTimeOf(data: unknown): number | undefined {
	return typeof data === "object" && data !== null && "documentTime" in data && typeof data.documentTime === "number"
		? data.documentTime
		: undefined;
}

/** The number of markers the session holds. */
export function markersIn(sessionManager: SessionManager): number {
	return sessionManager.getEntries().filter(entry => customData(entry, RETAIN_MARKER) !== undefined).length;
}

/** The scope string of the newest marker the state wrote. */
export function markerScope(sessionManager: SessionManager): string {
	for (const entry of sessionManager.getEntries().reverse()) {
		const data = customData(entry, RETAIN_MARKER);
		if (typeof data === "object" && data !== null && "scope" in data && typeof data.scope === "string") {
			return data.scope;
		}
	}
	throw new Error("the session holds no marker");
}

/** The scope a state of {@link Process} with `config` retains to, built as the member's `#retainScope()` builds it. */
export function retainScope(config: Partial<HindsightConfig> = {}): string {
	return JSON.stringify(["hindsight", makeConfig(config).hindsightApiUrl, "bank", []]);
}

/** The number that ends a document id (`<session>-r-<n>`, or `<session>-<n>` from a release without the change). */
export function documentNumber(documentId: string | undefined): number | undefined {
	const match = documentId === undefined ? null : /-(\d+)$/.exec(documentId);
	return match ? Number(match[1]) : undefined;
}

/** Whether `documentId` has the shape of a new window's id: `<session>-r-<number>`. */
export function isWindowId(sessionId: string, documentId: string | undefined): boolean {
	const prefix = `${sessionId}-r-`;
	return documentId !== undefined && documentId.startsWith(prefix) && /^\d+$/.test(documentId.slice(prefix.length));
}

/** Id of the message entry whose text is `text`. */
export function entryIdOf(sessionManager: SessionManager, text: string): string {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user" && message.content === text) return entry.id;
		if (message.role === "assistant" && message.content.some(block => block.type === "text" && block.text === text)) {
			return entry.id;
		}
	}
	throw new Error(`no message entry holds "${text}"`);
}

/** Changes the text of the reply `from` to `to` in place, under the same entry id, as a pass that rewrites entries does. */
export function rewriteReply(sessionManager: SessionManager, from: string, to: string): void {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const block of entry.message.content) {
			if (block.type === "text" && block.text === from) block.text = to;
		}
	}
}

/** The text of `file`, or "" when nothing wrote it yet. */
export async function textOf(file: string): Promise<string> {
	try {
		return await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) return "";
		throw err;
	}
}

/** The entries of a session file's text: one JSON value on each line. */
export function jsonLines(text: string): unknown[] {
	return text
		.split("\n")
		.filter(line => line.trim() !== "")
		.map((line): unknown => JSON.parse(line));
}

/** `question`'s turn, its retain held as `mode` says, then a stop: the bank received the call and never answers. */
export async function holdAndStop(
	omp: Process,
	question: string,
	mode: HoldMode = "store-and-hold",
): Promise<{ request: BankRequest; file: string }> {
	const held = omp.bank.next(mode);
	omp.userTurn(question);
	omp.emitEnd();
	await arrival(held, `the retain of ${question}`);
	const file = sessionFileOf(omp.sessionManager);
	await omp.stop();
	return { request: heldRequest(held), file };
}

/** Another session in `dir`, with one answered turn, written and closed. Its own bank keeps it out of the row's. */
export async function otherSession(dir: TempDir): Promise<string> {
	const other = new Process(newSession(dir), new FakeBank());
	other.userTurn("other question");
	await other.endTurn();
	const file = sessionFileOf(other.sessionManager);
	await other.exit();
	return file;
}

/** The next flush of `sessionManager` flushes, then switches it to `otherFile`: a session switch during that flush. */
export function switchDuringNextFlush(sessionManager: SessionManager, otherFile: string): void {
	const flush = sessionManager.flush.bind(sessionManager);
	vi.spyOn(sessionManager, "flush").mockImplementationOnce(async () => {
		await flush();
		await sessionManager.setSessionFile(otherFile);
	});
}

/** A session switch to `file`: flush, switch, and the state takes the session's id and resets its counters. */
export async function switchTo(omp: Process, file: string): Promise<void> {
	await omp.sessionManager.flush();
	await omp.sessionManager.setSessionFile(file);
	omp.state.setSessionId(omp.sessionManager.getSessionId());
	omp.state.resetConversationTracking();
}

/** The requests made while `sessionManager` points at `otherFile`. */
export function requestsWhileOn(bank: FakeBank, sessionManager: SessionManager, otherFile: string): BankRequest[] {
	const requests: BankRequest[] = [];
	bank.onRequest = request => {
		if (sessionManager.getSessionFile() === otherFile) requests.push(request);
	};
	return requests;
}

/** A session entry as a row reads it back: its id and its type. */
export interface StoredEntry {
	readonly id: string;
	readonly type: string;
}

/** The entries after the entry `id`, in file order. */
export function entriesAfter(entries: readonly StoredEntry[], id: string): StoredEntry[] {
	const index = entries.findIndex(entry => entry.id === id);
	if (index === -1) throw new Error(`the session holds no entry ${id}`);
	return entries.slice(index + 1);
}

/** The ids of the pending records among `entries`, whatever their data's shape. */
export function pendingEntryIds(entries: readonly StoredEntry[]): string[] {
	return entries.filter(entry => customData(entry, RETAIN_PENDING) !== undefined).map(entry => entry.id);
}

/** The newest pending record among `entries`, with the id of its entry. */
export function newestPending(entries: readonly StoredEntry[]): { id: string; record: PendingRecord } | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const data = customData(entry, RETAIN_PENDING);
		if (isPendingRecord(data)) return { id: entry.id, record: data };
	}
	return undefined;
}

/** The scope a marker's `data` names, read as the client reads it: its code units where it has them, else its string. */
function scopeOf(data: object): string | undefined {
	if ("scopeCodes" in data && isCodes(data.scopeCodes)) return String.fromCharCode(...data.scopeCodes);
	return "scope" in data && typeof data.scope === "string" ? data.scope : undefined;
}

/** The entry a marker's `data` names, read as the client reads it: its code units where it has them, else its string. */
function namedEntryOf(data: object): string | undefined {
	if ("lastEntryCodes" in data && isCodes(data.lastEntryCodes)) return String.fromCharCode(...data.lastEntryCodes);
	return "lastEntryId" in data && typeof data.lastEntryId === "string" ? data.lastEntryId : undefined;
}

/** A marker by its scope and the entry it names, a pending record by its scope and its window's bounds, any other entry by its type. */
export type RetainView =
	| { marker: string | undefined; names: string | undefined }
	| { pending: string; first: string; last: string }
	| { entry: string };

/** What each of `entries` says about the retain position, its code units decoded. */
export function retainViews(entries: readonly StoredEntry[]): RetainView[] {
	return entries.map((entry): RetainView => {
		const marker = customData(entry, RETAIN_MARKER);
		if (typeof marker === "object" && marker !== null)
			return { marker: scopeOf(marker), names: namedEntryOf(marker) };
		const record = customData(entry, RETAIN_PENDING);
		if (isPendingRecord(record)) {
			return {
				pending: String.fromCharCode(...record.scopeCodes),
				first: String.fromCharCode(...record.firstEntryCodes),
				last: String.fromCharCode(...record.lastEntryCodes),
			};
		}
		return { entry: entry.type };
	});
}

/** How each marker among `entries` names its scope and its last entry, in both forms, as the file holds them. */
export function markerForms(
	entries: readonly StoredEntry[],
): Record<"scope" | "scopeCodes" | "lastEntryId" | "lastEntryCodes", unknown>[] {
	return entries.flatMap(entry => {
		const data = customData(entry, RETAIN_MARKER);
		if (typeof data !== "object" || data === null) return [];
		return [
			{
				scope: "scope" in data ? data.scope : undefined,
				scopeCodes: "scopeCodes" in data ? data.scopeCodes : undefined,
				lastEntryId: "lastEntryId" in data ? data.lastEntryId : undefined,
				lastEntryCodes: "lastEntryCodes" in data ? data.lastEntryCodes : undefined,
			},
		];
	});
}

/** `createBranchedSession(entryId)` on `omp`'s session manager, which makes the copy its current session, then `exit()`: the copy's file. */
export async function branchAt(omp: Process, entryId: string): Promise<string> {
	const copyFile = omp.sessionManager.createBranchedSession(entryId);
	if (!copyFile) throw new Error("the branch made no file");
	await omp.exit();
	return copyFile;
}

/** A process on a copy's file: what the copy held when it opened, and what it sent. */
export interface CopyTurn {
	/** The copy's file. */
	copyFile: string;
	/** The copy's entries when the process opened its file, before its turn. */
	copied: StoredEntry[];
	/** The requests the process made, in order. */
	fromCopy: BankRequest[];
	/** The session id the process sends under. */
	copySessionId: string;
}

/** A process on `copyFile`: `play`, the turn's end, then `exit()`. */
export async function onCopy(
	dir: TempDir,
	bank: FakeBank,
	copyFile: string,
	play: (omp: Process) => void,
): Promise<CopyTurn> {
	const omp = new Process(await reopen(dir, copyFile), bank);
	const copied = omp.sessionManager.getEntries();
	const from = bank.requests.length;
	play(omp);
	await omp.endTurn();
	await omp.exit();
	return { copyFile, copied, fromCopy: bank.requests.slice(from), copySessionId: omp.state.sessionId };
}

/** The text of each message among `entries`, in order: a user message's text, an assistant message's text parts. */
export function messageTextsOf(entries: readonly SessionEntry[]): string[] {
	return entries.flatMap(entry => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role === "user") {
			if (typeof message.content === "string") return [message.content];
			return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
		}
		if (message.role === "assistant")
			return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
		return [];
	});
}
