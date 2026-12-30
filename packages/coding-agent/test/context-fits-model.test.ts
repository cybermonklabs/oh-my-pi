/**
 * Contract: `SessionMaintenance.contextFitsModel(model)` judges the request
 * `model` itself would receive. Native Responses reasoning replays only to the
 * model that produced it, and only while its session replays native history,
 * so a different retry candidate is not charged the active model's replayed
 * reasoning, in the local floor or in the provider usage that carried it, while
 * the producing model still is. Images likewise: a candidate whose requests
 * carry text in place of each image is not charged the pixels the active
 * model's request carried. The status count is the active model's figure, so
 * it judges only the active model, and only when that model produced the usage
 * it anchors on; any other candidate is judged by its own count, including the
 * native content its request replays. The latest answer that figure adds to
 * the provider usage counts as the active model's request replays it.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { cloneJsonTree } from "@oh-my-pi/pi-utils";
import { Agent, type AgentMessage, Tokenizer, tokenizerCountingKey } from "@oh-my-pi/pi-agent-core";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type { AssistantMessage, ImageContent, Model, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ContextAnswerReader,
	SessionStatsTracker,
	type SessionStatsTrackerHost,
} from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";

const active = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
// Same encoding, another model: it gets the turns re-encoded without their reasoning.
const candidate: Model<"openai-codex-responses"> = {
	...getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6-sol"),
	contextWindow: 2_000,
};
const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };

function responsesTurn(producer: Model, text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: producer.api,
		provider: producer.provider,
		model: producer.id,
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: producer.provider,
			dt: true,
			items: [reasoningItem, { type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
		},
		usage: {
			input: 0,
			output: 6_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 6_000,
			reasoningTokens: 5_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

const codexTurn = (text: string, timestamp: number) => responsesTurn(active, text, timestamp);

/**
 * A context window whose fit budget is at least `budgetTokens`: a window this
 * size reserves 15% of itself, more than the configured 200 tokens.
 */
function windowFor(budgetTokens: number): number {
	return Math.ceil(budgetTokens / 0.85);
}

/**
 * Maintenance over `messages` for a session on `activeModel` (the codex model
 * when omitted). Without `usageTokens` there is no provider usage, so the local
 * floor decides (rebuilt history); with it, provider usage anchored to the
 * active model's last request competes, as on the live retry path. With
 * `tracked`, a real `SessionStatsTracker` reads that usage off the anchor on
 * `sessionManager`'s branch instead. `imagePlaceholder` is the agent's image
 * policy (none: every request carries its images).
 */
function maintenance(
	messages: AgentMessage[],
	options: {
		activeModel?: Model;
		usageTokens?: number;
		tracked?: boolean;
		providerSessionState?: Map<string, ProviderSessionState>;
		sessionManager?: SessionManager;
		imagePlaceholder?: (model: Model) => string | undefined;
		/** The session's agent, when a test changes its history; built over `messages` when omitted. */
		agent?: Agent;
	} = {},
): SessionMaintenance {
	const activeModel = options.activeModel ?? active;
	const agent =
		options.agent ??
		new Agent({
			initialState: { model: activeModel, systemPrompt: [], tools: [], messages },
			imagePlaceholder: options.imagePlaceholder,
		});
	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	// The tracker reads no model registry for the context figure.
	const stats = options.tracked
		? new SessionStatsTracker({
				session: {},
				agent,
				sessionManager,
				model: () => activeModel,
			} as unknown as SessionStatsTrackerHost)
		: undefined;
	const host = {
		agent,
		settings: Settings.isolated({ "compaction.reserveTokens": 200 }),
		model: () => activeModel,
		messages: () => agent.state.messages,
		nonMessageTokenSource: () => ({}),
		providerSessionState: options.providerSessionState,
		sessionManager,
		buildDisplaySessionContext: (model: Model = activeModel) => sessionManager.buildSessionContext({ model }),
		getContextUsage: ({ contextWindow }: { contextWindow: number }) =>
			options.usageTokens === undefined
				? undefined
				: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 },
		// Stubbed usage adds no answer to the provider's prompt.
		getContextAnswer: () => undefined,
		...(stats && {
			getContextUsage: (usageOptions: { contextWindow: number }) => stats.getContextUsage(usageOptions),
			getContextAnswer: (reader: ContextAnswerReader) => stats.getContextAnswer(reader),
		}),
	} as unknown as SessionMaintenanceHost;
	return new SessionMaintenance(host);
}

describe("SessionMaintenance.contextFitsModel", () => {
	it("fits a candidate whose request drops the active model's replayed reasoning", () => {
		const turn = codexTurn("Important conclusion.", 1);
		expect(convertCodexResponsesMessages(candidate, { messages: [turn] }).some(i => i.type === "reasoning")).toBe(
			false,
		);
		expect(maintenance([turn]).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays the 5,000 reasoning tokens, so the same window cannot hold them.
		expect(maintenance([turn]).contextFitsModel({ ...active, contextWindow: 2_000 })).toBe(false);
	});

	it("judges a candidate by its own count, not the usage that carried the active model's replayed reasoning", () => {
		const earlier = codexTurn("Important conclusion.", 1);
		const retained: AgentMessage[] = [
			{ role: "user", content: "Question?", timestamp: 0 },
			earlier,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// The active model's last prompt replayed `earlier`'s 5,000 reasoning tokens.
		const usageTokens = 5_100;
		expect(maintenance(retained, { usageTokens }).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays them again, so its 2,000 window still cannot hold them.
		expect(maintenance(retained, { usageTokens }).contextFitsModel({ ...active, contextWindow: 2_000 })).toBe(false);
	});

	it("judges a candidate by its own count when the active model's replay reported no reasoning tokens", () => {
		const unreported: AssistantMessage = {
			...codexTurn("Important conclusion.", 1),
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) },
				{ type: "text", text: "Important conclusion." },
			],
		};
		delete unreported.usage.reasoningTokens;
		const retained: AgentMessage[] = [
			{ role: "user", content: "Question?", timestamp: 0 },
			unreported,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// The active model's last prompt carried the replayed reasoning; locally only its ciphertext prices it.
		const usageTokens = 5_100;
		expect(maintenance(retained, { usageTokens }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(retained, { usageTokens }).contextFitsModel({ ...active, contextWindow: 2_000 })).toBe(false);
	});

	it("does not charge a candidate whose cold session rebuilds its own reasoning out of the request", () => {
		const copilot = { ...getBundledModel<"openai-responses">("github-copilot", "gpt-5.4"), contextWindow: 2_000 };
		const turn = responsesTurn(copilot, "Important conclusion.", 1);
		// A connection-bound host starts cold until its first response.
		expect(maintenance([turn], { providerSessionState: new Map() }).contextFitsModel(copilot)).toBe(true);
		// Control: a warm session replays the reasoning, which the window cannot hold.
		expect(maintenance([turn]).contextFitsModel(copilot)).toBe(false);
	});

	it("takes a failed turn off the candidate's floor at the candidate's own count", () => {
		// 1,900 tokens of retained text (test counts are bytes/4) overflow the
		// candidate's 1,800-token budget whether or not the failed turn is dropped.
		const retained: AgentMessage = { role: "user", content: "x".repeat(7_600), timestamp: 0 };
		const failed = codexTurn("Partial answer.", 1);
		expect(maintenance([retained, failed]).contextFitsModel(candidate, failed)).toBe(false);
	});

	it("judges a candidate that cannot replay a remote compaction on the history behind it", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "x".repeat(16_000), timestamp: 0 });
		const keptId = sessionManager.appendMessage(codexTurn("Compacted answer.", 1));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: 2 });
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

		// The codex candidate replays the payload: the small live context fits.
		expect(maintenance(live, { sessionManager }).contextFitsModel(candidate)).toBe(true);
		// Claude reads the ~4,000-token history behind it, which its window cannot hold.
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
	});

	it("drops only the failed turn from a candidate's rebuilt history, not an earlier reply sharing its millisecond", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "Question?", timestamp: 0 });
		// ~4,000 tokens of earlier reply behind the remote compaction, stamped the same millisecond as the failed turn.
		sessionManager.appendMessage(responsesTurn(active, "x".repeat(16_000), 5));
		const keptId = sessionManager.appendMessage({ role: "user", content: "And then?", timestamp: 6 });
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		const failed: AssistantMessage = { ...responsesTurn(active, "Partial answer.", 5), stopReason: "error" };
		sessionManager.appendMessage(failed);
		// The failed turn is live in the agent; the rebuilt context leaves a trailing error turn out.
		const live = [...sessionManager.buildSessionContext({ model: active }).messages, failed];
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		// Leaving the failed turn out still counts the earlier reply Claude would be sent.
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, failed)).toBe(false);
	});

	// A tool call's arguments are any JSON and a transcript line holds them as deep as `JSON.parse` reads; the rebuilt
	// history holds the failed turn as a copy (a resume, secret deobfuscation), matched by what it holds.
	it("drops a failed turn whose arguments nest 50,000 levels from a candidate's rebuilt history by what it holds", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "Question?", timestamp: 0 });
		const keptId = sessionManager.appendMessage(codexTurn("Compacted answer.", 1));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 100, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: 2 });
		const deep = nestedChain({ leaf: "bottom" });
		const failed: AssistantMessage = {
			...codexTurn("", 5),
			content: [{ type: "toolCall", id: "call-1", name: "inspect", arguments: deep }],
			providerPayload: undefined,
			usage: {
				input: 0,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
		};
		sessionManager.appendMessage(failed);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "inspect",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 6,
		});
		const liveFailed = cloneJsonTree(failed);
		const live = sessionManager
			.buildSessionContext({ model: active })
			.messages.map(m => (m.role === "assistant" && m.timestamp === failed.timestamp ? liveFailed : m));
		expect(live.filter(message => message === liveFailed)).toHaveLength(1);
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

		// The failed turn's 400,000 bytes of arguments overflow Claude's window; without it the history fits.
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, liveFailed)).toBe(true);
	}, 30_000);

	it("counts the latest answer in the provider usage as the candidate's request replays it", () => {
		const claudeApi = getBundledModel("anthropic", "claude-opus-5-5");
		const bedrock = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "Find the call sites.", timestamp: 1 });
		// The Claude API bills this turn's signed thinking at its 3,000-token output when the next request replays
		// it; Bedrock's replay strips the signature, so only the few visible tokens reach it.
		sessionManager.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Check the call sites first.", thinkingSignature: "s".repeat(4_000) },
				{ type: "text", text: "The call sites are in a.ts." },
			],
			api: claudeApi.api,
			provider: claudeApi.provider,
			model: claudeApi.id,
			usage: {
				input: 10_000,
				output: 3_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 13_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		// A 14,117-token window less its 15% reserve (2,117) leaves a 12,000-token budget.
		const fits = (target: Model): boolean =>
			maintenance(sessionManager.buildSessionContext().messages, {
				activeModel: claudeApi,
				tracked: true,
				sessionManager,
			}).contextFitsModel({ ...target, contextWindow: 14_117 });

		expect(fits(bedrock)).toBe(true);
		// Control: the producing model's next request carries the 10,000-token prompt and the 3,000-token answer.
		expect(fits(claudeApi)).toBe(false);
	});

	it("charges a native server-tool result in the latest answer only to a candidate whose request replays it", () => {
		const claudeApi = getBundledModel("anthropic", "claude-opus-5-5");
		const bedrock = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "Find the call sites.", timestamp: 1 });
		// A native web search: its call and its ~2,500-token result. The turn's 300 output tokens count only what the
		// model wrote, not the result the server inserted, so the output cap leaves the result out.
		const answer: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "call sites" } },
				},
				{
					type: "anthropicServerTool",
					block: {
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: [
							{
								type: "web_search_result",
								url: "https://example.com/a.ts",
								title: "a.ts",
								encrypted_content: "e".repeat(10_000),
							},
						],
					},
				},
				{ type: "text", text: "The call sites are in a.ts." },
			],
			api: claudeApi.api,
			provider: claudeApi.provider,
			model: claudeApi.id,
			usage: {
				input: 10_000,
				output: 300,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10_300,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		sessionManager.appendMessage(answer);
		// The Claude API replays both search blocks unchanged; Bedrock's replay drops them.
		expect(
			[claudeApi, bedrock].map(
				target =>
					transformMessages([answer], target)
						.flatMap(message => (message.role === "assistant" ? message.content : []))
						.filter(block => block.type === "anthropicServerTool").length,
			),
		).toEqual([2, 0]);
		// A 14,117-token window less its 15% reserve (2,117) leaves a 12,000-token budget.
		const fits = (target: Model): boolean =>
			maintenance(sessionManager.buildSessionContext().messages, {
				activeModel: claudeApi,
				tracked: true,
				sessionManager,
			}).contextFitsModel({ ...target, contextWindow: 14_117 });

		// Bedrock's request carries the 10,000-token prompt and the answer's text.
		expect(fits(bedrock)).toBe(true);
		// Control: the producing model's next request also carries the search.
		expect(fits(claudeApi)).toBe(false);
	});

	it("does not charge a text-only candidate the pixels the active model's usage paid for", () => {
		const vision = getBundledModel("anthropic", "claude-sonnet-4-5");
		const notice = "[image omitted: the active model does not support image input]";
		// The SDK's policy: a model that cannot read images gets a notice in place of each.
		const imagePlaceholder = (model: Model) => (model.input.includes("image") ? undefined : notice);
		// Unreadable dimensions: each is charged at the reader's full image rate.
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Two screenshots of the build log." }],
			api: vision.api,
			provider: vision.provider,
			model: vision.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const retained: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "What do these show?" }, screenshot, screenshot],
				timestamp: 0,
			},
			answer,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// The vision model's last prompt carried both screenshots' pixels.
		const usageTokens = new Tokenizer(vision).countMessages(retained);
		const options = { usageTokens, activeModel: vision, imagePlaceholder };
		// A text-only fallback is another model than the active one.
		const textOnly: Model = { ...vision, id: `${vision.id}-text-only`, input: ["text"], contextWindow: 2_000 };

		expect(maintenance(retained, options).contextFitsModel(textOnly)).toBe(true);
		// Control: a vision model with the same window is sent the pixels, which its 1,700-token budget cannot hold.
		expect(maintenance(retained, options).contextFitsModel({ ...vision, contextWindow: 2_000 })).toBe(false);
	});

	// After a switch to a cheaper vision model with no reply since, the status
	// count still anchored on the dearer model's usage. That figure is neither
	// model's request: the model that produced the usage is no longer active,
	// and the active one did not produce it, so each is judged by its own count.
	it("judges each model by its own count after a switch away from the model that produced the usage", () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-8");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		expect(new Tokenizer(opus).imageTokens(null)).toBeGreaterThan(new Tokenizer(sonnet).imageTokens(null));
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const retained: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "What do these show?" }, screenshot, screenshot],
				timestamp: 0,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Two screenshots of the build log." }],
				api: opus.api,
				provider: opus.provider,
				model: opus.id,
				usage: {
					input: 1_000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1_010,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			},
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// Opus answered last, so the usage prices both screenshots at its rate; then Sonnet took over.
		const opusTokens = new Tokenizer(opus).countMessages(retained);
		const sonnetTokens = new Tokenizer(sonnet).countMessages(retained);
		const options = { usageTokens: opusTokens, activeModel: sonnet };
		const fits = (model: Model, budgetTokens: number) =>
			maintenance(retained, options).contextFitsModel({ ...model, contextWindow: windowFor(budgetTokens) });

		expect(fits(opus, opusTokens + 50)).toBe(true);
		expect(fits(sonnet, sonnetTokens + 50)).toBe(true);
		// Controls: 100 tokens short, each model's own count still rules it out.
		expect(fits(opus, opusTokens - 100)).toBe(false);
		expect(fits(sonnet, sonnetTokens - 100)).toBe(false);
	});

	// The status count prices everything after the usage it anchors on at the
	// active model's rate. Opus failed and Sonnet answered; Opus took back over,
	// was sent two screenshots and failed again. Anchored on Sonnet's reply, the
	// figure priced the screenshots as Opus does and kept Sonnet out of a window
	// its own count fits.
	it("judges a candidate that is not the active model by its own count, even when it produced the usage", () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-8");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const question: AgentMessage = { role: "user", content: "Why does the build fail?", timestamp: 0 };
		const sonnetReply: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Send me the build log." }],
			api: sonnet.api,
			provider: sonnet.provider,
			model: sonnet.id,
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const screenshots: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Here is the log." }, screenshot, screenshot],
			timestamp: 2,
		};
		const retained = [question, sonnetReply, screenshots];
		// Sonnet's usage covers its own reply; the active model, Opus, counted the screenshots after it.
		const usageTokens =
			new Tokenizer(sonnet).countMessages([question, sonnetReply]) + new Tokenizer(opus).countMessage(screenshots);
		const sonnetTokens = new Tokenizer(sonnet).countMessages(retained);
		expect(usageTokens).toBeGreaterThan(sonnetTokens + 50);
		const options = { usageTokens, activeModel: opus };

		expect(
			maintenance(retained, options).contextFitsModel({ ...sonnet, contextWindow: windowFor(sonnetTokens + 50) }),
		).toBe(true);
		// Control: 100 tokens short, Sonnet's own count rules it out.
		expect(
			maintenance(retained, options).contextFitsModel({ ...sonnet, contextWindow: windowFor(sonnetTokens - 100) }),
		).toBe(false);
	});

	// The Claude model that signed a turn's reasoning replays it, billed at that
	// turn's output size, also as a candidate after the session moved to a
	// sibling Claude model (which is sent none of it: `dropsForeignThinking`).
	// Judged by the local floor, which leaves such reasoning to provider usage,
	// the candidate was reported to fit a window that the replayed reasoning
	// overflows.
	it("charges a Claude candidate that is not the active model the signed reasoning it replays as its own", () => {
		const opus = getBundledModel("anthropic", "claude-opus-5");
		const sibling = getBundledModel("anthropic", "claude-opus-5-5");
		const producer = { ...opus, contextWindow: 2_000 };
		const signed: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Check the call sites first.", thinkingSignature: "c2lnbmF0dXJl" },
				{ type: "text", text: "Done." },
			],
			api: opus.api,
			provider: opus.provider,
			model: opus.id,
			usage: {
				input: 100,
				output: 5_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 5_100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const retained: AgentMessage[] = [
			{ role: "user", content: "Question?", timestamp: 0 },
			signed,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		const options = { usageTokens: 5_200, activeModel: sibling };

		expect(maintenance(retained, options).contextFitsModel(producer)).toBe(false);
		// Control: a candidate on another API gets the reasoning as visible text, which the same window holds.
		expect(maintenance(retained, options).contextFitsModel(candidate)).toBe(true);
	});

	// An Anthropic model on the same provider is sent the active model's native
	// server-tool blocks unchanged; another provider drops them. The local
	// floor leaves those blocks to provider usage, so a large search result was
	// free and the fallback request overflowed the candidate's window.
	it("charges a same-provider Anthropic candidate the server-tool results it replays", () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-8");
		const sonnet = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };
		const search: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "anthropicServerTool",
					block: {
						type: "server_tool_use",
						id: "srvtoolu_1",
						name: "web_search",
						input: { query: "release notes" },
					},
				},
				{
					type: "anthropicServerTool",
					block: {
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						// About 2,000 tokens: more than the candidate's 1,700-token budget.
						content: [{ type: "web_search_result", encrypted_content: "c".repeat(8_000) }],
					},
				},
				{ type: "text", text: "The release notes list three fixes." },
			],
			api: opus.api,
			provider: opus.provider,
			model: opus.id,
			usage: {
				input: 2_100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2_110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const retained: AgentMessage[] = [
			{ role: "user", content: "What changed?", timestamp: 0 },
			search,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		const options = { usageTokens: 2_200, activeModel: opus };

		expect(maintenance(retained, options).contextFitsModel(sonnet)).toBe(false);
		// Control: a candidate on another provider is not sent the blocks, so the same window holds the rest.
		expect(maintenance(retained, options).contextFitsModel(candidate)).toBe(true);
	});

	// Each model call asks whether a rate limit has another route (`TurnRecovery.hasRateLimitFallback`), which judges
	// every fallback candidate's fit: settled history is counted once per candidate, not once per check.
	describe("a candidate that counts unlike the active model", () => {
		const settled = "settled history ".repeat(500);
		const history = (): AgentMessage[] => [
			{ role: "user", content: settled, timestamp: 0 },
			codexTurn("Answer.", 1),
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// Another encoding than the active codex model's, so the check counts with the candidate's own tokenizer.
		const claudeCandidate = () => ({ ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 200_000 });
		/** How many times `checks` counted the settled message's text. */
		const settledCounts = (checks: () => void): number => {
			const counted = spyOn(Tokenizer.prototype, "countTokens");
			try {
				checks();
				return counted.mock.calls.filter(([text]) => (Array.isArray(text) ? text : [text]).includes(settled))
					.length;
			} finally {
				counted.mockRestore();
			}
		};

		it("counts its settled history once across fit checks", () => {
			const claude = claudeCandidate();
			const m = maintenance(history());
			expect(
				settledCounts(() => {
					for (let check = 0; check < 3; check++) expect(m.contextFitsModel(claude)).toBe(true);
				}),
			).toBe(1);
		});

		// Another model's thinking, which a model router is sent none of (`dropsForeignThinking`): about 4,000 tokens.
		const foreignThinkingTurn = (): AssistantMessage => ({
			...codexTurn("Answer.", 1),
			content: [
				{ type: "thinking", thinking: "t".repeat(16_000) },
				{ type: "text", text: "Answer." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			providerPayload: undefined,
		});
		// Set in place where no serialization of the model sees it: a tokenizer reads it when built.
		const routeInPlace = (model: Model) => {
			if (!model.compat) throw new Error("Expected the model's compat");
			Object.defineProperty(model.compat, "modelRouter", { value: true, enumerable: false });
		};

		it("judges the fit again when the model changes in place what its tokenizer counts", () => {
			// The candidate's budget holds the foreign turn only when it drops the thinking.
			const router: Model<"openai-codex-responses"> = {
				...candidate,
				compat: { ...candidate.compat },
				contextWindow: windowFor(2_000),
			};
			const m = maintenance([
				{ role: "user", content: "Question?", timestamp: 0 },
				foreignThinkingTurn(),
				{ role: "user", content: "And then?", timestamp: 2 },
			]);
			expect(m.contextFitsModel(router)).toBe(false);
			routeInPlace(router);
			expect(m.contextFitsModel(router)).toBe(true);
		});

		it("has the agent's own tokenizer follow a foreign-thinking policy its model changes in place", () => {
			const router: Model<"openai-codex-responses"> = { ...candidate, compat: { ...candidate.compat } };
			const turn = foreignThinkingTurn();
			const agent = new Agent({ initialState: { model: router, systemPrompt: [], tools: [], messages: [turn] } });
			const before = agent.tokenizer.countMessage(turn);
			routeInPlace(router);
			const after = agent.tokenizer.countMessage(turn);
			expect(after).toBeLessThan(before);
			expect(after).toBe(new Tokenizer(router).countMessage(turn));
		});

		it("keeps model identities apart in the counting key", () => {
			const first = { ...candidate, provider: "custom\0segment", id: "leaf" };
			const second = { ...candidate, provider: "custom", id: "segment\0leaf" };
			expect(tokenizerCountingKey(first)).not.toBe(tokenizerCountingKey(second));
		});

		it("counts its history again after the agent replaces the history", () => {
			const claude = claudeCandidate();
			const messages = history();
			const agent = new Agent({ initialState: { model: active, systemPrompt: [], tools: [], messages } });
			const m = maintenance(messages, { agent });
			expect(
				settledCounts(() => {
					expect(m.contextFitsModel(claude)).toBe(true);
					// A compaction installs a new array; the agent's own tokenizer forgets what it drops.
					agent.replaceMessages(agent.state.messages);
					expect(m.contextFitsModel(claude)).toBe(true);
				}),
			).toBe(2);
		});

		it("counts its history again after the session clears the conversation caches", () => {
			const claude = claudeCandidate();
			const m = maintenance(history());
			expect(
				settledCounts(() => {
					expect(m.contextFitsModel(claude)).toBe(true);
					// `/clear` and `/new` empty the agent's array in place, then the session drops what counted it.
					m.clearConversationCaches();
					expect(m.contextFitsModel(claude)).toBe(true);
				}),
			).toBe(2);
		});

		it("recounts a message its owner rewrote in place", () => {
			const message: UserMessage = { role: "user", content: "Short question?", timestamp: 0 };
			const claude = { ...claudeCandidate(), contextWindow: 2_000 };
			const m = maintenance([message]);
			expect(m.contextFitsModel(claude)).toBe(true);
			// About 4,000 tokens in place, under the same identity, as a prune or shake rewrites a message.
			message.content = "x".repeat(16_000);
			invalidateMessageCache(message);
			expect(m.contextFitsModel(claude)).toBe(false);
		});
	});
});
