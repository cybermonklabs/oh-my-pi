/**
 * The status line and extensions read `getContextUsage()` on every session event and stream tick. Once a transcript
 * has been estimated, an estimate with no new message, and one after an append, reads only the messages after the
 * newest provider answer and does not count that answer's tokens again, whatever the context's length. Each answer,
 * the first after a change to anything the tracker keeps included, is the one an uncached reference computation,
 * independent of `TranscriptScan` and `KeptAnswer`, gives.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	calculatePromptTokens,
	findTranscriptUsageAnchor,
	isTranscriptUsageAnchor,
	promptTokensOmitOutput,
	usageTailStart,
} from "@oh-my-pi/pi-agent-core/compaction";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, Message, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	configureCredentialRedaction,
	isSurvivingAssistant,
	latestHistoryRewriteAt,
	withCredentialRedaction,
	withoutUnreplayedBlocks,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ContextUsage } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	computeNonMessageBreakdown,
	computeNonMessageTokens,
	estimateContextToolSchemaTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { stripImagesFromMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { getLatestCompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker, type SessionStatsTrackerHost } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import {
	createTestSession,
	disposeTestSessions,
	onDispose,
	sonnet,
	type TestSession,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

/**
 * Keeps its tool declaration across requests, so each estimate reads the transcript's latest declaration, and signs
 * its thinking to the request's prefix and credential, so a rewrite before a turn, or another credential, drops that
 * turn's thinking.
 */
const opus = getBundledModel("anthropic", "claude-opus-5-5")!;
const SMALL_ROUNDS = 200;
const LARGE_ROUNDS = 2_000;
const REFRESHES = 20;
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const INDEX_KEY = /^(?:0|[1-9]\d*)$/;
/** Image data whose size cannot be read, so a request that sends pixels is charged a whole image for it. */
const UNREADABLE_IMAGE = "iVBORw0KGgo=";

function reply(
	model: Model,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
	timestamp: number,
	output: number,
): AssistantMessage {
	const input = 20_000 + timestamp;
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: zeroCost },
		stopReason,
		timestamp,
	};
}

function readResult(index: number, timestamp: number, image = false): ToolResultMessage {
	const text = { type: "text" as const, text: `export const value${index} = ${index};\n`.repeat(4) };
	return {
		role: "toolResult",
		toolCallId: `call-${index}`,
		toolName: "read",
		isError: false,
		content: image ? [text, { type: "image", data: UNREADABLE_IMAGE, mimeType: "image/png" }] : [text],
		timestamp,
	};
}

/** The newest answer: signed thinking larger than its reported output, so whether it replays changes the count. */
function answer(model: Model, timestamp: number): AssistantMessage {
	return reply(
		model,
		[
			{ type: "thinking", thinking: "Every caller reads the value first.", thinkingSignature: "s".repeat(16_000) },
			{ type: "text", text: "The callers are in the files read above." },
		],
		"stop",
		timestamp,
		3_000,
	);
}

/** An answer quoting a credential-shaped token, whose count depends on whether the request redacts it. */
function quotingAnswer(timestamp: number): AssistantMessage {
	const text = `Export GITHUB_TOKEN=ghp_${"Ab1".repeat(12)}, then rerun the release. `.repeat(20);
	return reply(opus, [{ type: "text", text }], "stop", timestamp, 3_000);
}

/**
 * An answer whose tool call ended without a tool-use stop, as the agent records it: an Anthropic Messages request
 * replays its signatures only while it is the latest turn, so whether it is the latest changes its count. A context
 * rebuilt from the session strips the unanswered call and those signatures, so only a recorded turn shows this.
 */
function abandonedCallAnswer(timestamp: number): AssistantMessage {
	return reply(
		opus,
		[
			{ type: "thinking", thinking: "Check the call sites first.", thinkingSignature: "s".repeat(4_000) },
			{ type: "text", text: "Reading the file first." },
			{ type: "toolCall", id: "call-abandoned", name: "read", arguments: { path: "a.ts" } },
		],
		"stop",
		timestamp,
		3_000,
	);
}

/** An answer that ran a web search: the request replays the search's results whole, outside its output's cap. */
function searchingAnswer(timestamp: number): AssistantMessage {
	return reply(
		opus,
		[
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
							encrypted_content: "e".repeat(20_000),
						},
					],
				},
			},
			{ type: "text", text: "The call sites are in a.ts." },
		],
		"stop",
		timestamp,
		100,
	);
}

interface SessionOptions extends Omit<TestSessionOptions, "model" | "sessionManager" | "messages"> {
	/** The newest turn, in place of {@link answer}. */
	newest?: (timestamp: number) => AssistantMessage;
	/** Whether the first read's result carries an image. */
	image?: boolean;
}

/**
 * A session of `rounds` reads, each a prompt, a reply calling `read` and its result, then a prompt and its answer.
 * No reply recorded a tool declaration, as in a transcript written before declarations were kept.
 */
function sessionOf(model: Model, rounds: number, options: SessionOptions = {}): TestSession {
	const { newest = (timestamp: number) => answer(model, timestamp), image = false, ...session } = options;
	const sessionManager = SessionManager.inMemory();
	for (let index = 0; index < rounds; index++) {
		const at = index * 10;
		sessionManager.appendMessage({ role: "user", content: `Read file ${index}.`, timestamp: at + 1 });
		sessionManager.appendMessage(
			reply(
				model,
				[{ type: "toolCall", id: `call-${index}`, name: "read", arguments: { path: `f${index}.ts` } }],
				"toolUse",
				at + 2,
				50,
			),
		);
		sessionManager.appendMessage(readResult(index, at + 3, image && index === 0));
	}
	const at = rounds * 10;
	sessionManager.appendMessage({ role: "user", content: "Where are the callers?", timestamp: at + 1 });
	sessionManager.appendMessage(newest(at + 2));
	return createTestSession({ ...session, model, sessionManager });
}

/** A prompt whose size grows with `repeats`, so putting one prompt in another's place changes the count. */
function prompt(text: string, repeats: number, timestamp: number): Message {
	return { role: "user", content: `${text} `.repeat(repeats), timestamp };
}

/** A session only the agent holds: `count` prompts and no provider answer, so each estimate counts every message. */
function promptsOnly(count: number): TestSession {
	return createTestSession({
		model: sonnet(),
		messages: Array.from({ length: count }, (_, index) => prompt(`Read file ${index}.`, index + 1, index + 1)),
	});
}

function append(test: TestSession, message: Message): void {
	test.sessionManager.appendMessage(message);
	test.agent.appendMessage(message);
}

/** What `setPendingSnapshot` keeps of a prompt in flight. */
interface PendingSnapshot {
	promptTokens: number;
	nonMessageTokens: number;
	toolSchemaTokens: number;
	cutoffCount: number;
	epoch: number;
	imagePlaceholder: string | undefined;
}

interface NonMessageTokens {
	nonMessageTokens: number;
	toolSchemaTokens?: number;
}

/** The host `AgentSession` gives its tracker; `session` stands in for the session where its settings are left out. */
function hostOf(
	test: TestSession,
	session: SessionStatsTrackerHost["session"] = test.session,
): SessionStatsTrackerHost {
	return {
		session,
		agent: test.agent,
		sessionManager: test.sessionManager,
		modelRegistry: test.modelRegistry,
		model: () => test.session.model,
	};
}

/** The non-message tokens `getContextUsage`, or with `breakdown` `getContextBreakdown`, sets against an anchor's. */
function currentNonMessageTokens(host: SessionStatsTrackerHost, breakdown = false): Required<NonMessageTokens> {
	const { session } = host;
	const tokenizer = host.agent.tokenizer;
	const revision = session.settings?.revision;
	return {
		nonMessageTokens: computeNonMessageTokens(session, tokenizer, revision),
		toolSchemaTokens: breakdown
			? computeNonMessageBreakdown(session, tokenizer, revision).toolsTokens
			: estimateContextToolSchemaTokens(session.agent, tokenizer, session.model, { sourceRevision: revision }),
	};
}

function isServerToolResult(block: AssistantMessage["content"][number]): boolean {
	return block.type === "anthropicServerTool" && block.block.type !== "server_tool_use";
}

/** The answer at `index` as the next request replays it, counted afresh. */
function referenceAnswerTokens(
	host: SessionStatsTrackerHost,
	messages: readonly AgentMessage[],
	index: number,
): number {
	const tokenizer = host.agent.tokenizer;
	const model = host.model();
	const turn = messages[index];
	if (turn.role !== "assistant" || !isSurvivingAssistant(turn, model)) return 0;
	const latest =
		messages.findLastIndex(candidate => candidate.role === "assistant" && isSurvivingAssistant(candidate, model)) ===
		index;
	const credentialId =
		model && turn.credentialId !== undefined
			? host.modelRegistry.authStorage.oauth
					.accounts(model.provider, host.agent.sessionId)
					.find(account => account.active)?.credentialId
			: undefined;
	const request = { credentialId, historyRewrittenAt: latestHistoryRewriteAt(messages, index) };
	const replay = () => withoutUnreplayedBlocks(turn, model, request);
	const settings = host.session.settings;
	const replayed = settings
		? withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), replay)
		: replay();
	const count = (counted: AssistantMessage): number =>
		latest ? tokenizer.countLatestTurn(counted) : tokenizer.countMessage(counted);
	const output = turn.usage.output;
	const capped = (tokens: number): number => (output > 0 ? Math.min(output, tokens) : tokens);
	const results = replayed.content.filter(isServerToolResult);
	if (results.length === 0) return capped(count(replayed));
	const generated = replayed.content.filter(block => !isServerToolResult(block));
	return capped(count({ ...replayed, content: generated })) + count({ ...replayed, content: results });
}

/** The newest provider answer the estimate may anchor on, found by walking the branch and the transcript again. */
function referenceAnchor(
	host: SessionStatsTrackerHost,
	messages: readonly AgentMessage[],
	pending: PendingSnapshot | undefined,
): { message: AssistantMessage; index: number } | undefined {
	const tokenizer = host.agent.tokenizer;
	const sentAsCounted = (anchor: AssistantMessage, index: number): boolean => {
		const recorded = anchor.contextSnapshot?.imagePlaceholder;
		if (recorded !== undefined) return (recorded ?? undefined) === tokenizer.imagePlaceholder;
		if (tokenizer.imagePlaceholder === undefined) return true;
		// These sessions hold images only in prompts and tool results.
		return !messages
			.slice(0, index)
			.some(
				message =>
					(message.role === "user" || message.role === "toolResult") &&
					Array.isArray(message.content) &&
					message.content.some(block => block.type === "image"),
			);
	};
	const branch = host.sessionManager.getBranchFromCut();
	if (branch.length === 0) {
		if (pending) return undefined;
		const live = findTranscriptUsageAnchor(messages);
		return live && sentAsCounted(live.message, live.index) ? live : undefined;
	}
	const compaction = getLatestCompactionEntry(branch);
	const compactionIndex = compaction ? branch.lastIndexOf(compaction) : -1;
	for (let entryIndex = branch.length - 1; entryIndex > compactionIndex; entryIndex--) {
		const entry = branch[entryIndex];
		if (entry.type !== "message" || !isTranscriptUsageAnchor(entry.message)) continue;
		const stored = entry.message;
		let index = messages.indexOf(stored);
		if (index === -1) {
			index = messages.findIndex(
				candidate => candidate.role === "assistant" && candidate.timestamp === stored.timestamp,
			);
		}
		const epoch = stored.contextSnapshot?.compactionEpoch ?? 0;
		const outranksPending = !pending || (index >= pending.cutoffCount && epoch >= pending.epoch);
		return index !== -1 && outranksPending && sentAsCounted(stored, index) ? { message: stored, index } : undefined;
	}
	return undefined;
}

/**
 * The used tokens from an uncached reference computation independent of `TranscriptScan` and `KeptAnswer`: the walk
 * back to the latest compaction, `indexOf` with the timestamp fallback, a walk for an image before the anchor,
 * `latestHistoryRewriteAt` over the transcript, the credential and redaction policy read again, and a fresh count of
 * the answer, the transcript and `pendingMessages`.
 */
function referenceUsedTokens(
	host: SessionStatsTrackerHost,
	pending: PendingSnapshot | undefined,
	current: Required<NonMessageTokens>,
	pendingMessages: readonly AgentMessage[] = [],
): { usedTokens: number; anchored: boolean } {
	const tokenizer = host.agent.tokenizer;
	const messages = host.agent.state.messages;
	const pendingTokens = tokenizer.countMessages(pendingMessages);
	const withTail = (base: number, at: NonMessageTokens, tailStart: number): number => {
		const nonMessageDelta =
			at.toolSchemaTokens === undefined
				? Math.max(0, current.nonMessageTokens - at.nonMessageTokens)
				: Math.max(
						0,
						current.nonMessageTokens - current.toolSchemaTokens - (at.nonMessageTokens - at.toolSchemaTokens),
					) +
					current.toolSchemaTokens -
					at.toolSchemaTokens;
		return Math.max(0, base + nonMessageDelta) + tokenizer.countMessages(messages.slice(tailStart)) + pendingTokens;
	};
	const anchor = referenceAnchor(host, messages, pending);
	if (anchor) {
		const snapshot = anchor.message.contextSnapshot;
		let base = Math.max(
			0,
			(snapshot?.promptTokens ?? calculatePromptTokens(anchor.message.usage)) -
				(snapshot?.historyRewriteTokensRemoved ?? 0),
		);
		if (promptTokensOmitOutput(anchor.message.usage)) base += referenceAnswerTokens(host, messages, anchor.index);
		return {
			usedTokens: withTail(base, snapshot ?? current, usageTailStart(messages, anchor.index)),
			anchored: true,
		};
	}
	if (pending && pending.imagePlaceholder === tokenizer.imagePlaceholder) {
		return { usedTokens: withTail(pending.promptTokens, pending, pending.cutoffCount), anchored: true };
	}
	return { usedTokens: current.nonMessageTokens + tokenizer.countMessages(messages) + pendingTokens, anchored: false };
}

function referenceUsage(
	host: SessionStatsTrackerHost,
	pending?: PendingSnapshot,
	options?: { contextWindow?: number },
): ContextUsage {
	const tokens = referenceUsedTokens(host, pending, currentNonMessageTokens(host)).usedTokens;
	const contextWindow = options?.contextWindow ?? host.model()?.contextWindow ?? 0;
	return { tokens, contextWindow, percent: contextWindow > 0 ? (tokens / contextWindow) * 100 : 0 };
}

/**
 * A tracker over `test` wired as `AgentSession` wires its own, which sets a pending snapshot only inside a prompt.
 * Each figure it gives is checked against the reference for the same inputs.
 */
function checkedEstimates(test: TestSession, session?: SessionStatsTrackerHost["session"]) {
	const host = hostOf(test, session);
	const tracker = new SessionStatsTracker(host);
	let pending: PendingSnapshot | undefined;
	return {
		tracker,
		setPending(snapshot: Pick<PendingSnapshot, "promptTokens" | "nonMessageTokens" | "cutoffCount"> | undefined) {
			tracker.setPendingSnapshot(snapshot);
			pending = snapshot && {
				...snapshot,
				toolSchemaTokens: currentNonMessageTokens(host).toolSchemaTokens,
				epoch: tracker.compactionEpoch,
				imagePlaceholder: test.agent.tokenizer.imagePlaceholder,
			};
		},
		tokens(): number {
			const live = tracker.getContextUsage();
			expect(live).toEqual(referenceUsage(host, pending));
			return live!.tokens;
		},
		breakdownTokens(pendingMessages: AgentMessage[]): number {
			const breakdown = tracker.getContextBreakdown({ pendingMessages });
			expect({ usedTokens: breakdown?.usedTokens, anchored: breakdown?.anchored }).toEqual(
				referenceUsedTokens(host, pending, currentNonMessageTokens(host, true), pendingMessages),
			);
			return breakdown!.usedTokens;
		},
	};
}

/**
 * Counts each element read from the transcript and from the branch the estimate takes from the manager, and each
 * answer counted as the latest turn (`countLatestTurn`, which keeps no memo). `expected` gives the uncached reference
 * computation's figure for the same session and is left out of the counts. The manager's own work inside
 * `getBranchFromCut` (the cut search and its copy) is not counted.
 */
function countReads(test: TestSession) {
	let messages = 0;
	let counting = true;
	let leftOut = 0;
	const counted = <T extends object>(array: T[]): T[] =>
		new Proxy(array, {
			get(target, key, receiver) {
				if (counting && typeof key === "string" && INDEX_KEY.test(key)) messages++;
				return Reflect.get(target, key, receiver);
			},
		});
	test.agent.state.messages = counted(test.agent.state.messages);
	const branchFromCut = test.sessionManager.getBranchFromCut.bind(test.sessionManager);
	vi.spyOn(test.sessionManager, "getBranchFromCut").mockImplementation(() => counted(branchFromCut()));
	const latestTurns = vi.spyOn(test.agent.tokenizer, "countLatestTurn");
	return {
		take(): { messages: number; latestTurns: number } {
			const taken = { messages, latestTurns: latestTurns.mock.calls.length - leftOut };
			messages = 0;
			leftOut = 0;
			latestTurns.mockClear();
			return taken;
		},
		expected(options?: { contextWindow?: number }): ContextUsage {
			const before = latestTurns.mock.calls.length;
			counting = false;
			try {
				return referenceUsage(hostOf(test), undefined, options);
			} finally {
				counting = true;
				leftOut += latestTurns.mock.calls.length - before;
			}
		},
	};
}

/** Reads of `REFRESHES` estimates with nothing new, then of one estimate after a prompt is appended. */
function refreshesThenAppend(model: Model, rounds: number) {
	const test = sessionOf(model, rounds);
	const reads = countReads(test);
	const first = test.session.getContextUsage();
	expect(first).toEqual(reads.expected());
	reads.take();
	// No inputs change between refreshes. Check each against the first reference-checked figure; recompute the reference after the append.
	for (let refresh = 0; refresh < REFRESHES; refresh++) {
		expect(test.session.getContextUsage()).toEqual(first);
	}
	const refreshes = reads.take();
	append(test, { role: "user", content: "Now update every caller.", timestamp: rounds * 10 + 5 });
	const appended = test.session.getContextUsage();
	const afterAppend = reads.take();
	expect(appended).toEqual(reads.expected());
	return { refreshes, afterAppend };
}

describe("context usage estimate on refresh", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	it.each([
		{ label: "keeps no tool declaration", model: sonnet() },
		{ label: "keeps its tool declaration", model: opus },
	])(
		"reads as many messages at 6,000 context messages as at 600 on a model that $label, and counts the answer once",
		({ model }) => {
			const small = refreshesThenAppend(model, SMALL_ROUNDS);
			const large = refreshesThenAppend(model, LARGE_ROUNDS);

			expect(large).toEqual(small);
			expect(small.refreshes.latestTurns).toBe(0);
			expect(small.afterAppend.latestTurns).toBe(0);
		},
	);

	it("gives the whole-transcript figure after each change to what it estimates", () => {
		const test = sessionOf(opus, 20);
		const reads = countReads(test);
		const answers: (number | undefined)[] = [];
		/** Estimates, checks the estimate against the whole-transcript figure, and says whether it moved. */
		const moved = (options?: { contextWindow?: number }): boolean => {
			const live = test.session.getContextUsage(options);
			expect(live).toEqual(reads.expected(options));
			answers.push(live?.tokens);
			return answers.length > 1 && answers.at(-1) !== answers.at(-2);
		};
		const transcriptAt = (index: number) => test.agent.state.messages[index]!;
		const newestIndex = test.agent.state.messages.length - 1;
		const newest = transcriptAt(newestIndex) as AssistantMessage;

		expect(moved()).toBe(false);
		expect(moved({ contextWindow: 50_000 })).toBe(false);

		append(test, readResult(99, newest.timestamp + 1));
		expect(moved()).toBe(true);

		// A prune at the answer's time rewrites the prefix its thinking is signed to.
		const read = transcriptAt(2) as ToolResultMessage;
		const { content, prunedAt } = read;
		blankToolResult(read, "[pruned]", newest.timestamp);
		expect(moved()).toBe(true);
		read.content = content;
		read.prunedAt = prunedAt;
		invalidateMessageCache(read);
		expect(moved()).toBe(true);

		// A patch the manager records as an in-place change, on the prompt just before the answer, rewrites it too.
		(transcriptAt(newestIndex - 1) as Message & { historyRewriteAt?: number }).historyRewriteAt = newest.timestamp;
		test.sessionManager.notifyBodyMutated();
		expect(moved()).toBe(true);

		// A retried turn: the agent drops its last message and records another.
		test.agent.popMessage();
		test.agent.appendMessage({
			role: "user",
			content: "Read the tests instead. ".repeat(20),
			timestamp: newest.timestamp + 2,
		});
		expect(moved()).toBe(true);

		append(test, { role: "user", content: "Rename the value.", timestamp: newest.timestamp + 9 });
		append(test, answer(opus, newest.timestamp + 10));
		expect(moved()).toBe(true);

		test.agent.setModel(getBundledModel("openai", "gpt-5")!);
		expect(moved()).toBe(true);
		test.agent.setModel(opus);
		expect(moved()).toBe(true);

		const kept = test.sessionManager.getBranch().at(-2)!;
		test.sessionManager.appendCompaction("The callers read the value.", undefined, kept.id, 4_000);
		test.agent.replaceMessages(test.sessionManager.buildSessionContext().messages);
		expect(moved()).toBe(true);
	});
});

/**
 * Each test estimates once, so the tracker keeps its scan and its answer, makes one change, and estimates again.
 * Every figure must equal the reference's, and the change must move it, so a kept figure the change leaves stale
 * cannot pass.
 */
describe("a warmed context usage estimate after a change to what it reads", () => {
	afterEach(disposeTestSessions);

	const newestOf = (test: TestSession) => test.agent.state.messages.at(-1) as AssistantMessage;

	it("counts the answer again when the session's credential changes", async () => {
		const storage = await AuthStorage.create(":memory:");
		onDispose(() => storage.close());
		const envKeys = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
		const saved = envKeys.map(key => [key, process.env[key]] as const);
		for (const key of envKeys) delete process.env[key];
		try {
			for (const name of ["writer", "other"]) {
				await storage.credentials.upsert("anthropic", {
					type: "oauth",
					access: `access-${name}`,
					refresh: `refresh-${name}`,
					expires: Date.now() + 60_000,
					accountId: `account-${name}`,
					email: `${name}@example.com`,
				});
			}
			const credentialId = (name: string): number => {
				const found = storage.oauth.accounts("anthropic").find(account => account.accountId === `account-${name}`);
				if (!found) throw new Error(`Expected the ${name} account`);
				return found.credentialId;
			};
			const test = sessionOf(opus, 3, {
				newest: timestamp => ({ ...answer(opus, timestamp), credentialId: credentialId("writer") }),
				registry: { authStorage: storage, modelRegistry: new ModelRegistry(storage) },
			});
			const sessionId = test.agent.sessionId;
			if (!sessionId) throw new Error("Expected a provider session id");
			expect(storage.sessions.pin("anthropic", sessionId, credentialId("writer"))).toBe(true);
			const estimates = checkedEstimates(test);
			const signer = estimates.tokens();

			expect(storage.sessions.pin("anthropic", sessionId, credentialId("other"))).toBe(true);
			expect(estimates.tokens()).not.toBe(signer);
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("counts the answer again when the session's redaction policy changes", () => {
		const test = sessionOf(opus, 3, { newest: quotingAnswer, settings: { "secrets.enabled": "on" } });
		const estimates = checkedEstimates(test);
		const redacted = estimates.tokens();

		cfgSecretsEnabled.override(test.settings, "off");
		expect(estimates.tokens()).not.toBe(redacted);
	});

	// Without session settings the replay follows the process-wide switch, which nothing the tracker keeps records.
	it("counts the answer again on each estimate when the session gives no settings", () => {
		const estimates = checkedEstimates(sessionOf(opus, 3, { newest: quotingAnswer }), {});
		try {
			configureCredentialRedaction(false);
			const sent = estimates.tokens();

			configureCredentialRedaction(true);
			expect(estimates.tokens()).not.toBe(sent);
		} finally {
			configureCredentialRedaction(false);
		}
	});

	it.each([
		{
			label: "a prune, which invalidateMessageCache announces,",
			rewrite: (test: TestSession, at: number): void => {
				blankToolResult(test.agent.state.messages[2] as ToolResultMessage, "[pruned]", at);
			},
		},
		{
			label: "a manager patch, which bodyRevision announces,",
			rewrite: (test: TestSession, at: number): void => {
				(test.agent.state.messages.at(-2) as Message & { historyRewriteAt?: number }).historyRewriteAt = at;
				test.sessionManager.notifyBodyMutated();
			},
		},
		{
			label: "a whole read of the session, which only loadRevision announces,",
			rewrite: (test: TestSession, at: number): void => {
				(test.agent.state.messages.at(-2) as Message & { historyRewriteAt?: number }).historyRewriteAt = at;
				test.sessionManager.restoreState(test.sessionManager.captureState());
			},
		},
	])("drops the answer's thinking after $label rewrites the history before it", ({ rewrite }) => {
		const test = sessionOf(opus, 3);
		const estimates = checkedEstimates(test);
		const signed = estimates.tokens();

		rewrite(test, newestOf(test).timestamp);
		expect(estimates.tokens()).not.toBe(signed);
	});

	it("counts the transcript under the new tokenizer when an image policy change leaves the answer unanchored", () => {
		let placeholder: string | undefined;
		const test = sessionOf(opus, 3, { image: true, agent: { imagePlaceholder: () => placeholder } });
		const estimates = checkedEstimates(test);
		const pixels = estimates.tokens();

		placeholder = "[image]";
		const placeholders = estimates.tokens();
		expect(placeholders).not.toBe(pixels);

		placeholder = undefined;
		expect(estimates.tokens()).not.toBe(placeholders);
	});

	it("anchors on the answer once the image before it is stripped", () => {
		const test = sessionOf(opus, 3, { image: true, agent: { imagePlaceholder: () => "[image]" } });
		const estimates = checkedEstimates(test);
		const unanchored = estimates.tokens();

		expect(stripImagesFromMessage(test.agent.state.messages[2]!)).toBe(1);
		expect(estimates.tokens()).not.toBe(unanchored);
	});

	it("reads a prompt in flight: its pending messages, its snapshot, and the reply that outranks the snapshot", () => {
		const test = sessionOf(opus, 3);
		const estimates = checkedEstimates(test);
		const newest = newestOf(test);
		const settled = estimates.tokens();

		const ask: Message = { role: "user", content: "Rename the value everywhere.", timestamp: newest.timestamp + 1 };
		const promptTokens = estimates.breakdownTokens([ask]);
		const followUp: Message = { role: "user", content: "Then run the tests.", timestamp: newest.timestamp + 2 };
		expect(estimates.breakdownTokens([ask, followUp])).not.toBe(promptTokens);

		const nonMessageTokens = computeNonMessageTokens(test.session, test.agent.tokenizer, test.settings.revision);
		estimates.setPending({ promptTokens, nonMessageTokens, cutoffCount: test.agent.state.messages.length + 1 });
		const sent = estimates.tokens();
		expect(sent).not.toBe(settled);
		append(test, ask);
		expect(estimates.tokens()).toBe(sent);

		append(test, {
			...answer(opus, newest.timestamp + 3),
			contextSnapshot: {
				promptTokens: promptTokens + 1_000,
				nonMessageTokens,
				compactionEpoch: estimates.tracker.compactionEpoch,
				imagePlaceholder: null,
			},
		});
		const answered = estimates.tokens();
		expect(answered).not.toBe(sent);
		estimates.setPending(undefined);
		expect(estimates.tokens()).toBe(answered);
	});

	it("counts the answer as an older turn while a newer turn survives it, and as the latest again once that goes", () => {
		const test = sessionOf(opus, 3);
		const at = newestOf(test).timestamp;
		append(test, { role: "user", content: "Read a.ts.", timestamp: at + 1 });
		append(test, abandonedCallAnswer(at + 2));
		const estimates = checkedEstimates(test);
		const latest = estimates.tokens();

		append(test, reply(opus, [{ type: "text", text: "Opening a.ts" }], "aborted", at + 3, 0));
		expect(estimates.tokens()).not.toBe(latest);

		test.agent.popMessage();
		expect(estimates.tokens()).toBe(latest);
	});

	it("counts a new answer, its server-tool results whole, once it becomes the anchor", () => {
		const test = sessionOf(opus, 3);
		const estimates = checkedEstimates(test);
		const at = newestOf(test).timestamp;
		const first = estimates.tokens();

		append(test, { role: "user", content: "Search for the callers.", timestamp: at + 1 });
		append(test, searchingAnswer(at + 2));
		expect(estimates.tokens()).not.toBe(first);
	});

	it("counts the answer again when a refit changes the model but keeps its tokenizer", () => {
		const test = sessionOf(opus, 3);
		// The prefix-bound model drops the answer's thinking after this rewrite; the refitted one replays it.
		(test.agent.state.messages.at(-2) as Message & { historyRewriteAt?: number }).historyRewriteAt =
			newestOf(test).timestamp;
		const estimates = checkedEstimates(test);
		const tokenizer = test.agent.tokenizer;
		const bound = estimates.tokens();

		expect(test.agent.refitModel({ ...opus, thinking: { ...opus.thinking!, prefixBinding: false } })).toBe(true);
		expect(test.agent.tokenizer).toBe(tokenizer);
		expect(estimates.tokens()).not.toBe(bound);
	});

	it.each([
		{ label: "by identity", copy: (turn: AssistantMessage): AssistantMessage => turn },
		{ label: "by timestamp", copy: (turn: AssistantMessage): AssistantMessage => ({ ...turn }) },
	])("keeps the first position of an answer found $label when it appears again", ({ copy }) => {
		const test = sessionOf(opus, 3);
		const newest = newestOf(test);
		test.agent.replaceMessages([...test.agent.state.messages.slice(0, -1), copy(newest)]);
		const estimates = checkedEstimates(test);
		const latest = estimates.tokens();

		test.agent.appendMessage(copy(newest));
		expect(estimates.tokens()).not.toBe(latest);
	});

	it.each([
		{
			label: "replaced by a rebuilt array as long, ending with the same message",
			change: (agent: Agent): void => {
				const rebuilt = agent.state.messages.slice();
				rebuilt[1] = prompt("Read every caller first.", 40, 2);
				agent.replaceMessages(rebuilt);
			},
		},
		{
			label: "cleared in place and rebuilt longer",
			change: (agent: Agent): void => {
				const length = agent.state.messages.length;
				agent.clearMessages();
				for (let index = 0; index <= length; index++) {
					agent.appendMessage(prompt(`Start over at ${index}.`, 3, 100 + index));
				}
			},
		},
		{
			label: "cleared in place and rebuilt shorter",
			change: (agent: Agent): void => {
				agent.clearMessages();
				for (let index = 0; index < 2; index++) {
					agent.appendMessage(prompt(`Start over at ${index}.`, 3, 100 + index));
				}
			},
		},
		{
			label: "cut by its last message and given another, as a retried turn is",
			change: (agent: Agent): void => {
				agent.popMessage();
				agent.appendMessage(prompt("Read the tests instead.", 30, 50));
			},
		},
	])("counts the transcript again when it is $label", ({ change }) => {
		const test = promptsOnly(6);
		const estimates = checkedEstimates(test);
		const whole = estimates.tokens();

		change(test.agent);
		expect(estimates.tokens()).not.toBe(whole);
	});

	// The cut is seen by length alone once nothing holds the last message the scan read.
	it("counts the transcript again when it is cut below a last read message that has since been collected", async () => {
		const test = promptsOnly(6);
		const estimates = checkedEstimates(test);
		test.agent.appendMessage(prompt("Then rename the value.", 40, 7));
		const whole = estimates.tokens();

		const cut = new WeakRef(test.agent.popMessage()!);
		for (let round = 0; round < 5 && cut.deref() !== undefined; round++) {
			// A WeakRef keeps its target until the current task ends: let one end, with no timer, before collecting.
			const { promise: taskEnded, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await taskEnded;
			Bun.gc(true);
		}
		expect(cut.deref()).toBeUndefined();
		expect(estimates.tokens()).not.toBe(whole);
	});
});
