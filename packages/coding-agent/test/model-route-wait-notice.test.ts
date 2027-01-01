/**
 * A run whose route hook waits for a cooling route says so (INFRA-9191). Without this, a run that waits for a cooldown
 * inside `retry.maxDelayMs` sends nothing and says nothing until the cooldown ends, while every message sent to the
 * session waits with it, so the session reads as frozen.
 *
 * The waits run on the scheduler clock the rows drive ({@link mockSchedulerWaitWithClock}), so a ten-minute cooldown
 * ends at once.
 */
import { describe, expect, it, vi } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { logger } from "@oh-my-pi/pi-utils";
import { GPT_ROUTE, routesOf, turn, useRouteRows } from "./helpers/model-route-rows";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const rows = useRouteRows({ name: "model-route-wait-notice" });

const OK: MockResponse = { content: ["ok"] };
const WAIT_LOG = "Run waits for a cooling model route";
const MINUTE_MS = 60_000;
/** A bound above the cooldowns these rows set, so each run waits for them instead of ending on a stop. */
const BOUND = { "retry.maxDelayMs": 60 * MINUTE_MS };

interface Seen {
	notices: Array<{ level: string; message: string }>;
	waitLogs: Array<Record<string, unknown>>;
}

/** The session's `model-router` notices and the warn lines of its waits. */
function watch(live: AgentSession): Seen {
	const seen: Seen = { notices: [], waitLogs: [] };
	live.subscribe(event => {
		if (event.type === "notice" && event.source === "model-router") {
			seen.notices.push({ level: event.level, message: event.message });
		}
	});
	const warn = logger.warn.bind(logger);
	vi.spyOn(logger, "warn").mockImplementation((message, context) => {
		if (message === WAIT_LOG) seen.waitLogs.push({ ...context });
		return warn(message, context);
	});
	return seen;
}

describe("a run that waits for a cooling route", () => {
	it("control: a run whose route does not cool sends at once and says nothing of a wait", async () => {
		const waits = mockSchedulerWaitWithClock();
		const { live, requests } = rows.session({ model: rows.gpt, answer: () => OK, settings: BOUND });
		const seen = watch(live);

		await turn(live, "GPT serves now");

		expect(routesOf(requests)).toEqual([GPT_ROUTE]);
		expect(waits).not.toHaveBeenCalled();
		expect(seen.notices).toEqual([]);
		expect(seen.waitLogs).toEqual([]);
	});

	it("says before it sleeps, in a model-router warning and a warn line, which route cools, why and until when, and sends when the cooldown ends", async () => {
		// The monotonic clock moves only by the waits, so the run's wait is exactly the cooldown left.
		const waits = mockSchedulerWaitWithClock({ freeze: true });
		const sleep = waits.getMockImplementation()!;
		const { live, requests, sessionManager } = rows.session({ model: rows.gpt, answer: () => OK, settings: BOUND });
		const seen = watch(live);
		const cooldownEnd = Date.now() + 10 * MINUTE_MS;
		rows.registry.suppressSelector(GPT_ROUTE, cooldownEnd, { cause: "usage limit" });
		let atFirstSleep: Seen | undefined;
		waits.mockImplementation(async (delayMs, options) => {
			atFirstSleep ??= { notices: [...seen.notices], waitLogs: [...seen.waitLogs] };
			return sleep(delayMs, options);
		});

		await turn(live, "GPT cools for ten minutes");

		const until = new Date(cooldownEnd).toISOString();
		const said: Seen = {
			notices: [
				{
					level: "warning",
					message: `Every model this turn can use is cooling; the soonest, ${GPT_ROUTE} (usage limit), cools until ${until}, so the turn waits and sends its request then. Messages sent to this session meanwhile wait with it.`,
				},
			],
			waitLogs: [
				{
					sessionId: sessionManager.getSessionId(),
					route: GPT_ROUTE,
					cause: "usage limit",
					until,
					waitMs: 10 * MINUTE_MS,
				},
			],
		};
		expect(atFirstSleep).toEqual(said);
		expect(seen).toEqual(said);
		expect(routesOf(requests)).toEqual([GPT_ROUTE]);
		expect(requests[0]!.at).toBeGreaterThanOrEqual(cooldownEnd);
	});

	it("names each later cooldown the same run waits for, and names a cooldown once however often the run looks at it", async () => {
		// The first sleep moves the wall clock half as far as the monotonic one, so the run's next look finds the
		// same cooldown not yet over and waits for it again. During that second wait another thread's failure on
		// GPT cools it to a later end, which the run then waits for too.
		let wall = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => wall);
		const waits = mockSchedulerWaitWithClock({ freeze: true });
		const sleep = waits.getMockImplementation()!;
		const { live, requests } = rows.session({ model: rows.gpt, answer: () => OK, settings: BOUND });
		const seen = watch(live);
		const firstEnd = wall + 10 * MINUTE_MS;
		const secondEnd = firstEnd + 5 * MINUTE_MS;
		rows.registry.suppressSelector(GPT_ROUTE, firstEnd);
		let sleeps = 0;
		waits.mockImplementation(async (delayMs, options) => {
			// A deadline on the fractional monotonic clock can round to a rest under a millisecond, which the same sleep
			// waits out: it is no new look at the route.
			if (delayMs < 1) return sleep(delayMs, options);
			sleeps++;
			// `Date.now()` is whole milliseconds; a fractional step would leave the wall clock just short of the end and
			// set the run asking again with sub-millisecond waits.
			wall += Math.ceil(sleeps === 1 ? delayMs / 2 : delayMs);
			if (sleeps === 2) rows.registry.suppressSelector(GPT_ROUTE, secondEnd);
			return sleep(delayMs, options);
		});

		await turn(live, "GPT cools twice");

		const ends = [new Date(firstEnd).toISOString(), new Date(secondEnd).toISOString()];
		expect(routesOf(requests)).toEqual([GPT_ROUTE]);
		expect(requests[0]!.at).toBeGreaterThanOrEqual(secondEnd);
		expect(sleeps).toBe(3);
		expect(seen.notices.map(notice => notice.message)).toEqual(ends.map(end => expect.stringContaining(end)));
		expect(seen.waitLogs.map(line => line.until)).toEqual(ends);
	});

	it("names the cooldown again for a later run that waits for it after a person stopped the earlier run's wait", async () => {
		let wall = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => wall);
		const waits = mockSchedulerWaitWithClock({ freeze: true });
		const sleep = waits.getMockImplementation()!;
		const { live, requests } = rows.session({ model: rows.gpt, answer: () => OK, settings: BOUND });
		const seen = watch(live);
		const cooldownEnd = wall + 10 * MINUTE_MS;
		rows.registry.suppressSelector(GPT_ROUTE, cooldownEnd);
		// The first run's wait is stopped as Escape stops it; the cooldown still runs when the next prompt comes.
		let stopped = false;
		waits.mockImplementation(async (delayMs, options) => {
			if (stopped) {
				wall += Math.ceil(delayMs);
				return sleep(delayMs, options);
			}
			stopped = true;
			const { promise, reject } = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			void live.abort();
			return promise;
		});

		await turn(live, "The first prompt waits for GPT");
		expect(requests).toEqual([]);
		await turn(live, "The second prompt waits for GPT");

		const until = new Date(cooldownEnd).toISOString();
		expect(routesOf(requests)).toEqual([GPT_ROUTE]);
		expect(seen.notices.map(notice => notice.message)).toEqual([
			expect.stringContaining(until),
			expect.stringContaining(until),
		]);
		expect(seen.waitLogs.map(line => line.until)).toEqual([until, until]);
	});
});
