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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const BOUND_MS = 10_000;
const ADVISOR_TYPE = "advisor";
const STOPPED_PROMPT = "The run the user stops.";
const UNRELATED_PROMPT = "An unrelated run.";
const LIVE_PARTIAL = "the unrelated run is still writing this";
const CARD = "withdrawn while the run tore down";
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
					// The unrelated run: a partial that never terminates on its own, so it is
					// still streaming when the stop reaches its card replay.
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: LIVE_PARTIAL,
						partial: assistant(LIVE_PARTIAL),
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
	await session.sendCustomMessage(advisorCard(CARD), { deliverAs: "nextTurn", triggerTurn: false });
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
}, 30_000);
