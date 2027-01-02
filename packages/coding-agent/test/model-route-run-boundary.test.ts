/**
 * The route that serves each run of a session: chosen once, at the run's boundary, from the model that was asked for.
 * A run whose next turn belongs on another route ends at that turn's boundary, and the session goes on in a new run
 * that its hosts see as the same prompt.
 */
import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import {
	type AssistantMessage,
	Effort,
	type Message,
	type ModelUsageDepletionCause,
	type ModelUsageHealth,
	type ToolCall,
} from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry, type SelectorCooldownDetail } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { toWireEvent } from "@oh-my-pi/pi-coding-agent/session/loop-end-wire";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "./helpers/agent-session-setup";
import { writeLocalUrl } from "./helpers/agent-session-8";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import {
	account,
	bundled,
	errorStream,
	FLASH,
	GPT4O,
	HAIKU,
	lastAssistant,
	MINI,
	SONNET,
	sel,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
const HOUR = 60 * 60_000;
/** A failure that cools its model for ten minutes, past `retry.maxDelayMs`. */
const LONG_LIMIT = { throw: `rate limit exceeded retry-after-ms=${10 * 60_000}` };
const NO_RETRY = { "retry.maxRetries": 0 };
const FAIL_CLOSED = { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" };

/** Freezes `Date.now`; the result moves it on. */
function frozenClock(): (ms: number) => void {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return ms => {
		now += ms;
	};
}

/** A `step` tool that runs `onStep` with its call's name; `call(name)` is a model's call of it. */
function stepTool(onStep: (step: string) => void | Promise<void>) {
	const parameters = type({ step: "string" });
	const tool: AgentTool<typeof parameters> = {
		name: "step",
		label: "Step",
		description: "Does one step",
		parameters,
		async execute(_id, { step }) {
			await onStep(step);
			return { content: [{ type: "text", text: `did ${step}` }] };
		},
	};
	const call = (step: string): ToolCall => ({ type: "toolCall", id: step, name: "step", arguments: { step } });
	return {
		call,
		agent: { state: { tools: [tool] } },
		session: { toolRegistry: new Map([[tool.name, tool as AgentTool]]) },
	};
}

/** An extension runner with one `before_agent_start` handler; `onEvent` hears what its extensions are told. */
function runner(
	beforeAgentStart: () => Promise<void>,
	onEvent: (event: { type: string; willContinue?: boolean }) => void = () => {},
): ExtensionRunner {
	return {
		emitBeforeAgentStart: async () => {
			await beforeAgentStart();
		},
		emit: async (event: { type: string; willContinue?: boolean }) => onEvent(event),
		hasHandlers: () => false,
	} as unknown as ExtensionRunner;
}

const selected = (session: AgentSession) => session.requestedModel && sel(session.requestedModel);

/** Usage health by provider, as a state of one account or a whole reading; a provider not named is healthy. */
function stubUsage(read: (provider: string) => ModelUsageHealth["state"] | ModelUsageHealth): void {
	vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider => {
		const usage = read(provider);
		if (typeof usage !== "string") return usage;
		return { state: usage, accounts: usage === "healthy" ? [] : [account(1, usage)] };
	});
}
/** A reading in which each account is held by one of `causes`. */
const heldBy = (...causes: ModelUsageDepletionCause[]): ModelUsageHealth => ({
	state: "depleted",
	accounts: causes.map((depletedBy, index) => account(index + 1, "depleted", { depletedBy })),
});

describe("a return to the requested model inside a run", () => {
	/** SONNET fails once; MINI works through three steps, and SONNET's cooldown ends during the second. */
	function returningRun(extensionRunner?: ExtensionRunner) {
		const advance = frozenClock();
		const steps: string[] = [];
		const { call, ...tools } = stepTool(step => {
			steps.push(step);
			if (step === "two") advance(11 * 60_000);
		});
		const run = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			...tools,
			session: { ...tools.session, extensionRunner },
			respond: {
				[SONNET]: [LONG_LIMIT, { content: [call("three")] }, { content: ["done"] }],
				[MINI]: [{ content: [call("one")] }, { content: [call("two")] }],
			},
		});
		return { ...run, steps };
	}

	it("happens once, at the first turn after the cooldown, with the fallback's work in the context", async () => {
		const { session, requested, contexts, events, sessionManager, steps } = returningRun();
		await turn(session, "Work through the steps");

		expect(requested).toEqual([SONNET, MINI, MINI, SONNET, SONNET]);
		expect(steps).toEqual(["one", "two", "three"]);
		expect(contexts[3]!.messages.filter(message => message.role === "toolResult")).toHaveLength(2);
		expect(events("retry_fallback_applied")).toHaveLength(1);
		expect(session.servingModel).toMatchObject({ selector: SONNET, isFallback: false });
		const moves = sessionManager
			.getEntries()
			.filter(entry => entry.type === "model_change" && entry.role === "fallback");
		expect(moves).toMatchObject([
			{ model: MINI, resolvedModelIsFallback: true, fallback: { from: SONNET, trigger: "request-error" } },
			{ model: SONNET, fallbackReturn: true },
		]);
	});

	it("is one prompt to its hosts: one end, and pauses in between that yield nothing", async () => {
		const extensionEnds: unknown[] = [];
		const { session, requested } = returningRun(
			runner(
				async () => {},
				event => {
					if (event.type === "agent_end") extensionEnds.push(event.willContinue);
				},
			),
		);
		const ends: AgentSessionEvent[] = [];
		const frames: object[] = [];
		const results = new RpcPromptResults(session, frame => frames.push(frame));
		session.subscribe(event => {
			if (event.type === "agent_end" || event.type === "agent_pause") ends.push(event);
			results.observe(event);
		});
		const ticket = results.begin("prompt-1");
		const settled = session.prompt("Work through the steps").then(result => {
			results.settle(ticket);
			return { result, callsAtSettle: requested.length };
		});

		expect(await settled).toEqual({ result: true, callsAtSettle: 5 });
		await session.waitForIdle();
		expect(ends.map(event => event.type)).toEqual(["agent_pause", "agent_pause", "agent_end"]);
		expect(ends.map(event => toWireEvent(event))).toMatchObject([
			{ type: "agent_end", isTerminal: false, yielded: false },
			{ type: "agent_end", isTerminal: false, yielded: false },
			{ type: "agent_end", isTerminal: true, yielded: true },
		]);
		await vi.waitFor(() => expect(frames).toHaveLength(1));
		expect(frames).toMatchObject([{ type: "prompt_result", id: "prompt-1", status: "completed" }]);
		expect(extensionEnds).toEqual([true, true, undefined]);
		expect(lastAssistant(session).content).toMatchObject([{ type: "text", text: "done" }]);
	});

	it("gives a steer, a follow-up and a custom message queued during the fallback's work to the returned model once", async () => {
		const advance = frozenClock();
		const box: { session?: AgentSession } = {};
		const { call, ...tools } = stepTool(async () => {
			advance(11 * 60_000);
			await box.session!.steer("queued steer");
			await box.session!.followUp("queued follow-up");
			await box.session!.sendCustomMessage(
				{ customType: "note", content: "queued note", display: false },
				{ deliverAs: "steer" },
			);
		});
		const { session, requested, contexts } = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			...tools,
			agent: { ...tools.agent, convertToLlm },
			respond: { [SONNET]: [LONG_LIMIT], [MINI]: [{ content: [call("one")] }] },
		});
		box.session = session;
		await turn(session, "Work");
		expect(requested.slice(0, 3)).toEqual([SONNET, MINI, SONNET]);
		expect(new Set(requested.slice(2))).toEqual(new Set([SONNET]));
		const last = JSON.stringify(contexts.at(-1)!.messages);
		for (const text of ["queued steer", "queued follow-up", "queued note"]) {
			expect(last.split(text)).toHaveLength(2);
		}
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("needs a key: without one the fallback's run goes on, unbroken", async () => {
		const advance = frozenClock();
		let keyless = false;
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId, options) =>
			keyless && model.provider === "anthropic" ? Promise.resolve(undefined) : getApiKey(model, sessionId, options),
		);
		const { call, ...tools } = stepTool(() => {
			keyless = true;
			advance(HOUR);
		});
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			...tools,
			respond: { [SONNET]: [LONG_LIMIT], [MINI]: [{ content: [call("one")] }, { content: [call("two")] }] },
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI, MINI, MINI]);
		expect(events("agent_start")).toHaveLength(2);
	});

	it("that fails again goes back to the fallback, with the work done kept", async () => {
		const advance = frozenClock();
		const { call, ...tools } = stepTool(() => advance(11 * 60_000));
		const { session, requested, contexts, events } = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			...tools,
			respond: { [SONNET]: LONG_LIMIT, [MINI]: [{ content: [call("one")] }, { content: ["done"] }] },
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI, SONNET, MINI]);
		expect(JSON.stringify(contexts[3]!.messages)).toContain("did one");
		expect(events("retry_fallback_applied")).toHaveLength(2);
		expect(lastAssistant(session).content).toMatchObject([{ type: "text", text: "done" }]);
	});

	it("does not happen when the fallback that serves is picked while the return reads its key", async () => {
		const advance = frozenClock();
		let stepped = false;
		const { call, ...tools } = stepTool(() => {
			advance(HOUR);
			stepped = true;
		});
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			...tools,
			respond: { [SONNET]: [LONG_LIMIT], [MINI]: [{ content: [call("one")] }] },
		});
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
			if (stepped && sel(model) === SONNET) {
				stepped = false;
				await session.setModelTemporary(bundled(MINI));
			}
			return getApiKey(model, sessionId, options);
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI, MINI]);
		expect(events("agent_start")).toHaveLength(2);
	});

	it("waits for the next turn when a turn on the fallback fails, however long ago the cooldown ended", async () => {
		const advance = frozenClock();
		const { session, requested } = h.fallback({
			chains: [MINI, FLASH],
			settings: NO_RETRY,
			respond: (model, { attempt }) => {
				if (sel(model) === SONNET && attempt === 0) return LONG_LIMIT;
				if (sel(model) !== MINI || attempt === 0) return { content: ["ok"] };
				advance(HOUR);
				return { throw: "502 Bad Gateway" };
			},
		});
		await turn(session, "Fall back");
		await turn(session, "Fail on the fallback");
		expect(requested).toEqual([SONNET, MINI, MINI, FLASH]);
		await turn(session, "Return");
		expect(requested.slice(4)).toEqual([SONNET]);
	});

	it.each<{ until: string; picked: string | undefined; asked: string[] }>([
		{ until: "the next prompt", picked: undefined, asked: [MINI, SONNET, SONNET] },
		{ until: "a person picks a model", picked: GPT4O, asked: [MINI, SONNET, GPT4O] },
	])("does not send a model of OpenAI the content it refused with cyber_policy, until $until", async setup => {
		const box: { session?: AgentSession } = {};
		const { call, ...tools } = stepTool(async () => {
			if (setup.picked) await box.session!.setModel(bundled(setup.picked));
		});
		const refused = { throw: "This content was flagged for possible cybersecurity risk. (code=cyber_policy)" };
		const { session, requested } = h.fallback({
			model: MINI,
			chains: [SONNET],
			...tools,
			respond: {
				[MINI]: [refused, { content: ["ok"] }],
				[SONNET]: [{ content: [call("one")] }, { content: ["ok"] }],
			},
		});
		box.session = session;
		await turn(session, "Work");
		expect(requested).toEqual(setup.asked);
		await turn(session, "Go on");
		expect(requested.slice(setup.asked.length)).toEqual([setup.picked ?? MINI]);
	});

	it("does not happen past the session's cost cap", async () => {
		const advance = frozenClock();
		const box: { session?: AgentSession } = {};
		const { call, ...tools } = stepTool(() => {
			advance(HOUR);
			box.session!.costGate.record(1);
		});
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { ...NO_RETRY, "session.maxCost": 0.5 },
			...tools,
			respond: { [SONNET]: [LONG_LIMIT], [MINI]: [{ content: [call("one")] }] },
		});
		box.session = session;
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI]);
		expect(events("agent_start")).toHaveLength(2);
	});

	it("does not happen under retry.fallbackRevertPolicy never", async () => {
		const advance = frozenClock();
		const { call, ...tools } = stepTool(() => advance(HOUR));
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...NO_RETRY, "retry.fallbackRevertPolicy": "never" },
			...tools,
			respond: { [SONNET]: [LONG_LIMIT], [MINI]: [{ content: [call("one")] }] },
		});
		await turn(session, "Work through the steps");
		await turn(session, "And another prompt");
		expect(requested).toEqual([SONNET, MINI, MINI, MINI]);
		expect(selected(session)).toBe(SONNET);
	});
});

describe("a task whose run left its route goes on", () => {
	/** The fallback serves, and its one tool call outlasts the cooldown of the model asked for. */
	function leaving({
		fallback = MINI,
		first = [],
		tools = [],
		settings,
		onStep,
	}: {
		fallback?: string;
		/** The fallback's replies before that call. */
		first?: MockResponse[];
		tools?: AgentTool[];
		settings?: Record<string, unknown>;
		onStep?: (session: AgentSession) => void | Promise<void>;
	}) {
		const advance = frozenClock();
		const box: { session?: AgentSession } = {};
		const { call, agent, session } = stepTool(async () => {
			advance(HOUR);
			await onStep?.(box.session!);
		});
		for (const tool of tools) session.toolRegistry.set(tool.name, tool);
		const run = h.fallback({
			chains: [fallback],
			settings: { ...NO_RETRY, ...settings },
			agent: { state: { tools: [...agent.state.tools, ...tools] }, convertToLlm },
			session,
			respond: { [SONNET]: [LONG_LIMIT], [fallback]: [...first, { content: [call("one")] }] },
		});
		box.session = run.session;
		return run;
	}

	it.each([
		{ way: "the model asked for can serve again", next: SONNET },
		{ way: "another model is picked", next: FLASH },
	])("while a compaction is prepared in the background, when $way", async ({ next }) => {
		const summary = Promise.withResolvers<string>();
		vi.spyOn(compaction, "generateHandoffFromContext").mockImplementation(() => summary.promise);
		const { session, requested } = leaving({
			fallback: HAIKU,
			settings: {
				"compaction.enabled": true,
				"compaction.thresholdTokens": 150_000,
				"compaction.keepRecentTokens": 1,
				"compaction.asyncEnabled": true,
				"compaction.methodOrder": ["handoff"],
			},
			first: [{ content: ["Ready"], usage: { input: 143_000, output: 1000 } }],
			onStep: next === SONNET ? undefined : live => live.setModelTemporary(bundled(next)),
		});
		try {
			await turn(session, "Start");
			expect(session.compactionSpeculation).toBe("running");
			await turn(session, "Work");
			expect(requested).toEqual([SONNET, HAIKU, HAIKU, next]);
		} finally {
			summary.resolve("## Goal\nGo on");
		}
	});

	it("after an earlier run of the session yielded", async () => {
		const parameters = type({});
		const yieldTool: AgentTool<typeof parameters> = {
			name: "yield",
			label: "Yield",
			description: "Ends the task",
			parameters,
			execute: async () => ({ content: [{ type: "text", text: "yielded" }] }),
		};
		const { session, requested } = leaving({
			first: [{ content: [{ type: "toolCall", id: "yield-1", name: "yield", arguments: {} }] }],
			tools: [yieldTool as AgentTool],
		});
		await turn(session, "Start");
		expect(requested).toEqual([SONNET, MINI]);
		await session.followUp("One more thing");
		await session.waitForIdle();
		expect(requested).toEqual([SONNET, MINI, MINI, SONNET]);
	});

	it("when the maintenance after its end throws", async () => {
		const { session, requested } = leaving({
			onStep: live => {
				vi.spyOn(live.goalRuntime, "onAgentEnd").mockRejectedValueOnce(new Error("goal store down"));
			},
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI, SONNET]);
	});

	it.each([
		{ steered: false, queue: "nothing" },
		{ steered: true, queue: "a steer" },
	])("when the usage check would refuse the model it left, with $queue queued", async ({ steered }) => {
		let left = false;
		stubUsage(provider => (left && provider === "openai" ? "reserve" : "healthy"));
		const { session, requested, contexts } = leaving({
			settings: FAIL_CLOSED,
			onStep: async live => {
				left = true;
				if (steered) await live.steer("Mind the gap");
			},
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI, SONNET]);
		expect(JSON.stringify(contexts[2]!.messages).split("Mind the gap")).toHaveLength(steered ? 2 : 1);
	});

	it("when the move to the next route fails before its run starts", async () => {
		const { session, requested } = leaving({
			onStep: live => {
				live.agent.subscribe(event => {
					if (event.type !== "agent_end") return;
					vi.spyOn(live.settings, "getStorage").mockImplementationOnce(() => {
						throw new Error("settings store down");
					});
				});
			},
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI, SONNET]);
	});

	it("when a compaction comes before its next run starts", async () => {
		vi.spyOn(compaction, "compact").mockImplementation(async ({ firstKeptEntryId }) => ({
			summary: "## Goal\nGo on",
			firstKeptEntryId,
			tokensBefore: 100,
		}));
		let compacted: Promise<unknown> | undefined;
		let streaming: boolean | undefined;
		const { session, requested } = leaving({
			settings: { "compaction.keepRecentTokens": 1 },
			onStep: live => {
				live.subscribe(event => {
					if (event.type !== "agent_pause" || compacted) return;
					streaming = live.agent.state.isStreaming;
					compacted = live.compact().catch(error => error);
				});
			},
		});
		await turn(session, "Work");
		await compacted;
		await session.waitForIdle();
		expect(streaming).toBe(false);
		expect(requested).toEqual([SONNET, MINI, SONNET]);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it.each(["turn_end", "agent_pause"] as const)("but not after an abort at its %s", async at => {
		const { session, requested } = leaving({
			onStep: live => {
				const unsubscribe = live.subscribe(event => {
					if (event.type !== at) return;
					unsubscribe();
					void live.abort({ reason: USER_INTERRUPT_LABEL });
				});
			},
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI]);
		await turn(session, "Go on");
		expect(requested).toEqual([SONNET, MINI, SONNET]);
	});
});

describe("the requested model and the route that serves", () => {
	it("stay apart: a fallback serves, and the session still asks for the model it was given", async () => {
		const { session } = h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [LONG_LIMIT] } });
		await turn(session);
		expect([selected(session), sel(session.model!)]).toEqual([SONNET, MINI]);
	});

	it("a model picked during a run serves from its next turn on, in the same prompt", async () => {
		const box: { session?: AgentSession } = {};
		const { call, ...tools } = stepTool(async () => {
			await box.session!.setModelTemporary(bundled(GPT4O));
			expect(sel(box.session!.model!)).toBe(SONNET);
		});
		const { session, requested } = h.fallback({ ...tools, respond: { [SONNET]: [{ content: [call("one")] }] } });
		box.session = session;
		await turn(session);
		expect(requested).toEqual([SONNET, GPT4O]);
		expect([selected(session), sel(session.model!)]).toEqual([GPT4O, GPT4O]);
	});

	it("a queued message whose turn goes to the model picked meanwhile brings the approved plan once", async () => {
		const box: { session?: AgentSession } = {};
		const { call, ...tools } = stepTool(async () => {
			const session = box.session!;
			await session.setModelTemporary(bundled(GPT4O));
			writeLocalUrl(session.sessionManager, "local://plan.md", "APPROVED-PLAN");
			session.setPlanReferencePath("local://plan.md");
			await session.steer("queued steer");
		});
		const { session, requested, contexts } = h.fallback({
			...tools,
			agent: { ...tools.agent, convertToLlm },
			respond: { [SONNET]: [{ content: [call("one")] }] },
		});
		box.session = session;
		await turn(session);
		await turn(session, "Go on");
		expect(requested).toEqual([SONNET, GPT4O, GPT4O]);
		expect(contexts.map(context => JSON.stringify(context.messages).split("APPROVED-PLAN").length - 1)).toEqual([
			0, 1, 1,
		]);
	});

	it("picking a model that cools serves its chain, and no pick ends a cooldown", async () => {
		const { session, requested, events } = h.fallback({ chains: { [GPT4O]: [FLASH] } });
		h.registry.suppressSelector(GPT4O, Date.now() + HOUR, { cause: "error: overloaded" });
		await session.setModelTemporary(bundled(GPT4O));
		await turn(session);
		expect(requested).toEqual([FLASH]);
		expect(selected(session)).toBe(GPT4O);
		expect(events("retry_fallback_applied")).toMatchObject([
			{ from: GPT4O, to: FLASH, reason: expect.stringContaining("overloaded") },
		]);
	});

	it("a person's effort is the requested model's: a fallback fits it, and it stands after the return", async () => {
		const advance = frozenClock();
		const { session, agent, sessionManager } = h.fallback({
			chains: [`${HAIKU}:low`],
			settings: NO_RETRY,
			session: { thinkingLevel: Effort.High },
			respond: { [SONNET]: [LONG_LIMIT] },
		});
		await turn(session, "Fall back");
		expect([session.thinkingLevel, agent.state.thinkingLevel]).toEqual([Effort.High, Effort.Low]);
		session.setThinkingLevel(Effort.Medium);
		expect(agent.state.thinkingLevel).toBe(Effort.Low);
		// The transcript restores the person's level, whichever move is newest.
		expect(sessionManager.buildSessionContext().thinkingLevel).toBe("medium");
		advance(HOUR);
		await turn(session, "Return");
		expect([sel(session.model!), session.thinkingLevel, agent.state.thinkingLevel]).toEqual([
			SONNET,
			Effort.Medium,
			Effort.Medium,
		]);
	});

	it("a resume asks for the model and effort a person chose, whatever served last", async () => {
		const sessionManager = SessionManager.inMemory();
		const { session } = h.fallback({
			chains: [`${HAIKU}:low`],
			settings: NO_RETRY,
			session: { sessionManager },
			respond: { [SONNET]: [LONG_LIMIT] },
		});
		await session.setModel(bundled(SONNET));
		session.setThinkingLevel(Effort.High);
		await turn(session, "Fall back");
		expect(sel(session.model!)).toBe(HAIKU);
		const restored = sessionManager.buildSessionContext();
		expect([restored.models.default, restored.thinkingLevel]).toEqual([SONNET, Effort.High]);
	});

	it("a prompt goes to the model picked while its route was chosen", async () => {
		const { session, requested } = h.fallback({ chains: { [SONNET]: [MINI], [GPT4O]: [FLASH] } });
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let runs = 0;
		session.agent.subscribe(event => {
			if (event.type === "agent_start") runs++;
		});
		vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
			if (sel(model) === SONNET && session.isStreaming && runs === 0) {
				reading.resolve();
				await release.promise;
			}
			return getApiKey(model, sessionId, options);
		});
		const prompted = session.prompt("Continue");
		await reading.promise;
		await session.setModelTemporary(bundled(GPT4O));
		release.resolve();
		await prompted;
		await session.waitForIdle();
		expect(requested).toEqual([GPT4O]);
	});

	it("a session switch restores the model picked for the transcript it opens, and its cooldowns", async () => {
		const dir = h.tempDir.join("switch");
		const other = SessionManager.create(dir, dir);
		const first = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			session: { sessionManager: other },
			respond: { [SONNET]: [LONG_LIMIT] },
		});
		await first.session.setModel(bundled(GPT4O));
		await first.session.setModelTemporary(bundled(SONNET));
		await turn(first.session);
		await other.flush();
		const file = other.getSessionFile()!;
		await first.session.dispose();
		h.registry.clearSuppressedSelectors();

		const { session, requested } = h.fallback({
			model: FLASH,
			chains: { [SONNET]: [MINI] },
			session: { sessionManager: SessionManager.create(dir, dir) },
		});
		expect(await session.switchSession(file)).toBe(true);
		await turn(session);
		expect(requested).toEqual([MINI]);
		expect(selected(session)).toBe(SONNET);
	});

	it("a model over the session's effort cap is passed over, and the transcript names each", async () => {
		const floor = "openrouter/deepseek/deepseek-v4-pro";
		const { session, requested, sessionManager } = h.fallback({
			model: floor,
			chains: [MINI],
			session: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
		});
		await turn(session);
		expect(requested).toEqual([MINI]);
		expect(selected(session)).toBe(floor);
		expect(sessionManager.getEntries().filter(entry => entry.type === "model_change")).toMatchObject([
			{ model: MINI, fallback: { trigger: "effort-cap", reason: expect.stringContaining("effort cap low") } },
		]);
	});

	it("a session started on a fallback returns to the model asked for within its effort cap", async () => {
		const { session, agent, requested } = h.fallback({
			model: HAIKU,
			roles: { default: `${SONNET}:high` },
			chains: [HAIKU],
			session: {
				thinkingLevel: Effort.Low,
				thinkingLevelCeiling: Effort.Low,
				initialRetryFallback: {
					role: "default",
					originalSelector: `${SONNET}:high`,
					originalThinkingLevel: Effort.High,
				},
			},
		});
		await turn(session);
		expect(requested).toEqual([SONNET]);
		expect([session.thinkingLevel, agent.state.thinkingLevel]).toEqual([Effort.Low, Effort.Low]);
	});

	it("a model a host writes to the agent itself is the one the session asks for", async () => {
		const advance = frozenClock();
		const { session, agent, requested } = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			respond: { [SONNET]: [LONG_LIMIT] },
		});
		await turn(session, "Fall back");
		agent.setModel(bundled(GPT4O));
		expect(selected(session)).toBe(GPT4O);
		advance(HOUR);
		await turn(session, "Go on");
		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(session.servingModel).toMatchObject({ selector: GPT4O, isFallback: false });
	});

	it.each(["", "Running now"])(
		"a retry runs the aborted tool again on a fallback that reads the history another way, after the text %p",
		async text => {
			const GPT = "openai/gpt-5.4";
			const gpt = bundled(GPT);
			const reply = (content: AssistantMessage["content"], rest: Partial<AssistantMessage> = {}) =>
				assistantMessage(content, { api: gpt.api, provider: gpt.provider, model: gpt.id, ...rest });
			const user = (content: string): Message => ({ role: "user", content, timestamp: Date.now() });
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(user("Old history"));
			const kept = sessionManager.appendMessage(reply([{ type: "text", text: "Old reply" }]));
			const item = { type: "compaction", encrypted_content: "native" };
			sessionManager.appendCompaction("Native compaction", "compact", kept, 25_000, {
				method: "remote",
				preserveData: {
					openaiRemoteCompaction: { provider: gpt.provider, replacementHistory: [item], compactionItem: item },
				},
			});
			const history = sessionManager.buildSessionContext({ model: gpt }).messages;
			let ran = 0;
			const {
				call,
				agent,
				session: tools,
			} = stepTool(() => {
				ran++;
			});
			const aborted: Message[] = [
				user("Do one step"),
				reply([...(text ? [{ type: "text" as const, text }] : []), call("one")], { stopReason: "toolUse" }),
				{
					role: "toolResult",
					toolCallId: "one",
					toolName: "step",
					content: [{ type: "text", text: "Execution interrupted" }],
					isError: true,
					details: { __synthetic: true, executed: false },
					timestamp: Date.now(),
				},
				reply([{ type: "text", text: "" }], { stopReason: "aborted", errorMessage: "Interrupted by user" }),
			];
			for (const message of aborted) sessionManager.appendMessage(message);
			const { session, requested } = h.fallback({
				model: GPT,
				chains: [SONNET],
				agent: { state: { ...agent.state, messages: [...history, ...aborted] }, convertToLlm },
				session: { ...tools, sessionManager },
			});
			h.registry.suppressSelector(GPT, Date.now() + HOUR);
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			expect(ran).toBe(1);
			expect(requested).toEqual([SONNET]);
			expect(session.messages.filter(message => message.role === "toolResult")).toHaveLength(1);
		},
	);
});

describe("a session with no model that can serve now", () => {
	it("waits for the soonest cooldown within retry.maxDelayMs, then sends", async () => {
		mockSchedulerWaitWithClock();
		const { session, requested, events } = h.fallback({ chains: [MINI] });
		const started = Date.now();
		h.registry.suppressSelector(SONNET, started + HOUR, { cause: "error: overloaded" });
		h.registry.suppressSelector(MINI, started + 60_000, { cause: "error: overloaded" });
		await turn(session);
		expect(Date.now() - started).toBeGreaterThanOrEqual(60_000);
		expect(requested).toEqual([MINI]);
		expect(events("agent_end")).toHaveLength(1);
	});

	it("an abort ends the wait with no request", async () => {
		const { session, requested, events } = h.fallback();
		h.registry.suppressSelector(SONNET, Date.now() + 60_000);
		const prompted = session.prompt("Continue");
		await vi.waitFor(() => expect(events("agent_start")).toHaveLength(1));
		await session.abort();
		await prompted;
		expect(requested).toEqual([]);
	});

	it("past the bound, ends with the stop model_cooldown and its time, sending nothing", async () => {
		const { session, requested, events } = h.fallback({ chains: [MINI], settings: { "retry.maxDelayMs": 1000 } });
		const frames: object[] = [];
		const results = new RpcPromptResults(session, frame => frames.push(frame));
		session.subscribe(event => results.observe(event));
		const retryAtMs = Date.now() + 5000;
		h.registry.suppressSelector(SONNET, retryAtMs + HOUR, { cause: "error: overloaded" });
		h.registry.suppressSelector(MINI, retryAtMs, { cause: "error: overloaded" });
		const ticket = results.begin("prompt-1");
		await turn(session);
		results.settle(ticket);

		expect(requested).toEqual([]);
		expect(events("agent_end").map(event => event.stop)).toMatchObject([
			{ code: "model_cooldown", retryable: true, route: MINI, retryAtMs },
		]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining(MINI),
		});
		await vi.waitFor(() => expect(frames).toHaveLength(1));
		expect(frames).toMatchObject([
			{ status: "error", error: { code: "model_cooldown", retryable: true, route: MINI, retryAtMs } },
		]);
	});
});

describe("a run in flight whose route another session cools", () => {
	const TEN_MINUTES = 10 * 60_000;

	function cool(selector: string, ms: number, detail?: SelectorCooldownDetail): number {
		return h.registry.suppressSelector(selector, Date.now() + ms, { cause: "rate limit", ...detail }).untilMs;
	}

	/** Two tool turns on SONNET, then its answer; `during` runs inside the first tool. */
	function working(chains: readonly string[], during: () => void) {
		const steps: string[] = [];
		const { call, ...tools } = stepTool(step => {
			steps.push(step);
			if (step === "one") during();
		});
		const run = h.fallback({
			chains,
			...tools,
			respond: { [SONNET]: [{ content: [call("one")] }, { content: [call("two")] }, { content: ["done"] }] },
		});
		return { ...run, steps };
	}

	it.each([
		{ state: "a stated end and no other model", chains: [], detail: {} },
		{ state: "a stated end and fallbacks that cool as well", chains: [MINI, GPT4O], detail: {} },
		{ state: "a guess and a fallback that cools on one too", chains: [MINI], detail: { estimated: true } as const },
	])("sends nothing more to it past the bound, with $state", async ({ chains, detail }) => {
		let untilMs = 0;
		const { session, requested, events, steps } = working(chains, () => {
			untilMs = cool(SONNET, TEN_MINUTES, detail);
			for (const fallback of chains) cool(fallback, 2 * TEN_MINUTES, detail);
		});
		await turn(session, "Work");

		expect(requested).toEqual([SONNET]);
		expect(steps).toEqual(["one"]);
		expect(events("agent_end").map(event => event.stop)).toMatchObject([
			{ code: "model_cooldown", retryable: true, route: SONNET, retryAtMs: untilMs },
		]);
		const { errorMessage } = lastAssistant(session);
		expect(errorMessage).toContain(SONNET);
		expect(errorMessage).toContain(new Date(untilMs).toISOString());
		expect(JSON.stringify(session.messages)).toContain("did one");
	});

	it("waits within the bound, then goes on by itself with the tool results it has", async () => {
		mockSchedulerWaitWithClock();
		let untilMs = 0;
		const sentAt: number[] = [];
		const { session, requested, contexts, events, steps } = working([], () => {
			untilMs = cool(SONNET, 60_000);
		});
		session.agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") sentAt.push(Date.now());
		});
		await turn(session, "Work");

		expect(requested).toEqual([SONNET, SONNET, SONNET]);
		expect(sentAt[1]).toBeGreaterThanOrEqual(untilMs);
		expect(steps).toEqual(["one", "two"]);
		expect(contexts[1]!.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(events("agent_end")).toHaveLength(1);
		expect(lastAssistant(session).content).toMatchObject([{ type: "text", text: "done" }]);
	});

	it.each([
		{ state: "a stated end moves it to a fallback that can serve", chains: [MINI], detail: {}, next: [MINI] },
		{
			state: "a guess holds it not without another model",
			chains: [],
			detail: { estimated: true } as const,
			next: [SONNET, SONNET],
		},
		{
			state: "a cooldown only walks read holds it not, whatever its chain",
			chains: [MINI],
			detail: { walkOnly: true } as const,
			next: [SONNET, SONNET],
		},
	])("$state", async ({ chains, detail, next }) => {
		const { session, requested } = working(chains, () => cool(SONNET, TEN_MINUTES, detail));
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, ...next]);
	});
});

describe("the record of cooling models", () => {
	it("is shared: a session passes over a model another session of the process just cooled", async () => {
		const first = h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [LONG_LIMIT] } });
		await turn(first.session);
		const second = h.fallback({ chains: [MINI] });
		await turn(second.session);
		expect(second.requested).toEqual([MINI]);
	});

	it("a model that refused cools for five minutes after its last refusal, and not while it is asked again", async () => {
		const advance = frozenClock();
		const other = h.fallback({ chains: [MINI] });
		let othersDuringRepeats = 0;
		const refusal: MockResponse = {
			content: [],
			stopReason: "error",
			stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
			errorMessage: "Refusal (cyber): Declined.",
		};
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			respond: model => {
				if (sel(model) !== SONNET) return { content: ["answered"] };
				advance(60_000);
				return refusal;
			},
		});
		session.subscribe(event => {
			if (event.type === "auto_retry_start" && requested.at(-1) === SONNET && requested.length < 3) {
				othersDuringRepeats++;
				expect(h.registry.selectorSuppression(SONNET)).toBeUndefined();
			}
		});
		const first = Date.now();
		await turn(session);

		expect(requested).toEqual([SONNET, SONNET, SONNET, MINI]);
		expect(othersDuringRepeats).toBe(2);
		expect(events("auto_retry_start").map(event => event.delayMs)).toEqual([0, 0, 0]);
		expect(h.registry.selectorSuppression(SONNET)?.untilMs).toBe(first + 3 * 60_000 + 5 * 60_000);
		await turn(other.session);
		advance(5 * 60_000);
		await turn(other.session);
		expect(other.requested).toEqual([MINI, SONNET]);
	});

	const OUTAGE = "502 Bad Gateway";
	const SPENT = "429 quota exceeded for this account";

	it.each([
		{ failure: OUTAGE, first: "that moved to its fallback", chains: [MINI] },
		{ failure: OUTAGE, first: "with no other model", chains: undefined },
		{ failure: SPENT, first: "that moved to its fallback", chains: [MINI] },
		{ failure: SPENT, first: "with no other model", chains: undefined },
		{ failure: "402 Insufficient balance", first: "that moved to its fallback", chains: [MINI] },
	])(
		"a guessed end holds no session without another model, after $failure in a session $first",
		async ({ failure, chains }) => {
			const waits = vi.spyOn(scheduler, "wait");
			const first = h.fallback({ chains, settings: NO_RETRY, respond: { [SONNET]: [{ throw: failure }] } });
			await turn(first.session);
			expect(h.registry.selectorSuppression(SONNET)).toMatchObject({ estimated: true });

			const alone = h.fallback();
			await turn(alone.session);
			expect(alone.requested).toEqual([SONNET]);
			const steered = h.fallback({ chains: [MINI] });
			await turn(steered.session);
			expect(steered.requested).toEqual([MINI]);
			if (!chains) {
				await turn(first.session);
				expect(first.requested).toEqual([SONNET, SONNET]);
			}
			expect(waits.mock.calls.filter(([delay]) => (delay ?? 0) >= 1000)).toEqual([]);
		},
	);

	/** From here on `selector` has no key, though its provider still counts as configured. */
	function loseKey(selector: string): void {
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, sessionId, options) =>
			sel(model) === selector ? undefined : getApiKey(model, sessionId, options),
		);
	}

	it("a guessed end holds no session whose only other model has no key, and shows no move to that model", async () => {
		await turn(
			h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [{ throw: OUTAGE }] } }).session,
		);
		loseKey(MINI);
		const { session, requested, sessionManager, events } = h.fallback({ chains: [MINI] });
		await turn(session);
		expect(requested).toEqual([SONNET]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(sessionManager.getEntries().filter(entry => entry.type === "model_change")).toEqual([]);
	});

	it("a guessed end holds no session that loses the key of the fallback it serves on", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			respond: { [SONNET]: [{ throw: OUTAGE }] },
		});
		await turn(session);
		loseKey(MINI);
		await turn(session, "Again");
		expect(requested).toEqual([SONNET, MINI, SONNET]);
	});

	it.each([LONG_LIMIT.throw, `${SPENT} retry-after-ms=${10 * 60_000}`])(
		"an end the provider stated holds a session without another model too: %s",
		async failure => {
			const first = h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [{ throw: failure }] } });
			await turn(first.session);
			const { session, requested, events } = h.fallback();
			await turn(session);
			expect(requested).toEqual([]);
			expect(events("agent_end")).toMatchObject([{ stop: { code: "model_cooldown", route: SONNET } }]);
		},
	);

	describe.each(["the session that failed", "a second session"])("without another model, %s", asker => {
		/** The next prompt after SONNET failed with `failure`; `untilMs` is the end of its cooldown. */
		async function askAgain(failure: string) {
			const first = h.fallback({ settings: NO_RETRY, respond: { [SONNET]: [{ throw: failure }] } });
			await turn(first.session);
			const { untilMs } = h.registry.selectorSuppression(SONNET)!;
			const run = asker === "a second session" ? h.fallback() : first;
			run.requested.length = 0;
			mockSchedulerWaitWithClock();
			const askedAt = Date.now();
			await turn(run.session, "Next");
			return { requested: run.requested, stop: run.events("agent_end").at(-1)?.stop, untilMs, askedAt };
		}

		it.each(["429 Too Many Requests", "503 Service overloaded"])(
			"waits for an end the provider stated, then sends: %s",
			async failure => {
				const { requested, stop, untilMs } = await askAgain(`${failure} retry-after-ms=60000`);
				expect(requested).toEqual([SONNET]);
				expect(stop).toBeUndefined();
				expect(Date.now()).toBeGreaterThanOrEqual(untilMs);
			},
		);

		it.each(["429 Too Many Requests", "503 Service overloaded"])(
			"sends nothing before a stated end past retry.maxDelayMs, and names it: %s",
			async failure => {
				const { requested, stop, untilMs } = await askAgain(`${failure} retry-after-ms=${10 * 60_000}`);
				expect(requested).toEqual([]);
				expect(stop).toMatchObject({
					code: "model_cooldown",
					retryable: true,
					route: SONNET,
					retryAtMs: untilMs,
				});
			},
		);

		it("sends at once after a usage limit, whose account can be free sooner", async () => {
			const { requested, askedAt } = await askAgain(`${SPENT} retry-after-ms=${10 * 60_000}`);
			expect(requested).toEqual([SONNET]);
			expect(Date.now() - askedAt).toBeLessThan(1000);
		});
	});

	it.each(["429 Too Many Requests", SPENT])(
		"an end the provider stated holds the session that failed when no model of its chain can serve: %s",
		async failure => {
			const { session, requested, events } = h.fallback({
				chains: [MINI],
				settings: NO_RETRY,
				respond: { [SONNET]: [{ throw: `${failure} retry-after-ms=${10 * 60_000}` }] },
			});
			loseKey(MINI);
			await turn(session);
			await turn(session, "Next");
			expect(requested).toEqual([SONNET]);
			expect(events("agent_end").at(-1)?.stop).toMatchObject({ code: "model_cooldown", route: SONNET });
		},
	);

	/** The ends of the cooldowns a session wrote to its transcript. */
	const recordedEnds = (sessionManager: SessionManager) =>
		sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType === "model-cooldown" && isRecord(entry.data)
					? [entry.data.untilMs]
					: [],
			);

	it("an end is a whole millisecond, also when the backoff is not", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.12345678);
		const OVERLOADED = { throw: "503 Service overloaded" };
		const { session, sessionManager, events } = h.fallback({
			chains: [MINI],
			settings: { ...NO_RETRY, "retry.maxDelayMs": 1000 },
			respond: { [SONNET]: [OVERLOADED], [MINI]: [OVERLOADED] },
		});
		await turn(session);
		await turn(session, "Again");
		const ends = [events("agent_end").at(-1)?.stop?.retryAtMs, ...recordedEnds(sessionManager)];
		expect(ends).toHaveLength(3);
		expect(ends.filter(end => !Number.isInteger(end))).toEqual([]);
	});

	it("an end past what a date can hold is the last date, and the session it stops keeps the prompt", async () => {
		const failure = { throw: "rate limit exceeded retry-after-ms=9000000000000000" };
		const first = h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [failure] } });
		await turn(first.session);
		const { session, events } = h.fallback();
		await turn(session, "Keep this");
		expect(recordedEnds(first.sessionManager)).toEqual([8.64e15]);
		expect(events("agent_end").map(event => event.stop?.retryAtMs)).toEqual([8.64e15]);
		expect(JSON.stringify(session.messages)).toContain("Keep this");
	});

	it("outlives the process in the transcript, for a session that resumes it", async () => {
		const sessionManager = SessionManager.inMemory();
		const first = h.fallback({
			chains: [MINI],
			settings: NO_RETRY,
			session: { sessionManager },
			respond: { [SONNET]: [LONG_LIMIT] },
		});
		await turn(first.session);
		h.registry = new ModelRegistry(h.authStorage, h.tempDir.join("models.yml"));
		const resumed = h.fallback({ chains: [MINI], session: { sessionManager } });
		await turn(resumed.session);
		expect(resumed.requested).toEqual([MINI]);
	});

	it("takes a failure an extension reports: the next run goes to the fallback, and the transcript keeps the end", async () => {
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = new ExtensionRunner([], new ExtensionRuntime(), "/", sessionManager, h.registry);
		const { session, requested } = h.fallback({ chains: [MINI], session: { sessionManager, extensionRunner } });
		const { models } = extensionRunner.createContext();
		expect(models.cooldownUntil(bundled(SONNET))).toBeUndefined();
		const untilMs = Date.now() + HOUR;
		expect(models.recordFailure(bundled(SONNET), { reason: "reply filtered", untilMs })).toBe(untilMs);
		expect(models.cooldownUntil(bundled(SONNET))).toBe(untilMs);
		await turn(session);
		expect(requested).toEqual([MINI]);
		expect(sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({
				customType: "model-cooldown",
				data: { route: SONNET, untilMs, cause: "reported by an extension" },
			}),
		);
	});

	it("tells other sessions the kind of failure, and the provider's text only the one whose request failed", async () => {
		const PRIVATE = "text of the failed request";
		const failure = { throw: `503 overloaded: ${PRIVATE} retry-after-ms=${10 * 60_000}` };
		const first = h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [failure] } });
		await turn(first.session);
		expect(JSON.stringify(first.events("retry_fallback_applied"))).toContain(PRIVATE);
		expect(JSON.stringify(first.sessionManager.getEntries())).toContain(PRIVATE);

		const frames: object[] = [];
		for (const chains of [undefined, [MINI]]) {
			const other = h.fallback({ chains });
			const results = new RpcPromptResults(other.session, frame => frames.push(frame));
			other.session.subscribe(event => {
				frames.push(event);
				results.observe(event);
			});
			const ticket = results.begin("prompt");
			await turn(other.session);
			results.settle(ticket);
			frames.push(...other.sessionManager.getEntries());
		}
		const seen = JSON.stringify(frames);
		expect(seen).not.toContain(PRIVATE);
		expect(seen).toContain(`${SONNET} (overloaded)`);
		expect(seen).toContain(`${SONNET} cools (overloaded)`);
	});

	it("a provider's text in the transcript of an older build stays out of the record", () => {
		const sessionManager = SessionManager.inMemory();
		const untilMs = Date.now() + HOUR;
		sessionManager.appendCustomEntry("model-cooldown", { route: SONNET, untilMs, cause: "error: 503 some text" });
		h.fallback({ session: { sessionManager } });
		expect(h.registry.selectorSuppression(SONNET)).toEqual({ untilMs, cause: undefined });
	});

	it("keeps the longer of two deadlines", () => {
		const later = Date.now() + HOUR;
		h.registry.suppressSelector(SONNET, later, { cause: "usage: weekly limit" });
		h.registry.suppressSelector(SONNET, Date.now() + 1000, { cause: "error: overloaded" });
		expect(h.registry.selectorSuppression(SONNET)).toMatchObject({ untilMs: later, cause: "usage: weekly limit" });
	});
});

describe("a rate limit and a context past retry.rateLimitFallbackMaxContextTokens", () => {
	const settings = {
		"retry.rateLimitWalksChain": true,
		"retry.rateLimitFallbackMaxContextTokens": 10_000,
		"retry.maxDelayMs": 1000,
		"retry.maxRetries": 1,
		"retry.baseDelayMs": 1,
	};
	const BIG = "word ".repeat(40_000);
	const SMALL = "hello";
	const LONG_MS = 10 * 60_000;
	/** Per-minute rate limits as Anthropic sends them: HTTP 429, no usage limit, with a stated wait. */
	const limits = async (waitMs: number) => {
		const failure = await AIError.finalize(
			Object.assign(
				new Error(
					`429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization's rate limit of 10,000,000 input tokens per minute."}} retry-after-ms=${waitMs}`,
				),
				{ status: 429 },
			),
			{ api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5" },
		);
		return () =>
			errorStream(bundled(SONNET), {
				errorMessage: failure.message,
				errorStatus: failure.status,
				errorId: failure.id,
			});
	};
	/** One prompt of a session whose SONNET answers only with rate limits. */
	const limited = async (waitMs: number, text: string) => {
		const limit = await limits(waitMs);
		const run = h.fallback({
			chains: [MINI],
			settings,
			respond: model => (sel(model) === SONNET ? limit() : { content: ["ok"] }),
		});
		await turn(run.session, text);
		return run;
	};
	/** Another session of the process meets the rate limit, and moves: its own context is small. */
	const anotherSession = async () => {
		expect((await limited(LONG_MS, SMALL)).requested).toEqual([SONNET, MINI]);
	};

	it.each([
		{ wait: "long", ms: LONG_MS, big: [SONNET] as string[] },
		{ wait: "short", ms: 20, big: [SONNET, SONNET] as string[] },
	])("of its own, with a $wait wait, moves a small session and no big one", async ({ ms, big }) => {
		expect((await limited(ms, BIG)).requested).toEqual(big);
		h.registry.clearSuppressedSelectors();
		expect((await limited(ms, SMALL)).requested).toEqual([SONNET, MINI]);
	});

	it.each([
		{ size: "big", text: BIG },
		{ size: "small", text: SMALL },
	])("of another session, before the next prompt, moves a $size one", async ({ text }) => {
		const { session, requested } = h.fallback({ chains: [MINI], settings });
		await turn(session, text);
		await anotherSession();
		await turn(session, "Go on");
		expect(requested).toEqual([SONNET, MINI]);
	});

	it("moves a big session for a server error", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings,
			respond: { [SONNET]: [{ throw: `503 overloaded retry-after-ms=${LONG_MS}` }] },
		});
		await turn(session, BIG);
		expect(requested.at(-1)).toBe(MINI);
	});
});

describe("the usage check of a run", () => {
	const starts: Array<{ name: string; start: (session: AgentSession) => Promise<unknown> }> = [
		{ name: "a prompt", start: session => session.prompt("Continue") },
		{
			name: "a triggered custom message",
			start: session =>
				session.sendCustomMessage(
					{ customType: "wake", content: "Continue", display: true, attribution: "user" },
					{ triggerTurn: true },
				),
		},
	];

	it.each(starts)("$name is judged on the model its before_agent_start handler left", async ({ start }) => {
		stubUsage(provider => (provider === "anthropic" ? "reserve" : "healthy"));
		const box: { session?: AgentSession } = {};
		const run = h.fallback({
			settings: FAIL_CLOSED,
			session: { extensionRunner: runner(() => box.session!.setModelTemporary(bundled(GPT4O)).then(() => {})) },
		});
		box.session = run.session;
		await start(run.session);
		await run.session.waitForIdle();
		expect(run.requested).toEqual([GPT4O]);
	});

	it.each(starts)("$name is refused when the handler moved it to a model at its reserve", async ({ name, start }) => {
		stubUsage(provider => (provider === "openai" ? "reserve" : "healthy"));
		const box: { session?: AgentSession } = {};
		const run = h.fallback({
			settings: FAIL_CLOSED,
			session: { extensionRunner: runner(() => box.session!.setModelTemporary(bundled(GPT4O)).then(() => {})) },
		});
		box.session = run.session;
		// The turn's run ends with the usage check's `no_route` stop before any request, and the model-router notice
		// gives its reason (the deployed release's prompt-run-admission rows, 0f5a4af0). A prompt resolves; a send that
		// asked for the turn rejects with that stop (0f5a4af0 prompt-run-admission.test.ts:443, from ff99dfd905).
		const settled = await start(run.session).then(
			() => undefined,
			(error: unknown) => error,
		);
		await run.session.waitForIdle();
		expect(run.requested).toEqual([]);
		const stop = run.events("agent_end").at(-1)?.stop;
		expect(stop).toMatchObject({ code: "no_route", retryable: false, route: selected(run.session) });
		expect(stop?.reason).toContain(`Usage preflight blocked: reserve reached for ${GPT4O}`);
		if (name === "a prompt") expect(settled).toBeUndefined();
		else expect(settled).toMatchObject({ stop });
		expect(run.events("notice").filter(notice => notice.source === "model-router")).toEqual([
			expect.objectContaining({ level: "error", message: stop?.reason }),
		]);
	});

	it("a prompt whose model is spent runs its start handlers once, on that model, and goes to the fallback", async () => {
		stubUsage(provider => (provider === "anthropic" ? "depleted" : "healthy"));
		const box: { session?: AgentSession } = {};
		const preparedOn: string[] = [];
		const run = h.fallback({
			chains: [MINI],
			settings: { "retry.usageAwareFallback": true },
			session: { extensionRunner: runner(async () => void preparedOn.push(sel(box.session!.model!))) },
		});
		box.session = run.session;
		await turn(run.session);
		expect(preparedOn).toEqual([SONNET]);
		expect(run.requested).toEqual([MINI]);
	});

	it("a return waits until the requested model's usage is no longer spent", async () => {
		const advance = frozenClock();
		let spent = false;
		stubUsage(provider => (spent && provider === "anthropic" ? "depleted" : "healthy"));
		const { call, ...tools } = stepTool(step => {
			advance(HOUR);
			spent = step === "one";
		});
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...NO_RETRY, "retry.usageAwareFallback": true },
			...tools,
			respond: { [SONNET]: [LONG_LIMIT], [MINI]: [{ content: [call("one")] }, { content: [call("two")] }] },
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI, MINI, SONNET]);
	});

	it.each([
		{ usage: "has spent the usage of every account", read: heldBy("usage", "usage"), serves: false },
		{ usage: "is held by an account policy", read: heldBy("account-policy"), serves: true },
		{ usage: "is held by a rejected login", read: heldBy("auth"), serves: true },
		{ usage: "has one account left", read: heldBy("usage", "auth"), serves: true },
		{ usage: "lists no account", read: heldBy(), serves: true },
	])("a last fallback that $usage serves: $serves", async ({ read, serves }) => {
		stubUsage(provider => (provider === "openai" ? read : "healthy"));
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...NO_RETRY, "retry.usageAwareFallback": true },
			respond: { [SONNET]: [LONG_LIMIT] },
		});
		await turn(session, "Work");
		expect(requested).toEqual(serves ? [SONNET, MINI] : [SONNET]);
	});

	it.each<{ usage: string; read: ModelUsageHealth | "reserve"; fallback: string; server: string | undefined }>([
		{ usage: "at its reserve", read: "reserve", fallback: "can serve", server: MINI },
		{ usage: "at its reserve", read: "reserve", fallback: "cools", server: SONNET },
		{ usage: "held by a rejected login", read: heldBy("auth"), fallback: "can serve", server: MINI },
		{ usage: "held by a rejected login", read: heldBy("auth"), fallback: "cools", server: SONNET },
		{ usage: "without usage left", read: heldBy("usage"), fallback: "cools", server: undefined },
	])("a return to a model $usage while the fallback $fallback goes to $server", async ({ read, fallback, server }) => {
		const advance = frozenClock();
		let usage: ModelUsageHealth | "healthy" | "reserve" = "healthy";
		stubUsage(provider => (provider === "anthropic" ? usage : "healthy"));
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...NO_RETRY, "retry.usageAwareFallback": true },
			respond: { [SONNET]: [LONG_LIMIT] },
		});
		await turn(session, "Work");
		expect(requested.splice(0)).toEqual([SONNET, MINI]);

		advance(HOUR);
		usage = read;
		if (fallback === "cools") h.registry.suppressSelector(MINI, Date.now() + HOUR, { cause: "overloaded" });
		await turn(session, "Go on");
		expect(requested.at(0)).toBe(server);
	});

	it("a model that spends its usage during a run gives the next turn to its fallback", async () => {
		let spent = false;
		stubUsage(provider => (spent && provider === "anthropic" ? "depleted" : "healthy"));
		const { call, ...tools } = stepTool(() => {
			spent = true;
		});
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...NO_RETRY, "retry.usageAwareFallback": true },
			...tools,
			respond: { [SONNET]: [{ content: [call("one")] }] },
		});
		await turn(session, "Work");
		expect(requested).toEqual([SONNET, MINI]);
	});

	it.each([
		{ policy: "fail-closed", requests: [SONNET] as string[] },
		{ policy: "auto", requests: [SONNET, FLASH] as string[] },
	])("a model picked during a run is judged before it serves, under $policy", async ({ policy, requests }) => {
		stubUsage(provider => (provider === "openai" ? "reserve" : "healthy"));
		const box: { session?: AgentSession } = {};
		const { call, ...tools } = stepTool(() => box.session!.setModelTemporary(bundled(MINI)));
		const { session, requested } = h.fallback({
			roles: { default: SONNET },
			settings: {
				...NO_RETRY,
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": policy,
				"retry.fallbackChains": { [MINI]: [FLASH] },
			},
			...tools,
			respond: { [SONNET]: [{ content: [call("one")] }] },
		});
		box.session = session;
		await turn(session, "Work");
		expect(requested).toEqual(requests);
		expect(lastAssistant(session).stopReason).toBe(policy === "auto" ? "stop" : "error");
	});

	it("a refused prompt's run records the context it took for its turn once, and the next request carries it once", async () => {
		let state: ModelUsageHealth["state"] = "reserve";
		stubUsage(() => state);
		const { session, contexts, sessionManager } = h.fallback({
			settings: FAIL_CLOSED,
			agent: { convertToLlm },
			session: { extensionRunner: runner(async () => {}) },
		});
		await session.sendCustomMessage(
			{ customType: "note", content: "parked note", display: false },
			{ deliverAs: "nextTurn" },
		);
		// The refused prompt's run starts and its route hook ends it: the run records the prompt with the parked note.
		expect(await session.prompt("Continue")).toBe(true);
		await session.waitForIdle();
		const notes = () =>
			sessionManager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "note");
		expect(notes()).toHaveLength(1);
		state = "healthy";
		await turn(session, "Again");
		expect(notes()).toHaveLength(1);
		expect(JSON.stringify(contexts[0]!.messages).split("parked note")).toHaveLength(2);
	});
});
