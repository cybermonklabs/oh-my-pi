/**
 * The rows of LINUX-2309's `c-member-tests` for finding 1 of GPT-6.1 Sol's review of the member (53d7e365): a worker
 * thread's mirror that already holds a cooldown for a route, and records a shorter one, still asks its owner, so it
 * keeps (and its session writes to its transcript) the later deadline the owner holds before the owner's update
 * reaches the worker. Each row joins a worker's mirror registry to the file's registry (`joinWorker`), holds the
 * owner's updates on the link, and asserts the deadline the worker reads or which route received a request.
 */
import { describe, expect, it } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	clockAt,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	reopen,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { joinWorker } from "./helpers/model-route-rows-thread";

const rows = useRouteRows({ name: "model-route-rows-round9-cooldowns" });

const MINUTE_MS = 60_000;
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
/** A failure whose text names no known limit: the router cools its route for 5 minutes. */
const UPSTREAM_RESET: MockResponse = {
	stopReason: "error",
	errorMessage: "upstream connect error or disconnect/reset before headers. reset reason: connection termination",
};

/**
 * A worker that holds Sol until `t` + 10 minutes (a sibling subagent's record, which reached the owner), and an owner
 * that then holds Sol until `t` + 60 minutes, its update on the link to the worker, not received. Returns `t`.
 */
async function ownerHoldsLonger(thread: { worker: ModelRegistry; deliverToOwner(): void }): Promise<number> {
	const t = Date.now();
	clockAt(t);
	thread.worker.suppressSelector(SOL_ROUTE, t + 10 * MINUTE_MS, "error: a sibling subagent's failure");
	thread.deliverToOwner();
	await Promise.resolve();
	rows.registry.suppressSelector(SOL_ROUTE, t + HOUR_MS, "usage: the root's quota");
	await Promise.resolve();
	return t;
}

describe("c-member-tests rows: review round 9 of the member (53d7e365), cooldowns", () => {
	it("round 9, Sol finding 1 (a worker asks its owner whatever it holds): a worker holding Sol until T+10m that records T+5m while the owner holds T+60m, its update not received, gets and keeps T+60m", async () => {
		const thread = joinWorker(rows, rows.registry);
		const t = await ownerHoldsLonger(thread);

		const kept = thread.worker.suppressSelector(SOL_ROUTE, t + 5 * MINUTE_MS, "error: upstream reset");

		const { worker } = thread;
		expect({
			returned: kept?.untilMs,
			// A base whose registry cannot tell a cooldown's end reads none.
			worker: "selectorSuppressedUntil" in worker ? worker.selectorSuppressedUntil(SOL_ROUTE) : undefined,
		}).toEqual({ returned: t + HOUR_MS, worker: t + HOUR_MS });
	});

	it("round 9, Sol finding 1 (a worker asks its owner whatever it holds): outcome only, after that record a worker session on [Sol, Opus] eleven minutes on, before the owner's update arrives, sends to Opus", async () => {
		const thread = joinWorker(rows, rows.registry);
		const t = await ownerHoldsLonger(thread);
		thread.worker.suppressSelector(SOL_ROUTE, t + 5 * MINUTE_MS, "error: upstream reset");

		clockAt(t + 11 * MINUTE_MS);
		const { live, requests } = thread.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
		await turn(live, "A subagent eleven minutes on");

		expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
	});

	it("round 9, Sol finding 1 (a worker asks its owner whatever it holds): a worker session whose failure on Sol comes while the worker holds T+10m and the owner T+60m writes T+60m to its transcript, so reopened alone eleven minutes on it sends nothing to Sol", async () => {
		const dir = TempDir.createSync("@pi-model-route-rows-r9s1-");
		rows.onCleanup(() => dir.removeSync());
		const thread = joinWorker(rows, rows.registry);
		// Y's request to Sol has reached the provider before either record; its reply, a failure, comes after both.
		const ySent = Promise.withResolvers<void>();
		const yReplies = Promise.withResolvers<void>();
		rows.onCleanup(() => yReplies.resolve());
		const settings = { "retry.maxRetries": 0, "retry.modelFallback": true, "retry.fallbackChains": SOL_TO_OPUS };
		// Y as startup builds a subagent's session in the worker: on the worker's mirror and its copy of Sol.
		const y = await rows.start(
			{
				model: thread.worker.find("openai", "gpt-6.2-sol"),
				modelRegistry: thread.worker,
				sessionManager: SessionManager.create(dir.path(), dir.path()),
			},
			settings,
			(model, attempt) => {
				if (routeOf(model) !== SOL_ROUTE || attempt !== 1) return OK;
				ySent.resolve();
				// The mock provider awaits a reply that is a promise (`MockHandler`); the harness types a reply as sent.
				return yReplies.promise.then(() => UPSTREAM_RESET) as unknown as MockResponse;
			},
		);
		const t = Date.now();
		clockAt(t);
		const yTurn = turn(y.live, "Y on Sol");
		await withTimeout(ySent.promise, 5_000, "Y sent no request to Sol");
		await ownerHoldsLonger(thread);
		yReplies.resolve();
		await yTurn;
		expect(routesOf(y.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);

		// Y alone, in a new process eleven minutes on: a fresh registry over the same models.yml and keys. Its
		// transcript asks for Sol.
		const stored = await reopen(y.sessionManager);
		expect(stored.buildSessionContext().models.default).toBe(SOL_ROUTE);
		await y.live.dispose();
		clockAt(t + 11 * MINUTE_MS);
		const fresh = new ModelRegistry(rows.authStorage, rows.registry.mirrorInputs().modelsPath);
		const resumed = await rows.start({ sessionManager: stored, modelRegistry: fresh }, settings);
		await turn(resumed.live, "Y eleven minutes on");

		expect(routesOf(resumed.requests)).toEqual([OPUS_ROUTE]);
	});
});
