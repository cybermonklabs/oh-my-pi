/**
 * The rows of LINUX-2309's `c-member-tests` for findings 1 and 6 of Kimi K3.1 Pro's review of the member (87d725fd):
 * a second `cyber_policy` refusal during the hold moves the hold's end to one cooldown after it, in the session tree
 * and in the transcript a resumed session reads (finding 1), and a worker thread keeps the later deadline its owner
 * holds for a route when its own record is shorter (finding 6). Each row drives AgentSessions (and a worker's mirror
 * registry, `joinWorker`) and asserts which route received which request, and the deadline a caller reads.
 */
import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	CYBER_POLICY,
	clockAt,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	type RowSession,
	reopen,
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
const refusedOnceBySol = (model: Model, attempt: number): MockResponse =>
	routeOf(model) === SOL_ROUTE && attempt === 1 ? CYBER_POLICY : OK;

/**
 * Two `cyber_policy` refusals of one session tree, 30 minutes apart: Y, a session of `x`'s tree (a subagent shares its
 * root's closure), sends its request to Sol first; Sol refuses `x`'s turn at `t0` while Y's request is in flight, and
 * Y's reply, a refusal too, comes at `t0` + 30 minutes. Returns `t0` and Y.
 */
async function refusedTwice(x: RowSession): Promise<{ t0: number; y: RowSession }> {
	const ySent = Promise.withResolvers<void>();
	const yReplies = Promise.withResolvers<void>();
	rows.onCleanup(() => yReplies.resolve());
	const y = rows.session({
		model: rows.sol,
		chains: SOL_TO_OPUS,
		maxRetries: 0,
		answer: (model, attempt) => {
			if (routeOf(model) !== SOL_ROUTE || attempt !== 1) return OK;
			ySent.resolve();
			// The mock provider awaits a reply that is a promise (`MockHandler`); the harness types a reply as sent.
			return yReplies.promise.then(() => CYBER_POLICY) as unknown as MockResponse;
		},
		extra: { cyberPolicyClosure: x.live.cyberPolicyClosure },
	});
	const t0 = Date.now();
	clockAt(t0);
	const yTurn = turn(y.live, "Y on Sol");
	await withTimeout(ySent.promise, 5_000, "Y sent no request to Sol");
	await turn(x.live, "X on Sol");
	clockAt(t0 + 30 * MINUTE_MS);
	yReplies.resolve();
	await yTurn;
	return { t0, y };
}

describe("c-member-tests rows: review round 8 of the member (87d725fd), cooldowns", () => {
	it("round 8, Kimi finding 1 (a later refusal moves the hold's end): refusals at T0 and at T0+30m hold OpenAI until T0+90m, so a turn an hour after the first sends nothing to Sol and the first turn after T0+90m is on Sol", async () => {
		const x = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, maxRetries: 0, answer: refusedOnceBySol });
		const { t0 } = await refusedTwice(x);
		const endsAt = x.live.cyberPolicyClosure.endsAt;

		clockAt(t0 + HOUR_MS + 10_000);
		await turn(x.live, "An hour after the first refusal");

		expect({
			endsAfterT0Min: endsAt === undefined ? undefined : Math.round((endsAt - t0) / MINUTE_MS),
			routes: routesOf(x.requests.slice(2)),
		}).toEqual({ endsAfterT0Min: 90, routes: [OPUS_ROUTE] });

		clockAt(t0 + 90 * MINUTE_MS + 10_000);
		await turn(x.live, "After the later refusal's cooldown");
		expect(routesOf(x.requests.slice(3))).toEqual([SOL_ROUTE]);
	});

	it("round 8, Kimi finding 1 (a later refusal moves the hold's end): outcome only, after refusals at T0 and at T0+30m no session of the tree sends to Sol an hour after the first", async () => {
		const x = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, maxRetries: 0, answer: refusedOnceBySol });
		const { t0, y } = await refusedTwice(x);
		const before = { x: x.requests.length, y: y.requests.length };

		clockAt(t0 + HOUR_MS + 10_000);
		await turn(x.live, "X an hour after the first refusal");
		await turn(y.live, "Y an hour after the first refusal");

		expect({ x: routesOf(x.requests.slice(before.x)), y: routesOf(y.requests.slice(before.y)) }).toEqual({
			x: [OPUS_ROUTE],
			y: [OPUS_ROUTE],
		});
	});

	it("round 8, Kimi finding 1 (a later refusal moves the hold's end): the transcript keeps the later end, so the session reopened alone in a new process an hour after the first refusal sends nothing to Sol", async () => {
		const dir = TempDir.createSync("@pi-model-route-rows-r8k1-");
		rows.onCleanup(() => dir.removeSync());
		const settings = { "retry.maxRetries": 0, "retry.modelFallback": true, "retry.fallbackChains": SOL_TO_OPUS };
		const x = await rows.start(
			{ model: rows.sol, sessionManager: SessionManager.create(dir.path(), dir.path()) },
			settings,
			refusedOnceBySol,
		);
		const { t0, y } = await refusedTwice(x);

		// X alone, in a new process an hour after the first refusal: a fresh registry over the same models.yml and keys.
		const stored = await reopen(x.sessionManager);
		await y.live.dispose();
		await x.live.dispose();
		clockAt(t0 + HOUR_MS + 10_000);
		const fresh = new ModelRegistry(rows.authStorage, rows.registry.mirrorInputs().modelsPath);
		const resumed = await rows.start({ sessionManager: stored, modelRegistry: fresh }, settings);
		await turn(resumed.live, "Resumed an hour after the first refusal");

		expect(routesOf(resumed.requests)).toEqual([OPUS_ROUTE]);
	});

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
