/**
 * The rows of LINUX-2309's `c-member-tests` for the eighth review of the member (87d725fd) that concern the
 * advisor: Kimi K3.1 Pro's findings 4 (the advisor's history brought to a form the next route reads and fits
 * before the batch's first request, also with automatic compaction off) and 5 (a batch the advisor's route hook
 * stops is kept, not dropped). Each row runs advisor batches through a session's prompts, as the advisor reviews
 * the primary's turns, and asserts what the mock providers received: which route each advisor request went to,
 * its size against that route's window, and what it carried.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	advisorBatch,
	CYBER_POLICY,
	clockAt,
	NATIVE_STATE,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	PLACEHOLDER,
	type RouteRequest,
	requestText,
	routeOf,
	routesOf,
	SOL_ROUTE,
	useRouteRows,
} from "./helpers/model-route-rows";

const MINI_ROUTE = "openai/gpt-4o-mini";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const MINUTE_MS = 60_000;
const OUTAGE = "error: 503 Service Unavailable";
/** The window of the small Claude model of the advisor's chain: the advisor's history after its first batch is twice as large. */
const SMALL_WINDOW = 8_000;
const FILLER = "the quick brown fox jumps over the lazy dog. ";

const rows = useRouteRows({
	name: "model-route-rows-round8-advisor",
	extraYml: `  anthropic:
    modelOverrides:
      claude-sonnet-4-5:
        contextWindow: ${SMALL_WINDOW}
`,
});

/** Four characters a token: the size of a request a provider received, its system prompt, messages and tools. */
const requestTokens = (context: Context): number =>
	Math.ceil(JSON.stringify([context.systemPrompt ?? "", context.messages, context.tools ?? []]).length / 4);

const advisorRequests = (requests: readonly RouteRequest[]) => requests.filter(request => request.by === "advisor");

/** The compaction's summaries, stubbed: each records the model it ran on. */
function stubSummaries(): Model[] {
	const summarizers: Model[] = [];
	vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
		summarizers.push(model);
		return {
			summary: `SUMMARY by ${model.provider}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		};
	});
	return summarizers;
}

/** The text of each notice the session's advisor emitted, in order. */
function advisorNotices(live: AgentSession): string[] {
	const notices: string[] = [];
	live.subscribe(event => {
		if (event.type === "notice" && event.source === "advisor") notices.push(event.message);
	});
	return notices;
}

/** An advisor compaction summary as OpenAI's remote compaction leaves it: a placeholder over opaque native history. */
function remoteCompactionSummary(): AgentMessage {
	const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
	const replacementHistory = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
		compactionItem,
	];
	const summary = {
		...compactionModule.createCompactionSummaryMessage(PLACEHOLDER, 50_000, new Date().toISOString(), {
			providerPayload: { type: "openaiResponsesHistory", provider: "openai", items: replacementHistory },
		}),
		advisorUsageAnchorStartIndex: 1,
		preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory, compactionItem } },
	};
	return summary;
}

const FIRST_TURN = `The first turn under review. ${FILLER.repeat(1_500)}`;
const SECOND_TURN = "The second turn under review, SECOND-TURN-MARKER.";

/**
 * Kimi finding 4 (i): the primary runs on Gemini; the advisor asks for GPT-4o mini, whose chain names a Claude model
 * with an 8,000-token window, and automatic compaction is off. The first batch carries about 17,000 tokens and is
 * answered on GPT-4o mini; GPT-4o mini answers the second batch with `failure`, so the batch goes on on Claude.
 */
async function advisorMovesToSmallClaude(failure: MockResponse) {
	const summarizers = stubSummaries();
	const session = rows.session({
		model: rows.model("google", "gemini-2.5-flash"),
		chains: { advisor: [SONNET_ROUTE] },
		roles: { advisor: MINI_ROUTE },
		settings: { "advisor.syncBacklog": "1", "compaction.enabled": false },
		answer: () => OK,
		advisor: (model, attempt) => (routeOf(model) === MINI_ROUTE && attempt === 2 ? failure : OK),
	});
	expect(session.live.setAdvisorEnabled(true)).toBe(true);

	await advisorBatch(session.live, FIRST_TURN);
	await advisorBatch(session.live, SECOND_TURN);

	return { ...session, summarizers };
}

/** The request the small Claude model got carries the second batch and fits its window. */
function expectFittingClaudeRequest(requests: readonly RouteRequest[], summarizers: readonly Model[]): void {
	const sent = advisorRequests(requests);
	expect(routesOf(sent)).toEqual([MINI_ROUTE, MINI_ROUTE, SONNET_ROUTE]);
	// The history the advisor holds after its first batch does not fit Claude's window by itself.
	expect(requestTokens(sent[0]!.context)).toBeGreaterThan(SMALL_WINDOW);
	const claude = sent[2]!;
	expect(requestText(claude)).toContain("SECOND-TURN-MARKER");
	expect({ route: claude.route, tokens: requestTokens(claude.context) <= SMALL_WINDOW }).toEqual({
		route: SONNET_ROUTE,
		tokens: true,
	});
	// Nothing goes to an OpenAI route for the compaction.
	expect(summarizers.filter(model => model.identity.class === "openai")).toEqual([]);
}

describe("c-member-tests rows: review round 8 of the member (87d725fd), advisor", () => {
	it("round 8, Kimi finding 4 (bring the advisor's history to a form the next route reads and fits): with automatic compaction off, an ordinary outage of the advisor's OpenAI route moves its batch to a small-window Claude model, and the request Claude gets is compacted and fits its window", async () => {
		const { requests, summarizers } = await advisorMovesToSmallClaude(OVERLOADED);

		expectFittingClaudeRequest(requests, summarizers);
	}, 20_000);

	it("round 8, Kimi finding 4 (bring the advisor's history to a form the next route reads and fits): with automatic compaction off, an OpenAI cyber_policy refusal of the advisor's batch moves it to a small-window Claude model, and the request Claude gets is compacted and fits its window", async () => {
		const { requests, summarizers } = await advisorMovesToSmallClaude(CYBER_POLICY);

		expectFittingClaudeRequest(requests, summarizers);
	}, 20_000);

	it("round 8, Kimi finding 4 (bring the advisor's history to a form the next route reads and fits): an advisor holding OpenAI remote-compaction history whose Sol route fails moves its batch to Claude in a request Claude reads, rather than failing the batch", async () => {
		const { live, requests } = rows.session({
			model: rows.model("google", "gemini-2.5-flash"),
			chains: { advisor: [OPUS_ROUTE] },
			roles: { advisor: SOL_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: model => (routeOf(model) === SOL_ROUTE ? OVERLOADED : OK),
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const advisorAgent = live.getAdvisorAgent();
		expect(advisorAgent).toBeDefined();
		// The advisor's history is an OpenAI remote compaction: only Sol's provider replays it.
		advisorAgent?.replaceMessages([remoteCompactionSummary()]);

		await advisorBatch(live, SECOND_TURN);

		const sent = advisorRequests(requests);
		expect(routesOf(sent)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		const claude = sent[1];
		expect(requestText(claude)).toContain("SECOND-TURN-MARKER");
		expect(requestText(claude)).not.toContain(NATIVE_STATE);
		expect(requestText(claude)).not.toContain(PLACEHOLDER);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("running");
	}, 20_000);

	it("round 8, Kimi finding 5 (keep a batch the advisor's route hook stops): with every advisor route cooling past the bound, the batch ends with the model_cooldown stop and sends nothing, and the first batch after the deadline delivers it to the advisor", async () => {
		const until = Date.now() + 20 * MINUTE_MS;
		rows.registry.suppressSelector(SONNET_ROUTE, until, OUTAGE);
		rows.registry.suppressSelector(GEMINI_ROUTE, until, OUTAGE);
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1", "retry.maxDelayMs": 60_000 },
			answer: () => OK,
			advisor: () => OK,
		});
		const notices = advisorNotices(live);
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The first turn under review, FIRST-TURN-MARKER.");

		expect(advisorRequests(requests)).toEqual([]);
		const deadline = new Date(until).toISOString();
		expect(notices.filter(notice => notice.includes(deadline))).toHaveLength(1);

		clockAt(until + MINUTE_MS);
		await advisorBatch(live, SECOND_TURN);

		const sent = advisorRequests(requests);
		expect(routesOf(sent)).toEqual([SONNET_ROUTE]);
		expect(requestText(sent[0])).toContain("FIRST-TURN-MARKER");
		expect(requestText(sent[0])).toContain("SECOND-TURN-MARKER");
	});

	it("round 8, Kimi finding 5 (keep a batch the advisor's route hook stops), outcome only: the review of a turn that ended while every advisor route was cooling reaches the advisor by the next batch", async () => {
		const until = Date.now() + 20 * MINUTE_MS;
		rows.registry.suppressSelector(SONNET_ROUTE, until, OUTAGE);
		rows.registry.suppressSelector(GEMINI_ROUTE, until, OUTAGE);
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1", "retry.maxDelayMs": 60_000 },
			answer: () => OK,
			advisor: () => OK,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The first turn under review, FIRST-TURN-MARKER.");
		clockAt(until + MINUTE_MS);
		await advisorBatch(live, SECOND_TURN);

		const reviewed = advisorRequests(requests).map(request => requestText(request));
		expect(reviewed.some(text => text.includes("FIRST-TURN-MARKER"))).toBe(true);
		expect(reviewed.some(text => text.includes("SECOND-TURN-MARKER"))).toBe(true);
	});
});
