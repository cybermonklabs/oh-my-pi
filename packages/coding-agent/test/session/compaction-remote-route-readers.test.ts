/**
 * Remote compaction and the models a session may move to.
 * - (1) The remote method runs only when every model a run of the session may go to (its fallback chain) can read
 *   its result. Else a later move to such a model stands on an older compaction and sends all the history after it.
 * - (2) A session whose newest compaction the live model cannot read (an OpenAI item, resumed on Claude) does not send
 *   its raw history over the window when its order has no soft: soft runs after the configured methods.
 * - (3) Compaction checks those models where it chooses a method, the idle orders too, not at every read of its
 *   settings: a prompt with no compaction due runs no check, and a change of an input of the walk shows at the next.
 *   A pass that goes on after a failed method keeps the order it began with. A remote run, automatic or manual, checks
 *   them again as each request goes out (its dispatch hook) and as it commits its result, and stops at a refusal.
 *   The result a request makes is the candidate's (the compactor's), not the live model's: the candidate's format is
 *   what the models must read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactionPreparation, CompactionResult, SummaryOptions } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { type SendPolicy, SendRefusedError } from "@oh-my-pi/pi-ai/utils/send-policy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionRemoteEndpoint } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { responsesTextAnswer } from "../helpers/openai-gateway";
import { assistantMsg, userMsg } from "../utilities";

const openai = getBundledModel("openai", "gpt-5.4") as Model;
const openaiOther = getBundledModel("openai", "gpt-5.2") as Model;
const claude = getBundledModel("anthropic", "claude-opus-5-5") as Model;
const ENCRYPTED = "fixture-encrypted-compaction";
/** About 6,500 tokens: makes each seeded message large. */
const FILLER = ` ${"conversation ".repeat(2_000)}`;
const MARK = "SEEDED-MESSAGE-";

const count = (text: string, needle: string) => text.split(needle).length - 1;
/** compact() as the module exports it, before a rig spies on it. */
const realCompact = compactionModule.compact;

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
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(options.available);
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

	describe("(3) compaction walks the models a session may move to where it chooses a method", () => {
		/** OpenAI, with a chain to another OpenAI model and to Claude: remote is left out. */
		const MIXED = { "openai/gpt-5.4": ["openai/gpt-5.2", "anthropic/claude-opus-5-5"] };
		/**
		 * A prompt size for `bridgeCompactionEstimate`, a read that walks the routes and chooses no compaction: it
		 * answers only while remote is in the order it reads.
		 */
		const BRIDGE_PROMPT = 1_000;

		it("(3) a prompt with remote in the order builds the route candidates no more often than with soft alone", async () => {
			/** Route candidate builds of the first and of the second prompt of a session with `order`. */
			async function builds(order: string[]): Promise<number[]> {
				const spy = vi.spyOn(TurnRecovery.prototype, "routeCandidates");
				const h = rig({
					start: openai,
					order,
					chains: MIXED,
					autoCompact: true,
					seed: twoExchanges(openai),
					available: [openai, openaiOther, claude],
				});
				spy.mockClear();
				await h.live.prompt("first question");
				const first = spy.mock.calls.length;
				spy.mockClear();
				await h.live.prompt("second question");
				const second = spy.mock.calls.length;
				spy.mockRestore();
				await h.live.dispose();
				session = undefined;
				tempDir?.removeSync();
				tempDir = undefined;
				return [first, second];
			}
			// The builds with soft alone are the turns' own: no compaction is due, so compaction adds none.
			const soft = await builds(["soft"]);
			const remote = await builds(["remote", "soft"]);
			expect(soft[1]).toBeGreaterThan(0);
			expect(remote[0]).toBeLessThanOrEqual(soft[0]);
			expect(remote[1]).toBeLessThanOrEqual(soft[1]);
		});

		it("(3) prompts with remote in the order and no compaction due run no remote-replay check", async () => {
			const replayChecks = vi.spyOn(compactionModule, "canReplayRemoteCompactionFrom");
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: MIXED,
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther, claude],
			});
			await h.live.prompt("first question");
			await h.live.prompt("second question");
			// The boundary preview reads the configured order: it runs no check either.
			expect(h.live.compactionBoundaries).not.toBeNull();
			expect(replayChecks).not.toHaveBeenCalled();
			// Control: choosing a compaction method runs the check.
			await h.live.compact();
			expect(replayChecks).toHaveBeenCalled();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
		});

		it("(3) a change of retry.fallbackChains in the session changes the next walk", async () => {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["openai/gpt-5.2"] },
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther, claude],
			});
			// A walk before the change: OpenAI models only, so remote stays in the order.
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeDefined();
			cfgRetryFallbackChains.override(h.settings, MIXED);
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeUndefined();
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
		});

		it("(3) a change of the live model changes the next walk", async () => {
			const h = rig({
				start: openai,
				order: ["remote", "soft"],
				chains: MIXED,
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther, claude],
			});
			// A walk before the change: gpt-5.4's chain goes to Claude, so remote is left out.
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeUndefined();
			// gpt-5.2 has no chain: every model it may go to reads its remote compaction.
			h.live.agent.setModel(openaiOther);
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeDefined();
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
		// login: a read of the boundaries before the change must not keep the old answer for the next compaction.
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

		// A runtime API key (`--api-key`, bound to the shared auth storage at an ACP `session/new`) writes no stored
		// login: only a walk at the read sees it.
		it("(3) a runtime API key added for the Claude route in the session changes the next walk", async () => {
			const h = claudeChainRig();
			expect(h.registry.hasConfiguredAuth(claude)).toBe(false);
			// A walk before the change: Claude has no auth, so every route reads the remote compaction.
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeDefined();
			h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
			expect(h.registry.hasConfiguredAuth(claude)).toBe(true);
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeUndefined();
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
		});

		it("(3) a runtime API key removed from the Claude route in the session changes the next walk", async () => {
			const h = claudeChainRig();
			h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
			// A walk before the change, with Claude in it: remote is left out.
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeUndefined();
			h.registry.authStorage.keys.removeRuntime("anthropic");
			expect(h.registry.hasConfiguredAuth(claude)).toBe(false);
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeDefined();
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: true, provider: "openai" }]);
		});

		it("(3) a configured-auth answer that changes with no stored login changes the next walk", async () => {
			// As an alias environment key or a pause of a provider with no stored credential does.
			const h = claudeChainRig();
			let claudeAuth = false;
			vi.spyOn(h.registry, "hasConfiguredAuth").mockImplementation(
				model => model.provider !== "anthropic" || claudeAuth,
			);
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeDefined();
			claudeAuth = true;
			expect(h.live.bridgeCompactionEstimate(BRIDGE_PROMPT)).toBeUndefined();
			await h.live.compact();
			expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
		});

		// The idle timer passes its own order (the warm-prefix methods of `compaction.idleMethodOrder`), and an idle
		// pass without one reads the idle order: neither is `methodOrder`, and each gets its check.
		it("(3) idle compaction does not use remote while a route of the session cannot read it", async () => {
			for (const methods of [["remote", "soft"] as const, undefined]) {
				const h = claudeChainRig();
				h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
				await h.live.runIdleCompaction({ methods: methods && [...methods], trigger: "idle-timer" });
				expect(h.summaries).toEqual([{ remote: false, provider: "openai" }]);
				await h.live.dispose();
				session = undefined;
				tempDir?.removeSync();
				tempDir = undefined;
			}
		});

		it("(3) control: with a chain of OpenAI models only, idle compaction uses remote", async () => {
			for (const methods of [["remote", "soft"] as const, undefined]) {
				const h = rig({
					start: openai,
					order: ["remote", "soft"],
					chains: { "openai/gpt-5.4": ["openai/gpt-5.2"] },
					autoCompact: true,
					seed: twoExchanges(openai),
					available: [openai, openaiOther, claude],
				});
				await h.live.runIdleCompaction({ methods: methods && [...methods], trigger: "idle-timer" });
				expect(h.summaries).toEqual([{ remote: true, provider: "openai" }]);
				await h.live.dispose();
				session = undefined;
				tempDir?.removeSync();
				tempDir = undefined;
			}
		});

		/** Runs an idle pass on the Claude chain whose remote request fails; `whileRemoteRuns` runs during it. */
		async function idleAfterFailedRemote(
			methods: readonly ("remote" | "soft")[] | undefined,
			whileRemoteRuns: (h: Rig) => void,
		) {
			const h = claudeChainRig();
			vi.spyOn(compactionModule, "compact").mockImplementationOnce(
				async (preparation: CompactionPreparation, model: Model) => {
					h.summaries.push({ remote: preparation.settings.remoteEnabled === true, provider: model.provider });
					whileRemoteRuns(h);
					throw new Error("remote compaction failed");
				},
			);
			await h.live.runIdleCompaction({ methods: methods && [...methods], trigger: "idle-timer" });
			const result = { summaries: [...h.summaries], compactions: h.compactions().map(entry => entry.summary) };
			await h.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return result;
		}

		// A failed method hands the pass to the next index of its order. Claude joining while remote runs must not
		// take remote out from under that index, which would move it past soft.
		it("(3) idle compaction runs soft after remote fails while a route that cannot read it joins", async () => {
			for (const methods of [["remote", "soft"] as const, undefined]) {
				const result = await idleAfterFailedRemote(methods, h =>
					h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key"),
				);
				expect(result.summaries).toEqual([
					{ remote: true, provider: "openai" },
					{ remote: false, provider: "openai" },
				]);
				expect(result.compactions).toEqual(["soft summary"]);
			}
		});

		it("(3) control: with no route joining, idle compaction runs soft after remote fails", async () => {
			for (const methods of [["remote", "soft"] as const, undefined]) {
				const result = await idleAfterFailedRemote(methods, () => {});
				expect(result.summaries).toEqual([
					{ remote: true, provider: "openai" },
					{ remote: false, provider: "openai" },
				]);
				expect(result.compactions).toEqual(["soft summary"]);
			}
		});

		/** Runs an idle pass on the Claude chain whose remote request succeeds; `whileRemoteRuns` runs during it. */
		async function idleAfterRemoteResult(
			methods: readonly ("remote" | "soft")[] | undefined,
			whileRemoteRuns: (h: Rig) => void,
		) {
			const h = claudeChainRig();
			vi.spyOn(compactionModule, "compact").mockImplementationOnce(
				async (preparation: CompactionPreparation, model: Model) => {
					h.summaries.push({ remote: preparation.settings.remoteEnabled === true, provider: model.provider });
					whileRemoteRuns(h);
					return answer(preparation, model);
				},
			);
			await h.live.runIdleCompaction({ methods: methods && [...methods], trigger: "idle-timer" });
			const result = { summaries: [...h.summaries], methods: h.compactions().map(entry => entry.method) };
			await h.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return result;
		}

		// A route that joins while the remote request runs cannot read its result: the pass drops it and goes on.
		it("(3) idle compaction does not commit a remote result made while a route that cannot read it joined", async () => {
			for (const methods of [["remote", "soft"] as const, undefined]) {
				const result = await idleAfterRemoteResult(methods, h =>
					h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key"),
				);
				expect(result.summaries).toEqual([
					{ remote: true, provider: "openai" },
					{ remote: false, provider: "openai" },
				]);
				expect(result.methods).toEqual(["soft"]);
			}
		});

		it("(3) control: with no route joining, idle compaction commits its remote result", async () => {
			for (const methods of [["remote", "soft"] as const, undefined]) {
				const result = await idleAfterRemoteResult(methods, () => {});
				expect(result.summaries).toEqual([{ remote: true, provider: "openai" }]);
				expect(result.methods).toEqual(["remote"]);
			}
		});

		type Request = { remote: boolean; model: string };

		/**
		 * Runs `pass` on the Claude chain with two remote candidates, gpt-5.2 (the live model's compaction model) and
		 * then gpt-5.4. A summary request goes out once its dispatch hook lets it go, as a transport sends it: `calls`
		 * lists each summary call, `sent` each request that went out. In the first remote call, Claude's key is added
		 * before its request goes out (`join: "before-send"`, while it is built) or after (`"after-send"`), the process
		 * is paused after its dispatch hold let it go (`pause`, resumed once its send policy answered), and the request
		 * fails with `fail`. Other requests succeed.
		 */
		async function twoCandidates(
			pass: (h: Rig) => Promise<unknown>,
			script: { join?: "before-send" | "after-send"; pause?: boolean; fail?: boolean },
		) {
			const h = rig({
				start: { ...openai, compactionModel: "openai/gpt-5.2" },
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["anthropic/claude-opus-5-5"] },
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [openai, openaiOther, claude],
			});
			h.restoreAuth();
			const join = () => h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
			const calls: Request[] = [];
			const sent: Request[] = [];
			vi.spyOn(compactionModule, "compact").mockImplementation(
				async (
					preparation: CompactionPreparation,
					model: Model,
					_key: unknown,
					_instructions?: string,
					_signal?: AbortSignal,
					options?: SummaryOptions,
				) => {
					const request = { remote: preparation.settings.remoteEnabled === true, model: model.id };
					const first = request.remote && !calls.some(call => call.remote);
					calls.push(request);
					if (first && script.join === "before-send") join();
					// A transport asks the dispatch hold, then the attempt's send policy as the request goes out; compact()
					// reports a native request that did not go out as a native failure.
					try {
						await options?.beforeDispatch?.();
						if (first && script.pause) agentPauseGate.pause();
						options?.attempt?.policy.admit();
					} catch (error) {
						throw request.remote ? new compactionModule.NativeCompactionError(error) : error;
					} finally {
						if (first && script.pause) agentPauseGate.resume();
					}
					sent.push(request);
					if (first && script.join === "after-send") join();
					if (first && script.fail) throw new Error("remote compaction failed");
					return answer(preparation, model);
				},
			);
			await pass(h);
			const result = { calls, sent, methods: h.compactions().map(entry => entry.method) };
			await h.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return result;
		}

		const IDLE_ORDERS = [["remote", "soft"] as const, undefined];
		const idle = (methods: readonly ("remote" | "soft")[] | undefined) => (h: Rig) =>
			h.live.runIdleCompaction({ methods: methods && [...methods], trigger: "idle-timer" });
		const manual = (h: Rig) => h.live.compact();
		const REMOTE_52 = { remote: true, model: "gpt-5.2" };
		const REMOTE_54 = { remote: true, model: "gpt-5.4" };
		/** A soft request, on whichever model summarizes. */
		const SOFT = { remote: false, model: expect.any(String) };

		it("(3) a remote run sends no request to its next candidate once a route that cannot read it joined", async () => {
			for (const methods of IDLE_ORDERS) {
				const result = await twoCandidates(idle(methods), { join: "after-send", fail: true });
				// The next candidate's attempt is refused as it binds the format it makes, before its request is built:
				// the refusal ends the method.
				expect(result.calls).toEqual([REMOTE_52, SOFT]);
				expect(result.sent).toEqual([REMOTE_52, SOFT]);
				expect(result.methods).toEqual(["soft"]);
			}
		});

		it("(3) control: with no route joining, a remote run sends its request to the next candidate", async () => {
			for (const methods of IDLE_ORDERS) {
				const result = await twoCandidates(idle(methods), { fail: true });
				expect(result.sent).toEqual([REMOTE_52, REMOTE_54]);
				expect(result.methods).toEqual(["remote"]);
			}
		});

		// The method was chosen with every route reading remote; the request then waits on the build (the live context,
		// a key, image descriptions) before it goes out.
		it("(3) a remote run sends no request once a route that cannot read it joined while it was built", async () => {
			for (const methods of IDLE_ORDERS) {
				const result = await twoCandidates(idle(methods), { join: "before-send" });
				// The refusal ends the method: no other candidate is asked.
				expect(result.calls).toEqual([REMOTE_52, SOFT]);
				expect(result.sent).toEqual([SOFT]);
				expect(result.methods).toEqual(["soft"]);
			}
		});

		it("(3) control: with no route joining, a remote run sends its first request and commits it", async () => {
			for (const methods of IDLE_ORDERS) {
				const result = await twoCandidates(idle(methods), {});
				expect(result.sent).toEqual([REMOTE_52]);
				expect(result.methods).toEqual(["remote"]);
			}
		});

		it("(3) a manual compaction sends no remote request once a route that cannot read it joined while it was built", async () => {
			const result = await twoCandidates(manual, { join: "before-send" });
			expect(result.calls).toEqual([REMOTE_52, SOFT]);
			expect(result.sent).toEqual([SOFT]);
			expect(result.methods).toEqual(["soft"]);
		});

		it("(3) a manual compaction does not commit a remote result made while a route that cannot read it joined", async () => {
			const result = await twoCandidates(manual, { join: "after-send" });
			expect(result.sent).toEqual([REMOTE_52, SOFT]);
			expect(result.methods).toEqual(["soft"]);
		});

		it("(3) control: with no route joining, a manual compaction sends its remote request and commits it", async () => {
			const result = await twoCandidates(manual, {});
			expect(result.sent).toEqual([REMOTE_52]);
			expect(result.methods).toEqual(["remote"]);
		});

		// The hold let the request go, then the process paused before it went out: the send policy refuses it without
		// recording it, and the next candidate's request waits at a fresh hold and goes out after the resume.
		it.each([
			["a manual compaction", manual],
			["an idle compaction", idle(["remote", "soft"])],
		] as const)(
			"(3) %s sends no remote request while paused, and its next candidate's after the resume",
			async (_label, pass) => {
				const result = await twoCandidates(pass, { pause: true });
				expect(result.calls).toEqual([REMOTE_52, REMOTE_54]);
				expect(result.sent).toEqual([REMOTE_54]);
				expect(result.methods).toEqual(["remote"]);
			},
		);

		/**
		 * The same two candidates through the real compact() and its owned transport (OpenAI V1 compaction over the
		 * global fetch, which answers each request with a compaction). The session's dispatch hold is asked as each
		 * request goes out: its first ask lets the first request go, then the process pauses before the send. A later ask
		 * that the pause holds resumes the process in its next microtask. Returns the holds' story, the model of each
		 * request that reached the fetch, and the methods committed.
		 */
		async function pausedAtTheTransport(pass: (h: Rig) => Promise<unknown>) {
			const v1 = (model: Model): Model => ({
				...model,
				remoteCompaction: { ...model.remoteCompaction, enabled: true, v2StreamingEnabled: false },
			});
			const first = v1(openaiOther);
			const second = v1(openai);
			const h = rig({
				start: { ...second, compactionModel: "openai/gpt-5.2" },
				order: ["remote", "soft"],
				autoCompact: true,
				seed: twoExchanges(openai),
				available: [second, first],
			});
			// The real compact() takes its key from the registry's resolver, which reads the auth storage.
			h.registry.authStorage.keys.setRuntime("openai", "openai-test-key");
			vi.spyOn(compactionModule, "compact").mockImplementation(realCompact);
			const posts: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation((async (
				_input: string | URL | Request,
				init?: RequestInit,
			) => {
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string }) : {};
				posts.push(body.model ?? "unknown");
				return Response.json({ output: [{ type: "compaction", encrypted_content: ENCRYPTED }] });
			}) as unknown as typeof fetch);
			const steps: string[] = [];
			let asks = 0;
			const realHold = agentPauseGate.dispatchHold.bind(agentPauseGate);
			vi.spyOn(agentPauseGate, "dispatchHold").mockImplementation((signal, next) => {
				const hold = realHold(signal, next);
				return () => {
					const ask = ++asks;
					const held = hold();
					steps.push(held ? `ask ${ask} held` : `ask ${ask} open`);
					if (ask === 1) {
						agentPauseGate.pause();
						steps.push("paused");
					} else if (held) {
						queueMicrotask(() => {
							steps.push("resumed");
							agentPauseGate.resume();
						});
					}
					return held;
				};
			});
			try {
				await pass(h);
			} finally {
				agentPauseGate.resume();
			}
			const result = { steps, posts, methods: h.compactions().map(entry => entry.method) };
			await h.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return result;
		}

		// The first request is refused by its attempt's send policy at the send, unrecorded: nothing reaches the fetch.
		// The next candidate's request waits at a fresh hold and goes out once the process resumes.
		it.each([
			["a manual compaction", manual],
			["an idle compaction", idle(["remote", "soft"])],
		] as const)(
			"(3) at the real transport, %s sends nothing while paused, then the next candidate",
			async (_label, pass) => {
				const result = await pausedAtTheTransport(pass);
				expect(result.steps).toEqual(["ask 1 open", "paused", "ask 2 held", "resumed", "ask 3 open"]);
				expect(result.posts).toEqual(["gpt-5.4"]);
				expect(result.methods).toEqual(["remote"]);
			},
		);

		const ENDPOINT = "https://compaction.example.test/summarize";

		/**
		 * A session whose compaction model is OpenAI gpt-5.2 (V1 compaction), through the real compact() over the global
		 * fetch. The live model reads its own compaction, so the method order keeps remote; the candidate that makes the
		 * result is gpt-5.2. With `claude`, the live model's chain goes on to Claude, which has no key: with "join" it
		 * gets one as the first request's dispatch hold lets it go. compact() chose its native lane then (while a reader
		 * cannot read an opaque result, it makes a portable summary instead), and the owned transport asks the attempt's
		 * send policy right after the hold. Returns each request that reached the fetch (the endpoint, or the host and
		 * the model), the methods committed and the notices.
		 */
		async function openaiCompactor(
			pass: (h: Rig) => Promise<unknown>,
			options: { live: Model; endpoint?: boolean; claude?: "chain" | "join" },
		) {
			const compactor: Model = {
				...openaiOther,
				remoteCompaction: { ...openaiOther.remoteCompaction, enabled: true, v2StreamingEnabled: false },
			};
			const h = rig({
				start: { ...options.live, compactionModel: "openai/gpt-5.2" },
				order: ["remote", "soft"],
				...(options.claude && { chains: { "openai/gpt-5.4": ["anthropic/claude-opus-5-5"] } }),
				seed: twoExchanges(options.live),
				available: options.claude ? [options.live, compactor, claude] : [options.live, compactor],
			});
			if (options.claude) h.restoreAuth();
			// The real compact() takes its key from the registry's resolver, which reads the auth storage.
			h.registry.authStorage.keys.setRuntime("openai", "openai-test-key");
			if (options.endpoint) cfgCompactionRemoteEndpoint.override(h.settings, ENDPOINT);
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model, ...rest) =>
				preparation.settings.remoteEnabled === true
					? realCompact({ ...preparation, isSplitTurn: false, turnPrefixMessages: [] }, model, ...rest)
					: answer(preparation, model),
			);
			if (options.claude === "join") {
				const realHold = agentPauseGate.dispatchHold.bind(agentPauseGate);
				let joined = false;
				vi.spyOn(agentPauseGate, "dispatchHold").mockImplementation((signal, next) => {
					const hold = realHold(signal, next);
					return () => {
						if (!joined) {
							joined = true;
							h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
						}
						return hold();
					};
				});
			}
			const requests: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation((async (
				input: string | URL | Request,
				init?: RequestInit,
			) => {
				const url = input instanceof Request ? input.url : input.toString();
				if (url.startsWith(ENDPOINT)) {
					requests.push("endpoint");
					return Response.json({ summary: "endpoint summary" });
				}
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string }) : {};
				requests.push(`${new URL(url).host} ${body.model ?? "unknown"}`);
				return Response.json({ output: [{ type: "compaction", encrypted_content: ENCRYPTED }] });
			}) as unknown as typeof fetch);
			const notices: string[] = [];
			h.live.subscribe(event => {
				if (event.type === "notice") notices.push(event.message);
			});
			await pass(h);
			const result = { requests, methods: h.compactions().map(entry => entry.method), notices };
			await h.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return result;
		}

		// Claude reads its own compaction, not OpenAI's item: once it joins, the owned transport's send policy refuses
		// the candidate's request at the send, records the refusal and ends the remote method: nothing reaches OpenAI.
		it.each([
			["a manual compaction", manual],
			["an idle compaction", idle(["remote", "soft"])],
		] as const)(
			"(3) at the real transport, %s sends no request once Claude joins as its hold lets it go, and runs soft",
			async (_label, pass) => {
				const result = await openaiCompactor(pass, { live: openai, claude: "join" });
				expect(result.requests).toEqual([]);
				expect(result.methods).toEqual(["soft"]);
			},
		);

		it("(3) at the real transport, the refusal names the route that cannot read and the compaction model", async () => {
			const result = await openaiCompactor(manual, { live: openai, claude: "join" });
			expect(result.notices).toContainEqual(
				expect.stringMatching(
					/^remote compaction failed \(.*claude-opus-5-5 cannot read a remote compaction made by .*gpt-5\.2\); trying the next preferred method$/,
				),
			);
		});

		it("(3) control: with Claude in the chain and no key, the compaction model's request goes out and commits", async () => {
			const result = await openaiCompactor(manual, { live: openai, claude: "chain" });
			expect(result.requests).toEqual(["api.openai.com gpt-5.2"]);
			expect(result.methods).toEqual(["remote"]);
		});

		it("(3) control: with a compaction endpoint, Claude's OpenAI compaction model sends its portable summary there", async () => {
			const result = await openaiCompactor(manual, { live: claude, endpoint: true });
			expect(result.requests).toEqual(["endpoint", "endpoint"]);
			expect(result.methods).toEqual(["remote"]);
		});

		it("(3) control: on OpenAI, which reads it, the compaction model's request goes out and commits", async () => {
			const result = await openaiCompactor(manual, { live: openai });
			expect(result.requests).toEqual(["api.openai.com gpt-5.2"]);
			expect(result.methods).toEqual(["remote"]);
		});
	});

	describe("(3) once a candidate selected its native format, a reader that joins later ends the remote method", () => {
		const ENDPOINT = "https://compaction.example.test/summarize";
		const manual = (h: Rig) => h.live.compact();
		const idle = (h: Rig) => h.live.runIdleCompaction({ methods: ["remote", "soft"], trigger: "idle-timer" });
		const OVERFLOW = {
			error: {
				message: "Your input exceeds the context window of this model.",
				type: "invalid_request_error",
				code: "context_length_exceeded",
			},
		};
		/** A V2 rejection that is neither retried nor an overflow. */
		const REJECTED = {
			error: {
				message: "Unsupported parameter: 'store'.",
				type: "invalid_request_error",
				code: "unsupported_parameter",
			},
		};

		/**
		 * gpt-5.4 compacts with gpt-5.2 (OpenAI native compaction: V1, or V2 over HTTP and then V1) through the real
		 * compact() over the global fetch, which also answers the portable summary requests; soft is stubbed. The chain
		 * goes on to Claude, which has no key until it joins. `join` says where: "compact" as compact() starts (the
		 * candidate bound its native format before), "v2" in the handler of the V2 request, "v1" or "overflow" in the
		 * handler of the whole V1 request, "projection" at the `projectionView`-th branch view read after compact()
		 * returned (a probe run names the commit's own projection: `branchViewsBeforeAppend`), or "never". With
		 * `v2` the V2 request is rejected (400, not overflow); with `v1Reject` the first V1 request is rejected the same
		 * way; with `overflow` it is answered with a context overflow; with `refuseWhole` the attempt's policy records and
		 * throws a typed refusal whose text reads as that overflow; with `refuseAdmission` the first admission of the
		 * attempt's policy throws that typed refusal once, unrecorded, before any request reaches the fetch (the
		 * builds done by then are returned as `refusedAfterBuilds`). With `latchAfter` a refusal is recorded once compact()
		 * returned its result, while every reader can still read it. Returns the requests that reached the fetch, the
		 * live contexts compact() built (counted at the host boundary every build passes), the methods committed, the
		 * notices, whether the projection join ran, and the branch views read from compact()'s return to the first
		 * compaction append.
		 */
		async function lateReader(
			pass: (h: Rig) => Promise<unknown>,
			options: {
				join: "never" | "compact" | "v2" | "v1" | "overflow" | "projection";
				endpoint?: boolean;
				v2?: boolean;
				v1Reject?: boolean;
				overflow?: boolean;
				refuseWhole?: boolean;
				refuseAdmission?: boolean;
				latchAfter?: boolean;
				projectionView?: number;
			},
		) {
			const compactor: Model = {
				...openaiOther,
				preferWebsockets: false,
				remoteCompaction: {
					...openaiOther.remoteCompaction,
					enabled: true,
					v2StreamingEnabled: options.v2 === true,
				},
			};
			const h = rig({
				start: { ...openai, compactionModel: "openai/gpt-5.2" },
				order: ["remote", "soft"],
				chains: { "openai/gpt-5.4": ["anthropic/claude-opus-5-5"] },
				seed: twoExchanges(openai),
				available: [openai, compactor, claude],
			});
			h.restoreAuth();
			// The real compact() takes its key from the registry's resolver, which reads the auth storage.
			h.registry.authStorage.keys.setRuntime("openai", "openai-test-key");
			if (options.endpoint) cfgCompactionRemoteEndpoint.override(h.settings, ENDPOINT);
			const join = () => h.registry.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
			let liveBuilds = 0;
			let compacted = false;
			let attemptPolicy: SendPolicy | undefined;
			let refusedAfterBuilds: number | undefined;
			vi.spyOn(compactionModule, "compact").mockImplementation(
				async (preparation, model, key, instructions, signal, summary) => {
					if (preparation.settings.remoteEnabled !== true) return answer(preparation, model);
					if (options.join === "compact") join();
					attemptPolicy = summary?.attempt?.policy;
					if (options.refuseAdmission && attemptPolicy) {
						const policy = attemptPolicy;
						const admit = policy.admit.bind(policy);
						vi.spyOn(policy, "admit").mockImplementation(() => {
							if (refusedAfterBuilds !== undefined) return admit();
							refusedAfterBuilds = liveBuilds;
							// Typed, and not recorded: readers stay compatible and the latch stays empty.
							throw new SendRefusedError(OVERFLOW.error.message);
						});
					}
					const build = summary?.buildProviderContext;
					const counted = build && {
						...summary,
						buildProviderContext: (...args: Parameters<NonNullable<typeof build>>) => {
							liveBuilds++;
							return build(...args);
						},
					};
					try {
						const result = await realCompact(
							{ ...preparation, isSplitTurn: false, turnPrefixMessages: [] },
							model,
							key,
							instructions,
							signal,
							counted || summary,
						);
						if (options.latchAfter) {
							try {
								attemptPolicy?.refuse(new SendRefusedError("a refusal recorded after the result was made"));
							} catch {}
						}
						return result;
					} finally {
						compacted = true;
					}
				},
			);
			// The branch views read after compact() returned, up to the first compaction append: the last of them is the
			// commit's own projection of the compacted context, which a probe run without a join counts.
			const manager = h.live.sessionManager;
			const branchView = manager.getModelBranchView.bind(manager);
			const appendCompaction = manager.appendCompaction.bind(manager);
			let branchViews = 0;
			let branchViewsBeforeAppend: number | undefined;
			let joined = false;
			vi.spyOn(manager, "getModelBranchView").mockImplementation(() => {
				if (compacted && branchViewsBeforeAppend === undefined) {
					branchViews++;
					if (options.join === "projection" && branchViews === options.projectionView) {
						joined = true;
						join();
					}
				}
				return branchView();
			});
			vi.spyOn(manager, "appendCompaction").mockImplementation((...args) => {
				if (compacted && branchViewsBeforeAppend === undefined) branchViewsBeforeAppend = branchViews;
				return appendCompaction(...args);
			});
			const requests: string[] = [];
			let v2Pending = options.v2 === true;
			let overflowPending = options.overflow === true;
			let v1RejectPending = options.v1Reject === true;
			let refusePending = options.refuseWhole === true;
			let summaries = 0;
			vi.spyOn(globalThis, "fetch").mockImplementation((async (
				input: string | URL | Request,
				init?: RequestInit,
			) => {
				const url = input instanceof Request ? input.url : input.toString();
				if (url.startsWith(ENDPOINT)) {
					requests.push("endpoint");
					return Response.json({ summary: "endpoint summary" });
				}
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string }) : {};
				if (url.endsWith("/responses/compact")) {
					requests.push(`v1 ${body.model ?? "unknown"}`);
					if (refusePending) {
						refusePending = false;
						if (!attemptPolicy) throw new Error("the whole V1 request ran outside an attempt");
						attemptPolicy.refuse(new SendRefusedError(OVERFLOW.error.message));
					}
					if (overflowPending) {
						overflowPending = false;
						if (options.join === "overflow") join();
						return Response.json(OVERFLOW, { status: 400 });
					}
					if (v1RejectPending) {
						v1RejectPending = false;
						if (options.join === "v1") join();
						return Response.json(REJECTED, { status: 400 });
					}
					return Response.json({ output: [{ type: "compaction", encrypted_content: ENCRYPTED }] });
				}
				if (url.endsWith("/responses") && v2Pending) {
					v2Pending = false;
					requests.push(`v2 ${body.model ?? "unknown"}`);
					if (options.join === "v2") join();
					return Response.json(REJECTED, { status: 400 });
				}
				if (url.endsWith("/responses")) {
					requests.push(`summary ${body.model ?? "unknown"}`);
					return responsesTextAnswer(++summaries, "portable summary");
				}
				requests.push(`unexpected ${url}`);
				throw new Error(`Unexpected request to ${url}`);
			}) as unknown as typeof fetch);
			const notices: string[] = [];
			h.live.subscribe(event => {
				if (event.type === "notice") notices.push(event.message);
			});
			await pass(h);
			const result = {
				requests,
				liveBuilds,
				methods: h.compactions().map(entry => entry.method),
				notices,
				joined,
				branchViewsBeforeAppend,
				refusedAfterBuilds,
			};
			await h.live.dispose();
			session = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
			return result;
		}

		it("(3) a reader that joins after the native format was bound ends the method (no endpoint)", async () => {
			const result = await lateReader(manual, { join: "compact" });
			expect(result.methods).toEqual(["soft"]);
			expect(result.requests).toEqual([]);
		});

		it("(3) a reader that joins after the native format was bound ends the method, with an endpoint", async () => {
			const result = await lateReader(manual, { join: "compact", endpoint: true });
			expect(result.methods).toEqual(["soft"]);
			expect(result.requests).toEqual([]);
		});

		it("(3) control: with no join, the candidate's native request goes out and commits", async () => {
			const result = await lateReader(manual, { join: "never", endpoint: true });
			expect(result.requests).toEqual(["v1 gpt-5.2"]);
			expect(result.methods).toEqual(["remote"]);
		});

		it("(3) a reader that joins as V2 is rejected ends the method before V1, even with an endpoint", async () => {
			const result = await lateReader(manual, { join: "v2", v2: true, endpoint: true });
			expect(result.requests).toEqual(["v2 gpt-5.2"]);
			expect(result.methods).toEqual(["soft"]);
		});

		it("(3) control: with no join, V1 follows the rejected V2 request and commits", async () => {
			const result = await lateReader(manual, { join: "never", v2: true, endpoint: true });
			expect(result.requests).toEqual(["v2 gpt-5.2", "v1 gpt-5.2"]);
			expect(result.methods).toEqual(["remote"]);
		});

		it("(3) a reader that joins as V1 is rejected ends the method before the endpoint's summary", async () => {
			const result = await lateReader(manual, { join: "v1", v1Reject: true, endpoint: true });
			expect(result.requests).toEqual(["v1 gpt-5.2"]);
			expect(result.methods).toEqual(["soft"]);
		});

		it("(3) control: with no join, the endpoint's portable summary follows the rejected V1 request", async () => {
			const result = await lateReader(manual, { join: "never", v1Reject: true, endpoint: true });
			expect(result.requests[0]).toBe("v1 gpt-5.2");
			expect(result.requests).toContain("endpoint");
			expect(result.methods).toEqual(["remote"]);
		});

		it("(3) a reader that joins as the whole request overflows ends the method before the prefix build", async () => {
			const result = await lateReader(manual, { join: "overflow", overflow: true });
			expect(result.requests).toEqual(["v1 gpt-5.2"]);
			expect(result.liveBuilds).toBe(1);
			expect(result.methods).toEqual(["soft"]);
		});

		it("(3) control: with no join, the overflowing whole request is followed by the prefix request", async () => {
			const result = await lateReader(manual, { join: "never", overflow: true });
			expect(result.requests).toEqual(["v1 gpt-5.2", "v1 gpt-5.2"]);
			expect(result.liveBuilds).toBe(2);
			expect(result.methods).toEqual(["remote"]);
		});

		it("(P17r) a typed refusal of the whole request whose text reads as an overflow builds no prefix", async () => {
			// The refusal's text alone classifies as a context overflow.
			const refusal = new SendRefusedError(OVERFLOW.error.message);
			expect(AIError.is(AIError.classify(refusal), AIError.Flag.ContextOverflow)).toBe(true);
			const result = await lateReader(manual, { join: "never", refuseWhole: true });
			expect(result.requests).toEqual(["v1 gpt-5.2"]);
			expect(result.liveBuilds).toBe(1);
			expect(result.methods).toEqual(["soft"]);
		});

		it("(P17r) unlatched: an unrecorded typed refusal of the whole request whose text reads as an overflow builds no prefix", async () => {
			const result = await lateReader(manual, { join: "never", refuseAdmission: true });
			// The refusal hit the whole request's admission: its context was built, no prefix yet.
			expect(result.refusedAfterBuilds).toBe(1);
			expect(result.requests).toEqual([]);
			expect(result.liveBuilds).toBe(1);
			expect(result.methods).toEqual(["soft"]);
		});

		it.each([
			["a manual compaction", manual],
			["an idle compaction", idle],
		] as const)(
			"(P18) %s commits no native result once a refusal was recorded, though every reader can read it",
			async (_label, pass) => {
				const result = await lateReader(pass, { join: "never", latchAfter: true });
				expect(result.requests).toEqual(["v1 gpt-5.2"]);
				expect(result.methods).toEqual(["soft"]);
			},
		);

		it.each([
			["a manual compaction", manual],
			["an idle compaction", idle],
		] as const)(
			"(3) %s does not commit a native result once a reader joins as the commit projects it",
			async (_label, pass) => {
				const probe = await lateReader(pass, { join: "never" });
				expect(probe.methods).toEqual(["remote"]);
				expect(probe.branchViewsBeforeAppend).toBeGreaterThan(0);
				const result = await lateReader(pass, {
					join: "projection",
					projectionView: probe.branchViewsBeforeAppend,
				});
				expect(result.joined).toBe(true);
				expect(result.requests).toEqual(["v1 gpt-5.2"]);
				expect(result.methods).toEqual(["soft"]);
			},
		);

		it.each([
			["a manual compaction", manual],
			["an idle compaction", idle],
		] as const)("(3) control: with no join, %s commits its native result", async (_label, pass) => {
			const result = await lateReader(pass, { join: "never" });
			expect(result.requests).toEqual(["v1 gpt-5.2"]);
			expect(result.methods).toEqual(["remote"]);
		});
	});
});
