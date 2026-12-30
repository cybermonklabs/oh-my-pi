/**
 * Contract: `SessionMaintenance.contextFitsModel(model)` judges the request `model` itself would receive.
 * Native Responses reasoning replays only to its producing model while its session replays native history,
 * so a different retry candidate is not charged the active model's replayed reasoning.
 * Binding controls compare transmitted content with SessionStatsTracker's final token count, including
 * the known non-Claude visible-thinking exception and the classifier policy applied by the tokenizer.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { cloneJsonTree } from "@oh-my-pi/pi-utils";
import { Agent, type AgentMessage, Tokenizer, tokenizerCountingKey } from "@oh-my-pi/pi-agent-core";
import { findTranscriptUsageAnchor } from "@oh-my-pi/pi-agent-core/compaction";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type { AssistantMessage, ImageContent, Model, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import {
	latestHistoryRewriteAt,
	transformMessages,
	withoutUnreplayedBlocks,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { MessageCounter } from "@oh-my-pi/pi-natives";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ContextAnswerReader,
	SessionStatsTracker,
	type SessionStatsTrackerHost,
} from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";
import { testModel } from "../../ai/test/helpers/uai2";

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

/** Maintenance over `messages`; `usageTokens` adds provider usage anchored to the active model's last request. */
function maintenance(
	messages: AgentMessage[],
	options: {
		activeModel?: Model;
		tracked?: boolean;
		imagePlaceholder?: (model: Model) => string | undefined;
		usageTokens?: number;
		providerSessionState?: Map<string, ProviderSessionState>;
		sessionManager?: SessionManager;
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
<<<<<<< HEAD
		buildDisplaySessionContext: (model: Model = active) => sessionManager.buildSessionContext({ model }),
		getContextBreakdown: () => (options.usageTokens === undefined ? undefined : { usedTokens: options.usageTokens }),
||||||| 571236a1085b
		buildDisplaySessionContext: (model: Model = active) => sessionManager.buildSessionContext({ model }),
		getContextUsage: ({ contextWindow }: { contextWindow: number }) =>
			options.usageTokens === undefined
				? undefined
				: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 },
=======
		buildDisplaySessionContext: (model: Model = activeModel) => sessionManager.buildSessionContext({ model }),
		getContextUsage: ({ contextWindow }: { contextWindow: number }) =>
			options.usageTokens === undefined
				? undefined
				: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 },
		getContextAnswer: () => undefined,
		...(stats && {
			getContextUsage: (usageOptions: { contextWindow: number }) => stats.getContextUsage(usageOptions),
			getContextAnswer: (reader: ContextAnswerReader) => stats.getContextAnswer(reader),
		}),
>>>>>>> 899836acd5f0
	} as unknown as SessionMaintenanceHost;
	return new SessionMaintenance(host);
}

const user = (content: string, timestamp = 0) => ({ role: "user" as const, content, timestamp });
const smallActive = { ...active, contextWindow: 2_000 };
const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

/** A session holding a remote compaction kept at the entry `beforeKept` returns. */
function remoteCompacted(beforeKept: (sessionManager: SessionManager) => string): SessionManager {
	const sessionManager = SessionManager.inMemory();
	const keptId = beforeKept(sessionManager);
	const compactionItem = { type: "compaction", encrypted_content: "native-state" };
	sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
		preserveData: {
			openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
		},
	});
	return sessionManager;
}

const unreported: AssistantMessage = {
	...codexTurn("Important conclusion.", 1),
	content: [
		{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) },
		{ type: "text", text: "Important conclusion." },
	],
};
delete unreported.usage.reasoningTokens;

describe("SessionMaintenance.contextFitsModel", () => {
	it("fits a candidate whose request drops the active model's replayed reasoning", () => {
		const turn = codexTurn("Important conclusion.", 1);
		expect(convertCodexResponsesMessages(candidate, { messages: [turn] }).some(i => i.type === "reasoning")).toBe(
			false,
		);
		expect(maintenance([turn]).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays the 5,000 reasoning tokens, so the same window cannot hold them.
		expect(maintenance([turn]).contextFitsModel(smallActive)).toBe(false);
	});

	it.each([
		["reported reasoning tokens", codexTurn("Important conclusion.", 1)],
		["no reported reasoning tokens, at its signature price", unreported],
	])("moves provider usage off a replay with %s", (_label, turn) => {
		// The active model's last prompt replayed the turn's ~5,000 reasoning tokens.
		const retained = [user("Question?"), turn, user("And then?", 2)];
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(smallActive)).toBe(false);
	});

	it("does not charge a candidate whose cold session rebuilds its own reasoning out of the request", () => {
		const copilot = { ...getBundledModel<"openai-responses">("github-copilot", "gpt-5.2"), contextWindow: 2_000 };
		const turn = responsesTurn(copilot, "Important conclusion.", 1);
		// A connection-bound host starts cold until its first response; a warm one replays the reasoning.
		expect(maintenance([turn], { providerSessionState: new Map() }).contextFitsModel(copilot)).toBe(true);
		expect(maintenance([turn]).contextFitsModel(copilot)).toBe(false);
	});

	it("takes a failed turn off the candidate's floor at the candidate's own count", () => {
		// 1,900 tokens of retained text (bytes/4) overflow the candidate's 1,800-token budget either way.
		const failed = codexTurn("Partial answer.", 1);
		expect(maintenance([user("x".repeat(7_600)), failed]).contextFitsModel(candidate, failed)).toBe(false);
	});

	it("judges a candidate that cannot replay a remote compaction on the history behind it", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("x".repeat(16_000)));
			return sm.appendMessage(codexTurn("Compacted answer.", 1));
		});
		sessionManager.appendMessage(user("After compaction.", 2));
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		// The codex candidate replays the payload; Claude reads the ~4,000-token history behind it.
		expect(maintenance(live, { sessionManager }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
	});

	it("drops only the failed turn from a candidate's rebuilt history, not an earlier reply sharing its millisecond", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("Question?"));
			// ~4,000 tokens of earlier reply, stamped the same millisecond as the failed turn.
			sm.appendMessage(responsesTurn(active, "x".repeat(16_000), 5));
			return sm.appendMessage(user("And then?", 6));
		});
		const failed: AssistantMessage = { ...responsesTurn(active, "Partial answer.", 5), stopReason: "error" };
		sessionManager.appendMessage(failed);
		// The failed turn is live in the agent; the rebuilt context leaves a trailing error turn out.
		const live = [...sessionManager.buildSessionContext({ model: active }).messages, failed];
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, failed)).toBe(false);
	});

	it("counts the snapcompact archive behind a remote compaction as the text a reader of text in place of frames gets", () => {
		// DeepSeek V4.1 Flash cannot replay the remote compaction, so it reads the older archive, as text
		// (catalog `snapcompact-text-archive`).
		const deepseek = { ...getBundledModel("opencode-go", "deepseek-v4.1-flash"), contextWindow: 60_000 };
		const sessionManager = SessionManager.inMemory();
		const archivedId = sessionManager.appendMessage(user("Archived turn."));
		// ~33,000 tokens of kept source behind one frame; the reader takes 60% of its threshold of it.
		const text = "archived history line\n".repeat(6_000);
		const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
		sessionManager.appendCompaction("Archived onto frames.", undefined, archivedId, 40_000, {
			method: "snapcompact",
			preserveData: {
				snapcompact: {
					frames: [frame],
					text,
					textHead: text.slice(0, 100),
					textTail: text.slice(-100),
					totalChars: 216,
					truncatedChars: 0,
				},
			},
		});
		// ~25,000 tokens the remote compaction summarized and the archive's readers still read.
		sessionManager.appendMessage(user("y".repeat(100_000), 1));
		const keptId = sessionManager.appendMessage(user("Kept question.", 2));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		expect(maintenance(live, { sessionManager }).contextFitsModel(deepseek)).toBe(false);
		// Control: a reader of the frames fits the same window.
		expect(maintenance(live, { sessionManager }).contextFitsModel({ ...claude, contextWindow: 60_000 })).toBe(true);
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
			.messages.map(m => (m === failed ? liveFailed : m));

		// The failed turn's 400,000 bytes of arguments overflow Claude's window; without it the history fits.
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, liveFailed)).toBe(true);
	}, 30_000);

	it.each(["thinking", "server-tool"] as const)(
		"prices a latest %s answer for the reader, not just its producing model",
		kind => {
			const claudeApi = getBundledModel("anthropic", "claude-opus-5-5");
			const bedrock = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
			const content: AssistantMessage["content"] =
				kind === "thinking"
					? [{ type: "thinking", thinking: "Check call sites.", thinkingSignature: "s".repeat(4_000) }]
					: [
							{
								type: "anthropicServerTool",
								block: {
									type: "server_tool_use",
									id: "srvtoolu_1",
									name: "web_search",
									input: { query: "call sites" },
								},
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
						];
			const answer: AssistantMessage = {
				...codexTurn("", 2),
				api: claudeApi.api,
				provider: claudeApi.provider,
				model: claudeApi.id,
				providerPayload: undefined,
				content: [...content, { type: "text", text: "The call sites are in a.ts." }],
				usage: {
					input: 10_000,
					// The server-tool turn's 300 output tokens count only what the model wrote, not the ~2,500-token
					// search result the server inserted, so the output cap leaves the result out.
					output: kind === "thinking" ? 3_000 : 300,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: kind === "thinking" ? 13_000 : 10_300,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(user("Find the call sites.", 1));
			sessionManager.appendMessage(answer);
			if (kind === "server-tool") {
				expect(
					[claudeApi, bedrock].map(
						target =>
							transformMessages([answer], target)
								.flatMap(message => (message.role === "assistant" ? message.content : []))
								.filter(block => block.type === "anthropicServerTool").length,
					),
				).toEqual([2, 0]);
			}
			const fits = (target: Model) =>
				maintenance(sessionManager.buildSessionContext().messages, {
					activeModel: claudeApi,
					tracked: true,
					sessionManager,
				}).contextFitsModel({ ...target, contextWindow: 14_117 });
			expect(fits(bedrock)).toBe(true);
			expect(fits(claudeApi)).toBe(false);
		},
	);

	it("does not charge a text-only candidate the active vision model's pixels", () => {
		const vision = getBundledModel("anthropic", "claude-sonnet-4-5");
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const retained: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "What do these show?" }, screenshot, screenshot],
				timestamp: 0,
			},
			{
				...codexTurn("Two screenshots.", 1),
				api: vision.api,
				provider: vision.provider,
				model: vision.id,
				providerPayload: undefined,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
			user("And then?", 2),
		];
		const options = {
			activeModel: vision,
			usageTokens: new Tokenizer(vision).countMessages(retained),
			imagePlaceholder: (model: Model) =>
				model.input.includes("image")
					? undefined
					: "[image omitted: the active model does not support image input]",
		};
		expect(
			maintenance(retained, options).contextFitsModel({
				...vision,
				id: `${vision.id}-text-only`,
				input: ["text"],
				contextWindow: 2_000,
			}),
		).toBe(true);
		expect(maintenance(retained, options).contextFitsModel({ ...vision, contextWindow: 2_000 })).toBe(false);
	});

	it("counts both models independently after switching away from the usage producer", () => {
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
				...codexTurn("Two screenshots.", 1),
				api: opus.api,
				provider: opus.provider,
				model: opus.id,
				providerPayload: undefined,
				usage: {
					input: 1_000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1_010,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
			user("And then?", 2),
		];
		expect(findTranscriptUsageAnchor(retained)?.message.model).toBe(opus.id);
		const opusTokens = new Tokenizer(opus).countMessages(retained);
		const sonnetTokens = new Tokenizer(sonnet).countMessages(retained);
		const fits = (model: Model, budget: number) =>
			maintenance(retained, { activeModel: sonnet, usageTokens: opusTokens }).contextFitsModel({
				...model,
				contextWindow: Math.ceil(budget / 0.85),
			});
		expect(fits(opus, opusTokens + 50)).toBe(true);
		expect(fits(sonnet, sonnetTokens + 50)).toBe(true);
		expect(fits(opus, opusTokens - 100)).toBe(false);
		expect(fits(sonnet, sonnetTokens - 100)).toBe(false);
	});

	it("counts a non-active usage producer's tail with its own image price", () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-8");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const question = user("Why does the build fail?");
		const answer: AssistantMessage = {
			...codexTurn("Send the build log.", 1),
			api: sonnet.api,
			provider: sonnet.provider,
			model: sonnet.id,
			providerPayload: undefined,
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const screenshots: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Here is the log." }, screenshot, screenshot],
			timestamp: 2,
		};
		const retained = [question, answer, screenshots];
		const usageTokens =
			new Tokenizer(sonnet).countMessages([question, answer]) + new Tokenizer(opus).countMessage(screenshots);
		const sonnetTokens = new Tokenizer(sonnet).countMessages(retained);
		expect(usageTokens).toBeGreaterThan(sonnetTokens + 50);
		const fits = (budget: number) =>
			maintenance(retained, { activeModel: opus, usageTokens }).contextFitsModel({
				...sonnet,
				contextWindow: Math.ceil(budget / 0.85),
			});
		expect(fits(sonnetTokens + 50)).toBe(true);
		expect(fits(sonnetTokens - 100)).toBe(false);
	});

	it.each(["thinking", "server-tool"] as const)(
		"charges a non-active candidate for native %s content it replays",
		kind => {
			const opus = getBundledModel("anthropic", kind === "thinking" ? "claude-opus-5" : "claude-opus-4-8");
			const sibling = getBundledModel("anthropic", kind === "thinking" ? "claude-opus-5-5" : "claude-sonnet-4-5");
			const content: AssistantMessage["content"] =
				kind === "thinking"
					? [{ type: "thinking", thinking: "Check the call sites.", thinkingSignature: "c2lnbmF0dXJl" }]
					: [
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
									content: [{ type: "web_search_result", encrypted_content: "c".repeat(8_000) }],
								},
							},
						];
			const answer: AssistantMessage = {
				...codexTurn("", 1),
				api: opus.api,
				provider: opus.provider,
				model: opus.id,
				providerPayload: undefined,
				content: [...content, { type: "text", text: "Done." }],
				usage: {
					input: 100,
					output: kind === "thinking" ? 5_000 : 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 5_100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const retained = [user("Question?"), answer, user("And then?", 2)];
			const options = {
				activeModel: kind === "thinking" ? sibling : opus,
				usageTokens: kind === "thinking" ? 5_200 : 2_200,
			};
			const target = kind === "thinking" ? opus : sibling;
			const requestBlocks = (model: Model) =>
				transformMessages([answer], model).flatMap(message =>
					message.role === "assistant" ? message.content : [],
				);
			const nativeType = kind === "thinking" ? "thinking" : "anthropicServerTool";
			expect(requestBlocks(target).filter(block => block.type === nativeType)).toEqual(content);
			expect(requestBlocks(candidate).filter(block => block.type === nativeType)).toEqual([]);
			expect(maintenance(retained, options).contextFitsModel({ ...target, contextWindow: 2_000 })).toBe(false);
			expect(maintenance(retained, options).contextFitsModel(candidate)).toBe(true);
			if (kind === "thinking") {
				// The non-active producer above still replays its own reasoning. Its active sibling's
				// classifier omits it instead of demoting it, so the same small window holds the rest.
				expect(requestBlocks(sibling)).toEqual([{ type: "text", text: "Done." }]);
				expect(maintenance(retained, options).contextFitsModel({ ...sibling, contextWindow: 2_000 })).toBe(true);
				expect(requestBlocks(candidate).filter(block => block.type === "text")).toEqual([
					expect.objectContaining({ text: expect.stringContaining("Check the call sites.") }),
					{ type: "text", text: "Done." },
				]);
			}
		},
	);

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
		/** How many times `checks` had the native counter count the settled message. */
		const settledCounts = (checks: () => void): number => {
			const counted = spyOn(MessageCounter.prototype, "count");
			try {
				checks();
				return counted.mock.calls.filter(([message]) => "content" in message && message.content === settled).length;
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
				contextWindow: 2_000,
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

for (const boundary of ["credential", "prefix"] as const) {
	it.each([
		{ label: "known non-Claude", model: "moonshotai/kimi-k3", keepsBoundThinking: true },
		{ label: "Claude", model: "anthropic/claude-sonnet-4-6", keepsBoundThinking: false },
		{ label: "unclassified", model: "house-default", keepsBoundThinking: false },
	])(`counts $label thinking across a ${boundary} binding only when the request sends it`, source => {
		const target =
			boundary === "credential"
				? testModel("anthropic-messages", "shared-gateway", "reasoning-model-v2", {
						compat: { signingEndpoint: true },
					})
				: testModel("openai-responses", "shared-gateway", "gpt-6.2-sol");
		if (target.api === "anthropic-messages") expect(target.compat.signingEndpoint).toBe(true);
		else expect(target.thinking?.prefixBinding).toBe(true);
		const classifier = getBundledModel<"anthropic-messages">("anthropic", "claude-opus-5-5");
		const reasoning = "Prior reasoning about the migration. ".repeat(100);
		const visible = { type: "text" as const, text: "The migration is ready." };
		for (const invalidated of [false, true]) {
			const credentialId = boundary === "credential" && invalidated ? 3 : 7;
			const base = codexTurn("", 50);
			const answer: AssistantMessage = {
				...base,
				api: "openai-completions",
				// A shared provider and a present signature must not disqualify known non-Claude text.
				provider: target.provider,
				model: source.model,
				credentialId: 7,
				providerPayload: undefined,
				content: [
					{ type: "thinking", thinking: reasoning, thinkingSignature: "signed-prior-reasoning" },
					{ type: "redactedThinking", data: "opaque-prior-reasoning" },
					visible,
				],
				usage: { ...base.usage, input: 100, totalTokens: 6_100 },
			};
			const messages = [
				{
					...user("Retained session summary."),
					historyRewriteAt: boundary === "prefix" ? (invalidated ? 50 : 49) : undefined,
				},
				answer,
				user("Continue.", 100),
			];
			const agent = new Agent({
				initialState: { model: target, systemPrompt: [], tools: [], messages },
			});
			const stats = new SessionStatsTracker({
				session: {},
				agent,
				sessionManager: SessionManager.inMemory(),
				model: () => target,
				modelRegistry: {
					authStorage: { oauth: { accounts: () => [{ active: true, credentialId }] } },
				},
			} as unknown as SessionStatsTrackerHost);
			const replay = withoutUnreplayedBlocks(answer, target, {
				credentialId,
				historyRewrittenAt: latestHistoryRewriteAt(messages, 1),
			});
			if (invalidated) {
				expect(replay.content.some(block => block.type === "thinking")).toBe(source.keepsBoundThinking);
				expect(replay.content.filter(block => block.type === "redactedThinking")).toEqual([]);
			}
			const wire =
				target.api === "anthropic-messages"
					? convertAnthropicMessages(messages, target, false, { credentialId })
					: buildParams(target, { messages }, undefined, undefined).params.input;
			const sent = JSON.stringify(wire);
			expect(sent).toContain(visible.text);
			const tokenizer = agent.tokenizer;
			const counted = stats.getContextAnswer({ model: target, tokenizer })?.readerTokens;
			const visibleTokens = tokenizer.countLatestTurn({ ...answer, content: [visible] });
			if (!invalidated || source.keepsBoundThinking) {
				expect(sent).toContain(reasoning);
				expect(counted).toBeGreaterThan(visibleTokens);
			} else {
				expect(sent).not.toContain(reasoning);
				expect(counted).toBe(visibleTokens);
			}
			expect(sent).not.toContain("signed-prior-reasoning");
			expect(sent).not.toContain("opaque-prior-reasoning");

			// The accounting projection deliberately leaves foreign-model policy to the tokenizer.
			// Check that final count, not projection equality, against a classifier target's wire.
			const classifierSent = JSON.stringify(convertAnthropicMessages(messages, classifier, false, { credentialId }));
			const classifierTokenizer = new Tokenizer(classifier);
			expect(classifierSent).toContain(visible.text);
			expect(classifierSent).not.toContain(reasoning);
			expect(classifierSent).not.toContain("opaque-prior-reasoning");
			expect(stats.getContextAnswer({ model: classifier, tokenizer: classifierTokenizer })?.readerTokens).toBe(
				classifierTokenizer.countLatestTurn({ ...answer, content: [visible] }),
			);
		}
	});
}
