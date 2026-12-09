/**
 * The rows of LINUX-2309's `c-member-tests` for the ninth review of the member (53d7e365) that concern the advisor:
 * Kimi K3.1 Pro's finding 2, the advisor's history fitted to the route of its next batch with automatic compaction
 * off also when that route is the one the history grew on. Each row runs advisor batches through a session's prompts
 * and asserts the size of each advisor request against the window of the route that received it.
 */
import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import {
	advisorBatch,
	CYBER_POLICY,
	OK,
	type RouteRequest,
	requestText,
	routeOf,
	routesOf,
	useRouteRows,
} from "./helpers/model-route-rows";

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const MINI_ROUTE = "openai/gpt-4o-mini";
/** The window of the small Claude model: two of the reviewed turns below, with the advisor's prompt, overflow it. */
const SMALL_WINDOW = 8_000;
const FILLER = "the quick brown fox jumps over the lazy dog. ";
/** A reviewed turn of about four thousand tokens: one fits the small window with the advisor's prompt, two do not. */
const turnText = (marker: string) => `The turn under review, ${marker}. ${FILLER.repeat(350)}`;

const rows = useRouteRows({
	name: "model-route-rows-round9-advisor",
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

/** The compaction's summaries, stubbed. */
function stubSummaries(): void {
	vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "SUMMARY of the earlier reviews",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
	}));
}

/** The last advisor request went to the small Claude model, carries the second turn and fits its window. */
function expectSecondBatchFitsClaude(requests: readonly RouteRequest[]): void {
	const sent = advisorRequests(requests);
	const last = sent.at(-1);
	expect(last?.route).toBe(SONNET_ROUTE);
	expect(requestText(last)).toContain("SECOND-TURN-MARKER");
	expect({ route: last?.route, fits: last ? requestTokens(last.context) <= SMALL_WINDOW : false }).toEqual({
		route: SONNET_ROUTE,
		fits: true,
	});
}

describe("c-member-tests rows: review round 9 of the member (53d7e365), advisor", () => {
	it("round 9, Kimi finding 2 (fit the advisor's history to its route with automatic compaction off, also the route it grew on): an advisor on a small-window Claude model whose history grows past the window on that route sends its next batch compacted to fit", async () => {
		stubSummaries();
		const { live, requests } = rows.session({
			model: rows.model("google", "gemini-2.5-flash"),
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1", "compaction.enabled": false, "compaction.methodOrder": ["soft"] },
			answer: () => OK,
			advisor: () => OK,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, turnText("FIRST-TURN-MARKER"));
		await advisorBatch(live, turnText("SECOND-TURN-MARKER"));

		expect(routesOf(advisorRequests(requests))).toEqual([SONNET_ROUTE, SONNET_ROUTE]);
		expectSecondBatchFitsClaude(requests);
	}, 20_000);

	it("round 9, Kimi finding 2 (fit the advisor's history to its route with automatic compaction off, also the route it grew on): after an OpenAI cyber_policy refusal moves the advisor to a small-window Claude model, its next batch, again on that Claude route, is compacted to fit", async () => {
		stubSummaries();
		const { live, requests } = rows.session({
			model: rows.model("google", "gemini-2.5-flash"),
			chains: { advisor: [SONNET_ROUTE] },
			roles: { advisor: MINI_ROUTE },
			settings: { "advisor.syncBacklog": "1", "compaction.enabled": false, "compaction.methodOrder": ["soft"] },
			answer: () => OK,
			// GPT-4o mini refuses the first batch with cyber_policy, which closes every OpenAI route for the hour.
			advisor: model => (routeOf(model) === MINI_ROUTE ? CYBER_POLICY : OK),
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, turnText("FIRST-TURN-MARKER"));
		expect(routesOf(advisorRequests(requests))).toEqual([MINI_ROUTE, SONNET_ROUTE]);
		await advisorBatch(live, turnText("SECOND-TURN-MARKER"));

		expect(routesOf(advisorRequests(requests))).toEqual([MINI_ROUTE, SONNET_ROUTE, SONNET_ROUTE]);
		expectSecondBatchFitsClaude(requests);
	}, 20_000);
});
