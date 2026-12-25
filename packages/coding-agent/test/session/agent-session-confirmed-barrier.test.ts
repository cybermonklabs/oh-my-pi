/**
 * Request-durability-barrier contract for `pi.sendMessageConfirmed` on real storage.
 *
 * Covers the 13-row scenario table across both confirmation stop points (`syncDurable` and `readBytesRange` read-back),
 * asserting live and restarted (`SessionManager.open`) context order and uniqueness, and ensuring no acting or
 * summarizing provider request carries confirmed words before the row is durable.
 *
 * Set `CONFIRMED_BARRIER_CONTROL=plain` to substitute plain `session.sendCustomMessage(...)` and verify that the
 * durability-barrier rows fail when no durability barrier protects provider dispatch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, ImageContent, Model, TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	AgentSession,
	type AgentSessionEvent,
	type ConfirmedMessageOptions,
	type MessageReceipt,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { MessageWithdrawnError } from "@oh-my-pi/pi-coding-agent/session/confirmed-messages";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { type DurableEntry, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { SESSION_LEASE_EXPIRY_MS, SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "../helpers/agent-session-setup";
import {
	answer,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	heldOpen,
	toolCallAnswer,
} from "../helpers/anthropic-gateway";
import { drive, elapse, flush, until, wait } from "../helpers/fake-clock";
import { asGlobalFetch } from "../helpers/fetch-mock";

const PLAIN_CONTROL = Bun.env.CONFIRMED_BARRIER_CONTROL === "plain";
const CUSTOM_TYPE = "barrier-probe";
const STOP_POINTS = ["sync", "read-back"] as const;
/** Disposing a session drains its post-prompt tasks for up to 5 s and its jobs and tabs for up to 3 s each. */
const TEARDOWN_TIMEOUT_MS = 30_000;
const ADVISOR_CONTEXT_WINDOW = 372_000;
const ADVISOR_CACHE_READ_TOKENS = 371_200;

type StopPoint = (typeof STOP_POINTS)[number];
type RequestSurface = "main" | "side" | "advisor" | "advisor-compaction" | "autolearn";

interface CardPayload {
	customType: string;
	content: string | Array<TextContent | ImageContent>;
	display: boolean;
	details?: Record<string, unknown>;
	attribution?: "user" | "agent";
	excludeFromContext?: boolean;
}

function makeCard(content: string, details: Record<string, unknown> = {}): CardPayload {
	return { customType: CUSTOM_TYPE, content, display: true, details };
}

interface StoreHold {
	readonly entered: Promise<void>;
	release(): void;
	fail(error: Error): void;
}

interface DurabilitySnapshot {
	readonly syncedByFile: ReadonlyMap<string, string>;
	readonly readBackByFile: ReadonlyMap<string, readonly string[]>;
}

function snapshotIsDurable(snapshot: DurabilitySnapshot, words: string): boolean {
	for (const [fpath, syncedText] of snapshot.syncedByFile) {
		if (!syncedText.includes(words)) continue;
		const chunks = snapshot.readBackByFile.get(fpath);
		if (chunks?.some(chunk => chunk.includes(words))) return true;
	}
	return false;
}

/**
 * File storage that records every completed sync and read-back and can pause either step on demand.
 * Used to verify durability before any provider request leaves the session.
 */
class ScriptedSyncStorage extends FileSessionStorage {
	syncCalls = 0;
	readBackCalls = 0;
	readonly #syncedByFile = new Map<string, string>();
	readonly #readBackByFile = new Map<string, string[]>();
	#syncHold:
		| {
				words: string | undefined;
				entered: PromiseWithResolvers<void>;
				gate: PromiseWithResolvers<void>;
				enteredOnce: boolean;
		  }
		| undefined;
	#readHold:
		| {
				words: string;
				entered: PromiseWithResolvers<void>;
				gate: PromiseWithResolvers<void>;
				enteredOnce: boolean;
		  }
		| undefined;
	#syncEnterCount = 0;
	#readEnterCounts = new Map<string, number>();
	#syncCountWaiters: Array<{ target: number; reached: PromiseWithResolvers<void> }> = [];
	#readCountWaiters: Array<{ words: string; target: number; reached: PromiseWithResolvers<void> }> = [];

	holdAt(stopPoint: StopPoint, words: string): StoreHold {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		// Prevent unhandled rejections when a held caller times out before teardown releases the gate.
		gate.promise.catch(() => {});
		if (stopPoint === "sync") {
			this.#syncHold = { words, entered, gate, enteredOnce: false };
			return {
				entered: entered.promise,
				release: () => {
					const active = this.#syncHold;
					if (active?.gate === gate) this.#syncHold = undefined;
					gate.resolve();
				},
				fail: error => {
					const active = this.#syncHold;
					if (active?.gate === gate) this.#syncHold = undefined;
					gate.reject(error);
				},
			};
		}
		this.#readHold = { words, entered, gate, enteredOnce: false };
		return {
			entered: entered.promise,
			release: () => {
				const active = this.#readHold;
				if (active?.gate === gate) this.#readHold = undefined;
				gate.resolve();
			},
			fail: error => {
				const active = this.#readHold;
				if (active?.gate === gate) this.#readHold = undefined;
				gate.reject(error);
			},
		};
	}

	/** Resolves once at least `count` total syncs have entered since construction. */
	waitForSyncCalls(count: number): Promise<void> {
		if (this.#syncEnterCount >= count) return Promise.resolve();
		const reached = Promise.withResolvers<void>();
		this.#syncCountWaiters.push({ target: count, reached });
		return reached.promise;
	}

	/** Resolves once at least `count` read-backs containing `words` have entered since construction. */
	waitForReadBackCalls(words: string, count: number): Promise<void> {
		if ((this.#readEnterCounts.get(words) ?? 0) >= count) return Promise.resolve();
		const reached = Promise.withResolvers<void>();
		this.#readCountWaiters.push({ words, target: count, reached });
		return reached.promise;
	}

	isDurable(words: string): boolean {
		return snapshotIsDurable(this.snapshotDurability(), words);
	}

	snapshotDurability(): DurabilitySnapshot {
		const syncedByFile = new Map(this.#syncedByFile);
		const readBackByFile = new Map<string, readonly string[]>();
		for (const [fpath, chunks] of this.#readBackByFile) {
			readBackByFile.set(fpath, [...chunks]);
		}
		return { syncedByFile, readBackByFile };
	}

	resume(): void {
		const syncHold = this.#syncHold;
		this.#syncHold = undefined;
		syncHold?.gate.resolve();
		const readHold = this.#readHold;
		this.#readHold = undefined;
		readHold?.gate.resolve();
	}

	override async syncDurable(fpath: string): Promise<void> {
		this.syncCalls++;
		this.#syncEnterCount++;
		for (let i = this.#syncCountWaiters.length - 1; i >= 0; i--) {
			const waiter = this.#syncCountWaiters[i]!;
			if (this.#syncEnterCount >= waiter.target) {
				this.#syncCountWaiters.splice(i, 1);
				waiter.reached.resolve();
			}
		}
		const hold = this.#syncHold;
		if (hold) {
			const matches =
				hold.words === undefined || (fs.existsSync(fpath) && fs.readFileSync(fpath, "utf8").includes(hold.words));
			if (matches) {
				if (!hold.enteredOnce) {
					hold.enteredOnce = true;
					hold.entered.resolve();
				}
				await hold.gate.promise;
			}
		}
		// Snapshot the bytes before fsync starts so concurrent appends after fsync begins are not counted as synced.
		const bytesBeforeSync = fs.existsSync(fpath) ? fs.readFileSync(fpath, "utf8") : "";
		await super.syncDurable(fpath);
		this.#syncedByFile.set(fpath, bytesBeforeSync);
	}

	override async readBytesRange(fpath: string, start: number, bytes: number): Promise<Uint8Array> {
		const read = await super.readBytesRange(fpath, start, bytes);
		const decoded = Buffer.from(read).toString("utf8");
		this.readBackCalls++;
		const hold = this.#readHold;
		if (hold && decoded.includes(hold.words)) {
			const nextCount = (this.#readEnterCounts.get(hold.words) ?? 0) + 1;
			this.#readEnterCounts.set(hold.words, nextCount);
			for (let i = this.#readCountWaiters.length - 1; i >= 0; i--) {
				const waiter = this.#readCountWaiters[i]!;
				if (waiter.words === hold.words && nextCount >= waiter.target) {
					this.#readCountWaiters.splice(i, 1);
					waiter.reached.resolve();
				}
			}
			if (!hold.enteredOnce) {
				hold.enteredOnce = true;
				hold.entered.resolve();
			}
			await hold.gate.promise;
		}
		let chunks = this.#readBackByFile.get(fpath);
		if (!chunks) {
			chunks = [];
			this.#readBackByFile.set(fpath, chunks);
		}
		chunks.push(decoded);
		return read;
	}
}

interface RecordedRequest {
	readonly surface: RequestSurface;
	readonly serialized: string;
	readonly transcript: string;
	readonly durability: DurabilitySnapshot;
	durableAtArrival(words: string): boolean;
}

class RequestRecorder {
	readonly requests: RecordedRequest[] = [];
	readonly #waiters: Array<{
		afterIndex: number;
		surface: RequestSurface | undefined;
		resolved: PromiseWithResolvers<RecordedRequest>;
	}> = [];

	record(
		surface: RequestSurface,
		payload: unknown,
		transcript: string,
		durability: DurabilitySnapshot,
	): RecordedRequest {
		const entry: RecordedRequest = {
			surface,
			serialized: typeof payload === "string" ? payload : JSON.stringify(payload),
			transcript,
			durability,
			durableAtArrival: words => snapshotIsDurable(durability, words),
		};
		this.requests.push(entry);
		const index = this.requests.length - 1;
		for (let i = this.#waiters.length - 1; i >= 0; i--) {
			const waiter = this.#waiters[i]!;
			if (index >= waiter.afterIndex && (waiter.surface === undefined || waiter.surface === surface)) {
				this.#waiters.splice(i, 1);
				waiter.resolved.resolve(entry);
			}
		}
		return entry;
	}

	nextRequest(afterIndex: number, surface?: RequestSurface): Promise<RecordedRequest> {
		for (let i = afterIndex; i < this.requests.length; i++) {
			const existing = this.requests[i]!;
			if (surface === undefined || existing.surface === surface) return Promise.resolve(existing);
		}
		const resolved = Promise.withResolvers<RecordedRequest>();
		this.#waiters.push({ afterIndex, surface, resolved });
		return resolved.promise;
	}

	countSince(startIndex: number, surface?: RequestSurface): number {
		let count = 0;
		for (let i = startIndex; i < this.requests.length; i++) {
			const req = this.requests[i]!;
			if (surface === undefined || req.surface === surface) count++;
		}
		return count;
	}
}

interface ScriptedReply {
	content: MockContent[];
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
	usage?: Partial<AssistantMessage["usage"]>;
}

/** A model that records every provider request, honors abort signals, and waits until released per turn. */
class HeldModel {
	readonly #turns: Array<{
		arrived: PromiseWithResolvers<void>;
		reply: PromiseWithResolvers<ScriptedReply>;
	}> = [];
	#started = 0;
	#released = false;
	readonly mock: MockModel;

	constructor(
		readonly readTranscript: () => string,
		readonly snapshotDurability: () => DurabilitySnapshot,
		readonly recorder: RequestRecorder,
		readonly surface: RequestSurface = "main",
	) {
		this.mock = createMockModel({
			handler: async (context, options) => {
				const turnIndex = this.#started++;
				const turn = this.#turn(turnIndex);
				this.recorder.record(this.surface, context.messages, this.readTranscript(), this.snapshotDurability());
				turn.arrived.resolve();
				if (this.#released) return { content: [`reply-${turnIndex}`] };
				const signal = options?.signal;
				if (signal?.aborted) {
					return { content: [], stopReason: "aborted", errorMessage: "aborted" };
				}
				const aborted = Promise.withResolvers<ScriptedReply>();
				const onAbort = () => aborted.resolve({ content: [], stopReason: "aborted", errorMessage: "aborted" });
				signal?.addEventListener("abort", onAbort, { once: true });
				try {
					const scripted = await Promise.race([turn.reply.promise, aborted.promise]);
					return {
						content: scripted.content,
						...(scripted.stopReason ? { stopReason: scripted.stopReason } : {}),
						...(scripted.errorMessage ? { errorMessage: scripted.errorMessage } : {}),
						...(scripted.usage ? { usage: scripted.usage } : {}),
					};
				} finally {
					signal?.removeEventListener("abort", onAbort);
				}
			},
		});
	}

	#turn(index: number): {
		arrived: PromiseWithResolvers<void>;
		reply: PromiseWithResolvers<ScriptedReply>;
	} {
		while (this.#turns.length <= index) {
			this.#turns.push({
				arrived: Promise.withResolvers<void>(),
				reply: Promise.withResolvers<ScriptedReply>(),
			});
		}
		return this.#turns[index]!;
	}

	arrived(index: number): Promise<void> {
		return this.#turn(index).arrived.promise;
	}

	reply(index: number, text = `reply-${index}`, usage?: Partial<AssistantMessage["usage"]>): void {
		this.#turn(index).reply.resolve({ content: [text], usage });
	}

	replyError(index: number, errorMessage: string): void {
		this.#turn(index).reply.resolve({ content: [], stopReason: "error", errorMessage });
	}

	releaseAll(): void {
		this.#released = true;
		for (let i = 0; i < this.#turns.length; i++) {
			this.#turns[i]!.reply.resolve({ content: [`reply-${i}`] });
		}
	}
}

interface BarrierHarness {
	session: AgentSession;
	manager: SessionManager;
	storage: ScriptedSyncStorage;
	recorder: RequestRecorder;
	model: HeldModel;
	sideModel: MockModel;
	pi: ExtensionAPI;
	notices: Array<Extract<AgentSessionEvent, { type: "notice" }>>;
	errors: unknown[];
	send: (message: CardPayload, options: ConfirmedMessageOptions) => MessageReceipt;
}

/**
 * Race the store entering its scripted hold against a premature provider request.
 * In `CONFIRMED_BARRIER_CONTROL=plain` (or when a barrier is missing), the request wins and fails fast
 * instead of hanging on a store hold that is never reached.
 */
async function awaitHoldBeforeRequest(
	hold: StoreHold,
	recorder: RequestRecorder,
	requestIndexBefore: number,
	label: string,
	surface?: RequestSurface,
): Promise<void> {
	const winner = await Promise.race([
		hold.entered.then(() => ({ kind: "hold" as const })),
		recorder.nextRequest(requestIndexBefore, surface).then(request => ({ kind: "request" as const, request })),
	]);
	if (winner.kind === "request") {
		throw new Error(
			`${label}: ${winner.request.surface} provider request dispatched before the store confirmed durability`,
		);
	}
}

/** Confirm no provider request leaks out across event-loop turns while the store hold remains closed. */
async function expectStillHeld(
	recorder: RequestRecorder,
	startIndex: number,
	label: string,
	surface?: RequestSurface,
): Promise<void> {
	const winner = await Promise.race([
		flush(30).then(() => ({ kind: "held" as const })),
		recorder.nextRequest(startIndex, surface).then(request => ({ kind: "request" as const, request })),
	]);
	if (winner.kind === "request") {
		throw new Error(`${label}: ${winner.request.surface} request went out while the store was still held`);
	}
}

function assertNoUndurableExposure(recorder: RequestRecorder, words: string, startIndex = 0): void {
	for (let i = startIndex; i < recorder.requests.length; i++) {
		const req = recorder.requests[i]!;
		if (req.serialized.includes(words)) {
			expect(req.durableAtArrival(words)).toBe(true);
		}
	}
}

/** Extract ordered occurrences of `markers` across `messages`, preserving duplicates to catch double insertion. */
function orderedMarkers(messages: readonly AgentMessage[], markers: readonly string[]): string[] {
	const found: string[] = [];
	for (const message of messages) {
		// Only the content reaches the model; an IRC message also keeps its body in `details`.
		const serialized = JSON.stringify("content" in message ? message.content : message);
		const hits: Array<{ pos: number; marker: string }> = [];
		for (const marker of markers) {
			let start = 0;
			for (;;) {
				const idx = serialized.indexOf(marker, start);
				if (idx < 0) break;
				hits.push({ pos: idx, marker });
				start = idx + marker.length;
			}
		}
		hits.sort((a, b) => a.pos - b.pos);
		for (const hit of hits) found.push(hit.marker);
	}
	return found;
}

function isProbe(record: FileEntry): boolean {
	return record.type === "custom_message" && record.customType === CUSTOM_TYPE;
}

function storedProbes(manager: SessionManager): FileEntry[] {
	const file = manager.getSessionFile();
	if (!file || !fs.existsSync(file)) return [];
	return parseSessionContent(fs.readFileSync(file, "utf8")).entries.filter(isProbe);
}

/** Verify live agent context, live session manager context, and fresh `SessionManager.open` replay match `markers`. */
async function assertLiveAndRestartOrder(
	session: AgentSession,
	manager: SessionManager,
	markers: readonly string[],
): Promise<void> {
	expect(orderedMarkers(session.messages, markers)).toEqual([...markers]);
	expect(orderedMarkers(manager.buildSessionContext().messages, markers)).toEqual([...markers]);
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session file");
	const resumed = await SessionManager.open(file, undefined, new FileSessionStorage());
	try {
		expect(orderedMarkers(resumed.buildSessionContext().messages, markers)).toEqual([...markers]);
	} finally {
		await resumed.close();
	}
}

/** Verify a dropped or aborted message is absent from live agent context, session manager, and restarted replay. */
async function assertAbsentLiveAndRestart(
	session: AgentSession,
	manager: SessionManager,
	words: string,
): Promise<void> {
	expect(JSON.stringify(session.messages)).not.toContain(words);
	expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain(words);
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file || !fs.existsSync(file)) return;
	const resumed = await SessionManager.open(file, undefined, new FileSessionStorage());
	try {
		expect(JSON.stringify(resumed.buildSessionContext().messages)).not.toContain(words);
	} finally {
		await resumed.close();
	}
}

/**
 * Send from inside an extension handler, through the host's own action: a startup hold defers those sends, and
 * `session.sendCustomMessage` would go around it.
 */
function sendFromHandler(pi: ExtensionAPI, message: CardPayload, options: ConfirmedMessageOptions): MessageReceipt {
	if (PLAIN_CONTROL) {
		const admitted = pi.sendMessage(message, { triggerTurn: options.triggerTurn, deliverAs: options.deliverAs });
		const durable = admitted.then(() => ({ binding: options.binding, entryId: "plain-control" }) as DurableEntry);
		return { admitted, durable };
	}
	if (!pi.sendMessageConfirmed) throw new Error("Expected host to wire sendMessageConfirmed before session_start");
	return pi.sendMessageConfirmed(message, options);
}

const advisorProbeTool: AgentTool = {
	name: "probe_read",
	label: "Probe Read",
	description: "Deterministic read tool for advisor review continuation",
	parameters: type({ path: "string" }),
	execute: async () => ({ content: [{ type: "text", text: "probe tool output" }] }),
};

describe(`AgentSession confirmed request durability barrier (${PLAIN_CONTROL ? "plain control" : "confirmed"})`, () => {
	let cleanup: AsyncDisposableStack;
	let dir: TempDir;
	let auth: AuthStorage;

	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		dir = cleanup.adopt(TempDir.createSync("@omp-confirmed-barrier-"), temp => temp.removeSync());
		auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		auth.keys.setRuntime("anthropic", "test-key");
		auth.keys.setRuntime("openai", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await cleanup.disposeAsync();
	}, TEARDOWN_TIMEOUT_MS);

	async function startHarness(
		options: {
			extension?: ExtensionFactory;
			settingsOverrides?: Parameters<typeof Settings.isolated>[0];
			advisorStreamFn?: StreamFn;
			advisorTools?: AgentTool[];
			advisorConfigs?: Array<{
				name: string;
				model?: string;
				reviewMode?: "turn" | "agent-end";
				reviewInterval?: number;
				tools?: string[];
			}>;
			sideReplyText?: string;
			/** Stands between the agent and the model, for a case that reads what the agent gives a provider. */
			wrapStream?: (inner: StreamFn) => StreamFn;
			/** When the agent's runs end, in epoch milliseconds. */
			deadline?: number;
			storage?: ScriptedSyncStorage;
			afterStartupDiscovery?: (session: AgentSession) => void | Promise<void>;
		} = {},
	): Promise<BarrierHarness> {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected bundled Anthropic model");
		const storage = options.storage ?? new ScriptedSyncStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		const recorder = new RequestRecorder();
		const readTranscript = () => {
			const file = manager.getSessionFile();
			return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		};
		const model = new HeldModel(readTranscript, () => storage.snapshotDurability(), recorder, "main");
		const sideModel = createMockModel({
			handler: async context => {
				recorder.record("side", context.messages, readTranscript(), storage.snapshotDurability());
				return { content: [options.sideReplyText ?? "side summary answer"] };
			},
		});
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const runtime = new ExtensionRuntime();
		let loaded: ExtensionAPI | undefined;
		const extension = await loadExtensionFromFactory(
			async pi => {
				loaded = pi;
				await options.extension?.(pi);
			},
			dir.path(),
			new EventBus(),
			runtime,
			"confirmed-barrier-probe",
		);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			...options.settingsOverrides,
		});
		const session = cleanup.adopt(
			new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					convertToLlm,
					initialState: { model: bundled, systemPrompt: ["Test"], tools: [] },
					streamFn: options.wrapStream?.(model.mock.stream) ?? model.mock.stream,
					deadline: options.deadline,
				}),
				sessionManager: manager,
				settings,
				modelRegistry: registry,
				extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), manager, registry),
				sideStreamFn: async (requestModel, context, streamOptions) =>
					dispatchWhenOpen(streamOptions?.beforeDispatch, streamOptions?.signal, () =>
						sideModel.stream(requestModel, context, streamOptions),
					),
				...(options.advisorStreamFn
					? {
							advisorTools: fixedAdvisorTools(...(options.advisorTools ?? [])),
							advisorStreamFn: options.advisorStreamFn,
							...(options.advisorConfigs ? { advisorConfigs: options.advisorConfigs } : {}),
						}
					: {}),
			}),
			started => started.dispose(),
		);
		cleanup.defer(() => {
			model.releaseAll();
			storage.resume();
		});
		const notices: Array<Extract<AgentSessionEvent, { type: "notice" }>> = [];
		cleanup.defer(
			session.subscribe(event => {
				if (event.type === "notice") notices.push(event);
			}),
		);
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push(error),
			reportRuntimeError: error => errors.push(error),
			drainSends: false,
			afterStartupDiscovery: options.afterStartupDiscovery,
		});
		const pi = loaded;
		if (!pi) throw new Error("Expected loaded extension API");
		const confirmedSend = pi.sendMessageConfirmed;
		if (!confirmedSend) throw new Error("Expected host to wire sendMessageConfirmed");

		const send = (message: CardPayload, sendOptions: ConfirmedMessageOptions): MessageReceipt => {
			if (PLAIN_CONTROL) {
				const task = session.sendCustomMessage(message, {
					triggerTurn: sendOptions.triggerTurn,
					deliverAs: sendOptions.deliverAs,
					origin: sendOptions.origin,
				});
				task.catch(error => errors.push(error));
				const admitted = Promise.race([task.then(() => undefined), setImmediate().then(() => undefined)]);
				const durable = admitted.then(
					() => ({ binding: sendOptions.binding, entryId: "plain-control" }) as DurableEntry,
				);
				return { admitted, durable };
			}
			return confirmedSend(message, sendOptions);
		};

		return { session, manager, storage, recorder, model, sideModel, pi, notices, errors, send };
	}

	/** Another writer replaces the transcript: the manager's next write finds the conflict. */
	async function takeOverFile(manager: SessionManager): Promise<string> {
		const oldFile = manager.getSessionFile()!;
		await Bun.write(
			oldFile,
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: "0197f3a0-0000-7000-8000-00000000000e",
				timestamp: new Date().toISOString(),
				cwd: dir.path(),
			})}\n`,
		);
		return oldFile;
	}

	/** Let another writer replace the transcript header so the manager's next write moves to a sibling. */
	async function moveToSibling(manager: SessionManager): Promise<string> {
		const oldFile = await takeOverFile(manager);
		manager.appendCustomEntry("sibling-trigger");
		expect(manager.getSessionFile()).not.toBe(oldFile);
		return oldFile;
	}

	/** Run one turn, so that the session has a journal on disk. */
	async function seed({ session, model }: BarrierHarness, promptText: string): Promise<void> {
		const turn = session.prompt(promptText);
		await model.arrived(0);
		model.reply(0, `${promptText}-reply`);
		await turn;
		await session.waitForIdle();
	}

	/** The journal of a session in another directory, which a host that has not agreed to enter it rolls back from. */
	async function journalElsewhere(): Promise<string> {
		const elsewhere = TempDir.createSync("@omp-confirmed-elsewhere-");
		cleanup.defer(() => elsewhere.removeSync());
		const other = SessionManager.create(elsewhere.path(), elsewhere.join("sessions"), new FileSessionStorage());
		await other.ensureOnDisk();
		const file = other.getSessionFile()!;
		await other.close();
		return file;
	}

	/** The journal of another session in the same directory. */
	async function journalBeside(): Promise<string> {
		const other = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage());
		await other.ensureOnDisk();
		const file = other.getSessionFile()!;
		await other.close();
		return file;
	}

	/** An extension whose handler holds the preparation of the next turn once it is armed. */
	function heldPreparation(): {
		extension: ExtensionFactory;
		arm: () => void;
		entered: Promise<void>;
		open: () => void;
	} {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		cleanup.defer(() => gate.resolve());
		let armed = false;
		return {
			extension: pi => {
				pi.on("before_agent_start", async () => {
					if (!armed) return;
					armed = false;
					entered.resolve();
					await gate.promise;
				});
			},
			arm: () => {
				armed = true;
			},
			entered: entered.promise,
			open: () => gate.resolve(),
		};
	}

	/** How often the journals at `files` hold a row of `cardText`. */
	function storedCopies(files: readonly (string | undefined)[], cardText: string): number {
		let copies = 0;
		for (const file of new Set(files)) {
			if (!file || !fs.existsSync(file)) continue;
			for (const entry of parseSessionContent(fs.readFileSync(file, "utf8")).entries) {
				if (entry.type === "custom_message" && entry.content === cardText) copies++;
			}
		}
		return copies;
	}

	/** The receipt and the journals tell one end: a row and a confirmation, or no row and a rejection. */
	async function expectOneEnd(
		receipt: MessageReceipt,
		files: readonly (string | undefined)[],
		cardText: string,
		expected: "recorded" | "rejected" | "either",
	): Promise<void> {
		await flush(30);
		const seen: { end: string; copies: number } = {
			end: Bun.peek.status(receipt.durable),
			copies: storedCopies(files, cardText),
		};
		const recorded = { end: "fulfilled", copies: 1 };
		const rejected = { end: "rejected", copies: 0 };
		if (expected === "either") expect([recorded, rejected]).toContainEqual(seen);
		else expect(seen).toEqual(expected === "recorded" ? recorded : rejected);
	}

	// =========================================================================
	// Row 1: Each delivery path (both stop points: sync and read-back)
	// =========================================================================
	describe("Row 1: each delivery path holds provider requests until durable", () => {
		const busyPaths: ReadonlyArray<{
			name: string;
			delivery: Omit<ConfirmedMessageOptions, "binding">;
		}> = [
			{ name: "steering", delivery: { deliverAs: "steer", triggerTurn: true } },
			{ name: "follow-up", delivery: { deliverAs: "followUp", triggerTurn: true } },
			{ name: "nextTurn", delivery: { deliverAs: "nextTurn", triggerTurn: true } },
			{ name: "aside", delivery: { deliverAs: "aside", triggerTurn: true } },
		];

		for (const { name, delivery } of busyPaths) {
			for (const stopPoint of STOP_POINTS) {
				it(`${name} stops at ${stopPoint}, sends once durable, and preserves order live and on restart`, async () => {
					const { session, manager, storage, recorder, model, send, errors } = await startHarness();
					const promptText = `row1-${name}-${stopPoint}-prompt`;
					const cardText = `row1-${name}-${stopPoint}-card`;

					const prompt = session.prompt(promptText);
					await model.arrived(0);

					// Queue confirmed message behind the running turn; it waits in memory until the turn takes it.
					const hold = storage.holdAt(stopPoint, cardText);
					const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), ...delivery });
					await receipt.admitted;
					if (!PLAIN_CONTROL) {
						expect(Bun.peek.status(receipt.durable)).toBe("pending");
						expect(storedProbes(manager)).toHaveLength(0);
					}

					const requestsBeforeTake = recorder.requests.length;
					model.reply(0, `answer-before-${name}`);

					await awaitHoldBeforeRequest(hold, recorder, requestsBeforeTake, `Row 1 ${name} (${stopPoint})`, "main");
					await expectStillHeld(recorder, requestsBeforeTake, `Row 1 ${name} (${stopPoint})`, "main");
					if (!PLAIN_CONTROL) expect(Bun.peek.status(receipt.durable)).toBe("pending");

					hold.release();
					await model.arrived(1);
					const entry = await receipt.durable;
					const secondCall = recorder.requests[1]!;
					expect(secondCall.serialized).toContain(cardText);
					expect(secondCall.durableAtArrival(cardText)).toBe(true);
					if (!PLAIN_CONTROL) expect(secondCall.transcript).toContain(entry.entryId);

					model.reply(1, `answer-after-${name}`);
					await prompt;
					await session.waitForIdle();

					assertNoUndurableExposure(recorder, cardText);
					await assertLiveAndRestartOrder(session, manager, [
						promptText,
						`answer-before-${name}`,
						cardText,
						`answer-after-${name}`,
					]);
					expect(errors).toEqual([]);
				});
			}
		}

		for (const stopPoint of STOP_POINTS) {
			it(`parked wake follow-up stops at ${stopPoint} when restored and taken`, async () => {
				const { session, manager, storage, recorder, model, send, errors } = await startHarness();
				const initialPrompt = `row1-parked-${stopPoint}-initial`;
				const wakeBody = `row1-parked-${stopPoint}-wake`;
				const afterPrompt = `row1-parked-${stopPoint}-after`;
				const cardText = `row1-parked-${stopPoint}-card`;

				// An interrupt that leaves the queue alone suppresses auto-resume, which keeps the confirmed follow-up idle
				// in the queue: the state in which an IRC wake parks it.
				const initialRun = session.prompt(initialPrompt);
				await model.arrived(0);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					deliverAs: "followUp",
				});
				await receipt.admitted;
				await session.abort({ reason: USER_INTERRUPT_LABEL, preserveCompaction: true });
				await initialRun;
				await session.waitForIdle();
				expect(recorder.requests).toHaveLength(1);
				expect(session.agent.peekFollowUpQueue()).toContainEqual(expect.objectContaining({ content: cardText }));

				// Incoming IRC wake must park the queued follow-up across its turn and restore it afterward.
				const wake = session.deliverIrcMessage({
					id: `wake-${stopPoint}`,
					from: "peer",
					to: "self",
					body: wakeBody,
					ts: Date.now(),
				} as IrcMessage);
				await model.arrived(1);
				expect(recorder.requests[1]!.serialized).toContain(wakeBody);
				expect(recorder.requests[1]!.serialized).not.toContain(cardText);
				expect(session.agent.peekFollowUpQueue()).toEqual([]);
				model.reply(1, "wake-reply");
				await wake;
				await session.waitForIdle();
				expect(session.agent.peekFollowUpQueue()).toContainEqual(expect.objectContaining({ content: cardText }));

				// Next user prompt clears the suppression; after turn 2 replies, turn 3 takes the restored follow-up.
				const afterRun = session.prompt(afterPrompt);
				await model.arrived(2);
				const hold = storage.holdAt(stopPoint, cardText);
				const requestsBeforeFollowUp = recorder.requests.length;
				model.reply(2, "after-prompt-reply");

				await awaitHoldBeforeRequest(
					hold,
					recorder,
					requestsBeforeFollowUp,
					`Row 1 parked wake (${stopPoint})`,
					"main",
				);
				await expectStillHeld(recorder, requestsBeforeFollowUp, `Row 1 parked wake (${stopPoint})`, "main");

				hold.release();
				await model.arrived(3);
				await receipt.durable;
				const deliveredCall = recorder.requests[3]!;
				expect(deliveredCall.serialized).toContain(cardText);
				expect(deliveredCall.durableAtArrival(cardText)).toBe(true);

				model.reply(3, "restored-followup-reply");
				await afterRun;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [
					wakeBody,
					"wake-reply",
					afterPrompt,
					"after-prompt-reply",
					cardText,
					"restored-followup-reply",
				]);
				expect(errors).toEqual([]);
			});

			it(`idle with triggerTurn: true stops at ${stopPoint} and preserves order live and on restart`, async () => {
				const { session, manager, storage, recorder, model, send, errors } = await startHarness();
				const cardText = `row1-idle-turn-${stopPoint}-card`;

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
				await receipt.admitted;

				await awaitHoldBeforeRequest(hold, recorder, 0, `Row 1 idle triggerTurn (${stopPoint})`, "main");
				await expectStillHeld(recorder, 0, `Row 1 idle triggerTurn (${stopPoint})`, "main");
				if (!PLAIN_CONTROL) expect(Bun.peek.status(receipt.durable)).toBe("pending");

				hold.release();
				await model.arrived(0);
				const entry = await receipt.durable;
				expect(recorder.requests[0]!.serialized).toContain(cardText);
				expect(recorder.requests[0]!.durableAtArrival(cardText)).toBe(true);
				if (!PLAIN_CONTROL) expect(recorder.requests[0]!.transcript).toContain(entry.entryId);

				model.reply(0, "idle-turn-reply");
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [cardText, "idle-turn-reply"]);
				expect(errors).toEqual([]);
			});

			it(`idle without triggerTurn stops at ${stopPoint}, holds a follow-on prompt, and confirms on its own`, async () => {
				const { session, manager, storage, recorder, model, send, errors } = await startHarness();
				const standaloneCard = `row1-idle-noturn-standalone-${stopPoint}`;
				const heldCard = `row1-idle-noturn-held-${stopPoint}`;
				const promptAfter = `row1-idle-noturn-prompt-${stopPoint}`;

				// First verify an idle no-turn card confirms without asking the model.
				const standaloneHold = storage.holdAt(stopPoint, standaloneCard);
				const standaloneReceipt = send(makeCard(standaloneCard), { binding: manager.getJournalBinding() });
				await standaloneReceipt.admitted;
				if (!PLAIN_CONTROL) {
					await standaloneHold.entered;
					expect(Bun.peek.status(standaloneReceipt.durable)).toBe("pending");
				}
				standaloneHold.release();
				await standaloneReceipt.durable;
				expect(storage.isDurable(standaloneCard)).toBe(true);
				expect(recorder.requests).toHaveLength(0);

				// Hold a second idle no-turn card and verify a follow-on prompt waits until it is durable.
				const hold = storage.holdAt(stopPoint, heldCard);
				const receipt = send(makeCard(heldCard), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const prompt = session.prompt(promptAfter);
				await awaitHoldBeforeRequest(hold, recorder, 0, `Row 1 idle no-turn (${stopPoint})`, "main");
				await expectStillHeld(recorder, 0, `Row 1 idle no-turn (${stopPoint})`, "main");

				hold.release();
				await model.arrived(0);
				await receipt.durable;
				expect(recorder.requests[0]!.serialized).toContain(heldCard);
				expect(recorder.requests[0]!.serialized).toContain(promptAfter);
				expect(recorder.requests[0]!.durableAtArrival(heldCard)).toBe(true);

				model.reply(0, "after-idle-cards");
				await prompt;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, heldCard);
				await assertLiveAndRestartOrder(session, manager, [
					standaloneCard,
					heldCard,
					promptAfter,
					"after-idle-cards",
				]);
				expect(errors).toEqual([]);
			});
		}
	});

	// =========================================================================
	// Row 2: Prompt + queued card at start of one run
	// =========================================================================
	describe("Row 2: user prompt and queued confirmed card entering the start of one run together", () => {
		for (const stopPoint of STOP_POINTS) {
			it(`holds the combined run at ${stopPoint} and records both once in order`, async () => {
				const { session, manager, storage, recorder, model, send, errors } = await startHarness();
				const seedPrompt = `row2-seed-${stopPoint}`;
				const cardText = `row2-queued-card-${stopPoint}`;
				const combinedPrompt = `row2-user-prompt-${stopPoint}`;

				const seed = session.prompt(seedPrompt);
				await model.arrived(0);
				// Silent nextTurn stays queued after turn 0 finishes and rides into the next run with the user's prompt.
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					deliverAs: "nextTurn",
				});
				await receipt.admitted;
				model.reply(0, "seed-reply");
				await seed;
				await session.waitForIdle();

				if (!PLAIN_CONTROL) {
					expect(Bun.peek.status(receipt.durable)).toBe("pending");
					expect(storedProbes(manager)).toHaveLength(0);
				}

				const hold = storage.holdAt(stopPoint, cardText);
				const requestsBefore = recorder.requests.length;
				const run = session.prompt(combinedPrompt);

				await awaitHoldBeforeRequest(hold, recorder, requestsBefore, `Row 2 (${stopPoint})`, "main");
				await expectStillHeld(recorder, requestsBefore, `Row 2 (${stopPoint})`, "main");

				hold.release();
				await model.arrived(1);
				await receipt.durable;
				const call = recorder.requests[1]!;
				expect(call.serialized).toContain(cardText);
				expect(call.serialized).toContain(combinedPrompt);
				expect(call.durableAtArrival(cardText)).toBe(true);

				model.reply(1, "combined-reply");
				await run;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				const liveOrder = orderedMarkers(session.messages, [
					seedPrompt,
					"seed-reply",
					cardText,
					combinedPrompt,
					"combined-reply",
				]);
				expect(liveOrder).toHaveLength(5);
				expect(liveOrder.slice(0, 2)).toEqual([seedPrompt, "seed-reply"]);
				expect(liveOrder.at(-1)).toBe("combined-reply");
				await assertLiveAndRestartOrder(session, manager, liveOrder);
				expect(errors).toEqual([]);
			});
		}
	});

	// =========================================================================
	// Row 3: Abort before the row, and abort during the wait
	// =========================================================================
	describe("Row 3: abort before the row and abort during the durability wait", () => {
		it("abort before the queued confirmed message is recorded never shows it and rejects its receipt", async () => {
			const { session, manager, recorder, model, send } = await startHarness();
			const cardText = "row3-aborted-before-row";

			const running = session.prompt("row3-initial-turn");
			await model.arrived(0);
			const receipt = send(makeCard(cardText), {
				binding: manager.getJournalBinding(),
				deliverAs: "steer",
				triggerTurn: true,
			});
			await receipt.admitted;

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			// Release model before awaiting idle so an un-withdrawn plain control turn settles fast instead of timing out.
			model.releaseAll();
			await running;
			await session.waitForIdle();
			if (!PLAIN_CONTROL) {
				await expect(receipt.durable).rejects.toThrow();
			}
			await assertAbsentLiveAndRestart(session, manager, cardText);

			model.releaseAll();
			await session.prompt("row3-after-early-abort");
			await session.waitForIdle();
			for (const req of recorder.requests) {
				expect(req.serialized).not.toContain(cardText);
			}
			await assertAbsentLiveAndRestart(session, manager, cardText);
		});

		for (const stopPoint of STOP_POINTS) {
			it(`abort during the ${stopPoint} wait keeps the row and forces the next request to wait for it`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness();
				const cardText = `row3-aborted-during-${stopPoint}`;
				const nextPromptText = `row3-next-prompt-${stopPoint}`;

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					triggerTurn: true,
				});
				await receipt.admitted;

				await awaitHoldBeforeRequest(hold, recorder, 0, `Row 3 abort during wait (${stopPoint})`, "main");
				await expectStillHeld(recorder, 0, `Row 3 abort during wait (${stopPoint})`, "main");

				// Abort while the store is still held: the turn must end promptly without sending the request.
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				await session.waitForIdle();
				expect(recorder.requests).toHaveLength(0);
				expect(storedProbes(manager)).toHaveLength(1);
				expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(cardText);

				// The next request of this session must still wait until the earlier row becomes durable.
				const nextPrompt = session.prompt(nextPromptText);
				await expectStillHeld(recorder, 0, `Row 3 next request after abort (${stopPoint})`, "main");

				hold.release();
				await model.arrived(0);
				await receipt.durable;
				expect(recorder.requests[0]!.serialized).toContain(cardText);
				expect(recorder.requests[0]!.serialized).toContain(nextPromptText);
				expect(recorder.requests[0]!.durableAtArrival(cardText)).toBe(true);

				model.reply(0, "after-abort-reply");
				await nextPrompt;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [cardText, nextPromptText, "after-abort-reply"]);
			});
		}
	});

	// =========================================================================
	// Row 4: Stop by model's return with a card already taken
	// =========================================================================
	describe("Row 4: stop by model's return with a confirmed card already taken", () => {
		for (const stopPoint of STOP_POINTS) {
			it(`preserves the durability barrier across a model-return stop and continuation at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send, errors } = await startHarness();
				const initialPrompt = `row4-initial-${stopPoint}`;
				const cardText = `row4-taken-card-${stopPoint}`;
				let stoppedOnce = false;

				const removeGate = session.agent.addBeforeModelCall(context => {
					if (stoppedOnce || !JSON.stringify(context.messages).includes(cardText)) return undefined;
					stoppedOnce = true;
					return {
						stop: true,
						requeueUndelivered: true,
						reason: "requested model can serve in a new run",
					};
				});
				cleanup.defer(removeGate);

				const firstRun = session.prompt(initialPrompt);
				await model.arrived(0);
				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					deliverAs: "steer",
					triggerTurn: true,
				});
				await receipt.admitted;

				const requestsBeforeReturn = recorder.requests.length;
				model.reply(0, "turn0-stop-reply");
				await firstRun;

				expect(stoppedOnce).toBe(true);
				const continued =
					!session.isStreaming && session.agent.hasQueuedMessages() ? session.agent.continue() : undefined;
				await awaitHoldBeforeRequest(
					hold,
					recorder,
					requestsBeforeReturn,
					`Row 4 model-return continuation (${stopPoint})`,
					"main",
				);
				await expectStillHeld(recorder, requestsBeforeReturn, `Row 4 model-return (${stopPoint})`, "main");
				hold.release();
				await model.arrived(1);
				await receipt.durable;
				const secondCall = recorder.requests[1]!;
				expect(secondCall.serialized).toContain(cardText);
				expect(secondCall.durableAtArrival(cardText)).toBe(true);

				model.reply(1, "turn1-stop-reply");
				await continued;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [
					initialPrompt,
					"turn0-stop-reply",
					cardText,
					"turn1-stop-reply",
				]);
				expect(errors).toEqual([]);
			});

			it(`preserves an already-taken confirmed card when a non-requeueing stop ends the run at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness();
				const initialPrompt = `row4-hardstop-initial-${stopPoint}`;
				const cardText = `row4-hardstop-card-${stopPoint}`;
				const afterStopPrompt = `row4-hardstop-after-${stopPoint}`;
				let stoppedOnce = false;

				const removeGate = session.agent.addBeforeModelCall(context => {
					if (stoppedOnce || !JSON.stringify(context.messages).includes(cardText)) return undefined;
					stoppedOnce = true;
					return { stop: true, reason: "turn stopped before provider" };
				});
				cleanup.defer(removeGate);
				const firstRun = session.prompt(initialPrompt);
				await model.arrived(0);
				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					deliverAs: "steer",
					triggerTurn: true,
				});
				await receipt.admitted;

				const requestsBeforeStop = recorder.requests.length;
				model.reply(0, "turn0-reply");
				await firstRun;
				await session.waitForIdle();

				expect(stoppedOnce).toBe(true);
				expect(recorder.countSince(requestsBeforeStop, "main")).toBe(0);

				const nextRun = session.prompt(afterStopPrompt);
				await awaitHoldBeforeRequest(hold, recorder, requestsBeforeStop, `Row 4 hard stop (${stopPoint})`, "main");
				await expectStillHeld(recorder, requestsBeforeStop, `Row 4 hard stop (${stopPoint})`, "main");

				hold.release();
				await model.arrived(1);
				await receipt.durable;
				expect(recorder.requests[1]!.serialized).toContain(cardText);
				expect(recorder.requests[1]!.durableAtArrival(cardText)).toBe(true);

				model.reply(1, "after-stop-reply");
				await nextRun;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [
					initialPrompt,
					"turn0-reply",
					cardText,
					afterStopPrompt,
					"after-stop-reply",
				]);
			});
		}
	});

	// =========================================================================
	// Row 5: Compaction / handoff / switch / tree move during the wait
	// =========================================================================
	describe("Row 5: compaction, handoff, model switch, and tree move while store is held", () => {
		for (const stopPoint of STOP_POINTS) {
			it(`manual /compact waits until the unconfirmed row is durable at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness({
					settingsOverrides: {
						"compaction.enabled": true,
						"compaction.methodOrder": ["soft"],
						"compaction.keepRecentTokens": 1,
					},
					sideReplyText: "manual compaction summary",
				});
				const cardText = `row5-manual-compact-${stopPoint}`;

				model.releaseAll();
				await session.prompt("row5-seed-question-one");
				await session.prompt("row5-seed-question-two");

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const requestsBefore = recorder.requests.length;
				const compacting = session.compact();

				await awaitHoldBeforeRequest(hold, recorder, requestsBefore, `Row 5 manual compact (${stopPoint})`, "side");
				await expectStillHeld(recorder, requestsBefore, `Row 5 manual compact (${stopPoint})`, "side");

				hold.release();
				await receipt.durable;
				const result = await compacting;
				expect(result.summary).toContain("manual compaction summary");
				expect(recorder.countSince(requestsBefore, "side")).toBeGreaterThan(0);
				assertNoUndurableExposure(recorder, cardText, requestsBefore);

				await manager.flush();
				const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, new FileSessionStorage());
				try {
					expect(JSON.stringify(resumed.buildSessionContext().messages)).toContain("manual compaction summary");
				} finally {
					await resumed.close();
				}
			});

			it(`automatic compaction waits until the unconfirmed row is durable at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness({
					settingsOverrides: {
						"compaction.enabled": true,
						"compaction.methodOrder": ["soft"],
						"compaction.keepRecentTokens": 1,
						"compaction.asyncEnabled": false,
					},
					sideReplyText: "auto compaction summary",
				});
				const cardText = `row5-auto-compact-${stopPoint}`;

				model.releaseAll();
				await session.prompt(`row5-auto-seed-one ${"history ".repeat(2_000)}`);
				await session.prompt(`row5-auto-seed-two ${"history ".repeat(2_000)}`);

				// Lower the threshold below the seeded history (and above the short summary) so pre-prompt auto-compaction runs once.
				cfgCompactionThresholdTokens.set(session.settings, 2_000);

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const requestsBefore = recorder.requests.length;
				const nextPrompt = session.prompt("row5-auto-trigger");

				await awaitHoldBeforeRequest(hold, recorder, requestsBefore, `Row 5 auto compact (${stopPoint})`);
				await expectStillHeld(recorder, requestsBefore, `Row 5 auto compact (${stopPoint})`);

				hold.release();
				await receipt.durable;
				await nextPrompt;
				await session.waitForIdle();

				const firstRequest = recorder.requests[requestsBefore]!;
				expect(firstRequest.surface).toBe("side");
				expect(firstRequest.durableAtArrival(cardText)).toBe(true);
				assertNoUndurableExposure(recorder, cardText, requestsBefore);
				await manager.flush();
				const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, new FileSessionStorage());
				try {
					const replayed = JSON.stringify(resumed.buildSessionContext().messages);
					expect(replayed).toContain("auto compaction summary");
					expect(replayed).toContain("row5-auto-trigger");
				} finally {
					await resumed.close();
				}
			});

			it(`handoff waits until the unconfirmed row is durable at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness({
					settingsOverrides: {
						"compaction.enabled": true,
						"compaction.methodOrder": ["soft"],
						"compaction.keepRecentTokens": 1,
					},
					sideReplyText: "## Goal\nhandoff summary document",
				});
				const cardText = `row5-handoff-${stopPoint}`;

				model.releaseAll();
				await session.prompt("row5-handoff-seed-one");
				await session.prompt("row5-handoff-seed-two");

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const requestsBefore = recorder.requests.length;
				const handoffTask = session.compact("carry forward", { mode: "handoff" });

				await awaitHoldBeforeRequest(hold, recorder, requestsBefore, `Row 5 handoff (${stopPoint})`, "side");
				await expectStillHeld(recorder, requestsBefore, `Row 5 handoff (${stopPoint})`, "side");

				hold.release();
				await receipt.durable;
				const result = await handoffTask;
				expect(result.summary).toContain("handoff summary document");
				expect(recorder.countSince(requestsBefore, "side")).toBeGreaterThan(0);
				assertNoUndurableExposure(recorder, cardText, requestsBefore);

				await manager.flush();
				const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, new FileSessionStorage());
				try {
					expect(JSON.stringify(resumed.buildSessionContext().messages)).toContain("handoff summary document");
				} finally {
					await resumed.close();
				}
			});

			it(`model switch during the ${stopPoint} wait still holds the next request until durable`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness();
				const altModel = getBundledModel("anthropic", "claude-haiku-4-5");
				if (!altModel) throw new Error("Expected bundled Anthropic Haiku model");
				const cardText = `row5-model-switch-${stopPoint}`;
				const promptAfterSwitch = `row5-after-switch-${stopPoint}`;

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				await session.setModel(altModel);
				const requestsBefore = recorder.requests.length;
				const run = session.prompt(promptAfterSwitch);

				await awaitHoldBeforeRequest(hold, recorder, requestsBefore, `Row 5 model switch (${stopPoint})`, "main");
				await expectStillHeld(recorder, requestsBefore, `Row 5 model switch (${stopPoint})`, "main");

				hold.release();
				await model.arrived(0);
				await receipt.durable;
				expect(recorder.requests[0]!.serialized).toContain(cardText);
				expect(recorder.requests[0]!.serialized).toContain(promptAfterSwitch);
				expect(recorder.requests[0]!.durableAtArrival(cardText)).toBe(true);

				model.reply(0, "switched-model-reply");
				await run;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [cardText, promptAfterSwitch, "switched-model-reply"]);
			});

			it(`tree move without summary holds the new branch's request until the earlier confirmed row is durable at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness();
				const seedPrompt = `row5-tree-seed-${stopPoint}`;
				const recordedCard = `row5-tree-recorded-${stopPoint}`;
				const onNewBranch = `row5-new-branch-${stopPoint}`;

				model.releaseAll();
				await session.prompt(seedPrompt);
				const targetEntry = manager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "assistant");
				if (!targetEntry) throw new Error("Expected assistant entry to navigate back to");

				const hold = storage.holdAt(stopPoint, recordedCard);
				const recordedReceipt = send(makeCard(recordedCard), { binding: manager.getJournalBinding() });
				await recordedReceipt.admitted;
				if (!PLAIN_CONTROL) await hold.entered;

				const nav = await session.navigateTree(targetEntry.id, { summarize: false });
				expect(nav.cancelled).toBe(false);

				const requestsBefore = recorder.requests.length;
				const branchPrompt = session.prompt(onNewBranch);
				await awaitHoldBeforeRequest(hold, recorder, requestsBefore, `Row 5 tree move (${stopPoint})`, "main");
				await expectStillHeld(recorder, requestsBefore, `Row 5 tree move (${stopPoint})`, "main");

				hold.release();
				await recordedReceipt.durable;
				await branchPrompt;
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, recordedCard);
				await assertLiveAndRestartOrder(session, manager, [seedPrompt, onNewBranch]);
				await assertAbsentLiveAndRestart(session, manager, recordedCard);
			});
		}
	});

	// =========================================================================
	// Row 6: Store hangs, a person prompts, store answers (+ abort during wait)
	// =========================================================================
	describe("Row 6: store hangs, retries with waiting notice, person prompts or aborts, store answers", () => {
		function assertWaitingNotice(
			notices: ReadonlyArray<Extract<AgentSessionEvent, { type: "notice" }>>,
			expectedStorePattern: RegExp,
			forbiddenSecrets: readonly string[] = [],
		): void {
			const combined = notices.map(notice => notice.message).join("\n");
			// 1. Names which store does not answer (no credentials/secrets).
			expect(combined).toMatch(expectedStorePattern);
			for (const secret of forbiddenSecrets) {
				expect(combined).not.toContain(secret);
			}
			// 2. Conveys that the person's prompt is kept and goes out by itself once the store answers.
			expect(combined).toMatch(
				/prompt[\s\S]*(kept|queued|saved|wait|go out|send)|kept[\s\S]*(store|answer|send|go out)/i,
			);
			// 3. Conveys that an abort ends the turn.
			expect(combined).toMatch(/\b(abort|cancel|esc)\b[\s\S]*(end|stop|turn)/i);
		}

		for (const stopPoint of STOP_POINTS) {
			it(`retries after timeout on hung ${stopPoint}, emits waiting notice, keeps person's prompt, and sends both once store answers`, async () => {
				const { session, manager, storage, recorder, model, notices, send, errors } = await startHarness();
				const cardText = `row6-hung-${stopPoint}-card`;
				const personPrompt = `row6-hung-${stopPoint}-person-prompt`;

				vi.useFakeTimers();
				try {
					const hold = storage.holdAt(stopPoint, cardText);
					const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
					await wait(receipt.admitted);

					const promptTask = session.prompt(personPrompt);
					await drive(awaitHoldBeforeRequest(hold, recorder, 0, `Row 6 hung ${stopPoint} with prompt`, "main"));
					await flush(20);
					expect(recorder.requests).toHaveLength(0);

					// Advance past one per-attempt timeout so the session times out, retries, and reports waiting status.
					await elapse(SESSION_LEASE_EXPIRY_MS + 1_000);
					expect(recorder.requests).toHaveLength(0);
					if (!PLAIN_CONTROL) {
						expect(Bun.peek.status(receipt.durable)).toBe("pending");
						if (stopPoint === "sync") {
							await wait(storage.waitForSyncCalls(2));
						} else {
							await wait(storage.waitForReadBackCalls(cardText, 2));
						}
						assertWaitingNotice(notices, /session file|file store|transcript|disk/i);
					}

					// Store finally answers: the kept prompt goes out by itself once durability is confirmed.
					hold.release();
					await drive(model.arrived(0));
					await wait(receipt.durable);
					expect(recorder.requests[0]!.serialized).toContain(cardText);
					expect(recorder.requests[0]!.serialized).toContain(personPrompt);
					expect(recorder.requests[0]!.durableAtArrival(cardText)).toBe(true);

					model.reply(0, "after-outage-reply");
					await drive(promptTask);
					await wait(session.waitForIdle());

					assertNoUndurableExposure(recorder, cardText);
					await wait(assertLiveAndRestartOrder(session, manager, [cardText, personPrompt, "after-outage-reply"]));
					expect(errors).toEqual([]);
				} finally {
					storage.resume();
					model.releaseAll();
					vi.useRealTimers();
				}
			});

			it(`ends the turn when aborted during a hung ${stopPoint} wait`, async () => {
				const { session, manager, storage, recorder, model, notices, send } = await startHarness();
				const cardText = `row6-abort-hung-${stopPoint}-card`;
				const personPrompt = `row6-abort-hung-${stopPoint}-prompt`;

				vi.useFakeTimers();
				try {
					const hold = storage.holdAt(stopPoint, cardText);
					const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
					await wait(receipt.admitted);

					const promptTask = session.prompt(personPrompt);
					await drive(awaitHoldBeforeRequest(hold, recorder, 0, `Row 6 abort during hung ${stopPoint}`, "main"));

					await elapse(SESSION_LEASE_EXPIRY_MS + 1_000);
					expect(recorder.requests).toHaveLength(0);
					if (!PLAIN_CONTROL) {
						assertWaitingNotice(notices, /session file|file store|transcript|disk/i);
					}

					// Abort ends the turn cleanly while the store is still hung.
					await drive(session.abort({ reason: USER_INTERRUPT_LABEL }));
					await drive(promptTask);
					await wait(session.waitForIdle());
					expect(recorder.requests).toHaveLength(0);

					// Releasing the store afterwards settles durability without starting a phantom turn.
					hold.release();
					await wait(receipt.durable.catch(() => {}));
					await flush(20);
					expect(recorder.requests).toHaveLength(0);
				} finally {
					storage.resume();
					model.releaseAll();
					vi.useRealTimers();
				}
			});
		}

		it("waiting notice names the SQL store without leaking connection details when SQL confirmation hangs", async () => {
			const dbPath = dir.join("sessions-secret-token-999.db");
			const client = new SQL(`sqlite:${dbPath}`);
			cleanup.defer(() => client.end());
			const sqlStorage = await SqlSessionStorage.create({ client });
			const manager = SessionManager.create(dir.path(), "/sessions/sql-row6", sqlStorage);
			cleanup.defer(() => manager.close().catch(() => {}));

			const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!bundled) throw new Error("Expected bundled Anthropic model");
			const recorder = new RequestRecorder();
			const emptyDurability = (): DurabilitySnapshot => ({
				syncedByFile: new Map(),
				readBackByFile: new Map(),
			});
			const model = new HeldModel(() => "", emptyDurability, recorder, "main");
			const registry = new ModelRegistry(auth, dir.join("models.yml"));
			const runtime = new ExtensionRuntime();
			let loaded: ExtensionAPI | undefined;
			const extension = await loadExtensionFromFactory(
				pi => {
					loaded = pi;
				},
				dir.path(),
				new EventBus(),
				runtime,
				"confirmed-barrier-sql-probe",
			);
			const session = cleanup.adopt(
				new AgentSession({
					agent: new Agent({
						getApiKey: () => "test-key",
						convertToLlm,
						initialState: { model: bundled, systemPrompt: ["Test"], tools: [] },
						streamFn: model.mock.stream,
					}),
					sessionManager: manager,
					settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
					modelRegistry: registry,
					extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), manager, registry),
				}),
				started => started.dispose(),
			);
			const notices: Array<Extract<AgentSessionEvent, { type: "notice" }>> = [];
			cleanup.defer(
				session.subscribe(event => {
					if (event.type === "notice") notices.push(event);
				}),
			);
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: () => {},
				drainSends: false,
			});
			const pi = loaded;
			const confirmedSend = pi?.sendMessageConfirmed;
			if (!confirmedSend) throw new Error("Expected SQL session to wire sendMessageConfirmed");

			const confirmEntered = Promise.withResolvers<void>();
			const releaseConfirm = Promise.withResolvers<void>();
			const originalConfirm = sqlStorage.confirmWrites!.bind(sqlStorage);
			let holdActive = true;
			vi.spyOn(sqlStorage, "confirmWrites").mockImplementation(async fpath => {
				if (holdActive) {
					confirmEntered.resolve();
					await releaseConfirm.promise;
				}
				return originalConfirm(fpath);
			});

			vi.useFakeTimers();
			try {
				const cardText = "row6-sql-hung-card";
				const personPrompt = "row6-sql-person-prompt";
				const receipt = PLAIN_CONTROL
					? {
							admitted: session.sendCustomMessage(makeCard(cardText)).then(() => undefined),
							durable: Promise.resolve({
								binding: manager.getJournalBinding(),
								entryId: "plain",
							} as DurableEntry),
						}
					: confirmedSend(makeCard(cardText), { binding: manager.getJournalBinding() });
				await wait(receipt.admitted);

				const promptTask = session.prompt(personPrompt);
				const winner = await drive(
					Promise.race([
						confirmEntered.promise.then(() => "hold" as const),
						recorder.nextRequest(0, "main").then(() => "request" as const),
					]),
				);
				if (winner === "request") {
					throw new Error("Row 6 SQL store: provider request dispatched before SQL confirmWrites completed");
				}

				await elapse(SESSION_LEASE_EXPIRY_MS + 1_000);
				expect(recorder.requests).toHaveLength(0);
				if (!PLAIN_CONTROL) {
					assertWaitingNotice(notices, /sql|database/i, ["sessions-secret-token-999", "sqlite:"]);
				}

				holdActive = false;
				releaseConfirm.resolve();
				await drive(model.arrived(0));
				await wait(receipt.durable);
				model.reply(0, "sql-after-outage");
				await drive(promptTask);
				await wait(session.waitForIdle());
			} finally {
				holdActive = false;
				releaseConfirm.resolve();
				model.releaseAll();
				vi.useRealTimers();
			}
		});
	});

	// =========================================================================
	// Row 7: Kill before line is written, and kill before receipt
	// =========================================================================
	describe("Row 7: process kill before line hits disk vs after line hits disk and before receipt", () => {
		it("kill while queued (before line reaches disk) leaves the message absent on restart", async () => {
			const { session, manager, model, send } = await startHarness();
			const seedPrompt = "row7-seed-prompt";
			const promptText = "row7-before-disk-prompt";
			const cardText = "row7-queued-not-written";

			// Seed one turn so the transcript file exists on disk before the queued turn starts.
			const seed = session.prompt(seedPrompt);
			await model.arrived(0);
			model.reply(0, "seed-reply");
			await seed;

			const running = session.prompt(promptText);
			await model.arrived(1);
			const receipt = send(makeCard(cardText), {
				binding: manager.getJournalBinding(),
				deliverAs: "steer",
				triggerTurn: true,
			});
			await receipt.admitted;

			// Snapshot the on-disk journal right now to simulate an abrupt kill before the turn takes the queued card.
			await manager.flush();
			const file = manager.getSessionFile()!;
			const killedCopy = dir.join("killed-before-line.jsonl");
			await fsp.copyFile(file, killedCopy);

			const reopened = await SessionManager.open(killedCopy, undefined, new FileSessionStorage());
			try {
				const replayed = JSON.stringify(reopened.buildSessionContext().messages);
				expect(replayed).toContain(promptText);
				expect(replayed).not.toContain(cardText);
			} finally {
				await reopened.close();
			}

			model.releaseAll();
			await running;
			await session.waitForIdle();
		});

		for (const stopPoint of STOP_POINTS) {
			it(`kill after line reaches disk and before receipt (${stopPoint}) replays once with no duplicate`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness();
				const cardText = `row7-on-disk-before-receipt-${stopPoint}`;

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					triggerTurn: true,
				});
				await receipt.admitted;

				await awaitHoldBeforeRequest(hold, recorder, 0, `Row 7 kill before receipt (${stopPoint})`, "main");
				if (!PLAIN_CONTROL) expect(Bun.peek.status(receipt.durable)).toBe("pending");
				expect(recorder.requests).toHaveLength(0);

				const file = manager.getSessionFile()!;
				const killedCopy = dir.join(`killed-before-receipt-${stopPoint}.jsonl`);
				await fsp.copyFile(file, killedCopy);

				// End the original session so the simulated killed process drops its OS lease on this session id
				// before the restarted process opens and confirms the pre-kill journal snapshot.
				hold.release();
				model.releaseAll();
				await session.dispose();

				const reopened = await SessionManager.open(killedCopy, undefined, new FileSessionStorage());
				try {
					const replayed = reopened.buildSessionContext().messages;
					expect(orderedMarkers(replayed, [cardText])).toEqual([cardText]);
					const recoveredRow = reopened
						.getEntries()
						.find(entry => entry.type === "custom_message" && entry.content === cardText);
					if (!recoveredRow) throw new Error("Expected recovered row in reopened journal");
					const binding = reopened.getJournalBinding();
					const confirmed = await reopened.confirmEntry(reopened.getEntryReference(binding, recoveredRow.id));
					expect(reopened.getSessionFile()).toBe(killedCopy);
					expect(confirmed.entryId).toBe(recoveredRow.id);
					expect(
						parseSessionContent(fs.readFileSync(killedCopy, "utf8")).entries.filter(
							entry => entry.type === "custom_message" && entry.content === cardText,
						),
					).toHaveLength(1);
				} finally {
					await reopened.close();
				}
			});
		}
	});

	// =========================================================================
	// Row 8: Another program appends; sibling journal while queued and while recorded
	// =========================================================================
	describe("Row 8: external append and sibling conflict recovery while queued vs while recorded", () => {
		for (const stopPoint of STOP_POINTS) {
			it(`external append during ${stopPoint} wait does not leak undurable words or duplicate rows`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness();
				const cardText = `row8-external-append-${stopPoint}`;

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					triggerTurn: true,
				});
				await receipt.admitted;

				await awaitHoldBeforeRequest(hold, recorder, 0, `Row 8 external append (${stopPoint})`, "main");
				await expectStillHeld(recorder, 0, `Row 8 external append (${stopPoint})`, "main");

				// Another program appends a line to the same transcript file while confirmation is held.
				const file = manager.getSessionFile()!;
				const externalLine = `${JSON.stringify({
					type: "custom",
					id: "ext00001",
					parentId: manager.getLeafId(),
					timestamp: new Date().toISOString(),
					customType: "external-note",
					data: { from: "other-program" },
				})}\n`;
				fs.appendFileSync(file, externalLine, "utf8");

				hold.release();
				await model.arrived(0);
				await receipt.durable;
				expect(recorder.requests[0]!.serialized).toContain(cardText);
				expect(recorder.requests[0]!.durableAtArrival(cardText)).toBe(true);

				model.reply(0, "after-external-append");
				await session.waitForIdle();

				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [cardText, "after-external-append"]);
			});
		}

		it("sibling conflict recovery while confirmed message is queued drops it without entering the sibling and rejects its receipt", async () => {
			const { session, manager, recorder, model, send } = await startHarness();
			const cardText = "row8-sibling-while-queued";

			// Seed one turn so the transcript file exists on disk before triggering sibling conflict recovery.
			const seed = session.prompt("row8-seed");
			await model.arrived(0);
			model.reply(0, "seed-reply");
			await seed;

			const running = session.prompt("row8-queued-turn1");
			await model.arrived(1);
			const receipt = send(makeCard(cardText), {
				binding: manager.getJournalBinding(),
				deliverAs: "steer",
				triggerTurn: true,
			});
			await receipt.admitted;

			await moveToSibling(manager);
			// Release model so an un-withdrawn plain control steer settles fast instead of timing out before assertion.
			model.releaseAll();
			await running;
			await session.waitForIdle();

			if (!PLAIN_CONTROL) {
				await expect(receipt.durable).rejects.toThrow();
			}
			expect(recorder.requests).toHaveLength(2);
			await assertAbsentLiveAndRestart(session, manager, cardText);

			// Subsequent prompt on the sibling never sees the dropped card.
			await session.prompt("row8-sibling-follow-on");
			await session.waitForIdle();
			expect(recorder.requests[2]!.serialized).not.toContain(cardText);
			await assertAbsentLiveAndRestart(session, manager, cardText);
		});

		for (const stopPoint of STOP_POINTS) {
			it(`sibling conflict recovery after row was recorded in the old journal (${stopPoint}) rejects the old-journal receipt and sends nothing undurable`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness();
				const cardText = `row8-sibling-while-recorded-${stopPoint}`;

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					triggerTurn: true,
				});
				await receipt.admitted;

				await awaitHoldBeforeRequest(hold, recorder, 0, `Row 8 sibling while recorded (${stopPoint})`, "main");
				expect(recorder.requests).toHaveLength(0);

				await moveToSibling(manager);
				hold.release();

				if (!PLAIN_CONTROL) {
					await expect(receipt.durable).rejects.toThrow(/no longer written here|journal|sibling|aborted/i);
				}

				model.releaseAll();
				await session.waitForIdle();
				assertNoUndurableExposure(recorder, cardText);
				const siblingPrompt = `row8-sibling-after-${stopPoint}`;
				await session.prompt(siblingPrompt);
				await session.waitForIdle();
				expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(siblingPrompt);
			});
		}
	});

	// =========================================================================
	// Row 9: Esc and `/new` while queued
	// =========================================================================
	describe("Row 9: Esc and /new while queued never show the confirmed message and reject its receipt", () => {
		const actions: ReadonlyArray<{
			name: string;
			act: (session: AgentSession) => Promise<unknown>;
		}> = [
			{ name: "Esc (user interrupt)", act: session => session.abort({ reason: USER_INTERRUPT_LABEL }) },
			{ name: "/new (newSession)", act: session => session.newSession() },
		];

		for (const { name, act } of actions) {
			for (const deliverAs of ["steer", "followUp", "nextTurn", "aside"] as const) {
				it(`${name} while ${deliverAs} is queued drops it without showing it and rejects receipt`, async () => {
					const { session, manager, recorder, model, send } = await startHarness();
					const cardText = `row9-${deliverAs}-${name}`;

					const running = session.prompt("row9-running-turn");
					await model.arrived(0);
					const receipt = send(makeCard(cardText), {
						binding: manager.getJournalBinding(),
						deliverAs,
						triggerTurn: true,
					});
					await receipt.admitted;

					await act(session);
					// Release model so any un-withdrawn plain control turn settles fast instead of timing out.
					model.releaseAll();
					await running;
					await session.waitForIdle();
					if (!PLAIN_CONTROL) {
						await expect(receipt.durable).rejects.toThrow();
					}
					for (const req of recorder.requests) {
						expect(req.serialized).not.toContain(cardText);
					}
					await assertAbsentLiveAndRestart(session, manager, cardText);
				});
			}
		}
	});

	// =========================================================================
	// Row 10: Side question and branch summary during the wait
	// =========================================================================
	describe("Row 10: side question and branch summary wait until confirmed row is durable", () => {
		for (const stopPoint of STOP_POINTS) {
			it(`ephemeral side turn waits at ${stopPoint} before sending to provider`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness({
					sideReplyText: "ephemeral side answer",
				});
				const cardText = `row10-side-turn-${stopPoint}`;

				model.releaseAll();
				await session.prompt("row10-side-seed");

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const requestsBefore = recorder.requests.length;
				const sideTurn = session.runEphemeralTurn({ promptText: "a side question during wait" });

				await awaitHoldBeforeRequest(hold, recorder, requestsBefore, `Row 10 side question (${stopPoint})`, "side");
				await expectStillHeld(recorder, requestsBefore, `Row 10 side question (${stopPoint})`, "side");

				hold.release();
				await receipt.durable;
				const answerResult = await sideTurn;
				expect(answerResult.replyText).toBe("ephemeral side answer");
				expect(recorder.countSince(requestsBefore, "side")).toBe(1);
				assertNoUndurableExposure(recorder, cardText, requestsBefore);

				await assertLiveAndRestartOrder(session, manager, ["row10-side-seed", cardText]);
			});

			it(`branch summary waits at ${stopPoint} before sending to provider`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness({
					sideReplyText: "branch summary answer",
				});
				const cardText = `row10-branch-summary-${stopPoint}`;

				model.releaseAll();
				await session.prompt("row10-branch-seed");
				const targetEntry = manager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "assistant");
				if (!targetEntry) throw new Error("Expected assistant entry as branch target");

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const requestsBefore = recorder.requests.length;
				const navigating = session.navigateTree(targetEntry.id, { summarize: true });

				await awaitHoldBeforeRequest(
					hold,
					recorder,
					requestsBefore,
					`Row 10 branch summary (${stopPoint})`,
					"side",
				);
				await expectStillHeld(recorder, requestsBefore, `Row 10 branch summary (${stopPoint})`, "side");

				hold.release();
				await receipt.durable;
				const result = await navigating;
				expect(result.cancelled).toBe(false);
				expect(result.summaryEntry?.summary).toContain("branch summary answer");
				expect(recorder.countSince(requestsBefore, "side")).toBe(1);
				assertNoUndurableExposure(recorder, cardText, requestsBefore);

				await manager.flush();
				const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, new FileSessionStorage());
				try {
					expect(JSON.stringify(resumed.buildSessionContext().messages)).toContain("branch summary answer");
				} finally {
					await resumed.close();
				}
			});
		}
	});

	// =========================================================================
	// Row 11: No confirmed message (base parity)
	// =========================================================================
	describe("Row 11: ordinary prompts and sendMessage keep base parity with zero syncDurable calls", () => {
		it("runs user prompts, plain sendMessage (idle and busy steer), and side turns with store sync stalled and zero syncDurable calls", async () => {
			const { session, manager, storage, recorder, model, pi, errors } = await startHarness({
				sideReplyText: "base parity side reply",
			});

			// Hold syncDurable for the entire test: ordinary operations must never wait on or call it.
			const syncHold = storage.holdAt("sync", "");

			const turn0 = session.prompt("row11-user-prompt-1");
			await model.arrived(0);
			pi.sendMessage(makeCard("row11-plain-steer"), { deliverAs: "steer", triggerTurn: true });
			await setImmediate();
			model.reply(0, "reply-0");
			await model.arrived(1);
			expect(recorder.requests[1]!.serialized).toContain("row11-plain-steer");
			model.reply(1, "reply-1");
			await turn0;
			await session.waitForIdle();

			model.releaseAll();
			pi.sendMessage(makeCard("row11-plain-custom-idle"));
			await session.waitForAdmittedSubmissions();
			await session.prompt("row11-user-prompt-2");
			const sideResult = await session.runEphemeralTurn({ promptText: "row11-side-question" });

			expect(sideResult.replyText).toBe("base parity side reply");
			expect(storage.syncCalls).toBe(0);
			expect(recorder.countSince(0, "main")).toBe(3);
			expect(recorder.countSince(0, "side")).toBe(1);
			await assertLiveAndRestartOrder(session, manager, [
				"row11-user-prompt-1",
				"reply-0",
				"row11-plain-steer",
				"reply-1",
				"row11-plain-custom-idle",
				"row11-user-prompt-2",
			]);
			expect(errors).toEqual([]);
			syncHold.release();
		});
	});

	// =========================================================================
	// Row 12: Advisor (including overflow compaction) and auto-learn capture during wait
	// =========================================================================
	describe("Row 12: advisor, advisor overflow compaction, and auto-learn capture wait until durable", () => {
		function advisorUsageAnchor(advisorModel: Model<Api>, timestamp: number): AssistantMessage {
			return {
				role: "assistant",
				content: [{ type: "text", text: "prior advisor review" }],
				api: advisorModel.api,
				provider: advisorModel.provider,
				model: advisorModel.id,
				usage: {
					input: 200,
					output: 150,
					cacheRead: ADVISOR_CACHE_READ_TOKENS,
					cacheWrite: 0,
					totalTokens: ADVISOR_CACHE_READ_TOKENS + 350,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp,
			};
		}

		for (const stopPoint of STOP_POINTS) {
			it(`advisor turn waits at ${stopPoint} until the confirmed row is durable`, async () => {
				const started: { harness?: BarrierHarness } = {};
				let advisorCallIndex = 0;
				const firstAdvisorArrived = Promise.withResolvers<void>();
				const releaseFirstAdvisor = Promise.withResolvers<void>();
				cleanup.defer(() => releaseFirstAdvisor.resolve());

				const advisorMock = createMockModel({
					provider: "anthropic",
					handler: async context => {
						const callNum = advisorCallIndex++;
						const durability = started.harness!.storage.snapshotDurability();
						started.harness!.recorder.record("advisor", context.messages, "", durability);
						if (callNum === 0) {
							firstAdvisorArrived.resolve();
							await releaseFirstAdvisor.promise;
							return {
								content: [
									{ type: "toolCall", id: "adv-tc-1", name: "probe_read", arguments: { path: "a.ts" } },
								],
							};
						}
						return { content: ["advisor reviewed after durability"] };
					},
				});

				const harness = await startHarness({
					settingsOverrides: {
						"advisor.syncBacklog": "off",
						modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
					},
					advisorTools: [advisorProbeTool],
					advisorConfigs: [{ name: "reviewer", tools: ["probe_read"] }],
					advisorStreamFn: async (requestModel, context, streamOptions) =>
						dispatchWhenOpen(streamOptions?.beforeDispatch, streamOptions?.signal, () =>
							advisorMock.stream(requestModel, context, streamOptions),
						),
				});
				started.harness = harness;
				const { session, manager, storage, recorder, model, send } = harness;
				expect(session.setAdvisorEnabled(true)).toBe(true);
				const advisor = session.getAdvisorAgent();
				if (!advisor) throw new Error("Expected active advisor agent");

				// Finish a primary turn cleanly so the advisor's review call 0 is in flight while the main session is idle.
				model.releaseAll();
				await session.prompt("row12-advisor-seed");
				await firstAdvisorArrived.promise;

				// Record an unconfirmed idle confirmed card while the advisor is about to issue its next request.
				const cardText = `row12-advisor-turn-${stopPoint}`;
				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const requestsBeforeAdvisorStep = recorder.requests.length;
				releaseFirstAdvisor.resolve();

				// Advisor executes probe_read and tries to dispatch call 1; it must wait at the durability barrier.
				await awaitHoldBeforeRequest(
					hold,
					recorder,
					requestsBeforeAdvisorStep,
					`Row 12 advisor turn (${stopPoint})`,
					"advisor",
				);
				await expectStillHeld(recorder, requestsBeforeAdvisorStep, `Row 12 advisor turn (${stopPoint})`, "advisor");

				hold.release();
				await receipt.durable;
				const secondAdvisorCall = await recorder.nextRequest(requestsBeforeAdvisorStep, "advisor");
				expect(secondAdvisorCall.durableAtArrival(cardText)).toBe(true);
				expect(await session.waitForAdvisorCatchup(5_000)).toBe(true);
				assertNoUndurableExposure(recorder, cardText);
			});

			it(`advisor overflow compaction waits at ${stopPoint} until the confirmed row is durable`, async () => {
				registerMockApi();
				const started: { harness?: BarrierHarness } = {};
				let advisorCallIndex = 0;
				const firstAdvisorArrived = Promise.withResolvers<void>();
				const releaseFirstAdvisor = Promise.withResolvers<void>();
				cleanup.defer(() => releaseFirstAdvisor.resolve());

				const advisorMock = createMockModel({
					id: "advisor-overflow-mock",
					provider: "anthropic",
					contextWindow: ADVISOR_CONTEXT_WINDOW,
					handler: async context => {
						const serialized = JSON.stringify(context.messages);
						const isCompaction = serialized.includes("<conversation>");
						started.harness!.recorder.record(
							isCompaction ? "advisor-compaction" : "advisor",
							context.messages,
							"",
							started.harness!.storage.snapshotDurability(),
						);
						if (!isCompaction && advisorCallIndex++ === 0) {
							firstAdvisorArrived.resolve();
							await releaseFirstAdvisor.promise;
							return {
								content: ["first advisor review done"],
								usage: {
									input: 200,
									output: 150,
									cacheRead: ADVISOR_CACHE_READ_TOKENS,
									cacheWrite: 0,
									totalTokens: ADVISOR_CACHE_READ_TOKENS + 350,
								},
							};
						}
						return {
							content: [isCompaction ? "bounded advisor summary" : "advisor reviewed after compact"],
						};
					},
				});

				const harness = await startHarness({
					settingsOverrides: {
						"advisor.syncBacklog": "off",
						"compaction.enabled": true,
						"compaction.methodOrder": ["soft"],
						"contextPromotion.enabled": false,
					},
					advisorStreamFn: async (requestModel, context, streamOptions) =>
						dispatchWhenOpen(streamOptions?.beforeDispatch, streamOptions?.signal, () =>
							advisorMock.stream(requestModel, context, streamOptions),
						),
				});
				started.harness = harness;
				const { session, manager, storage, recorder, model, send } = harness;
				vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([advisorMock]);
				vi.spyOn(session.modelRegistry, "getApiKey").mockResolvedValue("test-key");
				session.settings.setModelRole("advisor", `${advisorMock.provider}/${advisorMock.id}`);
				expect(session.setAdvisorEnabled(true)).toBe(true);
				const advisor = session.getAdvisorAgent();
				if (!advisor) throw new Error("Expected active advisor agent");

				// Seed one earlier low-usage turn so review 0 does not compact, while review 0's high-usage reply causes
				// review 1 to overflow the advisor window and run overflow compaction.
				advisor.state.messages.push(
					{ role: "user", content: "earlier advisor delta", timestamp: Date.now() - 3_000 },
					{
						...advisorUsageAnchor(advisorMock, Date.now() - 2_000),
						usage: {
							input: 10,
							output: 10,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 20,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				);

				// Turn 0 starts advisor call 0 (held in flight); turn 1 queues review 1 while main returns to idle.
				model.releaseAll();
				await session.prompt("row12-overflow-seed-1");
				await firstAdvisorArrived.promise;
				await session.prompt("row12-overflow-seed-2");

				const cardText = `row12-advisor-overflow-${stopPoint}`;
				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;

				const requestsBeforeCompaction = recorder.requests.length;
				releaseFirstAdvisor.resolve();
				await awaitHoldBeforeRequest(
					hold,
					recorder,
					requestsBeforeCompaction,
					`Row 12 advisor overflow compaction (${stopPoint})`,
					"advisor-compaction",
				);
				await expectStillHeld(
					recorder,
					requestsBeforeCompaction,
					`Row 12 advisor overflow compaction (${stopPoint})`,
					"advisor-compaction",
				);

				hold.release();
				await receipt.durable;
				const compactionCall = await recorder.nextRequest(requestsBeforeCompaction, "advisor-compaction");
				expect(compactionCall.durableAtArrival(cardText)).toBe(true);
				expect(await session.waitForAdvisorCatchup(5_000)).toBe(true);
				assertNoUndurableExposure(recorder, cardText);
			});

			it(`auto-learn capture waits at ${stopPoint} before sending to provider`, async () => {
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				await Bun.write(dir.join("probe.txt"), "hello from probe\n");
				const storage = new ScriptedSyncStorage();
				const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
				const recorder = new RequestRecorder();
				const modelRegistry = new ModelRegistry(auth, dir.join("models.yml"));
				const gatewayModel = modelRegistry.find("anthropic", "claude-opus-5-5");
				if (!gatewayModel) throw new Error("Expected gateway claude-opus-5-5 model");

				let gatewayTurn = 0;
				const captureCall0Arrived = Promise.withResolvers<void>();
				const releaseCaptureCall0 = Promise.withResolvers<void>();
				cleanup.defer(() => releaseCaptureCall0.resolve());

				const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
					asGlobalFetch(async (input, init) => {
						if (String(input) !== `${GATEWAY}/v1/messages`) {
							throw new Error(`Unexpected request to ${String(input)}`);
						}
						gatewayTurn++;
						const bodyText = requestBodyText(init) ?? "{}";
						const surface: RequestSurface = gatewayTurn >= 3 ? "autolearn" : "main";
						const file = manager.getSessionFile();
						const transcript = file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
						recorder.record(surface, bodyText, transcript, storage.snapshotDurability());
						if (gatewayTurn === 1) {
							return toolCallAnswer(1, "read", { path: dir.join("probe.txt") }, { cacheWriteTokens: 100 });
						}
						if (gatewayTurn === 2) {
							return answer(2, { cacheWriteTokens: 100 });
						}
						if (gatewayTurn === 3) {
							captureCall0Arrived.resolve();
							// Hold capture turn 0 open; returning a tool call drives capture turn 1 after our confirmed row is recorded.
							return heldOpen(
								toolCallAnswer(3, "read", { path: dir.join("probe.txt") }, { cacheWriteTokens: 100 }),
								releaseCaptureCall0.promise,
							);
						}
						return answer(gatewayTurn, { cacheWriteTokens: 100 });
					}),
				);
				cleanup.defer(() => fetchSpy.mockRestore());

				const sdkRuntime = new ExtensionRuntime();
				let loaded: ExtensionAPI | undefined;
				const sdkExtension = await loadExtensionFromFactory(
					pi => {
						loaded = pi;
					},
					dir.path(),
					new EventBus(),
					sdkRuntime,
					"confirmed-barrier-sdk-probe",
				);
				const { session } = await createAgentSession({
					...gatewaySessionOptions(dir),
					sessionManager: manager,
					authStorage: auth,
					modelRegistry,
					settings: Settings.isolated({
						"compaction.enabled": false,
						"todo.enabled": false,
						"autolearn.enabled": true,
						"autolearn.autoContinue": true,
						"autolearn.minToolCalls": 1,
					}),
					model: gatewayModel,
					skills: [],
					preloadedExtensions: {
						extensions: [sdkExtension],
						errors: [],
						runtime: sdkRuntime,
					},
				});
				cleanup.adopt(session, started => started.dispose());
				cleanup.defer(() => storage.resume());

				await initializeExtensions(session, {
					reportSendError: () => {},
					reportRuntimeError: () => {},
					drainSends: false,
				});
				const pi = loaded;
				const confirmedSend = pi?.sendMessageConfirmed;
				if (!PLAIN_CONTROL && !confirmedSend) {
					throw new Error("Expected SDK session to wire sendMessageConfirmed");
				}

				// Primary turn executes 1 tool call and finishes; AutoLearnController launches capture turn 0 while main is idle.
				await session.prompt("read probe.txt and finish");
				await captureCall0Arrived.promise;

				// Record an unconfirmed idle confirmed card while capture turn 0 is held open.
				const cardText = `row12-autolearn-${stopPoint}`;
				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = PLAIN_CONTROL
					? {
							admitted: session.sendCustomMessage(makeCard(cardText)).then(() => undefined),
							durable: Promise.resolve({
								binding: manager.getJournalBinding(),
								entryId: "plain",
							} as DurableEntry),
						}
					: confirmedSend!(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;
				const requestsBeforeCaptureNext = recorder.requests.length;
				releaseCaptureCall0.resolve();

				// Capture receives the tool result and tries to dispatch capture call 1; it must wait until durable.
				await awaitHoldBeforeRequest(
					hold,
					recorder,
					requestsBeforeCaptureNext,
					`Row 12 auto-learn capture (${stopPoint})`,
					"autolearn",
				);
				await expectStillHeld(
					recorder,
					requestsBeforeCaptureNext,
					`Row 12 auto-learn capture (${stopPoint})`,
					"autolearn",
				);

				hold.release();
				await receipt.durable;
				const captureNextCall = await recorder.nextRequest(requestsBeforeCaptureNext, "autolearn");
				expect(captureNextCall.durableAtArrival(cardText)).toBe(true);
				assertNoUndurableExposure(recorder, cardText);
			});
		}
	});

	// =========================================================================
	// Row 13: A send made inside a `session_start` handler
	// =========================================================================
	describe("Row 13: a session_start send is admitted at once and taken after startup, in base's order", () => {
		type Delivery = Omit<ConfirmedMessageOptions, "binding">;
		const sends: ReadonlyArray<{ name: string; delivery: Delivery }> = [
			{ name: "with a turn", delivery: { triggerTurn: true } },
			{ name: "without a turn", delivery: {} },
		];

		/** An extension whose `session_start` handler sends `cardText`, between any plain sends, and returns on admission. */
		function startupSender(
			cardText: string,
			delivery: Delivery,
			around: { before?: string; after?: string } = {},
		): { extension: ExtensionFactory; sent: Promise<{ receipt: MessageReceipt; rowsAtAdmission: number }> } {
			const sent = Promise.withResolvers<{ receipt: MessageReceipt; rowsAtAdmission: number }>();
			return {
				sent: sent.promise,
				extension: pi => {
					pi.on("session_start", async (_event, ctx) => {
						const binding = ctx.sessionManager.getJournalBinding();
						if (around.before) void pi.sendMessage(makeCard(around.before));
						const receipt = sendFromHandler(pi, makeCard(cardText), { binding, ...delivery });
						if (around.after) void pi.sendMessage(makeCard(around.after));
						await receipt.admitted;
						sent.resolve({ receipt, rowsAtAdmission: ctx.sessionManager.getEntries().filter(isProbe).length });
					});
				},
			};
		}

		for (const { name, delivery } of sends) {
			it(`${name}: the handler returns on admission, and the card keeps its place among the held sends`, async () => {
				const cardText = "row13-order-card";
				const before = "row13-order-plain-before";
				const after = "row13-order-plain-after";
				const { extension, sent } = startupSender(cardText, delivery, { before, after });
				const { session, manager, recorder, model, errors } = await startHarness({
					extension,
					afterStartupDiscovery: started => {
						started.sessionManager.appendCustomEntry("startup-discovered");
					},
				});
				const { receipt, rowsAtAdmission } = await sent;
				expect(rowsAtAdmission).toBe(0);

				model.releaseAll();
				await session.extensionRunner?.sends.drain();
				await receipt.durable;
				await session.waitForIdle();
				const recorded = manager.getEntries().flatMap(entry => {
					if (entry.type === "custom_message" && isProbe(entry)) return [entry.content];
					return entry.type === "custom" && entry.customType === "startup-discovered" ? [entry.customType] : [];
				});
				expect(recorded).toEqual(["startup-discovered", before, cardText, after]);
				// An ordinary card alone writes no session file: the restart check needs the turn's rows.
				if (!delivery.triggerTurn) await session.prompt("row13-order-prompt");
				await assertLiveAndRestartOrder(session, manager, [before, cardText, after]);
				expect(recorder.requests[0]!.serialized.split(cardText)).toHaveLength(2);
				expect(errors).toEqual([]);
			});

			for (const stopPoint of STOP_POINTS) {
				it(`${name}: the first request waits at ${stopPoint} until the card's row is durable`, async () => {
					const cardText = `row13-barrier-${stopPoint}-card`;
					const label = `Row 13 ${name} (${stopPoint})`;
					const storage = new ScriptedSyncStorage();
					const hold = storage.holdAt(stopPoint, cardText);
					const { extension, sent } = startupSender(cardText, delivery);
					const { session, manager, recorder, model, errors } = await startHarness({ extension, storage });
					const { receipt } = await sent;

					let prompt: Promise<unknown> | undefined;
					if (!delivery.triggerTurn) {
						// The send of a card that starts no turn settles once its row is recorded.
						await session.extensionRunner?.sends.drain();
						prompt = session.prompt("row13-barrier-prompt");
					}
					await awaitHoldBeforeRequest(hold, recorder, 0, label, "main");
					await expectStillHeld(recorder, 0, label, "main");
					expect(Bun.peek.status(receipt.durable)).toBe("pending");

					hold.release();
					await model.arrived(0);
					const entry = await receipt.durable;
					expect(recorder.requests[0]!.serialized).toContain(cardText);
					expect(recorder.requests[0]!.durableAtArrival(cardText)).toBe(true);
					model.releaseAll();
					await prompt;
					await session.waitForIdle();
					expect(storedProbes(manager)).toMatchObject([{ id: entry.entryId, content: cardText }]);
					await assertLiveAndRestartOrder(session, manager, [cardText]);
					expect(errors).toEqual([]);
				});
			}
		}

		const endings: ReadonlyArray<{
			name: string;
			end: (session: AgentSession) => unknown;
			startupError?: string;
		}> = [
			{ name: "the session is disposed", end: session => session.dispose() },
			{ name: "the user interrupts", end: session => session.abort({ reason: USER_INTERRUPT_LABEL }) },
			{ name: "/new replaces the journal", end: session => session.newSession() },
			{
				name: "the startup fails",
				end: () => {
					throw new Error("startup discovery failed");
				},
				startupError: "startup discovery failed",
			},
		];
		for (const { name: ending, end, startupError } of endings) {
			for (const { name, delivery } of sends) {
				it(`${name}: rejects durable and records no row when ${ending} before the hold opens`, async () => {
					const cardText = "row13-ended-card";
					const { extension, sent } = startupSender(cardText, delivery);
					let started: AgentSession | undefined;
					let firstJournal: string | undefined;
					const starting = startHarness({
						extension,
						afterStartupDiscovery: async session => {
							started = session;
							firstJournal = session.sessionManager.getSessionFile();
							await end(session);
						},
					});
					if (startupError) await expect(starting).rejects.toThrow(startupError);
					else (await starting).model.releaseAll();
					if (!started) throw new Error("Expected startup to reach discovery");
					const { receipt } = await sent;
					await started.extensionRunner?.sends.drain();
					await started.waitForIdle();

					if (!PLAIN_CONTROL) await expect(receipt.durable).rejects.toThrow();
					expect(JSON.stringify(started.messages)).not.toContain(cardText);
					expect(started.sessionManager.getEntries().filter(isProbe)).toEqual([]);
					for (const file of [firstJournal, started.sessionManager.getSessionFile()]) {
						if (file && fs.existsSync(file)) expect(fs.readFileSync(file, "utf8")).not.toContain(cardText);
					}
				});
			}
		}
	});

	// =========================================================================
	// Row 14: The session ends during the wait
	// =========================================================================
	describe("Row 14: a quit during the wait sends no request", () => {
		for (const stopPoint of STOP_POINTS) {
			it(`keeps the request back at ${stopPoint} while the shutdown handlers still run`, async () => {
				const shutdownEntered = Promise.withResolvers<void>();
				const finishShutdown = Promise.withResolvers<void>();
				const { session, manager, storage, recorder, send } = await startHarness({
					extension: pi => {
						pi.on("session_shutdown", async () => {
							shutdownEntered.resolve();
							await finishShutdown.promise;
						});
					},
				});
				cleanup.defer(() => finishShutdown.resolve());
				const cardText = `row14-quit-${stopPoint}`;
				const label = `Row 14 quit (${stopPoint})`;

				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
				await receipt.admitted;
				await awaitHoldBeforeRequest(hold, recorder, 0, label, "main");

				const file = manager.getSessionFile()!;
				const disposed = session.dispose();
				await shutdownEntered.promise;
				await expectStillHeld(recorder, 0, label, "main");
				await expect(receipt.durable).rejects.toThrow("disposed");

				finishShutdown.resolve();
				await disposed;
				expect(recorder.requests).toHaveLength(0);
				const resumed = await SessionManager.open(file, undefined, new FileSessionStorage());
				try {
					expect(orderedMarkers(resumed.buildSessionContext().messages, [cardText])).toEqual([cardText]);
					// The quit ended the turn as it ends any turn: the wait added no failure of its own.
					const last = resumed.getEntries().findLast(entry => entry.type === "message");
					expect(last).toMatchObject({ message: { role: "assistant", stopReason: "aborted" } });
				} finally {
					await resumed.close();
				}
			});
		}
	});

	// =========================================================================
	// Row 15: Requests and frames around a card that is not recorded yet
	// =========================================================================
	describe("Row 15: a card its turn has taken and not recorded", () => {
		it("lets the compaction that its own turn needs go out, and holds that turn's request", async () => {
			const { session, manager, storage, recorder, model, send } = await startHarness({
				settingsOverrides: {
					"compaction.enabled": true,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"compaction.asyncEnabled": false,
				},
				sideReplyText: "summary before the card's turn",
			});
			const cardText = "row15-taken-during-compaction";
			const first = session.prompt(`row15-seed-one ${"history ".repeat(2_000)}`);
			await model.arrived(0);
			model.reply(0);
			await first;
			const second = session.prompt(`row15-seed-two ${"history ".repeat(2_000)}`);
			await model.arrived(1);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), deliverAs: "nextTurn" });
			await receipt.admitted;
			model.reply(1);
			await second;
			await session.waitForIdle();
			cfgCompactionThresholdTokens.set(session.settings, 2_000);

			const hold = storage.holdAt("sync", cardText);
			const before = recorder.requests.length;
			const prompt = session.prompt("row15-prompt-that-takes-the-card");
			const summary = await recorder.nextRequest(before);
			expect(summary.surface).toBe("side");
			expect(summary.serialized).not.toContain(cardText);

			await awaitHoldBeforeRequest(hold, recorder, before, "Row 15 taken card", "main");
			await expectStillHeld(recorder, before, "Row 15 taken card", "main");
			hold.release();
			await model.arrived(2);
			await receipt.durable;
			assertNoUndurableExposure(recorder, cardText);
			model.reply(2, "row15-answer");
			await prompt;
			await session.waitForIdle();
			await assertLiveAndRestartOrder(session, manager, [cardText, "row15-answer"]);
		});

		const personCards: ReadonlyArray<{ name: string; customType: string }> = [
			{ name: "a type of its own", customType: CUSTOM_TYPE },
			// This type and attribution convert to the role `user`, the only one a live frame carries.
			{ name: "the skill-prompt type", customType: SKILL_PROMPT_MESSAGE_TYPE },
		];
		for (const { name, customType } of personCards) {
			it(`waits for the next request with a person's attribution and ${name}, and rides no live frame`, async () => {
				const claimed = Promise.withResolvers<string>();
				let calls = 0;
				const { session, manager, storage, recorder, model, send } = await startHarness({
					wrapStream: inner => (requestModel, context, streamOptions) => {
						const { liveSteering, signal } = streamOptions ?? {};
						if (calls++ === 0 && liveSteering && signal) {
							void liveSteering
								.wait(signal)
								.then(() => liveSteering.claim(signal))
								.then(claim => {
									claim?.markSent?.();
									claim?.accept();
									claimed.resolve(JSON.stringify(claim?.messages ?? []));
								})
								.catch(claimed.reject);
						}
						return inner(requestModel, context, streamOptions);
					},
				});
				const cardText = `row15-live-frame-${customType}`;
				const running = session.prompt("row15-streaming-turn");
				await model.arrived(0);
				const hold = storage.holdAt("sync", cardText);
				const receipt = send(
					{ ...makeCard(cardText), customType, attribution: "user" },
					{ binding: manager.getJournalBinding(), deliverAs: "steer", triggerTurn: true },
				);
				await receipt.admitted;
				expect(await claimed.promise).not.toContain(cardText);

				const before = recorder.requests.length;
				model.reply(0, "row15-first-answer");
				await awaitHoldBeforeRequest(hold, recorder, before, `Row 15 ${name}`, "main");
				await expectStillHeld(recorder, before, `Row 15 ${name}`, "main");
				hold.release();
				await model.arrived(1);
				await receipt.durable;
				assertNoUndurableExposure(recorder, cardText);
				model.reply(1, "row15-second-answer");
				await running;
				await session.waitForIdle();
				await assertLiveAndRestartOrder(session, manager, ["row15-first-answer", cardText, "row15-second-answer"]);
			});
		}
	});

	// =========================================================================
	// Row 16: What the person is told
	// =========================================================================
	describe("Row 16: a message taken back is no error to the person", () => {
		it("reports nothing when Esc takes back queued cards, shown or hidden, and names the withdrawal to the sender", async () => {
			const { session, manager, model, send, errors } = await startHarness();
			const running = session.prompt("row16-running-turn");
			await model.arrived(0);
			const binding = manager.getJournalBinding();
			const receipts = [true, false].map(display =>
				send(
					{ ...makeCard(`row16-card-${display}`), display },
					{ binding, deliverAs: "followUp", triggerTurn: true },
				),
			);
			await Promise.all(receipts.map(receipt => receipt.admitted));

			// The interactive Esc: it clears the queue into the editor, then aborts.
			session.clearQueue({ forInterrupt: true });
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			model.releaseAll();
			await running;
			await session.waitForIdle();
			expect(errors).toEqual([]);
			if (PLAIN_CONTROL) return;
			for (const receipt of receipts) {
				await expect(receipt.durable).rejects.toMatchObject({ name: "MessageWithdrawnError" });
			}
		});
	});

	// =========================================================================
	// Row 17: Idle asides, and a wake that carries the card
	// =========================================================================
	describe("Row 17: an aside that starts a turn of its own", () => {
		for (const stopPoint of STOP_POINTS) {
			it(`holds the turn of an idle aside at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send, errors } = await startHarness();
				const cardText = `row17-idle-aside-${stopPoint}`;
				const label = `Row 17 idle aside (${stopPoint})`;
				const hold = storage.holdAt(stopPoint, cardText);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					deliverAs: "aside",
					triggerTurn: true,
				});
				await awaitHoldBeforeRequest(hold, recorder, 0, label, "main");
				await expectStillHeld(recorder, 0, label, "main");
				hold.release();
				await model.arrived(0);
				await receipt.durable;
				assertNoUndurableExposure(recorder, cardText);
				model.reply(0, "row17-aside-reply");
				await session.waitForIdle();
				await assertLiveAndRestartOrder(session, manager, [cardText, "row17-aside-reply"]);
				expect(errors).toEqual([]);
			});

			it(`holds a wake that carries the card at ${stopPoint}`, async () => {
				const { session, manager, storage, recorder, model, send, errors } = await startHarness();
				const cardText = `row17-wake-${stopPoint}`;
				const label = `Row 17 wake (${stopPoint})`;
				// A run that ends on a provider error polls no asides, so the card is left for a wake.
				const failing = session.prompt("row17-failing-turn");
				await model.arrived(0);
				const receipt = send(makeCard(cardText), {
					binding: manager.getJournalBinding(),
					deliverAs: "aside",
					triggerTurn: true,
				});
				await receipt.admitted;
				const hold = storage.holdAt(stopPoint, cardText);
				const before = recorder.requests.length;
				model.replyError(0, "400 invalid_request_error");
				await awaitHoldBeforeRequest(hold, recorder, before, label, "main");
				await expectStillHeld(recorder, before, label, "main");
				hold.release();
				await model.arrived(1);
				await receipt.durable;
				assertNoUndurableExposure(recorder, cardText);
				model.reply(1, "row17-wake-reply");
				await failing;
				await session.waitForIdle();
				await assertLiveAndRestartOrder(session, manager, [cardText, "row17-wake-reply"]);
				expect(errors).toEqual([]);
			});
		}
	});

	// =========================================================================
	// Row 18: An event while the card's turn is being prepared
	// =========================================================================
	describe("Row 18: Esc, /compact and a quit while the card's turn is being prepared", () => {
		it("Esc: the card stays without a turn, its row is confirmed, and the next request waits for it", async () => {
			const preparation = heldPreparation();
			const harness = await startHarness({ extension: preparation.extension });
			const { session, manager, storage, recorder, model, send } = harness;
			const cardText = "row18-esc-card";
			await seed(harness, "row18-esc-seed");
			preparation.arm();
			const hold = storage.holdAt("sync", cardText);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			await preparation.entered;

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.waitForIdle();
			const before = recorder.requests.length;
			const next = session.prompt("row18-esc-next");
			await awaitHoldBeforeRequest(hold, recorder, before, "Row 18 Esc", "main");
			await expectStillHeld(recorder, before, "Row 18 Esc", "main");
			hold.release();
			await model.arrived(1);
			model.reply(1, "row18-esc-answer");
			await next;
			await session.waitForIdle();
			assertNoUndurableExposure(recorder, cardText);
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
			await assertLiveAndRestartOrder(session, manager, [cardText, "row18-esc-next", "row18-esc-answer"]);
		});

		it("/compact: the card that the base discards rejects its receipt", async () => {
			const preparation = heldPreparation();
			const { session, manager, recorder, model, send } = await startHarness({
				extension: preparation.extension,
				settingsOverrides: {
					"compaction.enabled": true,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
				},
				sideReplyText: "row18-compaction-summary",
			});
			const cardText = "row18-compact-card";
			model.releaseAll();
			await session.prompt("row18-compact-seed-one");
			await session.prompt("row18-compact-seed-two");
			preparation.arm();
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			await preparation.entered;

			await session.compact();
			await session.waitForIdle();
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "rejected");
			for (const request of recorder.requests) expect(request.serialized).not.toContain(cardText);
			await assertAbsentLiveAndRestart(session, manager, cardText);
		});

		it("a quit: the receipt says what the journal holds, and no request carries an undurable card", async () => {
			const preparation = heldPreparation();
			const harness = await startHarness({ extension: preparation.extension });
			const { session, manager, recorder, model, send } = harness;
			const cardText = "row18-quit-card";
			await seed(harness, "row18-quit-seed");
			const file = manager.getSessionFile();
			preparation.arm();
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			await preparation.entered;

			const disposed = session.dispose();
			preparation.open();
			await receipt.durable.catch(() => {});
			// The quit ends the turn that was being prepared before that turn sends a request: it does not wait for the
			// model's answer.
			model.releaseAll();
			await disposed;
			await expectOneEnd(receipt, [file], cardText, "either");
			assertNoUndurableExposure(recorder, cardText);
		});

		it("a quit that ends before the preparation does: the receipt rejects with it, and the card goes nowhere", async () => {
			const preparation = heldPreparation();
			const harness = await startHarness({ extension: preparation.extension });
			const { session, manager, recorder, model, send } = harness;
			const cardText = "row18-quit-first-card";
			await seed(harness, "row18-quit-first-seed");
			const file = manager.getSessionFile();
			preparation.arm();
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			await preparation.entered;

			await session.dispose();
			expect(Bun.peek.status(receipt.durable)).toBe("rejected");
			model.releaseAll();
			preparation.open();
			await session.waitForIdle();
			await expect(receipt.durable).rejects.toBeInstanceOf(MessageWithdrawnError);
			await expectOneEnd(receipt, [file], cardText, "rejected");
			for (const request of recorder.requests) expect(request.serialized).not.toContain(cardText);
		});

		it("a quit while the store does not confirm the row: the receipt rejects with it, not at the store's deadline", async () => {
			const preparation = heldPreparation();
			const entered = Promise.withResolvers<void>();
			const shutdown = Promise.withResolvers<void>();
			cleanup.defer(() => shutdown.resolve());
			const harness = await startHarness({
				extension: pi => {
					void preparation.extension(pi);
					pi.on("session_shutdown", async () => {
						entered.resolve();
						await shutdown.promise;
					});
				},
			});
			const { session, manager, storage, recorder, send } = harness;
			const cardText = "row18-quit-stalled-card";
			await seed(harness, "row18-quit-stalled-seed");
			const file = manager.getSessionFile();
			preparation.arm();
			const hold = storage.holdAt("sync", cardText);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			await preparation.entered;

			// The row is written after the quit began and before it stops the turn.
			const disposed = session.dispose();
			await entered.promise;
			preparation.open();
			await hold.entered;
			shutdown.resolve();
			await disposed;
			expect(Bun.peek.status(receipt.durable)).toBe("rejected");
			// Its row is there: a sender that took the card for withdrawn would send it twice.
			await expect(receipt.durable).rejects.not.toBeInstanceOf(MessageWithdrawnError);
			expect(storedCopies([file], cardText)).toBe(1);
			for (const request of recorder.requests) expect(request.serialized).not.toContain(cardText);
		});
	});

	// =========================================================================
	// Row 19: A conflict that moves the session while the card is on its way
	// =========================================================================
	describe("Row 19: a card that lands in a sibling journal shows once, in order", () => {
		/** Sends the card again as soon as its receipt rejects, unless its row is there: what a sender with a store does. */
		async function resendUnlessShown(
			{ manager, send }: BarrierHarness,
			receipt: MessageReceipt,
			cardText: string,
		): Promise<{ shown: number } | "resolved"> {
			try {
				await receipt.durable;
				return "resolved";
			} catch {
				const shown = manager
					.getEntries()
					.filter(entry => entry.type === "custom_message" && entry.content === cardText).length;
				if (shown === 0) send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
				return { shown };
			}
		}

		/** From the held sync of the sibling's copy to the end of the turn that carries the card. */
		async function finishInSibling(
			harness: BarrierHarness,
			hold: StoreHold,
			resent: Promise<{ shown: number } | "resolved">,
			turn: { index: number; label: string; markers: readonly string[] },
		): Promise<void> {
			const { session, manager, recorder, model } = harness;
			await awaitHoldBeforeRequest(hold, recorder, turn.index, turn.label, "main");
			await expectStillHeld(recorder, turn.index, turn.label, "main");
			hold.release();
			expect(await resent).toEqual({ shown: 1 });
			await model.arrived(turn.index);
			model.reply(turn.index, turn.markers.at(-1));
			await session.waitForIdle();
			expect(recorder.requests[turn.index]!.serialized).toContain(turn.markers.at(-2)!);
			await assertLiveAndRestartOrder(session, manager, turn.markers);
		}

		it("when the card's own append finds the conflict", async () => {
			const harness = await startHarness();
			const { manager, storage, recorder, send } = harness;
			const cardText = "row19-own-append";
			await seed(harness, "row19-own-seed");
			const binding = manager.getJournalBinding();
			const oldFile = await takeOverFile(manager);
			const hold = storage.holdAt("sync", cardText);
			const receipt = send(makeCard(cardText), { binding, triggerTurn: true });
			await finishInSibling(harness, hold, resendUnlessShown(harness, receipt, cardText), {
				index: 1,
				label: "Row 19 own append",
				markers: ["row19-own-seed-reply", cardText, "row19-own-answer"],
			});
			assertNoUndurableExposure(recorder, cardText);
			expect(manager.getSessionFile()).not.toBe(oldFile);
		});

		it("when the conflict comes while its turn is being prepared", async () => {
			const preparation = heldPreparation();
			const harness = await startHarness({ extension: preparation.extension });
			const { manager, storage, recorder, send } = harness;
			const cardText = "row19-prepared-card";
			await seed(harness, "row19-preparation-seed");
			preparation.arm();
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			await preparation.entered;
			const resent = resendUnlessShown(harness, receipt, cardText);
			await moveToSibling(manager);
			const hold = storage.holdAt("sync", cardText);
			preparation.open();
			await finishInSibling(harness, hold, resent, {
				index: 1,
				label: "Row 19 preparation",
				markers: ["row19-preparation-seed-reply", cardText, "row19-preparation-answer"],
			});
			assertNoUndurableExposure(recorder, cardText);
		});

		it("when the conflict comes between a take and its run", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model, send } = harness;
			const cardText = "row19-card-of-a-take";
			const first = session.prompt("row19-taken-first");
			await model.arrived(0);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), deliverAs: "nextTurn" });
			await receipt.admitted;
			model.reply(0, "row19-taken-first-reply");
			await first;
			await session.waitForIdle();

			const taken = Promise.withResolvers<void>();
			const run = Promise.withResolvers<void>();
			cleanup.defer(() => run.resolve());
			vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async () => {
				taken.resolve();
				await run.promise;
			});
			const prompt = session.prompt("row19-taken-prompt");
			await taken.promise;
			const resent = resendUnlessShown(harness, receipt, cardText);
			await moveToSibling(manager);
			const hold = storage.holdAt("sync", cardText);
			run.resolve();
			await finishInSibling(harness, hold, resent, {
				index: 1,
				label: "Row 19 taken",
				markers: ["row19-taken-first-reply", "row19-taken-prompt", cardText, "row19-taken-answer"],
			});
			await prompt;
			assertNoUndurableExposure(recorder, cardText);
		});

		it("when the conflict comes while a wake has parked it", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model, send } = harness;
			const cardText = "row19-card-behind-a-wake";
			const first = session.prompt("row19-parked-first");
			await model.arrived(0);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), deliverAs: "followUp" });
			await receipt.admitted;
			await session.abort({ reason: USER_INTERRUPT_LABEL, preserveCompaction: true });
			await first;
			await session.waitForIdle();
			const wake = session.deliverIrcMessage({
				id: "row19-wake",
				from: "peer",
				to: "self",
				body: "row19-wake-body",
				ts: Date.now(),
			} as IrcMessage);
			await model.arrived(1);
			const resent = resendUnlessShown(harness, receipt, cardText);
			await moveToSibling(manager);
			model.reply(1, "row19-wake-reply");
			await wake;
			await session.waitForIdle();

			const prompt = session.prompt("row19-parked-prompt");
			await model.arrived(2);
			const hold = storage.holdAt("sync", cardText);
			model.reply(2, "row19-parked-reply");
			await finishInSibling(harness, hold, resent, {
				index: 3,
				label: "Row 19 parked",
				markers: ["row19-wake-reply", "row19-parked-prompt", "row19-parked-reply", cardText, "row19-parked-answer"],
			});
			await prompt;
			assertNoUndurableExposure(recorder, cardText);
		});
	});

	// =========================================================================
	// Row 20: Paths on which the base drops a card without a word
	// =========================================================================
	describe("Row 20: each receipt settles, and the card is recorded or rejected", () => {
		/** A card that waits for the next prompt of an idle session. */
		async function queuedForNextTurn(
			{ session, manager, model, send }: BarrierHarness,
			cardText: string,
		): Promise<MessageReceipt> {
			const first = session.prompt("row20-first-prompt");
			await model.arrived(0);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), deliverAs: "nextTurn" });
			await receipt.admitted;
			model.reply(0, "row20-first-reply");
			await first;
			await session.waitForIdle();
			return receipt;
		}

		it("a context reset that empties the queue", async () => {
			const harness = await startHarness();
			const { session, manager } = harness;
			const receipt = await queuedForNextTurn(harness, "row20-reset");
			expect(await session.resetSessionContext()).toBeDefined();
			await expectOneEnd(receipt, [manager.getSessionFile()], "row20-reset", "rejected");
		});

		it("a branch that empties the queue before the journal changes", async () => {
			const harness = await startHarness();
			const { session, manager } = harness;
			const receipt = await queuedForNextTurn(harness, "row20-branch");
			const file = manager.getSessionFile();
			const prompt = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
			if (!prompt) throw new Error("Expected the first prompt's entry");
			expect((await session.branch(prompt.id)).cancelled).toBe(false);
			await expectOneEnd(receipt, [file, manager.getSessionFile()], "row20-branch", "rejected");
		});

		it("/new while the card's turn is being prepared", async () => {
			const preparation = heldPreparation();
			const harness = await startHarness({ extension: preparation.extension });
			const { session, manager, send } = harness;
			await seed(harness, "row20-new-seed");
			const file = manager.getSessionFile();
			preparation.arm();
			const receipt = send(makeCard("row20-new"), { binding: manager.getJournalBinding(), triggerTurn: true });
			await preparation.entered;
			expect(await session.newSession()).toBe(true);
			await session.waitForIdle();
			await expectOneEnd(receipt, [file, manager.getSessionFile()], "row20-new", "rejected");
		});

		it("/new leaves an unconfirmed row behind, and a hook of the new session can ask the model at once", async () => {
			let asked: Promise<unknown> | undefined;
			const harness: BarrierHarness = await startHarness({
				extension: pi => {
					pi.on("session_switch", async () => {
						asked = harness.session.runEphemeralTurn({ promptText: "row20-question-of-the-hook" });
						await asked;
					});
				},
			});
			const { session, manager, storage, recorder, send } = harness;
			const cardText = "row20-left-behind";
			storage.holdAt("sync", cardText);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
			await receipt.admitted;
			expect(await session.newSession()).toBe(true);
			await asked;
			expect(recorder.countSince(0, "side")).toBe(1);
			expect(recorder.requests[0]!.serialized).not.toContain(cardText);
			if (!PLAIN_CONTROL) await expect(receipt.durable).rejects.toThrow();
		});

		const departures: ReadonlyArray<{ name: string; leave: (harness: BarrierHarness) => Promise<unknown> }> = [
			{ name: "/new", leave: ({ session }) => session.newSession() },
			{
				name: "a resume",
				leave: async ({ session }) => session.switchSession(await journalBeside()),
			},
			{
				name: "a branch",
				leave: ({ session, manager }) =>
					session.branch(
						manager.getEntries().findLast(entry => entry.type === "message" && entry.message.role === "user")!.id,
					),
			},
		];

		/** A session of two turns, and a card behind them whose row the store does not confirm. */
		async function unconfirmedRow(harness: BarrierHarness, cardText: string): Promise<MessageReceipt> {
			const { session, manager, storage, model, send } = harness;
			await seed(harness, "row20-left-seed");
			const second = session.prompt("row20-left-second");
			await model.arrived(1);
			model.reply(1, "row20-left-second-reply");
			await second;
			await session.waitForIdle();
			storage.holdAt("sync", cardText);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
			await receipt.admitted;
			return receipt;
		}

		for (const { name, leave } of departures) {
			it(`${name} ends a side question that waits with the words of a row it leaves behind`, async () => {
				const harness = await startHarness();
				const { session, recorder } = harness;
				const cardText = "row20-words-in-a-question";
				const receipt = await unconfirmedRow(harness, cardText);
				const question = session.runEphemeralTurn({ promptText: "row20-question" }).then(
					() => "sent",
					() => "ended",
				);
				await expectStillHeld(recorder, 2, `Row 20 ${name}`, "side");
				await leave(harness);
				expect(await question).toBe("ended");
				assertNoUndurableExposure(recorder, cardText);
				await expect(receipt.durable).rejects.toThrow();
			});
		}

		for (const { name, leave } of departures.slice(1)) {
			it(`${name} sends no undurable words for a hook that asks before the live context is replaced`, async () => {
				testSetExtensionHandlerTimeoutMs(200);
				cleanup.defer(() => testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS));
				let asked: Promise<unknown> | undefined;
				const askInHook = async (): Promise<void> => {
					asked = harness.session
						.runEphemeralTurn({ promptText: "row20-question-of-the-hook" })
						.catch(() => undefined);
					await asked;
				};
				const harness: BarrierHarness = await startHarness({
					extension: pi => {
						pi.on("session_switch", askInHook);
						pi.on("session_branch", askInHook);
					},
				});
				const { session, recorder } = harness;
				const cardText = "row20-words-in-a-hook";
				await unconfirmedRow(harness, cardText);
				await leave(harness);
				expect(asked).toBeDefined();
				await asked;
				assertNoUndurableExposure(recorder, cardText);
				expect(JSON.stringify(session.messages)).not.toContain(cardText);
			});
		}

		for (const { name, leave } of departures.slice(1)) {
			it(`${name} leaves an unconfirmed row behind, and a turn that starts before it ends is answered`, async () => {
				const harness = await startHarness();
				const { session, recorder, model } = harness;
				const cardText = "row20-behind-a-new-turn";
				const receipt = await unconfirmedRow(harness, cardText);
				let mail: Promise<boolean> | undefined;
				session.setSessionSwitchReconciler(async () => {
					mail = session.sendCustomMessage(makeCard("row20-mail"), { triggerTurn: true });
					mail.catch(() => {});
					await flush(60);
				});
				await leave(harness);
				expect(mail).toBeDefined();
				await flush(60);
				expect(recorder.countSince(2, "main")).toBe(1);
				model.reply(2, "row20-mail-reply");
				await mail;
				await session.waitForIdle();
				expect(recorder.requests[2]!.serialized).toContain("row20-mail");
				expect(recorder.requests[2]!.serialized).not.toContain(cardText);
				if (!PLAIN_CONTROL) await expect(receipt.durable).rejects.toThrow();
				expect(orderedMarkers(session.messages, ["row20-mail-reply"])).toEqual(["row20-mail-reply"]);
			});
		}

		const kept: ReadonlyArray<{ name: string; first: (session: AgentSession) => Promise<unknown> }> = [
			{ name: "a branch that keeps the conversation", first: async () => {} },
			{ name: "a reload, then a branch that keeps the conversation,", first: session => session.reload() },
		];
		for (const { name, first } of kept) {
			it(`${name} gives the row it leaves behind to the new journal, once`, async () => {
				const harness = await startHarness({
					extension: pi => {
						pi.on("session_before_branch", () => ({ skipConversationRestore: true }));
					},
				});
				const { session, manager, storage, recorder, model } = harness;
				const cardText = "row20-kept-conversation";
				const receipt = await unconfirmedRow(harness, cardText);
				const file = manager.getSessionFile();
				await first(session);
				await departures[2]!.leave(harness);
				expect(manager.getSessionFile()).not.toBe(file);
				expect(storedCopies([manager.getSessionFile()], cardText)).toBe(1);
				if (!PLAIN_CONTROL) await expect(receipt.durable).rejects.toThrow();

				const next = session.prompt("row20-kept-prompt");
				await expectStillHeld(recorder, 2, "Row 20 kept conversation", "main");
				storage.resume();
				await model.arrived(2);
				model.reply(2, "row20-kept-reply");
				await next;
				await session.waitForIdle();
				assertNoUndurableExposure(recorder, cardText);
				await assertLiveAndRestartOrder(session, manager, [cardText, "row20-kept-prompt", "row20-kept-reply"]);
			});
		}

		it("a question that waits while its card's row is written again goes out once that row is durable", async () => {
			const harness = await startHarness({
				extension: pi => {
					pi.on("session_before_branch", () => ({ skipConversationRestore: true }));
				},
			});
			const { session, storage, recorder } = harness;
			const cardText = "row20-question-across-a-kept-branch";
			await unconfirmedRow(harness, cardText);
			const question = session.runEphemeralTurn({ promptText: "row20-waiting-question" });
			await expectStillHeld(recorder, 2, "Row 20 question across a kept branch", "side");
			await departures[2]!.leave(harness);
			await expectStillHeld(recorder, 2, "Row 20 question across a kept branch", "side");
			storage.resume();
			await question;
			expect(recorder.requests.at(-1)!.serialized).toContain(cardText);
			assertNoUndurableExposure(recorder, cardText);
		});

		it("a resume of the session that was left goes on with the row that was unconfirmed there", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model } = harness;
			const cardText = "row20-resumed-later";
			const receipt = await unconfirmedRow(harness, cardText);
			const file = manager.getSessionFile()!;
			await session.newSession();
			if (!PLAIN_CONTROL) await expect(receipt.durable).rejects.toThrow();
			storage.resume();
			expect(await session.switchSession(file, { model: session.model })).toBe(true);
			model.releaseAll();
			await session.prompt("row20-resumed-prompt");
			await session.waitForIdle();
			expect(recorder.requests.at(-1)!.serialized).toContain("row20-resumed-prompt");
			await assertLiveAndRestartOrder(session, manager, [cardText, "row20-resumed-prompt"]);
		});

		it("a resume of the session that was left, in the same outage, holds the next request until the row is durable", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model } = harness;
			const cardText = "row20-resumed-in-the-outage";
			const receipt = await unconfirmedRow(harness, cardText);
			const file = manager.getSessionFile()!;
			await session.newSession();
			if (!PLAIN_CONTROL) await expect(receipt.durable).rejects.toThrow();
			expect(await session.switchSession(file, { model: session.model })).toBe(true);
			const next = session.prompt("row20-outage-prompt");
			await expectStillHeld(recorder, 2, "Row 20 resume in the outage", "main");
			storage.resume();
			await model.arrived(2);
			model.reply(2, "row20-outage-reply");
			await next;
			await session.waitForIdle();
			expect(recorder.requests[2]!.serialized).toContain(cardText);
			assertNoUndurableExposure(recorder, cardText);
			await assertLiveAndRestartOrder(session, manager, [cardText, "row20-outage-prompt", "row20-outage-reply"]);
		});

		/** Each holds after it has copied the conversation: a compaction in its hook, the others where they convert the copy. */
		const copies: ReadonlyArray<{
			name: string;
			ask: (session: AgentSession) => Promise<unknown>;
			holdsInHook?: boolean;
		}> = [
			{ name: "a side question", ask: session => session.runEphemeralTurn({ promptText: "row20-copied-question" }) },
			{ name: "a handoff", ask: session => session.compact("carry on", { mode: "handoff" }) },
			{ name: "a compaction", ask: session => session.compact(), holdsInHook: true },
		];
		for (const { name, ask, holdsInHook } of copies) {
			it(`${name} copied before a branch sends no words of the row that the branch leaves behind`, async () => {
				const copied = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				cleanup.defer(() => proceed.resolve());
				const holdCopy = async (): Promise<void> => {
					copied.resolve();
					await proceed.promise;
				};
				const harness = await startHarness({
					extension: pi => {
						if (holdsInHook) pi.on("session_before_compact", holdCopy);
					},
					settingsOverrides: {
						"compaction.enabled": true,
						"compaction.methodOrder": ["soft"],
						"compaction.keepRecentTokens": 1,
					},
				});
				const { session, recorder } = harness;
				const cardText = "row20-copied-words";
				await unconfirmedRow(harness, cardText);
				// The newest message stays out of a compaction's summary: this one keeps the card in it.
				await session.sendCustomMessage(makeCard(`row20-kept ${"tail ".repeat(200)}`));
				const convert = session.convertMessagesToLlm.bind(session);
				vi.spyOn(session, "convertMessagesToLlm").mockImplementation(async (...args) => {
					const converted = await convert(...args);
					await holdCopy();
					return converted;
				});
				const asked = ask(session).catch(() => undefined);
				await copied.promise;
				await departures[2]!.leave(harness);
				proceed.resolve();
				await asked;
				assertNoUndurableExposure(recorder, cardText);
			});
		}

		it("/new while the loop holds the card", async () => {
			const { session, manager, recorder, model, send } = await startHarness();
			const cardText = "row20-new-in-loop";
			const running = session.prompt("row20-loop-prompt");
			await model.arrived(0);
			const file = manager.getSessionFile();
			const receipt = send(makeCard(cardText), {
				binding: manager.getJournalBinding(),
				deliverAs: "steer",
				triggerTurn: true,
			});
			await receipt.admitted;
			const held = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			cleanup.defer(() => proceed.resolve());
			cleanup.defer(
				session.agent.addBeforeModelCallHook(async (_signal, context) => {
					if (!JSON.stringify(context.messages).includes(cardText)) return;
					held.resolve();
					await proceed.promise;
				}),
			);
			model.reply(0, "row20-loop-reply");
			await held.promise;
			const replaced = session.newSession();
			proceed.resolve();
			expect(await replaced).toBe(true);
			await running;
			await session.waitForIdle();
			await expectOneEnd(receipt, [file, manager.getSessionFile()], cardText, "rejected");
			for (const request of recorder.requests) expect(request.serialized).not.toContain(cardText);
		});

		it("a deadline that ends the run with the aside it has just drained", async () => {
			const deadline = Date.now() + 3_600_000;
			const { session, manager, model, send } = await startHarness({ deadline });
			const cardText = "row20-deadline";
			const running = session.prompt("row20-deadline-prompt");
			await model.arrived(0);
			const receipt = send(makeCard(cardText), {
				binding: manager.getJournalBinding(),
				deliverAs: "aside",
				triggerTurn: true,
			});
			await receipt.admitted;
			// The deadline passes between the poll that takes the aside and the turn that would record it.
			const drainPending = IrcBridge.prototype.drainPending;
			vi.spyOn(IrcBridge.prototype, "drainPending").mockImplementation(function (this: IrcBridge, options) {
				const records = drainPending.call(this, options);
				if (records.length > 0) vi.spyOn(Date, "now").mockReturnValue(deadline + 1);
				return records;
			});
			model.reply(0, "row20-deadline-reply");
			await running;
			await session.waitForIdle();
			vi.restoreAllMocks();
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "rejected");
		});
	});

	// =========================================================================
	// Row 21: Summaries that carry the card
	// =========================================================================
	describe("Row 21: a compaction and a handoff whose own request carries the card", () => {
		const summaries: ReadonlyArray<{ name: string; summarize: (session: AgentSession) => Promise<unknown> }> = [
			{ name: "a compaction", summarize: session => session.compact() },
			{ name: "a handoff", summarize: session => session.compact("carry on", { mode: "handoff" }) },
		];
		for (const { name, summarize } of summaries) {
			it(`${name} sends the card's words only once its row is durable`, async () => {
				const { session, manager, storage, recorder, model, send } = await startHarness({
					settingsOverrides: {
						"compaction.enabled": true,
						"compaction.methodOrder": ["soft"],
						"compaction.keepRecentTokens": 1,
					},
					sideReplyText: "## Goal\nrow21-summary",
				});
				const cardText = `row21-${name}`;
				model.releaseAll();
				await session.prompt("row21-seed-one");
				await session.prompt("row21-seed-two");
				const hold = storage.holdAt("sync", cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;
				// The newest message stays out of a compaction's summary: this one keeps the card in it.
				await session.sendCustomMessage(makeCard(`row21-kept ${"tail ".repeat(200)}`));

				const before = recorder.requests.length;
				const summarized = summarize(session);
				await awaitHoldBeforeRequest(hold, recorder, before, `Row 21 ${name}`, "side");
				await expectStillHeld(recorder, before, `Row 21 ${name}`, "side");
				hold.release();
				await receipt.durable;
				await summarized;
				const carrying = recorder.requests.slice(before).filter(request => request.serialized.includes(cardText));
				expect(carrying.length).toBeGreaterThan(0);
				assertNoUndurableExposure(recorder, cardText);
			});
		}
	});

	// =========================================================================
	// Row 22: An abort between the live context and the journal
	// =========================================================================
	describe("Row 22: words that an interrupted turn leaves in the live context get their row", () => {
		/** A card whose words the live context carries while the write of the message before it is held. */
		async function emittedAndUnwritten(
			{ session, manager, model, send }: BarrierHarness,
			cardText: string,
		): Promise<{ receipt: MessageReceipt; running: Promise<unknown>; write: () => void }> {
			const running = session.prompt("row22-first-prompt");
			await model.arrived(0);
			const receipt = send(makeCard(cardText), {
				binding: manager.getJournalBinding(),
				deliverAs: "steer",
				triggerTurn: true,
			});
			await receipt.admitted;
			const history = Promise.withResolvers<void>();
			cleanup.defer(() => history.resolve());
			const withHistory = manager.withHistory.bind(manager);
			vi.spyOn(manager, "withHistory").mockImplementation(async read => {
				await history.promise;
				return withHistory(read);
			});
			model.reply(0, "row22-first-reply");
			await until(() => JSON.stringify(session.messages).includes(cardText), "the card in the live context");
			expect(storedCopies([manager.getSessionFile()], cardText)).toBe(0);
			return { receipt, running, write: () => history.resolve() };
		}

		it("Esc between the two", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model } = harness;
			const cardText = "row22-esc-card";
			const { receipt, running, write } = await emittedAndUnwritten(harness, cardText);
			const hold = storage.holdAt("sync", cardText);
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			write();
			await aborted;
			await running;
			await session.waitForIdle();

			const before = recorder.requests.length;
			const next = session.prompt("row22-next-prompt");
			await awaitHoldBeforeRequest(hold, recorder, before, "Row 22 Esc", "main");
			await expectStillHeld(recorder, before, "Row 22 Esc", "main");
			hold.release();
			await model.arrived(1);
			model.reply(1, "row22-next-reply");
			await next;
			await session.waitForIdle();
			assertNoUndurableExposure(recorder, cardText);
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
			await assertLiveAndRestartOrder(session, manager, [cardText, "row22-next-prompt", "row22-next-reply"]);
		});

		it("a resume that is rolled back", async () => {
			const harness = await startHarness();
			const { session, manager, model } = harness;
			const cardText = "row22-rollback-card";
			const { receipt, running, write } = await emittedAndUnwritten(harness, cardText);
			const resumed = session.switchSession(await journalElsewhere());
			write();
			expect(await resumed).toBe(false);
			await running;
			await session.waitForIdle();
			model.releaseAll();
			await session.prompt("row22-rollback-prompt");
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
			await assertLiveAndRestartOrder(session, manager, [cardText, "row22-rollback-prompt"]);
		});

		it("a resume that leaves them behind, and a turn that starts before it ends is answered", async () => {
			const harness = await startHarness();
			const { session, manager, recorder, model } = harness;
			const cardText = "row22-left-card";
			const { receipt, running, write } = await emittedAndUnwritten(harness, cardText);
			const file = manager.getSessionFile();
			let mail: Promise<boolean> | undefined;
			session.setSessionSwitchReconciler(async () => {
				mail = session.sendCustomMessage(makeCard("row22-mail"), { triggerTurn: true });
				mail.catch(() => {});
				await flush(60);
			});
			const resumed = session.switchSession(await journalBeside());
			write();
			expect(await resumed).toBe(true);
			await running;
			await flush(60);
			expect(recorder.countSince(1, "main")).toBe(1);
			model.reply(1, "row22-mail-reply");
			await mail;
			await session.waitForIdle();
			expect(recorder.requests[1]!.serialized).not.toContain(cardText);
			await expectOneEnd(receipt, [file, manager.getSessionFile()], cardText, "rejected");
		});
	});

	// =========================================================================
	// Row 23: A reload that leaves the card's row unread
	// =========================================================================
	describe("Row 23: a row before the cut of the newest compaction", () => {
		it("still holds the next request after a reload that read the journal only from that cut on", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model, send } = harness;
			const cardText = "row23-card";
			await seed(harness, "row23-seed");
			const hold = storage.holdAt("sync", cardText);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
			await receipt.admitted;
			// The reload reads a journal from its end only when that leaves out at least half of it.
			for (let i = 0; i < 3; i++) {
				manager.appendMessage({ role: "user", content: "x".repeat(600 * 1024), timestamp: Date.now() });
			}
			const kept = manager.appendMessage({ role: "user", content: "row23-kept", timestamp: Date.now() });
			manager.appendCompaction(`a summary with the words of ${cardText}`, undefined, kept, 1000);
			expect(await session.switchSession(manager.getSessionFile()!)).toBe(true);
			expect(manager.isHistoryLoaded()).toBe(false);

			const before = recorder.requests.length;
			const next = session.prompt("row23-next-prompt");
			await awaitHoldBeforeRequest(hold, recorder, before, "Row 23", "main");
			await expectStillHeld(recorder, before, "Row 23", "main");
			hold.release();
			await model.arrived(1);
			model.reply(1, "row23-next-reply");
			await next;
			await session.waitForIdle();
			assertNoUndurableExposure(recorder, cardText);
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
		});
	});

	// =========================================================================
	// Row 24: An event between the claim of a run and its first request
	// =========================================================================
	describe("Row 24: /compact and a rolled-back resume after a run has claimed the card", () => {
		/** The card's own run, held right before its request until an event aborts it. */
		async function claimedRun({ session, manager, send }: BarrierHarness, cardText: string): Promise<MessageReceipt> {
			const claimed = Promise.withResolvers<void>();
			const unhook = session.agent.addBeforeModelCallHook(async signal => {
				unhook();
				const aborted = Promise.withResolvers<void>();
				signal!.addEventListener("abort", () => aborted.resolve(), { once: true });
				claimed.resolve();
				await aborted.promise;
			});
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			await claimed.promise;
			return receipt;
		}

		const events: ReadonlyArray<{ name: string; happen: (session: AgentSession) => Promise<unknown> }> = [
			{
				name: "/compact with nothing to compact",
				happen: async session => {
					await expect(session.compact()).rejects.toThrow("Nothing to compact");
				},
			},
			{
				name: "a resume that is rolled back",
				happen: async session => expect(await session.switchSession(await journalElsewhere())).toBe(false),
			},
		];
		for (const { name, happen } of events) {
			it(`${name}: the card is rejected and no later request carries it`, async () => {
				const harness = await startHarness();
				const { session, manager, recorder, model } = harness;
				const cardText = "row24-claimed-card";
				await seed(harness, "row24-seed");
				const receipt = await claimedRun(harness, cardText);
				model.releaseAll();
				await happen(session);
				await session.waitForIdle();
				await session.prompt("row24-next-prompt");
				await session.waitForIdle();
				expect(recorder.requests.at(-1)!.serialized).toContain("row24-next-prompt");
				for (const request of recorder.requests) expect(request.serialized).not.toContain(cardText);
				await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "rejected");
				await assertAbsentLiveAndRestart(session, manager, cardText);
			});
		}
	});

	// =========================================================================
	// Row 25: An event while a turn stands in the wait
	// =========================================================================
	describe("Row 25: /compact, a model switch and a tree move while the card's turn waits for its row", () => {
		const events: ReadonlyArray<{ name: string; happen: (harness: BarrierHarness) => Promise<unknown> }> = [
			{ name: "/compact", happen: ({ session }) => session.compact() },
			{
				name: "a model switch",
				happen: ({ session }) => session.setModel(getBundledModel("anthropic", "claude-haiku-4-5")!),
			},
			{
				name: "a tree move",
				happen: ({ session, manager }) => {
					const reply = manager
						.getEntries()
						.find(entry => entry.type === "message" && entry.message.role === "assistant");
					return session.navigateTree(reply!.id, { summarize: false });
				},
			},
		];
		for (const { name, happen } of events) {
			it(`${name} sends nothing before the row is durable, and the session goes on after it`, async () => {
				const harness = await startHarness({
					settingsOverrides: {
						"compaction.enabled": true,
						"compaction.methodOrder": ["soft"],
						"compaction.keepRecentTokens": 1,
					},
					sideReplyText: "row25-summary",
				});
				const { session, manager, storage, recorder, model, send } = harness;
				const cardText = "row25-waiting-card";
				model.releaseAll();
				await session.prompt("row25-seed-one");
				await session.prompt("row25-seed-two");
				const before = recorder.requests.length;
				const hold = storage.holdAt("sync", cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
				await awaitHoldBeforeRequest(hold, recorder, before, `Row 25 ${name}`);
				await expectStillHeld(recorder, before, `Row 25 ${name}`);
				const happened = happen(harness);
				await expectStillHeld(recorder, before, `Row 25 ${name}`);
				hold.release();
				await happened;
				await session.waitForIdle();
				await session.prompt("row25-next-prompt");
				await session.waitForIdle();
				expect(recorder.requests.at(-1)!.serialized).toContain("row25-next-prompt");
				assertNoUndurableExposure(recorder, cardText);
				await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
			});
		}
	});

	// =========================================================================
	// Row 26: A wake that is still being prepared
	// =========================================================================
	describe("Row 26: Esc while a wake's preparation waits on a memory change", () => {
		it("gives the card it carries one end", async () => {
			const { session, manager, model, send } = await startHarness();
			const cardText = "row26-wake-card";
			const failing = session.prompt("row26-failing-turn");
			await model.arrived(0);
			const receipt = send(makeCard(cardText), {
				binding: manager.getJournalBinding(),
				deliverAs: "aside",
				triggerTurn: true,
			});
			await receipt.admitted;
			const preparing = Promise.withResolvers<void>();
			const changed = Promise.withResolvers<void>();
			cleanup.defer(() => changed.resolve());
			vi.spyOn(SessionTools.prototype, "refreshBaseSystemPrompt").mockImplementation(() => changed.promise);
			const change = session.applyMemoryBackend();
			// The last step of a preparation before it waits for the memory change.
			vi.spyOn(session, "applyPendingPrompt").mockImplementation(async () => preparing.resolve());
			model.replyError(0, "400 invalid_request_error");
			await preparing.promise;
			await flush();
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			await flush(60);
			changed.resolve();
			await change;
			await aborted;
			await failing;
			model.releaseAll();
			await session.waitForIdle();
			// What the wake put back in a queue reaches the transcript with the next prompt.
			await session.prompt("row26-next-prompt");
			await session.waitForIdle();
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "either");
		});
	});

	// =========================================================================
	// Row 27: Two cards that one tick sends
	// =========================================================================
	describe("Row 27: two cards of one millisecond, and a fork between their rows", () => {
		it("refuses no request of the fork, which holds only the first", async () => {
			const { session, manager, storage, recorder, model, send } = await startHarness();
			const keptText = "row27-kept-card";
			const lostText = "row27-lost-card";
			const first = session.prompt("row27-first-prompt");
			await model.arrived(0);
			const binding = manager.getJournalBinding();
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
			const kept = send(makeCard(keptText), { binding, deliverAs: "steer", triggerTurn: true });
			const lost = send(makeCard(lostText), { binding, deliverAs: "nextTurn" });
			await Promise.all([kept.admitted, lost.admitted]);
			now.mockRestore();
			model.reply(0, "row27-first-reply");
			await model.arrived(1);
			model.reply(1, "row27-second-reply");
			await first;
			await session.waitForIdle();
			await kept.durable;

			storage.holdAt("sync", lostText);
			const left = session.prompt("row27-left-prompt").catch(() => {});
			await until(() => JSON.stringify(session.messages).includes(lostText), "the second card in the live context");
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await left;
			const prompts = manager
				.getEntries()
				.filter(entry => entry.type === "message" && entry.message.role === "user");
			await session.branch(prompts.at(-1)!.id);
			if (!PLAIN_CONTROL) await expect(lost.durable).rejects.toThrow();

			const before = recorder.requests.length;
			model.releaseAll();
			await session.prompt("row27-next-prompt");
			await session.waitForIdle();
			expect(recorder.countSince(before, "main")).toBe(1);
			expect(recorder.requests[before]!.serialized).toContain(keptText);
			expect(recorder.requests[before]!.serialized).not.toContain(lostText);
		});
	});

	// =========================================================================
	// Row 28: An idle row that a context reset holds
	// =========================================================================
	describe("Row 28: a card sent while a context reset holds idle rows", () => {
		/** Hold the next context reset between its reset point and its end. */
		function heldReset(inside: () => Promise<unknown> = async () => {}): {
			entered: Promise<void>;
			open: () => void;
		} {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			cleanup.defer(() => gate.resolve());
			vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
				entered.resolve();
				await gate.promise;
				await inside();
			});
			return { entered: entered.promise, open: () => gate.resolve() };
		}

		it("is recorded where the row is saved, and holds the next request until that row is durable", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model, send } = harness;
			const cardText = "row28-held-row";
			await seed(harness, "row28-seed");
			const reset = heldReset();
			const clearing = session.resetSessionContext();
			await reset.entered;
			const hold = storage.holdAt("sync", cardText);
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
			await receipt.admitted;
			await flush(30);
			if (!PLAIN_CONTROL) expect(Bun.peek.status(receipt.durable)).toBe("pending");
			expect(storedCopies([manager.getSessionFile()], cardText)).toBe(0);
			reset.open();
			await clearing;

			const next = session.prompt("row28-next-prompt");
			await awaitHoldBeforeRequest(hold, recorder, 1, "Row 28", "main");
			await expectStillHeld(recorder, 1, "Row 28", "main");
			hold.release();
			await model.arrived(1);
			model.reply(1, "row28-next-reply");
			await next;
			await session.waitForIdle();
			assertNoUndurableExposure(recorder, cardText);
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
		});

		it("is recorded once after a reset inside another, which would drop a row it held", async () => {
			const harness = await startHarness();
			const { session, manager, send } = harness;
			const cardText = "row28-dropped-row";
			await seed(harness, "row28-dropped-seed");
			const reset = heldReset(() => session.resetSessionContext());
			const replaced = session.newSession();
			await reset.entered;
			const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
			await receipt.admitted;
			reset.open();
			expect(await replaced).toBe(true);
			await receipt.durable;
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
			await assertLiveAndRestartOrder(session, manager, [cardText]);
		});

		it("is withdrawn when it was sent before the reset, and its images took until the row was dropped", async () => {
			const harness = await startHarness();
			const { session, manager, send } = harness;
			const cardText = "row28-image-card";
			await seed(harness, "row28-image-seed");
			const preparing = Promise.withResolvers<void>();
			const prepared = Promise.withResolvers<void>();
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
				if (!images?.length) return images;
				preparing.resolve();
				await prepared.promise;
				return images;
			});
			const content: CardPayload["content"] = [
				{ type: "text", text: cardText },
				{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
			];
			const receipt = send(
				{ customType: CUSTOM_TYPE, content, display: true },
				{ binding: manager.getJournalBinding() },
			);
			await preparing.promise;
			const reset = heldReset(() => session.resetSessionContext());
			const clearing = session.resetSessionContext();
			await reset.entered;
			prepared.resolve();
			await receipt.admitted;
			await flush(30);
			reset.open();
			expect(await clearing).toBeDefined();
			expect(fs.readFileSync(manager.getSessionFile()!, "utf8")).not.toContain(cardText);
			expect(JSON.stringify(session.messages)).not.toContain(cardText);
			await expect(receipt.durable).rejects.toBeInstanceOf(MessageWithdrawnError);
		});
	});

	// =========================================================================
	// Row 29: A row that the model never sees
	// =========================================================================
	describe("Row 29: a card kept out of context holds no request and gets its answer", () => {
		const makeHidden = (content: string): CardPayload => ({ ...makeCard(content), excludeFromContext: true });

		it("confirms an idle one while requests go out", async () => {
			const harness = await startHarness();
			const { session, manager, storage, recorder, model, send } = harness;
			const cardText = "row29-idle-row";
			await seed(harness, "row29-idle-seed");
			const hold = storage.holdAt("sync", cardText);
			const receipt = send(makeHidden(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
			if (!PLAIN_CONTROL) await hold.entered;
			const next = session.prompt("row29-idle-prompt");
			await model.arrived(1);
			model.reply(1, "row29-idle-reply");
			await next;
			if (!PLAIN_CONTROL) expect(Bun.peek.status(receipt.durable)).toBe("pending");
			hold.release();
			await receipt.durable;
			await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
			for (const request of recorder.requests) expect(request.serialized).not.toContain(cardText);
		});

		const ends: ReadonlyArray<{ name: string; end: (harness: BarrierHarness) => Promise<unknown> }> = [
			{ name: "the end of the run", end: async ({ model }) => model.reply(0, "row29-reply") },
			{ name: "Esc", end: ({ session }) => session.abort({ reason: USER_INTERRUPT_LABEL }) },
		];
		for (const { name, end } of ends) {
			it(`records one that a run queued, at ${name}`, async () => {
				const harness = await startHarness();
				const { session, manager, model, send } = harness;
				const cardText = "row29-queued-row";
				const running = session.prompt("row29-queued-prompt");
				await model.arrived(0);
				const receipt = send(makeHidden(cardText), { binding: manager.getJournalBinding(), deliverAs: "steer" });
				await receipt.admitted;
				await flush(30);
				if (!PLAIN_CONTROL) expect(Bun.peek.status(receipt.durable)).toBe("pending");
				await end(harness);
				await running;
				await session.waitForIdle();
				await receipt.durable;
				await expectOneEnd(receipt, [manager.getSessionFile()], cardText, "recorded");
			});
		}

		/** Queue a hidden card as a run does, in a session that is idle by the time something empties that list. */
		async function queuedWhileIdle(harness: BarrierHarness, cardText: string): Promise<MessageReceipt> {
			const { session, manager, send } = harness;
			await seed(harness, "row29-left-seed");
			Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
			const receipt = send(makeHidden(cardText), { binding: manager.getJournalBinding() });
			await receipt.admitted;
			await flush(30);
			Reflect.deleteProperty(session, "isStreaming");
			return receipt;
		}

		it("records one that the next prompt finds queued", async () => {
			const harness = await startHarness();
			const { session, manager, model, send } = harness;
			const receipt = await queuedWhileIdle(harness, "row29-found-by-prompt");
			// The end of another card's send settles each card that nothing can deliver any more. This one still can be.
			await send(makeCard("row29-other-card"), { binding: manager.getJournalBinding() }).durable;
			if (!PLAIN_CONTROL) expect(Bun.peek.status(receipt.durable)).toBe("pending");
			model.releaseAll();
			await session.prompt("row29-finding-prompt");
			await session.waitForIdle();
			await receipt.durable;
			await expectOneEnd(receipt, [manager.getSessionFile()], "row29-found-by-prompt", "recorded");
		});

		it("rejects one that a context reset empties from the list", async () => {
			const harness = await startHarness();
			const { session, manager } = harness;
			const receipt = await queuedWhileIdle(harness, "row29-reset");
			expect(await session.resetSessionContext()).toBeDefined();
			await expectOneEnd(receipt, [manager.getSessionFile()], "row29-reset", "rejected");
		});

		const leaving: ReadonlyArray<{ name: string; leave: (session: AgentSession) => Promise<unknown> }> = [
			{ name: "/new", leave: session => session.newSession() },
			{ name: "a resume", leave: async session => session.switchSession(await journalBeside()) },
			{
				name: "a branch",
				leave: session =>
					session.branch(session.sessionManager.getEntries().find(entry => entry.type === "message")!.id),
			},
		];
		for (const { name, leave } of leaving) {
			it(`${name} saves one in the journal it leaves, and its receipt settles`, async () => {
				const harness = await startHarness();
				const { session, manager } = harness;
				const cardText = "row29-left-row";
				const receipt = await queuedWhileIdle(harness, cardText);
				const file = manager.getSessionFile();
				await leave(session);
				expect(manager.getSessionFile()).not.toBe(file);
				await flush(30);
				expect(Bun.peek.status(receipt.durable)).not.toBe("pending");
				expect(storedCopies([file], cardText)).toBe(1);
				expect(storedCopies([manager.getSessionFile()], cardText)).toBe(0);
			});
		}

		it("settles one that a run queued when the session ends", async () => {
			const { session, manager, model, send } = await startHarness();
			const cardText = "row29-quit-row";
			const running = session.prompt("row29-quit-prompt").catch(() => {});
			await model.arrived(0);
			const receipt = send(makeHidden(cardText), { binding: manager.getJournalBinding() });
			await receipt.admitted;
			await session.dispose();
			await running;
			await flush(30);
			expect(Bun.peek.status(receipt.durable)).not.toBe("pending");
		});
	});

	// =========================================================================
	// Row 30: A card sent while a resume or a branch still runs
	// =========================================================================
	describe("Row 30: a card that a handler sends while a resume or a branch still runs", () => {
		/** A session of two turns, whose handlers of `event` run `handler`. The next main request is the third. */
		async function startHandled(
			event: "session_switch" | "session_branch" | "session_before_switch" | "session_before_branch",
			handler: (harness: BarrierHarness) => Promise<{ cancel: true } | void>,
		): Promise<BarrierHarness> {
			const handle = () => handler(harness);
			const harness: BarrierHarness = await startHarness({
				extension: pi => {
					if (event === "session_switch") pi.on(event, handle as () => Promise<void>);
					else if (event === "session_branch") pi.on(event, handle as () => Promise<void>);
					else if (event === "session_before_switch") pi.on(event, handle);
					else pi.on(event, handle);
				},
			});
			const { session, model } = harness;
			await seed(harness, "row30-seed");
			const second = session.prompt("row30-second");
			await model.arrived(1);
			model.reply(1, "row30-second-reply");
			await second;
			await session.waitForIdle();
			return harness;
		}

		const branchAtSecond = ({ session, manager }: BarrierHarness) =>
			session.branch(
				manager.getEntries().findLast(entry => entry.type === "message" && entry.message.role === "user")!.id,
			);
		const transitions = [
			{
				name: "a resume",
				event: "session_switch",
				run: async (harness: BarrierHarness) =>
					expect(await harness.session.switchSession(await journalBeside())).toBe(true),
			},
			{
				name: "a branch",
				event: "session_branch",
				run: async (harness: BarrierHarness) => expect((await branchAtSecond(harness)).cancelled).toBe(false),
			},
		] as const;

		for (const { name, event, run } of transitions) {
			it(`is in the next request of ${name}, once and durable, when it asks for no turn`, async () => {
				const cards = ["row30-first-card", "row30-second-card"];
				let receipts: MessageReceipt[] = [];
				const harness = await startHandled(event, async ({ manager, send }) => {
					receipts = cards.map(card => send(makeCard(card), { binding: manager.getJournalBinding() }));
					// The transition waits for this handler: an `admitted` that waits for the transition would never come.
					await Promise.all(receipts.map(receipt => receipt.admitted));
				});
				const { session, manager, storage, recorder, model } = harness;
				const hold = storage.holdAt("sync", cards[1]!);
				await run(harness);

				const next = session.prompt("row30-next-prompt");
				await awaitHoldBeforeRequest(hold, recorder, 2, `Row 30 ${name}`, "main");
				await expectStillHeld(recorder, 2, `Row 30 ${name}`, "main");
				hold.release();
				await model.arrived(2);
				for (const card of cards) {
					expect(recorder.requests[2]!.serialized.split(card)).toHaveLength(2);
					assertNoUndurableExposure(recorder, card);
				}
				model.reply(2, "row30-next-reply");
				await next;
				await session.waitForIdle();
				for (const [index, card] of cards.entries()) {
					await expectOneEnd(receipts[index]!, [manager.getSessionFile()], card, "recorded");
				}
				await assertLiveAndRestartOrder(session, manager, [...cards, "row30-next-prompt", "row30-next-reply"]);
			});

			it(`starts the turn it asks for after ${name}, with its words once and durable`, async () => {
				const cardText = "row30-turn-card";
				let receipt: MessageReceipt | undefined;
				const harness = await startHandled(event, async ({ manager, send }) => {
					receipt = send(makeCard(cardText), { binding: manager.getJournalBinding(), triggerTurn: true });
					// A handler that goes on with other work: a turn that does not wait starts meanwhile.
					await flush(60);
				});
				const { session, manager, storage, recorder, model } = harness;
				const hold = storage.holdAt("sync", cardText);
				await run(harness);

				await awaitHoldBeforeRequest(hold, recorder, 2, `Row 30 ${name} with a turn`, "main");
				await expectStillHeld(recorder, 2, `Row 30 ${name} with a turn`, "main");
				hold.release();
				await model.arrived(2);
				expect(recorder.requests[2]!.serialized.split(cardText)).toHaveLength(2);
				assertNoUndurableExposure(recorder, cardText);
				model.reply(2, "row30-turn-reply");
				await session.waitForIdle();
				await expectOneEnd(receipt!, [manager.getSessionFile()], cardText, "recorded");
				await assertLiveAndRestartOrder(session, manager, [cardText, "row30-turn-reply"]);
			});
		}

		it("is rejected and stored nowhere when the resume that opened its journal fails", async () => {
			const cardText = "row30-failed-card";
			let receipt: MessageReceipt | undefined;
			const harness = await startHandled("session_switch", async ({ manager, send }) => {
				receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
			});
			const { session, manager, recorder, model, errors } = harness;
			const source = manager.getSessionFile();
			const target = await journalBeside();
			vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
				new Error("row30-failure"),
			);
			await expect(session.switchSession(target)).rejects.toThrow("row30-failure");
			expect(manager.getSessionFile()).toBe(source);
			await expectOneEnd(receipt!, [source, target], cardText, "rejected");
			// Taking a card back is no failure: the host shows none.
			expect(errors).toEqual([]);

			model.releaseAll();
			await session.prompt("row30-after-failure");
			expect(recorder.requests.at(-1)!.serialized).toContain("row30-after-failure");
			expect(recorder.requests.at(-1)!.serialized).not.toContain(cardText);
		});

		for (const { name, event, run } of [
			{
				name: "a resume",
				event: "session_before_switch",
				run: async (harness: BarrierHarness) =>
					expect(await harness.session.switchSession(await journalBeside())).toBe(false),
			},
			{
				name: "a branch",
				event: "session_before_branch",
				run: async (harness: BarrierHarness) => expect((await branchAtSecond(harness)).cancelled).toBe(true),
			},
		] as const) {
			it(`is recorded once when the handler cancels ${name}`, async () => {
				const cardText = "row30-cancelled-card";
				let receipt: MessageReceipt | undefined;
				const harness = await startHandled(event, async ({ manager, send }) => {
					receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
					await receipt.admitted;
					return { cancel: true };
				});
				const { session, manager } = harness;
				await run(harness);
				await receipt!.durable;
				await expectOneEnd(receipt!, [manager.getSessionFile()], cardText, "recorded");
				await assertLiveAndRestartOrder(session, manager, ["row30-second-reply", cardText]);
			});
		}

		it("is rejected when the session ends before the transition does", async () => {
			const cardText = "row30-quit-card";
			let receipt: MessageReceipt | undefined;
			const harness = await startHandled("session_switch", async ({ session, manager, send }) => {
				receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				session.beginDispose();
			});
			const { session, manager } = harness;
			const source = manager.getSessionFile();
			const target = await journalBeside();
			await session.switchSession(target).catch(() => {});
			await session.dispose();
			await expectOneEnd(receipt!, [source, target], cardText, "rejected");
		});
	});

	// =========================================================================
	// Row 31: A journal whose id filter takes the card's row for one of its own
	// =========================================================================
	describe("Row 31: a resumed journal whose id filter takes the row left behind for one of its own", () => {
		/** A journal read from its newest compaction on, whose filter reads every id as held: one in 125 is, in a full one. */
		async function journalOfEveryId(): Promise<string> {
			const other = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage());
			for (let i = 0; i < 3; i++) {
				other.appendMessage({ role: "user", content: "x".repeat(600 * 1024), timestamp: Date.now() });
			}
			const kept = other.appendMessage({ role: "user", content: "row31-kept", timestamp: Date.now() });
			other.appendCompaction("row31-summary", undefined, kept, 1000);
			await other.ensureOnDisk();
			await other.close();
			const file = other.getSessionFile()!;
			let filled = 0;
			const lines = fs.readFileSync(file, "utf8").split("\n");
			const stored = lines.map(line => {
				const entry = line ? (JSON.parse(line) as FileEntry) : undefined;
				if (entry?.type !== "compaction" || !entry.resume?.ids) return line;
				for (const filter of entry.resume.ids.filters) {
					filter.bits = Buffer.alloc(Buffer.from(filter.bits, "base64").length, 0xff).toString("base64");
					filled++;
				}
				return JSON.stringify(entry);
			});
			expect(filled).toBeGreaterThan(0);
			fs.writeFileSync(file, stored.join("\n"));
			return file;
		}

		for (const { name, loaded } of [
			{ name: "answers the next prompt, and rejects the receipt", loaded: false },
			{ name: "does so when something else loads the whole history before the next try", loaded: true },
		]) {
			it(name, async () => {
				const harness = await startHarness();
				const { session, manager, storage, recorder, model, send } = harness;
				const cardText = "row31-card";
				await seed(harness, "row31-seed");
				const source = manager.getSessionFile();
				storage.holdAt("sync", cardText);
				const receipt = send(makeCard(cardText), { binding: manager.getJournalBinding() });
				await receipt.admitted;
				await flush(30);
				const row = manager.getEntries().find(entry => JSON.stringify(entry).includes(cardText))!;
				expect(await session.switchSession(await journalOfEveryId())).toBe(true);
				expect(() => manager.getEntry(row.id)).toThrow(SessionHistoryNotLoadedError);
				if (loaded) {
					await manager.loadHistory();
					expect(manager.getEntry(row.id)).toBeUndefined();
				}
				storage.resume();

				const next = session.prompt("row31-next-prompt");
				const answered = await Promise.race([
					model.arrived(1).then(() => "sent"),
					Bun.sleep(3_000).then(() => "still held"),
				]);
				model.releaseAll();
				if (answered !== "sent") await session.abort({ reason: USER_INTERRUPT_LABEL });
				await next;
				expect(answered).toBe("sent");
				assertNoUndurableExposure(recorder, cardText);
				if (!PLAIN_CONTROL) await expect(receipt.durable).rejects.toThrow();
				expect(storedCopies([source], cardText)).toBe(1);
				expect(storedCopies([manager.getSessionFile()], cardText)).toBe(0);
			});
		}
	});
});
