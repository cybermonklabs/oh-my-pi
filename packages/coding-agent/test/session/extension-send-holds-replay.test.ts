import { describe, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { card, requestsContaining, settle, useExtensionSendHarness } from "./extension-send-holds-harness";

/**
 * An extension send that a retry's tool replay takes as input (`AgentSession.retry` re-runs the interrupted call before
 * the next model call). A send the log cancels must reach no model request, and a send that reached one must not be
 * logged cancelled. The replay's own record-only emission (agent-loop.ts, the `resumeTail` branch) has no input to
 * emit: a resumed run starts with none (`agentLoopContinue`; `Agent.#runLoop` passes none behind an unpaired tail),
 * and a prompt ends the context, so it leaves no unpaired tail. The nearest shape a send can take is a steer that
 * waits out the replayed batch, whose request then stops before it is sent. These rows import only the harness, so
 * they run on a tree without the hold API too: the request counts they assert are the ones the parent tree makes in
 * the same steps (8f4e9c8e for tree C, c0944ab1 for the release line).
 */
describe("extension sends behind a retry's tool replay", () => {
	const h = useExtensionSendHarness();
	const { createHarness, cancellations } = h;

	const ZERO_USAGE = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};

	/**
	 * A session whose last turn called `probe` and was interrupted in that call: the shape `/retry` replays. The probe
	 * holds until `release()`, so a send can arrive while the replay runs.
	 */
	async function interruptedToolTurn() {
		const harness = await createHarness();
		const { session, mock } = harness;
		const running = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let executions = 0;
		const probe: AgentTool<ReturnType<typeof type>, Record<string, never>> = {
			name: "probe",
			label: "Probe",
			description: "Probe tool",
			parameters: type({ value: "string" }),
			async execute() {
				executions++;
				running.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "probe ok" }], details: {} };
			},
		};
		session.agent.setTools([probe as AgentTool]);
		const model = mock.model;
		const history: AgentMessage[] = [
			{ role: "user", content: "run the probe", timestamp: Date.now() },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "again" } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: ZERO_USAGE,
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "probe",
				content: [{ type: "text", text: "Execution interrupted" }],
				isError: true,
				timestamp: Date.now(),
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: ZERO_USAGE,
				stopReason: "aborted",
				errorMessage: "Interrupted by user",
				timestamp: Date.now(),
			},
		];
		session.agent.replaceMessages(history);
		return { ...harness, running: running.promise, release: () => release.resolve(), executions: () => executions };
	}

	/** Makes the transcript append of the record carrying `marker` throw once. */
	function failAppendOnce(session: AgentSession, marker: string) {
		const manager = session.sessionManager;
		const append = manager.appendCustomMessageEntry.bind(manager);
		let failures = 1;
		const spy = spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
			if (failures > 0 && JSON.stringify(args).includes(marker)) {
				failures--;
				throw new Error("transcript append failed");
			}
			return append(...args);
		});
		return { failed: () => failures === 0, restore: () => spy.mockRestore() };
	}

	/**
	 * Retries the interrupted turn and, while its replayed call runs, sends `marker` as a steer, which waits for the
	 * end of the replayed batch. With `stopRequest`, the request after the batch stops before it is sent, so the run
	 * records its input without one. The steer's transcript append fails once. A prompt follows.
	 */
	async function steerDuringReplay(marker: string, stopRequest: boolean) {
		const turn = await interruptedToolTurn();
		const { session } = turn;
		let stopped = false;
		const removeHook = session.agent.addBeforeModelCallHook((_signal, context) => {
			if (!stopRequest || stopped || !JSON.stringify(context.messages).includes(marker)) return;
			stopped = true;
			throw new Error("the request after the replay failed");
		});
		const append = failAppendOnce(session, marker);
		try {
			const retried = session.retry();
			await turn.running;
			await session.sendCustomMessage(card(marker), { deliverAs: "steer" });
			turn.release();
			await retried.catch(() => {});
			await settle(session);
		} finally {
			turn.release();
			append.restore();
			removeHook();
		}
		const requestsBeforePrompt = turn.mock.calls.length;
		await session.prompt("PROMPT_AFTER_REPLAY").catch(() => {});
		await settle(session);
		return { ...turn, stopped, appendFailed: append.failed(), requestsBeforePrompt };
	}

	it("guard: a steer a replayed run records without a request, whose append fails, is cancelled and reaches no later request", async () => {
		const marker = "REPLAY_RECORDED_STEER";
		const outcome = await steerDuringReplay(marker, true);
		const { session, mock } = outcome;
		expect(outcome.executions()).toBe(1);
		expect(outcome.stopped).toBe(true);
		expect(outcome.appendFailed).toBe(true);
		// The parent's counts: one request after the replay, the stopped one not sent, one for the prompt.
		expect(outcome.requestsBeforePrompt).toBe(1);
		expect(mock.calls).toHaveLength(2);
		// Logged cancelled, so in no request: the withdrawal took the record out of the history the prompt sends.
		expect(cancellations().map(record => record.why)).toEqual(["send-failed"]);
		expect(requestsContaining(mock, marker)).toBe(0);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(marker);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(marker);
	});

	it("control: a steer the request after the replay carries, whose append fails, is delivered and not cancelled", async () => {
		const marker = "REPLAY_COMMITTED_STEER";
		const outcome = await steerDuringReplay(marker, false);
		const { session, mock } = outcome;
		expect(outcome.executions()).toBe(1);
		expect(outcome.appendFailed).toBe(true);
		// The parent's counts: the request after the replay, the steer's, and the prompt's.
		expect(outcome.requestsBeforePrompt).toBe(2);
		expect(mock.calls).toHaveLength(3);
		// The steer's request delivered it, and the prompt's carries it as history: a failed append after that cancels
		// nothing.
		expect(requestsContaining(mock, marker)).toBe(2);
		expect(cancellations()).toEqual([]);
		expect(JSON.stringify(session.agent.state.messages)).toContain(marker);
	});
});
