/**
 * A run can end with its prompt bracket still open and nothing left that will close it: its retry saga stays open after
 * the continuation that would have ended it was skipped. The session then reads as busy for good, so an incoming IRC
 * (`agent://`) message was queued for a step boundary that never comes. When no turn, continuation, post-prompt task,
 * abort, TTSR resume or transition can reach a boundary, the message starts a turn of its own instead.
 *
 * A woken message starts its turn when the session's idle delivery window closes, 1 s after it arrives
 * (`IDLE_DELIVERY_WINDOW_MS`), so each wait here outlasts that window, and so does each check that a message is held.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { logger, TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Harness {
	session: AgentSession;
	/** Bodies of every message the model was sent, one array per call. */
	calls: () => string[];
	/** `agent_start` events the session published: one per run. */
	runs: () => number;
}

async function createSession(
	options: { agentId?: string; awaitingAssignment?: boolean; streamFn?: (stream: StreamFn) => StreamFn } = {},
): Promise<Harness & { modelRegistry: ModelRegistry }> {
	const dir = TempDir.createSync("@pi-irc-stalled-wake-");
	cleanups.push(() => dir.remove());
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	const model = createMockModel({ handler: { content: ["done"] } });
	auth.keys.setRuntime(model.provider, "test-key");
	const wrap = options.streamFn ?? ((stream: StreamFn) => stream);
	const modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: wrap(model.stream),
		}),
		sessionManager: SessionManager.inMemory(dir.path()),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		...(options.agentId ? { agentId: options.agentId } : {}),
		...(options.awaitingAssignment ? { awaitingAssignment: true } : {}),
	});
	let runs = 0;
	session.subscribe(event => {
		if (event.type === "agent_start") runs++;
	});
	cleanups.push(async () => {
		await session.dispose();
		auth.close();
	});
	return {
		session,
		modelRegistry,
		calls: () => model.calls.map(call => JSON.stringify(call.context.messages)),
		runs: () => runs,
	};
}

/** Registers `id` as a subagent of `parentId`, so a message from anyone else is a peer's. */
function registerSubagent(id: string, parentId: string): void {
	const registry = AgentRegistry.global();
	registry.register({ id, displayName: "task", kind: "sub", parentId, session: null });
	cleanups.push(() => {
		registry.unregister(id);
	});
}

/** Waits until `done` holds; the cap turns a condition that never comes into a failed assertion. */
async function until(done: () => boolean): Promise<void> {
	// 5 s: five times the 1 s idle delivery window a woken message waits out before its turn starts.
	const deadline = Date.now() + 5_000;
	while (!done() && Date.now() < deadline) await Bun.sleep(5);
	expect(done()).toBe(true);
}

/** Waits past the idle delivery window, so a message that would start a turn has started it. */
async function outlastIdleWindow(): Promise<void> {
	// 1.5 s: the 1 s idle delivery window (IDLE_DELIVERY_WINDOW_MS) and half of it again for the wake's dispatch.
	await Bun.sleep(1_500);
}

/** How many of the session's messages carry `body`: one message holds it twice, in its content and its details. */
function messagesWith(session: AgentSession, body: string): number {
	return session.agent.state.messages.filter(message => JSON.stringify(message).includes(body)).length;
}

/** The fields of each line saying records start a turn because no boundary will come, in order. */
function traceTurnStarts(): () => unknown[] {
	const lines: unknown[] = [];
	const debug = logger.debug.bind(logger) as (...args: unknown[]) => void;
	const spy = spyOn(logger, "debug").mockImplementation(((message: string, ...rest: unknown[]) => {
		if (message === "IRC records start a turn: no turn boundary will come") lines.push(rest[0]);
		return debug(message, ...rest);
	}) as typeof logger.debug);
	cleanups.push(() => spy.mockRestore());
	return () => [...lines];
}

/** An incoming message from `from`, which is nobody's parent here, so a peer's. */
function peerMessage(id: string, body: string, to = "main") {
	return { id, from: "Peer", to, body, ts: Date.now() };
}

/**
 * Makes `TurnRecovery.retryPromise` read one open saga once `shouldOpen()` holds, as a saga that a skipped continuation
 * was meant to end reads: nothing else closes it. As with the real saga, `resolveRetry()` ends it once armed (an abort's
 * `abortRetry()` and every later turn's `agent_end` call it): the saga resolves and later reads see the real state. A
 * saga that opens at a run's `agent_end` is armed only once the stall has formed: the real stall is the run whose
 * `agent_end` took a retry's return and never reached its own `resolveRetry()`.
 */
function fakeSaga(
	shouldOpen: () => boolean,
	options: { armed?: boolean } = {},
): { isOpen: () => boolean; hasOpened: () => boolean; arm: () => void; stopOpening: () => void; end: () => void } {
	const saga = Promise.withResolvers<void>();
	let open = false;
	let done = false;
	let handedOut = false;
	let armed = options.armed ?? true;
	// bun's spyOn cannot mock an accessor: redefine the prototype getter, and put the original back after the test.
	const original = Object.getOwnPropertyDescriptor(TurnRecovery.prototype, "retryPromise");
	if (!original?.get) throw new Error("TurnRecovery.retryPromise is no longer a getter");
	const read = original.get;
	Object.defineProperty(TurnRecovery.prototype, "retryPromise", {
		configurable: true,
		get(this: TurnRecovery) {
			if (!open && !done && shouldOpen()) open = true;
			if (!open) return read.call(this);
			handedOut = true;
			return saga.promise;
		},
	});
	const stopOpening = () => {
		open = false;
		done = true;
	};
	const end = () => {
		stopOpening();
		saga.resolve();
	};
	const resolveRetry = TurnRecovery.prototype.resolveRetry;
	const resolve = spyOn(TurnRecovery.prototype, "resolveRetry").mockImplementation(function (this: TurnRecovery) {
		if (armed && (open || handedOut)) end();
		return resolveRetry.call(this);
	});
	cleanups.push(() => {
		resolve.mockRestore();
		Object.defineProperty(TurnRecovery.prototype, "retryPromise", original);
		saga.resolve();
	});
	return {
		isOpen: () => open,
		hasOpened: () => handedOut,
		arm: () => {
			armed = true;
		},
		stopOpening,
		end,
	};
}

const TRANSIENT_ERROR = "503 service unavailable: overloaded_error";

interface RetryStall {
	session: AgentSession;
	modelRegistry: ModelRegistry;
	/** Bodies of every request the model was sent, one per call. */
	calls: () => string[];
	/** Resolves once a retry's continuation has failed and that retry's close is held open. */
	closeStarted: Promise<void>;
	/** Lets the held close finish. */
	releaseClose: () => void;
	/** Awaits `work` at cleanup, once the held close is released and the session is aborted. */
	track: (work: Promise<unknown>) => void;
}

/**
 * A session whose next run ends on a transient provider error with retries on: the retry's continuation fails
 * locally before it sends a request, and the close that ends the saga (`persistTerminalEmptyErrorTurn`) is held
 * until `releaseClose()`. The saga stays open with no continuation tracked, so a bracket that waits on it reaches no
 * boundary. `responses` replaces the model's script (by default the transient error, then a plain answer).
 */
async function createRetryStall(
	options: { responses?: MockHandler[]; customCommands?: LoadedCustomCommand[] } = {},
): Promise<RetryStall> {
	const dir = TempDir.createSync("@pi-irc-stalled-wake-retry-");
	cleanups.push(() => dir.remove());
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	const sessionManager = SessionManager.inMemory(dir.path());
	const mock = createMockModel({
		responses: options.responses ?? [{ throw: TRANSIENT_ERROR }, { content: ["done"] }, { content: ["done"] }],
	});
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: mock.stream,
		convertToLlm,
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		modelRegistry,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 40,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
		}),
		...(options.customCommands ? { customCommands: options.customCommands } : {}),
	});
	let failedLocally = false;
	let held = false;
	const failedContinuation = spyOn(agent, "continue").mockImplementationOnce(async () => {
		failedLocally = true;
		throw new Error("Local retry preparation failed before a request");
	});
	const closeStarted = Promise.withResolvers<void>();
	const close = Promise.withResolvers<void>();
	const persist = TurnRecovery.prototype.persistTerminalEmptyErrorTurn;
	const closing = spyOn(TurnRecovery.prototype, "persistTerminalEmptyErrorTurn").mockImplementation(async function (
		this: TurnRecovery,
		message,
	) {
		const persisted = await persist.call(this, message);
		if (!failedLocally || held) return persisted;
		held = true;
		closeStarted.resolve();
		await close.promise;
		return persisted;
	});
	const tracked: Promise<unknown>[] = [];
	cleanups.push(async () => {
		close.resolve();
		failedContinuation.mockRestore();
		closing.mockRestore();
		await session.abort();
		await Promise.allSettled(tracked);
		await session.dispose();
		auth.close();
	});
	return {
		session,
		modelRegistry,
		calls: () => mock.calls.map(call => JSON.stringify(call.context.messages)),
		closeStarted: closeStarted.promise,
		releaseClose: () => close.resolve(),
		track: work => {
			tracked.push(work);
		},
	};
}

/** Starts a triggered custom turn on a retry stall and returns once its bracket waits on the held saga. */
async function stallCustomTurnOnRetry(stall: RetryStall): Promise<void> {
	const { session } = stall;
	const turn = session
		.sendCustomMessage(
			{ customType: "test", content: "TRIGGERED_NOTE", display: true, details: {} },
			{ triggerTurn: true },
		)
		.catch(() => {});
	stall.track(turn);
	await stall.closeStarted;
	await until(() => !session.hasPostPromptWork && session.admissionStateForTests().bracketsWaitingOnRetry === 1);
}

/**
 * Starts a triggered custom turn and returns once its bracket waits on a saga nothing closes; `resolveRetry()` ends that
 * saga from then on. The bracket has no prompt generation: an abort does not end its wait, as it ends a prompt's.
 */
async function stallCustomTurn(session: AgentSession): Promise<void> {
	let ended = false;
	const saga = fakeSaga(() => ended, { armed: false });
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type === "agent_end") ended = true;
	});
	cleanups.push(unsubscribe);
	void session
		.sendCustomMessage(
			{
				customType: "extension-note",
				content: "TRIGGERED_NOTE",
				display: true,
				details: { note: "TRIGGERED_NOTE" },
			},
			{ triggerTurn: true },
		)
		.catch(() => {});
	await until(() => saga.isOpen() && !session.agent.state.isStreaming && !session.hasPostPromptWork);
	expect(session.isStreaming).toBe(true);
	saga.arm();
}

/**
 * Runs a prompt whose run ends while its retry saga stays open, as after a retry continuation skipped without closing
 * the saga, and returns once nothing but that saga holds the prompt's bracket: no run, no post-prompt task.
 */
async function stallAfterRun(harness: Harness): Promise<{ stopOpening: () => void; endSaga: () => void }> {
	// The agent's own `agent_end`, which comes before the prompt's bracket closes; the session publishes its copy only
	// once that bracket has closed. Only this run's end opens the saga: a later run of the same session gets the real one.
	let ended = false;
	const unsubscribe = harness.session.agent.subscribe(event => {
		if (event.type !== "agent_end") return;
		ended = true;
		unsubscribe();
	});
	cleanups.push(unsubscribe);
	const saga = fakeSaga(() => ended, { armed: false });
	void harness.session.prompt("work").catch(() => {});
	await until(() => saga.isOpen() && !harness.session.agent.state.isStreaming && !harness.session.hasPostPromptWork);
	// The bracket is still open: the session reads as busy, with no run and nothing scheduled.
	expect(harness.session.isStreaming).toBe(true);
	saga.arm();
	// Later reads see the real saga again; a wait already parked on this one stays parked until resolveRetry() runs.
	return { stopOpening: saga.stopOpening, endSaga: saga.end };
}

it("starts a turn for a peer message to a session whose run left its bracket open with nothing scheduled", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	const starts = traceTurnStarts();

	expect(await session.deliverIrcMessage(peerMessage("stalled-1", "STALLED_BODY"))).toBe("woken");

	await until(() => calls().some(body => body.includes("STALLED_BODY")));
	expect(runs()).toBe(runsBefore + 1);
	// The bridge's decision says why the message did not wait for the open bracket.
	expect(starts()).toEqual([{ brackets: 1 }]);
});

it("logs no turn start for a stalled session that no message reaches", async () => {
	const starts = traceTurnStarts();
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls } = harness;
	// The stall formed, and its bracket's wait rechecked the queues: with no record there, nothing starts a turn.
	await outlastIdleWindow();
	expect(starts()).toEqual([]);
	// Control: a message now starts one, and says so once.
	await session.deliverIrcMessage(peerMessage("quiet-1", "QUIET_BODY"));
	await until(() => calls().some(body => body.includes("QUIET_BODY")));
	expect(starts()).toEqual([{ brackets: 1 }]);
});

it("starts one turn for two messages that reach a stalled session at once, and that turn takes both", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();

	await Promise.all([
		session.deliverIrcMessage(peerMessage("pair-1", "PAIR_FIRST")),
		session.deliverIrcMessage(peerMessage("pair-2", "PAIR_SECOND")),
	]);

	await until(() => calls().some(body => body.includes("PAIR_SECOND")));
	// The first message's turn holds the session from its start, so the second waits for that turn's next boundary.
	expect(runs()).toBe(runsBefore + 1);
	expect(messagesWith(session, "PAIR_FIRST")).toBe(1);
	expect(messagesWith(session, "PAIR_SECOND")).toBe(1);
});

it("holds a message for the post-prompt task still running on a session whose bracket is open", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	// A continuation or a maintenance pass is still due: it reaches a boundary of its own.
	const task = Promise.withResolvers<void>();
	cleanups.push(() => task.resolve());
	session.trackPostPromptTaskForTests(task.promise);
	const starts = traceTurnStarts();

	await session.deliverIrcMessage(peerMessage("due-1", "DUE_BODY"));
	await outlastIdleWindow();
	expect(calls().some(body => body.includes("DUE_BODY"))).toBe(false);
	expect(runs()).toBe(runsBefore);
	expect(starts()).toEqual([]);

	// The task ends and leaves nothing that would reach a boundary: the held message starts its turn then.
	task.resolve();
	await until(() => calls().some(body => body.includes("DUE_BODY")));
	expect(runs()).toBe(runsBefore + 1);
});

it("keeps a message to a stalled pooled worker parked for its monitored wake", async () => {
	const harness = await createSession({ agentId: "StalledPoolWorker" });
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);

	await session.deliverIrcMessage(peerMessage("pooled-1", "POOLED_BODY", "StalledPoolWorker"));
	await outlastIdleWindow();

	expect(calls().some(body => body.includes("POOLED_BODY"))).toBe(false);
	expect(runs()).toBe(runsBefore);
});

it("keeps a message to a stalled driven run parked for the wake hold on it", async () => {
	const harness = await createSession({ agentId: "StalledDrivenChild" });
	registerSubagent("StalledDrivenChild", "StalledDrivenParent");
	const { session, calls, runs } = harness;
	const release = session.holdIrcWakes();
	await stallAfterRun(harness);
	const runsBefore = runs();

	await session.deliverIrcMessage(peerMessage("driven-1", "DRIVEN_BODY", "StalledDrivenChild"));
	await outlastIdleWindow();

	expect(calls().some(body => body.includes("DRIVEN_BODY"))).toBe(false);
	expect(runs()).toBe(runsBefore);

	release();
	await until(() => calls().some(body => body.includes("DRIVEN_BODY")));
	expect(runs()).toBe(runsBefore + 1);
});

it("delivers a message sent during a live turn at that turn's boundary, once, with no turn of its own", async () => {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let first = true;
	const { session, calls, runs } = await createSession({
		streamFn:
			stream =>
			async (...args) => {
				if (first) {
					first = false;
					started.resolve();
					await gate.promise;
				}
				return stream(...args);
			},
	});
	const run = session.prompt("work");
	await started.promise;

	await session.deliverIrcMessage(peerMessage("live-1", "LIVE_BODY"));
	gate.resolve();
	await run;
	await session.waitForIdle();

	expect(runs()).toBe(1);
	expect(calls().some(body => body.includes("LIVE_BODY"))).toBe(true);
	expect(messagesWith(session, "LIVE_BODY")).toBe(1);
});

it("holds a message for a run the agent started outside every bracket of the stalled session", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let held = true;
	session.agent.streamFn = (
		stream =>
		async (...args) => {
			if (held) {
				held = false;
				started.resolve();
				await gate.promise;
			}
			return stream(...args);
		}
	)(session.agent.streamFn);
	// A run the session's own brackets do not count: it reaches a step boundary of its own.
	const rival = session.agent.prompt({ role: "user", content: "RIVAL_RUN", timestamp: Date.now() });
	try {
		await started.promise;
		expect(await session.deliverIrcMessage(peerMessage("rival-1", "RIVAL_ASIDE"))).toBe("injected");
		await outlastIdleWindow();
		expect(calls()).toHaveLength(1);
		expect(runs()).toBe(runsBefore + 1);
	} finally {
		gate.resolve();
		await rival;
	}
	await until(() => calls().some(body => body.includes("RIVAL_ASIDE")));
	// The rival run's next request takes it: no turn of its own.
	expect(runs()).toBe(runsBefore + 1);
});

it("gives a message that arrives while an abort unwinds one turn, after the abort ended the stalled bracket", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	const aborting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const goal = spyOn(GoalRuntime.prototype, "onTaskAborted").mockImplementationOnce(async () => {
		aborting.resolve();
		await release.promise;
	});
	cleanups.push(() => {
		release.resolve();
		goal.mockRestore();
	});
	const abort = session.abort({ reason: "test interrupt" });
	try {
		await aborting.promise;
		// The abort has ended the saga (`abortRetry`) and the bracket with it, so the session is idle here, as it is on
		// the parent: this message takes an ordinary wake, not a turn this commit's check lets it start.
		await session.deliverIrcMessage(peerMessage("abort-1", "ABORT_UNWIND_BODY"));
		await until(() => calls().some(body => body.includes("ABORT_UNWIND_BODY")));
	} finally {
		release.resolve();
		goal.mockRestore();
		await abort;
	}
	await session.waitForIdle();
	// One turn, one copy: the abort's own drain does not deliver it again.
	expect(runs()).toBe(runsBefore + 1);
	expect(messagesWith(session, "ABORT_UNWIND_BODY")).toBe(1);
});

it("starts a turn for a message held through the last post-prompt task, once its bracket starts waiting on a saga", async () => {
	const harness = await createSession();
	const { session, calls, runs } = harness;
	const task = Promise.withResolvers<void>();
	cleanups.push(() => task.resolve());
	let ended = false;
	// The saga opens only once the run's post-prompt work has ended, so the bracket starts waiting on it after the last
	// task's own recheck has found the bracket still busy: its wait is the one place that sees the message again.
	const saga = fakeSaga(() => ended && !session.hasPostPromptWork);
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type !== "agent_end" || ended) return;
		ended = true;
		session.trackPostPromptTaskForTests(task.promise);
	});
	cleanups.push(unsubscribe);
	void session.prompt("work").catch(() => {});
	await until(() => ended && !session.agent.state.isStreaming);

	// The bracket is open and the task still runs: the message is queued for a boundary.
	expect(await session.deliverIrcMessage(peerMessage("through-task-1", "THROUGH_TASK_BODY"))).toBe("injected");
	expect(calls()).toHaveLength(1);
	task.resolve();

	await until(() => calls().some(body => body.includes("THROUGH_TASK_BODY")));
	expect(saga.hasOpened()).toBe(true);
	expect(runs()).toBe(2);
	expect(calls()).toHaveLength(2);
	expect(calls()[1]).toContain("THROUGH_TASK_BODY");
});

it("starts a turn for a message to a session whose own IRC wake turn left its bracket on a saga", async () => {
	const harness = await createSession();
	const { session, calls, runs } = harness;
	let ended = false;
	const saga = fakeSaga(() => ended, { armed: false });
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type === "agent_end") ended = true;
	});
	cleanups.push(unsubscribe);
	// The stalled bracket is an IRC wake turn's own, not a prompt's.
	await session.deliverIrcMessage(peerMessage("wake-stall-1", "WAKE_STALL_BODY"));
	await until(() => saga.isOpen() && !session.agent.state.isStreaming && !session.hasPostPromptWork);
	expect(session.isStreaming).toBe(true);
	saga.arm();
	const runsBefore = runs();

	await session.deliverIrcMessage(peerMessage("wake-stall-2", "SECOND_WAKE_BODY"));
	await until(() => calls().some(body => body.includes("SECOND_WAKE_BODY")));
	expect(runs()).toBe(runsBefore + 1);
});

it("starts a turn for a message to a session whose triggered custom turn left its bracket on a saga", async () => {
	const harness = await createSession();
	const { session, calls, runs } = harness;
	await stallCustomTurn(session);
	const runsBefore = runs();

	await session.deliverIrcMessage(peerMessage("after-trigger-1", "AFTER_TRIGGER_BODY"));
	await until(() => calls().some(body => body.includes("AFTER_TRIGGER_BODY")));
	expect(runs()).toBe(runsBefore + 1);
});

/** Holds the next prompt's setup at its API key read, so the prompt's bracket is open with no run yet. */
function holdPromptSetup(modelRegistry: ModelRegistry): { entered: Promise<void>; proceed: () => void } {
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
	const key = spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async (...args) => {
		entered.resolve();
		await proceed.promise;
		return getApiKey(...args);
	});
	cleanups.push(() => {
		proceed.resolve();
		key.mockRestore();
	});
	return { entered: entered.promise, proceed: () => proceed.resolve() };
}

it("holds a message for the next prompt once a saga a bracket waited on has ended", async () => {
	const harness = await createSession();
	const stall = await stallAfterRun(harness);
	const { session, modelRegistry, calls, runs } = harness;
	// The saga ends: its bracket closes, and its wait no longer counts in this epoch.
	stall.endSaga();
	await until(() => !session.isStreaming);
	const runsBefore = runs();
	const callsBefore = calls().length;
	const setup = holdPromptSetup(modelRegistry);
	const next = session.prompt("NEXT_PROMPT");
	try {
		await setup.entered;
		expect(await session.deliverIrcMessage(peerMessage("after-saga-1", "AFTER_SAGA_BODY"))).toBe("injected");
		await outlastIdleWindow();
		expect(calls()).toHaveLength(callsBefore);
	} finally {
		setup.proceed();
		await next;
	}
	await session.waitForIdle();
	// The prompt's run takes the message at its first step boundary, with no turn of its own: the run's next
	// request carries it.
	expect(runs()).toBe(runsBefore + 1);
	expect(calls()[callsBefore]).toContain("NEXT_PROMPT");
	expect(calls()[callsBefore]).not.toContain("AFTER_SAGA_BODY");
	expect(
		calls()
			.slice(callsBefore + 1)
			.some(body => body.includes("AFTER_SAGA_BODY")),
	).toBe(true);
	expect(messagesWith(session, "AFTER_SAGA_BODY")).toBe(1);
});

it("holds a message for the next prompt when the bracket waiting on a saga is one an abort ended", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, modelRegistry, calls, runs } = harness;
	// The abort ends that bracket, moves the in-flight epoch on, and ends the saga through abortRetry().
	await session.abort({ reason: "test interrupt" });
	await until(() => !session.isStreaming);
	const runsBefore = runs();
	const callsBefore = calls().length;
	const setup = holdPromptSetup(modelRegistry);
	const next = session.prompt("NEXT_PROMPT");
	try {
		await setup.entered;
		// A fresh bracket in a new epoch: the parked wait is not one of the brackets counted now.
		expect(await session.deliverIrcMessage(peerMessage("after-abort-1", "AFTER_ABORT_BODY"))).toBe("injected");
		await outlastIdleWindow();
		expect(calls()).toHaveLength(callsBefore);
	} finally {
		setup.proceed();
		await next;
	}
	await session.waitForIdle();
	// The prompt's run takes the message at its first step boundary, with no turn of its own: the run's next
	// request carries it.
	expect(runs()).toBe(runsBefore + 1);
	expect(calls()[callsBefore]).toContain("NEXT_PROMPT");
	expect(calls()[callsBefore]).not.toContain("AFTER_ABORT_BODY");
	expect(
		calls()
			.slice(callsBefore + 1)
			.some(body => body.includes("AFTER_ABORT_BODY")),
	).toBe(true);
	expect(messagesWith(session, "AFTER_ABORT_BODY")).toBe(1);
});

it("holds a message a command's cancel handler sends as an abort begins, while every open bracket waits on a retry", async () => {
	const ref: { session?: AgentSession; waiting?: number; delivered?: Promise<"injected" | "woken"> } = {};
	const started = Promise.withResolvers<void>();
	const watch: LoadedCustomCommand = {
		path: "watch",
		resolvedPath: "watch",
		source: "bundled",
		command: {
			name: "watch",
			description: "Runs until the session is aborted, and sends a message when it is",
			execute: (_args, ctx) => {
				const signal = ctx.signal;
				if (!signal) throw new Error("The command got no signal");
				// The abort fires the command's signal first, before it ends the saga.
				signal.addEventListener("abort", () => {
					if (!ref.session) return;
					ref.waiting = ref.session.admissionStateForTests().bracketsWaitingOnRetry;
					ref.delivered = ref.session.deliverIrcMessage(peerMessage("cancel-1", "CANCEL_BODY"));
				});
				started.resolve();
				return untilAborted(signal, () => Promise.withResolvers<never>().promise);
			},
		},
	};
	const stall = await createRetryStall({ customCommands: [watch] });
	const { session, calls } = stall;
	ref.session = session;
	await stallCustomTurnOnRetry(stall);
	stall.track(session.prompt("/watch"));
	await started.promise;
	const starts = traceTurnStarts();
	const abort = session.abort({ reason: "test interrupt" });
	// The custom turn's bracket is the one open bracket, and it waits on the saga: the abort is the boundary.
	expect(ref.waiting).toBe(1);
	expect(await ref.delivered).toBe("injected");
	expect(starts()).toEqual([]);
	expect(calls()).toHaveLength(1);
	// The abort waits for the saga's close before it ends.
	stall.releaseClose();
	await abort;
	// The abort's own drain takes the message once the abort ends: one request, one copy.
	await until(() => calls().some(body => body.includes("CANCEL_BODY")));
	await outlastIdleWindow();
	expect(calls()).toHaveLength(2);
	expect(messagesWith(session, "CANCEL_BODY")).toBe(1);
	expect(starts()).toEqual([]);
});

it("does not count a bracket begun during an abort, which its provider error after the abort leaves on a retry, against a prompt begun since", async () => {
	const runStarted = Promise.withResolvers<void>();
	const runHeld = Promise.withResolvers<void>();
	const stall = await createRetryStall({
		responses: [
			async () => {
				runStarted.resolve();
				await runHeld.promise;
				return { throw: TRANSIENT_ERROR };
			},
			{ content: ["done"] },
			{ content: ["done"] },
		],
	});
	cleanups.push(() => runHeld.resolve());
	const { session, modelRegistry, calls } = stall;
	const aborting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const goal = spyOn(GoalRuntime.prototype, "onTaskAborted").mockImplementationOnce(async () => {
		aborting.resolve();
		await release.promise;
	});
	cleanups.push(() => {
		release.resolve();
		goal.mockRestore();
	});
	const abort = session.abort({ reason: "test interrupt" });
	await aborting.promise;
	// A custom turn starts while the abort unwinds: its bracket begins in the epoch the abort ends.
	stall.track(
		session
			.sendCustomMessage(
				{ customType: "test", content: "BEGUN_IN_ABORT", display: true, details: {} },
				{ triggerTurn: true },
			)
			.catch(() => {}),
	);
	await runStarted.promise;
	release.resolve();
	await abort;
	// Its request fails after the abort; the retry's continuation fails locally and its close is held, so the bracket
	// waits on that saga: a wait from the epoch before.
	runHeld.resolve();
	await stall.closeStarted;
	await until(() => !session.hasPostPromptWork && session.admissionStateForTests().bracketsWaitingOnRetry === 1);
	expect(session.isStreaming).toBe(false);
	const callsBefore = calls().length;
	const starts = traceTurnStarts();
	const setup = holdPromptSetup(modelRegistry);
	const next = session.prompt("NEXT_PROMPT");
	stall.track(next);
	try {
		await setup.entered;
		// The prompt's bracket is the one open bracket of this epoch, and it waits on nothing: its run takes the message.
		expect(await session.deliverIrcMessage(peerMessage("stale-wait-1", "STALE_WAIT_BODY"))).toBe("injected");
		expect(starts()).toEqual([]);
		expect(calls()).toHaveLength(callsBefore);
	} finally {
		setup.proceed();
	}
	// After a custom turn, the prompt's run takes it at its first step boundary.
	await until(() => calls().some(body => body.includes("STALE_WAIT_BODY")));
	// The close took the saga (#takeRetrySaga), so the saga stays open, and the prompt's wait with it, until it ends.
	stall.releaseClose();
	await next;
	await outlastIdleWindow();
	expect(calls()[callsBefore]).toContain("NEXT_PROMPT");
	expect(calls()).toHaveLength(callsBefore + 2);
	expect(calls()[callsBefore + 1]).toContain("STALE_WAIT_BODY");
	expect(messagesWith(session, "STALE_WAIT_BODY")).toBe(1);
	expect(starts()).toEqual([]);
});

it("holds a woken message for a prompt admitted while its idle delivery window is open, and the prompt's run takes it", async () => {
	const { session, calls, runs } = await createSession();
	expect(await session.deliverIrcMessage(peerMessage("window-1", "WINDOW_BODY"))).toBe("woken");
	// The prompt is admitted before the window closes and holds in its deferred extension load, before its bracket opens:
	// admitted input goes first, so the window starts no turn of its own.
	let pending = true;
	Object.defineProperty(session, "hasPendingDeferredExtensions", { configurable: true, get: () => pending });
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const load = spyOn(session, "loadDeferredExtensions").mockImplementationOnce(async () => {
		entered.resolve();
		await proceed.promise;
		pending = false;
	});
	cleanups.push(() => {
		proceed.resolve();
		load.mockRestore();
	});
	const next = session.prompt("NEXT_PROMPT");
	try {
		await entered.promise;
		await outlastIdleWindow();
		expect(calls()).toEqual([]);
		expect(runs()).toBe(0);
		// The window has closed and left the message for the prompt. Its end was the last post-prompt task, with no
		// bracket open: nothing rechecks the message, so no new window opens for it while the prompt is held.
		expect(session.hasPostPromptWork).toBe(false);
	} finally {
		proceed.resolve();
		await next;
	}
	await session.waitForIdle();
	expect(runs()).toBe(1);
	expect(calls().some(body => body.includes("NEXT_PROMPT") && body.includes("WINDOW_BODY"))).toBe(true);
	expect(messagesWith(session, "WINDOW_BODY")).toBe(1);
});

it("starts a turn for a message whose wake waited out a compaction on a session whose prompt waits on a saga", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	// A compaction starts as the idle delivery window closes: the window's own check finds none, the wake's finds it.
	const compaction = Promise.withResolvers<void>();
	let checks = 0;
	const replacement = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() =>
		++checks === 2 ? compaction.promise : undefined,
	);
	cleanups.push(() => {
		compaction.resolve();
		replacement.mockRestore();
	});

	expect(await session.deliverIrcMessage(peerMessage("compacted-1", "COMPACTED_BODY"))).toBe("woken");
	await outlastIdleWindow();
	expect(checks).toBe(2);
	expect(session.ircWakesPending).toBe(true);
	expect(runs()).toBe(runsBefore);

	// The compaction ends. The admitted prompt waits on the saga, so the wake does not wait for it.
	compaction.resolve();
	await until(() => calls().some(body => body.includes("COMPACTED_BODY")));
	expect(runs()).toBe(runsBefore + 1);
});

it("hands a message whose wake waited out a compaction to the prompt admitted meanwhile, while that prompt is in setup", async () => {
	const harness = await createSession();
	const { session, modelRegistry, calls, runs } = harness;
	const compaction = Promise.withResolvers<void>();
	let checks = 0;
	const replacement = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() =>
		++checks === 1 ? compaction.promise : undefined,
	);
	cleanups.push(() => {
		compaction.resolve();
		replacement.mockRestore();
	});
	expect(await session.deliverIrcMessage(peerMessage("admitted-1", "ADMITTED_BODY"))).toBe("woken");
	expect(session.ircWakesPending).toBe(true);
	const setup = holdPromptSetup(modelRegistry);
	const next = session.prompt("NEXT_PROMPT");
	try {
		await setup.entered;
		// The compaction ends while the admitted prompt is in setup, waiting on no saga: that prompt goes first.
		compaction.resolve();
		await outlastIdleWindow();
		expect(calls()).toEqual([]);
	} finally {
		setup.proceed();
		await next;
	}
	await session.waitForIdle();
	expect(runs()).toBe(1);
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("NEXT_PROMPT");
	expect(calls()[0]).toContain("ADMITTED_BODY");
});

it("leaves a peer message to an unassigned session parked when a post-prompt task ends with no bracket open", async () => {
	const harness = await createSession({ agentId: "UnassignedChild", awaitingAssignment: true });
	registerSubagent("UnassignedChild", "UnassignedParent");
	const { session, calls, runs } = harness;
	await session.deliverIrcMessage(peerMessage("unassigned-1", "UNASSIGNED_BODY", "UnassignedChild"));
	await outlastIdleWindow();
	expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
	// No bracket is open: the session is idle, and no record waits for a boundary the task's end could stand in for.
	expect(session.isStreaming).toBe(false);
	const task = Promise.withResolvers<void>();
	session.trackPostPromptTaskForTests(task.promise);
	task.resolve();
	await outlastIdleWindow();
	// Still parked for the assignment: nothing took it out of its queue to decide again.
	expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
	expect(calls()).toEqual([]);
	expect(runs()).toBe(0);
});

it("counts a prompt as waiting on a saga only while it does, and keeps no count once the prompt settles", async () => {
	const harness = await createSession();
	const stall = await stallAfterRun(harness);
	const { session } = harness;
	expect(session.admissionStateForTests()).toEqual({
		admitted: 1,
		admissionsWaitingOnRetry: 1,
		bracketsWaitingOnRetry: 1,
		inAdmission: false,
	});
	// A post-prompt task outlives the saga: the prompt still waits, on the task now.
	const task = Promise.withResolvers<void>();
	cleanups.push(() => task.resolve());
	session.trackPostPromptTaskForTests(task.promise);
	stall.endSaga();
	await until(() => session.admissionStateForTests().bracketsWaitingOnRetry === 0);
	expect(session.admissionStateForTests()).toEqual({
		admitted: 1,
		admissionsWaitingOnRetry: 0,
		bracketsWaitingOnRetry: 0,
		inAdmission: false,
	});
	task.resolve();
	await until(() => !session.isStreaming);
	expect(session.admissionStateForTests()).toEqual({
		admitted: 0,
		admissionsWaitingOnRetry: 0,
		bracketsWaitingOnRetry: 0,
		inAdmission: false,
	});
});

it("does not count a settled prompt as waiting on the saga a wake started from its context waits on", async () => {
	const later = Promise.withResolvers<void>();
	const inAdmission: boolean[] = [];
	let first = true;
	// Set once the session exists; the stream reads it on each request.
	const ref: { host?: AgentSession } = {};
	const harness = await createSession({
		streamFn:
			stream =>
			async (...args) => {
				if (first && ref.host) {
					first = false;
					const own = ref.host;
					inAdmission.push(own.admissionStateForTests().inAdmission);
					// Registered in the prompt's own context, so the delivery below runs in it once the prompt has settled.
					void later.promise.then(() => {
						inAdmission.push(own.admissionStateForTests().inAdmission);
						return own.deliverIrcMessage(peerMessage("settled-1", "SETTLED_CONTEXT_BODY"));
					});
				}
				return stream(...args);
			},
	});
	ref.host = harness.session;
	const { session, calls } = harness;
	await session.prompt("work");
	await session.waitForIdle();
	expect(session.admissionStateForTests().admitted).toBe(0);
	let woke = false;
	let ended = false;
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type === "agent_end" && woke) ended = true;
	});
	cleanups.push(unsubscribe);
	const saga = fakeSaga(() => ended, { armed: false });
	woke = true;
	later.resolve();
	await until(() => calls().some(body => body.includes("SETTLED_CONTEXT_BODY")));
	await until(() => saga.isOpen() && !session.agent.state.isStreaming && !session.hasPostPromptWork);
	// The delivery ran in the prompt's context, after the prompt settled.
	expect(inAdmission).toEqual([true, true]);
	// The wake's bracket waits on the saga; the settled prompt does not, and no admission is open.
	expect(session.admissionStateForTests()).toEqual({
		admitted: 0,
		admissionsWaitingOnRetry: 0,
		bracketsWaitingOnRetry: 1,
		inAdmission: false,
	});
	saga.arm();
});

it("starts the wake for a message held through the last post-prompt task outside the prompt's own work", async () => {
	const inAdmission: boolean[] = [];
	// Set once the session exists; the stream reads it on each request.
	const ref: { host?: AgentSession } = {};
	const harness = await createSession({
		streamFn:
			stream =>
			async (...args) => {
				if (ref.host) inAdmission.push(ref.host.admissionStateForTests().inAdmission);
				return stream(...args);
			},
	});
	ref.host = harness.session;
	const { session, calls, runs } = harness;
	const task = Promise.withResolvers<void>();
	cleanups.push(() => task.resolve());
	let ended = false;
	const saga = fakeSaga(() => ended && !session.hasPostPromptWork);
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type !== "agent_end" || ended) return;
		ended = true;
		session.trackPostPromptTaskForTests(task.promise);
	});
	cleanups.push(unsubscribe);
	void session.prompt("work").catch(() => {});
	await until(() => ended && !session.agent.state.isStreaming);
	expect(await session.deliverIrcMessage(peerMessage("outside-1", "OUTSIDE_WORK_BODY"))).toBe("injected");
	task.resolve();
	await until(() => calls().some(body => body.includes("OUTSIDE_WORK_BODY")));
	expect(saga.hasOpened()).toBe(true);
	expect(runs()).toBe(2);
	// The prompt's request ran in its admitted work; the wake its bracket's wait started did not.
	expect(inAdmission).toEqual([true, false]);
});
