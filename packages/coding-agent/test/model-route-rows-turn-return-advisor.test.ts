/**
 * The advisor rows of `c-agents`: an advisor batch that serves on a fallback of the advisor's requested
 * model goes back to the requested model at the batch's next turn once the router would choose it again, inside the
 * same batch (the advisor's prompt continues the same conversation in a new run), and keeps the advisor's own holds
 * (`c-rule` (1), (3), (4)) and the history rules (`c-boundary` (3), (4)). Each row runs a multi-request advisor batch
 * through a session's prompt and asserts the routes the advisor's requests went to.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AdvisorRouteHolds } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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
const GPT4O_ROUTE = "openai/gpt-4o";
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

describe("c-agents: an advisor batch returns to the advisor's requested model at its next turn", () => {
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
		const succeeded: Array<{ model: string; afterRequests: number }> = [];
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") applied.push(advisorRequests(requests).length);
			if (event.type === "retry_fallback_succeeded") {
				succeeded.push({ model: event.model, afterRequests: advisorRequests(requests).length });
			}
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
		// Gemini, which answered the batch's first two turns, is reported as served once, before the returned request.
		expect(succeeded.map(event => event.afterRequests)).toEqual([2]);
		expect(succeeded[0]?.model).toContain("gemini-2.5-flash");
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
			tools: request.context.tools ?? [],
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

	it("a returned request that fails again keeps the batch's fallback work: the next request on Gemini carries the batch's two reads", async () => {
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
			// Gemini reads twice (the second read passes Sonnet's cooldown); the returned request to Sonnet fails.
			advisor: (model, attempt) =>
				routeOf(model) === GEMINI_ROUTE ? (attempt <= 2 ? READ : OK) : attempt === 1 ? OVERLOADED : OK,
			extra: {
				advisorTools: [readTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");

		const advisor = advisorRequests(requests);
		expect(routesOf(advisor).slice(0, 4)).toEqual([GEMINI_ROUTE, GEMINI_ROUTE, SONNET_ROUTE, GEMINI_ROUTE]);
		// The failed return drops only its own reply: the batch goes on on Gemini from the two reads it made.
		const toolResults = advisor[3]!.context.messages.filter(message => message.role === "toolResult");
		expect(toolResults).toHaveLength(2);
	}, 20_000);

	it("c-rule (5) for the advisor: a return that fails again records Sonnet's new cooldown and walks to Gemini as before (Sonnet held for the rest of the batch), each read runs once, and no request goes to Sonnet before that cooldown ends", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(SONNET_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		let secondUntil: number | undefined;
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: (model, attempt) =>
				routeOf(model) === GEMINI_ROUTE
					? attempt <= 3
						? READ
						: OK
					: attempt === 1
						? OVERLOADED
						: { content: ["reviewed on Sonnet"] },
			extra: {
				advisorTools: [
					readTool(call => {
						if (call === 1) return start + 5 * MINUTE_MS;
						if (call === 2) return until + MINUTE_MS;
						// After the failed return: past the cooldown the failure recorded.
						secondUntil = rows.coolingUntil(SONNET_ROUTE);
						return (secondUntil ?? Date.now()) + 1_000;
					}, executed),
				],
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");
		await advisorBatch(live, "The next turn under review");

		const advisor = advisorRequests(requests);
		// The failed return walked to Gemini, which held the batch to its end; the next batch went back to Sonnet.
		expect(routesOf(advisor)).toEqual([
			GEMINI_ROUTE,
			GEMINI_ROUTE,
			SONNET_ROUTE,
			GEMINI_ROUTE,
			GEMINI_ROUTE,
			SONNET_ROUTE,
		]);
		expect(executed).toEqual([1, 2, 3]);
		expect(secondUntil).toBeGreaterThan(until + MINUTE_MS);
		expect(advisor[5]!.at).toBeGreaterThanOrEqual(secondUntil!);
		// The requests after the failure carry the reads made before it, each once, and then the next.
		const ids = (request: RouteRequest) =>
			request.context.messages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : []));
		expect(ids(advisor[3]!)).toHaveLength(2);
		expect(ids(advisor[4]!)).toHaveLength(3);
		expect(new Set(ids(advisor[4]!)).size).toBe(3);
	}, 20_000);

	it("c-rule (4) for the advisor: the return leaves the advisor's holds as they were: GPT-4o, which the batch's walk left for Gemini, is still held when the returned request goes to Sonnet", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(SONNET_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		let before: AdvisorRouteHolds[] | undefined;
		let after: AdvisorRouteHolds[] | undefined;
		const session = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GPT4O_ROUTE, GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: (model, attempt) => {
				const route = routeOf(model);
				if (route === GPT4O_ROUTE) return OVERLOADED;
				if (route === GEMINI_ROUTE) {
					before = session.live.getAdvisorRouteHolds();
					return attempt === 1 ? READ : OK;
				}
				after = session.live.getAdvisorRouteHolds();
				return { content: ["reviewed on Sonnet"] };
			},
			extra: { advisorTools: [readTool(() => until + MINUTE_MS, executed)] },
		});
		const { live, requests } = session;
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The turn under review");

		expect(routesOf(advisorRequests(requests))).toEqual([GPT4O_ROUTE, GEMINI_ROUTE, SONNET_ROUTE]);
		expect(before?.[0]?.heldRoutes.length).toBeGreaterThan(0);
		expect(after).toEqual(before);
	}, 20_000);

	it.each(["advisor turned off", "session disposed"] as const)(
		"an advisor %s while its return check reads Sonnet's key starts no continuation and sends Sonnet nothing",
		async condition => {
			const start = Date.now();
			clockAt(start);
			const until = start + 10 * MINUTE_MS;
			rows.registry.suppressSelector(SONNET_ROUTE, until, "error: 503 Service Unavailable");
			const executed: number[] = [];
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let held = false;
			const getApiKey = rows.registry.getApiKey.bind(rows.registry);
			vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
				if (model.provider === "anthropic" && executed.length === 1 && !held) {
					held = true;
					entered.resolve();
					await release.promise;
				}
				return getApiKey(model, sessionId, options);
			});
			const { live, requests } = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				chains: { advisor: [GEMINI_ROUTE] },
				roles: { advisor: SONNET_ROUTE },
				settings: { "advisor.syncBacklog": "1" },
				answer: () => OK,
				advisor: (model, attempt) => (routeOf(model) === GEMINI_ROUTE ? (attempt === 1 ? READ : OK) : OK),
				extra: { advisorTools: [readTool(() => until + MINUTE_MS, executed)] },
			});
			expect(live.setAdvisorEnabled(true)).toBe(true);
			const advisorAgent = live.getAdvisorAgent();
			if (!advisorAgent) throw new Error("expected the advisor agent");

			void live.prompt("The turn under review");
			await entered.promise;
			if (condition === "advisor turned off") live.setAdvisorEnabled(false);
			else await live.dispose();
			release.resolve();
			await advisorAgent.waitForIdle();

			expect(held).toBe(true);
			expect(routesOf(advisorRequests(requests))).toEqual([GEMINI_ROUTE]);
		},
		20_000,
	);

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
