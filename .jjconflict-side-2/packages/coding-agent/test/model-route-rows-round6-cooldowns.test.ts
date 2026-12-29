/**
 * The rows of LINUX-2309's `c-member-tests` for findings 6 and 10 of the sixth review of the member
 * (9aa51ddd, comment 95153588), each named after its finding (`round 6, finding N (...)`): the credential
 * check of prompt setup, and cooldown records across threads and transcripts. Each row runs through a
 * production entry point and fails at 9aa51ddd for the reason its finding gives.
 */
import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	clockAt,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	reopen,
	routeOf,
	routesOf,
	SOL_ROUTE,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { joinWorker } from "./helpers/model-route-rows-thread";

const rows = useRouteRows({ name: "model-route-rows-round6-cooldowns" });

const MINI_ROUTE = "openai/gpt-4o-mini";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
/** A failure whose text names no known limit: the router cools its route for 5 minutes. */
const UPSTREAM_RESET: MockResponse = {
	stopReason: "error",
	errorMessage: "upstream connect error or disconnect/reset before headers. reset reason: connection termination",
};
const failSolOnce = (model: Model, attempt: number): MockResponse =>
	routeOf(model) === SOL_ROUTE && attempt === 1 ? UPSTREAM_RESET : OK;

describe("c-member-tests rows: review round 6 of the member (9aa51ddd, 95153588), cooldowns and credentials", () => {
	it("round 6, finding 6 (check the model whose credential actually failed): after Sol's outage Opus serves; once Sol's cooldown ended and Opus's key is gone, the next prompt goes to Sol instead of failing for Opus's key", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK),
		});
		await turn(live, "Fail on Sol");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		expect(live.model && routeOf(live.model)).toBe(OPUS_ROUTE);
		clockAt(Math.max(rows.coolingUntil(SOL_ROUTE) ?? 0, Date.now() + 10 * 60_000) + 1_000);
		rows.authStorage.keys.removeRuntime("anthropic");

		const prompted = await settle(turn(live, "Sol has recovered"));

		expect({ error: prompted.error && String(prompted.error), routes: routesOf(requests.slice(2)) }).toEqual({
			error: undefined,
			routes: [SOL_ROUTE],
		});
		expect(live.model && routeOf(live.model)).toBe(SOL_ROUTE);
	});

	it("round 6, finding 10 (keep worker deadlines visible and durable): a worker's cooldown outlives an older owner broadcast for another route that crosses it, so no session of the worker sends to the route before the owner's echo", async () => {
		const thread = joinWorker(rows, rows.registry);
		// The root records another route; its broadcast is on the link, not yet received.
		const miniUntil = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(MINI_ROUTE, miniUntil, "usage: the root's quota");
		await Promise.resolve();
		const older = thread.toWorker.length;
		expect(older).toBeGreaterThan(0);
		// A subagent in the worker fails on Sol: its record cools Sol in the worker and goes to the owner.
		const first = thread.session({ model: rows.sol, chains: SOL_TO_OPUS, maxRetries: 0, answer: failSolOnce });
		await turn(first.live, "Fail on Sol");
		expect(routesOf(first.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		const recorded = thread.worker.selectorSuppressedUntil(SOL_ROUTE);
		expect(recorded).toBeGreaterThan(Date.now());

		// The owner's older broadcast reaches the worker before the owner reads the worker's record.
		thread.deliverToWorker(older);
		const sibling = thread.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
		await turn(sibling.live, "A sibling subagent asks for Sol");
		await turn(first.live, "The subagent asks for Sol again");

		expect({
			sibling: routesOf(sibling.requests),
			first: routesOf(first.requests.slice(2)),
			worker: thread.worker.selectorSuppressedUntil(SOL_ROUTE),
		}).toEqual({ sibling: [OPUS_ROUTE], first: [OPUS_ROUTE], worker: recorded });

		// Then the owner reads the record, and its echo reaches the worker.
		thread.deliverToOwner();
		await Promise.resolve();
		thread.deliverToWorker();
		expect({
			owner: rows.coolingUntil(SOL_ROUTE),
			worker: thread.worker.selectorSuppressedUntil(SOL_ROUTE),
			otherRoute: thread.worker.selectorSuppressedUntil(MINI_ROUTE),
		}).toEqual({ owner: recorded, worker: recorded, otherRoute: miniUntil });
	});

	it("round 6, finding 10 (keep worker deadlines visible and durable): a session whose record finds another session's later deadline keeps that deadline in its transcript, so reopened alone two minutes later with a fresh registry it sends nothing to the route", async () => {
		const dir = TempDir.createSync("@pi-model-route-rows-r6f10-");
		rows.onCleanup(() => dir.removeSync());
		const settings = { "retry.maxRetries": 0, "retry.modelFallback": true, "retry.fallbackChains": SOL_TO_OPUS };
		// Y's request to Sol has reached the provider when X's failure on Sol is recorded; Y's reply, a failure, comes after.
		const ySent = Promise.withResolvers<void>();
		const yReplies = Promise.withResolvers<void>();
		rows.onCleanup(() => yReplies.resolve());
		const y = await rows.start(
			{ model: rows.sol, sessionManager: SessionManager.create(dir.path(), dir.path()) },
			settings,
			(model, attempt) => {
				if (routeOf(model) !== SOL_ROUTE || attempt !== 1) return OK;
				ySent.resolve();
				// The mock provider awaits a reply that is a promise (`MockHandler`); the harness types a reply as sent.
				return yReplies.promise.then(() => OVERLOADED) as unknown as MockResponse;
			},
		);
		const x = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, maxRetries: 0, answer: failSolOnce });
		const yTurn = turn(y.live, "Y on Sol");
		await withTimeout(ySent.promise, 5_000, "Y sent no request to Sol");
		await turn(x.live, "X on Sol");
		// X's record: five minutes.
		const xUntil = rows.coolingUntil(SOL_ROUTE);
		expect(xUntil).toBeGreaterThan(Date.now() + 4 * 60_000);
		yReplies.resolve();
		await yTurn;
		// Y's record (a minute or so) leaves X's later deadline standing.
		expect({ x: routesOf(x.requests), y: routesOf(y.requests), until: rows.coolingUntil(SOL_ROUTE) }).toEqual({
			x: [SOL_ROUTE, OPUS_ROUTE],
			y: [SOL_ROUTE, OPUS_ROUTE],
			until: xUntil,
		});

		// Y alone, in a new process two minutes later: a fresh registry over the same models.yml and keys.
		const stored = await reopen(y.sessionManager);
		await x.live.dispose();
		await y.live.dispose();
		clockAt(Date.now() + 2 * 60_000);
		const fresh = new ModelRegistry(rows.authStorage, rows.registry.mirrorInputs().modelsPath);
		const resumed = await rows.start({ sessionManager: stored, modelRegistry: fresh }, settings);
		await turn(resumed.live, "Y after two minutes");

		expect(routesOf(resumed.requests)).toEqual([OPUS_ROUTE]);
		expect(fresh.selectorSuppressedUntil(SOL_ROUTE)).toBe(xUntil);
	});
});
