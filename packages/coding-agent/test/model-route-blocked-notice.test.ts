/**
 * A run the route hook ends before any request (the router's `blocked` answer, `AgentRouteChoice`): every route
 * cools past `retry.maxDelayMs` (`model_cooldown`), or none may serve and none cools (`no_route`). The run ends on an
 * error turn with the stop's reason, and the `model-router` error notice gives that reason whole. Each row drives such
 * a run on a real session and reads what its owner sees: in interactive mode, what the event controller shows for
 * the run's events; in print mode, stdout, stderr and the exit code. The deployed release (0f5a4af0) sent the notice;
 * without it, interactive mode shows a usage limit's cooldown only as the banner's label, which names no route and
 * no time.
 */
import { describe, expect, it, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as telemetryExport from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import {
	GPT_ROUTE,
	HOUR_MS,
	OPUS_ROUTE,
	type RouteStopShape,
	routesOf,
	stopOfEvent,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { thinkingTracker, useEventControllerEnv } from "./helpers/t-coding-agen-1";

const rows = useRouteRows({ name: "model-route-blocked-notice" });

/** The answer a request would get: no request goes, so no output holds it. */
const ANSWER = "ANSWER-OF-A-SENT-REQUEST";
const OK: MockResponse = { content: [ANSWER] };
const GPT_TO_OPUS = { [GPT_ROUTE]: [OPUS_ROUTE] };
/** The cause a usage limit records: the stop's reason names it beside the route. */
const CAUSE = "usage limit";
const PROMPT = "A prompt no model receives";
/** A model whose lowest effort is above `low` (`model-route-fallback-return.test.ts`), so a `low` cap passes it over. */
const CAPPED = { provider: "openrouter", id: "deepseek/deepseek-v4-pro" };

/** Cools both routes of the chain past `retry.maxDelayMs`, GPT first; returns GPT's deadline. */
function coolEveryRoute(): number {
	const cooldownEnd = Date.now() + HOUR_MS;
	rows.registry.suppressSelector(GPT_ROUTE, cooldownEnd, { cause: CAUSE });
	rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd + 60_000, { cause: CAUSE });
	return cooldownEnd;
}

/** The blocked stop the run's `agent_end` carries: a retryable cooldown of GPT, until its deadline. */
function expectCooldownStop(stop: RouteStopShape | undefined, cooldownEnd: number): string {
	expect(stop?.code).toBe("model_cooldown");
	expect(stop?.retryable).toBe(true);
	expect(stop?.route).toBe(GPT_ROUTE);
	expect(stop?.retryAtMs).toBe(cooldownEnd);
	expect(stop?.reason).toContain(GPT_ROUTE);
	return stop?.reason ?? "the stop's reason";
}

/** Each event `live` emits from now on, and each `model-router` notice among them. */
function record(live: AgentSession) {
	const events: AgentSessionEvent[] = [];
	const notices: Array<{ level: string; message: string }> = [];
	live.subscribe(event => {
		events.push(event);
		if (event.type === "notice" && event.source === "model-router") {
			notices.push({ level: event.level, message: event.message });
		}
	});
	return { events, notices, stop: () => stopOfEvent(events.findLast(event => event.type === "agent_end") ?? {}) };
}

/** What interactive mode shows for `events`: each error, warning and status line, and the pinned error banner. */
async function shownFor(events: readonly AgentSessionEvent[]) {
	const ctx = createInteractiveModeContext(Object.assign(thinkingTracker(), { session: { isStreaming: false } }));
	const shown: string[] = [];
	for (const surface of ["showPinnedError", "showError", "showWarning", "showStatus"] as const) {
		vi.spyOn(ctx, surface).mockImplementation(((text: unknown) => {
			shown.push(`${surface}: ${String(text)}`);
		}) as never);
	}
	const controller = new EventController(ctx);
	const failures: string[] = [];
	for (const event of events) {
		try {
			await controller.handleEvent(event);
		} catch (error) {
			failures.push(`${event.type}: ${String(error)}`);
		}
	}
	const errors = shown.filter(line => line.startsWith("showPinnedError: ") || line.startsWith("showError: "));
	return { shown, errors, failures };
}

describe("a run the route hook ends before any request (the router's blocked answer)", () => {
	describe("interactive mode", () => {
		useEventControllerEnv();

		it("every route cools past the wait bound for a usage limit: the owner sees the stop's reason, naming the cooling route and its end", async () => {
			const { live, requests } = rows.session({ model: rows.gpt, chains: GPT_TO_OPUS, answer: () => OK });
			const run = record(live);
			const cooldownEnd = coolEveryRoute();

			await turn(live, PROMPT);

			expect(routesOf(requests)).toEqual([]);
			const reason = expectCooldownStop(run.stop(), cooldownEnd);
			const { shown, errors, failures } = await shownFor(run.events);
			console.log("ROUTE-BLOCKED-COOLDOWN", JSON.stringify({ shown, notices: run.notices, failures, reason }));
			expect(failures).toEqual([]);
			expect(errors.some(line => line.includes(reason))).toBe(true);
			expect(run.notices).toEqual([{ level: "error", message: reason }]);
		}, 20_000);

		it("no model may serve under the effort cap and none cools: the run ends with no_route, and the owner sees its reason in the model-router notice", async () => {
			const { live, requests } = rows.session({
				model: rows.model(CAPPED.provider, CAPPED.id),
				answer: () => OK,
				extra: { thinkingLevelCeiling: Effort.Low },
			});
			const run = record(live);

			await turn(live, PROMPT);

			const stop = run.stop();
			const { shown, failures } = await shownFor(run.events);
			console.log("ROUTE-BLOCKED-NO-ROUTE", JSON.stringify({ stop, shown, notices: run.notices, failures }));
			expect(routesOf(requests)).toEqual([]);
			expect(stop?.code).toBe("no_route");
			expect(stop?.retryable).toBe(false);
			expect(stop?.reason).toContain(`${CAPPED.provider}/${CAPPED.id}`);
			expect(failures).toEqual([]);
			expect(run.notices).toEqual([{ level: "error", message: stop?.reason ?? "the stop's reason" }]);
			expect(shown).toContain(`showError: model-router: ${stop?.reason}`);
		}, 20_000);
	});

	describe("print mode", () => {
		it("every route cools past the wait bound: omp -p writes the stop's reason to stderr, prints no answer and exits 1", async () => {
			vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
			const stdout: string[] = [];
			const stderr: string[] = [];
			const capture = (into: string[], args: unknown[]): boolean => {
				into.push(String(args[0]));
				// Print mode waits on each stdout write's callback before it returns.
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			};
			const out = vi
				.spyOn(process.stdout, "write")
				.mockImplementation(((...args: unknown[]) => capture(stdout, args)) as never);
			const err = vi
				.spyOn(process.stderr, "write")
				.mockImplementation(((...args: unknown[]) => capture(stderr, args)) as never);
			const { live, requests, stops } = rows.session({ model: rows.gpt, chains: GPT_TO_OPUS, answer: () => OK });
			const cooldownEnd = coolEveryRoute();

			let exitCode: number;
			try {
				exitCode = await runPrintMode(live, { mode: "text", initialMessage: PROMPT });
			} finally {
				out.mockRestore();
				err.mockRestore();
			}
			console.log("ROUTE-BLOCKED-PRINT", JSON.stringify({ exitCode, stdout, stderr }));

			expect(routesOf(requests)).toEqual([]);
			const reason = expectCooldownStop(stops.at(-1), cooldownEnd);
			// Text print mode passes no `model-router` notice on: stdout stays empty, and stderr gives the reason once.
			expect(stdout.join("")).toBe("");
			expect(stderr.join("").split(reason)).toHaveLength(2);
			expect(exitCode).toBe(1);
		}, 20_000);
	});
});
