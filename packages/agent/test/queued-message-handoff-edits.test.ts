import { expect, it } from "bun:test";
import { Agent, type AgentMessage, type QueuedMessageQueue } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage } from "./helpers";

function texts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role !== "user"
			? []
			: typeof message.content === "string"
				? [message.content]
				: message.content.filter(block => block.type === "text").map(block => block.text),
	);
}
function fixture() {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({
		streamFn: mock.stream,
		initialState: { model: mock.model },
		steeringMode: "all",
		followUpMode: "all",
	});
	agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
	const prepared: string[][] = [];
	const accepted: string[][] = [];
	const claims: AgentMessage[][] = [];
	const releases: AgentMessage[][] = [];
	agent.queuedMessageGate = {
		claim: (_queue, messages) => {
			claims.push([...messages]);
			return [];
		},
		release: messages => {
			if (messages.length) releases.push([...messages]);
		},
	};
	agent.prepareQueuedMessages = messages => {
		const owners = texts(messages);
		prepared.push(owners);
		const preview = {
			systemPrompt: ["test"],
			baseSystemPrompt: ["test"],
			claimsRecall: false,
			messages: [createUserMessage(`preview:${owners.join("+")}`)],
			isCurrent: () => true,
			commit: () => {
				accepted.push(owners);
				return true;
			},
		};
		return {
			commit: () => [createUserMessage(`additional:${owners.join("+")}`)],
			inputContext: { owners: messages, initial: preview, isOwned: () => true, prepare: () => preview },
		};
	};
	const removeGate = agent.addBeforeModelCall(() => ({ stop: true, requeueUndelivered: true }));
	async function park(queue: QueuedMessageQueue, messages: AgentMessage[]) {
		for (const message of messages) {
			if (queue === "steering") agent.steer(message);
			else agent.followUp(message);
		}
		await agent.continue();
		removeGate();
		expect(mock.calls).toHaveLength(0);
		expect(agent.hasHandedOffQueuedMessages(queue)).toBe(true);
	}
	return { agent, mock, prepared, accepted, claims, releases, park };
}

it("moveFollowUpsToSteering alone keeps the parked batch and delivers the promoted pending input once", async () => {
	const f = fixture();
	const a = createUserMessage("A");
	const b = createUserMessage("B");
	await f.park("followUp", [a]);
	f.agent.followUp(b);
	f.agent.moveFollowUpsToSteering([], [b]);
	expect(f.agent.peekHandedOffQueuedBatch("followUp")).toEqual([a]);
	expect(f.agent.peekFollowUpQueue()).toEqual([]);
	expect(f.agent.peekSteeringQueue()).toEqual([b]);
	await f.agent.continue();
	expect(texts(f.agent.state.messages)).toEqual(["A", "preview:A", "additional:A", "B", "preview:B", "additional:B"]);
	expect(f.prepared).toEqual([["A"], ["B"]]);
	expect(f.accepted).toEqual([["A"], ["B"]]);
	expect(f.releases.flat()).toEqual([]);
	expect(f.agent.hasQueuedMessages()).toBe(false);
});

it.each(["single", "both", "move"] as const)(
	"repeated %s snapshot replacements retain one parked delivery and one preparation",
	async operation => {
		const f = fixture();
		const a = createUserMessage("A");
		const b = createUserMessage("B");
		await f.park("followUp", [a]);
		f.agent.followUp(b);
		for (let n = 0; n < 5; n++) {
			if (operation === "single") f.agent.replaceQueue("followUp", f.agent.peekFollowUpQueue());
			else if (operation === "both")
				f.agent.replaceQueues([...f.agent.peekSteeringQueue()], [...f.agent.peekFollowUpQueue()]);
			else f.agent.moveFollowUpsToSteering(f.agent.peekFollowUpQueue(), []);
			expect(f.agent.peekHandedOffQueuedBatch("followUp")).toEqual([a]);
		}
		await f.agent.continue();
		expect(f.mock.calls).toHaveLength(2);
		expect(texts(f.mock.calls[0]!.context.messages)).toEqual(["A", "preview:A", "additional:A"]);
		expect(texts(f.agent.state.messages)).toEqual([
			"A",
			"preview:A",
			"additional:A",
			"B",
			"preview:B",
			"additional:B",
		]);
		expect(f.prepared).toEqual([["A"], ["B"]]);
		expect(f.accepted).toEqual([["A"], ["B"]]);
		expect(f.releases.flat()).toEqual([]);
	},
);

it.each(["steering", "followUp"] as const)(
	"partial identity removal of a multi-message parked %s batch rebuilds only the survivors",
	async queue => {
		const f = fixture();
		const [a, b, c, late] = ["A", "B", "C", "late"].map(createUserMessage);
		await f.park(queue, [a!, b!, c!]);
		f.agent.removePendingQueuedMessages(new Set([b!]));
		expect(f.releases.flat().filter(message => message === a)).toHaveLength(1);
		expect(f.releases.flat().filter(message => message === b)).toHaveLength(1);
		expect(f.releases.flat().filter(message => message === c)).toHaveLength(1);
		f.agent.removePendingQueuedMessages(new Set([b!]));
		expect(f.releases.flat()).toHaveLength(3);
		if (queue === "steering") f.agent.steer(late!);
		else f.agent.followUp(late!);
		await f.agent.continue();
		expect(texts(f.agent.state.messages)).toEqual(["A", "C", "late", "preview:A+C+late", "additional:A+C+late"]);
		expect(f.prepared).toEqual([
			["A", "B", "C"],
			["A", "C", "late"],
		]);
		expect(f.accepted).toEqual([["A", "C", "late"]]);
		expect(f.agent.hasQueuedMessages()).toBe(false);
	},
);

it.each(["steering", "followUp"] as const)(
	"clearing parked %s twice releases each claim once and no input is resurrected",
	async queue => {
		const f = fixture();
		const a = createUserMessage("A");
		const b = createUserMessage("B");
		await f.park(queue, [a, b]);
		if (queue === "steering") {
			f.agent.clearSteeringQueue();
			f.agent.clearSteeringQueue();
		} else {
			f.agent.clearFollowUpQueue();
			f.agent.clearFollowUpQueue();
		}
		f.agent.clearAllQueues();
		expect(f.releases.flat()).toEqual([a, b]);
		expect(f.agent.hasUndeliveredQueuedMessages()).toBe(false);
		expect(f.agent.hasQueuedMessages()).toBe(false);
		f.agent.steer(createUserMessage("fresh"));
		await f.agent.continue();
		expect(texts(f.agent.state.messages)).toEqual(["fresh", "preview:fresh", "additional:fresh"]);
		expect(f.releases.flat()).toEqual([a, b]);
	},
);

it.each(["clearSteering", "clearFollowUp", "clearAll", "withdraw"] as const)(
	"%s while a continuation owns formerly parked input releases the claim exactly once",
	async action => {
		const f = fixture();
		const a = createUserMessage("A");
		const queue = action === "clearSteering" ? "steering" : "followUp";
		await f.park(queue, [a]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.agent.setRouteHook(async ({ model }) => {
			entered.resolve();
			await release.promise;
			return { model };
		});
		const running = f.agent.continue();
		try {
			await entered.promise;
			expect(f.agent.hasUndeliveredQueuedMessages()).toBe(true);
			expect(f.agent.hasHandedOffQueuedMessages()).toBe(false);
			if (action === "clearSteering") f.agent.clearSteeringQueue();
			else if (action === "clearFollowUp") f.agent.clearFollowUpQueue();
			else if (action === "clearAll") f.agent.clearAllQueues();
			else expect(f.agent.withdrawUndeliveredQueuedMessages(message => message === a).followUp).toEqual([a]);
		} finally {
			release.resolve();
		}
		await running.catch(() => undefined);
		// The continuation's only input was taken back before its first request: it sends nothing.
		expect({
			inputs: f.mock.calls.map(call => texts(call.context.messages)),
			released: texts(f.releases.flat()),
		}).toEqual({ inputs: [], released: ["A"] });
		expect(f.agent.hasUndeliveredQueuedMessages()).toBe(false);
	},
);

it("a snapshot replace while a continuation owns formerly parked input leaves it with the run", async () => {
	const f = fixture();
	const a = createUserMessage("A");
	const b = createUserMessage("B");
	await f.park("followUp", [a]);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	f.agent.setRouteHook(async ({ model }) => {
		entered.resolve();
		await release.promise;
		return { model };
	});
	const running = f.agent.continue();
	try {
		await entered.promise;
		f.agent.followUp(b);
		f.agent.replaceQueue(
			"followUp",
			f.agent.peekFollowUpQueue().filter(message => message !== b),
		);
	} finally {
		release.resolve();
	}
	await running;
	expect(f.mock.calls.map(call => texts(call.context.messages))).toEqual([["A", "preview:A", "additional:A"]]);
	expect(texts(f.agent.state.messages)).toEqual(["A", "preview:A", "additional:A"]);
	expect(f.prepared).toEqual([["A"]]);
	expect(f.releases.flat()).toEqual([]);
	expect(f.agent.hasQueuedMessages()).toBe(false);
});

it("passes a parked follow-up the next run adopts to the route hook as that run's pending input", async () => {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
	const pending: Array<readonly AgentMessage[] | undefined> = [];
	agent.setRouteHook(async ({ model, pending: input }) => {
		pending.push(input);
		return { model };
	});
	let gateCalls = 0;
	agent.addBeforeModelCall(() => (++gateCalls === 1 ? { stop: true, requeueUndelivered: true } : undefined));
	const input = createUserMessage("parked follow-up");
	agent.followUp(input);
	await agent.continue();
	expect(mock.calls).toHaveLength(0);
	expect(agent.hasHandedOffQueuedMessages()).toBe(true);
	expect(agent.state.messages).not.toContain(input);
	await agent.continue();
	expect(mock.calls).toHaveLength(1);
	expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("parked follow-up");
	// The run that adopts the parked delivery chose its route with that delivery counted.
	expect(pending).toEqual([[input], [input]]);
});
