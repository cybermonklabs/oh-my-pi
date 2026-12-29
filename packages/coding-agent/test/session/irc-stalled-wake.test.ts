/**
 * A run can end with its prompt bracket still open and nothing left that will close it: its retry saga stays open after
 * the continuation that would have ended it was skipped. The session then reads as busy for good, so an incoming IRC
 * (`agent://`) message was queued for a step boundary that never comes. When no turn, continuation, post-prompt task,
 * abort, TTSR resume or transition can reach a boundary, the message starts a turn of its own instead.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as retryUtils from "@oh-my-pi/pi-utils";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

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

/** Yields to the event loop until `done` holds; the cap turns a condition that never comes into a failed assertion. */
async function until(done: () => boolean): Promise<void> {
	for (let turn = 0; turn < 2000 && !done(); turn++) await setImmediate();
	expect(done()).toBe(true);
}

/** Like `until`, but on the wall clock: a real retry's backoff timer outlasts any count of event-loop turns. */
async function untilElapsed(done: () => boolean): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!done() && Date.now() < deadline) await setImmediate();
	expect(done()).toBe(true);
}

/** How many of the session's messages carry `body`: one message holds it twice, in its content and its details. */
function messagesWith(session: AgentSession, body: string): number {
	return session.agent.state.messages.filter(message => JSON.stringify(message).includes(body)).length;
}

type DebugListener = (message: string, fields: unknown) => void;

/** This test's listeners on `logger.debug`. One spy serves them all: a second spyOn returns the first mock. */
let debugListeners: DebugListener[] | undefined;

function onDebug(listener: DebugListener): void {
	if (!debugListeners) {
		const listeners: DebugListener[] = [];
		debugListeners = listeners;
		const debug = logger.debug.bind(logger) as (...args: unknown[]) => void;
		const spy = spyOn(logger, "debug").mockImplementation(((message: string, ...rest: unknown[]) => {
			for (const listen of listeners) listen(message, rest[0]);
			return debug(message, ...rest);
		}) as typeof logger.debug);
		cleanups.push(() => {
			spy.mockRestore();
			debugListeners = undefined;
		});
	}
	debugListeners.push(listener);
}

/** The fields of each line saying records start a turn because no boundary will come, in order. */
function traceTurnStarts(): () => unknown[] {
	const lines: unknown[] = [];
	onDebug((message, fields) => {
		if (message === "IRC records start a turn: no turn boundary will come") lines.push(fields);
	});
	return () => [...lines];
}

/** The gate, place and ids of each line saying IRC records are held, in order. */
function traceHolds(): () => unknown[] {
	const lines: unknown[] = [];
	onDebug((message, fields) => {
		if (message !== "IRC records held") return;
		const { reason, location, ids } = fields as Record<string, unknown>;
		lines.push({ reason, location, ids });
	});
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

interface RetryStall {
	session: AgentSession;
	modelRegistry: ModelRegistry;
	/** Bodies of every request the model was sent, one per call. */
	calls: () => string[];
	/** Resolves once the first retry's continuation has failed and that retry's close is held open. */
	closeStarted: Promise<void>;
	/** Lets the held close finish, which ends the first saga. */
	releaseClose: () => void;
	/** `auto_retry_start` events so far. */
	retriesStarted: () => number;
	/** Whether a wait read the second saga's promise after it opened. */
	readSecondSaga: () => boolean;
	/** With `holdSecondClose`, resolves once the second retry's continuation has failed and its close is held open. */
	secondCloseStarted: Promise<void>;
	/** Lets the second held close finish, which ends the second saga. */
	releaseSecondClose: () => void;
	/** Awaits `work` at cleanup, once every hold above is released and the session is aborted. */
	track: (work: Promise<unknown>) => void;
}

/**
 * A session whose next run ends on a transient provider error with retries on: the retry's continuation fails
 * locally before it sends a request, and the close that ends the saga (`persistTerminalEmptyErrorTurn`) is held
 * until `releaseClose()`. The saga stays open with no continuation tracked, as in the pod log, so a bracket that
 * waits on it reaches no boundary. With `secondRetry`, a later run ends on a second transient error, and its retry
 * resends after its backoff. With `holdSecondClose` too, that retry's continuation also fails before a request and
 * its close is held until `releaseSecondClose()`, so the second saga stays open with no continuation tracked once the
 * first ends.
 */
async function createRetryStall(
	options: {
		secondRetry?: boolean;
		holdSecondClose?: boolean;
		command?: (session: AgentSession) => Promise<void>;
	} = {},
): Promise<RetryStall> {
	const dir = TempDir.createSync("@pi-irc-stalled-wake-retry-");
	cleanups.push(() => dir.remove());
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	const sessionManager = SessionManager.inMemory(dir.path());
	const transientError = { throw: "503 service unavailable: overloaded_error" };
	const mock = createMockModel({
		responses: [transientError, ...(options.secondRetry ? [transientError] : []), { content: ["done"] }],
	});
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: mock.stream,
		convertToLlm,
	});
	const ref: { session?: AgentSession } = {};
	let extensionRunner: ExtensionRunner | undefined;
	const command = options.command;
	if (command) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.registerCommand("deliver", {
					handler: async () => {
						if (!ref.session) throw new Error("The session is not built yet");
						await command(ref.session);
					},
				});
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"irc-stalled-wake-command",
		);
		extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
	}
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
		...(extensionRunner ? { extensionRunner } : {}),
	});
	ref.session = session;
	// Each local failure's close is held once: the first until releaseClose(), the second until releaseSecondClose().
	let localFailuresLeft = options.holdSecondClose ? 2 : 1;
	let failedLocally = 0;
	let held = 0;
	const continueRun = agent.continue.bind(agent);
	const failedContinuation = spyOn(agent, "continue").mockImplementation(async (...args) => {
		if (localFailuresLeft === 0) return continueRun(...args);
		localFailuresLeft--;
		failedLocally++;
		throw new Error("Local retry preparation failed before a request");
	});
	const closeStarted = Promise.withResolvers<void>();
	const close = Promise.withResolvers<void>();
	const secondCloseStarted = Promise.withResolvers<void>();
	const secondClose = Promise.withResolvers<void>();
	const persist = TurnRecovery.prototype.persistTerminalEmptyErrorTurn;
	const closing = spyOn(TurnRecovery.prototype, "persistTerminalEmptyErrorTurn").mockImplementation(
		async function (this: TurnRecovery, message) {
			const persisted = await persist.call(this, message);
			if (held >= failedLocally) return persisted;
			held++;
			if (held === 1) {
				closeStarted.resolve();
				await close.promise;
			} else {
				secondCloseStarted.resolve();
				await secondClose.promise;
			}
			return persisted;
		},
	);
	let retries = 0;
	let readSecond = false;
	const retryPromise = Object.getOwnPropertyDescriptor(TurnRecovery.prototype, "retryPromise");
	if (!retryPromise?.get) throw new Error("TurnRecovery.retryPromise is no longer a getter");
	const readRetry = retryPromise.get;
	Object.defineProperty(TurnRecovery.prototype, "retryPromise", {
		...retryPromise,
		get(this: TurnRecovery) {
			const value = readRetry.call(this);
			if (value && retries === 2) readSecond = true;
			return value;
		},
	});
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retries++;
	});
	const tracked: Promise<unknown>[] = [];
	cleanups.push(async () => {
		close.resolve();
		secondClose.resolve();
		Object.defineProperty(TurnRecovery.prototype, "retryPromise", retryPromise);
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
		releaseClose: () => {
			readSecond = false;
			close.resolve();
		},
		retriesStarted: () => retries,
		readSecondSaga: () => readSecond,
		secondCloseStarted: secondCloseStarted.promise,
		releaseSecondClose: () => secondClose.resolve(),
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
	await untilElapsed(
		() => !session.hasPostPromptWork && session.admissionStateForTests().bracketsWaitingOnRetry === 1,
	);
}

/**
 * Starts a triggered custom turn and returns once its bracket waits on a saga nothing closes; `resolveRetry()` ends that
 * saga from then on. An abort does not end a wait already parked on the saga, this one or a prompt's: a wait reads the
 * prompt generation only once the saga it parked on settles.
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
	for (let turn = 0; turn < 50; turn++) await setImmediate();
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
	for (let turn = 0; turn < 50; turn++) await setImmediate();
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
	for (let turn = 0; turn < 50; turn++) await setImmediate();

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
	for (let turn = 0; turn < 50; turn++) await setImmediate();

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
		for (let turn = 0; turn < 50; turn++) await setImmediate();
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
		// The abort has ended the saga (`abortRetry`) and the bracket with it: no bracket waits, as on the parent.
		await session.deliverIrcMessage(peerMessage("abort-1", "ABORT_UNWIND_BODY"));
	} finally {
		release.resolve();
		goal.mockRestore();
		await abort;
	}
	await until(() => calls().some(body => body.includes("ABORT_UNWIND_BODY")));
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
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		expect(calls()).toHaveLength(callsBefore);
	} finally {
		setup.proceed();
		await next;
	}
	await session.waitForIdle();
	expect(runs()).toBe(runsBefore + 1);
	expect(calls()).toHaveLength(callsBefore + 1);
	expect(calls()[callsBefore]).toContain("NEXT_PROMPT");
	expect(calls()[callsBefore]).toContain("AFTER_SAGA_BODY");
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
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		expect(calls()).toHaveLength(callsBefore);
	} finally {
		setup.proceed();
		await next;
	}
	await session.waitForIdle();
	expect(runs()).toBe(runsBefore + 1);
	expect(calls()).toHaveLength(callsBefore + 1);
	expect(calls()[callsBefore]).toContain("NEXT_PROMPT");
	expect(calls()[callsBefore]).toContain("AFTER_ABORT_BODY");
});

it("holds a message for an abort that is unwinding while a retry's close keeps the bracket it is ending on the saga", async () => {
	const stall = await createRetryStall();
	const { session, calls } = stall;
	await stallCustomTurnOnRetry(stall);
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
	const starts = traceTurnStarts();
	const abort = session.abort({ reason: "test interrupt" });
	try {
		// The abort has not reset the brackets yet, and the custom turn's bracket still waits on the saga the held close
		// keeps open: every open bracket waits on a saga, but the abort's unwind reaches a boundary.
		await aborting.promise;
		expect(session.admissionStateForTests().bracketsWaitingOnRetry).toBe(1);
		expect(await session.deliverIrcMessage(peerMessage("unwinding-1", "UNWINDING_BODY"))).toBe("injected");
		expect(starts()).toEqual([]);
		expect(calls()).toHaveLength(1);
	} finally {
		release.resolve();
		goal.mockRestore();
		await abort;
	}
	// The abort's own drain takes the message once the abort ends: one request, one copy.
	await untilElapsed(() => calls().some(body => body.includes("UNWINDING_BODY")));
	expect(calls()).toHaveLength(2);
	expect(messagesWith(session, "UNWINDING_BODY")).toBe(1);
	expect(starts()).toEqual([]);
});

it("does not count a bracket an abort ended, which its retry's close hands to a later saga, against a prompt begun since", async () => {
	const stall = await createRetryStall({ secondRetry: true, holdSecondClose: true });
	const { session, modelRegistry, calls } = stall;
	await stallCustomTurnOnRetry(stall);
	// The abort resets the brackets and moves the epoch on; the custom turn's wait goes on under the held close.
	await session.abort({ reason: "test interrupt" });
	expect(session.isStreaming).toBe(false);
	expect(session.admissionStateForTests().bracketsWaitingOnRetry).toBe(1);
	// A run outside every bracket ends on a second transient error: a second saga opens, and its continuation fails
	// before a request.
	const rival = session.agent.prompt({ role: "user", content: "RIVAL_RUN", timestamp: Date.now() });
	stall.track(rival);
	await untilElapsed(() => stall.retriesStarted() === 2 && !session.hasPostPromptWork && session.isRetrying);
	// The first saga ends. The second retry's close starts after it and is held too, so the second saga stays open with
	// no continuation tracked, and the bracket the abort ended waits on it: a wait from the epoch before.
	stall.releaseClose();
	await stall.secondCloseStarted;
	await untilElapsed(stall.readSecondSaga);
	expect(session.admissionStateForTests().bracketsWaitingOnRetry).toBe(1);
	const callsBefore = calls().length;
	const starts = traceTurnStarts();
	const setup = holdPromptSetup(modelRegistry);
	const next = session.prompt("NEXT_PROMPT");
	stall.track(next);
	try {
		await setup.entered;
		// The prompt's bracket is the one open bracket of this epoch, and it waits on nothing: its turn takes the message.
		expect(await session.deliverIrcMessage(peerMessage("stale-wait-1", "STALE_WAIT_BODY"))).toBe("injected");
		expect(starts()).toEqual([]);
		expect(calls()).toHaveLength(callsBefore);
	} finally {
		setup.proceed();
	}
	await untilElapsed(() => calls().some(body => body.includes("STALE_WAIT_BODY")));
	expect(calls()).toHaveLength(callsBefore + 1);
	expect(calls()[callsBefore]).toContain("NEXT_PROMPT");
	expect(calls()[callsBefore]).toContain("STALE_WAIT_BODY");
	expect(starts()).toEqual([]);
	// The prompt's bracket waits on the second saga now: let its close finish.
	stall.releaseSecondClose();
	await next;
});

it("runs a command's wake outside the command's admission, and holds a later message for the command until it returns", async () => {
	const handled = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const stall = await createRetryStall({
		command: async session => {
			// No bracket is open: the wake starts, though input is admitted.
			expect(await session.deliverIrcMessage(peerMessage("command-1", "COMMAND_BODY"))).toBe("woken");
			handled.resolve();
			await finish.promise;
		},
	});
	// Runs before the stall's cleanup, which awaits the command.
	cleanups.push(() => finish.resolve());
	const { session, calls } = stall;
	const holds = traceHolds();
	const starts = traceTurnStarts();
	const command = session.prompt("/deliver");
	stall.track(command);
	await handled.promise;
	await stall.closeStarted;
	await untilElapsed(
		() => session.admissionStateForTests().bracketsWaitingOnRetry === 1 && !session.hasPostPromptWork,
	);
	// The wake's bracket waits on the saga. The wake is not the command's work, so the command does not wait.
	expect(session.admissionStateForTests()).toEqual({
		admitted: 1,
		admissionsWaitingOnRetry: 0,
		bracketsWaitingOnRetry: 1,
		inAdmission: false,
	});
	// Every open bracket waits on a saga, and the admitted command goes first: a later message waits for it.
	expect(await session.deliverIrcMessage(peerMessage("command-2", "COMMAND_LATER_BODY"))).toBe("injected");
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	expect(holds()).toContainEqual({ reason: "admitted-submission", location: "bridge-aside", ids: ["command-2"] });
	expect(calls()).toHaveLength(1);
	expect(starts()).toEqual([]);
	// The command returns with no turn: its end rechecks, and the held message starts its turn.
	finish.resolve();
	expect(await command).toBe(false);
	await untilElapsed(() => calls().some(body => body.includes("COMMAND_LATER_BODY")));
	expect(calls()).toHaveLength(2);
	expect(starts()).toEqual([{ brackets: 1 }]);
	expect(messagesWith(session, "COMMAND_LATER_BODY")).toBe(1);
});

it("starts a turn for a message whose wake waited out a compaction on a session whose prompt waits on a saga", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	// A compaction runs as the message arrives: the wake waits it out, then decides afresh.
	const compaction = Promise.withResolvers<void>();
	let checks = 0;
	const replacement = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() =>
		++checks === 1 ? compaction.promise : undefined,
	);
	cleanups.push(() => {
		compaction.resolve();
		replacement.mockRestore();
	});

	expect(await session.deliverIrcMessage(peerMessage("compacted-1", "COMPACTED_BODY"))).toBe("woken");
	expect(checks).toBe(1);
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
		for (let turn = 0; turn < 50; turn++) await setImmediate();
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
	const holds = traceHolds();
	await session.deliverIrcMessage(peerMessage("unassigned-1", "UNASSIGNED_BODY", "UnassignedChild"));
	await until(() => holds().length > 0);
	expect(holds()).toEqual([{ reason: "awaiting-assignment", location: "parked-wake", ids: ["unassigned-1"] }]);
	// No bracket is open: the session is idle, and no record waits for a boundary the task's end could stand in for.
	expect(session.isStreaming).toBe(false);
	const task = Promise.withResolvers<void>();
	session.trackPostPromptTaskForTests(task.promise);
	task.resolve();
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	// Still parked for the assignment, with its one line: nothing took it out of its queue to decide again.
	expect(holds()).toHaveLength(1);
	expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
	expect(calls()).toEqual([]);
	expect(runs()).toBe(0);
});

it("logs a message a driven run holds once, though a post-prompt task ends while that run's turn streams", async () => {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let first = true;
	const harness = await createSession({
		agentId: "DrivenLiveChild",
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
	registerSubagent("DrivenLiveChild", "DrivenLiveParent");
	const { session, calls, runs } = harness;
	const release = session.holdIrcWakes();
	const holds = traceHolds();
	// Idle under the hold: the wake parks the message for a turn of its own.
	await session.deliverIrcMessage(peerMessage("driven-live-1", "DRIVEN_LIVE_BODY", "DrivenLiveChild"));
	await until(() => holds().length > 0);
	expect(holds()).toEqual([{ reason: "wake-hold", location: "parked-wake", ids: ["driven-live-1"] }]);
	const run = session.prompt("work");
	try {
		await started.promise;
		// The run's turn streams, so its boundary comes: the task's end decides nothing about the parked message.
		const task = Promise.withResolvers<void>();
		session.trackPostPromptTaskForTests(task.promise);
		task.resolve();
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		expect(holds()).toHaveLength(1);
	} finally {
		gate.resolve();
		await run;
	}
	expect(calls().some(body => body.includes("DRIVEN_LIVE_BODY"))).toBe(false);
	release();
	await until(() => calls().some(body => body.includes("DRIVEN_LIVE_BODY")));
	expect(runs()).toBe(2);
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

/** Makes the model router refuse every request: its one route is cooling for an hour. */
function blockRoutes(): { checks: () => number; restore: () => void } {
	const route = spyOn(ModelRouter.prototype, "choose").mockImplementation(async () => ({
		kind: "blocked",
		cooling: { route: "anthropic/claude-sonnet-4-5", untilMs: Date.now() + 3_600_000, cause: "429" },
	}));
	cleanups.push(() => route.mockRestore());
	return { checks: () => route.mock.calls.length, restore: () => route.mockRestore() };
}

/** Runs one turn, outside every prompt bracket, that ends on the route stop {@link blockRoutes} makes. */
async function endRunOnRouteStop(session: AgentSession): Promise<void> {
	await session.agent.prompt({ role: "user", content: "COOLING_RUN", timestamp: Date.now() });
	await until(() => session.lastRouteStop?.code === "model_cooldown" && !session.hasPostPromptWork);
}

/** Holds the next IRC wake at the start of its setup, once its bracket is open. */
function holdWakeSetup(session: AgentSession): { entered: Promise<void>; proceed: () => void } {
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const settled = session.whenWorkPoolYieldSettled.bind(session);
	const spy = spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(async () => {
		entered.resolve();
		await proceed.promise;
		return settled();
	});
	cleanups.push(() => {
		proceed.resolve();
		spy.mockRestore();
	});
	return { entered: entered.promise, proceed: () => proceed.resolve() };
}

it("starts the wake for a message held through a task begun before the prompt waited on its saga outside the prompt's work", async () => {
	const inAdmission: boolean[] = [];
	const task = Promise.withResolvers<void>();
	cleanups.push(() => task.resolve());
	// Set once the session exists; the stream reads it on each request.
	const ref: { host?: AgentSession } = {};
	const harness = await createSession({
		streamFn:
			stream =>
			async (...args) => {
				const own = ref.host;
				if (own) {
					inAdmission.push(own.admissionStateForTests().inAdmission);
					// Tracked during the prompt's request, in its admitted work, before its bracket waits on the saga.
					if (inAdmission.length === 1) own.trackPostPromptTaskForTests(task.promise);
				}
				return stream(...args);
			},
	});
	ref.host = harness.session;
	const { session, calls, runs } = harness;
	let ended = false;
	const saga = fakeSaga(() => ended, { armed: false });
	cleanups.push(
		session.agent.subscribe(event => {
			if (event.type === "agent_end") ended = true;
		}),
	);
	void session.prompt("work").catch(() => {});
	await until(() => session.admissionStateForTests().bracketsWaitingOnRetry === 1);
	expect(session.hasPostPromptWork).toBe(true);
	saga.arm();
	expect(await session.deliverIrcMessage(peerMessage("task-first-1", "TASK_FIRST_BODY"))).toBe("injected");
	expect(calls()).toHaveLength(1);
	// The task's end runs in the prompt's admitted work; the wake it starts runs outside it.
	task.resolve();
	await until(() => calls().some(body => body.includes("TASK_FIRST_BODY")));
	expect(runs()).toBe(2);
	expect(inAdmission).toEqual([true, false]);
});

it("holds a message to an idle session whose last run ended on a route stop for the next prompt, which carries it once", async () => {
	const { session, calls, runs } = await createSession();
	const routes = blockRoutes();
	await endRunOnRouteStop(session);
	expect(session.isStreaming).toBe(false);
	const checksBefore = routes.checks();
	const runsBefore = runs();
	const holds = traceHolds();
	// A turn now would end on the route stop at once: the message waits in the queue.
	expect(await session.deliverIrcMessage(peerMessage("idle-route-1", "IDLE_ROUTE_BODY"))).toBe("injected");
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	expect(holds()).toEqual([{ reason: "route-stopped", location: "bridge-aside", ids: ["idle-route-1"] }]);
	expect(routes.checks()).toBe(checksBefore);
	expect(runs()).toBe(runsBefore);
	expect(messagesWith(session, "IDLE_ROUTE_BODY")).toBe(0);
	// The next prompt starts a run, which lifts the stop, and takes the message along.
	routes.restore();
	await session.prompt("NEXT_PROMPT");
	await session.waitForIdle();
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("NEXT_PROMPT");
	expect(calls()[0]).toContain("IDLE_ROUTE_BODY");
	expect(messagesWith(session, "IDLE_ROUTE_BODY")).toBe(1);
});

it("holds a message to a stalled session whose last run ended on a route stop, as to an idle one", async () => {
	const stall = await createRetryStall();
	const { session, calls } = stall;
	await stallCustomTurnOnRetry(stall);
	const routes = blockRoutes();
	await endRunOnRouteStop(session);
	expect(session.admissionStateForTests().bracketsWaitingOnRetry).toBe(1);
	expect(calls()).toHaveLength(1);
	const checksBefore = routes.checks();
	const holds = traceHolds();
	const starts = traceTurnStarts();
	expect(await session.deliverIrcMessage(peerMessage("stalled-route-1", "STALLED_ROUTE_BODY"))).toBe("injected");
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	expect(holds()).toEqual([{ reason: "route-stopped", location: "bridge-aside", ids: ["stalled-route-1"] }]);
	expect(starts()).toEqual([]);
	// The saga ends and its bracket closes: the settle drain finds the stop in place and starts no run.
	stall.releaseClose();
	await untilElapsed(() => !session.isStreaming);
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	expect(routes.checks()).toBe(checksBefore);
	expect(calls()).toHaveLength(1);
	routes.restore();
	const next = session.prompt("NEXT_PROMPT");
	stall.track(next);
	await next;
	await session.waitForIdle();
	expect(calls()).toHaveLength(2);
	expect(calls()[1]).toContain("NEXT_PROMPT");
	expect(calls()[1]).toContain("STALLED_ROUTE_BODY");
	expect(messagesWith(session, "STALLED_ROUTE_BODY")).toBe(1);
});

it("holds a wake whose setup outlasts the start of a route stop, rather than start a turn that ends on it", async () => {
	const { session, calls, runs } = await createSession();
	const setup = holdWakeSetup(session);
	expect(await session.deliverIrcMessage(peerMessage("setup-route-1", "SETUP_ROUTE_BODY"))).toBe("woken");
	await setup.entered;
	// A run outside the wake's bracket ends on a route stop while the wake prepares.
	const routes = blockRoutes();
	await endRunOnRouteStop(session);
	const checksBefore = routes.checks();
	const runsBefore = runs();
	const holds = traceHolds();
	setup.proceed();
	await until(() => !session.isStreaming);
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	expect(holds()).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["setup-route-1"] },
		{ reason: "route-stopped", location: "bridge-aside", ids: ["setup-route-1"] },
	]);
	expect(routes.checks()).toBe(checksBefore);
	expect(runs()).toBe(runsBefore);
	expect(calls()).toEqual([]);
	routes.restore();
	await session.prompt("NEXT_PROMPT");
	await session.waitForIdle();
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("SETUP_ROUTE_BODY");
	expect(messagesWith(session, "SETUP_ROUTE_BODY")).toBe(1);
});

it("holds a wake whose setup outlasts the start of a post-prompt task beside a stalled bracket, until that task ends", async () => {
	const harness = await createSession();
	await stallAfterRun(harness);
	const { session, calls, runs } = harness;
	const runsBefore = runs();
	const setup = holdWakeSetup(session);
	expect(await session.deliverIrcMessage(peerMessage("setup-task-1", "SETUP_TASK_BODY"))).toBe("woken");
	await setup.entered;
	// A continuation or a maintenance pass becomes due while the wake prepares: it reaches a boundary of its own.
	const task = Promise.withResolvers<void>();
	cleanups.push(() => task.resolve());
	session.trackPostPromptTaskForTests(task.promise);
	const holds = traceHolds();
	setup.proceed();
	await until(() => holds().length === 2);
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	expect(holds()).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["setup-task-1"] },
		{ reason: "streaming", location: "bridge-aside", ids: ["setup-task-1"] },
	]);
	expect(runs()).toBe(runsBefore);
	expect(calls().some(body => body.includes("SETUP_TASK_BODY"))).toBe(false);
	// The task ends with nothing left that reaches a boundary: the held message starts its turn then.
	task.resolve();
	await until(() => calls().some(body => body.includes("SETUP_TASK_BODY")));
	expect(runs()).toBe(runsBefore + 1);
	expect(messagesWith(session, "SETUP_TASK_BODY")).toBe(1);
});

it("holds a wake that waited out a compaction while a retry sleeps out its backoff, so the resend goes first", async () => {
	const stall = await createRetryStall({ secondRetry: true });
	const { session, calls } = stall;
	await stallCustomTurnOnRetry(stall);
	const compaction = Promise.withResolvers<void>();
	const replacement = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementationOnce(
		() => compaction.promise,
	);
	const backoff = Promise.withResolvers<void>();
	const backoffEntered = Promise.withResolvers<void>();
	let gated = false;
	const sleepLong = retryUtils.sleepLong;
	const timer = spyOn(retryUtils, "sleepLong").mockImplementation((delay, signal, options) => {
		if (gated || stall.retriesStarted() !== 2 || delay > 100 || !signal || options) {
			return sleepLong(delay, signal, options);
		}
		gated = true;
		backoffEntered.resolve();
		return backoff.promise;
	});
	cleanups.push(() => {
		compaction.resolve();
		backoff.resolve();
		timer.mockRestore();
		replacement.mockRestore();
	});
	expect(await session.deliverIrcMessage(peerMessage("backoff-1", "BEFORE_RETRY_BODY"))).toBe("woken");
	expect(session.ircWakesPending).toBe(true);
	// A run outside every bracket ends on a second transient error: its retry sleeps out its backoff.
	const rival = session.agent.prompt({ role: "user", content: "RETRYING_RUN", timestamp: Date.now() });
	stall.track(rival);
	await backoffEntered.promise;
	expect(session.hasPostPromptWork).toBe(true);
	expect(calls()).toHaveLength(2);
	expect(await session.deliverIrcMessage(peerMessage("backoff-2", "DURING_RETRY_BODY"))).toBe("injected");
	// The compaction ends during the backoff: the wake holds for the retry, whose resend goes first.
	const holds = traceHolds();
	compaction.resolve();
	await untilElapsed(() =>
		holds().some(hold => JSON.stringify(hold) === JSON.stringify({ reason: "streaming", location: "bridge-aside", ids: ["backoff-1"] })),
	);
	expect(calls()).toHaveLength(2);
	backoff.resolve();
	await untilElapsed(() => calls().length >= 4 && !session.agent.state.isStreaming && !session.hasPostPromptWork);
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	// The resend goes out first and carries neither message, as it carries none delivered during the backoff; one
	// request after it carries both, once each.
	expect(calls()).toHaveLength(4);
	expect(calls()[2]).toContain("RETRYING_RUN");
	expect(calls()[2]).not.toContain("BEFORE_RETRY_BODY");
	expect(calls()[2]).not.toContain("DURING_RETRY_BODY");
	expect(calls()[3]).toContain("BEFORE_RETRY_BODY");
	expect(calls()[3]).toContain("DURING_RETRY_BODY");
	expect(messagesWith(session, "BEFORE_RETRY_BODY")).toBe(1);
	expect(messagesWith(session, "DURING_RETRY_BODY")).toBe(1);
});

it("holds a wake whose setup outlasts the start of a command beside a stalled bracket, until the command returns", async () => {
	const commandStarted = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const stall = await createRetryStall({
		command: async () => {
			commandStarted.resolve();
			await finish.promise;
		},
	});
	// Runs before the stall's cleanup, which awaits the command.
	cleanups.push(() => finish.resolve());
	const { session, calls } = stall;
	await stallCustomTurnOnRetry(stall);
	const setup = holdWakeSetup(session);
	const starts = traceTurnStarts();
	expect(await session.deliverIrcMessage(peerMessage("setup-admitted-1", "SETUP_ADMITTED_BODY"))).toBe("woken");
	await setup.entered;
	const command = session.prompt("/deliver");
	stall.track(command);
	await commandStarted.promise;
	const holds = traceHolds();
	setup.proceed();
	await untilElapsed(() => holds().length === 2);
	for (let turn = 0; turn < 50; turn++) await setImmediate();
	expect(holds()).toEqual([
		{ reason: "turn-setup", location: "wake-batch", ids: ["setup-admitted-1"] },
		{ reason: "admitted-submission", location: "bridge-aside", ids: ["setup-admitted-1"] },
	]);
	expect(calls()).toHaveLength(1);
	expect(starts()).toEqual([{ brackets: 1 }]);
	// The command returns with no turn: its end rechecks, and the message starts its turn.
	finish.resolve();
	expect(await command).toBe(false);
	await untilElapsed(() => calls().some(body => body.includes("SETUP_ADMITTED_BODY")));
	expect(calls()).toHaveLength(2);
	// One turn start per wake: the held wake's own end started none while the command ran.
	expect(starts()).toEqual([{ brackets: 1 }, { brackets: 2 }]);
	expect(messagesWith(session, "SETUP_ADMITTED_BODY")).toBe(1);
});
