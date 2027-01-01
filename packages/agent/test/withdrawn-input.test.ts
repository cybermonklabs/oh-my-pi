import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	StreamFn,
} from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, LiveSteering, Message, TSchema } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage } from "./helpers";

function convertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message): message is Message =>
			message.role === "user" || message.role === "assistant" || message.role === "toolResult",
	);
}

function textOf(message: AgentMessage): string {
	if (message.role !== "user" && message.role !== "assistant") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

interface WithdrawnRun {
	/** The text of each provider request's messages. */
	contexts: string[][];
	/** The text of the messages each context transform saw. */
	transforms: string[][];
	/** How many times a request read its credential. */
	keys: number;
	/** The text of each message the run recorded (message_end), in order. */
	recorded: string[];
	/** The text of each input the run told the host it emitted. */
	emitted: string[];
	last: AgentMessage | undefined;
}

/**
 * A run of "start" whose first response is "first". The `steering` messages are queued while the first request runs,
 * so the loop takes them for the next request. `withdrawn` is the host's set of withdrawn inputs; the hooks run in the
 * context transform and the credential read of each request after the first, where a test withdraws input.
 */
async function withdrawnRun(
	steering: AgentMessage[],
	withdrawn: Set<AgentMessage>,
	hooks: { transform?: () => void; key?: () => void } = {},
): Promise<WithdrawnRun> {
	const queue: AgentMessage[] = [];
	const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
	const contexts: string[][] = [];
	const transforms: string[][] = [];
	let keys = 0;
	const emitted: string[] = [];
	const streamFn: StreamFn = async (model, context, options) => {
		contexts.push(context.messages.map(message => textOf(message as AgentMessage)));
		if (contexts.length === 1) queue.push(...steering);
		return mock.stream(model, context, options);
	};
	const config: AgentLoopConfig = {
		model: mock.model,
		convertToLlm,
		getSteeringMessages: async () => queue.splice(0),
		transformContext: async messages => {
			transforms.push(messages.map(textOf));
			if (transforms.length > 1) hooks.transform?.();
			return messages;
		},
		getApiKey: () => {
			keys++;
			if (keys > 1) hooks.key?.();
			return "test-key";
		},
		isInputWithdrawn: message => withdrawn.has(message),
		onInputMessagesEmitted: messages => {
			emitted.push(...messages.map(textOf));
		},
	};
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
	const run = agentLoop([createUserMessage("start")], context, config, undefined, streamFn);
	const recorded: string[] = [];
	for await (const event of run as AsyncIterable<AgentEvent>) {
		if (event.type === "message_end") recorded.push(textOf(event.message));
	}
	const messages = await run.result();
	return { contexts, transforms, keys, recorded, emitted, last: messages.at(-1) };
}

describe("input the host withdraws before a request carries it", () => {
	it("reaches no context transform, request or record when it was withdrawn before the loop took it", async () => {
		const gone = createUserMessage("WITHDRAWN");
		const kept = createUserMessage("KEPT");
		const run = await withdrawnRun([gone, kept], new Set([gone]));
		expect({
			contexts: run.contexts,
			sawWithdrawn: run.transforms.some(messages => messages.includes("WITHDRAWN")),
			recorded: run.recorded.includes("WITHDRAWN"),
			emitted: run.emitted.includes("WITHDRAWN"),
		}).toEqual({
			contexts: [["start"], ["start", "first", "KEPT"]],
			sawWithdrawn: false,
			recorded: false,
			emitted: false,
		});
	});

	it("is left out when it is withdrawn while its request is prepared, before the request reads its credential", async () => {
		const gone = createUserMessage("WITHDRAWN");
		const kept = createUserMessage("KEPT");
		const withdrawn = new Set<AgentMessage>();
		const run = await withdrawnRun([gone, kept], withdrawn, { transform: () => withdrawn.add(gone) });
		expect({
			contexts: run.contexts,
			// One credential read for each request that went out: none for the one prepared with the withdrawn input.
			keys: run.keys,
			recorded: run.recorded.includes("WITHDRAWN"),
			emitted: run.emitted.includes("WITHDRAWN"),
		}).toEqual({ contexts: [["start"], ["start", "first", "KEPT"]], keys: 2, recorded: false, emitted: false });
	});

	it("is left out when it is withdrawn while the request reads its credential, and the request goes out with the rest", async () => {
		const gone = createUserMessage("WITHDRAWN");
		const kept = createUserMessage("KEPT");
		const withdrawn = new Set<AgentMessage>();
		let once = true;
		const run = await withdrawnRun([gone, kept], withdrawn, {
			key: () => {
				if (once) withdrawn.add(gone);
				once = false;
			},
		});
		expect({
			contexts: run.contexts,
			recorded: run.recorded.includes("WITHDRAWN"),
			emitted: run.emitted.includes("WITHDRAWN"),
		}).toEqual({ contexts: [["start"], ["start", "first", "KEPT"]], recorded: false, emitted: false });
	});

	it("sends no request when it was all the request had to answer, and ends the run", async () => {
		const gone = createUserMessage("WITHDRAWN");
		const withdrawn = new Set<AgentMessage>();
		const run = await withdrawnRun([gone], withdrawn, { key: () => withdrawn.add(gone) });
		const last = run.last as AssistantMessage | undefined;
		expect({
			contexts: run.contexts,
			recorded: run.recorded.includes("WITHDRAWN"),
			emitted: run.emitted.includes("WITHDRAWN"),
			last: last && { role: last.role, stopReason: last.stopReason, text: textOf(last) },
		}).toEqual({
			contexts: [["start"]],
			recorded: false,
			emitted: false,
			last: { role: "assistant", stopReason: "aborted", text: "" },
		});
	});
});

describe("a live steering claim", () => {
	/** The claim the first request's live steering source gives for `steering`, and what the host was told. */
	async function claimOf(steering: AgentMessage[], withdrawn: Set<AgentMessage>) {
		const queue: AgentMessage[] = [];
		const committed: string[][] = [];
		let verdict: boolean | undefined;
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		const streamFn: StreamFn = async (model, context, options) => {
			const live: LiveSteering | undefined = options?.liveSteering;
			if (live && verdict === undefined) {
				queue.push(...steering);
				const claim = await live.claim(new AbortController().signal);
				verdict = claim?.commit?.();
				if (verdict) claim?.accept();
				else claim?.reject();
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
				committed.push(messages.map(textOf));
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
		const run = agentLoop([createUserMessage("start")], context, config, undefined, streamFn);
		for await (const _event of run as AsyncIterable<AgentEvent>) {
		}
		await run.result();
		return { verdict, committed };
	}

	it("refuses to go out with input the host withdrew, and tells the host of a claim that goes out", async () => {
		const gone = createUserMessage("WITHDRAWN");
		const kept = createUserMessage("KEPT");
		expect({
			withdrawn: await claimOf([gone], new Set([gone])),
			kept: await claimOf([kept], new Set()),
		}).toEqual({
			withdrawn: { verdict: false, committed: [] },
			kept: { verdict: true, committed: [["KEPT"]] },
		});
	});
});

describe("input withdrawn at the last steps before a request goes out", () => {
	interface LastStepRun {
		/** The text of each provider request's messages. */
		contexts: string[][];
		/** The text of each message the run recorded (message_end), in order. */
		recorded: string[];
		/** The text of each input the run told the host it emitted. */
		emitted: string[];
		/** The text of each message the run's `agent_end` carries. */
		ended: string[];
		last: AgentMessage | undefined;
	}

	/**
	 * A run of `input` after `history`, answered "reply". `at` names the step of the first request where the host
	 * withdraws input: the before-model hook, the credential read, the dispatch callback, or the route hook.
	 */
	async function lastStepRun(
		input: AgentMessage,
		history: AgentMessage[],
		at: "beforeModelCall" | "key" | "dispatch" | "route",
	): Promise<LastStepRun> {
		const withdrawn = new Set<AgentMessage>();
		const withdraw = () => withdrawn.add(input);
		const mock = createMockModel({ responses: [{ content: ["reply"] }] });
		const contexts: string[][] = [];
		const emitted: string[] = [];
		const streamFn: StreamFn = async (model, context, options) => {
			contexts.push(context.messages.map(message => textOf(message as AgentMessage)));
			return mock.stream(model, context, options);
		};
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm,
			isInputWithdrawn: message => withdrawn.has(message),
			onInputMessagesEmitted: messages => {
				emitted.push(...messages.map(textOf));
			},
			getApiKey: () => {
				if (at === "key") withdraw();
				return "test-key";
			},
			...(at === "beforeModelCall" ? { beforeModelCall: async () => void withdraw() } : {}),
			...(at === "dispatch" ? { onModelCallDispatch: withdraw } : {}),
			...(at === "route"
				? {
						chooseRoute: () => {
							withdraw();
							return {
								blocked: { code: "no_route" as const, reason: "no route", retryable: false, route: "mock" },
							};
						},
					}
				: {}),
		};
		const context: AgentContext = { systemPrompt: [""], messages: [...history], tools: [] };
		const run = agentLoop([input], context, config, undefined, streamFn);
		const recorded: string[] = [];
		let ended: string[] = [];
		for await (const event of run as AsyncIterable<AgentEvent>) {
			if (event.type === "message_end") recorded.push(textOf(event.message));
			if (event.type === "agent_end") ended = event.messages.map(textOf);
		}
		const messages = await run.result();
		return { contexts, recorded, emitted, ended, last: messages.at(-1) };
	}

	const answered = [createUserMessage("EARLIER"), createAssistantMessage([{ type: "text", text: "ANSWERED" }])];
	const shape = (message: AgentMessage | undefined) =>
		message?.role === "assistant" ? { role: message.role, stopReason: message.stopReason } : message?.role;

	it("is left out of the request when the dispatch callback withdraws it, and the turn ends as a gate stop's does", async () => {
		const run = await lastStepRun(createUserMessage("WITHDRAWN"), answered, "dispatch");
		expect({
			contexts: run.contexts,
			recorded: run.recorded.includes("WITHDRAWN"),
			emitted: run.emitted.includes("WITHDRAWN"),
			last: shape(run.last),
		}).toEqual({ contexts: [], recorded: false, emitted: false, last: { role: "assistant", stopReason: "aborted" } });
	});

	it("sends no request with no history when the before-model hook withdraws the only input", async () => {
		const run = await lastStepRun(createUserMessage("WITHDRAWN"), [], "beforeModelCall");
		expect({
			contexts: run.contexts,
			recorded: run.recorded,
			emitted: run.emitted,
		}).toEqual({ contexts: [], recorded: [], emitted: [] });
	});

	it("sends no request with no history when the only input is withdrawn as its credential is read, and ends the turn aborted", async () => {
		const run = await lastStepRun(createUserMessage("WITHDRAWN"), [], "key");
		expect({
			contexts: run.contexts,
			recorded: run.recorded.includes("WITHDRAWN"),
			emitted: run.emitted,
			last: shape(run.last),
		}).toEqual({ contexts: [], recorded: false, emitted: [], last: { role: "assistant", stopReason: "aborted" } });
	});

	it("is neither recorded nor in the end-of-run messages when the route hook withdraws it and stops the run", async () => {
		const run = await lastStepRun(createUserMessage("WITHDRAWN"), [], "route");
		expect({
			contexts: run.contexts,
			recorded: run.recorded.includes("WITHDRAWN"),
			emitted: run.emitted,
			ended: run.ended.includes("WITHDRAWN"),
			last: shape(run.last),
		}).toEqual({
			contexts: [],
			recorded: false,
			emitted: [],
			ended: false,
			last: { role: "assistant", stopReason: "error" },
		});
	});

	it("sends no request with no history when the steering a run starts from was withdrawn after the poll took it", async () => {
		const gone = createUserMessage("WITHDRAWN");
		const mock = createMockModel({ responses: [{ content: ["reply"] }] });
		const contexts: string[][] = [];
		let polled = false;
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm,
			getSteeringMessages: async () => {
				if (polled) return [];
				polled = true;
				return [gone];
			},
			isInputWithdrawn: message => message === gone,
			getApiKey: () => "test-key",
		};
		const streamFn: StreamFn = async (model, context, options) => {
			contexts.push(context.messages.map(message => textOf(message as AgentMessage)));
			return mock.stream(model, context, options);
		};
		const run = agentLoop([], { systemPrompt: [""], messages: [], tools: [] }, config, undefined, streamFn);
		const recorded: string[] = [];
		for await (const event of run as AsyncIterable<AgentEvent>) {
			if (event.type === "message_end") recorded.push(textOf(event.message));
		}
		expect({ contexts, recorded }).toEqual({ contexts: [], recorded: [] });
	});

	it("is left out of the run's later requests when it is withdrawn after the request that carried it went out", async () => {
		const gone = createUserMessage("WITHDRAWN");
		const withdrawn = new Set<AgentMessage>();
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", name: "noop", arguments: {} }] }, { content: ["done"] }],
		});
		const contexts: string[][] = [];
		const streamFn: StreamFn = async (model, context, options) => {
			contexts.push(context.messages.map(message => textOf(message as AgentMessage)));
			// The conversation changes once the first request went out: the input it carried is withdrawn.
			if (contexts.length === 1) withdrawn.add(gone);
			return mock.stream(model, context, options);
		};
		const noop: AgentTool = {
			name: "noop",
			label: "noop",
			description: "noop",
			parameters: type({}) as TSchema,
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm,
			isInputWithdrawn: message => withdrawn.has(message),
			getApiKey: () => "test-key",
		};
		const run = agentLoop([gone], { systemPrompt: [""], messages: [], tools: [noop] }, config, undefined, streamFn);
		let ended: string[] = [];
		for await (const event of run as AsyncIterable<AgentEvent>) {
			if (event.type === "agent_end") ended = event.messages.map(textOf);
		}
		expect({
			requests: contexts.length,
			later: contexts.slice(1).some(messages => messages.includes("WITHDRAWN")),
			ended: ended.includes("WITHDRAWN"),
		}).toEqual({ requests: 2, later: false, ended: false });
	});
});
