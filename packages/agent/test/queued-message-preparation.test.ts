import { describe, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	type QueuedMessageGate,
} from "@oh-my-pi/pi-agent-core";
import type { ToolChoice } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage as user } from "./helpers";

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

/** A gate that keeps the set of messages it claimed and has not released. */
function trackingGate(claimed: Set<AgentMessage>): QueuedMessageGate {
	return {
		claim: (_queue, candidates) => {
			for (const message of candidates) claimed.add(message);
			return [];
		},
		release: messages => {
			for (const message of messages) claimed.delete(message);
		},
	};
}

/** An agent whose first provider call takes queued steering live, then accepts or rejects it. */
function liveSteeringSetup(verdict: "accept" | "reject", afterClaim?: () => void) {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({
		initialState: { model: mock.model },
		streamFn: async (model, context, options) => {
			if (mock.calls.length === 0) {
				const live = options?.liveSteering;
				const signal = options?.signal;
				if (!live || !signal) throw new Error("live steering was not offered");
				await live.wait(signal);
				const claim = await live.claim(signal);
				if (verdict === "accept") claim?.accept();
				else claim?.reject();
				afterClaim?.();
			}
			return mock.stream(model, context, options);
		},
	});
	return { mock, agent };
}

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

/** A run whose first response queues `followUp`, which the run's follow-up poll dequeues for the second model call;
 *  that call then waits, in a before-model-call hook or in the provider, until `release()`. */
function heldFollowUpRun(hold: "hook" | "provider" = "hook", followUp = user("follow-up")) {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const wait = async () => {
		reached.resolve();
		await release.promise;
	};
	const mock = createMockModel({
		handler: async () => {
			const call = mock.calls.length;
			if (call === 1) agent.followUp(followUp);
			if (call === 2 && hold === "provider") await wait();
			return { content: [`answer ${call}`] };
		},
	});
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
	let modelCalls = 0;
	agent.addBeforeModelCallHook(() => (++modelCalls === 2 && hold === "hook" ? wait() : undefined));
	return { mock, agent, followUp, reached: reached.promise, release: () => release.resolve() };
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

	it.each<{
		name: string;
		hold: "hook" | "provider";
		edit: (agent: Agent, followUp: AgentMessage) => void;
		sent: string[][];
	}>([
		...(
			[
				["replaceQueues", (agent: Agent) => agent.replaceQueues([], [])],
				["replaceQueue", (agent: Agent) => agent.replaceQueue("followUp", [])],
				["clearFollowUpQueue", (agent: Agent) => agent.clearFollowUpQueue()],
				["clearAllQueues", (agent: Agent) => agent.clearAllQueues()],
			] as const
		).map(([name, edit]) => ({
			name: `${name} during a before-model-call hook takes the delivered follow-up out of its request`,
			hold: "hook" as const,
			edit,
			sent: [["first"]],
		})),
		{
			name: "a replacement that queues a new follow-up sends it in the same run, without the replaced one",
			hold: "hook",
			edit: agent => agent.replaceQueues([], [user("later")]),
			sent: [["first"], ["first", "later"]],
		},
		{
			name: "a replacement that installs the delivered follow-up again sends it once",
			hold: "hook",
			edit: (agent, followUp) => agent.replaceQueues([], [followUp]),
			sent: [["first"], ["first", "follow-up"]],
		},
		{
			name: "a pending-only replacement leaves the delivered follow-up in its request",
			hold: "hook",
			edit: agent => agent.replaceQueues([], [], "pending"),
			sent: [["first"], ["first", "follow-up"]],
		},
		{
			name: "a replacement after the request was written leaves the follow-up with its run",
			hold: "provider",
			edit: agent => agent.replaceQueues([], []),
			sent: [["first"], ["first", "follow-up"]],
		},
	])("$name", async ({ hold, edit, sent: requests }) => {
		const { mock, agent, followUp, reached, release } = heldFollowUpRun(hold);

		const running = agent.prompt("first");
		await reached;
		if (hold === "hook") expect(agent.peekDeliveringMessages("followUp")).toEqual([followUp]);
		edit(agent, followUp);
		release();
		await running;

		expect({
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			queued: [...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({ sent: requests, recorded: requests.at(-1)!, queued: [] });
	});

	it("an idle drain sends no request for a follow-up a clear took back during a before-model-call hook", async () => {
		const { mock, agent } = readySetup();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		agent.addBeforeModelCallHook(async () => {
			reached.resolve();
			await release.promise;
		});
		agent.followUp(user("taken back"));
		const running = agent.continue(undefined, { queuedOnly: true });
		await reached.promise;
		agent.clearFollowUpQueue();
		release.resolve();
		await running;

		expect(mock.calls).toHaveLength(0);
		expect(userTexts(agent.state.messages)).toEqual([]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("an aside dequeued with a follow-up a clear took back still goes out, without the follow-up", async () => {
		const { mock, agent, reached, release } = heldFollowUpRun();
		let asides = [user("aside")];
		agent.setAsideMessageProvider(boundary => {
			if (boundary !== "stop") return [];
			const taken = asides;
			asides = [];
			return taken;
		});

		const running = agent.prompt("first");
		await reached;
		agent.clearFollowUpQueue();
		release();
		await running;

		expect(sent(mock)).toEqual([["first"], ["first", "aside"]]);
		expect(userTexts(agent.state.messages)).toEqual(["first", "aside"]);
	});

	it("a steering clear during a before-model-call hook still answers the tool results, without the steer", async () => {
		const parameters = type({});
		const steer = user("cleared steer");
		const tool: AgentTool<typeof parameters> = {
			name: "work",
			label: "Work",
			description: "Queues a steer",
			parameters,
			async execute() {
				agent.steer(steer);
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model, tools: [tool] } });
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let modelCalls = 0;
		agent.addBeforeModelCallHook(async () => {
			if (++modelCalls !== 2) return;
			reached.resolve();
			await release.promise;
		});

		const running = agent.prompt("start");
		await reached.promise;
		expect(agent.peekDeliveringMessages("steering")).toEqual([steer]);
		agent.clearSteeringQueue();
		release.resolve();
		await running;

		expect(sent(mock)).toEqual([["start"], ["start"]]);
		expect(mock.calls[1]!.context.messages.some(message => message.role === "toolResult")).toBe(true);
		expect(occurrences(agent, steer)).toBe(0);
	});

	it("a run aborted after a clear took back its delivered follow-up does not record the follow-up", async () => {
		const { mock, agent, reached, release } = heldFollowUpRun();

		const running = agent.prompt("first");
		await reached;
		agent.clearFollowUpQueue();
		agent.abort();
		release();
		await running;

		expect(mock.calls).toHaveLength(1);
		expect(userTexts(agent.state.messages)).toEqual(["first"]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("a replacement that takes back a sent message queued again keeps its earlier occurrence", async () => {
		const first = user("first");
		const { mock, agent, reached, release } = heldFollowUpRun("hook", first);
		const ends: AgentMessage[][] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") ends.push(event.messages);
		});

		const running = agent.prompt(first);
		await reached;
		agent.replaceQueues([], [user("later")]);
		release();
		await running;

		expect({ sent: sent(mock), ended: userTexts(ends[0]!) }).toEqual({
			sent: [["first"], ["first", "later"]],
			ended: ["first", "later"],
		});
	});

	it("a hook that replaces and then throws records the error turn's accepted input without the taken-back follow-up", async () => {
		const { mock, agent, reached, release } = heldFollowUpRun();
		let asides = [user("aside")];
		agent.setAsideMessageProvider(boundary => {
			if (boundary !== "stop") return [];
			const taken = asides;
			asides = [];
			return taken;
		});
		let hookCalls = 0;
		agent.addBeforeModelCallHook(() => {
			if (++hookCalls === 2) throw new Error("hook failed");
		});

		const running = agent.prompt("first");
		await reached;
		agent.clearFollowUpQueue();
		release();
		await running;
		const recorded = userTexts(agent.state.messages);
		await agent.prompt("next");

		expect({ recorded, next: sent(mock).at(-1) }).toEqual({
			recorded: ["first", "aside"],
			next: ["first", "aside", "next"],
		});
	});

	it("the request after a turn a replacement left empty carries the tool choice that turn claimed", async () => {
		const parameters = type({});
		const tool: AgentTool<typeof parameters> = {
			name: "work",
			label: "Work",
			description: "Does work",
			parameters,
			async execute() {
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const choice: ToolChoice = { type: "function", name: "work" };
		let queuedChoice: ToolChoice | undefined;
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				const call = mock.calls.length;
				if (call === 1) {
					agent.followUp(user("follow-up"));
					queuedChoice = choice;
				}
				return { content: [`answer ${call}`] };
			},
		});
		const agent = new Agent({
			streamFn: mock.stream,
			initialState: { model: mock.model, tools: [tool] },
			getToolChoice: () => {
				const next = queuedChoice;
				queuedChoice = undefined;
				return next;
			},
		});
		let modelCalls = 0;
		agent.addBeforeModelCallHook(async () => {
			if (++modelCalls !== 2) return;
			reached.resolve();
			await release.promise;
		});

		const running = agent.prompt("first");
		await reached.promise;
		agent.replaceQueues([], [user("later")]);
		release.resolve();
		await running;

		expect(mock.calls.map(call => [userTexts(call.context.messages), call.options?.toolChoice])).toEqual([
			[["first"], undefined],
			[["first", "later"], choice],
		]);
	});

	it("the request after a turn a replacement left empty carries the reminder that turn added, recorded once", async () => {
		const reminder = user("reminder");
		let armed = false;
		let satisfied = false;
		const parameters = type({});
		const tool: AgentTool<typeof parameters> = {
			name: "work",
			label: "Work",
			description: "Does work",
			parameters,
			async execute() {
				satisfied = true;
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				const call = mock.calls.length;
				if (call === 1) {
					agent.followUp(user("follow-up"));
					armed = true;
				}
				if (call === 2) return { content: [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }] };
				return { content: [`answer ${call}`] };
			},
		});
		const agent = new Agent({
			streamFn: mock.stream,
			initialState: { model: mock.model, tools: [tool] },
			getToolChoice: () =>
				armed && !satisfied ? { soft: true, id: "work needed", toolName: "work", reminder: [reminder] } : undefined,
		});
		let modelCalls = 0;
		agent.addBeforeModelCallHook(async () => {
			if (++modelCalls !== 2) return;
			reached.resolve();
			await release.promise;
		});

		const running = agent.prompt("first");
		await reached.promise;
		agent.replaceQueues([], [user("later")]);
		release.resolve();
		await running;

		expect(sent(mock)).toEqual([["first"], ["first", "later", "reminder"], ["first", "later", "reminder"]]);
		expect(occurrences(agent, reminder)).toBe(1);
	});
});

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

	it.each<{ name: string; hold: "hook" | "provider"; released: string[][]; sent: string[][] }>([
		{
			name: "releases the claim of a follow-up a replacement takes back during a before-model-call hook, not of its context",
			hold: "hook",
			released: [["follow-up"]],
			sent: [["first"]],
		},
		{
			name: "keeps the claim of a follow-up a replacement after the request was written leaves in its request",
			hold: "provider",
			released: [],
			sent: [["first"], ["first", "follow-up", "context"]],
		},
	])("$name", async ({ hold, released, sent: requests }) => {
		const { mock, agent, reached, release } = heldFollowUpRun(hold);
		const releases: string[][] = [];
		agent.queuedMessageGate = { claim: () => [], release: messages => releases.push(userTexts(messages)) };
		agent.prepareQueuedMessages = () => ({ commit: () => [user("context")] });

		const running = agent.prompt("first");
		await reached;
		agent.replaceQueues([], []);
		release();
		await running;

		expect({ released: releases, sent: sent(mock) }).toEqual({ released, sent: requests });
	});

	it("releases only the claim of a steer that is also the prompt object, and sends the prompt", async () => {
		const { mock, agent } = setup();
		const both = user("both");
		const releases: string[][] = [];
		agent.queuedMessageGate = { claim: () => [], release: messages => releases.push(userTexts(messages)) };
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let modelCalls = 0;
		agent.addBeforeModelCallHook(async () => {
			if (++modelCalls !== 1) return;
			reached.resolve();
			await release.promise;
		});

		agent.steer(both);
		const running = agent.prompt(both);
		await reached.promise;
		agent.clearSteeringQueue();
		release.resolve();
		await running;

		expect({ sent: sent(mock), recorded: userTexts(agent.state.messages), releases }).toEqual({
			sent: [["both"]],
			recorded: ["both"],
			releases: [["both"]],
		});
	});

	it.each(["deadline", "aside rejection"] as const)(
		"releases once the claim of a steer a clear takes back while the run waits for asides, before the %s ends the run",
		async exit => {
			const parameters = type({});
			const steer = user("steer");
			const tool: AgentTool<typeof parameters> = {
				name: "work",
				label: "Work",
				description: "Queues a steer",
				parameters,
				async execute() {
					agent.steer(steer);
					return { content: [{ type: "text", text: "worked" }], details: {} };
				},
			};
			const mock = createMockModel({
				responses: [
					{ content: [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }] },
					{ content: ["done"] },
				],
			});
			const deadline = Date.now() + 60_000;
			const agent = new Agent({
				streamFn: mock.stream,
				initialState: { model: mock.model, tools: [tool] },
				deadline: exit === "deadline" ? deadline : undefined,
			});
			const releases: string[][] = [];
			agent.queuedMessageGate = { claim: () => [], release: messages => releases.push(userTexts(messages)) };
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			agent.setAsideMessageProvider(async boundary => {
				if (boundary !== "work") return [];
				reached.resolve();
				await release.promise;
				if (exit === "aside rejection") throw new Error("aside failed");
				return [];
			});

			const running = agent.prompt("start");
			await reached.promise;
			agent.clearSteeringQueue();
			// The deadline passes while the run waits for asides.
			const now = exit === "deadline" ? spyOn(Date, "now").mockReturnValue(deadline) : undefined;
			try {
				release.resolve();
				await running;
			} finally {
				now?.mockRestore();
			}

			expect({ releases, sent: sent(mock), queued: agent.hasQueuedMessages() }).toEqual({
				releases: [["steer"]],
				sent: [["start"]],
				queued: false,
			});
		},
	);

	it("a throwing release leaves a failed turn's aside in the transcript and reports the hook's error", async () => {
		const { agent, reached, release } = heldFollowUpRun();
		agent.queuedMessageGate = {
			claim: () => [],
			release: () => {
				throw new Error("release failed");
			},
		};
		let asides = [user("aside")];
		agent.setAsideMessageProvider(boundary => {
			if (boundary !== "stop") return [];
			const taken = asides;
			asides = [];
			return taken;
		});
		let hookCalls = 0;
		agent.addBeforeModelCallHook(() => {
			if (++hookCalls === 2) throw new Error("hook failed");
		});

		const running = agent.prompt("first");
		await reached;
		agent.clearFollowUpQueue();
		release();
		await running;

		expect({ recorded: userTexts(agent.state.messages), error: agent.state.error }).toEqual({
			recorded: ["first", "aside"],
			error: "hook failed",
		});
	});

	it("a replacement that installs the delivered follow-up again leaves it claimed by its new delivery", async () => {
		const { agent, followUp, reached, release } = heldFollowUpRun();
		const claimed = new Set<AgentMessage>();
		agent.queuedMessageGate = trackingGate(claimed);

		const running = agent.prompt("first");
		await reached;
		agent.replaceQueues([], [followUp]);
		release();
		await running;

		expect(claimed.has(followUp)).toBe(true);
	});

	it("a throwing release still puts the input an aborted run did not send back in its queue", async () => {
		const { agent, followUp, reached, release } = heldFollowUpRun();
		agent.queuedMessageGate = {
			claim: () => [],
			release: () => {
				throw new Error("release failed");
			},
		};

		const running = agent.prompt("first");
		await reached;
		agent.abort();
		release();
		const outcome = await running.then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		expect({ outcome, queued: agent.peekFollowUpQueue() }).toEqual({ outcome: "resolved", queued: [followUp] });
	});

	it.each<{ loop: "never starts" | "runs"; replaced: boolean; queued: string[] }>([
		{ loop: "never starts", replaced: true, queued: [] },
		{ loop: "never starts", replaced: false, queued: ["follow-up"] },
		{ loop: "runs", replaced: true, queued: [] },
		{ loop: "runs", replaced: false, queued: ["follow-up"] },
	])(
		"a continuation whose loop $loop settles its batch once (replaced: $replaced)",
		async ({ loop, replaced, queued }) => {
			const { mock, agent } = readySetup();
			const releases: string[][] = [];
			agent.queuedMessageGate = { claim: () => [], release: messages => releases.push(userTexts(messages)) };
			agent.followUp(user("follow-up"));

			if (loop === "never starts") {
				// The batch is dequeued; with no model the continuation never starts its loop.
				agent.setModel(undefined);
				if (replaced) {
					const stop = agent.onQueueChange(() => {
						if (agent.peekDeliveringMessages("followUp").length === 0) return;
						stop();
						agent.clearFollowUpQueue();
					});
				}
				await expect(agent.continue(undefined, { queuedOnly: true })).rejects.toThrow("No model configured");
			} else {
				const reached = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				agent.addBeforeModelCallHook(async () => {
					reached.resolve();
					await release.promise;
				});
				const running = agent.continue(undefined, { queuedOnly: true });
				await reached.promise;
				if (replaced) agent.clearFollowUpQueue();
				else agent.abort();
				release.resolve();
				await running;
			}

			expect({ releases, queued: userTexts(agent.peekFollowUpQueue()), requests: mock.calls.length }).toEqual({
				releases: [["follow-up"]],
				queued,
				requests: 0,
			});
		},
	);

	it.each<{
		exit: "the deadline at the run's start" | "a throwing first steering poll" | "the deadline at the first turn";
		releases: string[][];
	}>([
		{ exit: "the deadline at the run's start", releases: [["follow-up"]] },
		{ exit: "a throwing first steering poll", releases: [["steer"], ["follow-up"]] },
		{ exit: "the deadline at the first turn", releases: [["steer", "follow-up"]] },
	])(
		"a continuation's batch a clear takes back before its first turn is neither recorded nor kept claimed when $exit ends the run",
		async ({ exit, releases: expected }) => {
			let now = Date.now();
			const deadline = now + 60_000;
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			try {
				const { mock, agent } = readySetup(exit.includes("deadline") ? { deadline } : {});
				const releases: string[][] = [];
				agent.queuedMessageGate = { claim: () => [], release: messages => releases.push(userTexts(messages)) };
				agent.followUp(user("follow-up"));
				// The clear lands as the continuation dequeues the follow-up, before its loop starts.
				const stop = agent.onQueueChange(() => {
					if (agent.peekDeliveringMessages("followUp").length === 0) return;
					stop();
					agent.clearFollowUpQueue();
					if (exit === "the deadline at the run's start") now = deadline;
					else agent.steer(user("steer"));
				});
				if (exit === "a throwing first steering poll") {
					agent.prepareQueuedMessages = (_messages, _signal, queue) => {
						if (queue === "steering") throw new Error("steering preparation failed");
						return undefined;
					};
				}
				if (exit === "the deadline at the first turn") {
					// The deadline passes while the run's first steering poll dequeues the steer.
					agent.addBeforeQueuedMessageDequeueHook(async () => {
						if (agent.peekSteeringQueue().length > 0) now = deadline;
					});
				}

				await agent.continue(undefined, { queuedOnly: true });

				expect({ recorded: userTexts(agent.state.messages), releases, requests: mock.calls.length }).toEqual({
					recorded: [],
					releases: expected,
					requests: 0,
				});
			} finally {
				clock.mockRestore();
			}
		},
	);

	it("keeps the claim of a steer live steering took when a clear marks it before the take is reported", async () => {
		const { mock, agent } = liveSteeringSetup("accept");
		const claimed = new Set<AgentMessage>();
		agent.queuedMessageGate = trackingGate(claimed);
		const steer = user("steer");
		// The clear lands as live steering dequeues the steer, before the loop reports it taken.
		const stop = agent.onQueueChange(() => {
			if (agent.peekDeliveringMessages("steering").length === 0) return;
			stop();
			agent.clearSteeringQueue();
		});

		const running = agent.prompt("start");
		agent.steer(steer);
		await running;

		expect({
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			liveSteered: steer.role === "user" && steer.liveSteered === true,
			claimed: claimed.has(steer),
		}).toEqual({
			sent: [["start"], ["start", "steer"]],
			recorded: ["start", "steer"],
			liveSteered: true,
			claimed: true,
		});
	});

	it("keeps the claim of a message another batch of the turn sends when a clear takes back its steering batch", async () => {
		const { mock, agent } = setup();
		const both = user("both");
		const claimed = new Set<AgentMessage>();
		agent.queuedMessageGate = trackingGate(claimed);
		agent.followUp(both);
		// Steered as the run yields, so one poll dequeues it as a steer and as a follow-up.
		let yields = 0;
		agent.setOnBeforeYield(() => {
			if (++yields === 1) agent.steer(both);
		});
		let hookCalls = 0;
		agent.addBeforeModelCallHook(() => {
			if (++hookCalls === 2) agent.clearSteeringQueue();
		});

		await agent.prompt("first");

		expect({ sent: sent(mock), recorded: userTexts(agent.state.messages), claimed: claimed.has(both) }).toEqual({
			sent: [["first"], ["first", "both"]],
			recorded: ["first", "both"],
			claimed: true,
		});
	});

	it("keeps the claim of a message live steering sends when a clear takes back a steering batch that holds it too", async () => {
		const both = user("both");
		// The provider rejects the live steer, so the next turn carries it and the steer queued again after it.
		const { mock, agent } = liveSteeringSetup("reject", () => agent.steer(both));
		const claimed = new Set<AgentMessage>();
		agent.queuedMessageGate = trackingGate(claimed);
		let hookCalls = 0;
		agent.addBeforeModelCallHook(() => {
			if (++hookCalls === 2) agent.clearSteeringQueue();
		});

		const running = agent.prompt("start");
		agent.steer(both);
		await running;

		expect({ sent: sent(mock), recorded: userTexts(agent.state.messages), claimed: claimed.has(both) }).toEqual({
			sent: [["start"], ["start", "both"]],
			recorded: ["start", "both"],
			claimed: true,
		});
	});
});
