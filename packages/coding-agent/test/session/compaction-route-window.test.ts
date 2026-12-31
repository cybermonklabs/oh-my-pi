/**
 * Compaction sized for the smallest window of the models a session's runs may go to.
 * - (1) The threshold is the chain's: a session whose fallback chain holds a model with a smaller window compacts at
 *   that model's threshold, after a turn (post-turn check), before a turn (pre-prompt check) and between the calls of
 *   a tool loop (mid-run check).
 * - (2) The recovery band a compaction must reach is the chain's: one that leaves the kept history over the
 *   fallback's band is a dead end, even when the live model's band holds it.
 * - (3) The compaction boundaries show the chain's threshold, in percent of the live model's window; a fixed context
 *   (system prompt and tools) over the chain's recovery band shows none, as no threshold pass can land under it, and
 *   a threshold pass over it stops with the fixed-context warning.
 * - (4) Control: overflow detection keeps the live model's own window. A failed request that the live model's window
 *   holds is no overflow, even when it is over the fallback's window.
 * - (5) A retry after an overflow goes to the live model, so the result it takes must fit that model's window, not the
 *   chain's: a smolscan result the live model's window holds is committed and retried, with no summary before it.
 * - (6) The route list is read only when a pass sizes with it: with auto and idle compaction off, neither the
 *   pre-prompt pass nor the cold-resume pass at the boundary before a queued question reads it.
 * - (7) With auto-compaction off, a failed threshold pass still recovers on the chain's band: a context over the
 *   fallback's band and under the live model's keeps the failure, so turning auto-compaction back on shows no second
 *   failure. With auto-compaction off the boundaries are none, and the route list stays unread.
 * - (8) A warm prompt with no compaction due, on a chain of two fallbacks, reads the chain's window twice (the
 *   pre-prompt and the post-turn threshold checks), and walks at most 2 routes and reads the registry's models at
 *   most 4 times more than the same prompt with auto-compaction off, which reads it never.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactionPreparation, CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { userMsg } from "../utilities";

/** The live model's window: sixteen times the fallback's, so the two thresholds are far apart. */
const BIG_WINDOW = 1_600_000;
/** The fallback's window. */
const SMALL_WINDOW = 100_000;
const THRESHOLD_PERCENT = 50;
/** Each model's own threshold: `THRESHOLD_PERCENT` of its window. */
const BIG_THRESHOLD = (BIG_WINDOW * THRESHOLD_PERCENT) / 100;
const SMALL_THRESHOLD = (SMALL_WINDOW * THRESHOLD_PERCENT) / 100;
/** `COMPACTION_RECOVERY_BAND` of each threshold. */
const BIG_BAND = BIG_THRESHOLD * 0.8;
const SMALL_BAND = SMALL_THRESHOLD * 0.8;
/**
 * A turn's provider-reported input over the fallback's threshold and under the live model's. It is under the
 * fallback's window too, so no window, the fallback's or the live model's, reads it as an overflow.
 */
const OVER_SMALL_THRESHOLD = 75_000;
/** A failed turn's provider-reported input over the fallback's window and under the live model's. */
const OVER_SMALL_WINDOW = 150_000;
/**
 * Row (2)'s windows, small enough that a seeded history can pass the live model's threshold: the live model's
 * band is 80,000 tokens and the fallback's 10,000.
 */
const BAND_LIVE_WINDOW = 200_000;
const BAND_FALLBACK_WINDOW = 25_000;
const BAND_LIVE_THRESHOLD = (BAND_LIVE_WINDOW * THRESHOLD_PERCENT) / 100;
/** Recent history row (2)'s compaction keeps: between the two recovery bands, with a seeded message to spare. */
const KEPT = 30_000;
/** Row (7)'s thresholds and bands: the fallback's threshold is 12,500 tokens, the live model's band 80,000. */
const BAND_FALLBACK_THRESHOLD = (BAND_FALLBACK_WINDOW * THRESHOLD_PERCENT) / 100;
const BAND_LIVE_BAND = BAND_LIVE_THRESHOLD * 0.8;

const active = { ...getBundledModel("openai", "gpt-5.4"), contextWindow: BIG_WINDOW } as Model;
const fallback = { ...getBundledModel("openai", "gpt-5.2"), contextWindow: SMALL_WINDOW } as Model;
/** The live model's chain: one fallback, with the smaller window. */
const CHAIN = { "openai/gpt-5.4": ["openai/gpt-5.2"] };
/** Row (8)'s second fallback, and its chain: two fallbacks, as in the measurement the row bounds. */
const second = { ...getBundledModel("anthropic", "claude-opus-5-5"), contextWindow: BIG_WINDOW } as Model;
const TWO_FALLBACKS = { "openai/gpt-5.4": ["openai/gpt-5.2", "anthropic/claude-opus-5-5"] };
const SUMMARY = "ROUTE-WINDOW-SUMMARY";
/** Makes each seeded message large: about 2,000 to 6,500 tokens, by tokenizer. */
const FILLER = ` ${"conversation ".repeat(2_000)}`;
const MARK = "SEEDED-MESSAGE-";
/**
 * Row (5)'s tool output, about 20,000 to 65,000 tokens: over the fallback's prompt budget (8,616 tokens of row (2)'s
 * 25,000-token window) and under the live model's (170,000 of 200,000).
 */
const TOOL_OUTPUT = FILLER.repeat(10);
/** Row (5)'s failed request: its provider-reported input is over the live model's window, so it is an overflow. */
const OVER_BAND_LIVE_WINDOW = 250_000;

const count = (text: string, needle: string) => text.split(needle).length - 1;

/** What the scripted provider answers for one request. */
interface Reply {
	/** Provider-reported input tokens. */
	input?: number;
	/** The turn calls the `probe` tool, so the run goes on to another request. */
	toolCall?: boolean;
	/** The request fails with this message. */
	error?: string;
}

/** An extension runner whose only handler, `before_agent_start`, gives each turn the system prompt `prompt` returns. */
function turnPromptRunner(prompt: () => string[] | undefined): ExtensionRunner {
	return {
		emitBeforeAgentStart: async () => {
			const systemPrompt = prompt();
			return systemPrompt && { systemPrompt };
		},
		emit: async () => undefined,
		hasHandlers: (event: string) => event === "before_agent_start",
	} as unknown as ExtensionRunner;
}

describe("compaction sized for the smallest window of the session's routes", () => {
	let tempDir: TempDir | undefined;
	let session: AgentSession | undefined;

	beforeEach(() => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
		vi.restoreAllMocks();
	});

	interface Rig {
		live: AgentSession;
		/** Summary requests so far. */
		summaries: number;
		/** Summary requests before each turn request. */
		summariesAtTurn: number[];
		/** The messages of each turn request, as the provider gets them. */
		turns: string[];
		/** The system prompt of each turn request. */
		systemPrompts: string[][];
		/** Reads of the route list (`routeReaders`) so far. */
		readers(): number;
		/** Reads of the route list before each turn request. */
		readersAtTurn: number[];
		/** Route walks (`routeCandidates`) and reads of the registry's available models (`getAvailable`) so far. */
		candidates(): number;
		available(): number;
		compactions(): CompactionEntry[];
	}

	function rig(options: {
		chains?: Record<string, string[]>;
		/** Seeded messages, alternating user and assistant, each `seededText` (by default `FILLER`) long. */
		seeded?: number;
		seededText?: string;
		replies?: Reply[];
		systemPrompt?: string[];
		keepRecentTokens?: number;
		/** Context windows of the live model and the fallback; by default `BIG_WINDOW` and `SMALL_WINDOW`. */
		windows?: { live: number; fallback: number };
		/** More available models, beside the live model and the fallback. */
		models?: Model[];
		/** What the `probe` tool returns; by default a short line. */
		toolOutput?: string;
		/** Compact with smolscan first, then a summary; the fallback model is the `smol` role. */
		smolscan?: boolean;
		/** Run the mid-run check between the calls of a tool loop; on by default. */
		midTurnEnabled?: boolean;
		/** Auto-compaction (`compaction.enabled`); on by default. */
		autoCompact?: boolean;
		/** Idle and cold-resume compaction (`compaction.idleEnabled`); off by default. */
		idleEnabled?: boolean;
		/** A user message steered in while the first request is out, so the loop delivers it after that turn. */
		steer?: string;
		/** The system prompt a `before_agent_start` handler gives each turn: the one it returns, or none. */
		turnSystemPrompt?: () => string[] | undefined;
	}): Rig {
		const liveModel = options.windows ? { ...active, contextWindow: options.windows.live } : active;
		const fallbackModel = options.windows ? { ...fallback, contextWindow: options.windows.fallback } : fallback;
		tempDir = TempDir.createSync("@pi-compaction-route-window-");
		const settings = Settings.isolated({
			"compaction.enabled": options.autoCompact ?? true,
			"compaction.autoContinue": false,
			"compaction.asyncEnabled": false,
			"compaction.idleEnabled": options.idleEnabled ?? false,
			"compaction.midTurnEnabled": options.midTurnEnabled ?? true,
			"compaction.thresholdPercent": THRESHOLD_PERCENT,
			"compaction.keepRecentTokens": options.keepRecentTokens ?? 1,
			"compaction.methodOrder": options.smolscan ? ["smolscan", "soft"] : ["soft"],
			...(options.smolscan ? { modelRoles: { smol: `${fallback.provider}/${fallback.id}` } } : {}),
			"contextPromotion.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			...(options.chains ? { "retry.fallbackChains": options.chains } : {}),
		});
		const manager = SessionManager.inMemory();
		const author = { api: liveModel.api, provider: liveModel.provider, model: liveModel.id };
		for (let index = 0; index < (options.seeded ?? 0); index++) {
			const text = `${MARK}${index} ${options.seededText ?? FILLER}`;
			manager.appendMessage(index % 2 === 0 ? userMsg(text) : { ...createAssistantMessage(text), ...author });
		}
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Test tool",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text" as const, text: options.toolOutput ?? "probe output" }] }),
		};
		const turns: string[] = [];
		const summariesAtTurn: number[] = [];
		const systemPrompts: string[][] = [];
		let summaries = 0;
		const readersAtTurn: number[] = [];
		const readers = vi.spyOn(TurnRecovery.prototype, "routeReaders");
		const candidates = vi.spyOn(TurnRecovery.prototype, "routeCandidates");
		const replies = options.replies ?? [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model: liveModel,
				systemPrompt: options.systemPrompt ?? ["Test"],
				tools: [tool],
				messages: manager.buildSessionContext({ model: liveModel }).messages as AgentMessage[],
			},
			convertToLlm,
			streamFn: (model, context) => {
				const reply = replies[turns.length] ?? {};
				turns.push(JSON.stringify(context.messages));
				systemPrompts.push([...(context.systemPrompt ?? [])]);
				summariesAtTurn.push(summaries);
				readersAtTurn.push(readers.mock.calls.length);
				if (turns.length === 1 && options.steer !== undefined) agent.steer(userMsg(options.steer));
				const stream = new AssistantMessageEventStream();
				const base = createAssistantMessage("done");
				const input = reply.input ?? 0;
				const message: AssistantMessage = {
					...base,
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...base.usage, input, totalTokens: input },
				};
				if (reply.error) {
					const failed: AssistantMessage = { ...message, stopReason: "error", errorMessage: reply.error };
					queueMicrotask(() => stream.push({ type: "error", reason: "error", error: failed }));
				} else if (reply.toolCall) {
					const call: AssistantMessage = {
						...message,
						content: [{ type: "toolCall", id: `call-${turns.length}`, name: tool.name, arguments: {} }],
						stopReason: "toolUse",
					};
					queueMicrotask(() => stream.push({ type: "done", reason: "toolUse", message: call }));
				} else {
					queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
				}
				return stream;
			},
		});
		const modelRegistry = new ModelRegistry(createInMemoryAuthStorage(), path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		// The chain resolves its entries from the available models: the fallback with the smaller window, and `models`.
		const models = [liveModel, fallbackModel, ...(options.models ?? [])];
		const available = vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(models);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
		const live = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
			...(options.turnSystemPrompt ? { extensionRunner: turnPromptRunner(options.turnSystemPrompt) } : {}),
		});
		session = live;
		const h: Rig = {
			live,
			get summaries() {
				return summaries;
			},
			summariesAtTurn,
			turns,
			systemPrompts,
			readers: () => readers.mock.calls.length,
			readersAtTurn,
			candidates: () => candidates.mock.calls.length,
			available: () => available.mock.calls.length,
			compactions: () =>
				live.sessionManager.getEntries().filter((entry): entry is CompactionEntry => entry.type === "compaction"),
		};
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation: CompactionPreparation): Promise<CompactionResult> => {
				summaries++;
				return {
					summary: SUMMARY,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			},
		);
		return h;
	}

	async function prompt(h: Rig, text: string): Promise<void> {
		await h.live.prompt(text);
		await h.live.waitForIdle();
	}

	/** Warnings the session showed, as a listener of its events gets them. */
	function noticesOf(h: Rig): string[] {
		const notices: string[] = [];
		h.live.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		return notices;
	}

	describe("(1) the threshold is the chain's", () => {
		it("(1) post-turn: a turn over the fallback's threshold compacts after it", async () => {
			const h = rig({ chains: CHAIN, seeded: 4, replies: [{ input: OVER_SMALL_THRESHOLD }] });
			await prompt(h, "next question");
			expect(h.turns).toHaveLength(1);
			// The request went out whole: the compaction ran after the turn, not before it.
			expect(count(h.turns[0]!, MARK)).toBe(4);
			expect(h.summaries).toBe(1);
		});

		it("(1) control: with no chain, the same turn is under the live model's threshold", async () => {
			const h = rig({ seeded: 4, replies: [{ input: OVER_SMALL_THRESHOLD }] });
			await prompt(h, "next question");
			expect(h.turns).toHaveLength(1);
			expect(h.summaries).toBe(0);
		});

		it("(1) pre-prompt: a stored history over the fallback's threshold compacts before the request", async () => {
			const seeded = 40;
			const h = rig({ chains: CHAIN, seeded });
			// The state: the history is between the two thresholds.
			const tokens = h.live.getContextUsage()?.tokens ?? 0;
			expect(tokens).toBeGreaterThan(SMALL_THRESHOLD);
			expect(tokens).toBeLessThan(BIG_THRESHOLD);
			await prompt(h, "next question");
			expect(h.summaries).toBe(1);
			expect(count(h.turns[0]!, MARK)).toBeLessThan(seeded / 2);
		});

		it("(1) control: with no chain, the same history goes out whole", async () => {
			const seeded = 40;
			const h = rig({ seeded });
			await prompt(h, "next question");
			expect(h.summaries).toBe(0);
			expect(count(h.turns[0]!, MARK)).toBe(seeded);
		});

		it("(1) mid-run: a tool call over the fallback's threshold compacts before the next request", async () => {
			const h = rig({ chains: CHAIN, seeded: 4, replies: [{ input: OVER_SMALL_THRESHOLD, toolCall: true }, {}] });
			await prompt(h, "next question");
			expect(h.turns).toHaveLength(2);
			expect(count(h.turns[0]!, MARK)).toBe(4);
			expect(h.summaries).toBe(1);
			expect(count(h.turns[1]!, MARK)).toBeLessThan(4);
		});

		it("(1) control: with no chain, the tool loop goes on uncompacted", async () => {
			const h = rig({ seeded: 4, replies: [{ input: OVER_SMALL_THRESHOLD, toolCall: true }, {}] });
			await prompt(h, "next question");
			expect(h.turns).toHaveLength(2);
			expect(h.summaries).toBe(0);
			expect(count(h.turns[1]!, MARK)).toBe(4);
		});
	});

	describe("(2) the recovery band a compaction must reach is the chain's", () => {
		/** Tokens of one seeded message by the session's tokenizer: the context of ten seeded messages, over ten. */
		async function seededMessageTokens(): Promise<number> {
			const probe = rig({ seeded: 10 });
			const tokens = probe.live.getContextUsage()?.tokens ?? 0;
			await probe.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return tokens / 10;
		}

		/**
		 * A session with a stored history of about 1.5 times the live model's threshold, whatever the tokenizer: every
		 * check, the chain's or the live model's, compacts it before the request, so only the band tells them apart.
		 */
		async function bandRig(chains?: Record<string, string[]>): Promise<Rig> {
			const perMessage = await seededMessageTokens();
			const seeded = 2 * Math.ceil((1.5 * BAND_LIVE_THRESHOLD) / perMessage / 2);
			const windows = { live: BAND_LIVE_WINDOW, fallback: BAND_FALLBACK_WINDOW };
			const h = rig({ chains, seeded, keepRecentTokens: KEPT, windows });
			// The state: the history is over the live model's threshold and under its window.
			const tokens = h.live.getContextUsage()?.tokens ?? 0;
			expect(tokens).toBeGreaterThan(BAND_LIVE_THRESHOLD);
			expect(tokens).toBeLessThan(BAND_LIVE_WINDOW);
			return h;
		}

		it("(2) a compaction that keeps more than the fallback's band is a dead end", async () => {
			const h = await bandRig(CHAIN);
			await prompt(h, "next question");
			const entries = h.compactions();
			expect(entries.length).toBeGreaterThan(0);
			expect(entries.some(entry => entry.warning !== undefined)).toBe(true);
		}, 30_000);

		it("(2) control: with no chain, the same compaction lands under the live model's band", async () => {
			const h = await bandRig();
			await prompt(h, "next question");
			const entries = h.compactions();
			expect(entries.length).toBeGreaterThan(0);
			expect(entries.filter(entry => entry.warning !== undefined)).toEqual([]);
		}, 30_000);
	});

	describe("(3) the compaction boundaries and the fixed-context gate", () => {
		it("(3) show the fallback's threshold, in percent of the live model's window", () => {
			const h = rig({ chains: CHAIN });
			const boundaries = h.live.compactionBoundaries;
			expect(boundaries).not.toBeNull();
			expect(boundaries!.thresholdPercent).toBeCloseTo((SMALL_THRESHOLD / BIG_WINDOW) * 100, 6);
			expect(boundaries!.speculationPercent).toBeNull();
		});

		it("(3) control: with no chain, they show the live model's threshold", () => {
			const h = rig({});
			expect(h.live.compactionBoundaries?.thresholdPercent).toBeCloseTo(THRESHOLD_PERCENT, 6);
		});

		it("(3) a fixed context over the fallback's recovery band shows no boundaries", () => {
			const h = rig({ chains: CHAIN, systemPrompt: [FILLER.repeat(40)] });
			// The state: the system prompt alone is between the two recovery bands.
			const fixed = h.live.getContextUsage()?.tokens ?? 0;
			expect(fixed).toBeGreaterThan(SMALL_BAND);
			expect(fixed).toBeLessThan(BIG_BAND);
			expect(h.live.compactionBoundaries).toBeNull();
		});

		it("(3) control: with no chain, the same fixed context shows the live model's boundaries", () => {
			const h = rig({ systemPrompt: [FILLER.repeat(40)] });
			expect(h.live.compactionBoundaries?.thresholdPercent).toBeCloseTo(THRESHOLD_PERCENT, 6);
		});

		const FIXED_CONTEXT_WARNING = "Compaction cannot create headroom.";

		it("(3) a threshold pass over the same fixed context stops with the fixed-context warning", async () => {
			const h = rig({ chains: CHAIN, seeded: 40, systemPrompt: [FILLER.repeat(40)] });
			// The state: the context is over the fallback's threshold and under the live model's.
			const tokens = h.live.getContextUsage()?.tokens ?? 0;
			expect(tokens).toBeGreaterThan(SMALL_THRESHOLD);
			expect(tokens).toBeLessThan(BIG_THRESHOLD);
			const notices = noticesOf(h);
			await prompt(h, "next question");
			expect(notices.some(message => message.startsWith(FIXED_CONTEXT_WARNING))).toBe(true);
			expect(h.summaries).toBe(0);
		});

		it("(3) control: with no chain, no threshold pass runs, so no warning shows", async () => {
			const h = rig({ seeded: 40, systemPrompt: [FILLER.repeat(40)] });
			const notices = noticesOf(h);
			await prompt(h, "next question");
			expect(notices.some(message => message.startsWith(FIXED_CONTEXT_WARNING))).toBe(false);
			expect(h.summaries).toBe(0);
		});
	});

	describe("(4) control: overflow detection keeps the live model's window", () => {
		it("(4) a failed request over the fallback's window and under the live model's is no overflow", async () => {
			const h = rig({ chains: CHAIN, seeded: 4, replies: [{ input: OVER_SMALL_WINDOW, error: "boom" }] });
			await prompt(h, "next question");
			expect(h.turns).toHaveLength(1);
			// An overflow would compact and retry; a failure for another reason ends the run as it is.
			expect(h.summaries).toBe(0);
		});
	});

	describe("(5) a retry after an overflow fits the live model's window", () => {
		/**
		 * One short earlier exchange, then a turn whose tool output is over the fallback's prompt budget and whose next
		 * request overflows the live model's window. The mid-run check is off, so the overflow pass is the only one.
		 * `@smol` marks no turn, so smolscan keeps what its fallback picks.
		 */
		function overflowRig(chains?: Record<string, string[]>): { h: Rig; smolCalls: () => number } {
			const smol = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage(""));
			const h = rig({
				chains,
				seeded: 2,
				seededText: "an earlier exchange",
				windows: { live: BAND_LIVE_WINDOW, fallback: BAND_FALLBACK_WINDOW },
				toolOutput: TOOL_OUTPUT,
				smolscan: true,
				midTurnEnabled: false,
				replies: [{ toolCall: true }, { input: OVER_BAND_LIVE_WINDOW, error: "boom" }, {}],
			});
			return { h, smolCalls: () => smol.mock.calls.length };
		}

		async function expectSmolscanRetried(h: Rig, smolCalls: () => number): Promise<void> {
			await prompt(h, "next question");
			expect(smolCalls()).toBe(1);
			expect(h.compactions()[0]?.shortSummary).toStartWith("Smolscan");
			// The request went out again with the smolscan result, and no summary ran before it. (The chain's
			// post-turn threshold check may still compact after the retry: it is the fallback's.)
			expect(h.turns).toHaveLength(3);
			expect(h.summariesAtTurn[2]).toBe(0);
			expect(h.turns[2]).toContain("Marked Transcript");
			expect(h.turns[2]).not.toContain(SUMMARY);
		}

		it("(5) a smolscan result over the fallback's budget and under the live model's is retried", async () => {
			const { h, smolCalls } = overflowRig(CHAIN);
			await expectSmolscanRetried(h, smolCalls);
		}, 30_000);

		it("(5) control: with no chain, the same smolscan result is retried", async () => {
			const { h, smolCalls } = overflowRig();
			await expectSmolscanRetried(h, smolCalls);
		}, 30_000);
	});

	describe("(6) the route list is read only when a pass sizes with it", () => {
		/** One short earlier exchange: no pass compacts it, whatever the window. */
		const SHORT = { chains: CHAIN, seeded: 2, seededText: "an earlier exchange" };
		/** A tool turn with a question queued behind it: the loop delivers the question in the next request. */
		const QUEUED = { ...SHORT, steer: "a queued question", replies: [{ toolCall: true }, {}] };

		it("(6) pre-prompt: auto and idle compaction off, no route list is read before the request", async () => {
			const h = rig({ ...SHORT, autoCompact: false });
			await prompt(h, "next question");
			expect(h.readersAtTurn[0]).toBe(0);
		});

		it("(6) control: with auto compaction on, the pre-prompt threshold reads it", async () => {
			const h = rig(SHORT);
			await prompt(h, "next question");
			expect(h.readersAtTurn[0]).toBeGreaterThan(0);
		});

		it("(6) mid-run: idle and auto compaction off, a queued question's boundary reads no route list", async () => {
			const h = rig({ ...QUEUED, autoCompact: false });
			await prompt(h, "next question");
			// The state: the queued question went out after the tool turn.
			expect(h.turns).toHaveLength(2);
			expect(h.turns[1]).toContain("a queued question");
			expect(h.readers() - h.readersAtTurn[0]!).toBe(0);
		});

		it("(6) control: with idle compaction on, the cold-resume pass at that boundary reads it", async () => {
			const h = rig({ ...QUEUED, autoCompact: false, idleEnabled: true });
			await prompt(h, "next question");
			expect(h.turns).toHaveLength(2);
			expect(h.turns[1]).toContain("a queued question");
			expect(h.readers() - h.readersAtTurn[0]!).toBeGreaterThan(0);
		});
	});

	describe("(7) with auto-compaction off, a failure and the boundaries keep the chain's window", () => {
		/** A fixed context over the fallback's threshold and band, and under the live model's band. */
		const FIXED = [FILLER.repeat(8)];
		/** A system prompt that leaves the context under the fallback's band. */
		const SHORT_PROMPT = ["Test"];
		const FAILED = "Compaction failed:";

		/**
		 * A threshold pass over `FIXED` fails, then a prompt goes out with auto-compaction off, then one with it on
		 * again. `small`: a `before_agent_start` handler gives the prompt with auto-compaction off `SHORT_PROMPT`.
		 * Returns the failures the session showed.
		 */
		async function failuresAcrossToggle(small: boolean): Promise<number> {
			const windows = { live: BAND_LIVE_WINDOW, fallback: BAND_FALLBACK_WINDOW };
			let turnSystemPrompt: string[] | undefined;
			const h = rig({
				chains: CHAIN,
				seeded: 2,
				seededText: "an earlier exchange",
				systemPrompt: FIXED,
				windows,
				turnSystemPrompt: () => turnSystemPrompt,
			});
			// The state: the context is over the fallback's threshold (so over its band) and under the live model's band.
			const tokens = h.live.getContextUsage()?.tokens ?? 0;
			expect(tokens).toBeGreaterThan(BAND_FALLBACK_THRESHOLD);
			expect(tokens).toBeLessThan(BAND_LIVE_BAND);
			const notices = noticesOf(h);
			const failures = () => notices.filter(message => message.startsWith(FAILED)).length;
			await prompt(h, "first question");
			// The state: the threshold pass before the request failed, and the session showed it once.
			expect(failures()).toBe(1);
			h.live.setAutoCompactionEnabled(false);
			if (small) turnSystemPrompt = SHORT_PROMPT;
			await prompt(h, "second question");
			turnSystemPrompt = undefined;
			h.live.setAutoCompactionEnabled(true);
			await prompt(h, "third question");
			// The state: three requests, the second without `FIXED` only when `small`.
			expect(h.systemPrompts.map(systemPrompt => systemPrompt.includes(FIXED[0]!))).toEqual([true, !small, true]);
			return failures();
		}

		it("(7) a failure is kept across auto-compaction off and on while over the fallback's band", async () => {
			expect(await failuresAcrossToggle(false)).toBe(1);
		}, 30_000);

		it("(7) control: under the fallback's band with auto-compaction off, the failure clears", async () => {
			// The cleared failure lets the first prompt with auto-compaction on again run a pass, which fails again.
			expect(await failuresAcrossToggle(true)).toBe(2);
		}, 30_000);

		it("(7) boundaries: with auto-compaction off, none show and no route list is read", () => {
			const h = rig({ chains: CHAIN, autoCompact: false });
			const before = h.readers();
			expect(h.live.compactionBoundaries).toBeNull();
			expect(h.readers() - before).toBe(0);
		});

		it("(7) control: with auto-compaction on, boundaries show and the route list is read", () => {
			const h = rig({ chains: CHAIN });
			const before = h.readers();
			expect(h.live.compactionBoundaries).not.toBeNull();
			expect(h.readers() - before).toBeGreaterThan(0);
		});
	});

	describe("(8) a warm prompt's route walks are bounded", () => {
		/**
		 * Reads of the route list, route walks and registry reads of a second prompt, with no compaction due; the order
		 * is soft alone, so the compaction policy reads no route list. The session is released after it.
		 */
		async function warmPrompt(autoCompact: boolean) {
			const h = rig({
				chains: TWO_FALLBACKS,
				models: [second],
				seeded: 2,
				seededText: "an earlier exchange",
				autoCompact,
			});
			await prompt(h, "first question");
			const [readers, candidates, available] = [h.readers(), h.candidates(), h.available()];
			await prompt(h, "second question");
			const warm = {
				readers: h.readers() - readers,
				candidates: h.candidates() - candidates,
				available: h.available() - available,
			};
			// The state: no compaction ran.
			expect(h.compactions()).toEqual([]);
			expect(h.summaries).toBe(0);
			await h.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return warm;
		}

		it("(8) two window reads, at most 2 route walks and 4 registry reads more than with none", async () => {
			// With auto-compaction off neither threshold check reads the window: the same turn without those reads.
			const none = await warmPrompt(false);
			expect(none.readers).toBe(0);
			const warm = await warmPrompt(true);
			// The pre-prompt threshold check and the post-turn one read it once each.
			expect(warm.readers).toBe(2);
			expect(warm.candidates - none.candidates).toBeLessThanOrEqual(2);
			expect(warm.available - none.available).toBeLessThanOrEqual(4);
		});
	});
});
