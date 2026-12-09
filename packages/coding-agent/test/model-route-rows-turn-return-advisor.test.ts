/**
 * The advisor rows of INFRA-1824's `c-agents`: an advisor batch that serves on a fallback of the advisor's requested
 * model goes back to the requested model at the batch's next turn once the router would choose it again, inside the
 * same batch (the advisor's prompt continues the same conversation in a new run), and keeps the advisor's own holds
 * (`c-rule` (1), (3), (4)) and the history rules (`c-boundary` (3), (4)). Each row runs a multi-request advisor batch
 * through a session's prompt and asserts the routes the advisor's requests went to.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	advisorBatch,
	clockAt,
	OK,
	OVERLOADED,
	type RouteRequest,
	requestText,
	routeOf,
	routesOf,
	useRouteRows,
} from "./helpers/model-route-rows";

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
/** An advisor model whose window the advisor's history outgrows within one batch. */
const SMALL_ROUTE = "anthropic/claude-opus-4-5";
const SMALL_WINDOW = 4_000;
const MINUTE_MS = 60_000;
const FILLER = "the quick brown fox jumps over the lazy dog. ";

const rows = useRouteRows({
	name: "model-route-rows-turn-return-advisor",
	extraYml: `  anthropic:
    modelOverrides:
      claude-opus-4-5:
        contextWindow: ${SMALL_WINDOW}
`,
});

/** A reply of the advisor that calls its `read` tool once. */
const READ: MockResponse = { content: [{ type: "toolCall", name: "read", arguments: {} }] };

const advisorRequests = (requests: readonly RouteRequest[]) => requests.filter(request => request.by === "advisor");

/**
 * The advisor's `read` tool in these rows: its `n`th call (1-based) moves the clock to `at(n)` and returns `text`, so
 * a row decides where the requested model's cooldown stands at each of the batch's turn boundaries.
 */
function readTool(at: (call: number) => number | undefined, executed: number[], text = "read"): AgentTool {
	return {
		name: "read",
		label: "Read",
		description: "Reads a file",
		parameters: type({}),
		execute: async () => {
			const call = executed.length + 1;
			executed.push(call);
			const next = at(call);
			if (next !== undefined) clockAt(next);
			return { content: [{ type: "text", text }] };
		},
	};
}

describe("INFRA-1824 c-agents: an advisor batch returns to the advisor's requested model at its next turn", () => {
	it("a multi-request batch on Gemini while Sonnet cools goes back to Sonnet at the turn after Sonnet's cooldown ends, inside the batch, with no event of a fallback and no cooldown of its own", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(SONNET_ROUTE, until, "error: 503 Service Unavailable");
		const otherUntil = start + 60 * MINUTE_MS;
		rows.registry.suppressSelector("openai/gpt-4o", otherUntil, "error: other route");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: (model, attempt) =>
				routeOf(model) === GEMINI_ROUTE ? (attempt <= 2 ? READ : OK) : { content: ["reviewed on Sonnet"] },
			extra: {
				advisorTools: [readTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
			},
		});
		const applied: number[] = [];
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") applied.push(advisorRequests(requests).length);
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");

		const advisor = advisorRequests(requests);
		expect(routesOf(advisor)).toEqual([GEMINI_ROUTE, GEMINI_ROUTE, SONNET_ROUTE]);
		expect(executed).toEqual([1, 2]);
		// The returned request answers both tool results once and carries the batch once.
		const returned = advisor[2]!;
		const ids = returned.context.messages.flatMap(message =>
			message.role === "toolResult" ? [message.toolCallId] : [],
		);
		expect(new Set(ids).size).toBe(2);
		expect(ids).toHaveLength(2);
		expect(requestText(returned).split("The turn under review").length - 1).toBe(
			requestText(advisor[0]).split("The turn under review").length - 1,
		);
		// The return announced no fallback, cooled nothing, and left other routes' cooldowns as they were.
		expect(applied.filter(count => count > 0)).toEqual([]);
		expect(rows.isCooling(GEMINI_ROUTE)).toBe(false);
		expect(rows.coolingUntil(SONNET_ROUTE) ?? 0).toBeLessThanOrEqual(until);
		expect(rows.coolingUntil("openai/gpt-4o")).toBe(otherUntil);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("running");
	}, 20_000);

	it("the returned advisor request carries the advisor's own system prompt, tools and cache key: those of its next batch on Sonnet", async () => {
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
			advisor: (model, attempt) => (routeOf(model) === GEMINI_ROUTE ? (attempt <= 2 ? READ : OK) : OK),
			extra: {
				advisorTools: [readTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");
		expect(routesOf(advisorRequests(requests))).toEqual([GEMINI_ROUTE, GEMINI_ROUTE, SONNET_ROUTE]);
		await advisorBatch(live, "The next turn under review");

		const [fallback, , returned, control] = advisorRequests(requests) as [
			RouteRequest,
			RouteRequest,
			RouteRequest,
			RouteRequest,
		];
		expect(control.route).toBe(SONNET_ROUTE);
		const surface = (request: RouteRequest) => ({
			systemPrompt: request.context.systemPrompt,
			tools: (request.context.tools ?? []).map(tool => tool.name),
			promptCacheKey: request.options?.promptCacheKey,
			sessionId: request.options?.sessionId,
		});
		expect(surface(returned)).toEqual(surface(control));
		for (const key of ["systemPrompt", "tools", "promptCacheKey"] as const) {
			if (!Bun.deepEquals(surface(fallback)[key], surface(control)[key])) {
				expect(surface(returned)[key]).not.toEqual(surface(fallback)[key]);
			}
		}
	}, 20_000);

	it("c-rule (1) for the advisor: a batch that walked away from Sonnet keeps Sonnet held for the rest of the batch, so a turn after Sonnet's cooldown ended stays on Gemini, and the next batch goes back to Sonnet", async () => {
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: (model, attempt) => {
				if (routeOf(model) === SONNET_ROUTE) return attempt === 1 ? OVERLOADED : OK;
				return attempt === 1 ? READ : OK;
			},
			extra: {
				// The tool call passes Sonnet's cooldown, which the failure recorded.
				advisorTools: [readTool(() => (rows.coolingUntil(SONNET_ROUTE) ?? Date.now()) + 1_000, executed)],
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");
		expect(routesOf(advisorRequests(requests))).toEqual([SONNET_ROUTE, GEMINI_ROUTE, GEMINI_ROUTE]);
		expect(executed).toEqual([1]);

		await advisorBatch(live, "The next turn under review");
		expect(routesOf(advisorRequests(requests))).toEqual([SONNET_ROUTE, GEMINI_ROUTE, GEMINI_ROUTE, SONNET_ROUTE]);
	}, 20_000);

	it("c-boundary (4) for the advisor: a requested model whose window the batch's history no longer fits takes no request inside the batch, even once its cooldown ended", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(SMALL_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SMALL_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: (model, attempt) => (routeOf(model) === GEMINI_ROUTE ? (attempt <= 2 ? READ : OK) : OK),
			extra: {
				// Each read returns more than the small model's window.
				advisorTools: [
					readTool(
						call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS),
						executed,
						FILLER.repeat(2 * SMALL_WINDOW),
					),
				],
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");

		expect(routesOf(advisorRequests(requests))).toEqual([GEMINI_ROUTE, GEMINI_ROUTE, GEMINI_ROUTE]);
		expect(executed).toEqual([1, 2]);
	}, 20_000);
});
