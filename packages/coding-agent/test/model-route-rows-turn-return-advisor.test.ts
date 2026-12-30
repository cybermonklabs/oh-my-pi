/**
 * The advisor rows of `c-agents`: an advisor goes back to its requested model at its next batch. Each batch starts with
 * a route choice, and the route stays fixed for the batch: a batch that serves on a fallback of the advisor's requested
 * model stays on it after the requested model's cooldown ends, and the next batch starts on the requested model. A
 * batch on the requested model keeps the advisor runtime's failure policy (its same-model retries).
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import {
	advisorBatch,
	clockAt,
	OK,
	type RouteRequest,
	routeOf,
	routesOf,
	useRouteRows,
} from "./helpers/model-route-rows";

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const MINUTE_MS = 60_000;

const rows = useRouteRows({ name: "model-route-rows-turn-return-advisor" });

/** A reply of the advisor that calls its `read` tool once. */
const READ: MockResponse = { content: [{ type: "toolCall", name: "read", arguments: {} }] };

/** Anthropic's classifier refusal before any output. */
const REFUSAL: MockResponse = {
	content: [],
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined the reply." },
	errorMessage: "Refusal (cyber): Classifier declined.",
};

const advisorRequests = (requests: readonly RouteRequest[]) => requests.filter(request => request.by === "advisor");

/** The advisor's `read` tool in these rows: each call moves the clock to `at` and records itself in `executed`. */
function readTool(at: () => number, executed: number[]): AgentTool {
	return {
		name: "read",
		label: "Read",
		description: "Reads a file",
		parameters: type({}),
		execute: async () => {
			executed.push(executed.length + 1);
			clockAt(at());
			return { content: [{ type: "text", text: "read completed" }] };
		},
	};
}

describe("c-agents: an advisor goes back to its requested model at its next batch", () => {
	it("a batch on Gemini while Sonnet cools stays on Gemini after Sonnet's cooldown ends, and the next batch starts on Sonnet", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(SONNET_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			// Gemini reads twice; the second read passes Sonnet's cooldown.
			advisor: (model, attempt) => (routeOf(model) === GEMINI_ROUTE ? (attempt <= 2 ? READ : OK) : OK),
			extra: {
				advisorTools: fixedAdvisorTools(
					readTool(() => (executed.length === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed),
				),
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");
		expect(routesOf(advisorRequests(requests))).toEqual([GEMINI_ROUTE, GEMINI_ROUTE, GEMINI_ROUTE]);
		expect(executed).toEqual([1, 2]);

		await advisorBatch(live, "The next turn under review");
		expect(routesOf(advisorRequests(requests))).toEqual([GEMINI_ROUTE, GEMINI_ROUTE, GEMINI_ROUTE, SONNET_ROUTE]);
	}, 20_000);

	it("the next batch on Sonnet keeps the runtime's same-model refusal retry: a refusal there is sent to Sonnet again, not walked to Gemini", async () => {
		const start = Date.now();
		const until = start + 10 * MINUTE_MS;
		clockAt(start);
		rows.registry.suppressSelector(SONNET_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: (model, attempt) =>
				routeOf(model) === GEMINI_ROUTE ? (attempt === 1 ? READ : OK) : attempt === 1 ? REFUSAL : OK,
			extra: { advisorTools: fixedAdvisorTools(readTool(() => until + MINUTE_MS, executed)) },
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");
		await advisorBatch(live, "The next turn under review");

		expect(routesOf(advisorRequests(requests))).toEqual([GEMINI_ROUTE, GEMINI_ROUTE, SONNET_ROUTE, SONNET_ROUTE]);
	}, 20_000);
});
