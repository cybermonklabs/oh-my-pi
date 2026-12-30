/**
 * The route that serves each run of a session: chosen once, at the run's boundary, from the model that was asked for.
 * A run whose next turn belongs on another route ends at that turn's boundary, and the session goes on in a new run
 * that its hosts see as the same prompt.
 */
import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Effort, type ModelUsageHealth, type ToolCall } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { toWireEvent } from "@oh-my-pi/pi-coding-agent/session/loop-end-wire";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import {
	account,
	bundled,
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

/** Usage health by provider; a provider not named is healthy. */
function stubUsage(state: (provider: string) => ModelUsageHealth["state"]): void {
	vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider => {
		const health = state(provider);
		return { state: health, accounts: health === "healthy" ? [] : [account(1, health)] };
	});
}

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

describe("the record of cooling models", () => {
	it("is shared: a session passes over a model another session of the process just cooled", async () => {
		const first = h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [LONG_LIMIT] } });
		await turn(first.session);
		const second = h.fallback({ chains: [MINI] });
		await turn(second.session);
		expect(second.requested).toEqual([MINI]);
	});

	const OUTAGE = { throw: "502 Bad Gateway" };

	it.each([
		{ first: "that moved to its fallback", chains: [MINI] },
		{ first: "with no other model", chains: undefined },
	])(
		"a guessed end holds no session without another model, after a failure of a session $first",
		async ({ chains }) => {
			const waits = vi.spyOn(scheduler, "wait");
			const first = h.fallback({ chains, settings: NO_RETRY, respond: { [SONNET]: [OUTAGE] } });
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

	it("an end the provider stated holds a session without another model too", async () => {
		const first = h.fallback({ chains: [MINI], settings: NO_RETRY, respond: { [SONNET]: [LONG_LIMIT] } });
		await turn(first.session);
		const { session, requested, events } = h.fallback();
		await turn(session);
		expect(requested).toEqual([]);
		expect(events("agent_end")).toMatchObject([{ stop: { code: "model_cooldown", route: SONNET } }]);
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
				data: { route: SONNET, untilMs, cause: "extension: reply filtered" },
			}),
		);
	});

	it("keeps the longer of two deadlines", () => {
		const later = Date.now() + HOUR;
		h.registry.suppressSelector(SONNET, later, { cause: "usage: weekly limit" });
		h.registry.suppressSelector(SONNET, Date.now() + 1000, { cause: "error: overloaded" });
		expect(h.registry.selectorSuppression(SONNET)).toMatchObject({ untilMs: later, cause: "usage: weekly limit" });
	});
});

describe("the usage check of a run", () => {
	const FAIL_CLOSED = { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" };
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

	it.each(starts)("$name is refused when the handler moved it to a model at its reserve", async ({ start }) => {
		stubUsage(provider => (provider === "openai" ? "reserve" : "healthy"));
		const box: { session?: AgentSession } = {};
		const run = h.fallback({
			settings: FAIL_CLOSED,
			session: { extensionRunner: runner(() => box.session!.setModelTemporary(bundled(GPT4O)).then(() => {})) },
		});
		box.session = run.session;
		await expect(start(run.session)).rejects.toThrow("Usage preflight blocked");
		expect(run.requested).toEqual([]);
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

	it("a refused prompt gives back the context it took for its turn", async () => {
		let state: ModelUsageHealth["state"] = "reserve";
		stubUsage(() => state);
		const { session, contexts } = h.fallback({
			settings: FAIL_CLOSED,
			agent: { convertToLlm },
			session: { extensionRunner: runner(async () => {}) },
		});
		await session.sendCustomMessage(
			{ customType: "note", content: "parked note", display: false },
			{ deliverAs: "nextTurn" },
		);
		await expect(session.prompt("Continue")).rejects.toThrow("Usage preflight blocked");
		state = "healthy";
		await turn(session, "Again");
		expect(JSON.stringify(contexts[0]!.messages)).toContain("parked note");
	});
});
