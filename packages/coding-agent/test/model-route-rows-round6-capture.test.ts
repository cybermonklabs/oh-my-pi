/**
 * A row of LINUX-2309's `c-member-tests` for the review of the member at 9aa51ddd (comment 95153588), its note on
 * the writers of a route: "A private auto-learn capture constructs a bare agent with a copied model and calls
 * `prompt` without a route hook (`src/sdk.ts:1990-2005,2041-2064,2080,6330`); guarding that call is not choosing a
 * route for it." The capture replays the source turn on that turn's route, so that route is its one candidate: the
 * router answers for it (`AgentSession.chooseReplayRoute`, installed as the capture agent's route hook), so a capture
 * waits for the route's cooldown within `retry.maxDelayMs` and sends nothing past it. At 9aa51ddd the capture agent
 * has no route hook: it asks for its route at once, while it cools.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentRouteHook, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createAutoLearnCaptureRunner } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { HOUR_MS, OK, type RouteRequest, routesOf, SOL_ROUTE, turn, useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round6-capture" });

const learnTool: AgentTool = {
	name: "learn",
	label: "learn",
	description: "Remember a fact",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "captured" }] }),
};

/** The session's replay route hook, as `sdk.ts` installs it on the capture agent; undefined where the session has none. */
function replayRouteHook(live: AgentSession): AgentRouteHook | undefined {
	if (!("chooseReplayRoute" in live) || typeof live.chooseReplayRoute !== "function") return undefined;
	return request => live.chooseReplayRoute(request);
}

/** A capture of `live`'s last turn, as the session runs one (`runAutolearnCapture`); its requests and stream calls. */
async function capture(live: AgentSession) {
	const requests: RouteRequest[] = [];
	const calls: string[] = [];
	const runCapture = createAutoLearnCaptureRunner({
		sourceAgent: live.agent,
		captureTools: () => [learnTool],
		send: capture => live.sendFromCommitted("autolearn-capture", capture),
		routeHook: replayRouteHook(live),
		createAgent: options =>
			new Agent({
				...options,
				convertToLlm,
				streamFn: rows.recorder(() => OK, "side", { requests, calls, run: () => 0 }),
			}),
	});
	await live.runAutolearnCapture(signal => runCapture("Capture what this turn learned", signal));
	return { requests, calls };
}

describe("c-member-tests rows: review round 6 of the member (9aa51ddd, 95153588), the writers note", () => {
	it("round 6, writers note (route the private auto-learn capture): a capture of a turn whose route cools briefly waits for the cooldown and sends after it", async () => {
		const { live, requests } = rows.session({ model: rows.sol, answer: () => OK });
		await turn(live, "The source turn");
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		const solEnds = Date.now() + 400;
		rows.registry.suppressSelector(SOL_ROUTE, solEnds, "error: 503 Service Unavailable");

		const captured = await capture(live);

		expect(routesOf(captured.requests)).toEqual([SOL_ROUTE]);
		expect(captured.requests[0]!.at).toBeGreaterThanOrEqual(solEnds);
	});

	it("round 6, writers note (route the private auto-learn capture): a capture whose route cools past the bound asks for no request at all", async () => {
		const { live, requests } = rows.session({ model: rows.sol, answer: () => OK });
		await turn(live, "The source turn");
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");

		const captured = await capture(live);

		// No stream call at all: the router's stop ends the capture's run before its first request.
		expect({ calls: captured.calls, requests: routesOf(captured.requests) }).toEqual({ calls: [], requests: [] });
	});
});
