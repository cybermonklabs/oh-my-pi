import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type QueuedDeliveryHold } from "@oh-my-pi/pi-agent-core";
import type { AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage } from "./helpers";

/** The user texts of `messages`, in order. */
function texts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role !== "user"
			? []
			: typeof message.content === "string"
				? [message.content]
				: message.content.filter(block => block.type === "text").map(block => block.text),
	);
}

interface SetupOptions {
	/** Responses for the first requests; later requests answer "done". */
	responses?: MockResponse[];
	tools?: AgentTool[];
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
}

/** An agent on a mock model; `requests()` lists the user texts of every request it sent, in order. */
function setup(options: SetupOptions = {}) {
	const mock = createMockModel({ responses: options.responses, handler: { content: ["done"] } });
	const agent = new Agent({
		streamFn: mock.stream,
		initialState: { model: mock.model, tools: options.tools ?? [] },
		steeringMode: options.steeringMode,
		followUpMode: options.followUpMode,
	});
	const requests = () => mock.calls.map(call => texts(call.context.messages));
	return { agent, mock, requests };
}

/** A transcript a continuation can resume from: it ends on an assistant reply with no tool call. */
function readyTranscript(): AgentMessage[] {
	return [createAssistantMessage([{ type: "text", text: "ready" }])];
}

const WORK_CALL: MockResponse = { content: [{ type: "toolCall", id: "call-1", name: "work", arguments: {} }] };

/** A `work` tool that returns at once. */
function immediateTool(): AgentTool {
	const schema = type({});
	const tool: AgentTool<typeof schema> = {
		name: "work",
		label: "Work",
		description: "Returns at once",
		parameters: schema,
		async execute() {
			return { content: [{ type: "text", text: "worked" }], details: {} };
		},
	};
	return tool as AgentTool;
}

/** An interruptible `work` tool that runs until `finish()` or until its signal aborts; `interrupted` resolves then. */
function waitingTool() {
	const started = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const interrupted = Promise.withResolvers<void>();
	const state = { interrupted: false };
	const schema = type({});
	const tool: AgentTool<typeof schema> = {
		name: "work",
		label: "Work",
		description: "Waits until the test lets it finish",
		parameters: schema,
		interruptible: true,
		async execute(_id, _args, signal) {
			started.resolve();
			signal?.addEventListener("abort", () => interrupted.resolve(), { once: true });
			await Promise.race([finished.promise, interrupted.promise]);
			state.interrupted = signal?.aborted === true;
			return { content: [{ type: "text", text: "worked" }], details: {} };
		},
	};
	return {
		tool: tool as AgentTool,
		started: started.promise,
		interrupted: interrupted.promise,
		finish: () => finished.resolve(),
		state,
	};
}

/**
 * About 100 ms of real time. Showing that the steering watcher or live steering does NOT react to a held steer needs
 * a window: no event marks a reaction that never comes. Unheld, the watcher reacts within a few event-loop turns.
 */
async function letWatchersRun(): Promise<void> {
	for (let turn = 0; turn < 5; turn++) await Bun.sleep(20);
}

describe("every take under a hold", () => {
	it("a run under the hold takes no unstaged steer; the first run after the release takes it", async () => {
		const { agent, requests } = setup();
		agent.steer(createUserMessage("held"));
		const hold = agent.holdQueuedDelivery();

		await agent.prompt("P");
		expect(requests()).toEqual([["P"]]);
		expect(texts(agent.peekSteeringQueue())).toEqual(["held"]);

		hold.release();
		await agent.continue();
		expect(requests()).toEqual([["P"], ["P", "held"]]);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});

	it("a take the hold turns away runs no before-dequeue hook", async () => {
		const { agent, requests } = setup();
		agent.replaceMessages(readyTranscript());
		let hooks = 0;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			hooks++;
		});
		agent.steer(createUserMessage("held"));
		const hold = agent.holdQueuedDelivery();

		await agent.continue();
		expect(hooks).toBe(0);
		expect(requests()).toEqual([]);

		hold.release();
		await agent.continue();
		expect(hooks).toBe(1);
		expect(requests()).toEqual([["held"]]);
	});

	it("a hold taken while the dequeue's hooks run still keeps the steer queued", async () => {
		const { agent, requests } = setup();
		agent.replaceMessages(readyTranscript());
		let hold: QueuedDeliveryHold | undefined;
		// The hold starts inside the await between the dequeue's entry and its take.
		agent.addBeforeQueuedMessageDequeueHook(() => {
			hold ??= agent.holdQueuedDelivery();
		});
		agent.steer(createUserMessage("held"));

		await agent.continue();
		expect(requests()).toEqual([]);
		expect(texts(agent.peekSteeringQueue())).toEqual(["held"]);
		hold?.release();
	});

	it("a take retried after its claimed batch lost a message reads the hold again before it prepares", async () => {
		const { agent, requests } = setup({ steeringMode: "all" });
		const removed = createUserMessage("removed");
		let preparations = 0;
		let hold: QueuedDeliveryHold | undefined;
		agent.prepareQueuedMessages = async () => {
			preparations++;
			if (!hold) {
				hold = agent.holdQueuedDelivery();
				// Removing part of the claimed batch makes the take retry with the rest.
				agent.removePendingQueuedMessages(new Set([removed]));
			}
			return undefined;
		};
		agent.steer([removed, createUserMessage("kept")]);

		await agent.prompt("P");
		expect(preparations).toBe(1);
		expect(requests()).toEqual([["P"]]);
		expect(texts(agent.peekSteeringQueue())).toEqual(["kept"]);

		agent.prepareQueuedMessages = undefined;
		hold?.release();
		await agent.continue();
		expect(requests()).toEqual([["P"], ["P", "kept"]]);
	});

	it("a hold that starts while a claimed batch prepares turns the claim away before it commits", async () => {
		const { agent, requests } = setup();
		let hold: QueuedDeliveryHold | undefined;
		agent.prepareQueuedMessages = async () => {
			hold ??= agent.holdQueuedDelivery();
			return undefined;
		};
		agent.steer(createUserMessage("held"));

		await agent.prompt("P");
		expect(requests()).toEqual([["P"]]);
		expect(texts(agent.peekSteeringQueue())).toEqual(["held"]);

		agent.prepareQueuedMessages = undefined;
		hold?.release();
		await agent.continue();
		expect(requests()).toEqual([["P"], ["P", "held"]]);
	});

	it("a claimed staged batch that is still the next staged one commits after its preparation", async () => {
		const { agent, requests } = setup();
		let preparations = 0;
		agent.prepareQueuedMessages = async () => {
			preparations++;
			return undefined;
		};
		agent.steer(createUserMessage("unstaged"));
		const hold = agent.holdQueuedDelivery();
		hold.stage("steering", createUserMessage("S"));
		hold.completeStaging();

		await agent.prompt("P");
		expect(requests()).toEqual([
			["P", "S"],
			["P", "S", "unstaged"],
		]);
		expect(preparations).toBe(2);
		expect(hold.ended).toBe(true);
	});

	it("a follow-up wake whose dequeue hook takes a hold and stages a follow-up neither takes it nor starts a run", async () => {
		const { agent, requests } = setup();
		agent.replaceMessages(readyTranscript());
		agent.followUp(createUserMessage("unstaged"));
		let hold: QueuedDeliveryHold | undefined;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			if (hold) return;
			hold = agent.holdQueuedDelivery();
			hold.stage("followUp", createUserMessage("B"));
		});
		const events: string[] = [];
		agent.subscribe(event => {
			events.push(event.type);
		});

		await agent.continue(undefined, { followUpWake: { accept: () => true } });

		expect(events).not.toContain("agent_start");
		expect(requests()).toEqual([]);
		expect(hold?.stagedPending).toBe(1);
		expect(texts(agent.peekFollowUpQueue())).toEqual(["B", "unstaged"]);
		hold?.release();
	});
});

describe("staged messages are exemptions taken in staging order", () => {
	it("stage places a message ahead of unstaged input and after earlier staged messages", () => {
		const { agent } = setup();
		agent.steer(createUserMessage("U1"));
		agent.followUp(createUserMessage("U2"));
		const hold = agent.holdQueuedDelivery();
		hold.stage("steering", createUserMessage("S1"));
		hold.stage("followUp", createUserMessage("F1"));
		hold.stage("steering", createUserMessage("S2"));

		expect(texts(agent.peekSteeringQueue())).toEqual(["S1", "S2", "U1"]);
		expect(texts(agent.peekFollowUpQueue())).toEqual(["F1", "U2"]);
		expect(hold.stagedPending).toBe(3);
		hold.release();
	});

	it("A by prompt, a staged follow-up B and an unstaged steer: B arrives at A's yield after its tool work, then the steer", async () => {
		const { agent, requests } = setup({
			responses: [WORK_CALL, { content: ["after the tool"] }],
			tools: [immediateTool()],
		});
		const hold = agent.holdQueuedDelivery();
		agent.steer(createUserMessage("steer"));
		hold.stage("followUp", createUserMessage("B"));
		hold.completeStaging();

		await agent.prompt("A");

		// The second request carries A's tool result; neither B nor the steer rides with the tool work.
		expect(requests()).toEqual([["A"], ["A"], ["A", "B"], ["A", "B", "steer"]]);
		expect(texts(agent.state.messages)).toEqual(["A", "B", "steer"]);
		expect(hold.ended).toBe(true);
	});

	it("a staged steer waits behind an older staged follow-up, and unstaged input waits for both", async () => {
		const { agent, requests } = setup();
		const hold = agent.holdQueuedDelivery();
		agent.steer(createUserMessage("unstaged"));
		hold.stage("followUp", createUserMessage("F1"));
		hold.stage("steering", createUserMessage("S2"));
		hold.completeStaging();

		await agent.prompt("P");

		expect(requests()).toEqual([["P"], ["P", "F1"], ["P", "F1", "S2"], ["P", "F1", "S2", "unstaged"]]);
		expect(hold.ended).toBe(true);
	});

	it("in all mode a take returns the next staged messages of its queue while each is the oldest staged one", async () => {
		const { agent, requests } = setup({ steeringMode: "all", followUpMode: "all" });
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("F1"));
		hold.stage("followUp", createUserMessage("F2"));
		hold.stage("steering", createUserMessage("S3"));
		hold.stage("followUp", createUserMessage("F4"));
		hold.completeStaging();

		await agent.prompt("P");

		expect(requests()).toEqual([["P"], ["P", "F1", "F2"], ["P", "F1", "F2", "S3"], ["P", "F1", "F2", "S3", "F4"]]);
	});

	it("in one-at-a-time mode a take returns one staged message", async () => {
		const { agent, requests } = setup();
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("F1"));
		hold.stage("followUp", createUserMessage("F2"));
		hold.completeStaging();

		await agent.prompt("P");

		expect(requests()).toEqual([["P"], ["P", "F1"], ["P", "F1", "F2"]]);
	});

	it("staged messages of several holds are taken in staging order across the holds", async () => {
		const { agent, requests } = setup();
		const first = agent.holdQueuedDelivery();
		const second = agent.holdQueuedDelivery();
		first.stage("followUp", createUserMessage("X"));
		second.stage("steering", createUserMessage("Y"));
		first.completeStaging();
		second.completeStaging();

		await agent.prompt("P");

		expect(requests()).toEqual([["P"], ["P", "X"], ["P", "X", "Y"]]);
		expect(first.ended).toBe(true);
		expect(second.ended).toBe(true);
	});

	it("the next-batch views show the staged batch a take returns", () => {
		const { agent } = setup();
		agent.steer(createUserMessage("unstaged"));
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("F"));
		hold.stage("steering", createUserMessage("S"));

		expect(agent.peekNextQueuedBatch("steering")).toEqual([]);
		expect(texts(agent.peekNextQueuedBatch("followUp"))).toEqual(["F"]);
		expect(texts(agent.peekNextFollowUpBatch())).toEqual(["F"]);
		hold.release();
	});
});

describe("tool interrupts, live steering and the steering waiter under a hold", () => {
	it("a held steer interrupts no running interruptible tool and is not injected after it", async () => {
		const work = waitingTool();
		const { agent, requests } = setup({
			responses: [WORK_CALL, { content: ["after the tool"] }],
			tools: [work.tool],
		});
		const run = agent.prompt("P");
		await work.started;
		const hold = agent.holdQueuedDelivery();
		agent.steer(createUserMessage("held"));
		await letWatchersRun();
		work.finish();
		await run;

		expect(work.state.interrupted).toBe(false);
		expect(requests().flat()).not.toContain("held");
		expect(texts(agent.peekSteeringQueue())).toEqual(["held"]);
		hold.release();
	});

	it("a steer held since before the run interrupts no interruptible tool at the batch's first steering check", async () => {
		const work = waitingTool();
		const { agent, requests } = setup({
			responses: [WORK_CALL, { content: ["after the tool"] }],
			tools: [work.tool],
		});
		// Queued before the run, so the tool batch's first check (which runs before any waiter) sees it queued.
		agent.steer(createUserMessage("held"));
		const hold = agent.holdQueuedDelivery();

		const run = agent.prompt("P");
		// Raced against the run: an interrupt at that check skips the tool before it starts, and the run then ends
		// on its own, so a skipped tool reads as `toolRan: false` instead of waiting for a start that never comes.
		const toolRan = await Promise.race([work.started.then(() => true), run.then(() => false)]);
		if (toolRan) {
			await letWatchersRun();
			work.finish();
		}
		await run;

		expect({ toolRan, interrupted: work.state.interrupted }).toEqual({ toolRan: true, interrupted: false });
		expect(requests().flat()).not.toContain("held");
		expect(texts(agent.peekSteeringQueue())).toEqual(["held"]);
		hold.release();
	});

	it("a staged steer that is the oldest staged message interrupts a running interruptible tool", async () => {
		const work = waitingTool();
		const { agent, requests } = setup({ responses: [WORK_CALL], tools: [work.tool] });
		const run = agent.prompt("P");
		await work.started;
		const hold = agent.holdQueuedDelivery();
		agent.steer(createUserMessage("unstaged"));
		await letWatchersRun();
		expect(work.state.interrupted).toBe(false);

		hold.stage("steering", createUserMessage("S"));
		hold.completeStaging();
		await work.interrupted;
		await run;

		expect(work.state.interrupted).toBe(true);
		expect(requests()).toEqual([["P"], ["P", "S"], ["P", "S", "unstaged"]]);
	});

	it("a staged steer behind an older staged follow-up interrupts no tool", async () => {
		const work = waitingTool();
		const { agent, requests } = setup({
			responses: [WORK_CALL, { content: ["after the tool"] }],
			tools: [work.tool],
		});
		const run = agent.prompt("P");
		await work.started;
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("F"));
		hold.stage("steering", createUserMessage("S"));
		hold.completeStaging();
		await letWatchersRun();
		work.finish();
		await run;

		expect(work.state.interrupted).toBe(false);
		expect(requests()).toEqual([["P"], ["P"], ["P", "F"], ["P", "F", "S"]]);
	});

	it("the last release wakes the steering waiter for a steer held while a tool ran, and the steer interrupts the tool then", async () => {
		const work = waitingTool();
		const { agent, requests } = setup({ responses: [WORK_CALL], tools: [work.tool] });
		const run = agent.prompt("P");
		await work.started;
		const first = agent.holdQueuedDelivery();
		const second = agent.holdQueuedDelivery();
		agent.steer(createUserMessage("held"));
		await letWatchersRun();

		first.release();
		await letWatchersRun();
		// Another hold is still up.
		expect(work.state.interrupted).toBe(false);

		second.release();
		await work.interrupted;
		await run;
		expect(work.state.interrupted).toBe(true);
		expect(requests()).toEqual([["P"], ["P", "held"]]);
	});

	it("live steering neither wakes for nor takes a held steer during a response", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		let woke: boolean | undefined;
		let claimed: unknown;
		const streamFn: StreamFn = async (model, context, options) => {
			if (woke === undefined) {
				const live = options?.liveSteering;
				if (!live) throw new Error("live steering was not offered");
				const waiting = new AbortController();
				woke = await Promise.race([live.wait(waiting.signal).then(() => true), letWatchersRun().then(() => false)]);
				waiting.abort();
				claimed = await live.claim(new AbortController().signal);
			}
			return mock.stream(model, context, options);
		};
		const agent = new Agent({ streamFn, initialState: { model: mock.model } });
		agent.steer(createUserMessage("held"));
		const hold = agent.holdQueuedDelivery();

		await agent.prompt("P");

		expect(woke).toBe(false);
		expect(claimed).toBeUndefined();
		expect(texts(agent.peekSteeringQueue())).toEqual(["held"]);
		hold.release();
	});

	it("a steer queued under a hold during a response does not wake live steering's wait", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		let woke: boolean | undefined;
		// Assigned once, below: the stream closure reads it only when a request is already in flight.
		const streamFn: StreamFn = async (model, context, options) => {
			if (woke === undefined) {
				const live = options?.liveSteering;
				if (!live) throw new Error("live steering was not offered");
				const waiting = new AbortController();
				const waited = live.wait(waiting.signal).then(() => true);
				// Queued after the wait was installed: only a waiter the hold lets through resolves it.
				agent.steer(createUserMessage("held"));
				woke = await Promise.race([waited, letWatchersRun().then(() => false)]);
				waiting.abort();
			}
			return mock.stream(model, context, options);
		};
		const agent: Agent = new Agent({ streamFn, initialState: { model: mock.model } });
		const hold = agent.holdQueuedDelivery();

		await agent.prompt("P");

		expect(woke).toBe(false);
		expect(texts(agent.peekSteeringQueue())).toEqual(["held"]);
		hold.release();
	});
});

/**
 * An agent with a follow-up batch a stopped run parked for its continuation (as in queued-message-handoff-edits).
 * `staged`: an earlier hold staged that follow-up, and the stopped run took it under that hold.
 */
async function parkedFollowUp(options: { staged?: boolean } = {}) {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({
		streamFn: mock.stream,
		initialState: { model: mock.model },
		steeringMode: "all",
		followUpMode: "all",
	});
	agent.replaceMessages(readyTranscript());
	agent.prepareQueuedMessages = messages => {
		const preview = {
			systemPrompt: ["test"],
			baseSystemPrompt: ["test"],
			claimsRecall: false,
			messages: [],
			isCurrent: () => true,
			commit: () => true,
		};
		return {
			commit: () => [],
			inputContext: { owners: messages, initial: preview, isOwned: () => true, prepare: () => preview },
		};
	};
	const removeGate = agent.addBeforeModelCall(() => ({ stop: true, requeueUndelivered: true }));
	const parked = createUserMessage("parked");
	if (options.staged) {
		const earlier = agent.holdQueuedDelivery();
		earlier.stage("followUp", parked);
		earlier.completeStaging();
	} else agent.followUp(parked);
	await agent.continue();
	removeGate();
	expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);
	const requests = () => mock.calls.map(call => texts(call.context.messages));
	return { agent, mock, requests };
}

describe("parked batches under a hold", () => {
	it("a run under the hold does not adopt a batch a stopped run parked", async () => {
		const { agent, requests } = await parkedFollowUp();
		const hold = agent.holdQueuedDelivery();

		await agent.prompt("P");
		expect(requests().flat()).not.toContain("parked");
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);

		hold.release();
		await agent.continue();
		expect(requests().flat()).toContain("parked");
	});

	it("a run started under the hold leaves the parked batch parked while it chooses its route", async () => {
		const { agent, requests } = await parkedFollowUp();
		const hold = agent.holdQueuedDelivery();
		let parkedWhileRouting: boolean | undefined;
		agent.setRouteHook(async ({ model }) => {
			parkedWhileRouting = agent.hasHandedOffQueuedMessages("followUp");
			return { model };
		});

		await agent.prompt("P");

		expect({ parkedWhileRouting, requests: requests() }).toEqual({ parkedWhileRouting: true, requests: [["P"]] });
		hold.release();
	});

	it("a continuation under the hold does not resume a parked batch", async () => {
		const { agent, requests } = await parkedFollowUp();
		const hold = agent.holdQueuedDelivery();

		await agent.continue();
		expect(requests()).toEqual([]);
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);
		hold.release();
	});

	it("a follow-up wake under the hold runs no dequeue hook and reports no empty dequeue for a parked batch", async () => {
		const { agent, requests } = await parkedFollowUp();
		const hold = agent.holdQueuedDelivery();
		// A staged follow-up is what the wake's take would find eligible, so only the wake's own check stops it.
		hold.stage("followUp", createUserMessage("B"));
		hold.completeStaging();
		let hooks = 0;
		let emptyDequeues = 0;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			hooks++;
		});
		agent.onEmptyQueuedMessageDequeue = () => {
			emptyDequeues++;
		};

		await agent.continue(undefined, { followUpWake: { accept: () => true } });

		expect({ hooks, emptyDequeues, requests: requests() }).toEqual({ hooks: 0, emptyDequeues: 0, requests: [] });
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);
		expect(hold.stagedPending).toBe(1);
		agent.onEmptyQueuedMessageDequeue = undefined;
		hold.release();
	});

	it("a follow-up wake under the hold does not run for a parked batch", async () => {
		const { agent, requests } = await parkedFollowUp();
		const hold = agent.holdQueuedDelivery();

		await agent.continue(undefined, { followUpWake: { accept: () => true } });
		expect(requests()).toEqual([]);
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);
		hold.release();
	});

	it("a continuation that takes the last staged message hands over a parked batch only behind it", async () => {
		const { agent, requests } = await parkedFollowUp();
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("B"));
		hold.completeStaging();

		await agent.continue();

		expect(requests()).toEqual([["B", "parked"]]);
		expect(hold.ended).toBe(true);
	});

	it("a parked batch a run adopted before a hold began stays parked while the hold is up, then goes after the release", async () => {
		const { agent, requests } = await parkedFollowUp();
		const entered = Promise.withResolvers<void>();
		const routed = Promise.withResolvers<void>();
		agent.setRouteHook(async ({ model }) => {
			entered.resolve();
			await routed.promise;
			return { model };
		});
		const running = agent.continue();
		await entered.promise;
		const hold = agent.holdQueuedDelivery();
		routed.resolve();
		await running;

		expect(requests()).toEqual([]);
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);

		agent.setRouteHook(undefined);
		hold.release();
		await agent.continue();
		expect(requests()).toEqual([["parked"]]);
	});

	it("a follow-up wake whose dequeue hook takes a hold starts no run", async () => {
		const { agent, requests } = await parkedFollowUp();
		agent.followUp(createUserMessage("queued"));
		let hold: QueuedDeliveryHold | undefined;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			hold ??= agent.holdQueuedDelivery();
		});
		const events: string[] = [];
		agent.subscribe(event => {
			events.push(event.type);
		});

		await agent.continue(undefined, { followUpWake: { accept: () => true } });

		expect(events).not.toContain("agent_start");
		expect(requests()).toEqual([]);
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);
		hold?.release();
	});

	it("a parked batch an earlier hold staged goes behind a later hold's staged take", async () => {
		const { agent, requests } = await parkedFollowUp({ staged: true });
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("B"));
		hold.completeStaging();

		await agent.continue();

		expect(requests()).toEqual([["B", "parked"]]);
		expect(hold.ended).toBe(true);
	});
});

describe("a continuation that finds only held input", () => {
	it("ends without a run and without an error", async () => {
		const { agent, requests } = setup();
		agent.replaceMessages(readyTranscript());
		agent.followUp(createUserMessage("held"));
		const hold = agent.holdQueuedDelivery();

		await agent.continue();
		expect(requests()).toEqual([]);
		expect(texts(agent.peekFollowUpQueue())).toEqual(["held"]);

		hold.release();
		await agent.continue();
		expect(requests()).toEqual([["held"]]);
	});

	it("ends without a run and without an error on an empty transcript", async () => {
		const { agent, requests } = setup();
		agent.steer(createUserMessage("held"));
		const hold = agent.holdQueuedDelivery();

		await agent.continue();
		expect(requests()).toEqual([]);
		hold.release();
	});

	it("ends without a run even when the hold that turned its take away ended before it does", async () => {
		const { agent, requests } = setup();
		agent.replaceMessages(readyTranscript());
		let hold: QueuedDeliveryHold | undefined;
		const removeHook = agent.addBeforeQueuedMessageDequeueHook(() => {
			hold ??= agent.holdQueuedDelivery();
		});
		// The hold ends right after it turned the take away, before the continuation decides how it ends.
		agent.onEmptyQueuedMessageDequeue = () => hold?.release();
		agent.steer(createUserMessage("held"));

		await agent.continue();
		expect(requests()).toEqual([]);
		expect(hold?.ended).toBe(true);

		removeHook();
		agent.onEmptyQueuedMessageDequeue = undefined;
		await agent.continue();
		expect(requests()).toEqual([["held"]]);
	});

	it("a continuation under a hold with nothing queued still fails for lack of input", async () => {
		const { agent } = setup();
		agent.replaceMessages(readyTranscript());
		const hold = agent.holdQueuedDelivery();

		await expect(agent.continue()).rejects.toThrow("Cannot continue from message role: assistant");
		hold.release();
	});
});

/** `queue` without `staged`. */
function without(queue: readonly AgentMessage[], staged: AgentMessage): AgentMessage[] {
	return queue.filter(message => message !== staged);
}

/**
 * Each way a staged message leaves its queue, as the session path named first does it, with the staged follow-up
 * `staged` at the front of the follow-up queue and an unstaged follow-up behind it.
 */
const REMOVALS: ReadonlyArray<readonly [string, (agent: Agent, staged: AgentMessage) => void]> = [
	["clearQueue (every restorable message back to the editor)", agent => agent.replaceQueues([], [])],
	[
		"the abort's extraction of what an interrupt marked",
		(agent, staged) => {
			agent.withdrawUndeliveredQueuedMessages();
			agent.replaceQueues(without(agent.peekSteeringQueue(), staged), without(agent.peekFollowUpQueue(), staged));
		},
	],
	[
		"dropQueuedMessages",
		(agent, staged) => {
			agent.replaceQueues(without(agent.peekSteeringQueue(), staged), without(agent.peekFollowUpQueue(), staged));
		},
	],
	["takeQueuedMessage", (agent, staged) => agent.replaceQueue("followUp", without(agent.peekFollowUpQueue(), staged))],
	[
		"withdrawQueuedMessage (RPC remove_queued_message)",
		(agent, staged) => agent.removePendingQueuedMessages(new Set([staged])),
	],
	["clearing the follow-up queue", agent => agent.clearFollowUpQueue()],
	["clearing every queue (session change)", agent => agent.clearAllQueues()],
	["reset", agent => agent.reset()],
	[
		"the dequeue key, pressed until the staged follow-up goes",
		agent => {
			agent.popLastFollowUp();
			agent.popLastFollowUp();
		},
	],
];

describe("a staged message leaves its hold when it leaves its queue", () => {
	it.each(REMOVALS)("after completeStaging, removal by %s ends the hold", async (_path, remove) => {
		const { agent } = setup();
		agent.followUp(createUserMessage("unstaged"));
		const hold = agent.holdQueuedDelivery();
		const staged = createUserMessage("B");
		hold.stage("followUp", staged);
		hold.completeStaging();
		expect(hold.ended).toBe(false);

		remove(agent, staged);

		expect(hold.stagedPending).toBe(0);
		expect(hold.ended).toBe(true);
		expect(agent.isQueuedDeliveryHeld).toBe(false);
		await hold.whenEnded;
	});

	it("removing an unstaged message leaves the hold up (control)", () => {
		const { agent } = setup();
		const unstaged = createUserMessage("unstaged");
		agent.followUp(unstaged);
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("B"));
		hold.completeStaging();

		agent.removePendingQueuedMessages(new Set([unstaged]));

		expect(hold.stagedPending).toBe(1);
		expect(hold.ended).toBe(false);
		hold.release();
	});

	it("a staged follow-up promoted to steering stays staged and goes ahead of an unstaged steer", async () => {
		const { agent, requests } = setup();
		agent.steer(createUserMessage("unstaged"));
		const hold = agent.holdQueuedDelivery();
		const staged = createUserMessage("B");
		hold.stage("followUp", staged);
		hold.completeStaging();

		agent.moveFollowUpsToSteering(without(agent.peekFollowUpQueue(), staged), [staged]);

		expect(hold.ended).toBe(false);
		expect(hold.stagedPending).toBe(1);
		expect(texts(agent.peekSteeringQueue())).toEqual(["B", "unstaged"]);
		await agent.prompt("P");
		expect(requests()).toEqual([
			["P", "B"],
			["P", "B", "unstaged"],
		]);
		expect(hold.ended).toBe(true);
	});

	it("each take counts the staged messages down, and the last take ends the hold", async () => {
		const pendingAtEachRequest: number[] = [];
		const mock = createMockModel({
			handler: () => {
				pendingAtEachRequest.push(hold.stagedPending);
				return { content: ["done"] };
			},
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("F1"));
		hold.stage("followUp", createUserMessage("F2"));
		hold.completeStaging();

		await agent.prompt("P");

		expect(pendingAtEachRequest).toEqual([2, 1, 0]);
		expect(hold.ended).toBe(true);
		await hold.whenEnded;
	});

	it("a staged message removed while its claimed batch prepares leaves the staged set", async () => {
		const { agent, requests } = setup();
		const staged = createUserMessage("S");
		let removed = false;
		agent.prepareQueuedMessages = async () => {
			if (!removed) {
				removed = true;
				agent.removePendingQueuedMessages(new Set([staged]));
			}
			return undefined;
		};
		agent.steer(createUserMessage("unstaged"));
		const hold = agent.holdQueuedDelivery();
		hold.stage("steering", staged);
		hold.completeStaging();

		await agent.prompt("P");

		expect(hold.ended).toBe(true);
		expect(requests()).toEqual([["P", "unstaged"]]);
	});

	it("a staged message the queue gate vetoes leaves the staged set", async () => {
		const { agent, requests } = setup();
		const staged = createUserMessage("S");
		agent.queuedMessageGate = {
			claim: (_queue, candidates) => candidates.filter(message => message === staged),
			release: () => {},
		};
		agent.steer(createUserMessage("unstaged"));
		const hold = agent.holdQueuedDelivery();
		hold.stage("steering", staged);
		hold.completeStaging();

		await agent.prompt("P");

		expect(hold.ended).toBe(true);
		expect(requests()).toEqual([["P"], ["P", "unstaged"]]);
	});
});

describe("the hold's lifetime", () => {
	it("completeStaging with no staged message still queued ends the hold at once and emits the queue change", async () => {
		const { agent } = setup();
		let changes = 0;
		agent.onQueueChange(() => {
			changes++;
		});
		const hold = agent.holdQueuedDelivery();
		expect(agent.isQueuedDeliveryHeld).toBe(true);

		hold.completeStaging();

		expect(hold.ended).toBe(true);
		expect(agent.isQueuedDeliveryHeld).toBe(false);
		expect(changes).toBe(1);
		await hold.whenEnded;
	});

	it("without completeStaging the hold stays up after its staged messages leave", () => {
		const { agent } = setup();
		const hold = agent.holdQueuedDelivery();
		const staged = createUserMessage("B");
		hold.stage("followUp", staged);

		agent.removePendingQueuedMessages(new Set([staged]));
		expect(hold.stagedPending).toBe(0);
		expect(hold.ended).toBe(false);
		expect(agent.isQueuedDeliveryHeld).toBe(true);

		hold.completeStaging();
		expect(hold.ended).toBe(true);
	});

	it("release is idempotent and counted: the queue change is emitted once, at the last release", async () => {
		const { agent } = setup();
		let changes = 0;
		agent.onQueueChange(() => {
			changes++;
		});
		const first = agent.holdQueuedDelivery();
		const second = agent.holdQueuedDelivery();

		first.release();
		first.release();
		expect(first.ended).toBe(true);
		expect(second.ended).toBe(false);
		expect(agent.isQueuedDeliveryHeld).toBe(true);
		expect(changes).toBe(0);

		second.release();
		second.release();
		expect(agent.isQueuedDeliveryHeld).toBe(false);
		expect(changes).toBe(1);
		await Promise.all([first.whenEnded, second.whenEnded]);
	});

	it("release leaves the staged messages still queued at the front of their queues as ordinary input", async () => {
		const { agent, requests } = setup();
		agent.followUp(createUserMessage("unstaged"));
		const hold = agent.holdQueuedDelivery();
		hold.stage("followUp", createUserMessage("B"));

		hold.release();
		expect(hold.ended).toBe(true);
		expect(hold.stagedPending).toBe(0);
		expect(texts(agent.peekFollowUpQueue())).toEqual(["B", "unstaged"]);

		await agent.prompt("P");
		expect(requests()).toEqual([["P"], ["P", "B"], ["P", "B", "unstaged"]]);
	});

	it("a hold that ended stages nothing", () => {
		const { agent } = setup();
		const hold = agent.holdQueuedDelivery();
		hold.release();

		expect(() => hold.stage("steering", createUserMessage("late"))).toThrow("The queued delivery hold has ended");
		expect(agent.peekSteeringQueue()).toEqual([]);
	});
});
