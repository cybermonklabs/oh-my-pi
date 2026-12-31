/**
 * Remote compaction and the models a session may move to: the remote method runs only when every model a run of the
 * session may go to (its fallback chain) can read its result. Else a later move to such a model stands on an older
 * compaction and sends all the history after it.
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
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistantMsg, userMsg } from "../utilities";

const openai = getBundledModel("openai", "gpt-5.4") as Model;
const openaiOther = getBundledModel("openai", "gpt-5.2") as Model;
const claude = getBundledModel("anthropic", "claude-opus-5-5") as Model;
const ENCRYPTED = "fixture-encrypted-compaction";
/** About 6,500 tokens: makes each seeded message large. */
const FILLER = ` ${"conversation ".repeat(2_000)}`;

/** What the scripted provider answers for a summary request: a native result of the model's provider, or a local one. */
function answer(preparation: CompactionPreparation, model: Model): CompactionResult {
	const base = { firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, details: {} };
	if (preparation.settings.remoteEnabled !== true) return { ...base, summary: "soft summary" };
	if (model.provider === "anthropic") {
		return {
			...base,
			summary: "native summary",
			preserveData: { anthropicCompaction: { provider: model.provider, content: "native summary", exactTail: true } },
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
		seed: (manager: SessionManager) => void;
		available: Model[];
	}): Rig {
		tempDir = TempDir.createSync("@pi-compaction-route-readers-");
		const settings = Settings.isolated({
			"compaction.enabled": false,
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
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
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
});
