/**
 * The return rows (`c-return-in-run`, `c-boundary`, `c-rule`, the session and subagent rows of `c-agents`): a
 * session whose run serves a route other than its requested model goes back to the requested model at the next turn
 * once the router would choose it again, in the same task and with no new prompt. The route stays fixed within each
 * run: the fallback run ends before the request that opens its next turn, and the task goes on in a new run that the
 * session starts itself. Each row drives an AgentSession through one prompt and asserts which route received which
 * request, in which run (`agent_start` count), and what the return left alone.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type {
	Agent,
	AgentBeforeModelCall,
	AgentModelCall,
	AgentPreModelCallResult,
	AgentPreModelCallTake,
	AgentTool,
} from "@oh-my-pi/pi-agent-core";
import { type Context, Effort } from "@oh-my-pi/pi-ai";
import { assertModelCallAllowed, runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { AgentSession, RouteHolds } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CostCapRefusal, CostGateApi } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { withTimeout } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import {
	clockAt,
	lastAssistant,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	requestedOf,
	requestText,
	routeOf,
	routesOf,
	runTaskSubagent,
	SOL_ROUTE,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const MINUTE_MS = 60_000;
const OPUS_TO_SOL = { [OPUS_ROUTE]: [SOL_ROUTE] };
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
const GEMINI_ROUTE = "google/gemini-2.5-flash";

const rows = useRouteRows({ name: "model-route-rows-turn-return" });

/** A reply that calls the clock tool once. */
const ADVANCE: MockResponse = { content: [{ type: "toolCall", name: "advance", arguments: {} }] };

/** A 503 whose response asked for a wait of `ms`: its route cools for that long. */
const overloadedFor = (ms: number): MockResponse => ({
	stopReason: "error",
	errorMessage: `${OVERLOADED.errorMessage} retry-after-ms=${ms}`,
});

/** Anthropic's classifier refusal before any output: the refused model cools five minutes and is held for the saga. */
const REFUSAL: MockResponse = {
	content: [],
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined the reply." },
	errorMessage: "Refusal (cyber): Classifier declined.",
};

/**
 * The tool the rows' fallbacks call: its `n`th call (1-based) moves the clock to `at(n)` and runs `during(n)`, so a
 * row decides where the requested model's cooldown stands at each turn boundary. `executed` lists each call once.
 */
function advanceTool(
	at: (call: number) => number | undefined,
	executed: number[],
	during?: (call: number) => void | Promise<void>,
): AgentTool {
	return {
		name: "advance",
		label: "Advance",
		description: "Moves the test clock",
		parameters: type({}),
		execute: async () => {
			const call = executed.length + 1;
			executed.push(call);
			const next = at(call);
			if (next !== undefined) clockAt(next);
			await during?.(call);
			return { content: [{ type: "text", text: `advanced ${call}` }] };
		},
	};
}

/** The session events a return must not make, each with the number of provider requests made before it. */
function recordRecoveryEvents(
	live: AgentSession,
	requests: readonly RouteRequest[],
): Array<{ type: string; afterRequests: number }> {
	const events: Array<{ type: string; afterRequests: number }> = [];
	live.subscribe(event => {
		if (event.type === "auto_retry_start" || event.type === "retry_fallback_applied") {
			events.push({ type: event.type, afterRequests: requests.length });
		}
	});
	return events;
}

/** The session's `agent_start` count: its runs so far. */
function countRuns(live: AgentSession): () => number {
	let runs = 0;
	live.subscribe(event => {
		if (event.type === "agent_start") runs++;
	});
	return () => runs;
}

/** How often `text` occurs in `haystack`. */
const occurrences = (haystack: string, text: string): number => haystack.split(text).length - 1;

/** The text of the last assistant reply of `live`. */
const lastReplyText = (live: AgentSession): string =>
	(lastAssistant(live)?.content ?? []).flatMap(block => (block.type === "text" ? [block.text] : [])).join("");

describe("c-return-in-run: a fallback run hands off to the requested model at the next turn", () => {
	it.each([
		{ label: "Opus 5.5 requested, GPT-6.2 Sol serving", requested: "opus", serving: SOL_ROUTE, back: OPUS_ROUTE },
		{ label: "GPT-6.2 Sol requested, Opus 5.5 serving", requested: "sol", serving: OPUS_ROUTE, back: SOL_ROUTE },
	] as const)(
		"one prompt, $label: Sol, Sol, Opus in runs 1, 1, 2 (the other direction mirrored), each tool once, the requested model kept, and nothing the return records",
		async ({ requested, serving, back }) => {
			const start = Date.now();
			clockAt(start);
			const until = start + 10 * MINUTE_MS;
			rows.registry.suppressSelector(back, until, "error: 503 Service Unavailable");
			// Another route's cooldown, which the return must leave as it is.
			const otherUntil = start + 60 * MINUTE_MS;
			rows.registry.suppressSelector(GEMINI_ROUTE, otherUntil, "error: other route");
			const executed: number[] = [];
			let modelChangesBeforeReturn: number | undefined;
			const session = rows.session({
				model: requested === "opus" ? rows.opus : rows.sol,
				chains: requested === "opus" ? OPUS_TO_SOL : SOL_TO_OPUS,
				// The first call moves the clock to before the cooldown's end, the second past it.
				tools: [
					advanceTool(
						call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS),
						executed,
						() => {
							modelChangesBeforeReturn = session.live.sessionManager
								.getEntries()
								.filter(entry => entry.type === "model_change").length;
						},
					),
				],
				answer: (model, attempt) =>
					routeOf(model) === serving
						? attempt <= 2
							? ADVANCE
							: { content: ["answered by the fallback"] }
						: { content: ["answered by the requested model"] },
			});
			const live = session.live;
			const { requests, stops } = session;
			const events = recordRecoveryEvents(live, requests);

			await turn(live, "Work through the proof");

			expect(routesOf(requests)).toEqual([serving, serving, back]);
			expect(requests.map(request => request.run)).toEqual([1, 1, 2]);
			expect(executed).toEqual([1, 2]);
			expect(lastReplyText(live)).toBe("answered by the requested model");
			expect(routeOf(requestedOf(live)!)).toBe(back);
			// The returned request answers each tool result once, and carries the prompt once.
			const returned = requests[2]!;
			const ids = returned.context.messages.flatMap(message =>
				message.role === "toolResult" ? [message.toolCallId] : [],
			);
			expect(ids).toHaveLength(2);
			expect(new Set(ids).size).toBe(2);
			expect(occurrences(requestText(returned), "Work through the proof")).toBe(1);
			// No failure, cooldown, retry or model_change comes from the return.
			expect(events.filter(event => event.afterRequests > 0)).toEqual([]);
			expect(stops.every(stop => stop === undefined)).toBe(true);
			expect(rows.isCooling(serving)).toBe(false);
			expect(rows.coolingUntil(back) ?? 0).toBeLessThanOrEqual(until);
			expect(rows.coolingUntil(GEMINI_ROUTE)).toBe(otherUntil);
			expect(modelChangesBeforeReturn).toBeDefined();
			expect(live.sessionManager.getEntries().filter(entry => entry.type === "model_change").length).toBe(
				modelChangesBeforeReturn!,
			);
		},
	);

	it("a run that serves the requested model through several tool turns never stops at the gate and stays in run 1", async () => {
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(() => Date.now() + MINUTE_MS, executed)],
			answer: (_model, attempt) => (attempt <= 3 ? ADVANCE : { content: ["done"] }),
		});
		const runs = countRuns(live);

		await turn(live, "Work through the proof on Opus");

		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 1, 1, 1]);
		expect(executed).toEqual([1, 2, 3]);
		expect(runs()).toBe(1);
	});

	it("a real failure of the requested model, then healthy fallback work: the fallback's tool turn that passes the failure's cooldown hands the next turn back to Opus", async () => {
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			maxRetries: 0,
			// The first call stays inside Opus's two-minute cooldown, the second passes its end.
			tools: [
				advanceTool(
					call => (call === 1 ? Date.now() + 30_000 : (rows.coolingUntil(OPUS_ROUTE) ?? Date.now()) + 1_000),
					executed,
				),
			],
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE)
					return attempt === 1 ? overloadedFor(2 * MINUTE_MS) : { content: ["back on Opus"] };
				return attempt <= 2 ? ADVANCE : { content: ["answered by Sol"] };
			},
		});
		const events = recordRecoveryEvents(live, requests);

		await turn(live, "Fail on Opus, then work on Sol");

		expect(routesOf(requests)).toEqual([OPUS_ROUTE, SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 2, 2, 3]);
		expect(executed).toEqual([1, 2]);
		expect(lastReplyText(live)).toBe("back on Opus");
		// The one retry the failure started; none from the return.
		expect(events.filter(event => event.type === "auto_retry_start" && event.afterRequests > 1)).toEqual([]);
		expect(events.filter(event => event.type === "retry_fallback_applied" && event.afterRequests > 1)).toEqual([]);
	});
});

describe("a typed model switch during a run takes effect at the next turn", () => {
	it.each([
		{
			label: "fallback to the recovered requested model",
			fallback: true,
			target: "opus",
			cooling: false,
			want: OPUS_ROUTE,
		},
		{
			label: "fallback to a third model",
			fallback: true,
			target: "third",
			cooling: false,
			want: "anthropic/claude-sonnet-4-5",
		},
		{ label: "third model cooling", fallback: true, target: "third", cooling: true, want: SOL_ROUTE },
		{ label: "select the serving model", fallback: true, target: "sol", cooling: false, want: SOL_ROUTE },
		{
			label: "switch without a fallback",
			fallback: false,
			target: "third",
			cooling: false,
			want: "anthropic/claude-sonnet-4-5",
		},
	] as const)("$label", async ({ fallback, target, cooling, want }) => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		const third = rows.model("anthropic", "claude-sonnet-4-5");
		const selected = target === "opus" ? rows.opus : target === "sol" ? rows.sol : third;
		if (fallback) rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		if (cooling) rows.registry.suppressSelector(routeOf(third), until + MINUTE_MS, "error: cooling");
		const executed: number[] = [];
		let inputHandled: string | undefined;
		const session = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [
				advanceTool(
					() => until + 1,
					executed,
					async () => {
						inputHandled = (
							await sendSessionUserInput(session.live, `/model ${routeOf(selected)}`, {
								origin: "outside",
								tag: "switch-model",
								deliverAs: "steer",
							})
						).handled;
						await session.live.steer("QUEUED-ONCE");
					},
				),
			],
			answer: (_model, attempt) => (attempt === 1 && executed.length === 0 ? ADVANCE : { content: ["done"] }),
		});
		const runs = countRuns(session.live);
		await turn(session.live, "ONE-PROMPT");

		expect(inputHandled).toBe("command");
		expect(routeOf(requestedOf(session.live)!)).toBe(routeOf(selected));
		const serving = fallback ? SOL_ROUTE : OPUS_ROUTE;
		expect(routesOf(session.requests)).toEqual([serving, want]);
		const switched = serving !== want;
		expect(session.requests.map(request => request.run)).toEqual(switched ? [1, 2] : [1, 1]);
		expect(runs()).toBe(switched ? 2 : 1);
		expect(executed).toEqual([1]);
		expect(session.stops.every(stop => stop === undefined)).toBe(true);
		expect(occurrences(requestText(session.requests[1]), "ONE-PROMPT")).toBe(1);
		expect(occurrences(requestText(session.requests[1]), "QUEUED-ONCE")).toBe(1);
		expect(session.requests[1]!.context.messages.filter(message => message.role === "toolResult")).toHaveLength(1);
		if (cooling) expect(rows.coolingUntil(routeOf(third))).toBe(until + MINUTE_MS);
	});

	it("keeps a cooling selection pending until a later turn can serve it", async () => {
		const start = Date.now();
		clockAt(start);
		const third = rows.model("anthropic", "claude-sonnet-4-5");
		rows.registry.suppressSelector(OPUS_ROUTE, start + 10 * MINUTE_MS);
		rows.registry.suppressSelector(routeOf(third), start + 20 * MINUTE_MS);
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [
				advanceTool(
					call => start + (call === 1 ? 15 : 21) * MINUTE_MS,
					executed,
					async call => {
						if (call === 1) await sendSessionUserInput(live, `/model ${routeOf(third)}`, { origin: "outside" });
					},
				),
			],
			answer: model => (routeOf(model) === SOL_ROUTE && executed.length < 2 ? ADVANCE : { content: ["done"] }),
		});
		await turn(live, "Continue when the selected model is ready");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, routeOf(third)]);
		expect(requests.map(request => request.run)).toEqual([1, 1, 2]);
		expect(executed).toEqual([1, 2]);
		expect(routeOf(requestedOf(live)!)).toBe(routeOf(third));
	});
});

it("returns at the next turn even when tagged steering arrives at every tool boundary with auto-prewalk enabled", async () => {
	const start = Date.now();
	const until = start + MINUTE_MS;
	rows.registry.suppressSelector(OPUS_ROUTE, until);
	const executed: number[] = [];
	const { live, requests } = rows.session({
		model: rows.opus,
		chains: OPUS_TO_SOL,
		settings: { "prewalk.auto": "on" },
		tools: [
			advanceTool(
				() => until + 1,
				executed,
				async call => {
					await sendSessionUserInput(live, `STEER-${call}`, { tag: `steer-${call}`, deliverAs: "steer" });
				},
			),
		],
		answer: () => (executed.length < 4 ? ADVANCE : { content: ["done"] }),
	});

	await turn(live, "Work while messages arrive");

	expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);
	expect(executed).toEqual([1, 2, 3, 4]);
	for (let n = 1; n <= 4; n++) {
		const delivered = requests.find(request => requestText(request).includes(`STEER-${n}`));
		expect(delivered?.route).toBe(OPUS_ROUTE);
		expect(occurrences(JSON.stringify(live.sessionManager.buildSessionContext().messages), `STEER-${n}`)).toBe(1);
	}
});

it.each(["return readiness", "new run credentials"] as const)(
	"preserves the rest of a mixed tagged batch when one input is withdrawn during %s",
	async phase => {
		const start = Date.now();
		clockAt(start);
		const until = start + MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until);
		const executed: number[] = [];
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		rows.onCleanup(() => release.resolve());
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		if (phase === "return readiness") {
			vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, ...args) => {
				if (routeOf(model) === OPUS_ROUTE && executed.length > 0) {
					entered.resolve();
					await release.promise;
				}
				return getApiKey(model, ...args);
			});
		}
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [
				advanceTool(
					() => until + 1,
					executed,
					async () => {
						await sendSessionUserInput(live, "WITHDRAW-THIS", { tag: "withdraw", deliverAs: "steer" });
						await sendSessionUserInput(live, "KEEP-THIS", { tag: "keep", deliverAs: "steer" });
					},
				),
			],
			answer: model => (routeOf(model) === SOL_ROUTE ? ADVANCE : { content: ["done"] }),
		});
		live.agent.setSteeringMode("all");
		if (phase === "new run credentials") {
			live.agent.getApiKey = model => async () => {
				if (routeOf(model) === OPUS_ROUTE) {
					entered.resolve();
					await release.promise;
				}
				return "test-key";
			};
		}
		const running = turn(live, "Work with mixed input");
		await withTimeout(entered.promise, 5_000, `No ${phase} lookup`);
		const withdrawal = live.withdrawQueued(["withdraw"], { forInterrupt: true });
		expect(withdrawal.withdrawn.map(input => input.tag)).toEqual(["withdraw"]);
		release.resolve();
		await settle(running);
		await live.waitForIdle();
		const stored = JSON.stringify(live.sessionManager.buildSessionContext().messages);
		expect(stored).not.toContain("WITHDRAW-THIS");
		expect(occurrences(stored, "KEEP-THIS")).toBe(1);
		const delivered = requests.find(request => requestText(request).includes("KEEP-THIS"));
		expect(delivered?.route).toBe(OPUS_ROUTE);
		expect(requestText(delivered)).not.toContain("WITHDRAW-THIS");
		expect(executed).toEqual([1]);
	},
);

it("keeps an unaccepted tagged steer withdrawable when the handoff continuation is aborted", async () => {
	const start = Date.now();
	const until = start + MINUTE_MS;
	rows.registry.suppressSelector(OPUS_ROUTE, until);
	const executed: number[] = [];
	const { live, requests } = rows.session({
		model: rows.opus,
		chains: OPUS_TO_SOL,
		tools: [
			advanceTool(
				() => until + 1,
				executed,
				async () => {
					await sendSessionUserInput(live, "PARKED-STEER", { tag: "parked", deliverAs: "steer" });
				},
			),
		],
		answer: model => (routeOf(model) === SOL_ROUTE ? ADVANCE : { content: ["done"] }),
	});
	let interrupted: Promise<void> | undefined;
	let withdrawn: string[] | undefined;
	live.agent.subscribe(event => {
		if (event.type === "agent_end" && !interrupted) {
			withdrawn = live.withdrawQueued(["parked"], { forInterrupt: true }).withdrawn.map(input => input.tag);
			interrupted = live.abort({ reason: USER_INTERRUPT_LABEL });
		}
	});
	await settle(turn(live, "Work before interrupt"));
	await interrupted;
	await live.waitForIdle();
	expect(routesOf(requests)).toEqual([SOL_ROUTE]);
	expect(withdrawn).toEqual(["parked"]);
	expect(JSON.stringify(live.sessionManager.buildSessionContext().messages)).not.toContain("PARKED-STEER");
});

it.each(["steer", "next-run-steer", "followUp", "suppressed-tagged", "suppressed-untagged"] as const)(
	"drains an eligible parked %s after a model-return continuation is skipped during a history rewrite",
	async delivery => {
		const start = Date.now();
		clockAt(start);
		const until = start + MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until);
		const executed: number[] = [];
		const isSteer = delivery === "steer" || delivery === "next-run-steer";
		const input = `SKIPPED-${delivery}`;
		let queued: Promise<unknown> | undefined;
		const skipped = Promise.withResolvers<void>();
		let rewriting = false;
		let suppressResume = false;
		const advisorDescriptor = Object.getOwnPropertyDescriptor(SessionAdvisors.prototype, "autoResumeSuppressed")!;
		Object.defineProperty(SessionAdvisors.prototype, "autoResumeSuppressed", {
			...advisorDescriptor,
			get() {
				return suppressResume || advisorDescriptor.get!.call(this);
			},
		});
		rows.onCleanup(() => {
			Object.defineProperty(SessionAdvisors.prototype, "autoResumeSuppressed", advisorDescriptor);
		});
		const descriptor = Object.getOwnPropertyDescriptor(SessionMaintenance.prototype, "isRewritingHistory")!;
		Object.defineProperty(SessionMaintenance.prototype, "isRewritingHistory", {
			...descriptor,
			get() {
				return rewriting || descriptor.get!.call(this);
			},
		});
		rows.onCleanup(() => {
			Object.defineProperty(SessionMaintenance.prototype, "isRewritingHistory", descriptor);
		});
		vi.spyOn(logger, "debug").mockImplementation((message, context) => {
			if (message === "agent.continue skipped after scheduling" && context?.source === "model-return") {
				rewriting = false;
				skipped.resolve();
			}
		});
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [
				advanceTool(
					() => until + 1,
					executed,
					async () => {
						if (delivery === "steer") {
							await sendSessionUserInput(live, input, { tag: "skipped-input", deliverAs: "steer" });
						} else if (delivery === "next-run-steer") {
							await live.steer(input, undefined, { holdUntilNextRun: true });
						}
					},
				),
			],
			answer: (model, attempt) => {
				if (routeOf(model) !== SOL_ROUTE) return { content: ["done"] };
				if (isSteer) return ADVANCE;
				if (attempt === 1) {
					clockAt(until + 1);
					queued =
						delivery === "suppressed-untagged"
							? live.followUp(input)
							: sendSessionUserInput(live, input, { tag: "skipped-input", deliverAs: "followUp" });
				}
				return { content: ["done"], delayMs: 30 };
			},
		});
		live.agent.subscribe(event => {
			if (event.type === "agent_end" && requests.length === 1) {
				rewriting = true;
				suppressResume = delivery.startsWith("suppressed");
			}
		});
		const running = turn(live, "ONE-PROMPT");
		await withTimeout(skipped.promise, 5_000, "The model-return continuation was not skipped");
		await running;
		await queued;
		if (delivery === "suppressed-untagged" || delivery === "next-run-steer") {
			expect(routesOf(requests)).toEqual([SOL_ROUTE]);
			expect(live.agent.hasQueuedMessages()).toBe(true);
			await turn(live, "RESUME-PROMPT");
		}
		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		expect(executed).toEqual(isSteer ? [1] : []);
		expect(occurrences(requestText(requests[1]), input)).toBe(1);
		expect(occurrences(JSON.stringify(live.sessionManager.buildSessionContext().messages), input)).toBe(1);
		expect(occurrences(requestText(requests[1]), "ONE-PROMPT")).toBe(1);
	},
);

it("newSession removes a parked partial follow-up's priority before new steering", async () => {
	async function afterNewSession(withParkedPartial: boolean): Promise<string[][]> {
		const start = Date.now();
		clockAt(start);
		if (withParkedPartial) rows.registry.suppressSelector(OPUS_ROUTE, start + MINUTE_MS);
		const queued: Promise<unknown>[] = [];
		const session = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			answer: () => {
				if (withParkedPartial && session.requests.length === 1) {
					clockAt(start + MINUTE_MS + 1);
					queued.push(sendSessionUserInput(session.live, "old-A", { tag: "old-a", deliverAs: "followUp" }));
					queued.push(sendSessionUserInput(session.live, "old-B", { tag: "old-b", deliverAs: "followUp" }));
					return { content: ["previous task done"], delayMs: 30 };
				}
				return { content: ["done"] };
			},
		});
		session.live.setFollowUpMode("all", false);
		if (withParkedPartial) {
			let replacement: Promise<boolean> | undefined;
			const unsubscribe = session.live.agent.subscribe(event => {
				if (event.type !== "agent_end" || replacement) return;
				expect(session.live.agent.peekUndeliveredQueuedMessages()).toHaveLength(2);
				expect(
					session.live.withdrawQueued(["old-a"], { forInterrupt: true }).withdrawn.map(input => input.tag),
				).toEqual(["old-a"]);
				replacement = session.live.newSession();
			});
			await settle(turn(session.live, "old prompt"));
			await Promise.all(queued);
			expect(await replacement).toBe(true);
			unsubscribe();
		} else {
			expect(await session.live.newSession()).toBe(true);
		}
		const before = session.requests.length;
		session.live.agent.steer({ role: "user", content: "NEW-STEER", timestamp: Date.now() });
		session.live.agent.followUp({ role: "user", content: "NEW-FOLLOWUP", timestamp: Date.now() });
		await session.live.agent.continue();
		await session.live.waitForIdle();
		return session.requests
			.slice(before)
			.map(request =>
				request.context.messages
					.flatMap(message =>
						message.role !== "user"
							? []
							: typeof message.content === "string"
								? [message.content]
								: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])),
					)
					.filter(text => text.includes("NEW-STEER") || text.includes("NEW-FOLLOWUP")),
			);
	}

	const control = await afterNewSession(false);
	expect(control[0]).toEqual(["NEW-STEER"]);
	expect(await afterNewSession(true)).toEqual(control);
});

describe("a queue edit while a model-return handoff holds parked input", () => {
	/** A fallback run on Sol whose follow-up A is parked by the return to Opus; `queue` adds input meanwhile. */
	function parkingSession(queue: (live: AgentSession) => Promise<unknown>[]) {
		const start = Date.now();
		clockAt(start);
		const until = start + MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until);
		const queued: Promise<unknown>[] = [];
		const session = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			answer: (model, attempt) => {
				if (routeOf(model) !== SOL_ROUTE || attempt !== 1) return { content: ["done"] };
				clockAt(until + 1);
				queued.push(...queue(session.live));
				return { content: ["previous task done"], delayMs: 30 };
			},
		});
		session.live.setFollowUpMode("one-at-a-time", false);
		/** Run `edit` synchronously at the fallback run's end, while A is parked and before the continuation. */
		const atHandoff = <T>(edit: () => T): { result: () => T | undefined; parked: () => boolean | undefined } => {
			let result: T | undefined;
			let parked: boolean | undefined;
			session.live.agent.subscribe(event => {
				if (event.type !== "agent_end" || parked !== undefined) return;
				parked = session.live.agent.hasHandedOffQueuedMessages("followUp");
				result = edit();
			});
			return { result: () => result, parked: () => parked };
		};
		return { ...session, queued, atHandoff };
	}

	const historyText = (live: AgentSession): string =>
		JSON.stringify(live.sessionManager.buildSessionContext().messages);

	it("taking back the pending follow-up B keeps the parked A, and A and an aside each reach Opus once", async () => {
		const { live, requests, queued, atHandoff } = parkingSession(live => [
			live.followUp("PARKED-A"),
			live.followUp("PENDING-B"),
			sendSessionUserInput(live, "ASIDE-C", { deliverAs: "aside" }),
		]);
		const handoff = atHandoff(() => live.takeQueuedMessage("PENDING-B", "followUp"));

		await settle(turn(live, "ONE-PROMPT"));
		await Promise.all(queued);
		await live.waitForIdle();

		expect(handoff.parked()).toBe(true);
		expect(handoff.result()?.text).toBe("PENDING-B");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		expect(requests[1]!.run).toBeGreaterThan(requests[0]!.run);
		expect(occurrences(requestText(requests[1]), "PARKED-A")).toBe(1);
		expect(occurrences(requestText(requests[1]), "ASIDE-C")).toBe(1);
		expect(requests.some(request => requestText(request).includes("PENDING-B"))).toBe(false);
		expect(occurrences(historyText(live), "PARKED-A")).toBe(1);
		expect(occurrences(historyText(live), "ASIDE-C")).toBe(1);
		expect(historyText(live)).not.toContain("PENDING-B");
		expect(live.agent.hasQueuedMessages()).toBe(false);
	});

	it("withdrawing the parked tagged A by its tag takes it back without an interrupt", async () => {
		const { live, requests, queued, atHandoff } = parkingSession(live => [
			sendSessionUserInput(live, "PARKED-A", { tag: "parked-a", deliverAs: "followUp" }),
		]);
		const handoff = atHandoff(() => live.withdrawQueued(["parked-a"]));

		await settle(turn(live, "ONE-PROMPT"));
		await Promise.all(queued);
		await live.waitForIdle();

		expect(handoff.parked()).toBe(true);
		expect(handoff.result()?.withdrawn.map(input => input.tag)).toEqual(["parked-a"]);
		expect(handoff.result()?.taken).toEqual([]);
		expect(requests.some(request => requestText(request).includes("PARKED-A"))).toBe(false);
		expect(historyText(live)).not.toContain("PARKED-A");
		expect(live.agent.hasQueuedMessages()).toBe(false);
	});
});

describe("c-boundary: the return loses and repeats no work", () => {
	it("(2) a steering message, a follow-up and an aside queued during the fallback's tool run each reach the returned model once", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const session = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [
				advanceTool(
					call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS),
					executed,
					async call => {
						if (call !== 2) return;
						await session.live.steer("STEER-MESSAGE");
						await session.live.followUp("FOLLOW-UP-MESSAGE");
						await session.live.sendCustomMessage(
							{ customType: "turn-return-aside", content: "ASIDE-MESSAGE", display: false },
							{ deliverAs: "aside" },
						);
					},
				),
			],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE
					? attempt <= 2
						? ADVANCE
						: { content: ["answered by Sol"] }
					: { content: [`answered by Opus ${attempt}`] },
		});
		const live = session.live;
		const { requests } = session;

		await turn(live, "Work through the proof");

		expect(routesOf(requests).slice(0, 3)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		expect(requests.slice(2).every(request => request.route === OPUS_ROUTE)).toBe(true);
		for (const text of ["STEER-MESSAGE", "FOLLOW-UP-MESSAGE", "ASIDE-MESSAGE"]) {
			// No fallback request carried it, the stored branch holds it once, and the first request that carried it
			// went to the returned model and carried it once.
			expect(requests.filter(request => request.route === SOL_ROUTE).some(r => requestText(r).includes(text))).toBe(
				false,
			);
			expect(occurrences(JSON.stringify(live.sessionManager.buildSessionContext().messages), text)).toBe(1);
			const first = requests.find(request => requestText(request).includes(text));
			expect(first?.route).toBe(OPUS_ROUTE);
			expect(occurrences(requestText(first), text)).toBe(1);
		}
		expect(executed).toEqual([1, 2]);
	});

	it("(3) the returned request carries the requested model's own system prompt, tool set and prompt cache key: those of a fresh run on it", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE ? (attempt <= 2 ? ADVANCE : { content: ["Sol"] }) : { content: ["Opus"] },
		});

		await turn(live, "Work through the proof");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		// A control: a fresh run on the requested model, from a prompt.
		await turn(live, "A fresh run on Opus");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);

		const [fallback, , returned, control] = requests as [RouteRequest, RouteRequest, RouteRequest, RouteRequest];
		const surface = (request: RouteRequest) => ({
			systemPrompt: request.context.systemPrompt,
			tools: request.context.tools ?? [],
			promptCacheKey: request.options?.promptCacheKey,
			sessionId: request.options?.sessionId,
		});
		expect(surface(returned)).toEqual(surface(control));
		// Where the fallback's request differed from the requested model's, the returned one does not carry the fallback's.
		for (const key of ["systemPrompt", "tools", "promptCacheKey"] as const) {
			if (!Bun.deepEquals(surface(fallback)[key], surface(control)[key])) {
				expect(surface(returned)[key]).not.toEqual(surface(fallback)[key]);
			}
		}
	});

	it("(3) on a session startup built (model-dependent prompt and edit dialect), a tagged steer queued during the fallback's tool run reaches the returned request once, which carries the requested model's own prompt and tools; the return announces no fallback, and the next request carries the notice that the primary model is available again", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const READ: MockResponse = { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.md" } }] };
		const started = await rows.start(
			{ model: rows.opus, toolNames: ["read", "edit"] },
			{
				"retry.modelFallback": true,
				"retry.fallbackNotice": true,
				"retry.fallbackChains": OPUS_TO_SOL,
			},
			(model, attempt) => {
				if (routeOf(model) !== SOL_ROUTE) return { content: [`answered by Opus ${attempt}`] };
				if (attempt === 1) {
					clockAt(start + 5 * MINUTE_MS);
					return READ;
				}
				if (attempt === 2) {
					// This reply arrives after Opus's cooldown ended, with a tagged steer queued behind it.
					clockAt(until + MINUTE_MS);
					void sendSessionUserInput(started.live, "TAGGED-STEER", { tag: "bridge-msg-1", deliverAs: "steer" });
					return { ...READ, delayMs: 50 };
				}
				return { content: ["answered by Sol"] };
			},
		);
		const live = started.live;
		const { requests } = started;
		const applied: number[] = [];
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") applied.push(requests.length);
		});

		await turn(live, "Work through the proof");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		await turn(live, "A fresh turn on Opus");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);

		const [fallback, , returned, control] = requests as [RouteRequest, RouteRequest, RouteRequest, RouteRequest];
		// The tagged steer: no fallback request carried it, the returned request carried it once, the branch holds it once.
		expect(requests.slice(0, 2).some(request => requestText(request).includes("TAGGED-STEER"))).toBe(false);
		expect(occurrences(requestText(returned), "TAGGED-STEER")).toBe(1);
		expect(occurrences(JSON.stringify(live.sessionManager.buildSessionContext().messages), "TAGGED-STEER")).toBe(1);
		// The returned request's prompt and tools are the requested model's, those of a fresh run on it.
		const surface = (request: RouteRequest) => ({
			systemPrompt: request.context.systemPrompt,
			tools: request.context.tools ?? [],
			promptCacheKey: request.options?.promptCacheKey,
		});
		expect(surface(returned)).toEqual(surface(control));
		// The two models' surfaces differ here (the prompt names its model, the tools follow the edit dialect), so the
		// returned request could not pass with the fallback's.
		expect(
			(["systemPrompt", "tools"] as const).some(
				key => !Bun.deepEquals(surface(fallback)[key], surface(control)[key]),
			),
		).toBe(true);
		for (const key of ["systemPrompt", "tools", "promptCacheKey"] as const) {
			if (!Bun.deepEquals(surface(fallback)[key], surface(control)[key])) {
				expect(surface(returned)[key]).not.toEqual(surface(fallback)[key]);
			}
		}
		// The return is no fallback: no `retry_fallback_applied` after the first request, and once Opus has served a
		// turn, the next request carries the notice that the primary model is available again.
		expect(applied.filter(count => count > 0)).toEqual([]);
		expect(occurrences(requestText(returned), "The primary model is available again.")).toBe(0);
		expect(occurrences(requestText(control), "The primary model is available again.")).toBe(1);
	});

	// A continuation the loop makes as the rest of the same turn is no turn boundary, also when input queued during the
	// reply it continues joins its request.
	it.each(["steer", "aside"] as const)(
		"(1) a paused fallback reply (pause_turn) with a queued %s, after Opus's cooldown ended, is re-sampled on Sol in the same run",
		async delivery => {
			const start = Date.now();
			clockAt(start);
			const until = start + 10 * MINUTE_MS;
			rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
			const session = rows.session({
				model: rows.opus,
				chains: OPUS_TO_SOL,
				answer: (model, attempt) => {
					if (routeOf(model) === SOL_ROUTE && attempt === 1) {
						clockAt(until + MINUTE_MS);
						if (delivery === "steer") void session.live.steer("INPUT-DURING-PAUSE");
						else
							void session.live.sendCustomMessage(
								{ customType: "paused-aside", content: "INPUT-DURING-PAUSE", display: false },
								{ deliverAs: "aside" },
							);
						return {
							content: ["Progress so far"],
							stopReason: "stop",
							stopDetails: { type: "pause_turn" },
							delayMs: 50,
						};
					}
					return { content: ["done"] };
				},
			});
			const { live, requests } = session;

			await turn(live, "Continue this one task");

			expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE]);
			expect(requests.map(request => request.run)).toEqual([1, 1]);
			expect(requestText(requests[1])).toContain("INPUT-DURING-PAUSE");
		},
	);

	it("(1) a paused fallback reply (pause_turn) that carries a client tool call, whose tool run passes Opus's cooldown, is re-sampled on Sol in the same run", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(() => until + MINUTE_MS, executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE && attempt === 1
					? { ...ADVANCE, stopReason: "stop", stopDetails: { type: "pause_turn" } }
					: { content: [`done on ${routeOf(model)}`] },
		});

		await turn(live, "Continue this one task");

		expect(executed).toEqual([1]);
		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 1]);
	});

	it("(1) a fallback reply cut at its output limit after Opus's cooldown ended is continued on Sol in the same run, its cut call not run", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(() => undefined, executed)],
			answer: (model, attempt) => {
				if (routeOf(model) === SOL_ROUTE && attempt === 1) {
					clockAt(until + MINUTE_MS);
					return { ...ADVANCE, stopReason: "length" };
				}
				return { content: ["done"] };
			},
		});

		await turn(live, "Continue this one task");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 1]);
		expect(executed).toEqual([]);
	});

	// The same rows on the exact GPT-6.1 Sol route the fleet uses.
	it.each(["steer", "aside"] as const)(
		"a paused fallback reply with a queued %s remains a same-turn re-sample",
		async delivery => {
			const sol = "openai/gpt-6.1-sol";
			const start = Date.now();
			clockAt(start);
			const until = start + 600_000;
			rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
			const session = rows.session({
				model: rows.opus,
				chains: { [OPUS_ROUTE]: [sol] },
				answer: (model, attempt) => {
					if (routeOf(model) === sol && attempt === 1) {
						clockAt(until + 60_000);
						if (delivery === "steer") {
							void session.live.steer("INPUT-DURING-PAUSE");
						} else {
							void session.live.sendCustomMessage(
								{ customType: "paused-aside", content: "INPUT-DURING-PAUSE", display: false },
								{ deliverAs: "aside" },
							);
						}
						return {
							content: ["Progress so far"],
							stopReason: "stop",
							stopDetails: { type: "pause_turn" },
							delayMs: 50,
						};
					}
					return { content: ["done"] };
				},
			});
			await turn(session.live, "continue this one task");
			expect(routesOf(session.requests)).toEqual([sol, sol]);
			expect(session.requests.map(request => request.run)).toEqual([1, 1]);
		},
	);

	it("(5) a final answer on the fallback after the requested model's cooldown ended, with nothing queued, starts no new run", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			answer: model => {
				if (routeOf(model) === SOL_ROUTE) clockAt(until + MINUTE_MS);
				return { content: [`answered by ${routeOf(model)}`] };
			},
		});
		const runs = countRuns(live);

		await turn(live, "One question");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(runs()).toBe(1);
		expect(lastReplyText(live)).toBe(`answered by ${SOL_ROUTE}`);
	});

	it.each([
		{ label: "a cap set before the prompt (its gate runs before the return's)", capFromStart: true },
		{ label: "a cap set during the run (its gate runs after the return's)", capFromStart: false },
	])(
		"a session that reaches its cost cap at the boundary stops at the cap's gate and starts no continuation: $label",
		async ({ capFromStart }) => {
			const start = Date.now();
			clockAt(start);
			const until = start + 10 * MINUTE_MS;
			rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
			const gate = capGate(capFromStart);
			const executed: number[] = [];
			const { live, requests } = rows.session({
				model: rows.opus,
				chains: OPUS_TO_SOL,
				// The second tool call passes Opus's cooldown and reaches the cap.
				tools: [
					advanceTool(
						call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS),
						executed,
						call => {
							if (call === 2) gate.reach();
						},
					),
				],
				answer: (model, attempt) =>
					routeOf(model) === SOL_ROUTE ? (attempt <= 2 ? ADVANCE : { content: ["Sol"] }) : { content: ["Opus"] },
				extra: { costGate: gate.api },
			});
			const runs = countRuns(live);

			await turn(live, "Work until the cap");

			expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE]);
			expect(runs()).toBe(1);
			expect(gate.refusals()).toBeGreaterThan(0);
		},
	);
});

describe("c-rule: the return changes nothing else of the router's rule", () => {
	it("(1) the requested model is out of its cooldown while the refusal walk's hold still holds it (the fallback's reply produced no output yet): the turn boundary keeps the fallback, and the return comes only once the hold is released", async () => {
		let refusedAt = 0;
		const session = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			maxRetries: 0,
			tools: [advanceTool(() => undefined, [])],
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE) {
					if (attempt === 1) {
						refusedAt = Date.now();
						return REFUSAL;
					}
					return { content: ["back on Opus"] };
				}
				if (attempt === 1) {
					// Past the refusal's five-minute cooldown, with a follow-up queued: the reply has no output, so the
					// walk's saga, and its hold of Opus, is still open at the next turn boundary.
					clockAt(refusedAt + 6 * MINUTE_MS);
					void session.live.followUp("FOLLOW-UP-MESSAGE");
					return { content: [{ type: "thinking", thinking: "Thinking only." }], delayMs: 50 };
				}
				return attempt === 2 ? ADVANCE : { content: ["answered by Sol"] };
			},
		});
		const live = session.live;
		const { requests } = session;

		await turn(live, "Refused on Opus");

		// Opus refused; Sol served the turn; the follow-up's request, at a boundary where Opus no longer cooled but the
		// walk still held it, went to Sol; once Sol's output closed the saga, the next boundary went back to Opus.
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		expect(requestText(requests[2]!)).toContain("FOLLOW-UP-MESSAGE");
		expect(requests[2]!.run).toBe(requests[1]!.run);
		expect(requests[3]!.run).toBe(requests[2]!.run + 1);
	});

	it("(2) the requested model is out of its cooldown but has no key: the run stays on the fallback and starts no zero-request run", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const executed: number[] = [];
		const { live, requests, stops } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(() => Date.now() + MINUTE_MS, executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE ? (attempt <= 3 ? ADVANCE : { content: ["Sol"] }) : { content: ["Opus"] },
		});
		const runs = countRuns(live);

		await turn(live, "Work on Sol while Opus has no key");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, SOL_ROUTE, SOL_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 1, 1, 1]);
		expect(runs()).toBe(1);
		expect(stops).toEqual([undefined]);
	});

	it("(2) the requested model is out of its cooldown but its usage is spent (retry.usageAwareFallback): the run stays on the fallback and starts no zero-request run", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		// Anthropic's plan is spent from the boundary at which Opus's cooldown has ended, until well after the turn.
		vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider => {
			const spent = provider === "anthropic";
			const state = spent ? "depleted" : "healthy";
			return {
				state,
				accounts: [
					{
						credentialId: 1,
						credentialType: "oauth",
						selected: true,
						state,
						...(spent ? { depletedBy: "usage" as const, resetsAt: until + 60 * MINUTE_MS } : {}),
					},
				],
			};
		});
		const executed: number[] = [];
		const { live, requests, stops } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: { "retry.usageAwareFallback": true },
			tools: [advanceTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE ? (attempt <= 3 ? ADVANCE : { content: ["Sol"] }) : { content: ["Opus"] },
		});
		const runs = countRuns(live);

		await turn(live, "Work on Sol while Opus's plan is spent");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, SOL_ROUTE, SOL_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 1, 1, 1]);
		expect(runs()).toBe(1);
		expect(stops).toEqual([undefined]);
	});

	it("(2) the requested model is above the session's effort cap: the run stays on the fallback and starts no zero-request run", async () => {
		const deepseek = rows.model("openrouter", "deepseek/deepseek-v4-pro");
		expect(modelSupportsEffortCeiling(deepseek, Effort.Low)).toBe(false);
		const executed: number[] = [];
		const { live, requests, stops } = rows.session({
			model: deepseek,
			chains: { [routeOf(deepseek)]: [SOL_ROUTE] },
			extra: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
			tools: [advanceTool(() => Date.now() + MINUTE_MS, executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE ? (attempt <= 3 ? ADVANCE : { content: ["Sol"] }) : { content: ["DeepSeek"] },
		});
		const runs = countRuns(live);

		await turn(live, "Work on Sol under a low effort cap");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, SOL_ROUTE, SOL_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 1, 1, 1]);
		expect(runs()).toBe(1);
		expect(stops).toEqual([undefined]);
	});

	it("(4) the return leaves the walk's holds as they were: Sol, which the walk left for Gemini, is still held when the returned request goes to Opus", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		let before: RouteHolds | undefined;
		let after: RouteHolds | undefined;
		const session = rows.session({
			model: rows.opus,
			chains: { [OPUS_ROUTE]: [SOL_ROUTE, GEMINI_ROUTE] },
			maxRetries: 0,
			answer: model => {
				const route = routeOf(model);
				if (route === SOL_ROUTE) return OVERLOADED;
				if (route === GEMINI_ROUTE) {
					// Gemini's reply has no output, so the walk (and its hold of Sol) is still open at the boundary
					// of the queued follow-up; Opus's cooldown has ended by then.
					before = session.live.routeHolds;
					clockAt(until + MINUTE_MS);
					void session.live.followUp("FOLLOW-UP-MESSAGE");
					return { content: [{ type: "thinking", thinking: "Thinking only." }], delayMs: 50 };
				}
				after = session.live.routeHolds;
				return { content: ["back on Opus"] };
			},
		});
		const { live, requests } = session;

		await turn(live, "Walk from Sol to Gemini, then return");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, GEMINI_ROUTE, OPUS_ROUTE]);
		expect(before?.heldRoutes.length).toBeGreaterThan(0);
		expect(after).toEqual(before);
	});

	it("(5) a return that fails again records the new cooldown and walks as before, and no request goes to the requested model before that cooldown ends", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		let secondUntil: number | undefined;
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			maxRetries: 0,
			tools: [
				advanceTool(call => {
					if (call === 1) return start + 5 * MINUTE_MS;
					if (call === 2) return until + MINUTE_MS;
					secondUntil ??= rows.coolingUntil(OPUS_ROUTE);
					return call === 3 ? Date.now() + MINUTE_MS : (secondUntil ?? Date.now()) + 1_000;
				}, executed),
			],
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE)
					return attempt === 1 ? overloadedFor(3 * MINUTE_MS) : { content: ["Opus"] };
				return attempt <= 4 ? ADVANCE : { content: ["Sol"] };
			},
		});
		const events = recordRecoveryEvents(live, requests);

		await turn(live, "Return, fail, and return again");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE, SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		expect(requests.map(request => request.run)).toEqual([1, 1, 2, 3, 3, 4]);
		// The failed return recorded its own cooldown (three minutes from the failure) and walked once.
		expect(secondUntil).toBeDefined();
		expect(secondUntil!).toBeGreaterThanOrEqual(requests[2]!.at + 3 * MINUTE_MS - 1_000);
		expect(events.filter(event => event.type === "auto_retry_start")).toHaveLength(1);
		// No request went to Opus before that cooldown ended.
		expect(requests[5]!.at).toBeGreaterThanOrEqual(secondUntil!);
		expect(lastReplyText(live)).toBe("Opus");
	});
});

describe("c-agents: every agent the router serves, and a stopped session", () => {
	it("a task subagent on a list [A, B] whose A cools serves on B, and its next turn after A's cooldown goes back to A", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		const run = await runTaskSubagent({
			modelOverride: ["mock/turn-return-a", "mock/turn-return-b"],
			ids: ["turn-return-a", "turn-return-b"],
			prepare: registry => {
				registry.suppressSelector("mock/turn-return-a", until, "error: 503 Service Unavailable");
			},
			answer: (id, attempt) => {
				if (id === "turn-return-a") return { content: ["done by turn-return-a"] };
				if (attempt === 1)
					return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.md" } }] };
				if (attempt === 2) {
					// The second request's reply arrives after A's cooldown ended.
					clockAt(until + MINUTE_MS);
					return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.md" } }] };
				}
				return { content: ["done by turn-return-b"] };
			},
		});

		expect(run.error).toBeUndefined();
		expect(run.requests).toEqual(["turn-return-b", "turn-return-b", "turn-return-a"]);
	});

	// "selected another thinking level" moves the selection (`SessionCommitPoint.selectionGeneration`) and leaves the
	// requested model as it is: the return decided before it is read again against the selection it was decided for.
	it.each([
		"aborted",
		"capped",
		"requested model changed",
		"selected another thinking level",
		"moved to a new session",
		"disposed",
	] as const)(
		"a session %s while the return's readiness check reads the requested model's key starts no continuation and sends the requested model nothing",
		async condition => {
			const start = Date.now();
			clockAt(start);
			const until = start + 10 * MINUTE_MS;
			rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
			const executed: number[] = [];
			// The readiness check's key read of Opus, at the boundary after the tool call that passed Opus's cooldown.
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let held = false;
			const getApiKey = rows.registry.getApiKey.bind(rows.registry);
			vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
				if (model.provider === "anthropic" && executed.length === 2 && !held) {
					held = true;
					entered.resolve();
					await release.promise;
				}
				return getApiKey(model, sessionId, options);
			});
			const gate = capGate(false);
			const { live, requests } = rows.session({
				model: rows.opus,
				chains: OPUS_TO_SOL,
				tools: [advanceTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
				answer: (model, attempt) =>
					routeOf(model) === SOL_ROUTE ? (attempt <= 2 ? ADVANCE : { content: ["Sol"] }) : { content: ["Opus"] },
				extra: { costGate: gate.api },
			});
			const runs = countRuns(live);

			const prompt = turn(live, "Work through the proof");
			await Promise.race([entered.promise, prompt]);
			const applied =
				condition === "aborted"
					? live.abort()
					: condition === "capped"
						? gate.reach()
						: condition === "requested model changed"
							? live.setModel(rows.sol)
							: condition === "selected another thinking level"
								? live.setThinkingLevel(Effort.High)
								: condition === "moved to a new session"
									? live.newSession()
									: live.dispose();
			release.resolve();
			await applied;
			await settle(prompt);
			if (condition !== "disposed") await live.waitForIdle();

			// The condition landed while the check read the key.
			expect(held).toBe(true);
			expect(requests.filter(request => request.route === OPUS_ROUTE)).toEqual([]);
			expect(runs()).toBe(1);
		},
	);

	it("an abort while the return's readiness check reads the requested model's key ends the run at once, while the key lookup is still pending", async () => {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const executed: number[] = [];
		// The readiness check's key read of Opus never answers until the row ends.
		const entered = Promise.withResolvers<void>();
		const never = Promise.withResolvers<void>();
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
			if (model.provider === "anthropic" && executed.length === 2) {
				entered.resolve();
				await never.promise;
			}
			return getApiKey(model, sessionId, options);
		});
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE ? (attempt <= 2 ? ADVANCE : { content: ["Sol"] }) : { content: ["Opus"] },
		});

		const prompt = turn(live, "Work through the proof");
		await entered.promise;
		const aborted = live.abort();
		const ended = await Promise.race([
			Promise.all([aborted, prompt]).then(() => "ended" as const),
			Bun.sleep(2_000).then(() => "still waiting on the key" as const),
		]);
		never.resolve();

		expect(ended).toBe("ended");
		expect(requests.filter(request => request.route === OPUS_ROUTE)).toEqual([]);
	});

	it("a user abort before the fallback's next request, with the return's gate registered, leaves the interrupted turn that /retry resumes", async () => {
		const start = Date.now();
		clockAt(start);
		rows.registry.suppressSelector(OPUS_ROUTE, start + 10 * MINUTE_MS, "error: 503 Service Unavailable");
		const executed: number[] = [];
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(() => start + MINUTE_MS, executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE
					? attempt === 1
						? ADVANCE
						: { content: ["Sol resumed"] }
					: { content: ["Opus"] },
		});
		// The abort lands where the session's own hooks run, after the tool turn and before the next request.
		let aborted = false;
		live.agent.addBeforeModelCallHook(() => {
			if (executed.length !== 1 || aborted) return;
			aborted = true;
			void live.abort();
		});

		await turn(live, "Work, then stop");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(lastAssistant(live)?.stopReason).toBe("aborted");
		expect(await live.retry()).toBe(true);
		await live.waitForIdle();
		// The retry resumes the interrupted turn on the route its run chooses: Sol, while Opus still cools.
		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE]);
		expect(lastReplyText(live)).toBe("Sol resumed");
	});
});

/** What `gate` answers for `call`; a gate may also return nothing, which the loop reads as no stop. */
async function answerOf(
	gate: AgentBeforeModelCall,
	context: Context,
	signal: AbortSignal | undefined,
	call: AgentModelCall,
): Promise<AgentPreModelCallResult> {
	return (await gate(context, signal, call)) as AgentPreModelCallResult;
}

/**
 * Wraps each gate the session adds to `agent` (`Agent.addBeforeModelCall`, while the session is built) with `wrap`, so
 * a row changes what the return's gate answers with no rewrite of the session's source. Returns the number wrapped.
 */
function wrapSessionGates(agent: Agent, wrap: (gate: AgentBeforeModelCall) => AgentBeforeModelCall): () => number {
	let wrapped = 0;
	const add = agent.addBeforeModelCall.bind(agent);
	vi.spyOn(agent, "addBeforeModelCall").mockImplementation(gate => {
		wrapped++;
		return add(wrap(gate));
	});
	return () => wrapped;
}

describe("the return's stop at run time, with the session's gate wrapped before the session is built", () => {
	/**
	 * The live row "a real failure of the requested model, then healthy fallback work", the session's gates wrapped
	 * with `wrap`: an uncapped session adds one, the return's. Sol answers `solTools` tool turns, then text.
	 */
	function wrappedReturn(wrap: (gate: AgentBeforeModelCall) => AgentBeforeModelCall, solTools = 2) {
		const executed: number[] = [];
		let wrapped = (): number => 0;
		const ended: boolean[] = [];
		const session = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			maxRetries: 0,
			// The first call stays inside Opus's two-minute cooldown, the second passes its end.
			tools: [
				advanceTool(
					call => (call === 1 ? Date.now() + 30_000 : (rows.coolingUntil(OPUS_ROUTE) ?? Date.now()) + 1_000),
					executed,
				),
			],
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE)
					return attempt === 1 ? overloadedFor(2 * MINUTE_MS) : { content: ["back on Opus"] };
				return attempt <= solTools ? ADVANCE : { content: ["answered by Sol"] };
			},
			beforeSession: agent => {
				wrapped = wrapSessionGates(agent, wrap);
				// The return commits by ending the run at this turn: each commit is one call.
				const endRunAfterTurn = agent.endRunAfterTurn.bind(agent);
				vi.spyOn(agent, "endRunAfterTurn").mockImplementation(() => {
					const end = endRunAfterTurn();
					ended.push(end);
					return end;
				});
			},
		});
		return { ...session, executed, wrapped: () => wrapped(), ended };
	}

	it.each([
		{ label: "returned at the next boundary", replay: true },
		{ label: "control: discarded", replay: false },
	])(
		"a stop the return made at one boundary and $label on the same route moves no request off Sol",
		async ({ replay }) => {
			let earlier: AgentPreModelCallResult;
			let earlierCall: AgentModelCall | undefined;
			const replays: Array<{ distinct: boolean; sameRoute: boolean }> = [];
			const { live, requests, executed, wrapped } = wrappedReturn(
				gate => async (context, signal, call) => {
					if (!call.turnBoundary) return undefined;
					if (earlier && earlierCall) {
						replays.push({
							distinct: call !== earlierCall,
							sameRoute: routeOf(call.model) === routeOf(earlierCall.model),
						});
						return replay ? earlier : undefined;
					}
					// Asked with its hold taken away, so the loop does not take the stop now: the row keeps it.
					const stop = await answerOf(gate, context, signal, { ...call, hold: () => {} });
					if (stop) {
						earlier = stop;
						earlierCall = call;
					}
					return undefined;
				},
				3,
			);

			await turn(live, "Fail on Opus, then work on Sol");

			expect(wrapped()).toBe(1);
			// Made at the boundary that passed Opus's cooldown, given again (or not) at the next one, on Sol both times.
			expect(replays).toEqual([{ distinct: true, sameRoute: true }]);
			expect(routesOf(requests)).toEqual([OPUS_ROUTE, SOL_ROUTE, SOL_ROUTE, SOL_ROUTE, SOL_ROUTE]);
			expect(requests.map(request => request.run)).toEqual([1, 2, 2, 2, 2]);
			expect(executed).toEqual([1, 2, 3]);
			expect(lastReplyText(live)).toBe("answered by Sol");
		},
	);

	it("the return's stop refuses each request it was not made for, and the loop then takes it for its own", async () => {
		const answers: AgentPreModelCallTake[][] = [];
		const { live, requests, wrapped } = wrappedReturn(gate => async (context, signal, call) => {
			const stop = await answerOf(gate, context, signal, call);
			if (stop?.accept) {
				answers.push([
					// The same request opening no turn; the same request on the requested model's route; another request.
					stop.accept({ ...call, turnBoundary: false }),
					stop.accept({ ...call, model: rows.opus }),
					stop.accept({ model: call.model, turnBoundary: true, request: Symbol("another request") }),
				]);
			}
			return stop;
		});

		await turn(live, "Fail on Opus, then work on Sol");

		expect(wrapped()).toBe(1);
		expect(answers).toEqual([[false, false, false]]);
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		expect(lastReplyText(live)).toBe("back on Opus");
	});

	it("the return's stop asked twice for its own request commits once, and the loop then takes it", async () => {
		const asked: Array<{ answer: AgentPreModelCallTake; commits: number }> = [];
		const session = wrappedReturn(gate => async (context, signal, call) => {
			const stop = await answerOf(gate, context, signal, call);
			if (stop?.accept) {
				for (let time = 0; time < 2; time++) {
					const before = session.ended.length;
					const answer = stop.accept(call);
					asked.push({ answer, commits: session.ended.length - before });
				}
			}
			return stop;
		});

		await turn(session.live, "Fail on Opus, then work on Sol");

		expect(session.wrapped()).toBe(1);
		expect(asked).toEqual([
			{ answer: true, commits: 1 },
			{ answer: true, commits: 0 },
		]);
		expect(session.ended).toEqual([true]);
		expect(routesOf(session.requests)).toEqual([OPUS_ROUTE, SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE]);
		expect(lastReplyText(session.live)).toBe("back on Opus");
	});

	/**
	 * A capped row: Opus cools, Sol works two tool turns, and the boundary after the second passes Opus's cooldown,
	 * where the return decides its stop. `when` reaches the cap: once the return decided its stop (between the decision
	 * and the loop's `accept`), or while its router reads Opus's key (before the return reads the cap again).
	 */
	async function cappedReturn(
		capFromStart: boolean,
		when: "never" | "after the decision" | "while the router answers",
	) {
		const start = Date.now();
		clockAt(start);
		const until = start + 10 * MINUTE_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, until, "error: 503 Service Unavailable");
		const cap = capGate(capFromStart);
		const executed: number[] = [];
		let decided = 0;
		let keyReads = 0;
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
			if (model.provider === "anthropic" && executed.length === 2) {
				keyReads++;
				if (when === "while the router answers") cap.reach();
			}
			return getApiKey(model, sessionId, options);
		});
		const { live, requests, calls } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			tools: [advanceTool(call => (call === 1 ? start + 5 * MINUTE_MS : until + MINUTE_MS), executed)],
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE
					? attempt <= 2
						? ADVANCE
						: { content: ["Sol over the cap"] }
					: { content: ["Opus"] },
			extra: { costGate: cap.api },
			beforeSession: agent => {
				wrapSessionGates(agent, gate => async (context, signal, call) => {
					const stop = await answerOf(gate, context, signal, call);
					if (stop?.accept) {
						decided++;
						if (when === "after the decision") cap.reach();
					}
					return stop;
				});
			},
		});
		await turn(live, "Work until the cap");
		await live.waitForIdle();
		return {
			routes: routesOf(requests),
			// The requests the stream function was asked for: a gate's stop asks none, the model-call checkpoint's hold
			// one that sends nothing.
			asked: [...calls],
			decided,
			reads: keyReads > 0,
			executed,
			refused: live.costCapRefusal?.message,
		};
	}

	it("control: the capped row's session with no cap reached returns to Opus (Sol, Sol, Opus)", async () => {
		expect(await cappedReturn(false, "never")).toEqual({
			routes: [SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE],
			asked: [SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE],
			decided: 1,
			reads: true,
			executed: [1, 2],
			refused: undefined,
		});
	});

	it.each([
		{ when: "after the decision", capFromStart: true },
		{ when: "after the decision", capFromStart: false },
		{ when: "while the router answers", capFromStart: true },
		{ when: "while the router answers", capFromStart: false },
	] as const)(
		"a cap reached $when, the cap's gate registered first: $capFromStart, stops the request at a gate and reports the cap",
		async ({ when, capFromStart }) => {
			expect(await cappedReturn(capFromStart, when)).toEqual({
				routes: [SOL_ROUTE, SOL_ROUTE],
				// No third request was asked of the stream function: a gate stopped it, not the model-call checkpoint.
				asked: [SOL_ROUTE, SOL_ROUTE],
				// After the decision, the stop was decided; while the router answers, the return answered the cap's stop.
				decided: when === "after the decision" ? 1 : 0,
				reads: true,
				executed: [1, 2],
				refused: "Cost cap reached (test).",
			});
		},
	);

	/**
	 * A gate added after the session's own acts on the third request: it reaches the cap, or cools Sol, or neither (the
	 * controls: no hold, and a 503 from Sol). The session has a fallback route (Sol, then Opus), so a retry, a fallback
	 * and a cooldown can each be seen when one happens.
	 */
	async function laterGateRow(third: "cap" | "cooling" | "none" | "overloaded") {
		const cap = capGate(true);
		const executed: number[] = [];
		const { live, requests, calls } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			tools: [advanceTool(() => undefined, executed)],
			answer: (model, attempt) =>
				routeOf(model) !== SOL_ROUTE
					? { content: ["Opus"] }
					: attempt <= 2
						? ADVANCE
						: third === "overloaded"
							? overloadedFor(10 * MINUTE_MS)
							: { content: ["Sol over the cap"] },
			extra: { costGate: cap.api },
		});
		const events = recordRecoveryEvents(live, requests);
		// Runs after the session's gates (the cap's, then the return's): the cap's gate has passed this request.
		live.agent.addBeforeModelCall(() => {
			if (executed.length !== 2 || routeOf(live.agent.state.model!) !== SOL_ROUTE) return undefined;
			if (third === "cap") cap.reach();
			if (third === "cooling") rows.registry.suppressSelector(SOL_ROUTE, Date.now() + 10 * MINUTE_MS, "test");
			return undefined;
		});
		await turn(live, "Work until the cap");
		await live.waitForIdle();
		const last = lastAssistant(live);
		return {
			calls: [...calls],
			routes: routesOf(requests),
			executed,
			refusals: cap.refusals(),
			events: events.map(event => event.type),
			solCooling: third === "cooling" ? undefined : rows.coolingUntil(SOL_ROUTE) !== undefined,
			error: last?.errorMessage,
			held: last?.heldByModelCallGuard === true,
			refused: live.costCapRefusal?.message,
		};
	}

	it("a gate added after the session's own reaches the cap: the model-call checkpoint holds the request once, with no retry, no fallback and no cooldown", async () => {
		expect(await laterGateRow("cap")).toEqual({
			// The stream function was asked for the third request; the checkpoint held it, and no request reached Sol.
			calls: [SOL_ROUTE, SOL_ROUTE, SOL_ROUTE],
			routes: [SOL_ROUTE, SOL_ROUTE],
			executed: [1, 2],
			// Read with a refusal once: no retry and no fallback asked again.
			refusals: 1,
			events: [],
			solCooling: false,
			error: "Cost cap reached (test).",
			held: true,
			refused: "Cost cap reached (test).",
		});
	});

	it("control: with no hold the third request goes out on Sol", async () => {
		const observed = await laterGateRow("none");
		expect({ routes: observed.routes, refusals: observed.refusals, events: observed.events }).toEqual({
			routes: [SOL_ROUTE, SOL_ROUTE, SOL_ROUTE],
			refusals: 0,
			events: [],
		});
	});

	it("control: a 503 on the third request falls back to Opus, which the row sees", async () => {
		const observed = await laterGateRow("overloaded");
		expect(observed.routes.at(-1)).toBe(OPUS_ROUTE);
		expect(observed.events.length).toBeGreaterThan(0);
	});

	it("a gate added after the session's own cools Sol: the cooldown guard's hold still falls back to Opus", async () => {
		const observed = await laterGateRow("cooling");
		expect({
			routes: observed.routes,
			refusals: observed.refusals,
			fellBack: observed.events.includes("retry_fallback_applied"),
		}).toEqual({ routes: [SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE], refusals: 0, fellBack: true });
	});
});

/**
 * A cost gate the row reaches mid-run: with `capFromStart` the cap is set before the session starts (its gate is
 * registered with the session) and only reached later; without it, no cap is set until it is reached, so the session
 * registers the cap's gate during the run, after its own gates.
 */
function capGate(capFromStart: boolean): { api: CostGateApi; reach: () => void; refusals: () => number } {
	let capped = capFromStart;
	let reached = false;
	let refusals = 0;
	const listeners = new Set<() => void>();
	const refusal: CostCapRefusal = { spent: 2, cap: 1, message: "Cost cap reached (test)." };
	const api: CostGateApi = {
		get spent() {
			return reached ? 2 : 0;
		},
		get capped() {
			return capped;
		},
		onCapChange: onChange => {
			listeners.add(onChange);
			return () => listeners.delete(onChange);
		},
		check: () => {
			if (!reached) return undefined;
			refusals++;
			return refusal;
		},
		admit: () => {
			if (reached) throw new Error(refusal.message);
		},
		record: () => {},
		meter: stream => stream,
	};
	return {
		api,
		reach: () => {
			reached = true;
			if (capped) return;
			capped = true;
			for (const listener of listeners) listener();
		},
		refusals: () => refusals,
	};
}

/** A cost gate a row reaches mid-run, whose refusal names the spend the way `CostGate.check` writes it. */
interface SpendCapGate {
	api: CostGateApi;
	/** Reach the cap: from here every read of the gate refuses. */
	reach: () => void;
	/** Grow the spend, so the cap's next refusal names another amount. */
	spend: (more: number) => void;
	/** How often the gate was read with a refusal. */
	refusals: () => number;
}

/**
 * A cap set before the session starts (its gate is registered with the session) and reached mid-run. Its refusal
 * names the spend, as the real `CostGate.check` does, so once the tree's spend grows a later refusal of the same cap
 * carries another message than the one a reply already held carries.
 */
function spendCapGate(): SpendCapGate {
	let spent = 0;
	let refusals = 0;
	const usd = (amount: number) => `$${amount.toFixed(2)}`;
	const refusal = (): CostCapRefusal => ({
		spent,
		cap: 1,
		message: `Cost cap reached: this session spent ${usd(spent)} of its ${usd(1)} cap (--max-cost / session.maxCost), so the next model request was not sent.`,
	});
	const api: CostGateApi = {
		get spent() {
			return spent;
		},
		get capped() {
			return true;
		},
		onCapChange: () => () => {},
		check: () => {
			if (spent < 1) return undefined;
			refusals++;
			return refusal();
		},
		admit: () => {
			if (spent >= 1) throw new Error(refusal().message);
		},
		record: () => {},
		meter: stream => stream,
	};
	return {
		api,
		reach: () => {
			spent = 1.02;
		},
		spend: more => {
			spent += more;
		},
		refusals: () => refusals,
	};
}

/** What the third request of {@link capHoldRow} meets on the requested route. */
type CapHoldThird = "cap" | "none" | "overloaded" | "cap-then-message-changes" | "cap-then-same-message";

/**
 * A run whose third request meets `third`: a cap reached at a gate added after the session's own (so the hold falls to
 * the model-call checkpoint), no cap, or a 503. With either `cap-then-` value another call in the session's own scope
 * reads the cap after the hold and before turn recovery reads the held reply; with `-message-changes` the tree's spend
 * grew first, so that refusal names another amount. `requested` is a Fireworks Fast model, whose Standard the catalog
 * has, or Sol with a fallback chain to Opus: either way a walk off the requested route can be seen when one happens.
 */
async function capHoldRow(requested: "fast" | "sol", third: CapHoldThird, settings: Record<string, unknown> = {}) {
	const model = requested === "fast" ? rows.model("fireworks", "kimi-k3-fast") : rows.sol;
	const ROUTE = routeOf(model);
	const OTHER = requested === "fast" ? `fireworks/${model.id.replace(/-fast$/, "")}` : OPUS_ROUTE;
	const cap = spendCapGate();
	const executed: number[] = [];
	const { live, requests, calls } = rows.session({
		model,
		chains: requested === "sol" ? SOL_TO_OPUS : {},
		tools: [advanceTool(() => undefined, executed)],
		settings,
		answer: (served, attempt) =>
			routeOf(served) !== ROUTE
				? { content: ["other route"] }
				: attempt <= 2
					? ADVANCE
					: third === "overloaded"
						? OVERLOADED
						: { content: ["over the cap"] },
		extra: { costGate: cap.api },
	});
	const events = recordRecoveryEvents(live, requests);
	const scope = live.agent.modelCallScope;
	if (third === "cap-then-message-changes" || third === "cap-then-same-message") {
		// Another call in this session's own scope reads the cap after the hold and before turn recovery reads the held
		// reply: an extension's call on `message_end`, the advisor, an image description. With the spend grown first (a
		// subagent's reply finished), that refusal names another amount than the one the held reply carries.
		live.subscribe(event => {
			if (event.type !== "message_end") return;
			const message = event.message;
			if (message.role !== "assistant" || message.heldByModelCallGuard !== true) return;
			if (third === "cap-then-message-changes") cap.spend(0.05);
			try {
				runInModelCallScope(scope, () => assertModelCallAllowed(model));
			} catch {
				// The cap refuses this call too: the row only needs the refusal recorded.
			}
		});
	}
	// Runs after the session's gates (the cap's, then the return's): the cap's gate has passed this request.
	live.agent.addBeforeModelCall(() => {
		if (executed.length !== 2 || routeOf(live.agent.state.model!) !== ROUTE) return undefined;
		if (third !== "none" && third !== "overloaded") cap.reach();
		return undefined;
	});
	await turn(live, "Work until the cap");
	await live.waitForIdle();
	const last = lastAssistant(live);
	return {
		route: ROUTE,
		other: OTHER,
		// The requests the stream function was asked for: the checkpoint's hold asks for one that sends nothing.
		calls: [...calls],
		routes: routesOf(requests),
		executed,
		refusals: cap.refusals(),
		events: events.map(event => event.type),
		requestedCooling: rows.isCooling(ROUTE),
		model: live.model ? routeOf(live.model) : undefined,
		held: last?.heldByModelCallGuard === true,
		error: last?.errorMessage,
		refused: live.costCapRefusal?.message,
	};
}

/**
 * The row above holds the third request of a Sol session at the model-call checkpoint and asserts no retry, no
 * fallback and no cooldown. Two more paths reach the same hold. A Fireworks Fast model takes turn recovery's
 * "fireworks" step, which runs before the "retryable" step and asks `isFireworksFastFallbackEligible`: a cap hold is
 * not a router fault, and the Standard model would meet the same cap. And a cap that refused again under another
 * message between the hold and the moment turn recovery read the held reply is the same hold: the refusal names the
 * spend, and the tree's spend grows while a subagent's reply finishes.
 */
describe("a cost-cap hold on a Fireworks Fast model, and after a later refusal of the same cap", () => {
	it("control: Fast with no cap reached sends three requests on Fast", async () => {
		const observed = await capHoldRow("fast", "none");
		expect({ routes: observed.routes, events: observed.events, refusals: observed.refusals }).toEqual({
			routes: [observed.route, observed.route, observed.route],
			events: [],
			refusals: 0,
		});
	});

	it("control: a 503 on Fast's third request walks to Standard, which the row sees", async () => {
		const observed = await capHoldRow("fast", "overloaded");
		expect({ last: observed.routes.at(-1), walked: observed.events.length > 0 }).toEqual({
			last: observed.other,
			walked: true,
		});
	});

	it("control: the same hold on Sol, with a fallback chain to Opus, holds once with no retry and no fallback", async () => {
		const observed = await capHoldRow("sol", "cap");
		expect({
			routes: observed.routes,
			events: observed.events,
			refusals: observed.refusals,
			cooling: observed.requestedCooling,
			model: observed.model,
			held: observed.held,
		}).toEqual({
			routes: [SOL_ROUTE, SOL_ROUTE],
			events: [],
			// Read with a refusal once: no retry and no fallback asked again.
			refusals: 1,
			cooling: false,
			model: SOL_ROUTE,
			held: true,
		});
	});

	it.each([
		{ label: "retry on", settings: {} },
		{ label: "retry off", settings: { "retry.enabled": false } },
	])("A. Fast, $label: a cap hold at the checkpoint does not walk to Standard or cool Fast", async ({ settings }) => {
		const observed = await capHoldRow("fast", "cap", settings);
		expect({
			routes: observed.routes,
			events: observed.events,
			refusals: observed.refusals,
			cooling: observed.requestedCooling,
			model: observed.model,
			held: observed.held,
		}).toEqual({
			// Two requests on Fast; the third was held, and no request reached Fast or Standard.
			routes: [observed.route, observed.route],
			events: [],
			refusals: 1,
			cooling: false,
			model: observed.route,
			held: true,
		});
	});

	it("B control: Sol, another in-scope read of the cap after the hold with the same message: no retry, no fallback", async () => {
		const observed = await capHoldRow("sol", "cap-then-same-message");
		expect({
			routes: observed.routes,
			events: observed.events,
			cooling: observed.requestedCooling,
			model: observed.model,
		}).toEqual({ routes: [SOL_ROUTE, SOL_ROUTE], events: [], cooling: false, model: SOL_ROUTE });
	});

	it("B. Sol, the tree's spend grew and another in-scope read refused after the hold: still no retry, no fallback, no cooldown", async () => {
		const observed = await capHoldRow("sol", "cap-then-message-changes");
		expect({
			routes: observed.routes,
			events: observed.events,
			cooling: observed.requestedCooling,
			model: observed.model,
		}).toEqual({ routes: [SOL_ROUTE, SOL_ROUTE], events: [], cooling: false, model: SOL_ROUTE });
	});
});
