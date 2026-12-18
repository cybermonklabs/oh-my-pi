/**
 * The row of LINUX-2309's `c-member-tests` for finding 6 of Kimi K3.1 Pro's review of the member (87d725fd): a worker
 * thread keeps the later deadline its owner holds for a route when its own record is shorter. The row drives
 * AgentSessions in a worker's mirror registry (`joinWorker`) and asserts which route received which request, and the
 * deadline a caller reads.
 */
import { describe, expect, it } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	clockAt,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { joinWorker } from "./helpers/model-route-rows-thread";

const rows = useRouteRows({ name: "model-route-rows-round8-cooldowns" });

const MINUTE_MS = 60_000;
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
/** A failure whose text names no known limit: the router cools its route for 5 minutes. */
const UPSTREAM_RESET: MockResponse = {
	stopReason: "error",
	errorMessage: "upstream connect error or disconnect/reset before headers. reset reason: connection termination",
};

describe("c-member-tests rows: review round 8 of the member (87d725fd), cooldowns", () => {
	it("round 8, Kimi finding 6 (a worker keeps its owner's later deadline): with the owner's hour for Sol on the link and no owner batch delivered, a subagent's five minutes on Sol leave no session of the worker sending to Sol six minutes on", async () => {
		const thread = joinWorker(rows, rows.registry);
		// The owner holds Sol for an hour; its broadcast is on the link to the worker, not received.
		const hourLater = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, hourLater, "usage: the root's quota");
		await Promise.resolve();
		// A subagent in the worker fails on Sol: its five minutes go to the owner, which keeps its hour.
		const first = thread.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? UPSTREAM_RESET : OK),
		});
		await turn(first.live, "Fail on Sol");
		thread.deliverToOwner();
		await Promise.resolve();

		// No owner batch reaches the worker; six minutes on, the worker's own five minutes have ended.
		clockAt(Date.now() + 6 * MINUTE_MS);
		const sibling = thread.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
		await turn(first.live, "The subagent six minutes on");
		await turn(sibling.live, "A sibling subagent six minutes on");

		const { worker } = thread;
		expect({
			first: routesOf(first.requests),
			sibling: routesOf(sibling.requests),
			owner: rows.coolingUntil(SOL_ROUTE),
			// A base whose registry cannot tell a cooldown's end reads none.
			worker: "selectorSuppressedUntil" in worker ? worker.selectorSuppressedUntil(SOL_ROUTE) : undefined,
		}).toEqual({
			first: [SOL_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
			sibling: [OPUS_ROUTE],
			owner: hourLater,
			worker: hourLater,
		});
	});
});
