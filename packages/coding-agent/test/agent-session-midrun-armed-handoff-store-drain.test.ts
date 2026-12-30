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
 * These cases drive that sequence through a real AgentSession and SessionMaintenance
 * on an IndexedSessionStorage, and keep one other session's write in flight (held, or
 * a stream of short writes that never lets the store go idle) while the armed handoff
 * applies. A hang fails the case at its timeout instead of blocking the run.
 *
 * On this line the cases stay green with or without the per-session drain: the mid-run
 * apply writes no patch here (the compaction entry's `tokensAfter` is counted before the
 * entry is appended), and a drain of one path never waited for another path's writes.
 * They stay as regression rows: the run must never wait for another session's write.
 */
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionHandoff } from "@oh-my-pi/pi-coding-agent/session/compaction/handoff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "./helpers/memory-session-backend";

const THRESHOLD = 50_000;
/** Other in-process sessions' transcripts, in the same store as the session under test. */
const PEER_PREFIX = "/sessions/peer-";
const PEER_SESSIONS = 8;
/** How long a step may take before the case calls it held. */
const STEP_MS = 3_000;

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
 * A memory backend whose writes to the peer session's path wait: until `release()`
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

describe("AgentSession applies an armed speculative handoff mid-run on a shared indexed store", () => {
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

	async function runSequence(peer: PeerMode, options: { evalHistory: boolean }) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist");

		const backend = new PeerWriteBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const sessionManager = SessionManager.create(tempDir.path(), "/sessions", storage);
		// History the armed handoff can summarize: without it the summary does not shrink
		// the context and the claim discards the armed result.
		const bulk = "conversation ".repeat(8_000);
		sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: bulk }], timestamp: Date.now() });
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
		if (options.evalHistory) {
			// The session ran the eval tool earlier. A compaction then appends an eval-state
			// context message after its entry (persistEvalStateContext), as most live agent
			// sessions do.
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
		const patch = sessionManager.patchEntries.bind(sessionManager);
		const patchEntries = vi.spyOn(sessionManager, "patchEntries");
		const patchSites: Array<{ fields: string[]; caller: string | undefined }> = [];
		patchEntries.mockImplementation(patches => {
			const caller = new Error().stack
				?.split("\n")
				.find(line => line.includes("session-maintenance.ts"))
				?.trim();
			patchSites.push({ fields: patches.flatMap(item => Object.keys(item.entry ?? {})), caller });
			return patch(patches);
		});
		const flushes = vi.spyOn(sessionManager, "flush");
		const drains = vi.spyOn(storage, "drain");

		const debugLines: string[] = [];
		const debug = logger.debug.bind(logger);
		vi.spyOn(logger, "debug").mockImplementation(((message: string, ...rest: unknown[]) => {
			debugLines.push(message);
			return (debug as (...args: unknown[]) => unknown)(message, ...rest);
		}) as typeof logger.debug);
		const handoffDocuments = vi
			.spyOn(SessionHandoff.prototype, "generateDocument")
			.mockImplementation(async () => "ARMED-HANDOFF-DOCUMENT");

		// Another in-process session's write, started while the second run's tool runs:
		// the armed handoff applies at the end of that tool turn.
		// Real timers on purpose: the busy peer stands for other sessions writing on the
		// platform clock, and the store's drain has to see their writes arrive over time.
		let busyTimer: Timer | undefined;
		let peerWrites = 0;
		const startPeer = () => {
			if (peer === "none") return;
			const write = () => {
				const n = peerWrites++;
				storage.writeTextSync(`${PEER_PREFIX}${n % PEER_SESSIONS}.jsonl`, `{"type":"session","n":${n}}\n`);
			};
			if (peer === "held") {
				backend.hold = true;
				write();
				return;
			}
			// Eight sessions, each landing a 20 ms write every 40 ms: no session's writes queue
			// up, yet some write is in flight at every moment.
			backend.delayMs = 20;
			write();
			busyTimer = setInterval(write, 5);
		};
		const stopPeer = () => {
			clearInterval(busyTimer);
			backend.release();
		};
		cleanups.push(stopPeer);

		const tool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type({}),
			execute: async () => {
				startPeer();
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
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
			evalToolSession,
		});
		cleanups.push(async () => {
			stopPeer();
			await within(session.dispose(), STEP_MS);
		});

		// 1. A turn ends in the speculation band and arms a speculative handoff.
		const firstTurn = await within(session.prompt("first request"), STEP_MS);
		const armed = await until(() => session.compactionSpeculation === "armed", STEP_MS);

		// 2. A queued message starts a new run (the session is idle, so it runs at once).
		// 3. Its tool turn crosses the threshold and the armed handoff applies between provider calls.
		const before = {
			patchEntries: patchEntries.mock.calls.length,
			flushes: flushes.mock.calls.length,
			drains: drains.mock.calls.length,
		};
		const secondRun = session.prompt("queued message");
		const secondRunSettled = await within(
			secondRun.then(() => "settled" as const),
			STEP_MS,
		);
		const midRunCompactionLogged = debugLines.includes("Mid-run compaction attempted between provider calls");
		const duringSecondRun = {
			patchEntries: patchEntries.mock.calls.length - before.patchEntries,
			flushes: flushes.mock.calls.length - before.flushes,
			drains: drains.mock.calls.length - before.drains,
			patchSites: patchSites.slice(),
			peerWritesInFlight: backend.peerWritesStarted - backend.peerWritesSettled,
			debugAfterApply: debugLines.slice(debugLines.indexOf("Applying armed speculative compaction")).slice(0, 12),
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
		stopPeer();
		const afterPeerSettled = await within(
			secondRun.then(() => "settled" as const),
			STEP_MS,
		);

		return {
			outcome: {
				firstTurn: firstTurn === "held" ? "held" : "settled",
				armed,
				appliedArmedHandoff: debugLines.includes("Applying armed speculative compaction"),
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
			compactionEntries: sessionManager.getEntries().filter(entry => entry.type === "compaction").length,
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
	};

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
});
