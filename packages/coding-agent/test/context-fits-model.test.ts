/**
 * Contract: `SessionMaintenance.contextFitsModel(model)` judges the request `model` itself would receive.
 * Native Responses reasoning replays only to its producing model while its session replays native history,
 * so a different retry candidate is not charged the active model's replayed reasoning.
 */
import { describe, expect, it } from "bun:test";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type { AssistantMessage, Model, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MessageCounter } from "@oh-my-pi/pi-natives";
import {
	type ContextAnswerReader,
	SessionStatsTracker,
	type SessionStatsTrackerHost,
} from "@oh-my-pi/pi-coding-agent/session/session-stats";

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
 * Maintenance over `messages` for a session on `activeModel` (the codex model when omitted); `usageTokens` adds
 * provider usage anchored to the active model's last request. With `tracked`, a real `SessionStatsTracker` reads that
 * usage off the anchor on `sessionManager`'s branch instead.
 */
function maintenance(
	messages: AgentMessage[],
	options: {
		activeModel?: Model;
		usageTokens?: number;
		tracked?: boolean;
		providerSessionState?: Map<string, ProviderSessionState>;
		sessionManager?: SessionManager;
		/** The session's agent, when a test changes its history; built over `messages` when omitted. */
		agent?: Agent;
	} = {},
): SessionMaintenance {
	const activeModel = options.activeModel ?? active;
	const agent =
		options.agent ?? new Agent({ initialState: { model: activeModel, systemPrompt: [], tools: [], messages } });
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
		getContextBreakdown: () => (options.usageTokens === undefined ? undefined : { usedTokens: options.usageTokens }),
		// Stubbed usage adds no answer to the provider's prompt.
		getContextAnswer: () => undefined,
		...(stats && {
			getContextBreakdown: (usageOptions: { contextWindow: number }) => stats.getContextBreakdown(usageOptions),
			getContextAnswer: (reader: ContextAnswerReader) => stats.getContextAnswer(reader),
		}),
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

	// Each model call asks whether a rate limit has another route (`TurnRecovery.hasRateLimitFallback`), which judges
	// the fit of the fallback candidates the router reaches: a candidate's tokenizer, with its counts, outlives a check.
	describe("a candidate that counts unlike the active model", () => {
		const settled = "settled history ".repeat(500);
		const history = (): AgentMessage[] => [user(settled), codexTurn("Answer.", 1), user("And then?", 2)];
		// Another encoding than the active codex model's, so a check counts with a tokenizer of the candidate's.
		const claudeCandidate = () => ({ ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 200_000 });
		/** The tokenizers other than `agent`'s that counted messages while `checks` ran. */
		const candidateTokenizers = (agent: Agent, checks: () => void): Set<Tokenizer> => {
			const used = new Set<Tokenizer>();
			const proto = Tokenizer.prototype;
			const { countMessage, countMessages, replayedReasoningTokens } = proto;
			proto.countMessage = function (this: Tokenizer, ...args: Parameters<Tokenizer["countMessage"]>) {
				used.add(this);
				return countMessage.apply(this, args);
			};
			proto.countMessages = function (this: Tokenizer, ...args: Parameters<Tokenizer["countMessages"]>) {
				used.add(this);
				return countMessages.apply(this, args);
			};
			proto.replayedReasoningTokens = function (
				this: Tokenizer,
				...args: Parameters<Tokenizer["replayedReasoningTokens"]>
			) {
				used.add(this);
				return replayedReasoningTokens.apply(this, args);
			};
			try {
				checks();
			} finally {
				Object.assign(proto, { countMessage, countMessages, replayedReasoningTokens });
			}
			used.delete(agent.tokenizer);
			return used;
		};
		const sessionOver = (messages: AgentMessage[]) => {
			const agent = new Agent({ initialState: { model: active, systemPrompt: [], tools: [], messages } });
			return { agent, m: maintenance(messages, { agent }) };
		};

		it("counts with one tokenizer across fit checks", () => {
			const claude = claudeCandidate();
			const { agent, m } = sessionOver(history());
			const used = candidateTokenizers(agent, () => {
				for (let check = 0; check < 3; check++) expect(m.contextFitsModel(claude)).toBe(true);
			});
			expect(used.size).toBe(1);
		});

		it("counts a settled message natively once across fit checks, and again only after its owner rewrites it", () => {
			const question: UserMessage = user(settled);
			const m = maintenance([question]);
			const claude = { ...claudeCandidate(), contextWindow: 20_000 };
			let counted = 0;
			const { count } = MessageCounter.prototype;
			MessageCounter.prototype.count = function (this: MessageCounter, ...args: Parameters<typeof count>) {
				if (args[0] === question) counted++;
				return count.apply(this, args);
			};
			try {
				for (let check = 0; check < 3; check++) expect(m.contextFitsModel(claude)).toBe(true);
				expect(counted).toBe(1);
				question.content = "Another question?";
				invalidateMessageCache(question);
				expect(m.contextFitsModel(claude)).toBe(true);
				expect(counted).toBe(2);
			} finally {
				MessageCounter.prototype.count = count;
			}
		});

		it("keeps at most eight candidate tokenizers, dropping the one unused longest", () => {
			const { agent, m } = sessionOver(history());
			// Nine candidates that each count apart: the model identity is part of the counting key.
			const candidates = Array.from({ length: 9 }, (_, i) => ({ ...claudeCandidate(), id: `claude-fixture-${i}` }));
			const tokenizerOf = (model: Model): Tokenizer => {
				const used = candidateTokenizers(agent, () => expect(m.contextFitsModel(model)).toBe(true));
				expect(used.size).toBe(1);
				return [...used][0];
			};
			const kept = candidates.slice(0, 8).map(tokenizerOf);
			// Checked again, the first is the most recent: the ninth drops the second.
			expect(tokenizerOf(candidates[0])).toBe(kept[0]);
			tokenizerOf(candidates[8]);
			expect(tokenizerOf(candidates[0])).toBe(kept[0]);
			expect(tokenizerOf(candidates[1])).not.toBe(kept[1]);
		});

		it("counts a model that counts like the active one with the agent's own tokenizer", () => {
			const wide = { ...active, contextWindow: 200_000 };
			const { agent, m } = sessionOver(history());
			const used = candidateTokenizers(agent, () => {
				for (let check = 0; check < 3; check++) expect(m.contextFitsModel(wide)).toBe(true);
			});
			expect(used.size).toBe(0);
		});

		it("counts with another tokenizer after the agent replaces the history", () => {
			const claude = claudeCandidate();
			const { agent, m } = sessionOver(history());
			const used = candidateTokenizers(agent, () => {
				expect(m.contextFitsModel(claude)).toBe(true);
				// A compaction installs a new array; the agent's own tokenizer forgets what it drops.
				agent.replaceMessages(agent.state.messages);
				expect(m.contextFitsModel(claude)).toBe(true);
			});
			expect(used.size).toBe(2);
		});

		it("counts with another tokenizer after the session clears the conversation caches", () => {
			const claude = claudeCandidate();
			const { agent, m } = sessionOver(history());
			const used = candidateTokenizers(agent, () => {
				expect(m.contextFitsModel(claude)).toBe(true);
				// `/clear` and `/new` empty the agent's array in place, then the session drops what counted it.
				m.clearConversationCaches();
				expect(m.contextFitsModel(claude)).toBe(true);
			});
			expect(used.size).toBe(2);
		});

		it("judges the fit again when the model changes in place what its tokenizer counts", () => {
			// Filtering its reasoning history, the candidate is sent none of its own turn's replayed reasoning.
			const own: Model<"openai-codex-responses"> = {
				...candidate,
				compat: { ...candidate.compat, filterReasoningHistory: true },
			};
			const m = maintenance([responsesTurn(own, "Important conclusion.", 1)]);
			expect(m.contextFitsModel(own)).toBe(true);
			// In place, as a compat edit reaches a live model: the reasoning replays again, ~5,000 tokens.
			Object.assign(own.compat as object, { filterReasoningHistory: false });
			expect(m.contextFitsModel(own)).toBe(false);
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

	describe("Tokenizer counting key", () => {
		it("keeps model identities apart", () => {
			const first = { ...candidate, provider: "custom\0segment", id: "leaf" };
			const second = { ...candidate, provider: "custom", id: "segment\0leaf" };
			expect(typeof new Tokenizer(first).countingKey).toBe("string");
			expect(new Tokenizer(first).countingKey).not.toBe(new Tokenizer(second).countingKey);
		});

		it("has the agent's own tokenizer follow the model whose dialect it demotes thinking to", () => {
			// A reader that filters its reasoning history replays no reasoning of its own: only its id tells two apart.
			const gpt: Model<"openai-codex-responses"> = {
				...active,
				compat: { ...active.compat, filterReasoningHistory: true },
			};
			const claudeNamed: Model<"openai-codex-responses"> = { ...gpt, id: "claude-sonnet-4-5" };
			// Another model's unsigned thinking, which each reader is sent as visible text in its own dialect.
			const turn: AssistantMessage = {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "t".repeat(4_000) },
					{ type: "text", text: "Answer." },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: { ...codexTurn("Answer.", 1).usage, reasoningTokens: 0 },
				stopReason: "stop",
				timestamp: 1,
			};
			expect(new Tokenizer(claudeNamed).countMessage(turn)).not.toBe(new Tokenizer(gpt).countMessage(turn));
			const agent = new Agent({ initialState: { model: gpt, systemPrompt: [], tools: [], messages: [turn] } });
			expect(agent.tokenizer.countMessage(turn)).toBe(new Tokenizer(gpt).countMessage(turn));
			agent.setModel(claudeNamed);
			expect(agent.tokenizer.countMessage(turn)).toBe(new Tokenizer(claudeNamed).countMessage(turn));
		});
	});

	describe("the latest answer, which the context figure adds after the provider's prompt", () => {
		const claudeApi = getBundledModel("anthropic", "claude-opus-5-5");
		const bedrock = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");

		/** A session whose last request reported `input` prompt tokens and a 3,000-token answer with `payload`. */
		function claudeSession(input: number, payload: AssistantMessage["content"][number]): SessionManager {
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(user("Find the call sites.", 1));
			sessionManager.appendMessage({
				role: "assistant",
				// ~1,000 tokens of visible answer; the payload carries the rest of the billed output.
				content: [payload, { type: "text", text: "x".repeat(4_000) }],
				api: claudeApi.api,
				provider: claudeApi.provider,
				model: claudeApi.id,
				usage: {
					input,
					output: 3_000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: input + 3_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			});
			return sessionManager;
		}

		// A 14,117-token window less its 15% reserve (2,117) leaves a 12,000-token budget.
		const fits = (sessionManager: SessionManager, target: Model): boolean =>
			maintenance(sessionManager.buildSessionContext().messages, {
				activeModel: claudeApi,
				tracked: true,
				sessionManager,
			}).contextFitsModel({ ...target, contextWindow: 14_117 });

		it.each([
			["signed thinking", { type: "thinking", thinking: "Check a.ts.", thinkingSignature: "s".repeat(16_000) }],
			["redacted thinking", { type: "redactedThinking", data: "r".repeat(16_000) }],
		] as const)("fits a fallback whose request drops the latest answer's %s", (_label, payload) => {
			// Bedrock's replay strips the Claude API's reasoning payload: 10,000 prompt tokens and the visible answer.
			expect(fits(claudeSession(10_000, payload), bedrock)).toBe(true);
			// Control: the producing model's next request carries the prompt and the whole 3,000-token answer.
			expect(fits(claudeSession(10_000, payload), claudeApi)).toBe(false);
			// The visible answer still reaches the fallback: 11,500 prompt tokens and ~1,000 of answer overflow it.
			expect(fits(claudeSession(11_500, payload), bedrock)).toBe(false);
		});

		/** A native Responses answer to an `input`-token prompt, its ~5,000 reasoning tokens replayed only to `active`. */
		function responsesSession(input: number, stopReason: AssistantMessage["stopReason"]) {
			const turn = codexTurn("x".repeat(1_600), 2);
			const answer: AssistantMessage = { ...turn, usage: { ...turn.usage, input }, stopReason };
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(user("Question?", 1));
			sessionManager.appendMessage(answer);
			const messages = sessionManager.buildSessionContext().messages;
			return {
				answer: messages[1] as AssistantMessage,
				session: maintenance(messages, { tracked: true, sessionManager }),
			};
		}

		it("takes the latest answer's replayed reasoning off once, not again as replayed history", () => {
			// The candidate's budget is 1,800: 1,700 prompt tokens and ~400 of visible answer overflow it.
			expect(responsesSession(1_700, "stop").session.contextFitsModel(candidate)).toBe(false);
			expect(responsesSession(1_300, "stop").session.contextFitsModel(candidate)).toBe(true);
			// Control: the producing model replays the ~5,000 reasoning tokens as well.
			expect(responsesSession(1_300, "stop").session.contextFitsModel(smallActive)).toBe(false);
		});

		it("takes a failed latest answer off once when the retry drops it", () => {
			// The retry sends the 1,700-token prompt without the length-stopped answer: it fits the 1,800 budget.
			const fitting = responsesSession(1_700, "length");
			expect(fitting.session.contextFitsModel(candidate, fitting.answer)).toBe(true);
			// A 1,900-token prompt overflows it on its own.
			const overflowing = responsesSession(1_900, "length");
			expect(overflowing.session.contextFitsModel(candidate, overflowing.answer)).toBe(false);
		});
	});
});
