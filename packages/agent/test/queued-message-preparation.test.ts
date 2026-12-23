import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	agentPauseGate,
	type QueuedMessageGate,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
} from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createHarmonyMitigationModel, createUserMessage as user } from "./helpers";

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		return typeof message.content === "string"
			? [message.content]
			: message.content.filter(block => block.type === "text").map(block => block.text);
	});
}

/** User texts of every provider request. */
const sent = (mock: MockModel) => mock.calls.map(call => userTexts(call.context.messages));
const occurrences = (agent: Agent, message: AgentMessage) => agent.state.messages.filter(m => m === message).length;

function setup(options: AgentOptions = {}) {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model }, ...options });
	return { mock, agent };
}

/** An agent whose transcript ends on an assistant turn, ready for idle queue delivery. */
function readySetup(options: AgentOptions = {}) {
	const ready = setup(options);
	ready.agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
	return ready;
}

/** Drops preparation and delivers what is still queued; returns the request's user texts. */
async function deliverUnprepared(agent: Agent, mock: MockModel): Promise<string[]> {
	agent.prepareQueuedMessages = undefined;
	await agent.continue();
	return userTexts(mock.calls.at(-1)!.context.messages);
}

/** A preparation that blocks until `release()`, counting the commits that still run. */
function blockingPreparation(agent: Agent, additions: () => AgentMessage[] = () => []) {
	const started = Promise.withResolvers<AbortSignal>();
	const gate = Promise.withResolvers<void>();
	const state = { commits: 0, started: started.promise, release: () => gate.resolve() };
	agent.prepareQueuedMessages = async (_messages, signal) => {
		started.resolve(signal);
		await gate.promise;
		return {
			commit: () => {
				state.commits++;
				return additions();
			},
		};
	};
	return state;
}

/** A preparation that records each batch and adds `context <n>`. */
function contextPreparation(agent: Agent): string[][] {
	const prepared: string[][] = [];
	agent.prepareQueuedMessages = messages => {
		prepared.push(userTexts(messages));
		return { commit: () => [user(`context ${prepared.length}`)] };
	};
	return prepared;
}

interface QueueView {
	steering: AgentMessage[];
	followUp: AgentMessage[];
	liveSteered: AgentMessage[];
}

/** The queue display's source of truth: pending queue contents plus live steering
 *  the provider already holds. Listeners recompute this on every notification. */
const queueView = (agent: Agent): QueueView => ({
	steering: [...agent.peekSteeringQueue()],
	followUp: [...agent.peekFollowUpQueue()],
	liveSteered: [...agent.peekLiveSteeredMessages()],
});
const EMPTY_VIEW: QueueView = { steering: [], followUp: [], liveSteered: [] };

function trackQueueViews(agent: Agent) {
	const views: QueueView[] = [];
	agent.onQueueChange(() => views.push(queueView(agent)));
	return { views, latest: () => views.at(-1) };
}

/** The queues are drained and the last notification matches them. */
function expectDrained(agent: Agent, latestView: QueueView | undefined) {
	expect(queueView(agent)).toEqual(EMPTY_VIEW);
	expect(latestView).toEqual(EMPTY_VIEW);
	expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
	expect(agent.hasQueuedMessages()).toBe(false);
}

describe("queued message preparation", () => {
	it("prepares a fresh opening steering batch after independent gates and appends context exactly once", async () => {
		const { mock, agent } = setup({ steeringMode: "all" });
		const [first, second, context] = [user("first"), user("second"), user("prepared context")];
		const order: string[] = [];
		const batches: (readonly AgentMessage[])[] = [];
		agent.addBeforeQueuedMessageDequeueHook(() => {
			order.push("removed gate");
		})();
		agent.addBeforeQueuedMessageDequeueHook(() => {
			order.push("gate");
			agent.steer(second);
		});
		agent.prepareQueuedMessages = messages => {
			order.push("prepare");
			batches.push(messages);
			return {
				commit: () => {
					order.push("commit");
					agent.setSystemPrompt(["prepared policy"]);
					return [context];
				},
			};
		};
		agent.steer(first);

		await agent.continue();

		expect(order).toEqual(["gate", "prepare", "commit"]);
		expect(batches).toEqual([[first, second]]);
		expect(sent(mock)).toEqual([["first", "second", "prepared context"]]);
		expect(mock.calls[0]!.context.systemPrompt).toEqual(["prepared policy"]);
		expect(agent.state.messages.slice(0, 3)).toEqual([first, second, context]);
		expect(agent.state.messages[0]).toBe(first);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("prepares idle follow-up batches separately in one-at-a-time mode, then later idle steering", async () => {
		const { mock, agent } = readySetup();
		const prepared = contextPreparation(agent);
		agent.followUp(user("first"));
		agent.followUp(user("second"));
		await agent.continue();
		agent.steer(user("idle steering"));
		await agent.continue();

		// Each batch is prepared fresh; prior batches are never replayed.
		expect(prepared).toEqual([["first"], ["second"], ["idle steering"]]);
		expect(sent(mock)).toEqual([
			["first", "context 1"],
			["first", "context 1", "second", "context 2"],
			["first", "context 1", "second", "context 2", "idle steering", "context 3"],
		]);
	});

	it("prepares live steering and follow-up delivery, but not the ordinary prompt", async () => {
		const { mock, agent } = setup();
		const prepared = contextPreparation(agent);
		const unsubscribe = agent.subscribe(event => {
			if (event.type !== "turn_end") return;
			unsubscribe();
			agent.steer(user("steering"));
			agent.followUp(user("follow-up"));
		});

		await agent.prompt("ordinary");

		expect(prepared).toEqual([["steering"], ["follow-up"]]);
		expect(sent(mock)).toEqual([["ordinary"], ["ordinary", "steering", "context 1", "follow-up", "context 2"]]);
	});

	it.each(["steering", "followUp"] as const)(
		"does not leave a stale queue notification listing a delivered batch when a later %s arrives during preparation",
		async queue => {
			const { mock, agent } = setup({ steeringMode: "all", followUpMode: "all" });
			const [first, second, later] = [user("first"), user("second"), user("later")];
			const enqueue = (message: AgentMessage) =>
				queue === "steering" ? agent.steer(message) : agent.followUp(message);
			const peek = () => (queue === "steering" ? agent.peekSteeringQueue() : agent.peekFollowUpQueue());
			const otherPeek = () => (queue === "steering" ? agent.peekFollowUpQueue() : agent.peekSteeringQueue());
			const tracked = trackQueueViews(agent);
			const started = Promise.withResolvers<void>();
			const releasePreparation = Promise.withResolvers<void>();
			const atFirstModelCall = Promise.withResolvers<void>();
			const releaseModel = Promise.withResolvers<void>();
			const prepared: string[][] = [];
			agent.prepareQueuedMessages = async messages => {
				prepared.push(userTexts(messages));
				if (prepared.length === 1) {
					started.resolve();
					await releasePreparation.promise;
				}
				return { commit: () => [user(`prepared ${prepared.length}`)] };
			};
			let modelCalls = 0;
			agent.addBeforeModelCallHook(async () => {
				if (modelCalls++ > 0) return;
				atFirstModelCall.resolve();
				await releaseModel.promise;
			});
			enqueue(first);
			enqueue(second);
			const running = agent.continue();
			await started.promise;

			let assertionFailed = false;
			try {
				// The claim must be visible before the later enqueue: a notification emitted
				// before the claim is installed would leave an empty snapshot the enqueue contradicts.
				expect(peek()).toEqual([first, second]);
				expect(tracked.latest()).toEqual(queueView(agent));

				enqueue(later);
				expect(peek()).toEqual([first, second, later]);
				expect(otherPeek()).toEqual([]);
				expect(tracked.latest()).toEqual(queueView(agent));

				releasePreparation.resolve();
				await atFirstModelCall.promise;

				// The batch committed; the new notification must show only `later`, never
				// resurrect the two originals already on their way to the transcript.
				expect(prepared).toEqual([["first", "second"]]);
				expect(mock.calls).toHaveLength(0);
				expect(peek()).toEqual([later]);
				expect(otherPeek()).toEqual([]);
				expect(tracked.latest()).toEqual(queueView(agent));

				releaseModel.resolve();
				await running;

				expect(prepared).toEqual([["first", "second"], ["later"]]);
				expect(sent(mock)).toEqual([
					["first", "second", "prepared 1"],
					["first", "second", "prepared 1", "later", "prepared 2"],
				]);
				expect(agent.state.messages.map(message => message.role)).toEqual([
					"user",
					"user",
					"user",
					"assistant",
					"user",
					"user",
					"assistant",
				]);
				for (const message of [first, second, later]) expect(occurrences(agent, message)).toBe(1);
				expectDrained(agent, tracked.latest());
			} catch (error) {
				assertionFailed = true;
				throw error;
			} finally {
				releasePreparation.resolve();
				releaseModel.resolve();
				await running.catch(error => {
					if (!assertionFailed) throw error;
				});
			}
		},
	);

	it("notifies an accurate pending view on the no-preparation fast path and records delivered messages once", async () => {
		const { mock, agent } = setup({ steeringMode: "all", followUpMode: "all" });
		const tracked = trackQueueViews(agent);
		const [steering, followUp] = [user("fast steering"), user("fast follow-up")];
		agent.steer(steering);
		agent.followUp(followUp);

		await agent.continue();

		expect(sent(mock)).toEqual([["fast steering"], ["fast steering", "fast follow-up"]]);
		expect(occurrences(agent, steering)).toBe(1);
		expect(occurrences(agent, followUp)).toBe(1);
		expectDrained(agent, tracked.latest());
		// Once the fast path has drained both queues, no message reappears in a later notification.
		const firstEmpty = tracked.views.findIndex(view => Bun.deepEquals(view, EMPTY_VIEW));
		expect(firstEmpty).toBeGreaterThanOrEqual(0);
		for (const view of tracked.views.slice(firstEmpty)) expect(view).toEqual(EMPTY_VIEW);
	});

	it.each(["abort", "throw", "replace"] as const)(
		"restores only owned earlier batches when later preparation ends with %s",
		async failure => {
			const { mock, agent } = setup({ steeringMode: "all", followUpMode: "all" });
			const steering = user("late steering");
			const followUp = user("following batch");
			const laterSteering = user("newer steering");
			const laterFollowUp = user("newer follow-up");
			const tracked = trackQueueViews(agent);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			agent.setOnBeforeYield(() => {
				agent.setOnBeforeYield(undefined);
				agent.steer(steering);
				agent.steer(steering);
				agent.followUp(followUp);
			});
			agent.prepareQueuedMessages = async messages => {
				if (messages.includes(steering)) return { commit: () => [user("undelivered generated context")] };
				started.resolve();
				await release.promise;
				if (failure === "throw") throw new Error("later preparation failed");
				return { commit: () => [] };
			};
			const running = agent.prompt("ordinary");
			await started.promise;
			agent.steer(laterSteering);
			agent.followUp(laterFollowUp);
			if (failure === "replace") agent.replaceQueues([laterSteering], [laterFollowUp]);
			if (failure !== "throw") agent.abort();
			release.resolve();
			await running;

			const replaced = failure === "replace";
			expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
			expect(agent.peekSteeringQueue()).toEqual(replaced ? [laterSteering] : [steering, steering, laterSteering]);
			expect(agent.peekFollowUpQueue()).toEqual(replaced ? [laterFollowUp] : [followUp, laterFollowUp]);
			expect(tracked.latest()).toEqual(queueView(agent));
			expect(await deliverUnprepared(agent, mock)).toEqual([
				"ordinary",
				...(replaced ? [] : ["late steering", "late steering"]),
				"newer steering",
				...(replaced ? [] : ["following batch"]),
				"newer follow-up",
			]);
			expect(occurrences(agent, steering)).toBe(replaced ? 0 : 2);
			expect(occurrences(agent, followUp)).toBe(replaced ? 0 : 1);
			expect(occurrences(agent, laterSteering)).toBe(1);
			expect(occurrences(agent, laterFollowUp)).toBe(1);
			expectDrained(agent, tracked.latest());
		},
	);

	it("restores an aborted idle claim ahead of new enqueues without committing stale context", async () => {
		const { mock, agent } = setup({ followUpMode: "all" });
		const preparation = blockingPreparation(agent, () => [user("stale")]);
		const [first, second, later] = [user("first"), user("second"), user("later")];
		agent.followUp(first);
		agent.followUp(second);
		const outcome = agent.continue().catch(error => error);
		const signal = await preparation.started;
		expect(agent.hasQueuedMessages()).toBe(true);
		await expect(agent.continue()).rejects.toBeInstanceOf(AgentBusyError);
		agent.followUp(later);
		agent.abort();
		expect(signal.aborted).toBe(true);
		preparation.release();
		await outcome;

		expect(preparation.commits).toBe(0);
		expect(mock.calls).toHaveLength(0);
		expect(agent.peekFollowUpQueue()).toEqual([first, second, later]);
		expect(agent.state.messages).toEqual([]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["first", "second", "later"]);
		expect(agent.state.messages[0]).toBe(first);
		expect(agent.state.messages[1]).toBe(second);
	});

	it("restores a live claim on preparation failure and preserves it for the next run", async () => {
		const { mock, agent } = setup({ steeringMode: "all" });
		const [original, later] = [user("retry me"), user("later")];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		agent.prepareQueuedMessages = async () => {
			started.resolve();
			await release.promise;
			throw new Error("preparation failed");
		};
		agent.steer(original);
		const running = agent.prompt("ordinary");
		await started.promise;
		agent.steer(later);
		release.resolve();
		await running;

		expect(mock.calls).toHaveLength(0);
		expect(agent.peekSteeringQueue()).toEqual([original, later]);
		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["ordinary", "retry me", "later"]);
	});

	const independent = user("independent steering");
	it.each<{
		name: string;
		queue: "steer" | "followUp";
		cancel: (agent: Agent, claimed: AgentMessage) => void;
		verify: (agent: Agent, mock: MockModel) => Promise<void> | void;
	}>([
		{
			name: "clearing a claimed steering queue aborts preparation and never resurrects it",
			queue: "steer",
			cancel: agent => agent.clearSteeringQueue(),
			verify: (agent, mock) => {
				expect(agent.peekSteeringQueue()).toEqual([]);
				expect(sent(mock)).toEqual([["ordinary"]]);
			},
		},
		...(["clearFollowUpQueue", "clearAllQueues"] as const).map(clear => ({
			name: `${clear} cancels a pending follow-up with the correct cross-queue scope`,
			queue: "followUp" as const,
			cancel: (agent: Agent) => {
				agent.steer(independent);
				agent[clear]();
			},
			verify: (agent: Agent, mock: MockModel) => {
				expect(mock.calls).toHaveLength(0);
				expect(agent.peekFollowUpQueue()).toEqual([]);
				expect(agent.peekSteeringQueue()).toEqual(clear === "clearAllQueues" ? [] : [independent]);
			},
		})),
		{
			name: "queue replacement promotes a claimed follow-up without allowing its stale commit",
			queue: "followUp",
			cancel: agent => agent.replaceQueues([...agent.peekFollowUpQueue()], []),
			verify: async (agent, mock) => {
				expect(agent.peekFollowUpQueue()).toEqual([]);
				expect(userTexts(agent.peekSteeringQueue())).toEqual(["claimed"]);
				expect(await deliverUnprepared(agent, mock)).toEqual(["claimed"]);
			},
		},
		// The removal path peeks (the peek prepends the claimed batch), drops the target, and
		// installs the rest. The claim must not survive that and deliver it anyway.
		{
			name: "single-queue replacement cancels the live claim it filtered a message out of",
			queue: "followUp",
			cancel: (agent, claimed) =>
				agent.replaceQueue(
					"followUp",
					agent.peekFollowUpQueue().filter(message => message !== claimed),
				),
			verify: (agent, mock) => {
				expect(agent.peekFollowUpQueue()).toEqual([]);
				expect(sent(mock).flat()).not.toContain("claimed");
			},
		},
	])("$name", async ({ queue, cancel, verify }) => {
		const { mock, agent } = setup();
		const preparation = blockingPreparation(agent);
		const claimed = user("claimed");
		agent[queue](claimed);
		const outcome = (queue === "steer" ? agent.prompt("ordinary") : agent.continue()).catch(error => error);
		const signal = await preparation.started;
		cancel(agent, claimed);
		expect(signal.aborted).toBe(true);
		preparation.release();
		await outcome;

		expect(preparation.commits).toBe(0);
		await verify(agent, mock);
	});

	it("LIFO editor restoration removes claimed originals and preserves the rest of the batch", async () => {
		const { mock, agent } = setup({ followUpMode: "all" });
		const preparation = blockingPreparation(agent);
		const [first, second, later] = [user("first"), user("second"), user("later")];
		agent.followUp(first);
		agent.followUp(second);
		const outcome = agent.continue().catch(error => error);
		const signal = await preparation.started;
		agent.followUp(later);
		expect(agent.popLastFollowUp()).toBe(later);
		expect(signal.aborted).toBe(false);
		expect(agent.popLastFollowUp()).toBe(second);
		expect(signal.aborted).toBe(true);
		preparation.release();
		await outcome;

		expect(preparation.commits).toBe(0);
		expect(agent.peekFollowUpQueue()).toEqual([first]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["first"]);
	});

	it("reset cancels a live preparation without contaminating a successor prompt", async () => {
		const { mock, agent } = setup();
		const preparation = blockingPreparation(agent, () => [user("stale")]);
		agent.steer(user("cancelled"));
		const oldRun = agent.prompt("old prompt");
		const signal = await preparation.started;
		agent.reset();
		expect(signal.aborted).toBe(true);
		agent.prepareQueuedMessages = undefined;
		await agent.prompt("new prompt");
		preparation.release();
		await oldRun;

		expect(preparation.commits).toBe(0);
		expect(sent(mock)).toEqual([["new prompt"]]);
		expect(agent.state.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(userTexts(agent.state.messages)).toEqual(["new prompt"]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("aborting live follow-up preparation leaves the original for a later response", async () => {
		const { mock, agent } = setup();
		const preparation = blockingPreparation(agent);
		const original = user("follow-up");
		const tracked = trackQueueViews(agent);
		agent.followUp(original);
		const running = agent.prompt("ordinary");
		const signal = await preparation.started;
		agent.abort();
		expect(signal.aborted).toBe(true);
		preparation.release();
		await running;

		expect(preparation.commits).toBe(0);
		expect(mock.calls).toHaveLength(1);
		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(agent.peekFollowUpQueue()).toEqual([original]);
		expect(tracked.latest()).toEqual(queueView(agent));
		expect(await deliverUnprepared(agent, mock)).toEqual(["ordinary", "follow-up"]);
		expect(occurrences(agent, original)).toBe(1);
		expectDrained(agent, tracked.latest());
	});

	it("preserves handlerless delivery, undefined preparations, and successful empty additions", async () => {
		const { mock, agent } = setup();
		agent.followUp(user("handlerless"));
		await agent.continue();
		agent.prepareQueuedMessages = () => undefined;
		agent.followUp(user("unchanged"));
		await agent.continue();
		agent.prepareQueuedMessages = () => ({ commit: () => [] });
		agent.followUp(user("empty additions"));
		await agent.continue();

		expect(sent(mock)).toEqual([
			["handlerless"],
			["handlerless", "unchanged"],
			["handlerless", "unchanged", "empty additions"],
		]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("does not prepare a steering peek until the running tool reaches its delivery boundary", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const parameters = type({});
		const queued = user("queued during tool");
		let preparations = 0;
		const tool: AgentTool<typeof parameters> = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters,
			async execute() {
				agent.steer(queued);
				toolStarted.resolve();
				await releaseTool.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model, tools: [tool] } });
		agent.prepareQueuedMessages = () => {
			preparations++;
			return { commit: () => [user("prepared after tool")] };
		};
		const running = agent.prompt("start");
		await toolStarted.promise;
		expect(agent.peekSteeringQueue()).toEqual([queued]);
		expect(preparations).toBe(0);
		releaseTool.resolve();
		await running;

		expect(preparations).toBe(1);
		expect(sent(mock)[1]).toEqual(["start", "queued during tool", "prepared after tool"]);
		expect(mock.calls[1]!.context.messages.some(message => message.role === "toolResult")).toBe(true);
	});

	it("does not prepare a batch cleared by a before-dequeue gate", async () => {
		const { mock, agent } = setup();
		let preparations = 0;
		agent.prepareQueuedMessages = () => {
			preparations++;
			return { commit: () => [] };
		};
		agent.addBeforeQueuedMessageDequeueHook(() => agent.clearSteeringQueue());
		agent.steer(user("cancelled before claim"));

		await agent.prompt("ordinary");

		expect(preparations).toBe(0);
		expect(sent(mock)).toEqual([["ordinary"]]);
	});

	it("makes no provider call when an idle drain's follow-up is withdrawn before delivery", async () => {
		const { mock, agent } = setup();
		agent.replaceMessages([user("previous request")]);
		agent.followUp(user("withdrawn follow-up"));
		agent.addBeforeQueuedMessageDequeueHook(() => agent.clearFollowUpQueue());

		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(0);

		await agent.continue();
		expect(sent(mock)).toEqual([["previous request"]]);
	});

	it("a cancelled commit retains originals and unwinds instead of immediately preparing them again", async () => {
		const { mock, agent } = setup();
		let preparations = 0;
		agent.prepareQueuedMessages = () => {
			preparations++;
			return { commit: () => undefined };
		};
		agent.steer(user("retry after cancellation"));
		await agent.prompt("ordinary");

		expect(preparations).toBe(1);
		expect(mock.calls).toHaveLength(0);
		expect(userTexts(agent.peekSteeringQueue())).toEqual(["retry after cancellation"]);
		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["ordinary", "retry after cancellation"]);
	});

	it("a throwing synchronous commit restores the idle claim rather than losing user work", async () => {
		const { mock, agent } = setup();
		const original = user("retry failed commit");
		agent.prepareQueuedMessages = () => ({
			commit: () => {
				throw new Error("commit failed");
			},
		});
		agent.followUp(original);

		await expect(agent.continue()).rejects.toThrow("commit failed");

		expect(agent.peekFollowUpQueue()).toEqual([original]);
		expect(mock.calls).toHaveLength(0);
		expect(await deliverUnprepared(agent, mock)).toEqual(["retry failed commit"]);
	});

	it("withdrawn batches stay out of the aborted run but a later run records them", async () => {
		// Esc between dequeue and the next model call: the aborted run records neither the withdrawn
		// input nor its prepared context (in the transcript or in agent_end), yet the same message
		// queued again is a later run's input.
		const { agent } = setup({ steeringMode: "all" });
		const [first, second, followUp] = [user("first steer"), user("second steer"), user("follow-up")];
		agent.setOnBeforeYield(() => {
			agent.setOnBeforeYield(undefined);
			agent.steer(first);
			agent.steer(second);
			agent.followUp(followUp);
		});
		agent.prepareQueuedMessages = messages => ({
			commit: () => [user(`context for ${userTexts(messages).join(" + ")}`)],
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let calls = 0;
		const removeGate = agent.addBeforeModelCallHook(async () => {
			if (calls++ === 0) return;
			reached.resolve();
			await release.promise;
		});
		const ends: AgentMessage[][] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") ends.push(event.messages);
		});
		const running = agent.prompt("ordinary");
		await reached.promise;

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [first, second], followUp: [followUp] });
		agent.abort();
		release.resolve();
		await running;
		removeGate();

		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(userTexts(ends[0]!)).toEqual(["ordinary"]);
		expect(agent.hasQueuedMessages()).toBe(false);

		agent.prepareQueuedMessages = undefined;
		agent.steer(first);
		await agent.continue();
		expect(userTexts(agent.state.messages)).toEqual(["ordinary", "first steer"]);
		expect(ends[1]).toContain(first);
	});
});

function heldFollowUpRun() {
	const followUp = user("follow-up");
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { agent } = followUpRun(followUp);
	agent.addBeforeModelCallHook(async () => {
		if (agent.peekDeliveringMessages("followUp").length === 0) return;
		reached.resolve();
		await release.promise;
	});
	return { agent, followUp, reached: reached.promise, release: () => release.resolve() };
}

function throwingReleaseGate() {
	const claimed = new Set<AgentMessage>();
	const released: AgentMessage[] = [];
	const gate: QueuedMessageGate = {
		claim: (_queue, candidates) => {
			for (const message of candidates) claimed.add(message);
			return [];
		},
		release: messages => {
			for (const message of messages) {
				claimed.delete(message);
				released.push(message);
			}
			throw new Error("release failed");
		},
	};
	return { gate, claimed, released };
}

function attempt<T>(fn: () => T): T | string {
	try {
		return fn();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

const settled = (running: Promise<unknown>) =>
	running.then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);

function preparationUntilAbort(agent: Agent): Promise<void> {
	const preparing = Promise.withResolvers<void>();
	agent.prepareQueuedMessages = async (_messages, signal) => {
		preparing.resolve();
		const aborted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
		return undefined;
	};
	return preparing.promise;
}

/** `gate`, except that its first `on` call also runs `reenter`: a host that calls back into the agent from the gate. */
function reentrantGate(
	gate: QueuedMessageGate,
	reenter: () => void,
	on: "claim" | "release" = "release",
): QueuedMessageGate {
	let reentered = false;
	const reenterOnce = () => {
		if (reentered) return;
		reentered = true;
		reenter();
	};
	return {
		claim: (queue, candidates) => {
			const veto = gate.claim(queue, candidates);
			if (on === "claim") reenterOnce();
			return veto;
		},
		release: messages => {
			if (on === "release") reenterOnce();
			gate.release(messages);
		},
	};
}

function trackingGate(vetoed?: AgentMessage) {
	const claimed = new Set<AgentMessage>();
	const released: AgentMessage[] = [];
	const gate: QueuedMessageGate = {
		claim: (_queue, candidates) => {
			for (const message of candidates) if (message !== vetoed) claimed.add(message);
			return candidates.filter(message => message === vetoed);
		},
		release: messages => {
			for (const message of messages) {
				claimed.delete(message);
				released.push(message);
			}
		},
	};
	return { gate, claimed, released };
}

/** Abort, then reset: the order of a host that stops a live run before it resets the agent. */
function abortThenReset(agent: Agent): void {
	agent.abort();
	agent.reset();
}

function followUpRun(followUp: AgentMessage) {
	const mock = createMockModel({
		handler: async () => {
			if (mock.calls.length === 1) agent.followUp(followUp);
			return { content: [`answer ${mock.calls.length}`] };
		},
	});
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
	return { mock, agent };
}

describe("queued message gate", () => {
	it("drops the candidates it vetoes and delivers the recomputed batch", async () => {
		const { mock, agent } = readySetup();
		const [first, second] = [user("first"), user("second")];
		const candidates: AgentMessage[][] = [];
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = {
			claim: (queue, batch) => {
				expect(queue).toBe("followUp");
				candidates.push([...batch]);
				return batch.filter(message => message === first);
			},
			release: messages => released.push(...messages),
		};
		agent.followUp(first);
		agent.followUp(second);

		await agent.continue();

		expect(candidates).toEqual([[first], [second]]);
		expect(released).toEqual([]);
		expect(sent(mock)).toEqual([["second"]]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("releases what it claimed when the final batch no longer holds it", async () => {
		const { mock, agent } = readySetup();
		const [lead, vetoed, tail] = [user("lead"), user("vetoed"), user("tail")];
		// One delivery unit while `vetoed` sits between the others; `lead` and `tail` alone are separate units.
		agent.setQueuedMessageGrouping((previous, next) => (previous === lead && next === vetoed) || previous === vetoed);
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = {
			claim: (_queue, batch) => batch.filter(message => message === vetoed),
			release: messages => released.push(...messages),
		};
		agent.followUp(lead);
		agent.followUp(vetoed);
		agent.followUp(tail);

		await agent.continue();

		expect(released).toEqual([tail]);
		expect(sent(mock)).toEqual([["lead"], ["lead", "tail"]]);
	});

	it("a throwing release of claims the final batch no longer holds still delivers that batch", async () => {
		const { mock, agent } = readySetup();
		const [lead, vetoed, tail] = [user("lead"), user("vetoed"), user("tail")];
		agent.setQueuedMessageGrouping((previous, next) => (previous === lead && next === vetoed) || previous === vetoed);
		agent.queuedMessageGate = {
			claim: (_queue, batch) => batch.filter(message => message === vetoed),
			release: () => {
				throw new Error("release failed");
			},
		};
		agent.followUp(lead);
		agent.followUp(vetoed);
		agent.followUp(tail);

		const outcome = await settled(agent.continue());

		expect({ outcome, sent: sent(mock), queued: userTexts(agent.peekFollowUpQueue()) }).toEqual({
			outcome: "resolved",
			sent: [["lead"], ["lead", "tail"]],
			queued: [],
		});
	});

	it("a throwing release still puts the follow-up an aborted run did not send back in its queue", async () => {
		const { agent, followUp, reached, release } = heldFollowUpRun();
		agent.queuedMessageGate = throwingReleaseGate().gate;
		const running = agent.prompt("first");
		await reached;
		agent.abort();
		release();

		expect({ outcome: await settled(running), queued: agent.peekFollowUpQueue() }).toEqual({
			outcome: "resolved",
			queued: [followUp],
		});
		await agent.waitForIdle();
	});

	it("a throwing release still reports a failed run's own error and puts the steer it took back in its queue", async () => {
		const { mock, agent } = setup();
		agent.queuedMessageGate = throwingReleaseGate().gate;
		const steer = user("steer");
		// Queued after the stop boundary's first steering poll, so the late poll takes it just before the asides fail.
		agent.setOnBeforeYield(() => {
			agent.setOnBeforeYield(undefined);
			agent.steer(steer);
		});
		agent.setAsideMessageProvider(boundary => {
			if (boundary === "stop") throw new Error("aside failed");
			return [];
		});

		const outcome = await settled(agent.prompt("first"));

		expect({
			outcome,
			error: agent.state.error,
			steering: agent.peekSteeringQueue(),
			recorded: userTexts(agent.state.messages),
			sent: sent(mock),
		}).toEqual({
			outcome: "resolved",
			error: "aside failed",
			steering: [steer],
			recorded: ["first"],
			sent: [["first"]],
		});
	});

	it("a throwing release still puts back a batch whose preparation failed and reports the preparation's error", async () => {
		const { mock, agent } = readySetup();
		const first = user("first");
		agent.queuedMessageGate = throwingReleaseGate().gate;
		agent.prepareQueuedMessages = () => {
			throw new Error("prepare failed");
		};
		agent.followUp(first);

		const outcome = await settled(agent.continue());

		expect({ outcome, queued: agent.peekFollowUpQueue(), requests: mock.calls.length }).toEqual({
			outcome: "prepare failed",
			queued: [first],
			requests: 0,
		});
	});

	it("withdrawing with a throwing release still hands back the follow-up the run took", async () => {
		const { agent, followUp, reached, release } = heldFollowUpRun();
		agent.queuedMessageGate = throwingReleaseGate().gate;
		const running = agent.prompt("first");
		await reached;
		const withdrawn = attempt(() => agent.withdrawUndeliveredQueuedMessages());
		agent.abort();
		release();
		await running;

		expect({ withdrawn, queued: agent.peekFollowUpQueue(), recorded: userTexts(agent.state.messages) }).toEqual({
			withdrawn: { steering: [], followUp: [followUp] },
			queued: [],
			recorded: ["first"],
		});
	});

	it("a reset releases the claim of the follow-up a run took, once, and completes when the release throws", async () => {
		const { agent, reached, release } = heldFollowUpRun();
		const { gate, claimed, released } = throwingReleaseGate();
		agent.queuedMessageGate = gate;
		const running = agent.prompt("first");
		await reached;
		const reset = attempt(() => agent.reset());
		agent.abort();
		release();
		await running;

		expect({
			reset,
			claimed: [...claimed],
			released: userTexts(released),
			queued: agent.peekFollowUpQueue(),
		}).toEqual({ reset: undefined, claimed: [], released: ["follow-up"], queued: [] });
	});

	it("reset releases a taken claim once when its release callback resets the aborted agent", async () => {
		const { agent, reached, release } = heldFollowUpRun();
		const { gate, claimed, released } = throwingReleaseGate();
		let resetDuringRelease = false;
		agent.queuedMessageGate = {
			claim: gate.claim,
			release: messages => {
				if (!resetDuringRelease) {
					resetDuringRelease = true;
					agent.reset();
				}
				gate.release(messages);
			},
		};
		const running = agent.prompt("first");
		await reached;
		agent.abort();
		agent.reset();
		release();
		await running;

		expect({ claimed: [...claimed], released: userTexts(released), queued: agent.peekFollowUpQueue() }).toEqual({
			claimed: [],
			released: ["follow-up"],
			queued: [],
		});
	});

	it.each<{ path: string; run: (gate: QueuedMessageGate) => Promise<Agent>; queued: string[] }>([
		{
			path: "a throwing release at run end and a reset",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = gate;
				const running = settled(agent.prompt("first"));
				await reached;
				agent.abort();
				release();
				await running;
				attempt(() => agent.reset());
				return agent;
			},
			queued: [],
		},
		{
			path: "a withdraw and the preparation's own cancellation",
			async run(gate) {
				const { agent } = readySetup();
				agent.queuedMessageGate = gate;
				const preparing = preparationUntilAbort(agent);
				agent.followUp(user("follow-up"));
				const running = settled(agent.continue());
				await preparing;
				agent.withdrawUndeliveredQueuedMessages();
				agent.abort();
				await running;
				return agent;
			},
			queued: ["follow-up"],
		},
		{
			path: "a reset while a preparation holds the batch",
			async run(gate) {
				const { agent } = readySetup();
				agent.queuedMessageGate = gate;
				const preparing = preparationUntilAbort(agent);
				agent.followUp(user("follow-up"));
				const running = settled(agent.continue());
				await preparing;
				attempt(() => agent.reset());
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a reset whose release callback withdraws",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = reentrantGate(gate, () => agent.withdrawUndeliveredQueuedMessages());
				const running = settled(agent.prompt("first"));
				await reached;
				agent.abort();
				attempt(() => agent.reset());
				release();
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a run-end release whose callback resets",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = reentrantGate(gate, () => agent.reset());
				const running = settled(agent.prompt("first"));
				await reached;
				agent.abort();
				release();
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a withdraw whose release callback resets",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = reentrantGate(gate, () => abortThenReset(agent));
				const running = settled(agent.prompt("first"));
				await reached;
				attempt(() => agent.withdrawUndeliveredQueuedMessages());
				agent.abort();
				release();
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a preparation's cancellation whose release callback resets",
			async run(gate) {
				const { agent } = readySetup();
				agent.queuedMessageGate = reentrantGate(gate, () => agent.reset());
				const preparing = preparationUntilAbort(agent);
				agent.followUp(user("follow-up"));
				const running = settled(agent.continue());
				await preparing;
				agent.abort();
				await running;
				return agent;
			},
			queued: [],
		},
	])(
		"no claim is released twice or left claimed, and no input from before a reset is queued again, after $path",
		async ({ run, queued }) => {
			const { gate, claimed, released } = throwingReleaseGate();
			const agent = await run(gate);

			expect({
				claimed: [...claimed],
				released: userTexts(released),
				queued: userTexts([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]),
			}).toEqual({ claimed: [], released: ["follow-up"], queued });
		},
	);

	it("a pop whose release callback resets the agent returns nothing from before the reset", async () => {
		const { agent } = readySetup();
		const { gate, claimed, released } = throwingReleaseGate();
		agent.queuedMessageGate = reentrantGate(gate, () => abortThenReset(agent));
		const preparing = preparationUntilAbort(agent);
		agent.followUp(user("follow-up"));
		const running = settled(agent.continue());
		await preparing;
		const popped = agent.popLastFollowUp();
		await running;

		expect({
			popped,
			queued: agent.peekFollowUpQueue(),
			claimed: [...claimed],
			released: userTexts(released),
		}).toEqual({ popped: undefined, queued: [], claimed: [], released: ["follow-up"] });
	});

	it("a claim callback that aborts and resets delivers and requeues nothing from before the reset, and keeps input it queues after", async () => {
		const [followUp, fresh] = [user("follow-up"), user("fresh")];
		const { mock, agent } = followUpRun(followUp);
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				abortThenReset(agent);
				agent.followUp(fresh);
			},
			"claim",
		);

		await settled(agent.prompt("first"));

		expect({
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [["first"]], recorded: [], queued: ["fresh"], claimed: [], released: ["follow-up"] });
	});

	it("a claim callback that aborts, resets and queues the claimed follow-up again keeps it queued and undelivered", async () => {
		const followUp = user("follow-up");
		const { mock, agent } = followUpRun(followUp);
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				abortThenReset(agent);
				agent.followUp(followUp);
			},
			"claim",
		);

		await settled(agent.prompt("first"));

		expect({
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [["first"]], recorded: [], queued: ["follow-up"], claimed: [], released: ["follow-up"] });
	});

	it("a stale-claim release callback that aborts and resets delivers and requeues nothing from before the reset, and keeps input it queues after", async () => {
		const { mock, agent } = readySetup();
		const [lead, vetoed, tail, fresh] = [user("lead"), user("vetoed"), user("tail"), user("fresh")];
		agent.setQueuedMessageGrouping((previous, next) => (previous === lead && next === vetoed) || previous === vetoed);
		const { gate, claimed, released } = trackingGate(vetoed);
		agent.queuedMessageGate = reentrantGate(gate, () => {
			abortThenReset(agent);
			agent.followUp(fresh);
		});
		agent.followUp(lead);
		agent.followUp(vetoed);
		agent.followUp(tail);

		await settled(agent.continue(undefined, { queuedOnly: true }));

		expect({
			sent: sent(mock),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [], queued: ["fresh"], claimed: [], released: ["tail", "lead"] });
	});

	it.each([{ preparation: false }, { preparation: true }])(
		"a queue listener that aborts and resets once a batch is recorded gets nothing from before the reset delivered or requeued (preparation: $preparation)",
		async ({ preparation }) => {
			const [followUp, fresh] = [user("follow-up"), user("fresh")];
			const { mock, agent } = followUpRun(followUp);
			if (preparation) agent.prepareQueuedMessages = () => ({ commit: () => [] });
			const { gate, claimed, released } = trackingGate();
			agent.queuedMessageGate = gate;
			let reentered = false;
			agent.onQueueChange(() => {
				if (reentered || agent.peekDeliveringMessages("followUp").length === 0) return;
				reentered = true;
				abortThenReset(agent);
				agent.followUp(fresh);
			});

			await settled(agent.prompt("first"));

			expect({
				sent: sent(mock),
				recorded: userTexts(agent.state.messages),
				queued: userTexts(agent.peekFollowUpQueue()),
				claimed: userTexts([...claimed]),
				released: userTexts(released),
			}).toEqual({ sent: [["first"]], recorded: [], queued: ["fresh"], claimed: [], released: ["follow-up"] });
		},
	);

	it("a queue listener that aborts and resets while recording the first input keeps the rest of that batch out of the reset transcript", async () => {
		const { agent } = readySetup({ followUpMode: "all" });
		const [first, second] = [user("first queued"), user("second queued")];
		const { gate, released } = trackingGate();
		agent.queuedMessageGate = gate;
		let resetWhileRecording = false;
		agent.onQueueChange(() => {
			if (resetWhileRecording || !agent.state.messages.includes(first)) return;
			resetWhileRecording = true;
			abortThenReset(agent);
		});
		agent.followUp(first);
		agent.followUp(second);

		await settled(agent.continue());

		expect({
			resetWhileRecording,
			recorded: userTexts(agent.state.messages),
			queued: agent.peekFollowUpQueue(),
			released: userTexts(released),
		}).toEqual({ resetWhileRecording: true, recorded: [], queued: [], released: ["second queued"] });
	});

	it("moving follow-ups to steering puts none from before a reset its release callback made into the steering queue", async () => {
		const { agent } = readySetup();
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(gate, () => abortThenReset(agent));
		const preparing = preparationUntilAbort(agent);
		agent.followUp(user("follow-up"));
		const running = settled(agent.continue());
		await preparing;
		agent.moveFollowUpsToSteering([], [user("promoted")]);
		await running;

		expect({
			steering: userTexts(agent.peekSteeringQueue()),
			followUp: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ steering: [], followUp: [], claimed: [], released: ["follow-up"] });
	});

	it.each<{
		edit: string;
		queue: "steering" | "followUp";
		during: (agent: Agent) => void;
		requests: string[][];
		released: string[];
	}>([
		{
			edit: "clears the queue and queues a new follow-up",
			queue: "followUp",
			during: agent => {
				agent.clearFollowUpQueue();
				agent.followUp(user("c"));
			},
			requests: [["c"]],
			released: ["a"],
		},
		{
			edit: "replaces the queue",
			queue: "followUp",
			during: agent => agent.replaceQueue("followUp", [user("c"), user("d")]),
			requests: [["c"], ["c", "d"]],
			released: ["a"],
		},
		{
			edit: "replaces the queue without the claimed follow-up",
			queue: "followUp",
			during: agent =>
				agent.replaceQueue(
					"followUp",
					agent.peekFollowUpQueue().filter(message => userTexts([message])[0] !== "a"),
				),
			requests: [["b"]],
			released: ["a"],
		},
		{
			edit: "moves the second queued steer to the front",
			queue: "steering",
			during: agent => agent.prioritizeSteering(agent.peekSteeringQueue().slice(1)),
			requests: [["a"], ["a", "b"]],
			released: [],
		},
	])(
		"a claim callback that $edit gets only what it left queued delivered, each entry once",
		async ({ queue, during, requests, released: releasedTexts }) => {
			const { mock, agent } = readySetup();
			const { gate, released } = trackingGate();
			agent.queuedMessageGate = reentrantGate(gate, () => during(agent), "claim");
			for (const text of ["a", "b"]) {
				if (queue === "steering") agent.steer(user(text));
				else agent.followUp(user(text));
			}

			await agent.continue(undefined, { queuedOnly: true });
			await agent.continue(undefined, { queuedOnly: true });

			expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
				sent: requests,
				queued: false,
				released: releasedTexts,
			});
		},
	);

	it("a claim callback that moves one of two queued copies of a follow-up gets two deliveries, not three", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const twice = user("twice");
		const { gate, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(gate, () => agent.moveFollowUpsToSteering([twice], [twice]), "claim");
		agent.followUp(twice);
		agent.followUp(twice);

		await agent.continue(undefined, { queuedOnly: true });
		await agent.continue(undefined, { queuedOnly: true });

		// The moved copy joins the same request through the run's first steering poll.
		expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
			sent: [["twice", "twice"]],
			queued: false,
			released: [],
		});
	});

	it("a claim callback that also removes the message it vetoes keeps it out of the delivery", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const [kept, vetoed] = [user("kept"), user("vetoed")];
		const { gate, released } = trackingGate(vetoed);
		agent.queuedMessageGate = reentrantGate(gate, () => agent.replaceQueue("followUp", [kept]), "claim");
		agent.followUp(kept);
		agent.followUp(vetoed);

		await agent.continue(undefined, { queuedOnly: true });

		expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
			sent: [["kept"]],
			queued: false,
			released: [],
		});
	});

	it("a claim callback that vetoes, aborts and resets, then queues the vetoed message again keeps it queued", async () => {
		const { mock, agent } = readySetup();
		const vetoed = user("vetoed");
		const { gate, released } = trackingGate(vetoed);
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				abortThenReset(agent);
				agent.followUp(vetoed);
			},
			"claim",
		);
		agent.followUp(vetoed);

		await settled(agent.continue(undefined, { queuedOnly: true }));

		expect({ sent: sent(mock), queued: userTexts(agent.peekFollowUpQueue()), released: userTexts(released) }).toEqual(
			{
				sent: [],
				queued: ["vetoed"],
				released: [],
			},
		);
	});

	it("a claim callback that moves the claimed follow-up to steering gets it delivered once, from steering", async () => {
		const { mock, agent } = readySetup();
		const moved = user("moved");
		const { gate, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(gate, () => agent.moveFollowUpsToSteering([], [moved]), "claim");
		agent.followUp(moved);

		await agent.continue(undefined, { queuedOnly: true });
		await agent.continue(undefined, { queuedOnly: true });

		expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
			sent: [["moved"]],
			queued: false,
			released: ["moved"],
		});
	});

	it("a claim callback that pops a batch entry keeps that entry out of the delivery", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const { gate, released } = trackingGate();
		let popped: AgentMessage | undefined;
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				popped = agent.popLastFollowUp();
			},
			"claim",
		);
		agent.followUp(user("kept"));
		agent.followUp(user("popped"));

		await agent.continue(undefined, { queuedOnly: true });

		expect({
			popped: userTexts(popped ? [popped] : []),
			sent: sent(mock),
			queued: agent.hasQueuedMessages(),
			released: userTexts(released),
		}).toEqual({ popped: ["popped"], sent: [["kept"]], queued: false, released: ["popped"] });
	});

	it("a stale-claim release callback that pops gets nothing the batch delivers", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const [kept, vetoedFirst, vetoedLater] = [user("kept"), user("vetoed first"), user("vetoed later")];
		const released: AgentMessage[] = [];
		let claims = 0;
		let popped: AgentMessage | undefined;
		// The second pass vetoes what the first claimed, so its release is the stale-claim release.
		agent.queuedMessageGate = {
			claim: (_queue, candidates) => {
				const vetoed = ++claims === 1 ? vetoedFirst : claims === 2 ? vetoedLater : undefined;
				return candidates.filter(message => message === vetoed);
			},
			release: messages => {
				popped ??= agent.popLastFollowUp();
				released.push(...messages);
			},
		};
		agent.followUp(kept);
		agent.followUp(vetoedFirst);
		agent.followUp(vetoedLater);

		await agent.continue(undefined, { queuedOnly: true });

		expect({
			popped: userTexts(popped ? [popped] : []),
			sent: sent(mock),
			queued: agent.hasQueuedMessages(),
			released: userTexts(released),
		}).toEqual({ popped: [], sent: [["kept"]], queued: false, released: ["vetoed later"] });
	});

	it("a grouping predicate that breaks its contract by aborting and resetting gets nothing from before the reset delivered or requeued", async () => {
		const { mock, agent } = readySetup();
		const fresh = user("fresh");
		let reentered = false;
		agent.setQueuedMessageGrouping(() => {
			if (!reentered) {
				reentered = true;
				abortThenReset(agent);
				agent.followUp(fresh);
			}
			return false;
		});
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = gate;
		agent.followUp(user("first"));
		agent.followUp(user("second"));

		await settled(agent.continue(undefined, { queuedOnly: true }));

		expect({
			sent: sent(mock),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [], queued: ["fresh"], claimed: [], released: [] });
	});

	it("releases a claimed batch that goes back to its queue undelivered", async () => {
		const { mock, agent } = readySetup();
		const first = user("first");
		const released: AgentMessage[][] = [];
		const preparing = Promise.withResolvers<void>();
		agent.queuedMessageGate = { claim: () => [], release: messages => released.push([...messages]) };
		agent.prepareQueuedMessages = async (_messages, signal) => {
			preparing.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => resolve(), { once: true });
			await promise;
			return undefined;
		};
		agent.followUp(first);
		const running = agent.continue();
		await preparing.promise;

		expect(agent.popLastFollowUp()).toBe(first);
		// Nothing is left to continue with once the only follow-up is taken back.
		await expect(running).rejects.toThrow("Cannot continue");
		expect(released).toEqual([[first]]);
		expect(mock.calls).toHaveLength(0);
	});
});

function toolRunAgent(tool: AgentTool<typeof noParameters>, answers: string[] = ["done"], options: AgentOptions = {}) {
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: `${tool.name}-1`, name: tool.name, arguments: {} }] },
			...answers.map(answer => ({ content: [answer] })),
		],
	});
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model, tools: [tool] }, ...options });
	return { mock, agent };
}

const noParameters = type({});

function testTool(name: string, execute: AgentTool<typeof noParameters>["execute"]): AgentTool<typeof noParameters> {
	return { name, label: name, description: `${name} tool`, parameters: noParameters, execute };
}

/**
 * An agent whose first model call ends its message with one server-resolved Cursor call; later calls answer "ok".
 * `onFirstCall` gets the agent and the reporter of that call's result, which goes through `cursorOnToolResult` as
 * the provider's would.
 */
function cursorTurnAgent(
	onFirstCall: (agent: Agent, report: () => void) => void,
	cursorOnToolResult?: AgentOptions["cursorOnToolResult"],
) {
	const call = Object.assign(
		{ type: "toolCall" as const, id: "cursor-1", name: "shell", arguments: {} },
		{ [kCursorExecResolved]: true },
	);
	const result: ToolResultWithAdditionalContext = {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: "cursor result" }],
		isError: false,
		timestamp: Date.now(),
		// Passive context follows the results in a message of its own.
		[TOOL_RESULT_ADDITIONAL_CONTEXT]: "cursor context",
	};
	let calls = 0;
	const agent: Agent = new Agent({
		initialState: { model: createMockModel().model },
		cursorOnToolResult,
		streamFn: (_model, _context, options) => {
			const stream = new AssistantMessageEventStream();
			const first = ++calls === 1;
			queueMicrotask(() => {
				if (first) onFirstCall(agent, () => void options?.cursorOnToolResult?.(result));
				const message = createAssistantMessage(first ? [call] : [{ type: "text", text: "ok" }]);
				// No streamed partial: the loop opens the message only after it collected the reported results.
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		},
	});
	return agent;
}

function eventsAfter(agent: Agent, after: () => boolean): string[] {
	const events: string[] = [];
	agent.subscribe(event => {
		if (after()) events.push(event.type);
	});
	return events;
}

function committableAside(text: string, settlements: string[], onCommit?: () => void): AgentMessage {
	const message = user(text);
	Object.defineProperty(message, ASIDE_MESSAGE_COMMIT, {
		value: () => {
			settlements.push(`${text} committed`);
			onCommit?.();
		},
	});
	Object.defineProperty(message, ASIDE_MESSAGE_DISCARD, { value: () => settlements.push(`${text} discarded`) });
	return message;
}

function reportingToolAgent(answers: string[] = ["done"]) {
	const toolStarted = Promise.withResolvers<(text: string) => void>();
	const toolFinishes = Promise.withResolvers<void>();
	const order: string[] = [];
	const { mock, agent } = toolRunAgent(
		testTool("slow", async (_id, _params, _signal, onUpdate) => {
			toolStarted.resolve(text => onUpdate?.({ content: [{ type: "text", text }], details: {} }));
			await toolFinishes.promise;
			order.push("old tool returned");
			return { content: [{ type: "text", text: "old result" }], details: {} };
		}),
		answers,
	);
	return { mock, agent, order, report: toolStarted.promise, finishTool: () => toolFinishes.resolve() };
}

describe("a reset during a run", () => {
	it("sends subscribers no event of the run after a queue listener resets the agent while recording its input", async () => {
		const { agent } = readySetup({ followUpMode: "all" });
		const first = user("first queued");
		let reset = false;
		agent.onQueueChange(() => {
			if (reset || !agent.state.messages.includes(first)) return;
			reset = true;
			abortThenReset(agent);
		});
		const afterReset = eventsAfter(agent, () => reset);
		agent.followUp(first);
		agent.followUp(user("second queued"));

		await settled(agent.continue());

		expect({ reset, afterReset }).toEqual({ reset: true, afterReset: [] });
	});

	it("keeps a failed run's error out of the agent when a subscriber resets it as the error message opens", async () => {
		const { agent } = setup();
		agent.addBeforeModelCallHook(() => {
			throw new Error("hook failed");
		});
		let reset = false;
		const afterReset = eventsAfter(agent, () => reset);
		agent.subscribe(event => {
			if (reset || event.type !== "message_start" || event.message.role !== "assistant") return;
			reset = true;
			abortThenReset(agent);
		});

		await settled(agent.prompt("first"));

		expect({ reset, recorded: agent.state.messages, error: agent.state.error, afterReset }).toEqual({
			reset: true,
			recorded: [],
			error: undefined,
			afterReset: [],
		});
	});

	it("keeps a failed run's error out of the agent when a subscriber resets it as the failure opens its own turn", async () => {
		const { agent } = setup();
		agent.setOnTurnEnd(() => {
			throw new Error("turn hook failed");
		});
		let turnEnded = false;
		let reset = false;
		const afterReset = eventsAfter(agent, () => reset);
		agent.subscribe(event => {
			if (event.type === "turn_end") turnEnded = true;
			if (reset || !turnEnded || event.type !== "turn_start") return;
			reset = true;
			abortThenReset(agent);
		});

		await settled(agent.prompt("first"));

		expect({
			reset,
			recorded: agent.state.messages,
			streamMessage: agent.state.streamMessage,
			error: agent.state.error,
			afterReset,
		}).toEqual({
			reset: true,
			recorded: [],
			streamMessage: null,
			error: undefined,
			afterReset: [],
		});
	});

	it("keeps an aborted run's marker out of the agent when a subscriber resets it as the marker opens", async () => {
		const providerStarted = Promise.withResolvers<void>();
		const agent = new Agent({
			initialState: { model: createMockModel().model },
			streamFn: async (_model, _context, options) => {
				providerStarted.resolve();
				const aborted = Promise.withResolvers<never>();
				options?.signal?.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
				return aborted.promise;
			},
		});
		let reset = false;
		const afterReset = eventsAfter(agent, () => reset);
		agent.subscribe(event => {
			if (reset || event.type !== "message_start" || event.message.role !== "assistant") return;
			reset = true;
			agent.reset();
		});
		const running = settled(agent.prompt("first"));
		await providerStarted.promise;

		agent.abort();
		await running;

		expect({ reset, recorded: agent.state.messages, afterReset }).toEqual({
			reset: true,
			recorded: [],
			afterReset: [],
		});
	});

	it("a failed run reset while it waits for a Cursor transform leaves a newer run's Cursor result to that run", async () => {
		const call = Object.assign(
			{ type: "toolCall" as const, id: "cursor-next", name: "shell", arguments: {} },
			{ [kCursorExecResolved]: true },
		);
		const resultOf = (toolCallId: string, text: string): ToolResultMessage => ({
			role: "toolResult",
			toolCallId,
			toolName: "shell",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: Date.now(),
		});
		const transforms = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let transformCalls = 0;
		let providerCalls = 0;
		const agent = new Agent({
			initialState: { model: createMockModel().model },
			cursorOnToolResult: async reported => {
				const index = transformCalls++;
				started[index]!.resolve();
				await transforms[index]!.promise;
				return reported;
			},
			streamFn: async (_model, _context, options) => {
				if (++providerCalls === 1) {
					void options?.cursorOnToolResult?.(resultOf("cursor-old", "old result"));
					throw new Error("provider failed");
				}
				const stream = new AssistantMessageEventStream();
				void options?.cursorOnToolResult?.(resultOf(call.id, "next result"));
				const message = createAssistantMessage([call]);
				queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
				return stream;
			},
		});

		const old = settled(agent.prompt("old"));
		await started[0]!.promise;
		// Lets the failed run reach its wait for the transform.
		await Bun.sleep(0);
		abortThenReset(agent);
		const next = settled(agent.prompt("next"));
		await started[1]!.promise;
		transforms[0]!.resolve();
		await old;
		transforms[1]!.resolve();

		expect({
			next: await next,
			recorded: agent.state.messages.map(message =>
				message.role === "toolResult" ? `result ${message.toolCallId}` : message.role,
			),
			error: agent.state.error,
		}).toEqual({
			next: "resolved",
			recorded: ["user", "assistant", "result cursor-next"],
			error: undefined,
		});
	});

	it.each(["message_start", "message_end"] as const)(
		"keeps a Cursor turn's buffered result out of the agent when a subscriber resets it at the assistant's %s",
		async resetAt => {
			const agent = cursorTurnAgent((_agent, report) => report());
			let reset = false;
			const afterReset = eventsAfter(agent, () => reset);
			agent.subscribe(event => {
				if (reset || event.type !== resetAt || event.message.role !== "assistant") return;
				reset = true;
				abortThenReset(agent);
			});

			await settled(agent.prompt("trigger"));

			expect({ reset, recorded: agent.state.messages, pending: agent.getPendingToolResults(), afterReset }).toEqual({
				reset: true,
				recorded: [],
				pending: [],
				afterReset: [],
			});
		},
	);

	it("keeps a Cursor turn out of the agent when the agent is reset while the turn waits for a result's transform", async () => {
		const transformStarted = Promise.withResolvers<void>();
		const transformDone = Promise.withResolvers<void>();
		let report: (() => void) | undefined;
		const agent = cursorTurnAgent(
			(_agent, reporter) => {
				report = reporter;
			},
			async result => {
				transformStarted.resolve();
				await transformDone.promise;
				return result;
			},
		);
		// The result arrives as the assistant message opens, so closing it waits for the transform.
		agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") report?.();
		});
		let reset = false;
		const afterReset = eventsAfter(agent, () => reset);

		const running = settled(agent.prompt("trigger"));
		await transformStarted.promise;
		await Bun.sleep(0);
		reset = true;
		abortThenReset(agent);
		transformDone.resolve();
		await running;

		expect({ recorded: agent.state.messages, pending: agent.getPendingToolResults(), afterReset }).toEqual({
			recorded: [],
			pending: [],
			afterReset: [],
		});
	});

	it("a Cursor result the provider reports after a reset is not pending in the reset agent", async () => {
		const agent = cursorTurnAgent((target, report) => {
			abortThenReset(target);
			report();
		});

		await settled(agent.prompt("trigger"));

		expect({ recorded: agent.state.messages, pending: agent.getPendingToolResults() }).toEqual({
			recorded: [],
			pending: [],
		});
	});

	it("a before-model-call hook that aborts and resets keeps the queued batch out of the reset agent", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const { gate, released } = trackingGate();
		agent.queuedMessageGate = gate;
		let systemPrompts = 0;
		agent.setOnModelCallSystemPrompt(() => systemPrompts++);
		agent.addBeforeModelCallHook(() => {
			if (agent.peekDeliveringMessages("followUp").length > 0) abortThenReset(agent);
		});
		agent.followUp(user("first queued"));
		agent.followUp(user("second queued"));

		await settled(agent.continue());

		expect({
			sent: sent(mock),
			recorded: agent.state.messages,
			systemPrompts,
			released: userTexts(released),
		}).toEqual({
			sent: [],
			recorded: [],
			systemPrompts: 0,
			released: ["first queued", "second queued"],
		});
	});

	it("a tool that aborts and resets keeps its result and its turn out of the reset agent", async () => {
		const { mock, agent } = toolRunAgent(
			testTool("reset_agent", async () => {
				abortThenReset(agent);
				return { content: [{ type: "text", text: "reset done" }], details: {} };
			}),
		);

		await settled(agent.prompt("first"));

		expect({ calls: mock.calls.length, recorded: agent.state.messages, error: agent.state.error }).toEqual({
			calls: 1,
			recorded: [],
			error: undefined,
		});
	});

	it("an onTurnEnd hook that aborts and resets keeps the rest of the run out of the reset agent", async () => {
		const { mock, agent } = toolRunAgent(
			testTool("echo", async () => ({ content: [{ type: "text", text: "echoed" }], details: {} })),
		);
		let reset = false;
		agent.setOnTurnEnd(() => {
			if (reset) return;
			reset = true;
			abortThenReset(agent);
		});
		const afterReset = eventsAfter(agent, () => reset);

		await settled(agent.prompt("first"));

		expect({ reset, calls: mock.calls.length, recorded: agent.state.messages, afterReset }).toEqual({
			reset: true,
			calls: 1,
			recorded: [],
			afterReset: [],
		});
	});

	it("a run reset while parked leaves a newer parked run paused when it unwinds", async () => {
		const { agent } = setup();
		const transitions: boolean[] = [];
		agent.onPauseChange(paused => transitions.push(paused));
		const originalWait = agentPauseGate.waitUntilResumed;
		const oldParked = Promise.withResolvers<void>();
		const oldUnparks = Promise.withResolvers<void>();
		const newParked = Promise.withResolvers<void>();
		let waits = 0;
		// The first park ignores the abort until the test lets it go, so it unwinds after the newer run parks.
		agentPauseGate.waitUntilResumed = (signal?: AbortSignal) => {
			if (++waits === 1) {
				oldParked.resolve();
				return oldUnparks.promise;
			}
			newParked.resolve();
			return originalWait.call(agentPauseGate, signal);
		};
		agentPauseGate.pause();
		try {
			const old = settled(agent.prompt("old"));
			await oldParked.promise;
			abortThenReset(agent);
			const next = settled(agent.prompt("next"));
			await newParked.promise;
			oldUnparks.resolve();
			await old;
			const whileNextParks = { paused: agent.isPaused, transitions: [...transitions] };
			agentPauseGate.resume();

			expect({ whileNextParks, next: await next }).toEqual({
				whileNextParks: { paused: true, transitions: [true, false, true] },
				next: "resolved",
			});
		} finally {
			agentPauseGate.waitUntilResumed = originalWait;
			agentPauseGate.resume();
		}
	});

	it.each<{ reset: boolean; events: string[] }>([
		{ reset: false, events: ["tool_execution_update"] },
		{ reset: true, events: [] },
	])(
		"a tool update after its run ended reaches subscribers only without a reset (reset: $reset)",
		async ({ reset, events }) => {
			let report: ((text: string) => void) | undefined;
			const { agent } = toolRunAgent(
				testTool("lingering", async (_id, _params, _signal, onUpdate) => {
					report = text => onUpdate?.({ content: [{ type: "text", text }], details: {} });
					return { content: [{ type: "text", text: "started" }], details: {} };
				}),
			);
			await agent.prompt("first");
			if (reset) agent.reset();
			const late: string[] = [];
			agent.subscribe(event => late.push(event.type));

			report?.("late");

			expect(late).toEqual(events);
		},
	);

	it("a before-dequeue hook that aborts, resets and queues new input leaves it queued and ends the continue quietly", async () => {
		const { mock, agent } = readySetup();
		const fresh = user("fresh");
		let reset = false;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			if (reset) return;
			reset = true;
			abortThenReset(agent);
			agent.followUp(fresh);
		});
		agent.followUp(user("old"));

		const outcome = await settled(agent.continue());

		expect({ outcome, sent: sent(mock), queued: userTexts(agent.peekFollowUpQueue()) }).toEqual({
			outcome: "resolved",
			sent: [],
			queued: ["fresh"],
		});
	});

	it("a reset and then an abort, in the advisor's order, stop the live model call and record nothing", async () => {
		const providerStarted = Promise.withResolvers<AbortSignal | undefined>();
		const agent = new Agent({
			initialState: { model: createMockModel().model },
			streamFn: async (_model, _context, options) => {
				providerStarted.resolve(options?.signal);
				const aborted = Promise.withResolvers<never>();
				options?.signal?.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
				return aborted.promise;
			},
		});
		const running = settled(agent.prompt("review"));
		const signal = await providerStarted.promise;

		agent.reset();
		const abortedByReset = signal?.aborted;
		agent.abort("advisor reset");
		await running;

		expect({ abortedByReset, recorded: agent.state.messages, streaming: agent.state.isStreaming }).toEqual({
			abortedByReset: true,
			recorded: [],
			streaming: false,
		});
	});

	it("waitForIdle() after a reset waits until the aborted old run settles, which then sends nothing", async () => {
		const { mock, agent } = setup();
		const hookEntered = Promise.withResolvers<void>();
		const order: string[] = [];
		// Honours the abort a timer later, so an idle that does not wait for the old run comes first.
		agent.addBeforeModelCallHook(async signal => {
			hookEntered.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			await Bun.sleep(0);
			order.push("old run's hook returned");
		});
		let reset = false;
		const afterReset = eventsAfter(agent, () => reset);
		const old = settled(agent.prompt("old"));
		await hookEntered.promise;

		reset = true;
		abortThenReset(agent);
		await agent.waitForIdle();
		order.push("idle");

		expect({ order, old: await old, calls: mock.calls.length, recorded: agent.state.messages, afterReset }).toEqual({
			order: ["old run's hook returned", "idle"],
			old: "resolved",
			calls: 0,
			recorded: [],
			afterReset: [],
		});
	});

	it("a prompt right after a reset runs while the old run unwinds and records only its own messages and events", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const toolFinishes = Promise.withResolvers<void>();
		const { mock, agent } = toolRunAgent(
			// Ignores the abort, so the old run is still unwinding while the next prompt runs.
			testTool("slow", async () => {
				toolStarted.resolve();
				await toolFinishes.promise;
				return { content: [{ type: "text", text: "old result" }], details: {} };
			}),
			["next answer"],
		);
		const textOf = (message: AgentMessage): string =>
			message.role === "assistant" || message.role === "toolResult"
				? message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("")
				: userTexts([message]).join("");
		let reset = false;
		const endsAfterReset: string[] = [];
		agent.subscribe(event => {
			if (reset && event.type === "message_end") endsAfterReset.push(textOf(event.message));
		});
		const old = settled(agent.prompt("old"));
		await toolStarted.promise;

		reset = true;
		abortThenReset(agent);
		// reset() clears isStreaming, the only gate of prompt(), so the next prompt starts at once.
		const next = await settled(agent.prompt("next"));
		toolFinishes.resolve();
		await old;

		expect({
			next,
			calls: mock.calls.length,
			recorded: agent.state.messages.map(textOf),
			endsAfterReset,
			streaming: agent.state.isStreaming,
		}).toEqual({
			next: "resolved",
			calls: 2,
			recorded: ["next", "next answer"],
			endsAfterReset: ["next", "next answer"],
			streaming: false,
		});
	});

	it("a reset takes an old Cursor turn's results out of the pending ones, and the old turn leaves a newer turn's", async () => {
		const callOf = (id: string) =>
			Object.assign(
				{ type: "toolCall" as const, id, name: "shell", arguments: {} },
				{ [kCursorExecResolved]: true },
			);
		const resultOf = (toolCallId: string): ToolResultMessage => ({
			role: "toolResult",
			toolCallId,
			toolName: "shell",
			content: [{ type: "text", text: toolCallId }],
			isError: false,
			timestamp: Date.now(),
		});
		const transforms = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let transformCalls = 0;
		let providerCalls = 0;
		let report: (() => void) | undefined;
		const agent = new Agent({
			initialState: { model: createMockModel().model },
			cursorOnToolResult: async reported => {
				const index = transformCalls++;
				started[index]!.resolve();
				await transforms[index]!.promise;
				return reported;
			},
			streamFn: (_model, _context, options) => {
				const id = providerCalls++ === 0 ? "cursor-old" : "cursor-next";
				const stream = new AssistantMessageEventStream();
				report = () => void options?.cursorOnToolResult?.(resultOf(id));
				queueMicrotask(() =>
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage([callOf(id)]) }),
				);
				return stream;
			},
		});
		// Each result arrives as its assistant message opens, so closing that message waits for the result's transform.
		agent.subscribe(event => {
			if (event.type !== "message_start" || event.message.role !== "assistant") return;
			report?.();
			report = undefined;
		});
		const pending = () => agent.getPendingToolResults().map(result => result.toolCallId);

		const old = settled(agent.prompt("old"));
		await started[0]!.promise;
		// Lets the old turn reach its wait for the transform.
		await Bun.sleep(0);
		const beforeReset = pending();
		abortThenReset(agent);
		const afterReset = pending();
		const next = settled(agent.prompt("next"));
		await started[1]!.promise;
		await Bun.sleep(0);
		transforms[0]!.resolve();
		await old;
		const whileNextWaits = pending();
		transforms[1]!.resolve();

		expect({
			beforeReset,
			afterReset,
			whileNextWaits,
			next: await next,
			recorded: agent.state.messages.map(message =>
				message.role === "toolResult" ? `result ${message.toolCallId}` : message.role,
			),
		}).toEqual({
			beforeReset: ["cursor-old"],
			afterReset: [],
			whileNextWaits: ["cursor-next"],
			next: "resolved",
			recorded: ["user", "assistant", "result cursor-next"],
		});
	});

	it("an aside the aside provider hands over as it resets the agent is discarded, not committed", async () => {
		const { agent } = setup();
		const settlements: string[] = [];
		const aside = user("aside");
		Object.defineProperty(aside, ASIDE_MESSAGE_COMMIT, { value: () => settlements.push("committed") });
		Object.defineProperty(aside, ASIDE_MESSAGE_DISCARD, { value: () => settlements.push("discarded") });
		let handed = false;
		agent.setAsideMessageProvider(boundary => {
			if (handed || boundary !== "stop") return [];
			handed = true;
			abortThenReset(agent);
			return [aside];
		});

		await settled(agent.prompt("first"));

		expect({ settlements, recorded: agent.state.messages }).toEqual({ settlements: ["discarded"], recorded: [] });
	});

	it.each<{ interceptor: "onPayload" | "onResponse" | "onSseEvent"; reset: boolean; intercepted: string[] }>([
		{ interceptor: "onPayload", reset: false, intercepted: ["onPayload"] },
		{ interceptor: "onPayload", reset: true, intercepted: [] },
		{ interceptor: "onResponse", reset: false, intercepted: ["onResponse"] },
		{ interceptor: "onResponse", reset: true, intercepted: [] },
		{ interceptor: "onSseEvent", reset: false, intercepted: ["onSseEvent"] },
		{ interceptor: "onSseEvent", reset: true, intercepted: [] },
	])(
		"a frame the provider reports to $interceptor reaches the host only without a reset (reset: $reset)",
		async ({ interceptor, reset, intercepted }) => {
			const providerStarted = Promise.withResolvers<void>();
			const providerResumes = Promise.withResolvers<void>();
			const seen: string[] = [];
			const agent = new Agent({
				initialState: { model: createMockModel().model },
				onPayload: () => {
					seen.push("onPayload");
					return undefined;
				},
				onResponse: () => {
					seen.push("onResponse");
				},
				onSseEvent: () => {
					seen.push("onSseEvent");
				},
				// Ignores the abort until the test lets it go, as a provider between two of its own awaits does.
				streamFn: async (model, _context, options) => {
					providerStarted.resolve();
					await providerResumes.promise;
					if (interceptor === "onPayload") await options?.onPayload?.({}, model, options.signal);
					else if (interceptor === "onResponse") await options?.onResponse?.({ status: 200, headers: {} }, model);
					else options?.onSseEvent?.({ event: "message", data: "{}", raw: ["data: {}"] }, model);
					const stream = new AssistantMessageEventStream();
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
					return stream;
				},
			});
			const running = settled(agent.prompt("first"));
			await providerStarted.promise;
			if (reset) abortThenReset(agent);
			providerResumes.resolve();
			await running;

			expect(seen).toEqual(intercepted);
		},
	);

	it.each([false, true])(
		"a stream event a tool's argument stream resets the agent in reaches the assistant-event interceptor only without a reset (reset: %p)",
		async reset => {
			const { agent } = toolRunAgent({
				...testTool("streamed", async () => ({ content: [{ type: "text", text: "ran" }], details: {} })),
				openArgStream: () => {
					if (reset) abortThenReset(agent);
					return undefined;
				},
			});
			const seen: string[] = [];
			agent.setAssistantMessageEventInterceptor((_message, event) => {
				if (event.type === "toolcall_start") seen.push(event.type);
			});

			await settled(agent.prompt("first"));

			expect(seen).toEqual(reset ? [] : ["toolcall_start"]);
		},
	);

	it.each([false, true])(
		"a Harmony leak audit reaches the host only for a run that was not reset while its response finished (reset: %p)",
		async reset => {
			const resultRequested = Promise.withResolvers<void>();
			const resultReleased = Promise.withResolvers<void>();
			const audits: string[] = [];
			let calls = 0;
			const agent = new Agent({
				initialState: { model: createHarmonyMitigationModel() },
				onHarmonyLeak: event => {
					audits.push(event.action);
				},
				streamFn: () => {
					const text = ++calls === 1 ? "Some prose. analysis to=functions.edit code" : "clean retry";
					const stream = new AssistantMessageEventStream();
					const result = stream.result.bind(stream);
					// The loop awaits the final message before it checks it for a leak.
					stream.result = async () => {
						resultRequested.resolve();
						await resultReleased.promise;
						return result();
					};
					const message = createAssistantMessage([{ type: "text", text }]);
					queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
					return stream;
				},
			});
			const running = settled(agent.prompt("first"));
			await resultRequested.promise;
			if (reset) abortThenReset(agent);
			resultReleased.resolve();
			await running;

			expect(audits).toEqual(reset ? [] : ["abort_retry"]);
		},
	);

	it("a detaching abort after a reset leaves the reset run's tools alone", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const toolFinishes = Promise.withResolvers<void>();
		let detachSignal: AbortSignal | undefined;
		const { agent } = toolRunAgent(
			// Ignores the abort, so the old run is still in its tool when the host aborts again.
			testTool("slow", async () => {
				toolStarted.resolve();
				await toolFinishes.promise;
				return { content: [{ type: "text", text: "old result" }], details: {} };
			}),
			["done"],
			{
				getToolContext: toolCall => {
					detachSignal = toolCall?.detachSignal;
					return undefined;
				},
			},
		);
		const old = settled(agent.prompt("old"));
		await toolStarted.promise;

		abortThenReset(agent);
		agent.abort(undefined, { detachTools: true });
		const detached = detachSignal?.aborted;
		toolFinishes.resolve();
		await old;

		expect({ hasDetachSignal: detachSignal !== undefined, detached }).toEqual({
			hasDetachSignal: true,
			detached: false,
		});
	});

	it("waitForIdle() after a reset returns only once the old run's loop has ended, also when its tool reports progress first", async () => {
		const { agent, order, report, finishTool } = reportingToolAgent();
		const old = settled(agent.prompt("old"));
		const reportProgress = await report;

		abortThenReset(agent);
		const idle = agent.waitForIdle().then(() => order.push("idle"));
		reportProgress("still working");
		// A timer runs only once every pending promise job has run, so an idle that the progress settles comes first.
		await Bun.sleep(0);
		finishTool();
		await idle;

		expect({ order, old: await old }).toEqual({ order: ["old tool returned", "idle"], old: "resolved" });
	});

	it.each(["while the next run runs", "after the next run finished"] as const)(
		"a prompt right after a reset starts while the old tool still reports progress, and the old run ending %s leaves the next run's state alone",
		async oldEnds => {
			const { mock, agent, report, finishTool } = reportingToolAgent(["next answer"]);
			const nextHeld = Promise.withResolvers<void>();
			const nextGoesOn = Promise.withResolvers<void>();
			let holdNext = false;
			agent.addBeforeModelCallHook(async () => {
				if (!holdNext) return;
				holdNext = false;
				nextHeld.resolve();
				await nextGoesOn.promise;
			});
			const textOf = (message: AgentMessage): string =>
				message.role === "assistant" || message.role === "toolResult"
					? message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("")
					: userTexts([message]).join("");
			let reset = false;
			const endsAfterReset: string[] = [];
			const oldToolEventsAfterReset: string[] = [];
			agent.subscribe(event => {
				if (!reset) return;
				if (event.type === "message_end") endsAfterReset.push(textOf(event.message));
				if ("toolCallId" in event && event.toolCallId === "slow-1") oldToolEventsAfterReset.push(event.type);
			});
			const old = settled(agent.prompt("old"));
			const reportProgress = await report;

			reset = true;
			abortThenReset(agent);
			holdNext = oldEnds === "while the next run runs";
			const next = settled(agent.prompt("next"));
			reportProgress("still working");
			if (oldEnds === "while the next run runs") await nextHeld.promise;
			else await next;
			finishTool();
			await old;
			let idle = false;
			void agent.waitForIdle().then(() => {
				idle = true;
			});
			// Lets an idle the old run's end wrongly settled resolve first.
			await Bun.sleep(0);
			const afterOldEnds = { streaming: agent.state.isStreaming, idle };
			nextGoesOn.resolve();

			expect({
				afterOldEnds,
				next: await next,
				calls: mock.calls.length,
				recorded: agent.state.messages.map(textOf),
				endsAfterReset,
				oldToolEventsAfterReset,
			}).toEqual({
				afterOldEnds:
					oldEnds === "while the next run runs"
						? { streaming: true, idle: false }
						: { streaming: false, idle: true },
				next: "resolved",
				calls: 2,
				recorded: ["next", "next answer"],
				endsAfterReset: ["next", "next answer"],
				oldToolEventsAfterReset: [],
			});
		},
	);

	it("a commit hook that resets the agent sends the run's remaining aside prompts back instead of committing them", async () => {
		const { agent } = setup();
		const settlements: string[] = [];
		const prompts = [
			committableAside("first", settlements, () => abortThenReset(agent)),
			committableAside("second", settlements),
		];

		await settled(agent.prompt(prompts));

		expect({ settlements, recorded: agent.state.messages }).toEqual({
			settlements: ["first committed", "second discarded"],
			recorded: [],
		});
	});

	it("a commit hook that resets the agent sends the remaining asides it took back instead of committing them", async () => {
		const { agent } = setup();
		const settlements: string[] = [];
		let handed = false;
		agent.setAsideMessageProvider(boundary => {
			if (handed || boundary !== "stop") return [];
			handed = true;
			return [
				committableAside("first", settlements, () => abortThenReset(agent)),
				committableAside("second", settlements),
			];
		});

		await settled(agent.prompt("prompt"));

		expect({ settlements, recorded: agent.state.messages }).toEqual({
			settlements: ["first committed", "second discarded"],
			recorded: [],
		});
	});

	it.each([false, true])(
		"an afterToolCall hook hears of a tool that returns after an abort only without a reset (reset: %p)",
		async reset => {
			const { agent, report, finishTool } = reportingToolAgent();
			const heard: string[] = [];
			agent.afterToolCall = ctx => {
				heard.push(ctx.toolCall.id);
				return undefined;
			};
			const old = settled(agent.prompt("old"));
			await report;

			if (reset) abortThenReset(agent);
			else agent.abort();
			finishTool();
			await old;

			expect(heard).toEqual(reset ? [] : ["slow-1"]);
		},
	);

	it.each(["an event of the run", "the run's error message"] as const)(
		"a subscriber registered first that resets the agent at %s keeps that event from the later subscribers",
		async at => {
			const { agent } = setup();
			if (at === "the run's error message") {
				agent.addBeforeModelCallHook(() => {
					throw new Error("hook failed");
				});
			}
			let reset = false;
			agent.subscribe(event => {
				if (reset || event.type !== "message_start") return;
				if (event.message.role !== (at === "an event of the run" ? "user" : "assistant")) return;
				reset = true;
				abortThenReset(agent);
			});
			const afterReset = eventsAfter(agent, () => reset);

			await settled(agent.prompt("first"));

			expect({ reset, afterReset, recorded: agent.state.messages }).toEqual({
				reset: true,
				afterReset: [],
				recorded: [],
			});
		},
	);

	it("a first subscriber resetting during a detached update keeps that update from later subscribers", async () => {
		let report: ((text: string) => void) | undefined;
		const { agent } = toolRunAgent(
			testTool("lingering", async (_id, _params, _signal, onUpdate) => {
				report = text => onUpdate?.({ content: [{ type: "text", text }], details: {} });
				return { content: [{ type: "text", text: "started" }], details: {} };
			}),
		);
		await agent.prompt("first");
		let reset = false;
		agent.subscribe(event => {
			if (event.type !== "tool_execution_update") return;
			reset = true;
			agent.reset();
		});
		const afterReset = eventsAfter(agent, () => reset);

		report?.("late progress");

		expect({ reset, afterReset, recorded: agent.state.messages }).toEqual({
			reset: true,
			afterReset: [],
			recorded: [],
		});
	});

	it("a first subscriber that starts a successor run at agent_end leaves that agent_end to the later subscribers", async () => {
		const { mock, agent } = setup();
		let successor: Promise<void> | undefined;
		agent.subscribe(event => {
			if (event.type === "agent_end" && !successor) successor = agent.prompt("successor");
		});
		const laterEnds: string[][] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") laterEnds.push(userTexts(event.messages));
		});

		await agent.prompt("first");
		await successor;

		expect({ laterEnds, sent: sent(mock) }).toEqual({
			laterEnds: [["first"], ["successor"]],
			sent: [["first"], ["first", "successor"]],
		});
	});
});
