/**
 * Contract: a stop replays the advisor cards it withdrew into the transcript, and must not
 * write them into a run it never ended.
 *
 * `#preserveAdvisorCard` falls through to `#recordWithoutTurn`, which emits every record
 * through `agent.emitExternalEvent`. That call sets `state.streamMessage` to the card on
 * `message_start`, then clears it and appends the card on `message_end`. So recording a card
 * while an unrelated, newer run is streaming drops that run's partial assistant message from
 * the session state and splices the card into its transcript ahead of its own reply.
 *
 * Three things have to line up for the overlap, and each one is a seam an earlier attempt got
 * wrong:
 *  - The unrelated prompt must be admitted after the stop began, so it carries a newer
 *    generation and claims the core the moment the stopped run leaves it.
 *  - The card must arrive AFTER that prompt ran. A prompt drains the hidden next-prompt queue
 *    and sends what it finds as its own input, so a card parked before it never reaches the
 *    stop's replay at all.
 *  - The stop must be held past its `agent_end` drain, not inside it. `#activeAgentPromptGeneration`
 *    moves on `agent_start` in the same event dispatch that runs the stopped run's `agent_end`
 *    handlers, so a hold in an extension hook keeps the generation from ever moving and hides
 *    the fault. Holding `GoalRuntime.onTaskAborted` sits after that drain and before the replay.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import { Agent, type AgentEvent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const BOUND_MS = 10_000;
const ADVISOR_TYPE = "advisor";
const STOPPED_PROMPT = "The run the user stops.";
const UNRELATED_PROMPT = "An unrelated run.";
const NEXT_PROMPT = "The prompt that arrives before the last stop leaves.";
const LIVE_PARTIAL = "the unrelated run is still writing this";
const CARD = "withdrawn while the run tore down";
const NEIGHBOUR_TYPE = "test-hidden-context";
const NEIGHBOUR = "ordinary hidden next-turn context";
const TRIGGERED_TYPE = "test-triggered-message";
const TRIGGERED = "the message whose own turn the preflight never gave it";
const QUEUE_RUN = "The run the card is queued behind, with no stop in sight.";
const HOLDING_PROMPT = "The prompt whose take a stop interrupts.";
const HANDBACK_CARD = "queued with no stop, then handed back by the take the stop interrupted";
const noop = (): void => {};

let active: { session: AgentSession; auth: AuthStorage; temp: TempDir; restore: () => void } | undefined;

afterEach(async () => {
	active?.restore();
	await active?.session.dispose().catch(noop);
	active?.auth.close();
	await active?.temp.remove().catch(noop);
	active = undefined;
});

function assistant(text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function advisorCard(content: string) {
	return {
		customType: ADVISOR_TYPE,
		content,
		display: true,
		attribution: "agent" as const,
		details: { notes: [{ note: content, severity: "concern" as const }] },
	};
}

function isAdvisorCard(message: AgentMessage): boolean {
	return message.role === "custom" && "customType" in message && message.customType === ADVISOR_TYPE;
}

function isNeighbour(message: AgentMessage): boolean {
	return message.role === "custom" && "customType" in message && message.customType === NEIGHBOUR_TYPE;
}

function isTriggered(message: AgentMessage): boolean {
	return message.role === "custom" && "customType" in message && message.customType === TRIGGERED_TYPE;
}

/** Text of a live message, whatever kind of message the agent currently holds. */
function liveText(message: AgentMessage | null | undefined): string | undefined {
	if (!message || !("content" in message)) return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	return content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

it("keeps an unrelated newer run's live partial when a stop replays its advisor card", async () => {
	const temp = TempDir.createSync("@pi-advisor-card-overlap-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model to exist");

	const stoppedStreaming = Promise.withResolvers<void>();
	const partialLive = Promise.withResolvers<void>();
	// Ends the unrelated reply, so the card's recording can be read after that run is over.
	const releaseUnrelated = Promise.withResolvers<void>();
	// The stop, held after its agent_end drain and before it replays the cards it withdrew.
	const settling = Promise.withResolvers<void>();
	const releaseSettle = Promise.withResolvers<void>();
	let held = false;
	const callLog: string[] = [];

	const onTaskAborted = GoalRuntime.prototype.onTaskAborted;
	const spy = spyOn(GoalRuntime.prototype, "onTaskAborted");
	spy.mockImplementation(async function (
		this: GoalRuntime,
		options?: { reason?: "interrupted" | "internal" },
	): Promise<void> {
		if (!held) {
			held = true;
			settling.resolve();
			await releaseSettle.promise;
		}
		return onTaskAborted.call(this, options);
	});

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (_model, context, options) => {
			const stream = new AssistantMessageEventStream();
			const seen = JSON.stringify(context.messages ?? []);
			const which = seen.includes(UNRELATED_PROMPT)
				? "unrelated"
				: seen.includes(STOPPED_PROMPT)
					? "stopped"
					: "side";
			callLog.push(which);
			const signal = options?.signal;
			queueMicrotask(() => {
				if (which === "side") {
					stream.push({ type: "done", reason: "stop", message: assistant("side call") });
					return;
				}
				stream.push({ type: "start", partial: assistant("") });
				if (which === "stopped") {
					// The run the user stops: nothing written yet, and it ends only on the abort.
					stoppedStreaming.resolve();
				} else {
					// The unrelated run: a partial that terminates only when the test says so, so it is
					// still streaming when the stop reaches its card replay.
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: LIVE_PARTIAL,
						partial: assistant(LIVE_PARTIAL),
					});
					void releaseUnrelated.promise.then(() => {
						stream.push({ type: "done", reason: "stop", message: assistant(LIVE_PARTIAL) });
					});
				}
				signal?.addEventListener(
					"abort",
					() => {
						stream.push({
							type: "error",
							reason: "aborted",
							error: assistant(which === "stopped" ? "" : LIVE_PARTIAL, "aborted"),
						});
					},
					{ once: true },
				);
			});
			return stream;
		},
	});
	// The agent installs the partial as it reads the stream; this is the signal that it has.
	agent.subscribe((event: AgentEvent) => {
		if (event.type !== "message_start" && event.type !== "message_update") return;
		if (liveText(event.message) === LIVE_PARTIAL) partialLive.resolve();
	});

	const sessionManager = SessionManager.inMemory();
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
	});
	active = { session, auth, temp, restore: () => spy.mockRestore() };

	const stopped = session.prompt(STOPPED_PROMPT);
	void stopped.catch(noop);
	await withTimeout(stoppedStreaming.promise, BOUND_MS, "The stopped run never reached the provider");

	const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
	void stopping.catch(noop);
	await withTimeout(settling.promise, BOUND_MS, "The stop never reached its settle step");

	// The core is free inside the stop's unwind, so a prompt the stop never ended claims it.
	const unrelated = session.prompt(UNRELATED_PROMPT);
	void unrelated.catch(noop);
	await withTimeout(partialLive.promise, BOUND_MS, "The unrelated run never streamed its partial");

	// A suppressed advisor delivery parks hidden behind that run, so it is the stop's to replay.
	// An ordinary hidden next-turn message sits in the same queue: it is the control for the flush,
	// which must take the card the stop parked and leave its neighbour to ride the next prompt.
	await session.sendCustomMessage(advisorCard(CARD), { deliverAs: "nextTurn", triggerTurn: false });
	await session.sendCustomMessage(
		{ customType: NEIGHBOUR_TYPE, content: NEIGHBOUR, display: true },
		{ deliverAs: "nextTurn", triggerTurn: false },
	);
	expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(0);

	releaseSettle.resolve();
	await withTimeout(stopping, BOUND_MS, "The stop never finished");

	// The stop has replayed its card by now. The unrelated run it never ended keeps its live
	// partial, and no card was spliced into that run's transcript ahead of its own reply.
	expect({
		live: liveText(session.agent.state.streamMessage),
		cards: session.agent.state.messages.filter(isAdvisorCard).length,
		agentStreaming: session.agent.state.isStreaming,
		calls: callLog.join(","),
	}).toEqual({ live: LIVE_PARTIAL, cards: 0, agentStreaming: true, calls: "stopped,unrelated" });

	// The card is owed a record, not a later prompt's input. Once that reply is over it is written
	// exactly once, after the reply, without starting or joining a turn, and the session reports
	// nothing queued - which is what the RPC `session_settled` wait reads.
	releaseUnrelated.resolve();
	await withTimeout(unrelated, BOUND_MS, "The unrelated run never finished");
	await withTimeout(session.waitForIdle(), BOUND_MS, "The session never went idle");
	const cards = session.agent.state.messages.filter(isAdvisorCard);
	const recorded = cards[0];
	const startedTurn = recorded && "startedTurn" in recorded ? recorded.startedTurn : undefined;
	const persisted = sessionManager
		.getBranch()
		.filter(entry => entry.type === "custom_message" && entry.customType === ADVISOR_TYPE);
	expect({
		cards: cards.length,
		startedTurn,
		lastTwo: session.agent.state.messages.slice(-2).map(message => message.role),
		persisted: persisted.length,
		queued: session.queuedMessageCount,
		neighbourRecorded: session.agent.state.messages.filter(isNeighbour).length,
		calls: callLog.join(","),
	}).toEqual({
		cards: 1,
		startedTurn: undefined,
		lastTwo: ["assistant", "custom"],
		persisted: 1,
		queued: 0,
		neighbourRecorded: 0,
		calls: "stopped,unrelated",
	});
}, 30_000);

/**
 * The same defect one list further in. A message that asked for its own turn, whose usage
 * preflight an abort ended, is kept in the transcript without a turn — through the same
 * `#recordWithoutTurn`, so it splices into whatever run claimed the core while that preflight
 * waited, exactly as the stop's card did.
 *
 * Two seams decide the shape of this row:
 *  - `#promptAgentInitiatedMessage` opens its own in-flight bracket, so the session reads as
 *    streaming for the whole call whatever the agent is doing. A prompt submitted then queues
 *    rather than claiming the core, which is why the abort comes first: it zeroes that bracket
 *    (`#resetInFlight`) and ends the preflight in one move, and the prompt after it starts a run
 *    the triggered message is no part of. The park therefore cannot ask `isStreaming`; it asks
 *    `agent.state.isStreaming`, the question about a RUN.
 *  - The preflight's only await is `TurnRecovery.maybeApplyUsageAwareFallback`, so holding that
 *    holds the window open. The abort lands inside it, and releasing it returns a refused turn.
 */
it("records a triggered message whose preflight an abort ended, after the run that claimed the core", async () => {
	const temp = TempDir.createSync("@pi-advisor-card-triggered-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model to exist");

	const partialLive = Promise.withResolvers<void>();
	const releaseUnrelated = Promise.withResolvers<void>();
	// The triggered message's usage preflight, held inside its one await.
	const preflightHeld = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	let held = false;
	const callLog: string[] = [];

	const maybeApplyUsageAwareFallback = TurnRecovery.prototype.maybeApplyUsageAwareFallback;
	const spy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback");
	spy.mockImplementation(async function (
		this: TurnRecovery,
		signal: AbortSignal,
		confirmer?: Parameters<typeof maybeApplyUsageAwareFallback>[1],
	): Promise<boolean> {
		if (held) return maybeApplyUsageAwareFallback.call(this, signal, confirmer);
		held = true;
		preflightHeld.resolve();
		await releasePreflight.promise;
		// No fallback was committed; the aborted signal below is what refuses the turn.
		return false;
	});

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (_model, context, options) => {
			const stream = new AssistantMessageEventStream();
			const which = JSON.stringify(context.messages ?? []).includes(UNRELATED_PROMPT) ? "unrelated" : "side";
			callLog.push(which);
			const signal = options?.signal;
			queueMicrotask(() => {
				if (which === "side") {
					stream.push({ type: "done", reason: "stop", message: assistant("side call") });
					return;
				}
				stream.push({ type: "start", partial: assistant("") });
				stream.push({
					type: "text_delta",
					contentIndex: 0,
					delta: LIVE_PARTIAL,
					partial: assistant(LIVE_PARTIAL),
				});
				void releaseUnrelated.promise.then(() => {
					stream.push({ type: "done", reason: "stop", message: assistant(LIVE_PARTIAL) });
				});
				signal?.addEventListener(
					"abort",
					() => {
						stream.push({ type: "error", reason: "aborted", error: assistant(LIVE_PARTIAL, "aborted") });
					},
					{ once: true },
				);
			});
			return stream;
		},
	});
	agent.subscribe((event: AgentEvent) => {
		if (event.type !== "message_start" && event.type !== "message_update") return;
		if (liveText(event.message) === LIVE_PARTIAL) partialLive.resolve();
	});

	const sessionManager = SessionManager.inMemory();
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
	});
	active = { session, auth, temp, restore: () => spy.mockRestore() };

	const triggered = session.sendCustomMessage(
		{ customType: TRIGGERED_TYPE, content: TRIGGERED, display: true },
		{ deliverAs: "nextTurn", triggerTurn: true },
	);
	void triggered.catch(noop);
	await withTimeout(preflightHeld.promise, BOUND_MS, "The triggered message never reached its usage preflight");

	// Not awaited: this stop's own unwind waits for the call the preflight is holding open.
	const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
	void stopping.catch(noop);
	// `#promptAgentInitiatedMessage`'s own in-flight bracket reads as streaming until the stop's
	// `#resetInFlight` zeroes it, and a prompt submitted before that queues instead of claiming the
	// core. This is the wake that reset sends.
	await withTimeout(session.waitForStreamEnd(), BOUND_MS, "The stop never released the core");

	const unrelated = session.prompt(UNRELATED_PROMPT);
	void unrelated.catch(noop);
	await withTimeout(partialLive.promise, BOUND_MS, "The unrelated run never streamed its partial");

	releasePreflight.resolve();
	await withTimeout(triggered, BOUND_MS, "The triggered send never finished");

	// Parked, not spliced: the run that claimed the core keeps the partial it is writing.
	expect({
		live: liveText(session.agent.state.streamMessage),
		recorded: session.agent.state.messages.filter(isTriggered).length,
		agentStreaming: session.agent.state.isStreaming,
	}).toEqual({ live: LIVE_PARTIAL, recorded: 0, agentStreaming: true });

	releaseUnrelated.resolve();
	await withTimeout(unrelated, BOUND_MS, "The unrelated run never finished");
	await withTimeout(session.waitForIdle(), BOUND_MS, "The session never went idle");
	const recorded = session.agent.state.messages.filter(isTriggered);
	const startedTurn = recorded[0] && "startedTurn" in recorded[0] ? recorded[0].startedTurn : undefined;
	expect({
		recorded: recorded.length,
		startedTurn,
		lastTwo: session.agent.state.messages.slice(-2).map(message => message.role),
		persisted: sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom_message" && entry.customType === TRIGGERED_TYPE).length,
		calls: callLog.join(","),
	}).toEqual({
		recorded: 1,
		startedTurn: undefined,
		lastTwo: ["assistant", "custom"],
		persisted: 1,
		calls: "unrelated",
	});
}, 30_000);

/**
 * The fourth site on this path. A preparation that throws is caught by `#prepareTriggeredTurn`,
 * which keeps the message in the transcript - through the same `#recordWithoutTurn`, so it erases
 * the partial of whatever run claimed the core while the preparation waited.
 */
it("records a triggered message whose preparation was rejected, after the run that claimed the core", async () => {
	const temp = TempDir.createSync("@pi-advisor-card-prepared-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model to exist");

	const partialLive = Promise.withResolvers<void>();
	const releaseUnrelated = Promise.withResolvers<void>();
	// The triggered message's preparation, held inside `#prepareAgentStart`.
	const preparing = Promise.withResolvers<void>();
	const releasePreparation = Promise.withResolvers<void>();
	let held = false;
	const callLog: string[] = [];

	const applyPendingPrompt = AgentSession.prototype.applyPendingPrompt;
	const spy = spyOn(AgentSession.prototype, "applyPendingPrompt");
	spy.mockImplementation(async function (this: AgentSession, reason: string): Promise<void> {
		if (held || reason !== "stored prompt first request") return applyPendingPrompt.call(this, reason);
		held = true;
		preparing.resolve();
		await releasePreparation.promise;
		throw new Error("The preparation this message needed was rejected");
	});

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (_model, context, options) => {
			const stream = new AssistantMessageEventStream();
			const which = JSON.stringify(context.messages ?? []).includes(UNRELATED_PROMPT) ? "unrelated" : "side";
			callLog.push(which);
			const signal = options?.signal;
			queueMicrotask(() => {
				if (which === "side") {
					stream.push({ type: "done", reason: "stop", message: assistant("side call") });
					return;
				}
				stream.push({ type: "start", partial: assistant("") });
				stream.push({
					type: "text_delta",
					contentIndex: 0,
					delta: LIVE_PARTIAL,
					partial: assistant(LIVE_PARTIAL),
				});
				void releaseUnrelated.promise.then(() => {
					stream.push({ type: "done", reason: "stop", message: assistant(LIVE_PARTIAL) });
				});
				signal?.addEventListener(
					"abort",
					() => {
						stream.push({ type: "error", reason: "aborted", error: assistant(LIVE_PARTIAL, "aborted") });
					},
					{ once: true },
				);
			});
			return stream;
		},
	});
	agent.subscribe((event: AgentEvent) => {
		if (event.type !== "message_start" && event.type !== "message_update") return;
		if (liveText(event.message) === LIVE_PARTIAL) partialLive.resolve();
	});

	const sessionManager = SessionManager.inMemory();
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
	});
	active = { session, auth, temp, restore: () => spy.mockRestore() };

	const triggered = session.sendCustomMessage(
		{ customType: TRIGGERED_TYPE, content: TRIGGERED, display: true },
		{ deliverAs: "nextTurn", triggerTurn: true },
	);
	void triggered.catch(noop);
	await withTimeout(preparing.promise, BOUND_MS, "The triggered message never reached its preparation");

	const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
	void stopping.catch(noop);
	await withTimeout(session.waitForStreamEnd(), BOUND_MS, "The stop never released the core");

	const unrelated = session.prompt(UNRELATED_PROMPT);
	void unrelated.catch(noop);
	await withTimeout(partialLive.promise, BOUND_MS, "The unrelated run never streamed its partial");

	releasePreparation.resolve();
	await withTimeout(triggered.catch(noop), BOUND_MS, "The triggered send never finished");

	expect({
		live: liveText(session.agent.state.streamMessage),
		recorded: session.agent.state.messages.filter(isTriggered).length,
		agentStreaming: session.agent.state.isStreaming,
	}).toEqual({ live: LIVE_PARTIAL, recorded: 0, agentStreaming: true });

	releaseUnrelated.resolve();
	await withTimeout(unrelated, BOUND_MS, "The unrelated run never finished");
	await withTimeout(session.waitForIdle(), BOUND_MS, "The session never went idle");
	const recorded = session.agent.state.messages.filter(isTriggered);
	const startedTurn = recorded[0] && "startedTurn" in recorded[0] ? recorded[0].startedTurn : undefined;
	expect({
		recorded: recorded.length,
		startedTurn,
		lastTwo: session.agent.state.messages.slice(-2).map(message => message.role),
		calls: callLog.join(","),
	}).toEqual({ recorded: 1, startedTurn: undefined, lastTwo: ["assistant", "custom"], calls: "unrelated" });
}, 30_000);

/**
 * The scene the rows below share: a stopped run, two stops each held after its own agent-end
 * cleanup and released separately, an unrelated newer run streaming a partial reply, and an advisor
 * card queued hidden behind that reply. Each row takes it from there, with the card in the hidden
 * next-turn queue and neither stop having replayed it yet. With `queueBeforeStop` the card is
 * queued before the first stop exists and no unrelated run is started: the card reaches the same
 * window from before any stop, where nothing about the send can know a stop will claim it.
 */
async function twoStopScene(queueBeforeStop = false) {
	const temp = TempDir.createSync("@pi-advisor-card-two-stops-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model to exist");

	const stoppedStreaming = Promise.withResolvers<void>();
	const partialLive = Promise.withResolvers<void>();
	const releaseUnrelated = Promise.withResolvers<void>();
	// Two stops, each held after its own agent-end cleanup and released separately.
	const settling = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let stops = 0;
	const callLog: string[] = [];
	// What a prompt's own input carried, counted off the messages its pre-prompt maintenance is
	// handed - which is the take the prompt consumed. The provider request cannot answer this: a
	// card a prompt consumes as its input reaches no part of that request, so a request serialized
	// in the defective build holds no card either.
	let cardsInPromptInput = 0;
	const compaction = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
	const compactionSpy = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded");
	compactionSpy.mockImplementation(async function (this: SessionMaintenance, messages: AgentMessage[]) {
		cardsInPromptInput += messages.filter(isAdvisorCard).length;
		return compaction.call(this, messages);
	});

	const onTaskAborted = GoalRuntime.prototype.onTaskAborted;
	const spy = spyOn(GoalRuntime.prototype, "onTaskAborted");
	spy.mockImplementation(async function (
		this: GoalRuntime,
		options?: { reason?: "interrupted" | "internal" },
	): Promise<void> {
		const index = stops++;
		if (index < settling.length) {
			settling[index]?.resolve();
			await release[index]?.promise;
		}
		return onTaskAborted.call(this, options);
	});

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (_model, context, options) => {
			const stream = new AssistantMessageEventStream();
			const seen = JSON.stringify(context.messages ?? []);
			// Newest first: every later context still holds the earlier prompts.
			const which = seen.includes(NEXT_PROMPT)
				? "next"
				: seen.includes(UNRELATED_PROMPT)
					? "unrelated"
					: seen.includes(STOPPED_PROMPT)
						? "stopped"
						: "side";
			callLog.push(which);
			const signal = options?.signal;
			queueMicrotask(() => {
				if (which === "side" || which === "next") {
					stream.push({ type: "done", reason: "stop", message: assistant(`${which} reply`) });
					return;
				}
				stream.push({ type: "start", partial: assistant("") });
				if (which === "stopped") {
					stoppedStreaming.resolve();
				} else {
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: LIVE_PARTIAL,
						partial: assistant(LIVE_PARTIAL),
					});
					void releaseUnrelated.promise.then(() => {
						stream.push({ type: "done", reason: "stop", message: assistant(LIVE_PARTIAL) });
					});
				}
				signal?.addEventListener(
					"abort",
					() => {
						stream.push({
							type: "error",
							reason: "aborted",
							error: assistant(which === "stopped" ? "" : LIVE_PARTIAL, "aborted"),
						});
					},
					{ once: true },
				);
			});
			return stream;
		},
	});
	agent.subscribe((event: AgentEvent) => {
		if (event.type !== "message_start" && event.type !== "message_update") return;
		if (liveText(event.message) === LIVE_PARTIAL) partialLive.resolve();
	});

	const sessionManager = SessionManager.inMemory();
	// What reached the transcript store, for a row that reads the card's record after a dispose has
	// detached the session's own view of it.
	const append = spyOn(sessionManager, "appendCustomMessageEntry");
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
	});
	active = {
		session,
		auth,
		temp,
		restore: () => {
			append.mockRestore();
			compactionSpy.mockRestore();
			spy.mockRestore();
		},
	};

	const stopped = session.prompt(STOPPED_PROMPT);
	void stopped.catch(noop);
	await withTimeout(stoppedStreaming.promise, BOUND_MS, "The stopped run never reached the provider");
	if (queueBeforeStop) {
		await session.sendCustomMessage(advisorCard(CARD), { deliverAs: "nextTurn", triggerTurn: false });
		expect(session.queuedMessageCount).toBe(1);
	}

	const first = session.abort({ reason: USER_INTERRUPT_LABEL });
	void first.catch(noop);
	await withTimeout(settling[0]!.promise, BOUND_MS, "The first stop never reached its settle step");
	const second = session.abort({ reason: USER_INTERRUPT_LABEL });
	void second.catch(noop);
	await withTimeout(settling[1]!.promise, BOUND_MS, "The second stop never reached its settle step");

	// Stands in for the unrelated run this variant does not start, with that prompt's own result type.
	const unrelated = queueBeforeStop ? Promise.resolve(false) : session.prompt(UNRELATED_PROMPT);
	void unrelated.catch(noop);
	if (!queueBeforeStop) {
		await withTimeout(partialLive.promise, BOUND_MS, "The unrelated run never streamed its partial");
		await session.sendCustomMessage(advisorCard(CARD), { deliverAs: "nextTurn", triggerTurn: false });
	}

	return {
		append,
		callLog,
		cardsInPromptInput: () => cardsInPromptInput,
		first,
		release,
		releaseUnrelated,
		second,
		session,
		sessionManager,
		unrelated,
	};
}

/**
 * The flush declines while ANY stop is unwinding, so a card parked behind one run can still be
 * waiting when a second stop is the only reason left. Reaching the drain in the right state is not
 * enough: the race is against a prompt arriving first, because the prompt's take leaves only
 * served-model notices behind. A prompt that takes the card sends it as its own input and persists
 * it with `startedTurn: true` - the original defect, after the flush was supposed to close it.
 */
it("leaves a card parked behind a second stop out of the next prompt's input", async () => {
	const { callLog, first, release, releaseUnrelated, second, session, sessionManager, unrelated } =
		await twoStopScene();

	// The first stop replays the card while that reply is live, so it parks.
	release[0]!.resolve();
	await withTimeout(first, BOUND_MS, "The first stop never finished");
	releaseUnrelated.resolve();
	await withTimeout(unrelated, BOUND_MS, "The unrelated run never finished");

	// The reply is over and the second stop is the only reason the flush still declines.
	expect({
		cards: session.agent.state.messages.filter(isAdvisorCard).length,
		queued: session.queuedMessageCount,
	}).toEqual({ cards: 0, queued: 1 });

	// A prompt arrives before that stop leaves. It must not take the card as its own input.
	await withTimeout(session.prompt(NEXT_PROMPT), BOUND_MS, "The next prompt never finished");
	release[1]!.resolve();
	await withTimeout(second, BOUND_MS, "The second stop never finished");
	await withTimeout(session.waitForIdle(), BOUND_MS, "The session never went idle");

	const cards = session.agent.state.messages.filter(isAdvisorCard);
	const startedTurn = cards[0] && "startedTurn" in cards[0] ? cards[0].startedTurn : undefined;
	expect({
		cards: cards.length,
		startedTurn,
		queued: session.queuedMessageCount,
		persisted: sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom_message" && entry.customType === ADVISOR_TYPE).length,
		calls: callLog.join(","),
	}).toEqual({ cards: 1, startedTurn: undefined, queued: 0, persisted: 1, calls: "stopped,unrelated,next" });
}, 30_000);

/**
 * The same scene, with the next prompt arriving before EITHER stop replays the card. The card is in
 * the hidden next-turn queue from the moment it was sent, so what keeps it out of that prompt
 * cannot be a mark some later replay sets: the queue's own entry point has to carry it. A prompt
 * that takes the card sends it as its own input and persists it with `startedTurn: true` against a
 * turn it was no part of - the same defect one interleaving earlier than the row above.
 */
it("leaves a queued card out of a later prompt before either stop replays it", async () => {
	const { callLog, first, release, releaseUnrelated, second, session, sessionManager, unrelated } =
		await twoStopScene();

	// Finish the reply before either stop can replay the queued card.
	releaseUnrelated.resolve();
	await withTimeout(unrelated, BOUND_MS, "The unrelated run never finished");

	// The reply is over, but neither stop has replayed the queued card yet.
	expect({
		cards: session.agent.state.messages.filter(isAdvisorCard).length,
		queued: session.queuedMessageCount,
	}).toEqual({ cards: 0, queued: 1 });

	// The next prompt arrives first. It must not take the card as its own input.
	await withTimeout(session.prompt(NEXT_PROMPT), BOUND_MS, "The next prompt never finished");
	release[0]!.resolve();
	await withTimeout(first, BOUND_MS, "The first stop never finished");
	release[1]!.resolve();
	await withTimeout(second, BOUND_MS, "The second stop never finished");
	await withTimeout(session.waitForIdle(), BOUND_MS, "The session never went idle");

	const cards = session.agent.state.messages.filter(isAdvisorCard);
	const startedTurn = cards[0] && "startedTurn" in cards[0] ? cards[0].startedTurn : undefined;
	expect({
		cards: cards.length,
		startedTurn,
		queued: session.queuedMessageCount,
		persisted: sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom_message" && entry.customType === ADVISOR_TYPE).length,
		calls: callLog.join(","),
	}).toEqual({ cards: 1, startedTurn: undefined, queued: 0, persisted: 1, calls: "stopped,unrelated,next" });
}, 30_000);

/**
 * The same scene, closed by a dispose while the second stop is still unwinding. The settle flush
 * declines while any stop unwinds, and disposal waits for no stop: it drains the core run and the
 * event handlers and then disconnects, after which the record writer appends nothing. A card that
 * has been parked is owed its record exactly once, whether the session ends normally or is
 * disposed, so disposal must write it on its way out.
 */
it("persists a parked card when the session closes before the last stop returns", async () => {
	const { append, callLog, first, release, releaseUnrelated, second, session, unrelated } = await twoStopScene();

	// The first stop replays the card while that reply is live, so it parks.
	release[0]!.resolve();
	await withTimeout(first, BOUND_MS, "The first stop never finished");
	releaseUnrelated.resolve();
	await withTimeout(unrelated, BOUND_MS, "The unrelated run never finished");

	// The reply is over and the second stop is the only reason the flush still declines.
	expect({
		cards: session.agent.state.messages.filter(isAdvisorCard).length,
		queued: session.queuedMessageCount,
	}).toEqual({ cards: 0, queued: 1 });

	// No turn is live. Dispose while that stop is still the park's only barrier.
	await withTimeout(session.dispose(), BOUND_MS, "The session never disposed");
	release[1]!.resolve();
	await withTimeout(second, BOUND_MS, "The second stop never finished");

	const adviceAppends = append.mock.calls.filter(([customType]) => customType === ADVISOR_TYPE);
	expect({
		recorded: adviceAppends.length,
		// The entry's own `startedTurn` argument: the record no turn carried must not claim one,
		// which is what the sibling rows read off the message. The dispose path owes the same.
		startedTurn: adviceAppends.map(call => call[7]),
		calls: callLog.join(","),
	}).toEqual({ recorded: 1, startedTurn: [undefined], calls: "stopped,unrelated" });
}, 30_000);

/**
 * The window a stop owns can open AFTER the card is queued. Here the card is queued before the
 * first stop exists, so nothing at the send can know a stop will claim it, and the next prompt
 * arrives once both stops have begun and before either replays. A stop's replay claims every card
 * the hidden queue holds, so the card is that stop's from the moment the stop begins, not from the
 * moment it was queued: a prompt whose take runs in between must leave it where it is.
 */
it("a stop that begins after queueing keeps the card out of a later prompt before replay", async () => {
	const { append, callLog, cardsInPromptInput, first, release, second, session } = await twoStopScene(true);
	expect({
		queued: session.queuedMessageCount,
		cards: session.agent.state.messages.filter(isAdvisorCard).length,
	}).toEqual({ queued: 1, cards: 0 });

	try {
		await withTimeout(session.prompt(NEXT_PROMPT), BOUND_MS, "The next prompt never finished");
	} finally {
		release[0]!.resolve();
		await withTimeout(first, BOUND_MS, "The first stop never finished");
		release[1]!.resolve();
		await withTimeout(second, BOUND_MS, "The second stop never finished");
	}
	await withTimeout(session.waitForIdle(), BOUND_MS, "The session never went idle");

	const cards = session.agent.state.messages.filter(isAdvisorCard);
	const startedTurn = cards[0] && "startedTurn" in cards[0] ? cards[0].startedTurn : undefined;
	expect({
		// What the prompts consumed, not what their requests carried: a prompt that takes the card
		// records it as its own turn's input and never sends it to the model in that turn, so the
		// request is empty of it either way.
		consumedByPrompts: cardsInPromptInput(),
		startedTurn,
		queued: session.queuedMessageCount,
		cards: cards.length,
		appends: append.mock.calls.filter(([customType]) => customType === ADVISOR_TYPE).length,
		calls: callLog.join(","),
	}).toEqual({
		consumedByPrompts: 0,
		startedTurn: undefined,
		queued: 0,
		cards: 1,
		appends: 1,
		calls: "stopped,next",
	});
}, 30_000);

/**
 * The queue's third way in: a take's return. A card queued with NO stop in sight is ordinary
 * next-prompt context, so a prompt takes it. That prompt's generation check returns before its
 * claim, so a take held across a stop's pre-replay await ends unclaimed and hands the card straight
 * back to the live queue - at a moment when the stop already owns what the queue holds, and after
 * both marks that watch cards which stay put have had their say. From that return on, the card is
 * the stop's: a prompt admitted before the replay must leave it alone.
 *
 * `stops` runs the same hand-back under overlapping stops, which do not close the window by
 * themselves: each stop's sweep ran while the take, not the queue, still held the card.
 *
 * `rollback` reaches the queue's FOURTH way in. A session switch clears the queue first, so the
 * take's card goes to that switch's rollback snapshot rather than the queue; a switch that then
 * fails to open its target restores the snapshot to the live queue, while the stop is unwinding.
 */
async function handbackScene(options: { interveningPrompt: boolean; rollback?: boolean; stops: number }) {
	const temp = TempDir.createSync("@pi-advisor-card-handback-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model to exist");

	const queueRunLive = Promise.withResolvers<void>();
	const releaseQueueRun = Promise.withResolvers<void>();
	// The prompt's take, held inside its pre-prompt compaction: before its claim, after its take.
	const takeHeld = Promise.withResolvers<AgentMessage[]>();
	const releaseTake = Promise.withResolvers<void>();
	const settling = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let stops = 0;
	const callLog: string[] = [];
	// The switch's open, held so its rollback lands while the stop is still unwinding.
	const opening = Promise.withResolvers<void>();
	const releaseOpen = Promise.withResolvers<void>();
	const refusedOpen = new Error("Synthetic failure opening the switch target");

	const compaction = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
	const compactionSpy = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded");
	const onTaskAborted = GoalRuntime.prototype.onTaskAborted;
	const stopSpy = spyOn(GoalRuntime.prototype, "onTaskAborted");
	stopSpy.mockImplementation(async function (
		this: GoalRuntime,
		abortOptions?: { reason?: "interrupted" | "internal" },
	): Promise<void> {
		// A switch's own internal abort is not one of the stops this scene holds.
		if (!options.rollback || abortOptions?.reason !== "internal") {
			const index = stops++;
			if (index < options.stops) {
				settling[index]?.resolve();
				await release[index]?.promise;
			}
		}
		return onTaskAborted.call(this, abortOptions);
	});

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (_model, context) => {
			const stream = new AssistantMessageEventStream();
			const seen = JSON.stringify(context.messages ?? []);
			// Newest first: the later context still holds the earlier prompt.
			const which = seen.includes(NEXT_PROMPT) ? "next" : seen.includes(QUEUE_RUN) ? "queued" : "side";
			callLog.push(which);
			if (which === "queued") {
				queueRunLive.resolve();
				void releaseQueueRun.promise.then(() => {
					stream.push({ type: "done", reason: "stop", message: assistant("queued reply") });
				});
			} else {
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: assistant(`${which} reply`) });
				});
			}
			return stream;
		},
	});

	const sessionManager = SessionManager.inMemory();
	const append = spyOn(sessionManager, "appendCustomMessageEntry");
	const openSpy = spyOn(sessionManager, "setSessionFile");
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
	});
	active = {
		session,
		auth,
		temp,
		restore: () => {
			append.mockRestore();
			openSpy.mockRestore();
			compactionSpy.mockRestore();
			stopSpy.mockRestore();
		},
	};
	// Each advisor entry's own `startedTurn` argument: a record no turn carried claims none.
	const advice = (): (boolean | undefined)[] =>
		append.mock.calls.filter(([customType]) => customType === ADVISOR_TYPE).map(call => call[7]);

	const queued = session.prompt(QUEUE_RUN);
	void queued.catch(noop);
	await withTimeout(queueRunLive.promise, BOUND_MS, "The run the card is queued behind never reached the provider");
	await session.sendCustomMessage(advisorCard(HANDBACK_CARD), { deliverAs: "nextTurn", triggerTurn: false });
	expect(session.queuedMessageCount).toBe(1);
	releaseQueueRun.resolve();
	await withTimeout(queued, BOUND_MS, "The run the card is queued behind never finished");

	// No stop exists yet, so this prompt takes the card as ordinary next-prompt context. Its own
	// pre-prompt compaction is the hold: after the take, before the claim. Armed only now, so the
	// run the card was queued behind reaches the provider on its own.
	compactionSpy.mockImplementationOnce(async function (this: SessionMaintenance, messages: AgentMessage[]) {
		takeHeld.resolve(messages);
		await releaseTake.promise;
		return compaction.call(this, messages);
	});
	const holding = session.prompt(HOLDING_PROMPT);
	void holding.catch(noop);
	const taken = await withTimeout(takeHeld.promise, BOUND_MS, "The prompt never held its take");
	expect({ held: taken.filter(isAdvisorCard).length, queued: session.queuedMessageCount }).toEqual({
		held: 1,
		queued: 0,
	});

	let switching: Promise<boolean | Error> | undefined;
	if (options.rollback) {
		openSpy.mockImplementationOnce(async () => {
			opening.resolve();
			await releaseOpen.promise;
			throw refusedOpen;
		});
		switching = session.switchSession(temp.join("other-session.jsonl")).catch((error: Error) => error);
		void switching.catch(noop);
		await withTimeout(opening.promise, BOUND_MS, "The switch never reached its target's open");
	}

	const aborts: Promise<unknown>[] = [];
	for (let index = 0; index < options.stops; index++) {
		const abort = session.abort({ reason: USER_INTERRUPT_LABEL });
		void abort.catch(noop);
		aborts.push(abort);
		await withTimeout(settling[index]!.promise, BOUND_MS, "A stop never reached its settle step");
	}

	// The held prompt ends unclaimed and hands the card back while the stops are still unwinding.
	releaseTake.resolve();
	await withTimeout(holding, BOUND_MS, "The unclaimed prompt never returned its take");
	if (switching) {
		// The switch's clear came after the take, so the card went to its rollback snapshot, not the
		// queue. The failed open puts it back in the queue - the entry this row is here for.
		expect({ queued: session.queuedMessageCount, recorded: advice() }).toEqual({ queued: 0, recorded: [] });
		releaseOpen.resolve();
		expect(await withTimeout(switching, BOUND_MS, "The switch never rolled back")).toBe(refusedOpen);
	}
	expect({ queued: session.queuedMessageCount, recorded: advice() }).toEqual({ queued: 1, recorded: [] });

	if (options.interveningPrompt) {
		await withTimeout(session.prompt(NEXT_PROMPT), BOUND_MS, "The next prompt never finished");
	}
	const recordedBeforeReplay = advice();
	for (let index = 0; index < options.stops; index++) {
		release[index]!.resolve();
		await withTimeout(aborts[index]!, BOUND_MS, "A stop never finished");
	}
	await withTimeout(session.waitForIdle(), BOUND_MS, "The session never went idle");
	return { calls: callLog.join(","), recordedAfterReplay: advice(), recordedBeforeReplay };
}

it("the stop replays an unclaimed take returned before replay when there is no intervening prompt", async () => {
	expect(await handbackScene({ interveningPrompt: false, stops: 1 })).toEqual({
		calls: "queued",
		recordedAfterReplay: [undefined],
		recordedBeforeReplay: [],
	});
}, 30_000);

it("an unclaimed take returned during a stop remains reserved for replay despite a later prompt", async () => {
	expect(await handbackScene({ interveningPrompt: true, stops: 1 })).toEqual({
		calls: "queued,next",
		recordedAfterReplay: [undefined],
		recordedBeforeReplay: [],
	});
}, 30_000);

it("an unclaimed take returned while two stops overlap stays reserved for the replay", async () => {
	expect(await handbackScene({ interveningPrompt: true, stops: 2 })).toEqual({
		calls: "queued,next",
		recordedAfterReplay: [undefined],
		recordedBeforeReplay: [],
	});
}, 30_000);

it("a failed switch restores a card during a stop and a later prompt leaves it for the replay", async () => {
	expect(await handbackScene({ interveningPrompt: true, rollback: true, stops: 1 })).toEqual({
		calls: "queued,next",
		recordedAfterReplay: [undefined],
		recordedBeforeReplay: [],
	});
}, 30_000);
