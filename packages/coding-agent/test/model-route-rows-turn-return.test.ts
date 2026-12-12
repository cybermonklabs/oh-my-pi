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
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { AgentSession, RouteHolds } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CostCapRefusal, CostGateApi } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { withTimeout } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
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
		"one prompt, $label: Sol, Sol, Opus in runs 1, 1, 2 (the other direction mirrored), each tool once, the requested model kept, and the return's one record its unflagged fallback-role entry",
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
			// No failure, cooldown or retry comes from the return. Its one record is the transcript's entry for it: an
			// unflagged `model_change` under the fallback role, naming the requested route.
			expect(events.filter(event => event.afterRequests > 0)).toEqual([]);
			expect(stops.every(stop => stop === undefined)).toBe(true);
			expect(rows.isCooling(serving)).toBe(false);
			expect(rows.coolingUntil(back) ?? 0).toBeLessThanOrEqual(until);
			expect(rows.coolingUntil(GEMINI_ROUTE)).toBe(otherUntil);
			expect(modelChangesBeforeReturn).toBeDefined();
			const modelChanges = live.sessionManager
				.getEntries()
				.flatMap(entry => (entry.type === "model_change" ? [entry] : []));
			expect(modelChanges).toHaveLength(modelChangesBeforeReturn! + 1);
			const returnEntry = modelChanges.at(-1);
			expect(returnEntry).toMatchObject({
				model: back,
				role: EPHEMERAL_MODEL_CHANGE_ROLE,
				resolvedModelIsFallback: false,
				fallbackReturn: true,
			});
			expect(returnEntry?.fallback).toBeUndefined();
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
		const descriptor = Object.getOwnPropertyDescriptor(SessionMaintenance.prototype, "isCompacting")!;
		Object.defineProperty(SessionMaintenance.prototype, "isCompacting", {
			...descriptor,
			get() {
				return rewriting || descriptor.get!.call(this);
			},
		});
		rows.onCleanup(() => {
			Object.defineProperty(SessionMaintenance.prototype, "isCompacting", descriptor);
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
				"edit.modelVariants": { "claude-opus-5-5": "hashline", "gpt-6.2-sol": "replace" },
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

	it.each(["aborted", "capped", "requested model changed", "moved to a new session", "disposed"] as const)(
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
