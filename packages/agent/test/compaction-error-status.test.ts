import { afterEach, describe, expect, test, vi } from "bun:test";
import { type AgentMessage, asksLegacyFoldOutputFit } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateHandoff,
	generateSummary,
} from "@oh-my-pi/pi-agent-core/compaction";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

// Pins the fix for the "raw 401 surfaced as Compaction failed:" bug.
//
// When a real provider returns HTTP 401/403 from a summarization call,
// `instrumentedCompleteSimple` resolves with `stopReason: "error"` and
// `errorStatus` populated by the provider's catch block (e.g.
// `packages/ai/src/providers/anthropic.ts`). The compaction layer must
// surface that status on the thrown Error so
// `AgentSession.#isCompactionAuthFailure` can route to the authenticated
// fallback model instead of dumping the raw `<status> <body>` string
// into the UI.
//
// `generateHandoff` is the cheapest vehicle (one LLM call). The same
// `createSummarizationError` helper backs every provider-error throw site
// in `packages/agent/src/compaction/compaction.ts`, so verifying one
// site is sufficient to lock that contract.

function makeAssistantStop(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		timestamp: Date.now(),
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}

function makeAssistantError(errorStatus: number | undefined, errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		timestamp: Date.now(),
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		...(errorStatus !== undefined ? { errorStatus } : {}),
	};
}

function makeAssistantLength(content: AssistantMessage["content"]): AssistantMessage {
	return {
		...makeAssistantStop(content),
		stopReason: "length",
		errorStatus: 401,
		errorId: AIError.create(AIError.Flag.AuthFailed),
		errorMessage: "auth_unavailable",
	};
}

function getAnthropicModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic/claude-sonnet-4-5 to exist");
	return model;
}

const handoffMessages: AgentMessage[] = [
	{ role: "user", content: "begin", timestamp: 1 },
	makeAssistantStop([{ type: "text", text: "ok" }]),
];

function makeUserMessage(text: string, timestamp = Date.now()): AgentMessage {
	return { role: "user", content: text, timestamp };
}

function makePreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			makeUserMessage("history msg"),
			makeAssistantStop([{ type: "text", text: "history reply" }]),
		],
		turnPrefixMessages: [makeUserMessage("turn prefix msg")],
		recentMessages: [makeUserMessage("recent msg")],
		isSplitTurn: true,
		tokensBefore: 12_345,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
		...overrides,
	};
}

/** A length stop is local: the error carries no stale provider status, so it never reads as an auth failure. */
function expectIncompleteSummaryError(error: unknown, prefix: string): void {
	expect(error).toBeInstanceOf(Error);
	const e = error as Error & { status?: number };
	expect(e.message).toBe(`${prefix}: model output ended incomplete (stopReason: length)`);
	expect(e.status).toBeUndefined();
	expect(AIError.is(AIError.classify(e.message), AIError.Flag.AuthFailed)).toBe(false);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("compaction error-status propagation", () => {
	test("generateHandoff throws Error with .status === 401 when provider returns 401", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			makeAssistantError(
				401,
				'401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
			),
		);

		const error = await generateHandoff(handoffMessages, getAnthropicModel(), "stale-key", {
			systemPrompt: ["sp"],
			tools: [],
		}).catch(err => err);

		expect(error).toBeInstanceOf(Error);
		const e = error as Error & { status?: number };
		expect(e.status).toBe(401);
		// Message still carries the upstream body so logs and telemetry
		// retain the raw provider envelope.
		expect(e.message).toContain("Handoff generation failed");
		expect(e.message).toContain("authentication_error");
	});

	test("compact() fan-out throws Error with .status === 403 when provider returns 403", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			makeAssistantError(403, '403 {"error":{"type":"forbidden","message":"Access denied"}}'),
		);

		const error = await compact(makePreparation(), getAnthropicModel(), "stale-key").catch(err => err);

		expect(error).toBeInstanceOf(Error);
		const e = error as Error & { status?: number };
		expect(e.status).toBe(403);
		expect(e.message).toMatch(/Summarization failed|Turn prefix summarization failed/);
	});

	test("missing errorStatus does not attach .status (preserves auth_unavailable regex path)", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			makeAssistantError(undefined, "503 auth_unavailable: no auth available (providers=codex, model=gpt-5.4-mini)"),
		);

		const error = await generateHandoff(handoffMessages, getAnthropicModel(), "stale-key", {
			systemPrompt: ["sp"],
			tools: [],
		}).catch(err => err);

		expect(error).toBeInstanceOf(Error);
		const e = error as Error & { status?: number };
		// Synthetic pi-native gateway errors don't carry HTTP status; the
		// upstream regex on `auth_unavailable` is the load-bearing detector.
		expect(e.status).toBeUndefined();
		expect(e.message).toContain("auth_unavailable");
	});
});

describe("incomplete local summaries", () => {
	test("compact rejects a full summary that hit the output limit after one replay of the legacy fold", async () => {
		const legacy: boolean[] = [];
		const completeImpl = vi.fn(async (_model: unknown, _context: unknown, options?: object) => {
			legacy.push(asksLegacyFoldOutputFit(options));
			return makeAssistantLength([{ type: "text", text: "The remaining work is to" }]);
		});
		const error = await compact(
			makePreparation({ isSplitTurn: false, turnPrefixMessages: [] }),
			getAnthropicModel(),
			"key",
			undefined,
			undefined,
			{ completeImpl },
		).catch((caught: unknown) => caught);

		expectIncompleteSummaryError(error, "Summarization failed");
		// A summary cut short is a budget failure, so the legacy fold ran once from the same input. Its call was cut short
		// too, and neither fold sent a call after its own.
		expect(legacy).toEqual([false, true]);
	});

	test("compact rejects a split-turn prefix summary that hit the output limit", async () => {
		const prefixPrompt = "MUST summarize prefix for retained suffix:";
		const error = await compact(makePreparation(), getAnthropicModel(), "key", undefined, undefined, {
			completeImpl: async (_model, ctx) =>
				JSON.stringify(ctx.messages).includes(prefixPrompt)
					? makeAssistantLength([{ type: "thinking", thinking: "Preparing the summary" }])
					: makeAssistantStop([{ type: "text", text: "Complete history summary." }]),
		}).catch((caught: unknown) => caught);

		expectIncompleteSummaryError(error, "Turn prefix summarization failed");
	});
});

describe("history summary cancellation", () => {
	test("generateSummary starts no window on an already-aborted signal", async () => {
		const reason = new Error("caller cancelled compaction");
		const controller = new AbortController();
		controller.abort(reason);
		const completeImpl = vi.fn(async () => makeAssistantStop([{ type: "text", text: "History summary." }]));

		const error = await generateSummary(
			[makeUserMessage("history msg")],
			getAnthropicModel(),
			16_384,
			"key",
			controller.signal,
			undefined,
			undefined,
			{ completeImpl, oneshotRetry: false },
		).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AIError.AbortError);
		expect(completeImpl).not.toHaveBeenCalled();
	});
});
