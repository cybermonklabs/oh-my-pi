/**
 * Remote compaction and the models a session may move to.
 * - (1) The remote method runs only when every model a run of the session may go to (its fallback chain) can read
 *   its result. Else a later move to such a model stands on an older compaction and sends all the history after it.
 * - (2) A session whose newest compaction the live model cannot read (an OpenAI item, resumed on Claude) does not send
 *   its raw history over the window when its order has no soft: soft runs after the configured methods.
 * - (4) A read of the compaction boundaries, which each subagent progress frame takes, builds its settings once and
 *   passes them to the checks it derives from them, so it walks the routes no more than that build and its window do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactionPreparation, CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistantMsg, userMsg } from "../utilities";

const openai = getBundledModel("openai", "gpt-5.4") as Model;
const openaiOther = getBundledModel("openai", "gpt-5.2") as Model;
const claude = getBundledModel("anthropic", "claude-opus-5-5") as Model;
const ENCRYPTED = "fixture-encrypted-compaction";
/** About 6,500 tokens: makes each seeded message large. */
const FILLER = ` ${"conversation ".repeat(2_000)}`;
const MARK = "SEEDED-MESSAGE-";

const count = (text: string, needle: string) => text.split(needle).length - 1;

/** What the scripted provider answers for a summary request: a native result of the model's provider, or a local one. */
function answer(preparation: CompactionPreparation, model: Model): CompactionResult {
	const base = { firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, details: {} };
	if (preparation.settings.remoteEnabled !== true) return { ...base, summary: "soft summary" };
	if (model.provider === "anthropic") {
		return {
			...base,
			summary: "native summary",
			preserveData: {
				anthropicCompaction: { provider: model.provider, content: "native summary", exactTail: true },
			},
		};
	}
	return {
		...base,
		summary: "Remote compaction preserved provider-native history for this session.",
		preserveData: {
			openaiRemoteCompaction: {
				provider: model.provider,
				replacementHistory: [{ type: "compaction", encrypted_content: ENCRYPTED }],
				compactionItem: { type: "compaction", encrypted_content: ENCRYPTED },
			},
		},
	};
}

describe("remote compaction and the models a session may move to", () => {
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
		settings: Settings;
		/** The session's registry; its `hasConfiguredAuth` answers true until {@link restoreAuth}. */
		registry: ModelRegistry;
		/** Puts back the registry's own `hasConfiguredAuth`, read from its auth storage. */
		restoreAuth(): void;
		/** Reads of the registry's available models (`getAvailable`) so far: one per route walk. */
		availableReads(): number;
		/** One entry per summary request: whether it asked for the provider-native method, and on which provider. */
		summaries: Array<{ remote: boolean; provider: string }>;
		/** The messages of each turn request the live agent sent, as the provider gets them. */
		turns: Array<{ provider: string; text: string }>;
		compactions(): CompactionEntry[];
	}

	function rig(options: {
		start: Model;
		order: string[];
		chains?: Record<string, string[]>;
		autoCompact?: boolean;
		/** `retry.fallbackReturn: compaction`: the settings read walks the routes for the fallback it holds. */
		holdOnFallback?: boolean;
		seed: (manager: SessionManager) => void;
		available: Model[];
	}): Rig {
		tempDir = TempDir.createSync("@pi-compaction-route-readers-");
		const settings = Settings.isolated({
			"compaction.enabled": options.autoCompact ?? false,
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": options.order,
			"compaction.idleMethodOrder": options.order,
			"retry.enabled": false,
			...(options.chains ? { "retry.fallbackChains": options.chains } : {}),
			...(options.holdOnFallback ? { "retry.fallbackReturn": "compaction" } : {}),
		});
		const manager = SessionManager.inMemory();
		options.seed(manager);
		const turns: Rig["turns"] = [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model: options.start,
				systemPrompt: ["Test"],
				tools: [],
				// What a resume loads: the context as the live model reads it.
				messages: manager.buildSessionContext({ model: options.start }).messages as AgentMessage[],
			},
			convertToLlm,
			streamFn: (model, context) => {
				turns.push({ provider: model.provider, text: JSON.stringify(context.messages) });
				const stream = new AssistantMessageEventStream();
				const message: AssistantMessage = {
					...createAssistantMessage("done"),
					api: model.api,
					provider: model.provider,
					model: model.id,
				};
				queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
				return stream;
			},
		});
		const modelRegistry = new ModelRegistry(createInMemoryAuthStorage(), path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		const available = vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(options.available);
		const auth = vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
		const live = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
		session = live;
		const summaries: Rig["summaries"] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation: CompactionPreparation, model: Model): Promise<CompactionResult> => {
				summaries.push({ remote: preparation.settings.remoteEnabled === true, provider: model.provider });
				return answer(preparation, model);
			},
		);
		return {
			live,
			settings,
			registry: modelRegistry,
			restoreAuth: () => auth.mockRestore(),
			availableReads: () => available.mock.calls.length,
			summaries,
			turns,
			compactions: () =>
				live.sessionManager.getEntries().filter((entry): entry is CompactionEntry => entry.type === "compaction"),
		};
	}

	/** Two exchanges, each message about 6,500 tokens, on `model`'s provider. */
	function twoExchanges(model: Model) {
		return (manager: SessionManager) => {
			for (const [index, text] of ["first question", "first answer", "second question", "second answer"].entries()) {
				const message =
					index % 2 === 0
						? userMsg(text + FILLER)
						: { ...assistantMsg(text + FILLER), api: model.api, provider: model.provider, model: model.id };
				manager.appendMessage(message);
			}
		};
	}

	describe("(1) remote runs only when every model of the fallback chain reads its result", () => {
		it("(1) a chain of OpenAI and Claude, order starting with remote: the compaction does not use remote", async () => {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["anthropic/claude-opus-5-5"] },
				seed: twoExchanges(openai),
				available: [openai, claude],
			});
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
			const [entry] = h.compactions();
			expect(entry).toBeDefined();
			expect(compactionModule.canReplayRemoteCompaction(entry!.preserveData, claude)).toBe(true);
		});

		it("(1) control: a chain of OpenAI models only still uses remote", async () => {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["openai/gpt-5.2"] },
				seed: twoExchanges(openai),
				available: [openai, openaiOther],
			});
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: true, provider: "openai" }]);
			const [entry] = h.compactions();
			expect(entry?.preserveData?.openaiRemoteCompaction).toBeDefined();
		});

		it("(1) control: no fallback chain still uses remote", async () => {
			const h = rig({ start: openai, order: ["remote", "soft"], seed: twoExchanges(openai), available: [openai] });
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: true, provider: "openai" }]);
		});
	});

	describe("(2) a newest compaction the live model cannot read", () => {
		/** The window of the Claude model the session resumes on: the raw history is about twice its size. */
		const WINDOW = 200_000;
		const SEEDED = 60;
		const small = { ...claude, contextWindow: WINDOW } as Model;
		/** A configured order with no soft: remote, then handoff, then shake. */
		const ORDER = ["remote", "handoff", "shake"];

		/**
		 * `SEEDED` messages of about 6,500 tokens on OpenAI, then an OpenAI remote compaction of them that keeps the last
		 * exchange, then one more exchange.
		 */
		function openaiCompactedHistory(manager: SessionManager) {
			let keep = "";
			for (let index = 0; index < SEEDED; index++) {
				const text = `${MARK}${index} ${FILLER}`;
				const message =
					index % 2 === 0
						? userMsg(text)
						: { ...assistantMsg(text), api: openai.api, provider: openai.provider, model: openai.id };
				const id = manager.appendMessage(message);
				if (index === SEEDED - 2) keep = id;
			}
			manager.appendCompaction(
				"Remote compaction preserved provider-native history for this session.",
				undefined,
				keep,
				390_000,
				{
					method: "remote",
					tokensAfter: 13_000,
					preserveData: answer(
						{
							firstKeptEntryId: keep,
							tokensBefore: 390_000,
							settings: { remoteEnabled: true },
						} as CompactionPreparation,
						openai,
					).preserveData,
				},
			);
			manager.appendMessage(userMsg("after the compaction"));
			manager.appendMessage({
				...assistantMsg("answer after the compaction"),
				api: openai.api,
				provider: openai.provider,
				model: openai.id,
			});
		}

		it("(2) resumed on Claude: the next request is under the window, after a soft compaction Claude reads", async () => {
			const h = rig({
				start: small,
				order: ORDER,
				autoCompact: true,
				seed: openaiCompactedHistory,
				available: [small],
			});
			// The state: Claude reads the whole raw history, which is over its window.
			const before = JSON.stringify(convertToLlm(h.live.agent.state.messages));
			expect(count(before, MARK)).toBe(SEEDED);
			expect(before.length / 4).toBeGreaterThan(WINDOW);

			await h.live.prompt("next question");

			const [first] = h.turns;
			expect(first?.provider).toBe("anthropic");
			expect(first!.text.length / 4).toBeLessThan(WINDOW);
			expect(count(first!.text, MARK)).toBeLessThan(SEEDED / 2);
			const newest = h.compactions().at(-1)!;
			expect(newest.method).toBe("soft");
			expect(compactionModule.canReplayRemoteCompaction(newest.preserveData, small)).toBe(true);
			expect(h.summaries).toEqual([{ remote: false, provider: "anthropic" }]);
		});

		it("(2) control: an empty order stays empty, so no summary runs while Auto-Compact shows as off", async () => {
			const h = rig({
				start: small,
				order: [],
				autoCompact: true,
				seed: openaiCompactedHistory,
				available: [small],
			});
			expect(h.live.autoCompactionEnabled).toBe(false);
			await h.live.prompt("next question");
			expect(h.summaries).toEqual([]);
			expect(h.compactions().map(entry => entry.method)).toEqual(["remote"]);
		});

		it("(2) control: on OpenAI, which reads the compaction, no summary runs and no raw history goes out", async () => {
			const h = rig({
				start: openai,
				order: ORDER,
				autoCompact: true,
				seed: openaiCompactedHistory,
				available: [openai],
			});
			await h.live.prompt("next question");
			const [first] = h.turns;
			expect(first?.provider).toBe("openai");
			expect(count(first!.text, MARK)).toBeLessThan(SEEDED / 2);
			expect(h.summaries).toEqual([]);
			expect(h.compactions().map(entry => entry.method)).toEqual(["remote"]);
		});
	});

	describe("(3) the models compaction checks are kept between reads of its settings", () => {
		/** Route candidate builds per prompt in this rig before compaction read the route candidates. */
		const BASE_BUILDS_PER_PROMPT = 3;
		/** OpenAI, with a chain to another OpenAI model and to Claude: remote is left out. */
		const MIXED = { "openai/gpt-5.4": ["openai/gpt-5.2", "anthropic/claude-opus-5-5"] };

		it("(3) a prompt builds the route candidates no more often than before compaction read them", async () => {
			const builds = vi.spyOn(TurnRecovery.prototype, "routeCandidates");
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: MIXED,
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther, claude],
			});
			await h.live.prompt("first question");
			// The first read of the session builds the list once.
			expect(builds.mock.calls.length).toBeLessThanOrEqual(BASE_BUILDS_PER_PROMPT + 1);
			builds.mockClear();
			await h.live.prompt("second question");
			expect(builds.mock.calls.length).toBeLessThanOrEqual(BASE_BUILDS_PER_PROMPT);
		});

		it("(3) a change of retry.fallbackChains in the session changes the next read", async () => {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["openai/gpt-5.2"] },
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther, claude],
			});
			// A read keeps the list: OpenAI models only.
			expect(h.live.compactionBoundaries).not.toBeNull();
			cfgRetryFallbackChains.override(h.settings, MIXED);
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
		});

		it("(3) a change of the live model changes the next read", async () => {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: MIXED,
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther, claude],
			});
			// A read keeps the list of gpt-5.4, whose chain goes to Claude.
			expect(h.live.compactionBoundaries).not.toBeNull();
			// gpt-5.2 has no chain: every model it may go to reads its remote compaction.
			h.live.agent.setModel(openaiOther);
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: true, provider: "openai" }]);
		});

		/** Claude's environment keys: the rows below read the registry's own answer for Claude. */
		const CLAUDE_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY"];
		const savedEnv = new Map<string, string | undefined>();

		beforeEach(() => {
			for (const name of CLAUDE_ENV) {
				savedEnv.set(name, process.env[name]);
				delete process.env[name];
			}
		});

		afterEach(() => {
			for (const [name, value] of savedEnv) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			savedEnv.clear();
		});

		/** OpenAI with a chain to Claude only, whose auth the registry itself answers (no key yet). */
		function claudeChainRig(): Rig {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["anthropic/claude-opus-5-5"] },
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, claude],
			});
			h.restoreAuth();
			return h;
		}

		// A runtime API key (`--api-key`, bound to the shared auth storage at an ACP `session/new`) writes no stored
		// login: the list's key keeps every stored-login input, so the answer itself must reach the next read.
		it("(3) a runtime API key added for the Claude route in the session changes the next read", async () => {
			const h = claudeChainRig();
			expect(h.registry.hasConfiguredAuth(claude)).toBe(false);
			// A read keeps the list: Claude has no auth, so every route reads the remote compaction.
			expect(h.live.compactionBoundaries).not.toBeNull();
			h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
			expect(h.registry.hasConfiguredAuth(claude)).toBe(true);
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
		});

		it("(3) a runtime API key removed from the Claude route in the session changes the next read", async () => {
			const h = claudeChainRig();
			h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
			// A read keeps the list with Claude in it: remote is left out.
			expect(h.live.compactionBoundaries).not.toBeNull();
			h.registry.authStorage.keys.removeRuntime("anthropic");
			expect(h.registry.hasConfiguredAuth(claude)).toBe(false);
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: true, provider: "openai" }]);
		});

		it("(3) a configured-auth answer that changes with no stored login changes the next read", async () => {
			// As an alias environment key or a pause of a provider with no stored credential does.
			const h = claudeChainRig();
			let claudeAuth = false;
			vi.spyOn(h.registry, "hasConfiguredAuth").mockImplementation(
				model => model.provider !== "anthropic" || claudeAuth,
			);
			expect(h.live.compactionBoundaries).not.toBeNull();
			claudeAuth = true;
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
		});
	});

	describe("(4) a read of the compaction boundaries builds its settings once", () => {
		it("(4) a warm read walks at most three times: the held fallback, the settings' readers and the window's", () => {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["openai/gpt-5.2"] },
				autoCompact: true,
				holdOnFallback: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther],
			});
			const warm = h.live.compactionBoundaries;
			// The state: the read reaches every check, the speculation boundary included.
			expect(warm?.speculationPercent).toBeGreaterThan(0);
			const before = h.availableReads();
			expect(h.live.compactionBoundaries).toEqual(warm);
			expect(h.availableReads() - before).toBeLessThanOrEqual(3);
		});
	});
});
