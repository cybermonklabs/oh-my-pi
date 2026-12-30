import { describe, expect, it, spyOn } from "bun:test";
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
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createUserMessage } from "./helpers";

/**
 * The `ws` module's socket class. The Codex transport opens its socket through it when the request has a
 * response observer, and through the global `WebSocket` otherwise.
 */
const EventedWebSocket = require("ws") as { prototype: WebSocket };
/** How long the send-throws case waits for the steer frame to reach a spied socket send. */
const STEER_SEND_BOUND_MS = 5_000;

/**
 * `promise`'s outcome, or a rejection with `message` once `ms` pass first. A real timer: it bounds a real
 * socket exchange that fake timers would stall. It fires when `promise` settles after `ms` or never settles.
 */
async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	const missed = Promise.withResolvers<never>();
	const timer = setTimeout(() => missed.reject(new Error(message)), ms);
	try {
		return await Promise.race([promise, missed.promise]);
	} finally {
		clearTimeout(timer);
	}
}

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
 * Starts an `Agent` run whose provider claims a steer without sending it.
 * Resolves once the steer is claimed. The stream stays open until abort.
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
			claim?.markSent?.();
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
				const claim = await live.claim(new AbortController().signal);
				claim?.markSent?.();
				claim?.accept();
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
					const claim = await live.claim(signal);
					claim?.markSent?.();
					claim?.accept();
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

	it.each([
		{ outcome: "deliver", name: "delivers a staged group together on the next request" },
		{ outcome: "withdraw", name: "withdraws a staged group before the next request" },
		{ outcome: "unsent", name: "W13a: aborts a prepared live claim without sending it" },
		{ outcome: "sent", name: "W13b: leaves the sent original with the run in the outbound observer before ACK" },
		{ outcome: "failed", name: "W13b: leaves a live claim withdrawable when the socket send throws" },
	] as const)(
		"native Codex distinguishes staged, unsent, and sent live input at the socket boundary: $name",
		async ({ outcome }) => {
			const opened = Promise.withResolvers<Bun.ServerWebSocket<undefined>>();
			const polled = Promise.withResolvers<void>();
			const releaseClaim = Promise.withResolvers<void>();
			const sendFailed = Promise.withResolvers<void>();
			let outboundSteers = 0;
			let withdrawnInObserver: AgentMessage[] | undefined;
			const frames: Array<{ type: string; input?: unknown }> = [];
			const usage = { input_tokens: 5, output_tokens: 3, total_tokens: 8 };
			const server = Bun.serve<undefined>({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request, server) {
					if (server.upgrade(request, { data: undefined })) return;
					return new Response("Expected a WebSocket request", { status: 426 });
				},
				websocket: {
					message(socket, data) {
						const frame = JSON.parse(String(data)) as (typeof frames)[number];
						frames.push(frame);
						if (frame.type === "response.steer") {
							polled.resolve();
							return;
						}
						if (frame.type !== "response.create") return;
						const id = `response_${frames.length}`;
						const item = {
							type: "message",
							id: `message_${id}`,
							role: "assistant",
							content: [{ type: "output_text", text: "Done" }],
						};
						socket.send(JSON.stringify({ type: "response.created", response: { id } }));
						socket.send(
							JSON.stringify({
								type: "response.output_item.added",
								item: { ...item, status: "in_progress", content: [] },
							}),
						);
						socket.send(JSON.stringify({ type: "response.output_text.delta", item_id: item.id, delta: "Done" }));
						socket.send(
							JSON.stringify({ type: "response.output_item.done", item: { ...item, status: "completed" } }),
						);
						if (frames.length === 1) {
							opened.resolve(socket);
						} else {
							socket.send(
								JSON.stringify({
									type: "response.completed",
									response: { id, status: "completed", usage },
								}),
							);
						}
					},
				},
			});
			const model = buildModel({
				id: "gpt-6-sol",
				name: "GPT-6 Sol",
				provider: "openai-codex",
				api: "openai-codex-responses",
				baseUrl: server.url.href,
				reasoning: true,
				preferWebsockets: true,
				input: ["text"],
				contextWindow: 272000,
				maxTokens: 128000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
			const account = { "https://api.openai.com/auth": { chatgpt_account_id: crypto.randomUUID() } };
			const key = `aaa.${Buffer.from(JSON.stringify(account)).toBase64()}.bbb`;
			const base = ["Test prompt"];
			const tagged: AgentMessage = { role: "user", content: "use tabs", tag: "bridge-msg-1", timestamp: 2 };
			const selectTagged = (input: AgentMessage) => input === tagged;
			const companion: AgentMessage = {
				role: "custom",
				customType: "extension-context",
				content: "indentation context",
				display: false,
				timestamp: 3,
			};
			const agent = new Agent({
				initialState: { model, systemPrompt: base },
				sessionId: crypto.randomUUID(),
				providerSessionState: new Map(),
				getApiKey: () => key,
				convertToLlm,
				onSseEvent: raw => {
					if (raw.event !== "response.steer") return;
					outboundSteers++;
					if (outcome === "sent") {
						withdrawnInObserver = agent.withdrawUndeliveredQueuedMessages(selectTagged).steering;
					}
				},
				streamFn: (_model, context, options) => {
					const live = options?.liveSteering;
					return streamOpenAICodexResponses(model, context, {
						...options,
						apiKey: key,
						liveSteering: live && {
							wait: signal => live.wait(signal),
							async claim(signal) {
								const claim = await live.claim(signal);
								if (!claim || outcome === "unsent") polled.resolve();
								if (claim && outcome === "unsent") await releaseClaim.promise;
								return claim;
							},
						},
					});
				},
			});
			const commit = () => true;
			const preview = {
				systemPrompt: base,
				baseSystemPrompt: base,
				claimsRecall: false,
				messages: [companion],
				isCurrent: commit,
				commit,
			};
			agent.prepareQueuedMessages = messages => {
				if (outcome !== "deliver" && outcome !== "withdraw") return;
				if (!messages.includes(tagged)) return;
				return {
					commit: () => [],
					inputContext: { owners: [tagged], initial: preview, isOwned: commit, prepare: () => preview },
				};
			};
			// Whichever socket class the transport opens refuses this server's steer frame.
			const refuseSends =
				outcome === "failed"
					? [WebSocket.prototype, EventedWebSocket.prototype].map(prototype => {
							const originalSend = prototype.send;
							return spyOn(prototype, "send").mockImplementation(function (
								this: WebSocket,
								data: Parameters<WebSocket["send"]>[0],
							) {
								if (
									new URL(this.url).host === server.url.host &&
									typeof data === "string" &&
									JSON.parse(data).type === "response.steer"
								) {
									sendFailed.resolve();
									throw new Error("socket refused to send steer");
								}
								originalSend.call(this, data);
							});
						})
					: [];
			const running = agent.prompt("start");
			try {
				const endedEarly = running.then(() => {
					throw new Error(agent.state.error ?? "Native response ended early");
				});
				const socket = await Promise.race([opened.promise, endedEarly]);
				agent.steer(tagged);
				await (outcome === "failed"
					? within(
							Promise.race([sendFailed.promise, endedEarly]),
							STEER_SEND_BOUND_MS,
							"the response.steer frame never reached a spied socket send",
						)
					: Promise.race([polled.promise, endedEarly]));
				expect(agent.peekLiveSteeredMessages()).toEqual([tagged]);
				if (outcome === "sent") {
					// The peer received the converted input but did not send an ACK.
					expect(frames.map(frame => frame.type)).toEqual(["response.create", "response.steer"]);
					expect(JSON.stringify(frames[1].input)).toContain("<user>use tabs</user>");
					expect(withdrawnInObserver).toEqual([]);
					// Unfiltered native editor restore is unchanged, even before the ACK.
					expect(agent.withdrawUndeliveredQueuedMessages().steering).toEqual([tagged]);
					agent.abort();
				} else if (outcome !== "deliver") {
					expect(frames.map(frame => frame.type)).toEqual(["response.create"]);
					expect(agent.withdrawUndeliveredQueuedMessages(selectTagged).steering).toEqual([tagged]);
					agent.abort();
					releaseClaim.resolve();
				} else {
					socket.send(
						JSON.stringify({
							type: "response.completed",
							response: { id: "response_1", status: "completed", usage },
						}),
					);
				}
				await running;
				if (outcome !== "deliver") {
					expect(frames.map(frame => frame.type)).toEqual(
						outcome === "sent" ? ["response.create", "response.steer"] : ["response.create"],
					);
					expect(outboundSteers).toBe(outcome === "sent" ? 1 : 0);
					expect(agent.peekSteeringQueue()).toEqual([]);
					expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
					expect(agent.state.messages).not.toContain(tagged);
					expect(agent.state.messages).not.toContain(companion);
				} else {
					expect(frames.map(frame => frame.type)).toEqual(["response.create", "response.create"]);
					expect(JSON.stringify(frames[1].input)).toContain("use tabs");
					expect(JSON.stringify(frames[1].input)).toContain("indentation context");
					expect(agent.state.messages.filter(message => message === tagged)).toHaveLength(1);
					expect(agent.state.messages.filter(message => message === companion)).toHaveLength(1);
				}
			} finally {
				agent.abort();
				releaseClaim.resolve();
				for (const refuseSend of refuseSends) refuseSend.mockRestore();
				server.stop(true);
				await running;
			}
		},
	);
});
