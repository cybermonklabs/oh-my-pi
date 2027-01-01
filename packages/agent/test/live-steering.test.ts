import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	StreamFn,
} from "@oh-my-pi/pi-agent-core/types";
import type { LiveSteering, Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	type CodexSteerAck,
	CodexSteerPump,
	type CodexSteerSocket,
} from "@oh-my-pi/pi-ai/providers/openai-codex/live-steering";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createUserMessage } from "./helpers";

/** Marks user text so tests can see the provider received the converted view. */
function convertToLlm(messages: AgentMessage[]): Message[] {
	const out: Message[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			out.push(
				typeof message.content === "string" ? { ...message, content: `<user>${message.content}</user>` } : message,
			);
		} else if (message.role === "assistant" || message.role === "toolResult") {
			out.push(message);
		} else if (message.role === "custom") {
			out.push({ role: "developer", content: String(message.content), timestamp: message.timestamp });
		}
	}
	return out;
}

/** Text of a provider message; tool results and tool-call-only turns read as "". */
function textOf(message: Message): string {
	if (message.role === "toolResult") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

interface SteeredRunOptions {
	/** Steering already queued when the first provider call opens. */
	initialQueue?: AgentMessage[];
	/** First response; later ones are plain text. */
	first?: MockResponse;
	tools?: AgentTool[];
	getToolContext?: AgentLoopConfig["getToolContext"];
}

/**
 * Runs a three-response conversation whose first provider call runs `steer`
 * against the live-steering source it was offered; returns the text of every
 * provider call's context.
 */
async function runSteered(
	steer: (live: LiveSteering, queue: AgentMessage[]) => Promise<void>,
	setup: SteeredRunOptions = {},
): Promise<{ contexts: string[][]; transcript: AgentMessage[]; events: AgentEvent[] }> {
	const queue: AgentMessage[] = [];
	const mock = createMockModel({
		responses: [setup.first ?? { content: ["first"] }, { content: ["second"] }, { content: ["third"] }],
	});
	const contexts: string[][] = [];
	const streamFn: StreamFn = async (model, context, options) => {
		contexts.push(context.messages.map(textOf));
		if (contexts.length === 1) {
			if (!options?.liveSteering) throw new Error("live steering was not offered");
			queue.push(...(setup.initialQueue ?? []));
			await steer(options.liveSteering, queue);
		}
		return mock.stream(model, context, options);
	};
	const config: AgentLoopConfig = {
		model: mock.model,
		convertToLlm,
		getSteeringMessages: async () => queue.splice(0),
		waitForSteeringMessages: async () => {},
		getToolContext: setup.getToolContext,
	};
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: setup.tools ?? [] };
	const run = agentLoop([createUserMessage("start")], context, config, undefined, streamFn);
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return { contexts, transcript: await run.result(), events };
}

/**
 * Starts an `Agent` run whose provider stream stays open until aborted and
 * claims one steer live without settling it, as while `response.steer` awaits
 * its acknowledgement; resolves once claimed.
 */
async function startLiveSteeredRun(): Promise<{ agent: Agent; steer: AgentMessage; running: Promise<void> }> {
	const claimed = Promise.withResolvers<void>();
	const agent = new Agent({
		streamFn: async (_model, _context, options) => {
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			const stream = new AssistantMessageEventStream();
			signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
			await live.wait(signal);
			if (!(await live.claim(signal))) throw new Error("steer was not claimed");
			claimed.resolve();
			return stream;
		},
	});
	const running = agent.prompt("start");
	const steer = createUserMessage("use tabs");
	agent.steer(steer);
	await claimed.promise;
	return { agent, steer, running };
}

/** Transcript user messages the UI marks as delivered live. */
const liveSteeredTexts = (transcript: AgentMessage[]) =>
	transcript
		.filter(message => message.role === "user" && message.liveSteered)
		.map(message => textOf(message as Message));

describe("agent loop live steering", () => {
	it("records accepted steering right after the steered response and holds later input for the next boundary", async () => {
		let claimedView: string[] | undefined;
		const { contexts, transcript } = await runSteered(async (live, queue) => {
			queue.push(createUserMessage("use tabs"));
			const claim = await live.claim(new AbortController().signal);
			claimedView = claim?.messages.map(textOf);
			claim?.accept();
			// Queued after the server took the first steer.
			queue.push(createUserMessage("also lint"));
		});

		// The provider submits the same bytes the transcript later replays.
		expect(claimedView).toEqual(["<user>use tabs</user>"]);
		// The continuation carries only the delivered steering…
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "<user>use tabs</user>"]);
		// …and later input arrives at the following boundary.
		expect(contexts[2]).toEqual([
			"<user>start</user>",
			"first",
			"<user>use tabs</user>",
			"second",
			"<user>also lint</user>",
		]);
		// Only the delivered steer is marked in the transcript.
		expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
	});

	it("delivers rejected steering at the next boundary ahead of input queued after it", async () => {
		const { contexts, transcript } = await runSteered(async (live, queue) => {
			queue.push(createUserMessage("use tabs"));
			const claim = await live.claim(new AbortController().signal);
			queue.push(createUserMessage("also lint"));
			claim?.reject();
		});

		expect(contexts[1]).toEqual(["<user>start</user>", "first", "<user>use tabs</user>", "<user>also lint</user>"]);
		expect(contexts).toHaveLength(2);
		expect(liveSteeredTexts(transcript)).toEqual([]);
	});

	it("keeps steering whose provider view is not a user message out of the live response", async () => {
		let claimed = true;
		const card: AgentMessage = {
			role: "custom",
			customType: "note",
			content: "heads up",
			display: true,
			timestamp: Date.now(),
		};
		const { contexts } = await runSteered(
			async live => {
				claimed = (await live.claim(new AbortController().signal)) !== undefined;
			},
			{ initialQueue: [card] },
		);

		expect(claimed).toBe(false);
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "heads up"]);
	});

	it("holds steering that carries a recording for the next request, where the audio budget sees it", async () => {
		let claimed = true;
		const recording: AgentMessage = {
			role: "user",
			content: [
				{ type: "text", text: "hear this" },
				{ type: "audio", data: "UklGRg==", mimeType: "audio/wav" },
			],
			timestamp: Date.now(),
		};
		const { contexts } = await runSteered(
			async live => {
				claimed = (await live.claim(new AbortController().signal)) !== undefined;
			},
			{ initialQueue: [recording] },
		);

		expect(claimed).toBe(false);
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "hear this"]);
	});

	it("soft-interrupts the tool batch of the response that took live steering", async () => {
		// The steer left the queue, so the batch's queue peek never sees it; the
		// loop must still signal foreground tools (bash auto-backgrounds on it).
		const schema = type({});
		let steeringSignal: AbortSignal | undefined;
		let softInterrupted = false;
		const work: AgentTool<typeof schema, Record<string, never>> = {
			name: "work",
			label: "Work",
			description: "Foreground work that yields to steering",
			parameters: schema,
			async execute() {
				// The steer is pending before the batch starts, so the signal is
				// already up when the tool runs.
				softInterrupted = steeringSignal?.aborted === true;
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const { contexts, transcript } = await runSteered(
			async (live, queue) => {
				queue.push(createUserMessage("use tabs"));
				(await live.claim(new AbortController().signal))?.accept();
			},
			{
				first: { content: [{ type: "toolCall", id: "call-1", name: "work", arguments: {} }] },
				tools: [work],
				getToolContext: toolCall => {
					steeringSignal = toolCall?.steeringSignal;
					return { toolCall } as AgentToolContext;
				},
			},
		);

		expect(softInterrupted).toBe(true);
		expect(contexts[1]).toEqual(["<user>start</user>", "", "", "<user>use tabs</user>"]);
		expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
	});

	it("requeues live steering when its run aborts, even after the queue was replaced", async () => {
		// The steer left the queue for the response (before any ack); queue edits
		// (Alt+Up, Esc's clear) must not lose it, and the empty-submit interrupt redelivers it.
		const { agent, steer, running } = await startLiveSteeredRun();
		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekLiveSteeredMessages()).toEqual([steer]);

		agent.replaceQueues([], []);
		agent.abort();
		await running;

		expect(agent.peekLiveSteeredMessages()).toEqual([]);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
	});

	it("drops withdrawn live steering from the aborted run", async () => {
		// Esc hands the steer back to the editor: the abort must neither requeue nor record it.
		const { agent, steer, running } = await startLiveSteeredRun();

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [steer], followUp: [] });
		agent.abort();
		await running;

		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		expect(agent.state.messages).not.toContain(steer);
	});

	it("drops the prepared context of withdrawn live steering carried into the next turn", async () => {
		// The steer was taken live by a response that ended normally, so the next turn carries it
		// with its prepared context; Esc before that turn's model call must withdraw both.
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		let calls = 0;
		const agent = new Agent({
			initialState: { model: mock.model },
			streamFn: async (model, context, options) => {
				if (++calls === 1) {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					await live.wait(signal);
					(await live.claim(signal))?.accept();
				}
				return mock.stream(model, context, options);
			},
		});
		agent.prepareQueuedMessages = messages => ({
			commit: () => messages.map(message => createUserMessage(`context for ${textOf(message as Message)}`)),
		});
		const held = Promise.withResolvers<void>();
		let beforeCalls = 0;
		agent.addBeforeModelCall(async (_context, signal) => {
			if (++beforeCalls !== 2) return;
			held.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
		});
		const ended: AgentMessage[][] = [];
		const started: AgentMessage[] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") ended.push(event.messages);
			if (event.type === "message_start") started.push(event.message);
		});
		const running = agent.prompt("start");
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await held.promise;

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [steer], followUp: [] });
		agent.abort();
		await running;

		const userTexts = (messages: AgentMessage[]) =>
			messages.filter(m => m.role === "user").map(m => textOf(m as Message));
		expect(userTexts(agent.state.messages)).toEqual(["start"]);
		expect(userTexts(started)).toEqual(["start"]);
		expect(ended.flatMap(userTexts)).toEqual(["start"]);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});
});

describe("live steering through the Codex steer pump when the host changes its address", () => {
	interface AddressChangeRun {
		/** The text of each provider request's messages. */
		contexts: string[][];
		/** The text of each message the run recorded (message_end), in order. */
		recorded: string[];
		/** The text of each withdrawn input whose sender got the notice. */
		notices: string[];
		/** Steer frames the socket wrote. */
		writes: number;
	}

	/**
	 * A run whose first response submits one queued steer through the real pump to the socket `socket` builds. The
	 * host holds the steer from the time it is queued until the loop says it is committed, and again once the loop
	 * returns it; `changeAddress` withdraws what the host still holds, with one notice each, as a new conversation
	 * address does, and a steer returned after that is withdrawn at once. With `afterPump`, the host changes its
	 * address once the pump has settled the submission and before the response ends.
	 */
	async function addressChangeRun(
		socket: (host: { changeAddress(): void; wrote(): void }) => CodexSteerSocket,
		afterPump = false,
	): Promise<AddressChangeRun> {
		const steer = createUserMessage("STEER");
		const queue: AgentMessage[] = [];
		const held = new Set<AgentMessage>();
		const withdrawn = new Set<AgentMessage>();
		const notices: string[] = [];
		let writes = 0;
		let moved = false;
		const host = {
			changeAddress: () => {
				moved = true;
				for (const message of held) {
					withdrawn.add(message);
					notices.push(textOf(message as Message));
				}
				held.clear();
			},
			wrote: () => {
				writes++;
			},
		};
		const inner = socket(host);
		const submitted = Promise.withResolvers<void>();
		const observed: CodexSteerSocket = {
			steer: (previousResponseId, input, onSent) => {
				const ack = inner.steer(previousResponseId, input, onSent);
				ack.then(
					() => submitted.resolve(),
					() => submitted.resolve(),
				);
				return ack;
			},
		};
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		const contexts: string[][] = [];
		const streamFn: StreamFn = async (model, context, options) => {
			contexts.push(context.messages.map(textOf));
			if (contexts.length === 1) {
				const live = options?.liveSteering;
				if (!live) throw new Error("live steering was not offered");
				queue.push(steer);
				held.add(steer);
				const pump = new CodexSteerPump(live, observed, messages =>
					messages.map(message => ({ role: "user", content: [{ type: "input_text", text: textOf(message) }] })),
				);
				pump.start("resp_1");
				await submitted.promise;
				await pump.finish();
				if (afterPump) host.changeAddress();
			}
			return mock.stream(model, context, options);
		};
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm,
			getSteeringMessages: async () => queue.splice(0),
			waitForSteeringMessages: async () => {},
			isInputWithdrawn: message => withdrawn.has(message),
			onLiveSteeringCommitted: messages => {
				for (const message of messages) held.delete(message);
			},
			onLiveSteeringReturned: messages => {
				for (const message of messages) if (!withdrawn.has(message)) held.add(message);
				if (moved) host.changeAddress();
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
		const run = agentLoop([createUserMessage("start")], context, config, undefined, streamFn);
		const recorded: string[] = [];
		for await (const event of run as AsyncIterable<AgentEvent>) {
			if (event.type === "message_end") recorded.push(textOf(event.message as Message));
		}
		await run.result();
		return { contexts, recorded, notices, writes };
	}

	it("takes back a steer the socket refused before writing it when the address changes later, with one notice", async () => {
		// Refuses before any write, as the Codex socket does once it is closed.
		const run = await addressChangeRun(
			() => ({ steer: () => Promise.reject(new Error("websocket connection is unavailable")) }),
			true,
		);
		expect({
			writes: run.writes,
			notices: run.notices,
			requests: run.contexts.filter(texts => texts.some(text => text.includes("STEER"))).length,
			recorded: run.recorded.includes("STEER"),
		}).toEqual({ writes: 0, notices: ["STEER"], requests: 0, recorded: false });
	});

	it("keeps a steer written before the address changes: no notice, and the record carries it once", async () => {
		const ack = Promise.withResolvers<CodexSteerAck>();
		const run = await addressChangeRun(host => ({
			steer: (_previousResponseId, _input, onSent) => {
				host.wrote();
				onSent?.();
				// The address changes while the written steer waits for its acknowledgement.
				host.changeAddress();
				ack.resolve({ accepted: true, id: "steer_1" });
				return ack.promise;
			},
		}));
		expect({
			writes: run.writes,
			notices: run.notices,
			recorded: run.recorded.filter(text => text === "STEER").length,
		}).toEqual({ writes: 1, notices: [], recorded: 1 });
	});

	it("takes back a steer the server refused after it was written, when the address changed meanwhile, with one notice", async () => {
		const run = await addressChangeRun(host => ({
			steer: (_previousResponseId, _input, onSent) => {
				host.wrote();
				onSent?.();
				// The address changes while the written steer waits for its acknowledgement, which then refuses it.
				host.changeAddress();
				return Promise.resolve({ accepted: false, code: "response_already_completed" });
			},
		}));
		expect({
			writes: run.writes,
			notices: run.notices,
			requests: run.contexts.filter(texts => texts.some(text => text.includes("STEER"))).length,
			recorded: run.recorded.includes("STEER"),
		}).toEqual({ writes: 1, notices: ["STEER"], requests: 0, recorded: false });
	});
});
