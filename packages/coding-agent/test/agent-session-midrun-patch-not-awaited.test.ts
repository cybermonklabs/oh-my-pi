/**
 * A live subagent (EmptyFinal2, omp 18.18.6-sami.20261226-233647, 2026-12-30) armed a
 * speculative handoff after a turn, started a new run from a queued message, applied
 * the armed handoff between provider calls ("Applying armed speculative compaction",
 * then a resume record over its size cap), and then never logged "Mid-run compaction
 * ran between provider calls", never made another provider call, and started no turn
 * for a later prompt. Its session store was SQL: one IndexedSessionStorage that every
 * in-process session writes through, so another session's write is in flight at
 * almost every moment.
 *
 * The run waited on a `patchEntries` after the commit: its `flush()` drains the store,
 * and the drain waits until no session that shares the store has a write in flight. A
 * session that ran eval wrote that patch on every pass, because the entry's
 * `tokensAfter` was counted before the eval runtime snapshot was appended after it. The
 * dead-end warning stamp and an elide rescue's patch waited the same way.
 *
 * These cases drive those passes through a real AgentSession and SessionMaintenance on
 * an IndexedSessionStorage, and keep another session's write in flight (held, or a
 * stream of short writes that never lets the store go idle) while the pass runs. A hang
 * fails the case at its step deadline instead of blocking the run.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { applyEntryPatches } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionHandoff } from "@oh-my-pi/pi-coding-agent/session/session-handoff";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger, parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";
import { ENTRY_PATCH_CUSTOM_TYPE } from "@oh-my-pi/pi-utils/entry-patches";
import { MemoryBackend } from "./helpers/memory-session-backend";

const THRESHOLD = 50_000;
/** Other in-process sessions' transcripts, in the same store as the session under test. */
const PEER_PREFIX = "/sessions/peer-";
const PEER_SESSIONS = 8;
/** How long a step may take before the case calls it held. */
const STEP_MS = 3_000;
const MID_RUN_LOG = "Mid-run compaction ran between provider calls";
const DETACHED_PATCH_FAILED = "Detached compaction entry patch failed";
const INJECTED_PATCH_FAILURE = "injected patch failure";
/** More than the recovery band (0.8 x THRESHOLD) on its own: a kept tail that holds it has no headroom. */
const OVERSIZED = "lorem ipsum dolor sit amet ".repeat(9_000);
/** The collab read cap (`TRANSCRIPT_READ_CAP`): a patch to a line this long rewrites the file. */
const READ_CAP = 4 * 1024 * 1024;
/** Tool output whose transcript line holds more than {@link READ_CAP} bytes. */
const OVER_READ_CAP = Array.from({ length: 10 }, () => ({
	type: "text" as const,
	text: `${" ".repeat(125)}x`.repeat(3_500),
}));

function usage(input: number) {
	return {
		input,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | "held"> {
	const timer = Promise.withResolvers<"held">();
	const handle = setTimeout(() => timer.resolve("held"), ms);
	try {
		return await Promise.race([promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

/** Polls a state the session exposes no event for (the speculation state), with a failure-only deadline. */
async function until(check: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(5);
	}
	return true;
}

/**
 * A memory backend whose writes to the peer sessions' paths wait: until `release()`
 * when `hold` is set, or `delayMs` when it is not. Writes to every other path land at once.
 */
class PeerWriteBackend extends MemoryBackend {
	hold = false;
	delayMs = 0;
	peerWritesStarted = 0;
	peerWritesSettled = 0;
	#held = Promise.withResolvers<void>();

	release(): void {
		this.hold = false;
		this.#held.resolve();
	}

	get peerWritesInFlight(): number {
		return this.peerWritesStarted - this.peerWritesSettled;
	}

	async #peerWait(): Promise<void> {
		this.peerWritesStarted++;
		try {
			if (this.hold) await this.#held.promise;
			else if (this.delayMs > 0) await Bun.sleep(this.delayMs);
		} finally {
			this.peerWritesSettled++;
		}
	}

	override async writeFull(target: string, content: string): Promise<void> {
		if (target.startsWith(PEER_PREFIX)) await this.#peerWait();
		return super.writeFull(target, content);
	}

	override async append(target: string, line: string): Promise<void> {
		if (target.startsWith(PEER_PREFIX)) await this.#peerWait();
		return super.append(target, line);
	}
}

type PeerMode = "none" | "held" | "busy";

/**
 * Other in-process sessions writing to the shared store. Real timers on purpose: the busy
 * peer stands for other sessions writing on the platform clock, and the store's drain has
 * to see their writes arrive over time.
 */
function peerWrites(storage: IndexedSessionStorage, backend: PeerWriteBackend, mode: PeerMode) {
	let timer: Timer | undefined;
	let started = false;
	let writes = 0;
	const write = () => {
		const n = writes++;
		storage.writeTextSync(`${PEER_PREFIX}${n % PEER_SESSIONS}.jsonl`, `{"type":"session","n":${n}}\n`);
	};
	return {
		get writes() {
			return writes;
		},
		start() {
			if (mode === "none" || started) return;
			started = true;
			if (mode === "held") {
				backend.hold = true;
				write();
				return;
			}
			// Eight sessions, each landing a 20 ms write every 40 ms: no session's writes queue
			// up, yet some write is in flight at every moment.
			backend.delayMs = 20;
			write();
			timer = setInterval(write, 5);
		},
		stop() {
			clearInterval(timer);
			timer = undefined;
			backend.release();
		},
	};
}

/** History a compaction can summarize: without it the summary does not shrink the context. */
function seedHistory(sessionManager: SessionManager): void {
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "conversation ".repeat(8_000) }],
		timestamp: Date.now(),
	});
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "response ".repeat(8_000) }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: usage(20_000),
		stopReason: "stop",
		timestamp: Date.now(),
	});
}

/**
 * Records each `patchEntries` call: the fields it sets and the maintenance frame that issued it. With
 * `rejectWarning`, a warning patch is written as usual and only its promise rejects afterwards. With
 * `holdWarning`, a warning patch's promise settles only after that promise does.
 */
function recordPatches(
	sessionManager: SessionManager,
	options: { rejectWarning?: boolean; holdWarning?: Promise<void> } = {},
) {
	const patch = sessionManager.patchEntries.bind(sessionManager);
	const sites: Array<{ fields: string[]; caller: string | undefined }> = [];
	const spy = vi.spyOn(sessionManager, "patchEntries").mockImplementation(patches => {
		const caller = new Error().stack
			?.split("\n")
			.find(line => line.includes("session-maintenance.ts") && !line.includes("#patchEntries"))
			?.trim();
		const fields = patches.flatMap(item => [...Object.keys(item.entry ?? {}), ...Object.keys(item.message ?? {})]);
		sites.push({ fields, caller });
		const write = patch(patches);
		if (options.rejectWarning && fields.includes("warning")) {
			return write.then(() => {
				throw new Error(INJECTED_PATCH_FAILURE);
			});
		}
		const hold = options.holdWarning;
		if (hold && fields.includes("warning")) return write.then(() => hold);
		return write;
	});
	return { spy, sites };
}

function captureLogs() {
	const debug: string[] = [];
	const warn: Array<{ message: string; context: unknown }> = [];
	const realDebug = logger.debug.bind(logger) as (...args: unknown[]) => unknown;
	const realWarn = logger.warn.bind(logger) as (...args: unknown[]) => unknown;
	vi.spyOn(logger, "debug").mockImplementation(((message: string, ...rest: unknown[]) => {
		debug.push(message);
		return realDebug(message, ...rest);
	}) as typeof logger.debug);
	vi.spyOn(logger, "warn").mockImplementation(((message: string, ...rest: unknown[]) => {
		warn.push({ message, context: rest[0] });
		return realWarn(message, ...rest);
	}) as typeof logger.warn);
	return { debug, warn };
}

/** The session file's records as the store holds them. */
function storedRecords(backend: MemoryBackend, sessionManager: SessionManager): Array<Record<string, unknown>> {
	const file = sessionManager.getSessionFile();
	const text = file ? (backend.sessions.get(file) ?? "") : "";
	return text
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as Record<string, unknown>);
}

function isPatchRecord(record: Record<string, unknown>, field: string): boolean {
	if (record.type !== "custom" || record.customType !== ENTRY_PATCH_CUSTOM_TYPE) return false;
	const patches =
		(record.data as { patches?: Array<{ entry?: object; message?: object }> } | undefined)?.patches ?? [];
	return patches.some(item => Object.hasOwn(item.entry ?? {}, field) || Object.hasOwn(item.message ?? {}, field));
}

function assistantText(record: Record<string, unknown>): string | undefined {
	const message = record.message as { role?: string; content?: Array<{ type: string; text?: string }> } | undefined;
	if (record.type !== "message" || message?.role !== "assistant") return undefined;
	return message.content?.find(part => part.type === "text")?.text;
}

describe("AgentSession compaction passes on a shared indexed store", () => {
	let tempDir: TempDir;
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-midrun-armed-handoff-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-midrun-armed-handoff-");
		cleanups.length = 0;
	});

	afterEach(async () => {
		for (const cleanup of cleanups.reverse()) await cleanup();
		cleanups.length = 0;
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	function createSession(
		sessionManager: SessionManager,
		agent: Agent,
		tool: AgentTool,
		settings: Settings,
		evalToolSession?: ToolSession,
	): AgentSession {
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
			evalToolSession,
		});
		cleanups.push(async () => {
			await within(session.dispose(), STEP_MS);
		});
		return session;
	}

	describe("an armed speculative handoff applied mid-run", () => {
		async function runSequence(peer: PeerMode, options: { evalHistory: boolean }) {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 to exist");

			const backend = new PeerWriteBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const sessionManager = SessionManager.create(tempDir.path(), "/sessions", storage);
			seedHistory(sessionManager);
			if (options.evalHistory) {
				// The session ran the eval tool earlier. A compaction then appends an eval runtime
				// snapshot after its entry, as most live agent sessions do.
				sessionManager.appendMessage({
					role: "assistant",
					content: [{ type: "toolCall", id: "eval-1", name: "eval", arguments: { code: "1+1" } }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: usage(20_000),
					stopReason: "toolUse",
					timestamp: Date.now(),
				});
				sessionManager.appendMessage({
					role: "toolResult",
					toolCallId: "eval-1",
					toolName: "eval",
					content: [{ type: "text", text: "2" }],
					isError: false,
					timestamp: Date.now(),
				});
			}
			const patches = recordPatches(sessionManager);
			const flushes = vi.spyOn(sessionManager, "flush");
			const drains = vi.spyOn(storage, "drain");
			const log = captureLogs();
			const handoffDocuments = vi
				.spyOn(SessionHandoff.prototype, "generateDocument")
				.mockImplementation(async () => ({ document: "ARMED-HANDOFF-DOCUMENT" }) as never);

			// Another in-process session's write, started while the second run's tool runs:
			// the armed handoff applies at the end of that tool turn.
			const peerSessions = peerWrites(storage, backend, peer);
			cleanups.push(peerSessions.stop);

			const tool: AgentTool = {
				name: "bash",
				label: "Bash",
				description: "Mock bash tool",
				parameters: type({}),
				execute: async () => {
					peerSessions.start();
					return { content: [{ type: "text" as const, text: "tool output" }] };
				},
			};

			// Turn 1 ends in the speculation band (armed after agent_end). Turn 2 is a tool
			// turn over the threshold (mid-run apply), then a final answer. Turn 3 answers a later prompt.
			const providerCalls: number[] = [];
			const providerCall = [0, 1, 2, 3].map(() => Promise.withResolvers<void>());
			let call = 0;
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [tool],
					messages: sessionManager.buildSessionContext().messages,
				},
				convertToLlm,
				streamFn: () => {
					const index = call++;
					providerCalls.push(index);
					providerCall[index]?.resolve();
					const stream = new AssistantMessageEventStream();
					const base = {
						role: "assistant" as const,
						api: "anthropic-messages" as const,
						provider: "anthropic" as const,
						model: "claude-sonnet-4-5",
						timestamp: Date.now(),
					};
					const message =
						index === 1
							? {
									...base,
									content: [{ type: "toolCall" as const, id: `tc-${index}`, name: tool.name, arguments: {} }],
									usage: usage(THRESHOLD + 2_000),
									stopReason: "toolUse" as const,
								}
							: {
									...base,
									content: [{ type: "text" as const, text: `answer ${index}` }],
									usage: usage(index === 0 ? THRESHOLD - 2_000 : 1_000),
									stopReason: "stop" as const,
								};
					queueMicrotask(() => {
						stream.push({ type: "start", partial: message });
						stream.push({ type: "done", reason: message.stopReason, message });
					});
					return stream;
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": true,
				"compaction.asyncEnabled": true,
				"compaction.methodOrder": ["handoff"],
				"compaction.autoContinue": false,
				"compaction.midTurnEnabled": true,
				"compaction.thresholdTokens": THRESHOLD,
				"compaction.thresholdPercent": -1,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
			});
			const evalToolSession: ToolSession | undefined = options.evalHistory
				? {
						cwd: tempDir.path(),
						hasUI: false,
						settings,
						getSessionFile: () => sessionManager.getSessionFile() ?? null,
						getSessionSpawns: () => null,
						getEvalSessionId: () => "midrun-armed-handoff",
					}
				: undefined;
			const session = createSession(sessionManager, agent, tool, settings, evalToolSession);

			// 1. A turn ends in the speculation band and arms a speculative handoff.
			const firstTurn = await within(session.prompt("first request"), STEP_MS);
			const armed = await until(() => session.compactionSpeculation === "armed", STEP_MS);

			// 2. A queued message starts a new run (the session is idle, so it runs at once).
			// 3. Its tool turn crosses the threshold and the armed handoff applies between provider calls.
			const before = {
				patchEntries: patches.spy.mock.calls.length,
				flushes: flushes.mock.calls.length,
				drains: drains.mock.calls.length,
			};
			const secondRun = session.prompt("queued message");
			const secondRunSettled = await within(
				secondRun.then(() => "settled" as const),
				STEP_MS,
			);
			const midRunCompactionLogged = log.debug.includes(MID_RUN_LOG);
			const duringSecondRun = {
				patchEntries: patches.spy.mock.calls.length - before.patchEntries,
				flushes: flushes.mock.calls.length - before.flushes,
				drains: drains.mock.calls.length - before.drains,
				patchSites: patches.sites.slice(),
				peerWritesInFlight: backend.peerWritesInFlight,
				debugAfterApply: log.debug.slice(log.debug.indexOf("Applying armed speculative compaction")).slice(0, 12),
			};
			const nextProviderCall = await within(
				providerCall[2]!.promise.then(() => "called" as const),
				100,
			);

			// 4. A later prompt starts a turn. While the second run is still going, the prompt
			// can only queue behind it, as the live session's later user message did.
			const laterPrompt =
				secondRunSettled === "settled"
					? await within(
							session.prompt("later prompt").then(() => "settled" as const),
							STEP_MS,
						)
					: await within(
							session
								.followUp("later prompt")
								.then(() => providerCall[2]!.promise)
								.then(() => "queued, then a turn started" as const),
							STEP_MS,
						);

			// Causality: with the peer let go, the held run goes on.
			peerSessions.stop();
			const afterPeerSettled = await within(
				secondRun.then(() => "settled" as const),
				STEP_MS,
			);
			await within(sessionManager.flush(), STEP_MS);

			const entries = sessionManager.getEntries();
			const compactionIndex = entries.findIndex(entry => entry.type === "compaction");
			const compaction = entries[compactionIndex];
			const afterCompaction = entries[compactionIndex + 1];
			const records = storedRecords(backend, sessionManager);
			return {
				outcome: {
					firstTurn: firstTurn === "held" ? "held" : "settled",
					armed,
					appliedArmedHandoff: log.debug.includes("Applying armed speculative compaction"),
					handoffDocumentsGenerated: handoffDocuments.mock.calls.length,
					midRunCompactionLogged,
					nextProviderCall,
					secondRunSettled,
					laterPrompt,
				},
				duringSecondRun,
				peer: {
					writesStarted: backend.peerWritesStarted,
					secondRunAfterPeerLetGo: afterPeerSettled,
				},
				providerCalls,
				compactionEntries: entries.filter(entry => entry.type === "compaction").length,
				compaction: {
					tokensAfter: compaction?.type === "compaction" ? compaction.tokensAfter : undefined,
					storedTokensAfter: records.find(record => record.type === "compaction")?.tokensAfter,
					evalSnapshotFollows:
						afterCompaction?.type === "message" &&
						afterCompaction.message.role === "custom" &&
						afterCompaction.message.customType === "eval-state-context",
					storedTokensAfterPatches: records.filter(record => isPatchRecord(record, "tokensAfter")).length,
				},
			};
		}

		const expected = {
			firstTurn: "settled",
			armed: true,
			appliedArmedHandoff: true,
			handoffDocumentsGenerated: 1,
			midRunCompactionLogged: true,
			nextProviderCall: "called",
			secondRunSettled: "settled",
			laterPrompt: "settled",
		} as const;

		it("control: with eval history and no other session writing, the run goes on after the armed handoff applies", async () => {
			const result = await runSequence("none", { evalHistory: true });
			console.log("control, eval history, no peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(expected);
			expect(result.compactionEntries).toBe(1);
		}, 60_000);

		it("control: without eval history the apply writes no patch, so a held peer write does not hold the run", async () => {
			const result = await runSequence("held", { evalHistory: false });
			console.log("control, no eval history, held peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(expected);
			expect(result.duringSecondRun.patchEntries).toBe(0);
		}, 60_000);

		it("goes on while another session's write to the shared store is still in flight", async () => {
			const result = await runSequence("held", { evalHistory: true });
			console.log("eval history, held peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(expected);
		}, 60_000);

		it("goes on while other sessions keep the shared store busy with short writes", async () => {
			const result = await runSequence("busy", { evalHistory: true });
			console.log("eval history, busy peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(expected);
		}, 60_000);

		it("with eval history the entry's tokensAfter already counts the eval snapshot, so no tokensAfter patch is written", async () => {
			const result = await runSequence("none", { evalHistory: true });
			console.log(
				"eval history, tokensAfter at commit:",
				JSON.stringify(result.compaction),
				result.duringSecondRun.patchSites,
			);
			expect(result.outcome).toEqual(expected);
			expect(result.compaction.evalSnapshotFollows).toBe(true);
			expect(result.duringSecondRun.patchSites.filter(site => site.fields.includes("tokensAfter"))).toEqual([]);
			expect(result.compaction.storedTokensAfterPatches).toBe(0);
			expect(result.compaction.storedTokensAfter).toBe(result.compaction.tokensAfter);
		}, 60_000);
	});

	describe("a compaction pass that must still patch its entries", () => {
		/**
		 * One run with no speculation armed, so the threshold pass compacts at once: mid-run (the
		 * tool turn crosses the threshold) or at the end of the turn (the answer does). `elide`: the
		 * tool's output is too large for the kept tail, and the dead-end rescue elides it, which
		 * patches the elided entry and then the entry's `tokensAfter`. `dead-end`: the kept assistant
		 * text is too large and nothing in it can be elided, so the pass stamps the dead-end warning.
		 */
		async function runPass(options: {
			rescue: "elide" | "dead-end";
			peer: PeerMode;
			midRun: boolean;
			rejectWarningPatch?: boolean;
			/** The warning patch's write does not settle until the case lets it go. */
			holdWarningPatch?: boolean;
		}) {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 to exist");

			const backend = new PeerWriteBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const sessionManager = SessionManager.create(tempDir.path(), "/sessions", storage);
			seedHistory(sessionManager);
			const warningWrite = Promise.withResolvers<void>();
			cleanups.push(() => warningWrite.resolve());
			const patches = recordPatches(sessionManager, {
				rejectWarning: options.rejectWarningPatch,
				holdWarning: options.holdWarningPatch ? warningWrite.promise : undefined,
			});
			const log = captureLogs();
			vi.spyOn(SessionHandoff.prototype, "generateDocument").mockImplementation(
				async () => ({ document: "HANDOFF-DOCUMENT" }) as never,
			);
			const peerSessions = peerWrites(storage, backend, options.peer);
			cleanups.push(peerSessions.stop);

			const tool: AgentTool = {
				name: "bash",
				label: "Bash",
				description: "Mock bash tool",
				parameters: type({}),
				execute: async () => {
					peerSessions.start();
					const text = options.rescue === "elide" ? OVERSIZED : "tool output";
					return { content: [{ type: "text" as const, text }] };
				},
			};

			const providerCalls: Array<{ index: number; peerWritesInFlight: number }> = [];
			const providerCall = [0, 1, 2].map(() => Promise.withResolvers<void>());
			let call = 0;
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [tool],
					messages: sessionManager.buildSessionContext().messages,
				},
				convertToLlm,
				streamFn: () => {
					const index = call++;
					providerCalls.push({ index, peerWritesInFlight: backend.peerWritesInFlight });
					// Mid-run, the other sessions' writes land once the next request has gone out,
					// so nothing after the pass waits on them.
					if (options.midRun && index >= 1) peerSessions.stop();
					providerCall[index]?.resolve();
					const stream = new AssistantMessageEventStream();
					const base = {
						role: "assistant" as const,
						api: "anthropic-messages" as const,
						provider: "anthropic" as const,
						model: "claude-sonnet-4-5",
						timestamp: Date.now(),
					};
					const keptText = options.rescue === "dead-end";
					const message =
						index === 0
							? {
									...base,
									content: [
										...(keptText && options.midRun ? [{ type: "text" as const, text: OVERSIZED }] : []),
										{ type: "toolCall" as const, id: "tc-0", name: tool.name, arguments: {} },
									],
									usage: usage(options.midRun ? THRESHOLD + 2_000 : 20_000),
									stopReason: "toolUse" as const,
								}
							: {
									...base,
									content: [
										{
											type: "text" as const,
											text: index === 1 && keptText && !options.midRun ? OVERSIZED : `answer ${index}`,
										},
									],
									usage: usage(index === 1 && !options.midRun ? THRESHOLD + 2_000 : 1_000),
									stopReason: "stop" as const,
								};
					queueMicrotask(() => {
						stream.push({ type: "start", partial: message });
						stream.push({ type: "done", reason: message.stopReason, message });
					});
					return stream;
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["handoff"],
				"compaction.autoContinue": false,
				"compaction.midTurnEnabled": options.midRun,
				"compaction.thresholdTokens": THRESHOLD,
				"compaction.thresholdPercent": -1,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
			});
			const session = createSession(sessionManager, agent, tool, settings);
			const compactionEnded = Promise.withResolvers<void>();
			const compactionEnds: Array<{ peerWritesInFlight: number }> = [];
			session.subscribe(event => {
				if (event.type !== "auto_compaction_end" || !event.result) return;
				compactionEnds.push({ peerWritesInFlight: backend.peerWritesInFlight });
				compactionEnded.resolve();
			});

			const run = session.prompt("request");
			if (options.midRun) {
				const nextProviderCall = await within(
					providerCall[1]!.promise.then(() => "called" as const),
					STEP_MS,
				);
				const runSettled = await within(
					run.then(() => "settled" as const),
					STEP_MS,
				);
				const laterPrompt =
					runSettled === "settled"
						? await within(
								session.prompt("later prompt").then(() => "settled" as const),
								STEP_MS,
							)
						: "not sent";
				peerSessions.stop();
				await within(run, STEP_MS);
				await within(sessionManager.flush(), STEP_MS);
				const records = storedRecords(backend, sessionManager);
				return {
					outcome: {
						midRunCompactionLogged: log.debug.includes(MID_RUN_LOG),
						nextProviderCall,
						runSettled,
						laterPrompt,
					},
					peerWritesInFlightAtNextCall: providerCalls[1]?.peerWritesInFlight,
					patchSites: patches.sites,
					detachedPatchFailures: log.warn
						.filter(entry => entry.message === DETACHED_PATCH_FAILED)
						.map(entry => (entry.context as { error?: string } | undefined)?.error),
					stored: {
						warningPatch: records.findIndex(record => isPatchRecord(record, "warning")),
						firstAnswer: records.findIndex(record => assistantText(record) === "answer 1"),
					},
					compactionTokensAfter: sessionManager
						.getEntries()
						.filter(entry => entry.type === "compaction")
						.map(entry => (entry.type === "compaction" ? entry.tokensAfter : undefined)),
				};
			}

			// End of turn: the pass runs after the answer, with its warning patch's write held.
			const compactionEndWhileHeld = await within(
				compactionEnded.promise.then(() => "emitted" as const),
				STEP_MS,
			);
			const patchSitesWhileHeld = patches.sites.slice();
			warningWrite.resolve();
			peerSessions.stop();
			const compactionEndAfterRelease = await within(
				compactionEnded.promise.then(() => "emitted" as const),
				STEP_MS,
			);
			await within(run, STEP_MS);
			return {
				outcome: { compactionEndWhileHeld, compactionEndAfterRelease },
				patchSitesWhileHeld,
				compactionEnds,
				compactionTokensAfter: sessionManager
					.getEntries()
					.filter(entry => entry.type === "compaction")
					.map(entry => (entry.type === "compaction" ? entry.tokensAfter : undefined)),
			};
		}

		const fieldsOf = (sites: Array<{ fields: string[] }>) => sites.flatMap(site => site.fields);
		const continued = {
			midRunCompactionLogged: true,
			nextProviderCall: "called",
			runSettled: "settled",
			laterPrompt: "settled",
		} as const;

		it("control: an elide rescue mid-run with no other session writing", async () => {
			const result = await runPass({ rescue: "elide", peer: "none", midRun: true });
			console.log("elide rescue, no peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(continued);
			expect(fieldsOf(result.patchSites!)).toEqual(expect.arrayContaining(["content", "tokensAfter"]));
		}, 60_000);

		it("an elide rescue mid-run does not wait for its patches while another session's write is in flight", async () => {
			const result = await runPass({ rescue: "elide", peer: "held", midRun: true });
			console.log("elide rescue, held peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(continued);
			expect(result.peerWritesInFlightAtNextCall).toBe(1);
			expect(fieldsOf(result.patchSites!)).toEqual(expect.arrayContaining(["content", "tokensAfter"]));
		}, 60_000);

		it("control: a dead-end mid-run with no other session writing", async () => {
			const result = await runPass({ rescue: "dead-end", peer: "none", midRun: true });
			console.log("dead-end, no peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(continued);
			expect(fieldsOf(result.patchSites!)).toContain("warning");
		}, 60_000);

		it("a dead-end mid-run does not wait for its warning stamp while another session's write is in flight", async () => {
			const result = await runPass({ rescue: "dead-end", peer: "held", midRun: true });
			console.log("dead-end, held peer:", JSON.stringify(result));
			expect(result.outcome).toEqual(continued);
			expect(result.peerWritesInFlightAtNextCall).toBe(1);
			expect(fieldsOf(result.patchSites!)).toContain("warning");
		}, 60_000);

		it("a dead-end at the end of a turn still waits for its warning stamp before the pass ends", async () => {
			// The stamp's own write is held, not another session's: a drain scoped to this session's
			// writes does not wait for other sessions, but the pass must still wait for its stamp.
			const result = await runPass({ rescue: "dead-end", peer: "none", midRun: false, holdWarningPatch: true });
			console.log("dead-end at end of turn, held warning write:", JSON.stringify(result));
			expect(fieldsOf(result.patchSitesWhileHeld!)).toContain("warning");
			expect(result.outcome).toEqual({ compactionEndWhileHeld: "held", compactionEndAfterRelease: "emitted" });
			expect(result.compactionEnds).toEqual([{ peerWritesInFlight: 0 }]);
		}, 60_000);

		it("a detached patch that rejects is logged and keeps its place before later writes", async () => {
			const result = await runPass({ rescue: "dead-end", peer: "none", midRun: true, rejectWarningPatch: true });
			console.log("dead-end, warning patch rejects:", JSON.stringify(result));
			expect(result.outcome).toEqual(continued);
			expect(result.detachedPatchFailures).toEqual([INJECTED_PATCH_FAILURE]);
			expect(result.stored!.warningPatch).toBeGreaterThanOrEqual(0);
			expect(result.stored!.firstAnswer).toBeGreaterThan(result.stored!.warningPatch);
		}, 60_000);
	});
	describe("an elide rescue whose target line is over the read cap", () => {
		/**
		 * The tool's output line is over the read cap, so the elide patch rewrites the file instead of
		 * appending a record. `holdCompactionAppend`: the session's own compaction append is slow, so
		 * that rewrite queues behind it. `peer`: another session's write to the shared store.
		 */
		async function runOversizedElide(options: { holdCompactionAppend: boolean; peer: PeerMode }) {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 to exist");

			const backend = new PeerWriteBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const sessionManager = SessionManager.create(tempDir.path(), "/sessions", storage);
			seedHistory(sessionManager);
			const patches = recordPatches(sessionManager);
			vi.spyOn(SessionHandoff.prototype, "generateDocument").mockImplementation(
				async () => ({ document: "HANDOFF-DOCUMENT" }) as never,
			);
			const peerSessions = peerWrites(storage, backend, options.peer);
			cleanups.push(peerSessions.stop);

			const append = backend.append.bind(backend);
			const compactionAppendEntered = Promise.withResolvers<void>();
			const releaseCompactionAppend = Promise.withResolvers<void>();
			if (!options.holdCompactionAppend) releaseCompactionAppend.resolve();
			cleanups.push(() => releaseCompactionAppend.resolve());
			vi.spyOn(backend, "append").mockImplementation(async (target, line) => {
				if (line.includes('"type":"compaction"')) {
					compactionAppendEntered.resolve();
					await releaseCompactionAppend.promise;
				}
				await append(target, line);
			});
			const sealed = Promise.withResolvers<void>();
			const seal = sessionManager.seal.bind(sessionManager);
			vi.spyOn(sessionManager, "seal").mockImplementation(sealOptions => {
				seal(sealOptions);
				sealed.resolve();
			});

			const tool: AgentTool = {
				name: "bash",
				label: "Bash",
				description: "Mock bash tool",
				parameters: type({}),
				execute: async () => {
					peerSessions.start();
					return { content: [{ type: "text" as const, text: OVERSIZED }, ...OVER_READ_CAP] };
				},
			};

			const providerCalls: Array<{ index: number; peerWritesInFlight: number }> = [];
			const providerCall = [0, 1, 2].map(() => Promise.withResolvers<void>());
			let call = 0;
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [tool],
					messages: sessionManager.buildSessionContext().messages,
				},
				convertToLlm,
				streamFn: () => {
					const index = call++;
					providerCalls.push({ index, peerWritesInFlight: backend.peerWritesInFlight });
					if (index >= 1) peerSessions.stop();
					providerCall[index]?.resolve();
					const stream = new AssistantMessageEventStream();
					const base = {
						role: "assistant" as const,
						api: "anthropic-messages" as const,
						provider: "anthropic" as const,
						model: "claude-sonnet-4-5",
						timestamp: Date.now(),
					};
					const message =
						index === 0
							? {
									...base,
									content: [{ type: "toolCall" as const, id: "tc-0", name: tool.name, arguments: {} }],
									usage: usage(THRESHOLD + 2_000),
									stopReason: "toolUse" as const,
								}
							: {
									...base,
									content: [{ type: "text" as const, text: `answer ${index}` }],
									usage: usage(1_000),
									stopReason: "stop" as const,
								};
					queueMicrotask(() => {
						stream.push({ type: "start", partial: message });
						stream.push({ type: "done", reason: message.stopReason, message });
					});
					return stream;
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["handoff"],
				"compaction.autoContinue": false,
				"compaction.midTurnEnabled": true,
				"compaction.thresholdTokens": THRESHOLD,
				"compaction.thresholdPercent": -1,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
			});
			const session = createSession(sessionManager, agent, tool, settings);
			const sessionFile = sessionManager.getSessionFile()!;
			const storedToolResultBytes = () => {
				const line = (backend.sessions.get(sessionFile) ?? "")
					.split("\n")
					.find(text => text.includes('"role":"toolResult"'));
				return line === undefined ? -1 : Buffer.byteLength(line);
			};

			const run = session.prompt("request");
			const compactionAppend = await within(
				compactionAppendEntered.promise.then(() => "entered" as const),
				STEP_MS,
			);
			const nextProviderCall = await within(
				providerCall[1]!.promise.then(() => "called" as const),
				options.holdCompactionAppend ? 500 : STEP_MS,
			);
			const storedBeforeRewrite = options.holdCompactionAppend ? storedToolResultBytes() : undefined;
			let disposal: "disposed" | "held";
			if (
				options.holdCompactionAppend &&
				(await within(
					run.then(() => "settled"),
					STEP_MS,
				)) === "settled"
			) {
				// The run did not wait for the rewrite: the session closes while it is still queued.
				const disposing = session.dispose();
				await within(sealed.promise, STEP_MS);
				releaseCompactionAppend.resolve();
				disposal = await within(
					disposing.then(() => "disposed" as const),
					STEP_MS,
				);
			} else {
				releaseCompactionAppend.resolve();
				await within(run, STEP_MS);
				disposal = await within(
					session.dispose().then(() => "disposed" as const),
					STEP_MS,
				);
			}

			const stored = backend.sessions.get(sessionFile) ?? "";
			const records = parseJsonlLenient<FileEntry>(stored);
			applyEntryPatches(records);
			const replayed = records.find(entry => entry.type === "message" && entry.message.role === "toolResult");
			return {
				compactionAppend,
				nextProviderCall,
				peerWritesInFlightAtNextCall: providerCalls[1]?.peerWritesInFlight,
				elidePatched: patches.sites.some(site => site.fields.includes("content")),
				storedBeforeRewrite,
				disposal,
				firstAnswerStored: stored.includes("answer 1"),
				replayedToolResultBytes: replayed === undefined ? -1 : Buffer.byteLength(JSON.stringify(replayed)),
			};
		}

		it("control: mid-run, the rewrite does not wait for another session's write to the store", async () => {
			const result = await runOversizedElide({ holdCompactionAppend: false, peer: "held" });
			console.log("oversized elide, held peer:", JSON.stringify(result));
			expect(result.elidePatched).toBe(true);
			expect(result.nextProviderCall).toBe("called");
			expect(result.peerWritesInFlightAtNextCall).toBe(1);
			expect(result.disposal).toBe("disposed");
			expect(result.replayedToolResultBytes).toBeGreaterThan(0);
			expect(result.replayedToolResultBytes).toBeLessThan(READ_CAP);
		}, 60_000);

		it("mid-run, a close while the rewrite is queued keeps the elided line", async () => {
			const result = await runOversizedElide({ holdCompactionAppend: true, peer: "none" });
			console.log("oversized elide, close behind a slow own append:", JSON.stringify(result));
			expect(result.compactionAppend).toBe("entered");
			expect(result.elidePatched).toBe(true);
			expect(result.storedBeforeRewrite).toBeGreaterThan(READ_CAP);
			expect(result.disposal).toBe("disposed");
			expect(result.firstAnswerStored).toBe(true);
			expect(result.replayedToolResultBytes).toBeGreaterThan(0);
			expect(result.replayedToolResultBytes).toBeLessThan(READ_CAP);
		}, 60_000);
	});
});
