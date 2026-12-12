/**
 * The rows of LINUX-2309's `c-member-tests` for the sixth review of the member (9aa51ddd, comment 95153588)
 * that hold the run boundary: findings 1, 2, 3 and 16, each named after its finding
 * (`round 6, finding N (...)`). A run's route and its effort are the router's choice at the run's start and stay
 * fixed for the run; an available model chosen meanwhile serves the next turn in a new run; a refit of a model's
 * metadata changes neither field's route; and the receipt reports the effort the serving route ran at. Each row drives an
 * AgentSession and fails at 9aa51ddd for its finding's reason. Round 5's rows of finding 4 and finding 21 hold the
 * same boundary for a key read and a compaction (`model-route-rows-round5.test.ts`).
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import {
	clockAt,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	requestedOf,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round6-boundary" });

const MINI_ROUTE = "openai/gpt-4o-mini";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const TERRA_ROUTE = "openai/gpt-5.6-terra";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

const requestedRoute = (live: AgentSession) => {
	const requested = requestedOf(live);
	return requested && routeOf(requested);
};

/** A reply that calls `name` once with no arguments. */
const callTool = (name: string): MockResponse => ({ content: [{ type: "toolCall", name, arguments: {} }] });

/** A tool named `name` that answers `text`, after `before` resolves when given. */
function tool(name: string, text: string, before?: () => Promise<void>): AgentTool {
	return {
		name,
		label: name,
		description: `The ${name} tool`,
		parameters: type({}),
		execute: async () => {
			await before?.();
			return { content: [{ type: "text", text }] };
		},
	};
}

/** Resolves once `holds()` is true, polling the real clock; rejects after `timeoutMs`. */
async function until(holds: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
	const end = performance.now() + timeoutMs;
	while (!holds()) {
		if (performance.now() > end) throw new Error(`Timed out: ${what}`);
		await Bun.sleep(5);
	}
}

describe("c-member-tests rows: review round 6 of the member (9aa51ddd, 95153588), the run boundary", () => {
	it("round 6, finding 1: a person's model choice during a tool call starts the next turn on the chosen route in a new run", async () => {
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		const toolStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		rows.onCleanup(() => release.resolve());
		const step = tool("step", "stepped", async () => {
			toolStarted.resolve();
			await release.promise;
		});
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			tools: [step],
			answer: (model, attempt) => (routeOf(model) === OPUS_ROUTE && attempt === 1 ? callTool("step") : OK),
		});

		const prompted = live.prompt("Take one step on the route this run chose");
		await withTimeout(toolStarted.promise, 5_000, "The run on Opus called no tool");
		// The person chooses another model while the run's tool runs (RPC `set_model` calls this setter).
		await live.setModel(rows.model("openai", "gpt-4o-mini"));
		release.resolve();
		await prompted;
		await live.waitForIdle();
		await turn(live, "The next run, on the chosen model");

		expect({
			routes: routesOf(requests),
			firstRunKeptItsRoute: requests
				.filter(request => request.run === requests[0]?.run)
				.every(request => request.route === OPUS_ROUTE),
			switchRunIsNew: (requests[1]?.run ?? 0) > (requests[0]?.run ?? 0),
			nextRunIsNew: (requests[2]?.run ?? 0) > (requests[1]?.run ?? 0),
			toolResults: requests[1]?.context.messages.filter(message => message.role === "toolResult").length,
			requested: requestedRoute(live),
		}).toEqual({
			routes: [OPUS_ROUTE, MINI_ROUTE, MINI_ROUTE],
			firstRunKeptItsRoute: true,
			switchRunIsNew: true,
			nextRunIsNew: true,
			toolResults: 1,
			requested: MINI_ROUTE,
		});
	});

	it("round 6, finding 2 (do not install an obsolete result after a key lookup): a model a person chooses while the run's choice reads Opus's key serves that run, and the choice made for the earlier requested model is never installed", async () => {
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		const { live, requests, calls } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
		const pending = Promise.withResolvers<string | undefined>();
		rows.onCleanup(() => pending.resolve(undefined));
		const keyRead = Promise.withResolvers<void>();
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) => {
			if (routeOf(model) !== OPUS_ROUTE) return getApiKey(model, ...rest);
			keyRead.resolve();
			return pending.promise;
		});

		const prompted = live.prompt("Sol cools: the run's choice reads Opus's key");
		await withTimeout(keyRead.promise, 5_000, "The run's choice read no key of Opus");
		await live.setModel(rows.model("openai", "gpt-4o-mini"));
		pending.resolve("anthropic-test-key");
		await prompted;
		await live.waitForIdle();

		expect({
			routes: routesOf(requests),
			opusCalls: calls.filter(route => route === OPUS_ROUTE).length,
			serving: live.model && routeOf(live.model),
			requested: requestedRoute(live),
		}).toEqual({ routes: [MINI_ROUTE], opusCalls: 0, serving: MINI_ROUTE, requested: MINI_ROUTE });
	});

	describe("round 6, finding 3 (do not turn a temporary fallback into the user's preference)", () => {
		it("an extendedContext toggle while Terra serves for cooling Sol refits Terra's window, keeps Sol requested, and the first run after Sol's cooldown goes to Sol", async () => {
			const cooldownEnd = Date.now() + 10 * 60_000;
			rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
			const { live, requests } = rows.session({
				model: rows.sol,
				chains: { [SOL_ROUTE]: [TERRA_ROUTE] },
				answer: () => OK,
			});
			await turn(live, "Sol cools: Terra serves");
			const standardWindow = live.model?.contextWindow;

			cfgExtendedContext.set(live.settings, true);
			await until(() => live.model?.contextWindow !== standardWindow, "Terra's window was not refitted");
			const refit = {
				serving: live.model && routeOf(live.model),
				window: live.model?.contextWindow,
				requested: requestedRoute(live),
			};
			clockAt(cooldownEnd + 1_000);
			await turn(live, "After Sol's cooldown");

			expect({ standardWindow, refit, routes: routesOf(requests), requested: requestedRoute(live) }).toEqual({
				standardWindow: 272_000,
				refit: { serving: TERRA_ROUTE, window: 1_050_000, requested: SOL_ROUTE },
				routes: [TERRA_ROUTE, SOL_ROUTE],
				requested: SOL_ROUTE,
			});
		});

		it("a prewalk hand-off made while Opus serves for cooling Sol saves Sol as the model to return to: /new restores Sol, and the first run after Sol's cooldown goes to Sol", async () => {
			const cooldownEnd = Date.now() + HOUR_MS;
			rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
			const sonnet = rows.model("anthropic", "claude-sonnet-4-5");
			const { live, requests } = rows.session({
				model: rows.sol,
				chains: SOL_TO_OPUS,
				tools: [tool("write", "wrote")],
				sessionManager: SessionManager.inMemory(rows.dir),
				settings: { "prewalk.enabled": true },
				extra: { prewalk: { target: sonnet } },
				answer: (model, attempt) => (routeOf(model) === OPUS_ROUTE && attempt === 1 ? callTool("write") : OK),
			});

			// The first write hands off to Sonnet (prewalk), from the model the session asked for.
			await turn(live, "Plan, then write the change");
			const handedOff = { routes: routesOf(requests), requested: requestedRoute(live) };
			expect(await live.newSession()).toBe(true);
			const restored = requestedRoute(live);
			clockAt(cooldownEnd + 1_000);
			await turn(live, "A fresh task after Sol's cooldown");
			// /new re-arms the configured prewalk, whose planning nudge can take more than one request of the fresh task.
			const fresh = routesOf(requests.slice(handedOff.routes.length));

			expect({ handedOff, restored, fresh: [...new Set(fresh)] }).toEqual({
				handedOff: { routes: [OPUS_ROUTE, SONNET_ROUTE], requested: SONNET_ROUTE },
				restored: SOL_ROUTE,
				fresh: [SOL_ROUTE],
			});
		});
	});

	describe("round 6, finding 16 (apply and report the serving route's actual effort)", () => {
		const SOL_TO_OPUS_LOW = { [SOL_ROUTE]: [`${OPUS_ROUTE}:low`] };

		it("a person's choice of cooling Sol at high effort while Opus is configured at low: the next run on Opus runs at low", async () => {
			rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
			const { live, requests } = rows.session({
				model: rows.sol,
				chains: SOL_TO_OPUS_LOW,
				extra: { thinkingLevel: Effort.High },
				answer: () => OK,
			});

			// The choice is served between runs: Opus, since Sol cools.
			await live.setModel(rows.sol);
			const between = live.model && routeOf(live.model);
			await turn(live, "On Opus, at its configured effort");

			expect({
				between,
				routes: routesOf(requests),
				reasoning: requests[0]?.options?.reasoning,
				disableReasoning: requests[0]?.options?.disableReasoning === true,
			}).toEqual({ between: OPUS_ROUTE, routes: [OPUS_ROUTE], reasoning: Effort.Low, disableReasoning: false });
		});

		it("a session whose effort is off moves to Opus configured at high: the run sends at high with reasoning on", async () => {
			rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
			const { live, requests } = rows.session({
				model: rows.sol,
				chains: { [SOL_ROUTE]: [`${OPUS_ROUTE}:high`] },
				extra: { thinkingLevel: ThinkingLevel.Off },
				answer: () => OK,
			});

			await turn(live, "On Opus, at high");

			expect({
				routes: routesOf(requests),
				reasoning: requests[0]?.options?.reasoning,
				disableReasoning: requests[0]?.options?.disableReasoning === true,
			}).toEqual({ routes: [OPUS_ROUTE], reasoning: Effort.High, disableReasoning: false });
		});

		it("the receipt of a run Opus served at its configured low effort for Sol requested at high reports low", async () => {
			rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
			const { live, requests } = rows.session({
				model: rows.sol,
				chains: SOL_TO_OPUS_LOW,
				extra: { thinkingLevel: Effort.High },
				answer: () => OK,
			});

			await turn(live, "On Opus, at low");

			// `servingModel` is what the task executor publishes as the receipt (`resolvedThinkingLevel`).
			expect({
				routes: routesOf(requests),
				sent: requests[0]?.options?.reasoning,
				receipt: live.servingModel?.thinkingLevel,
				selector: live.servingModel?.selector,
			}).toEqual({
				routes: [OPUS_ROUTE],
				sent: Effort.Low,
				receipt: ThinkingLevel.Low,
				selector: `${OPUS_ROUTE}:low`,
			});
		});
	});
});
