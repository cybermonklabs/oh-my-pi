import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentOptions,
	type AgentRouteStop,
	type AgentTool,
} from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage, createUserMessage as user } from "./helpers";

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
	it("hands an unaccepted preparation to the next run without recording or preparing it twice", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
		const input = { ...createUserMessage("queued"), tag: "handoff" };
		const additional = createUserMessage("additional");
		const companion = createUserMessage("prepared companion");
		let preparations = 0;
		let commits = 0;
		const preview = {
			systemPrompt: ["prepared policy"],
			baseSystemPrompt: ["prepared policy"],
			claimsRecall: false,
			messages: [companion],
			isCurrent: () => true,
			commit: () => {
				commits++;
				return true;
			},
		};
		agent.prepareQueuedMessages = messages => {
			preparations++;
			return {
				commit: () => [additional],
				inputContext: {
					owners: messages,
					initial: preview,
					isOwned: () => true,
					prepare: () => preview,
				},
			};
		};
		let gateCalls = 0;
		agent.addBeforeModelCall(() => (++gateCalls === 1 ? { stop: true, requeueUndelivered: true } : undefined));
		agent.followUp(input);

		await agent.continue();
		expect(mock.calls).toHaveLength(0);
		expect(agent.peekUndeliveredQueuedMessages()).toEqual([input]);
		expect(agent.hasQueuedMessages()).toBe(true);
		expect(userTexts(agent.state.messages)).toEqual([]);
		expect(preparations).toBe(1);
		expect(commits).toBe(0);

		await agent.continue();
		expect(mock.calls).toHaveLength(1);
		expect(userTexts(mock.calls[0]!.context.messages)).toEqual(["queued", "prepared companion", "additional"]);
		expect(userTexts(agent.state.messages)).toEqual(["queued", "prepared companion", "additional"]);
		expect(preparations).toBe(1);
		expect(commits).toBe(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("reset clears partial-handoff queue priority before independent new input", async () => {
		async function freshAfterReset(partial: boolean): Promise<string[][]> {
			const mock = createMockModel({ handler: { content: ["done"] } });
			const agent = new Agent({
				streamFn: mock.stream,
				initialState: { model: mock.model },
				steeringMode: "all",
				followUpMode: "all",
			});
			agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
			agent.prepareQueuedMessages = messages => {
				const owners = userTexts(messages).join("+");
				const preview = {
					systemPrompt: ["test policy"],
					baseSystemPrompt: ["test policy"],
					claimsRecall: false,
					messages: [createUserMessage(`preview:${owners}`)],
					isCurrent: () => true,
					commit: () => true,
				};
				return {
					commit: () => [createUserMessage(`additional:${owners}`)],
					inputContext: { owners: messages, initial: preview, isOwned: () => true, prepare: () => preview },
				};
			};
			if (partial) {
				const remove = agent.addBeforeModelCall(() => ({ stop: true, requeueUndelivered: true }));
				const a = createUserMessage("old-A");
				const b = createUserMessage("old-B");
				agent.followUp(a);
				agent.followUp(b);
				await agent.continue();
				expect(agent.withdrawUndeliveredQueuedMessages(message => message === a).followUp).toEqual([a]);
				remove();
			}
			agent.reset();
			agent.replaceMessages([createAssistantMessage([{ type: "text", text: "new session" }])]);
			agent.steer(createUserMessage("NEW-STEER"));
			agent.followUp(createUserMessage("NEW-FOLLOWUP"));
			await agent.continue();
			return mock.calls.map(call => userTexts(call.context.messages));
		}

		const control = await freshAfterReset(false);
		expect(control[0]).toEqual(["NEW-STEER", "preview:NEW-STEER", "additional:NEW-STEER"]);
		expect(await freshAfterReset(true)).toEqual(control);
	});

	it.each(["clear", "replace", "remove", "pop"] as const)(
		"discarding the last partial-handoff follow-up by %s cannot prioritize later input",
		async operation => {
			const mock = createMockModel({ handler: { content: ["done"] } });
			const agent = new Agent({
				streamFn: mock.stream,
				initialState: { model: mock.model },
				steeringMode: "all",
				followUpMode: "all",
			});
			agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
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
			const a = createUserMessage("old-A");
			const b = createUserMessage("old-B");
			agent.followUp(a);
			agent.followUp(b);
			await agent.continue();
			expect(agent.withdrawUndeliveredQueuedMessages(message => message === a).followUp).toEqual([a]);
			removeGate();
			if (operation === "clear") agent.clearFollowUpQueue();
			else if (operation === "replace") agent.replaceQueue("followUp", []);
			else if (operation === "pop") expect(agent.popLastFollowUp()).toBe(b);
			else {
				agent.followUp(createUserMessage("NEW-FOLLOWUP"));
				agent.removePendingQueuedMessages(new Set([b]));
			}
			if (operation !== "remove") agent.followUp(createUserMessage("NEW-FOLLOWUP"));
			agent.steer(createUserMessage("NEW-STEER"));
			await agent.continue();
			expect(userTexts(mock.calls[0]!.context.messages)).toEqual(["NEW-STEER"]);
		},
	);

	type ParkedEdit = (agent: Agent, parked: AgentMessage, pending: AgentMessage) => void;
	const A_SENT = ["A", "preview:A", "context:A"];
	const B_SENT = ["B", "preview:B", "context:B"];
	it.each<{ label: string; queue: "steering" | "followUp"; edit: ParkedEdit; history: string[] }>([
		{ label: "no edit (control)", queue: "followUp", edit: () => {}, history: [...A_SENT, ...B_SENT] },
		{
			label: "a follow-up snapshot replace that drops B",
			queue: "followUp",
			edit: (agent, _a, b) =>
				agent.replaceQueue(
					"followUp",
					agent.peekFollowUpQueue().filter(m => m !== b),
				),
			history: A_SENT,
		},
		{
			label: "a steering snapshot replace that drops B",
			queue: "steering",
			edit: (agent, _a, b) =>
				agent.replaceQueue(
					"steering",
					agent.peekSteeringQueue().filter(m => m !== b),
				),
			history: A_SENT,
		},
		{
			label: "a snapshot replace that keeps A",
			queue: "followUp",
			edit: agent => agent.replaceQueue("followUp", [...agent.peekFollowUpQueue()]),
			history: [...A_SENT, ...B_SENT],
		},
		{
			label: "a two-queue snapshot replace that drops B",
			queue: "followUp",
			edit: (agent, _a, b) =>
				agent.replaceQueues(
					[...agent.peekSteeringQueue()],
					agent.peekFollowUpQueue().filter(m => m !== b),
				),
			history: A_SENT,
		},
		{
			label: "an identity removal of the parked A",
			queue: "followUp",
			edit: (agent, a) => agent.removePendingQueuedMessages(new Set([a])),
			history: B_SENT,
		},
		{
			label: "a withdrawal of the parked A",
			queue: "followUp",
			edit: (agent, a) =>
				expect(agent.withdrawUndeliveredQueuedMessages(message => message === a).followUp).toEqual([a]),
			history: B_SENT,
		},
		{
			label: "a LIFO pop of B",
			queue: "followUp",
			edit: (agent, _a, b) => expect(agent.popLastFollowUp()).toBe(b),
			history: A_SENT,
		},
	])("keeps a parked handoff a member of its queue under $label", async ({ queue, edit, history }) => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
		const prepared: string[] = [];
		agent.prepareQueuedMessages = messages => {
			const owners = userTexts(messages).join("+");
			prepared.push(owners);
			const preview = {
				systemPrompt: ["policy"],
				baseSystemPrompt: ["policy"],
				claimsRecall: false,
				messages: [createUserMessage(`preview:${owners}`)],
				isCurrent: () => true,
				commit: () => true,
			};
			return {
				commit: () => [createUserMessage(`context:${owners}`)],
				inputContext: { owners: messages, initial: preview, isOwned: () => true, prepare: () => preview },
			};
		};
		const a = createUserMessage("A");
		const b = createUserMessage("B");
		const removeGate = agent.addBeforeModelCall(() => ({ stop: true, requeueUndelivered: true }));
		if (queue === "steering") agent.steer(a);
		else agent.followUp(a);
		await agent.continue();
		removeGate();
		expect(mock.calls).toHaveLength(0);
		expect(prepared).toEqual(["A"]);
		if (queue === "steering") agent.steer(b);
		else agent.followUp(b);

		edit(agent, a, b);
		const failure = await agent.continue().then(
			() => undefined,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		expect(failure).toBeUndefined();
		expect(userTexts(agent.state.messages)).toEqual(history);
		expect(userTexts(mock.calls.at(-1)?.context.messages ?? [])).toEqual(history);
		// The parked A keeps its preparation: no edit that keeps it prepares it again.
		expect(prepared.filter(owners => owners === "A")).toEqual(["A"]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("clearing a queue removes its parked handoff and releases the gate's claim on it", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = { claim: () => [], release: messages => released.push(...messages) };
		const a = createUserMessage("A");
		const removeGate = agent.addBeforeModelCall(() => ({ stop: true, requeueUndelivered: true }));
		agent.followUp(a);
		await agent.continue();
		removeGate();
		expect(agent.hasHandedOffQueuedMessages("followUp")).toBe(true);
		expect(released).toEqual([]);

		agent.clearFollowUpQueue();

		expect(agent.hasHandedOffQueuedMessages()).toBe(false);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(released).toEqual([a]);
	});

	it.each(["provider", "record only"] as const)(
		"restores undelivered steering after stale input preparation exhausts its retry (%s)",
		async mode => {
			const mock = createMockModel({ handler: { content: ["done"] } });
			const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model }, steeringMode: "all" });
			const queued = createUserMessage("queued input");
			const companion = createUserMessage("draft companion");
			const claimed = createUserMessage("claimed input");
			let gates = 0;
			let revision = 0;
			let commits = 0;
			const preview = (invalidate = false) => {
				const current = revision;
				return {
					systemPrompt: ["Prepared"],
					baseSystemPrompt: ["Prepared"],
					claimsRecall: false,
					messages: [companion],
					isCurrent: () => !invalidate && current === revision,
					commit: () => {
						commits++;
						return true;
					},
				};
			};
			let stale = true;
			let preparations = 0;
			agent.prepareQueuedMessages = owners => ({
				commit: () => [],
				inputContext: {
					owners,
					initial: preview(),
					isOwned: () => true,
					prepare: (_base, _signal, forProvider) =>
						preview(++preparations < 64 && stale && mode === "record only" && !forProvider),
				},
			});
			agent.setBeforeModelCall(() => {
				if (stale && ++gates < 64) {
					revision++;
					if (mode === "record only") return { stop: true };
				}
			});
			agent.steer(queued);
			await agent.prompt(claimed);
			expect(mock.calls).toHaveLength(0);
			expect(gates).toBe(mode === "provider" ? 2 : 1);
			expect(preparations).toBe(2);
			expect(commits).toBe(0);
			expect(agent.state.error).toBe(
				mode === "provider" ? "Input context changed again before the model request could start" : undefined,
			);
			expect(userTexts(agent.state.messages)).toEqual(["claimed input"]);
			expect(agent.peekSteeringQueue()[0]).toBe(queued);
			expect(agent.peekSteeringQueue()).toHaveLength(1);
			expect(agent.peekFollowUpQueue()).toEqual([]);

			stale = false;
			await agent.continue();
			expect(mock.calls).toHaveLength(1);
			expect(commits).toBe(1);
			expect(userTexts(mock.calls[0]!.context.messages)).toEqual([
				"claimed input",
				"queued input",
				"draft companion",
			]);
			expect(agent.state.messages.filter(message => message === queued)).toHaveLength(1);
			expect(agent.peekSteeringQueue()).toEqual([]);
		},
	);

	it.each(["none", "screened", "late"] as const)("stamps the provider draft once (%s)", async correction => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const notice = createUserMessage("provisional attachment notice");
		const input = { ...createUserMessage("queued input"), tag: "bridge-msg-1" };
		const parameters = type({});
		const order: string[] = [];
		const agent = new Agent({
			streamFn: mock.stream,
			initialState: { model: mock.model },
			followUpMode: "all",
			transformProviderContext: context => {
				const hasNotice = userTexts(context.messages).includes("provisional attachment notice");
				order.push(hasNotice ? "prepare" : "correct");
				return {
					...context,
					tools: [
						{
							name: hasNotice ? "with_notice" : "no_notice",
							description: "Tool selected by the provider context",
							parameters,
						},
					],
				};
			},
		});
		const receipts: string[][] = [];
		agent.setCapturePreparedModelCall(draft => () => {
			order.push("receipt");
			receipts.push(draft.tools?.map(tool => tool.name) ?? []);
		});
		agent.onInputMessagesEmitted = () => {
			order.push("input");
		};
		agent.prepareInputSettlement = messages => {
			order.push("screen");
			const edits = messages.includes(notice) ? new Map([[notice, []]]) : undefined;
			let first = true;
			return {
				replacements: correction === "screened" ? edits : undefined,
				publish: () => {
					order.push("publish");
					if (first && correction === "late") {
						first = false;
						return edits;
					}
					return undefined;
				},
				finish: result => {
					expect(result).toBe("accept");
				},
			};
		};
		const preview = {
			systemPrompt: ["Prepared"],
			baseSystemPrompt: ["Prepared"],
			claimsRecall: false,
			messages: [],
			isCurrent: () => true,
			commit: () => {
				order.push("commit");
				return true;
			},
			delivery: {
				commit: () => {
					order.push("delivery");
				},
			},
		};
		agent.prepareQueuedMessages = owners => ({
			commit: () => [],
			inputContext: { owners, initial: preview, isOwned: () => true, prepare: () => preview },
		});
		agent.followUp([notice, input]);

		await agent.continue();

		expect(order).toEqual([
			"prepare",
			"screen",
			...(correction === "screened" ? ["correct"] : []),
			"publish",
			...(correction === "late" ? ["correct", "publish"] : []),
			"commit",
			"receipt",
			"input",
			"delivery",
		]);
		const tool = correction === "none" ? "with_notice" : "no_notice";
		expect(receipts).toEqual([[tool]]);
		expect(mock.calls).toHaveLength(1);
		expect(mock.calls[0]?.context.tools?.map(tool => tool.name)).toEqual([tool]);
		const expected = correction === "none" ? ["provisional attachment notice", "queued input"] : ["queued input"];
		expect(userTexts(mock.calls[0]!.context.messages)).toEqual(expected);
		expect(userTexts(agent.state.messages)).toEqual(expected);
	});
	it("retries opening steering after selective removal with an assistant tail and no follow-up", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model }, steeringMode: "all" });
		agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
		const target = { ...createUserMessage("withdraw this steer"), tag: "bridge-msg-1" };
		const survivor = { ...createUserMessage("keep this steer"), tag: "bridge-msg-2" };
		const late = createUserMessage("late steer");
		const entered = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const attempts: (readonly AgentMessage[])[] = [];
		const commits: (readonly AgentMessage[])[] = [];
		agent.prepareQueuedMessages = async (messages, signal) => {
			attempts.push(messages);
			if (messages.includes(target)) {
				entered.resolve(signal);
				await release.promise;
			}
			return {
				commit: () => {
					commits.push(messages);
					return [];
				},
			};
		};
		agent.steer(target);
		agent.steer(survivor);

		const running = agent.continue();
		try {
			const signal = await Promise.race([
				entered.promise,
				running.then(() => {
					throw new Error("The run ended before preparing the opening steering batch");
				}),
			]);
			agent.removePendingQueuedMessages(new Set([target]));
			expect(signal.aborted).toBe(true);
			expect(agent.peekSteeringQueue()).toEqual([survivor]);
			agent.steer(late);
		} finally {
			release.resolve();
			await running;
		}

		expect(attempts).toEqual([
			[target, survivor],
			[survivor, late],
		]);
		expect(commits).toEqual([[survivor, late]]);
		expect(mock.calls).toHaveLength(1);
		expect(userTexts(mock.calls[0]!.context.messages)).toEqual(["keep this steer", "late steer"]);
		expect(userTexts(agent.state.messages)).toEqual(["keep this steer", "late steer"]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});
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

	for (const row of [
		{
			name: "A1: withdrawing undelivered input by tag leaves only the survivors for a later run to record",
			queue: "steering",
		},
		{
			name: "A2: undelivered input withdrawn by tag is not requeued when its run ends",
			queue: "followUp",
		},
	] as const) {
		it(row.name, async () => {
			const mock = createMockModel({ handler: { content: ["done"] } });
			const agent = new Agent({
				streamFn: mock.stream,
				initialState: { model: mock.model },
				steeringMode: "all",
				followUpMode: "all",
			});
			const tag = "bridge-msg-1";
			const first = { ...createUserMessage("first withdrawn"), tag };
			const typed = createUserMessage("typed survivor");
			const other = { ...createUserMessage("tagged survivor"), tag: "bridge-msg-2" };
			const second = { ...createUserMessage("second withdrawn"), tag };
			const batch = [first, typed, second, other];
			const enqueue = (message: AgentMessage) =>
				row.queue === "steering" ? agent.steer(message) : agent.followUp(message);
			agent.setOnBeforeYield(() => {
				agent.setOnBeforeYield(undefined);
				for (const message of batch) enqueue(message);
			});
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let calls = 0;
			const removeGate = agent.addBeforeModelCallHook(async () => {
				if (calls++ !== 1) return;
				reached.resolve();
				await release.promise;
			});
			const ends: AgentMessage[][] = [];
			agent.subscribe(event => {
				if (event.type === "agent_end") ends.push(event.messages);
			});

			const running = agent.prompt("ordinary");
			try {
				await Promise.race([
					reached.promise,
					running.then(() => {
						throw new Error("The run ended before reaching the held queued request");
					}),
				]);
				expect(agent.peekUndeliveredQueuedMessages()).toEqual(batch);
				expect(queueView(agent)).toEqual({ steering: [], followUp: [], liveSteered: [] });

				// The optional predicate operates on undelivered messages only. The no-arg form above
				// still withdraws the whole undelivered batch for editor restoration.
				const result = agent.withdrawUndeliveredQueuedMessages(
					message => message.role === "user" && message.tag === tag,
				);
				agent.abort();
				expect(result).toEqual({
					steering: row.queue === "steering" ? [first, second] : [],
					followUp: row.queue === "followUp" ? [first, second] : [],
				});
				expect(agent.peekUndeliveredQueuedMessages()).toEqual([typed, other]);
			} finally {
				agent.abort();
				release.resolve();
				try {
					await running;
				} finally {
					removeGate();
				}
			}

			expect(mock.calls).toHaveLength(1);
			expect(ends[0]).not.toContain(first);
			expect(ends[0]).not.toContain(second);
			expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
			expect(queueView(agent)).toEqual({
				steering: row.queue === "steering" ? [typed, other] : [],
				followUp: row.queue === "followUp" ? [typed, other] : [],
				liveSteered: [],
			});
			await agent.prompt("next prompt");
			expect(agent.hasQueuedMessages()).toBe(false);
			expect(agent.state.messages.filter(message => message.role === "user" && message.tag === tag)).toEqual([]);
			expect(userTexts(agent.state.messages).filter(text => text.endsWith("survivor"))).toEqual([
				"typed survivor",
				"tagged survivor",
			]);
			expect(ends.flat()).toContain(typed);
			expect(ends.flat()).toContain(other);
			const laterRequests = mock.calls.slice(1).flatMap(call => userTexts(call.context.messages));
			expect(laterRequests).not.toContain("first withdrawn");
			expect(laterRequests).not.toContain("second withdrawn");
			expect(laterRequests).toContain("typed survivor");
			expect(laterRequests).toContain("tagged survivor");
		});
	}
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
});

describe("queued continuation contracts", () => {
	it.each(["clear", "veto", "abort"] as const)("releases dequeue preparation after %s leaves no batch", async mode => {
		const { agent, mock } = readySetup();
		let cleaned = 0;
		let hooks = 0;
		const released: AgentMessage[][] = [];
		agent.onEmptyQueuedMessageDequeue = () => {
			cleaned++;
		};
		agent.addBeforeQueuedMessageDequeueHook(() => {
			hooks++;
			if (mode === "clear") agent.clearFollowUpQueue();
			if (mode === "abort") agent.abort();
		});
		if (mode === "veto")
			agent.queuedMessageGate = {
				claim: (_queue, batch) => [...batch],
				release: messages => {
					released.push([...messages]);
				},
			};
		agent.followUp(user("queued"));
		await agent.continue(undefined, { queuedOnly: true });
		expect(hooks).toBe(1);
		expect(cleaned).toBe(1);
		expect(mock.calls).toHaveLength(0);
		expect(released).toEqual([]);
	});

	it("the nested followUpWake accepts the opening batch and reports its actual claim", async () => {
		const { agent, mock } = readySetup();
		const opening = user("opening");
		let claimed = 0;
		const offered: AgentMessage[][] = [];
		agent.followUp(opening);
		await agent.continue(undefined, {
			followUpWake: {
				accept: batch => {
					offered.push([...batch]);
					return batch.includes(opening);
				},
				onClaimed: () => {
					claimed++;
				},
			},
		});
		expect(offered).toEqual([[opening]]);
		expect(claimed).toBe(1);
		expect(sent(mock)).toEqual([["opening"]]);
	});

	it("previews grouped steering and follow-up units without taking them or consulting the gate", () => {
		const { agent } = readySetup();
		const [first, companion, later] = [user("first"), user("companion"), user("later")];
		agent.setSteeringMode("one-at-a-time");
		agent.setFollowUpMode("one-at-a-time");
		agent.setQueuedMessageGrouping((previous, next) => previous === first && next === companion);
		agent.steer([first, companion, later]);
		agent.followUp([first, companion, later]);
		let gateCalls = 0;
		const released: AgentMessage[][] = [];
		agent.queuedMessageGate = {
			claim: () => {
				gateCalls++;
				return [];
			},
			release: messages => {
				released.push([...messages]);
			},
		};
		expect(agent.peekNextQueuedBatch("steering")).toEqual([first, companion]);
		expect(agent.peekNextQueuedBatch("followUp")).toEqual([first, companion]);
		expect(agent.peekSteeringQueue()).toEqual([first, companion, later]);
		expect(agent.peekFollowUpQueue()).toEqual([first, companion, later]);
		expect(gateCalls).toBe(0);
		expect(released).toEqual([]);
	});
});

describe("blocked route input", () => {
	const stop: AgentRouteStop = {
		code: "no_route",
		reason: "No route can serve the run",
		retryable: false,
		route: "mock/mock-model",
	};

	/** A run its route hook blocks, observing record-only settlement and emission of its input. */
	function blockedRun(claimed: AgentMessage) {
		const { mock, agent } = setup({ steeringMode: "all" });
		const note = user("settled note");
		const settled: string[][] = [];
		const emitted: string[][] = [];
		agent.setRouteHook(() => ({ blocked: stop }));
		// Settlement adds a companion to the claimed input, as an attachment notice does.
		agent.settleInputMessages = messages => {
			settled.push(userTexts(messages));
			return messages.includes(claimed) ? new Map([[claimed, [claimed, note]]]) : undefined;
		};
		agent.onInputMessagesEmitted = messages => {
			emitted.push(userTexts(messages));
		};
		return { mock, agent, settled, emitted };
	}

	/** Prepares each queued batch with a preview that adds `companion`; counts the preview's commits. */
	function companionPreparation(agent: Agent, companion: AgentMessage) {
		const state = { commits: 0 };
		const preview = {
			systemPrompt: ["Prepared"],
			baseSystemPrompt: ["Prepared"],
			claimsRecall: false,
			messages: [companion],
			isCurrent: () => true,
			commit: () => {
				state.commits++;
				return true;
			},
		};
		agent.prepareQueuedMessages = owners => ({
			commit: () => [],
			inputContext: { owners, initial: preview, isOwned: () => true, prepare: () => preview },
		});
		return state;
	}

	it("records claimed input and drained steering once, with the prepared companion and settled edits", async () => {
		const claimed = user("claimed input");
		const queued = user("queued input");
		const { mock, agent, settled, emitted } = blockedRun(claimed);
		const preparation = companionPreparation(agent, user("prepared companion"));
		agent.steer(queued);

		await agent.prompt(claimed);

		expect(mock.calls).toHaveLength(0);
		expect(agent.lastRunStop).toEqual(stop);
		expect(userTexts(agent.state.messages)).toEqual([
			"claimed input",
			"settled note",
			"queued input",
			"prepared companion",
		]);
		expect(preparation.commits).toBe(1);
		expect(settled).toEqual([["claimed input", "queued input", "prepared companion"]]);
		expect(emitted).toEqual([["claimed input", "queued input", "prepared companion"]]);
		expect(occurrences(agent, queued)).toBe(1);
		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.hasUndeliveredQueuedMessages()).toBe(false);
	});

	it("settles claimed input before a throwing follow-up poll fails the run, and returns drained input", async () => {
		const claimed = user("claimed input");
		const steer = user("drained steer");
		const late = user("late follow-up");
		const { mock, agent, settled, emitted } = blockedRun(claimed);
		agent.prepareQueuedMessages = (_messages, _signal, queue) => {
			if (queue === "followUp") throw new Error("follow-up preparation failed");
			return undefined;
		};
		agent.steer(steer);
		agent.followUp(late);

		await agent.prompt(claimed);

		expect(mock.calls).toHaveLength(0);
		expect(agent.state.error).toBe("follow-up preparation failed");
		expect(userTexts(agent.state.messages)).toEqual(["claimed input", "settled note"]);
		expect(settled).toEqual([["claimed input"]]);
		expect(emitted).toEqual([["claimed input"]]);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
		expect(agent.peekFollowUpQueue()).toEqual([late]);
	});

	it("returns drained steering to its host when the run aborts during the follow-up poll", async () => {
		const claimed = user("claimed input");
		const queued = user("queued input");
		const late = user("late follow-up");
		const { mock, agent, settled, emitted } = blockedRun(claimed);
		const preparation = companionPreparation(agent, user("prepared companion"));
		let dequeues = 0;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			// The steering batch is taken first; the abort lands at the follow-up poll.
			if (++dequeues === 2) agent.abort();
		});
		agent.steer(queued);
		agent.followUp(late);

		await agent.prompt(claimed);

		expect(dequeues).toBe(2);
		expect(mock.calls).toHaveLength(0);
		expect(userTexts(agent.state.messages)).toEqual(["claimed input", "settled note"]);
		expect(preparation.commits).toBe(0);
		expect(settled).toEqual([["claimed input"]]);
		expect(emitted).toEqual([["claimed input"]]);
		expect(agent.peekSteeringQueue()).toEqual([queued]);
		expect(agent.peekFollowUpQueue()).toEqual([late]);
	});
});
