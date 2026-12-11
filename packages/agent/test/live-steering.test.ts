import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { agentLoop, agentLoopContinue } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AsideMessage,
	AgentTool,
	AgentToolContext,
	StreamFn,
} from "@oh-my-pi/pi-agent-core/types";
import type { LiveSteering, Message } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { CodexSteerPump } from "@oh-my-pi/pi-ai/providers/openai-codex/live-steering";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { AssistantMessageEventStream, type EventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { ASIDE_MESSAGE_COMMIT, ASIDE_MESSAGE_DISCARD } from "@oh-my-pi/pi-agent-core/types";
import * as harmonyLeak from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { logger } from "@oh-my-pi/pi-utils";
import {
	createAssistantMessage,
	createHarmonyMitigationModel,
	createUserMessage,
	refusalOwner,
	refusalResponse,
} from "./helpers";

afterEach(() => vi.restoreAllMocks());

/** Marks user text so tests can see the provider received the converted view. */
function convertToLlm(messages: AgentMessage[]): Message[] {
	const out: Message[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			out.push({ ...message, content: `<user>${message.content}</user>` });
		} else if (message.role === "assistant" || message.role === "toolResult") {
			out.push(message);
		} else if (message.role === "custom") {
			out.push({ role: "developer", content: String(message.content), timestamp: message.timestamp });
		}
	}
	return out;
}

function textOf(message: Message): string {
	if (message.role === "assistant") {
		return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
	}
	return typeof message.content === "string" ? message.content : "";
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
function liveSteeredTexts(transcript: AgentMessage[]): unknown[] {
	const texts: unknown[] = [];
	for (const message of transcript) {
		if (message.role === "user" && message.liveSteered) texts.push(message.content);
	}
	return texts;
}

function userText(message: AgentMessage): string {
	if (message.role !== "user") return "";
	const { content } = message;
	return typeof content === "string" ? content : content.map(part => (part.type === "text" ? part.text : "")).join("");
}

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
			commit: () => messages.map(message => createUserMessage(`context for ${userText(message)}`)),
		});
		const held = Promise.withResolvers<void>();
		let beforeCalls = 0;
		agent.addBeforeModelCall(async (_context, signal) => {
			if (++beforeCalls !== 2) return;
			held.resolve();
			await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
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

		const userTexts = (messages: AgentMessage[]) => messages.filter(m => m.role === "user").map(userText);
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
			const originalSend = WebSocket.prototype.send;
			const refuseSend =
				outcome === "failed"
					? spyOn(WebSocket.prototype, "send").mockImplementation(function (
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
						})
					: undefined;
			const running = agent.prompt("start");
			try {
				const endedEarly = running.then(() => {
					throw new Error(agent.state.error ?? "Native response ended early");
				});
				const socket = await Promise.race([opened.promise, endedEarly]);
				agent.steer(tagged);
				await Promise.race([outcome === "failed" ? sendFailed.promise : polled.promise, endedEarly]);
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
				refuseSend?.mockRestore();
				server.stop(true);
				await running;
			}
		},
	);
});

/**
 * The Codex provider's live steering in small: one response streams and stays open while the Codex steering pump
 * (`CodexSteerPump`) submits the call's live steering to it under the request's dispatch hold. The hold refuses its
 * `refuseAt`-th ask once (the pump's ask before its claim is the first, the one before its send the second) and
 * admits every other ask. A refusal ends the request, as the Codex provider ends a request whose send its hold
 * refused, and the response fails. With no refusal the server declines the steer, and the response fails with a
 * provider error.
 */
function steeredCodexResponse(refuseAt: 1 | 2 | undefined): StreamFn {
	return async (_model, _context, options) => {
		const live = options?.liveSteering;
		if (!live) throw new Error("live steering was not offered");
		const request = new AbortController();
		const ended = Promise.withResolvers<string>();
		let asked = 0;
		const pump = new CodexSteerPump(
			live,
			{
				steer: async (_previousResponseId, _input, onSent) => {
					onSent();
					ended.resolve("the server declined the steer, then the response failed");
					return { accepted: false };
				},
			},
			messages => messages.map(message => ({ role: "user", content: message.content })),
			{
				hold: () => {
					if (++asked === refuseAt) return Promise.reject(new Error("held for review"));
				},
				signal: options?.signal ? AbortSignal.any([options.signal, request.signal]) : request.signal,
				onDispatchRefusal: error => {
					request.abort(error);
					ended.resolve("held for review");
				},
			},
		);
		const stream = new AssistantMessageEventStream();
		const partial = createAssistantMessage([]);
		options?.signal?.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
		stream.push({ type: "start", partial });
		pump.start("resp_1");
		void ended.promise.then(async errorMessage => {
			await pump.finish();
			stream.push({ type: "error", reason: "error", error: { ...partial, stopReason: "error", errorMessage } });
		});
		return stream;
	};
}

/**
 * Runs an `Agent` whose first provider call is {@link steeredCodexResponse} with a steer typed while it streams, until
 * that run ends. Later calls answer from a mock. Reports the steering the agent told its host a refusal reached.
 */
async function runSteeredCodexResponse(refuseAt: 1 | 2 | undefined) {
	const mock = createMockModel({ responses: [{ content: ["answered"] }] });
	const steered = steeredCodexResponse(refuseAt);
	const contexts: string[][] = [];
	const opened = Promise.withResolvers<void>();
	const agent = new Agent({
		initialState: { model: mock.model },
		convertToLlm,
		streamFn: (model, context, options) => {
			contexts.push(context.messages.map(textOf));
			if (contexts.length > 1) return mock.stream(model, context, options);
			opened.resolve();
			return steered(model, context, options);
		},
	});
	const refused: AgentMessage[] = [];
	agent.onSteeringRefused = messages => {
		refused.push(...messages);
	};
	const running = agent.prompt("start");
	await opened.promise;
	const steer = createUserMessage("use tabs");
	agent.steer(steer);
	await running;
	return { agent, steer, contexts, refused };
}

describe("agent live steering a dispatch hold refused", () => {
	// The refusal by the request's dispatch hold of a steer's live submission ends that request. The agent keeps the
	// steer (a claimed one is requeued as the run ends) and tells its host that the refusal reached it, so the host does
	// not send it again on its own; a later prompt's request takes it once. Failure mode: the agent requeues a refused
	// steer as it requeues a declined one, without a word, and its host's automatic drain sends it again.
	it.each([
		["before the provider claimed it", 1],
		["after the provider claimed it", 2],
	] as const)("keeps a steer the hold refused %s and tells the host", async (_name, refuseAt) => {
		const { agent, steer, contexts, refused } = await runSteeredCodexResponse(refuseAt);

		expect({ refused, queued: agent.peekSteeringQueue(), calls: contexts.length }).toEqual({
			refused: [steer],
			queued: [steer],
			calls: 1,
		});

		await agent.prompt("next");
		expect(contexts[1].filter(text => text === "<user>use tabs</user>")).toHaveLength(1);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});

	// Control: the server declined a steer no hold refused, and the response then failed. The agent requeues it as
	// before and tells the host nothing, so the host still delivers it at its next boundary.
	it("requeues a steer the server declined without telling the host of a refusal", async () => {
		const { agent, steer, contexts, refused } = await runSteeredCodexResponse(undefined);

		expect({ refused, queued: agent.peekSteeringQueue(), calls: contexts.length }).toEqual({
			refused: [],
			queued: [steer],
			calls: 1,
		});
	});
});

function observeRefusalRun(run: EventStream<AgentEvent, AgentMessage[]>, onEvent?: (event: AgentEvent) => void) {
	const events: AgentEvent[] = [];
	const drained = (async () => {
		try {
			for await (const event of run) {
				events.push(event);
				onEvent?.(event);
			}
		} catch {
			// result() below captures the original rejection, including undefined.
		}
	})();
	const outcome = run.result().then(
		messages => ({ kind: "result" as const, messages }),
		error => ({ kind: "rejected" as const, error }),
	);
	return { events, settled: outcome.then(async result => (await drained, result)) };
}

const refusalValues = [
	["Error", new Error("preparation held for review")],
	["string", "preparation held for review"],
	["undefined", undefined],
] as const;

const refusalConversionError = new Error("refusal conversion failed");
const conversionRefusalValues = [
	["Error", new Error("dispatch refused")],
	["null-prototype", Object.create(null) as object],
	[
		"throwing-toString",
		{
			toString(): string {
				throw refusalConversionError;
			},
		},
	],
] as const;

describe("opening failures after an accepted run refusal", () => {
	it.each(refusalValues)(
		"does not mark an Agent's accepted %s refusal as missing credentials",
		async (_kind, refusal) => {
			const { owner, refuse } = refusalOwner();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const mock = createMockModel({ responses: [{ content: ["later explicit request"] }] });
			const agent = new Agent({
				initialState: { model: mock.model, systemPrompt: [""], tools: [] },
				streamFn: mock.stream,
			});
			agent.runRefusal = () => owner;
			agent.setRouteHook(async () => {
				entered.resolve();
				await release.promise;
				throw new AIError.CredentialUnavailableError("key command temporarily unavailable");
			});
			const running = agent.prompt("request refused while its route waits");
			await entered.promise;
			refuse(refusal);
			release.resolve();
			await running;
			const failed = agent.state.messages.at(-1);
			if (failed?.role !== "assistant") throw new Error("Expected the Agent's terminal assistant message");

			expect({
				text: failed.errorMessage,
				credentialRecovery: failed.credentialUnavailable === true,
				errorId: failed.errorId,
				providerCalls: mock.calls.length,
			}).toEqual({
				text: refusal instanceof Error ? refusal.message : String(refusal),
				credentialRecovery: false,
				errorId: undefined,
				providerCalls: 0,
			});

			agent.runRefusal = undefined;
			agent.setRouteHook(undefined);
			await agent.prompt("new explicit request");
			expect(mock.calls).toHaveLength(1);
			expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		},
	);

	it("keeps genuine missing credentials recoverable for an Agent (control)", async () => {
		const mock = createMockModel({ responses: [{ content: ["credentials recovered"] }] });
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: [""], tools: [] },
			streamFn: mock.stream,
		});
		agent.setRouteHook(async () => {
			throw new AIError.CredentialUnavailableError("key command temporarily unavailable");
		});
		await agent.prompt("request awaiting credentials");
		const failed = agent.state.messages.at(-1);
		if (failed?.role !== "assistant") throw new Error("Expected a credential failure from the Agent");
		expect(failed.credentialUnavailable).toBe(true);
		expect(failed.errorId).toBeDefined();
		expect(mock.calls).toHaveLength(0);
		agent.setRouteHook(undefined);
		await agent.prompt("explicit request after credentials recover");
		expect(mock.calls).toHaveLength(1);
	});

	for (const route of ["opening steering", "stopped route"] as const) {
		for (const order of ["refusal first", "cancellation first"] as const) {
			const values = order === "cancellation first" ? refusalValues.slice(0, 1) : refusalValues;
			it.each(values)(`restores %s after ${route}'s record-only cleanup with ${order}`, async (_kind, refusal) => {
				const controller = new AbortController();
				const { owner, refuse } = refusalOwner(controller.signal);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const raw = new Error("queued preparation failed before record-only cleanup");
				const mock = createMockModel({ responses: [{ content: ["must not be sent"] }] });
				const config: AgentLoopConfig = {
					model: mock.model,
					convertToLlm,
					runRefusal: () => owner,
					chooseRoute:
						route === "stopped route"
							? async () => ({
									blocked: {
										code: "no_route",
										reason: "no route available",
										retryable: false,
										route: `${mock.model.provider}/${mock.model.id}`,
									},
								})
							: undefined,
					getSteeringMessages: async () => {
						entered.resolve();
						await release.promise;
						throw raw;
					},
					isUndeliveredQueuedMessage: () => false,
					prepareInputMessages: () => {
						// This callback is record-only cleanup, after the dequeue error was caught.
						refuse(refusal);
						if (order === "refusal first") controller.abort(new Error("cancellation after refusal"));
						return undefined;
					},
				};
				const observed = observeRefusalRun(
					agentLoop(
						[createUserMessage("opening request")],
						{ systemPrompt: [""], messages: [], tools: [] },
						config,
						controller.signal,
						mock.stream,
					),
				);
				await entered.promise;
				if (order === "cancellation first") controller.abort(new Error("cancellation before refusal"));
				release.resolve();
				const outcome = await observed.settled;

				if (order === "refusal first") {
					expect(outcome).toEqual({ kind: "rejected", error: refusal });
				} else {
					expect(outcome.kind).toBe("result");
					expect(owner.refusal).toBeUndefined();
				}
				expect(mock.calls).toHaveLength(0);
			});
		}
	}
});

describe("refusal accepted during call finalization", () => {
	for (const path of ["terminal event", "trailing result"] as const) {
		for (const finalizer of ["telemetry", "cursor results"] as const) {
			for (const stopReason of ["error", "aborted", "stop", "toolUse"] as const) {
				for (const order of ["refusal first", "refusal then cancellation", "cancellation first"] as const) {
					const values = order === "cancellation first" ? refusalValues.slice(0, 1) : refusalValues;
					it.each(values)(
						`keeps %s at ${path} / ${finalizer} / ${stopReason} / ${order}`,
						async (_label, refusal) => {
							const external = new AbortController();
							const { owner, refuse } = refusalOwner(external.signal);
							const finalizing = Promise.withResolvers<void>();
							const releaseFinalizer = Promise.withResolvers<void>();
							const preparation = Promise.withResolvers<AgentMessage[]>();
							const preparing = Promise.withResolvers<void>();
							const preparationSettled = Promise.withResolvers<void>();
							const toolStarts: string[] = [];
							const tool: AgentTool = {
								name: "record",
								label: "Record",
								description: "Records an observable tool effect",
								parameters: type({}),
								async execute(id) {
									toolStarts.push(id);
									return { content: [{ type: "text", text: "effect completed" }] };
								},
							};
							const message = {
								...createAssistantMessage(
									stopReason === "toolUse"
										? [{ type: "toolCall", id: "final-call", name: tool.name, arguments: {} }]
										: [{ type: "text", text: "provider result" }],
									stopReason,
								),
								...(stopReason === "error" ? { errorMessage: "genuine provider error" } : {}),
							};
							let providerOpened = false;
							let preparationTaken = false;
							let turnsAfterRefusal = 0;
							let yieldsAfterRefusal = 0;
							let calls = 0;
							let assistantEndsAfterRefusal = 0;
							let runContext: AgentContext | undefined;
							const tracerProvider = new BasicTracerProvider();
							const streamFn: StreamFn = async (_model, _context, options) => {
								calls++;
								providerOpened = true;
								if (!options?.liveSteering || !options.signal) throw new Error("missing live steering");
								void options.liveSteering.claim(options.signal).finally(preparationSettled.resolve);
								if (finalizer === "cursor results") {
									void options.cursorOnToolResult?.({
										role: "toolResult",
										toolCallId: "server-call",
										toolName: "server-tool",
										content: [{ type: "text", text: "server result" }],
										isError: false,
										timestamp: Date.now(),
									});
								}
								return refusalResponse(message, path);
							};
							const config: AgentLoopConfig = {
								model: createMockModel({ responses: [] }).model,
								convertToLlm,
								runRefusal: () => owner,
								syncContextBeforeModelCall: context => {
									runContext = context;
									if (finalizer !== "cursor results") return;
									context.messages = new Proxy(context.messages, {
										set(messages, key, value: unknown) {
											const stored = Reflect.set(messages, key, value);
											// The finalized assistant replaces the streamed partial immediately
											// before the loop joins the outstanding server-result transform.
											if (
												value !== message &&
												typeof value === "object" &&
												value !== null &&
												"role" in value &&
												value.role === "assistant"
											) {
												finalizing.resolve();
											}
											return stored;
										},
									});
								},
								getSteeringMessages: async () => {
									if (!providerOpened || preparationTaken) return [];
									preparationTaken = true;
									preparing.resolve();
									try {
										return await preparation.promise;
									} catch (error) {
										refuse(error);
										throw error;
									}
								},
								waitForSteeringMessages: async () => {},
								cursorOnToolResult: async () => {
									await releaseFinalizer.promise;
								},
								telemetry: {
									tracer: tracerProvider.getTracer("refusal-finalization"),
									onChatUsage: async () => {
										if (finalizer !== "telemetry") return;
										finalizing.resolve();
										await releaseFinalizer.promise;
									},
								},
								onTurnEnd: () => {
									if (owner.refusal) turnsAfterRefusal++;
								},
								onBeforeYield: () => {
									if (owner.refusal) yieldsAfterRefusal++;
								},
							};
							const observed = observeRefusalRun(
								agentLoop(
									[createUserMessage("start")],
									{ systemPrompt: [""], messages: [], tools: [tool] },
									config,
									external.signal,
									streamFn,
								),
								event => {
									if (owner.refusal && event.type === "message_end" && event.message.role === "assistant") {
										assistantEndsAfterRefusal++;
									}
								},
							);
							try {
								await preparing.promise;
								await finalizing.promise;
								if (order === "cancellation first") external.abort("external cancellation");
								preparation.reject(refusal);
								await preparationSettled.promise;
								if (order === "refusal then cancellation") external.abort("later cancellation");
								releaseFinalizer.resolve();
								const outcome = await observed.settled;
								if (order === "cancellation first") {
									expect(owner.refusal).toBeUndefined();
									expect(outcome.kind).toBe("result");
									expect(toolStarts).toEqual([]);
								} else {
									if (finalizer === "cursor results") {
										expect(assistantEndsAfterRefusal).toBe(0);
										expect(
											runContext?.messages.some(
												message => message.role === "toolResult" && message.toolCallId === "server-call",
											),
										).toBe(true);
									}
									expect(outcome).toEqual({ kind: "rejected", error: refusal });
									if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
									expect({ turnsAfterRefusal, yieldsAfterRefusal, toolStarts }).toEqual({
										turnsAfterRefusal: 0,
										yieldsAfterRefusal: 0,
										toolStarts: [],
									});
									expect(observed.events.some(event => event.type === "agent_end")).toBe(false);
								}
								if (order !== "cancellation first") expect(calls).toBe(1);
							} finally {
								preparation.resolve([]);
								releaseFinalizer.resolve();
								await observed.settled;
								await tracerProvider.shutdown();
							}
						},
					);
				}
			}
		}
	}

	it.each(refusalValues)("ignores late %s during cancellation's aborted-stream finalizer", async (_label, refusal) => {
		const abortProvider = new AbortController();
		const { owner, refuse } = refusalOwner(abortProvider.signal);
		const finalizing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const opened = Promise.withResolvers<void>();
		const tracerProvider = new BasicTracerProvider();
		const observed = observeRefusalRun(
			agentLoop(
				[createUserMessage("start")],
				{ systemPrompt: [""], messages: [], tools: [] },
				{
					model: createMockModel({ responses: [] }).model,
					convertToLlm,
					runRefusal: () => owner,
					telemetry: {
						tracer: tracerProvider.getTracer("refusal-aborted-finalization"),
						onChatUsage: async () => {
							finalizing.resolve();
							await release.promise;
						},
					},
				},
				abortProvider.signal,
				() => {
					opened.resolve();
					return new AssistantMessageEventStream();
				},
			),
		);
		try {
			await opened.promise;
			abortProvider.abort("provider stream cancelled");
			await finalizing.promise;
			refuse(refusal);
			release.resolve();
			const outcome = await observed.settled;
			expect(owner.refusal).toBeUndefined();
			expect(outcome.kind).toBe("result");
			if (outcome.kind === "result") {
				expect(outcome.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			}
		} finally {
			release.resolve();
			await observed.settled;
			await tracerProvider.shutdown();
		}
	});

	for (const hook of ["turn end", "before yield", "pre-model stop", "replay turn end"] as const) {
		it.each(refusalValues)(`keeps %s accepted during the ${hook} run exit`, async (_label, refusal) => {
			const { owner, refuse } = refusalOwner();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const gate = async () => {
				entered.resolve();
				await release.promise;
			};
			const mock = createMockModel({
				provider: hook === "pre-model stop" ? "openai-codex" : "mock",
				responses: [
					{ content: [hook === "pre-model stop" ? "Some prose. analysis to=functions.edit code" : "done"] },
				],
			});
			let gateCalls = 0;
			const tool: AgentTool = {
				name: "completed",
				label: "Completed",
				description: "Completes a replayed call",
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: "completed result" }] };
				},
			};
			const config: AgentLoopConfig = {
				model: hook === "pre-model stop" ? createHarmonyMitigationModel() : mock.model,
				convertToLlm,
				runRefusal: () => owner,
				endsRunAfterTurn: () => hook !== "before yield",
				onTurnEnd: hook !== "before yield" ? gate : undefined,
				onBeforeYield: hook === "before yield" ? gate : undefined,
				beforeModelCall:
					hook === "pre-model stop"
						? () => (++gateCalls > 1 ? { stop: true, reason: "budget" } : undefined)
						: undefined,
			};
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
			if (hook === "replay turn end") {
				context.messages.push(
					createUserMessage("start"),
					createAssistantMessage(
						[{ type: "toolCall", id: "replayed", name: tool.name, arguments: {} }],
						"toolUse",
					),
				);
			}
			const observed = observeRefusalRun(
				hook === "replay turn end"
					? agentLoopContinue(context, config, undefined, mock.stream)
					: agentLoop([createUserMessage("start")], context, config, undefined, mock.stream),
			);
			try {
				await entered.promise;
				refuse(refusal);
				release.resolve();
				expect(await observed.settled).toEqual({ kind: "rejected", error: refusal });
				expect(observed.events.some(event => event.type === "agent_end")).toBe(false);
			} finally {
				release.resolve();
				await observed.settled;
			}
		});
	}

	it("does not attach an old live preparation's late refusal to the next explicit request", async () => {
		const first = refusalOwner();
		const next = refusalOwner();
		let current = first;
		const latePreparation = Promise.withResolvers<AgentMessage[]>();
		const preparationSettled = Promise.withResolvers<void>();
		const nextOpened = Promise.withResolvers<AbortSignal>();
		const finishNext = Promise.withResolvers<void>();
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["next"] }] });
		let providerOpened = false;
		let preparationTaken = false;
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm,
			runRefusal: () => current.owner,
			waitForSteeringMessages: async () => {},
			getSteeringMessages: async () => {
				if (!providerOpened || preparationTaken) return [];
				preparationTaken = true;
				const captured = current;
				try {
					return await latePreparation.promise;
				} catch (error) {
					captured.refuse(error);
					throw error;
				}
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
		await agentLoop(
			[createUserMessage("first request")],
			context,
			config,
			undefined,
			(model, llmContext, options) => {
				providerOpened = true;
				if (!options?.liveSteering || !options.signal) throw new Error("missing live steering");
				void options.liveSteering.claim(options.signal).finally(preparationSettled.resolve);
				return mock.stream(model, llmContext, options);
			},
		).result();
		current = next;
		const running = agentLoop(
			[createUserMessage("later explicit request")],
			context,
			config,
			undefined,
			async (model, llmContext, options) => {
				if (!options?.signal) throw new Error("missing successor lifetime");
				nextOpened.resolve(options.signal);
				await finishNext.promise;
				return mock.stream(model, llmContext, options);
			},
		).result();
		try {
			const signal = await nextOpened.promise;
			latePreparation.reject(new Error("old preparation refused"));
			await preparationSettled.promise;
			expect(next.owner.refusal).toBeUndefined();
			expect(signal.aborted).toBe(false);
			finishNext.resolve();
			expect((await running).at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(mock.calls).toHaveLength(2);
		} finally {
			latePreparation.resolve([]);
			finishNext.resolve();
			await running;
		}
	});
});

describe("refusal at the ordinary tool start boundary", () => {
	for (const replay of [false, true]) {
		for (const boundary of ["pause", "context callback"] as const) {
			it.each(refusalValues)(
				`pairs unstarted ${replay ? "replayed" : "streamed"} tools after refusal at ${boundary} with %s`,
				async (_label, refusal) => {
					const { owner, refuse } = refusalOwner();
					const parked = Promise.withResolvers<void>();
					const starts: string[] = [];
					const tool: AgentTool = {
						name: "effect",
						label: "Effect",
						description: "Records an effect which refusal must prevent",
						parameters: type({}),
						concurrency: "exclusive",
						async execute(id) {
							starts.push(id);
							return { content: [{ type: "text", text: `completed ${id}` }] };
						},
					};
					const calls = ["first", "second"].map(id => ({
						type: "toolCall" as const,
						id,
						name: tool.name,
						arguments: {},
					}));
					const message = createAssistantMessage(calls, "toolUse");
					const mock = createMockModel({ responses: [{ content: ["done"] }] });
					let contextCalls = 0;
					const config: AgentLoopConfig = {
						model: mock.model,
						convertToLlm,
						runRefusal: () => owner,
						onPauseChange: paused => {
							if (paused) parked.resolve();
						},
						beforeToolCall: () => {
							if (boundary === "pause") agentPauseGate.pause();
						},
						getToolContext: () => {
							contextCalls++;
							if (boundary === "context callback") refuse(refusal);
							return {} as AgentToolContext;
						},
					};
					const context: AgentContext = {
						systemPrompt: [""],
						messages: replay ? [createUserMessage("start"), message] : [],
						tools: [tool],
					};
					const observed = observeRefusalRun(
						replay
							? agentLoopContinue(context, config, undefined, mock.stream)
							: agentLoop([createUserMessage("start")], context, config, undefined, () =>
									refusalResponse(message, "terminal event"),
								),
					);
					try {
						if (boundary === "pause") {
							await parked.promise;
							refuse(refusal);
							agentPauseGate.resume();
						}
						const outcome = await observed.settled;
						expect(starts).toEqual([]);
						expect(outcome).toEqual({ kind: "rejected", error: refusal });
						if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
						const results = observed.events.flatMap(event =>
							event.type === "message_end" && event.message.role === "toolResult" ? [event.message] : [],
						);
						expect(results.map(result => [result.toolCallId, result.isError])).toEqual([
							["first", true],
							["second", true],
						]);
						if (boundary === "context callback") expect(contextCalls).toBe(1);
					} finally {
						agentPauseGate.resume();
						await observed.settled;
					}
				},
			);
		}
	}

	it.each(refusalValues)(
		"preserves a tool that started first and prevents the next exclusive start with %s",
		async (_label, refusal) => {
			const { owner, refuse } = refusalOwner();
			const started = Promise.withResolvers<void>();
			const complete = Promise.withResolvers<void>();
			const starts: string[] = [];
			const tool: AgentTool = {
				name: "effect",
				label: "Effect",
				description: "Records completed effects across refusal",
				parameters: type({}),
				concurrency: "exclusive",
				async execute(id) {
					starts.push(id);
					started.resolve();
					await complete.promise;
					return { content: [{ type: "text", text: `completed ${id}` }] };
				},
			};
			const mock = createMockModel({
				responses: [
					{
						content: ["first", "second"].map(id => ({
							type: "toolCall" as const,
							id,
							name: tool.name,
							arguments: {},
						})),
					},
					{ content: ["done"] },
				],
			});
			const observed = observeRefusalRun(
				agentLoop(
					[createUserMessage("start")],
					{ systemPrompt: [""], messages: [], tools: [tool] },
					{ model: mock.model, convertToLlm, runRefusal: () => owner },
					undefined,
					mock.stream,
				),
			);
			try {
				await started.promise;
				refuse(refusal);
				complete.resolve();
				const outcome = await observed.settled;
				expect(starts).toEqual(["first"]);
				expect(outcome).toEqual({ kind: "rejected", error: refusal });
				if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
				const results = observed.events.flatMap(event =>
					event.type === "message_end" && event.message.role === "toolResult" ? [event.message] : [],
				);
				expect(results.map(result => [result.toolCallId, result.isError])).toEqual([
					["first", false],
					["second", true],
				]);
				expect(results[0]?.content).toEqual([{ type: "text", text: "completed first" }]);
			} finally {
				complete.resolve();
				await observed.settled;
			}
		},
	);
});

describe("captured refusal on exceptional loop completion", () => {
	for (const boundary of [
		"preparation",
		"turn end",
		"before yield",
		"replay preparation",
		"record-only",
		"cleanup",
	] as const) {
		it.each(refusalValues)(`preserves %s when ${boundary} rejects after refusal`, async (_label, refusal) => {
			const captured = refusalOwner();
			const successor = refusalOwner();
			let current = captured;
			const raw = new Error("later callback failed");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reject = async () => {
				entered.resolve();
				await release.promise;
				throw raw;
			};
			const mock = createMockModel({ responses: [{ content: ["done"] }] });
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
			let prepareCalls = 0;
			let discarded = false;
			const config: AgentLoopConfig = {
				model: mock.model,
				convertToLlm,
				runRefusal: () => current.owner,
				syncContextBeforeModelCall: boundary === "preparation" ? reject : undefined,
				onTurnEnd: boundary === "turn end" ? reject : undefined,
				onBeforeYield: boundary === "before yield" ? reject : undefined,
				prepareInputMessages:
					boundary === "replay preparation"
						? () => {
								throw raw;
							}
						: undefined,
			};
			if (boundary === "record-only") {
				config.syncContextBeforeModelCall = () => {
					throw raw;
				};
				config.prepareInputMessages = () => {
					if (++prepareCalls === 1) {
						captured.refuse(refusal);
						current = successor;
					}
					return undefined;
				};
			}
			if (boundary === "replay preparation") {
				context.messages.push(
					createAssistantMessage([{ type: "toolCall", id: "owed", name: "absent", arguments: {} }], "toolUse"),
				);
			}
			if (boundary === "cleanup") {
				const aside = createUserMessage("pending aside");
				Object.defineProperties(aside, {
					[ASIDE_MESSAGE_COMMIT]: {
						value: () => {
							captured.refuse(refusal);
							current = successor;
							throw raw;
						},
					},
					[ASIDE_MESSAGE_DISCARD]: {
						value: () => {
							discarded = true;
							throw new Error("discard failed");
						},
					},
				});
				config.getSteeringMessages = async () => [aside];
			}
			if (boundary === "replay preparation") {
				captured.refuse(refusal);
			}
			const observed = observeRefusalRun(
				boundary === "replay preparation"
					? agentLoopContinue(context, config, undefined, mock.stream)
					: agentLoop([createUserMessage("request")], context, config, undefined, mock.stream),
			);
			try {
				if (boundary === "preparation" || boundary === "turn end" || boundary === "before yield") {
					await entered.promise;
					captured.refuse(refusal);
					current = successor;
					release.resolve();
				}
				const outcome = await observed.settled;
				expect(outcome).toEqual({ kind: "rejected", error: refusal });
				if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
				expect(successor.owner.refusal).toBeUndefined();
				expect(observed.events.some(event => event.type === "agent_end")).toBe(false);
				if (boundary === "cleanup") expect(discarded).toBe(true);
			} finally {
				release.resolve();
				await observed.settled;
			}
		});
	}

	for (const action of ["retry", "recovered"] as const) {
		it.each(refusalValues)(
			`starts no resumed ${action} work after a Harmony audit accepts %s`,
			async (_label, refusal) => {
				const { owner, refuse } = refusalOwner();
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let preparations = 0;
				let queueReads = 0;
				let projectedAfterRefusal = 0;
				const mock = createMockModel({
					provider: "openai-codex",
					responses: [
						{
							content: [
								action === "retry"
									? "Some prose. analysis to=functions.edit code"
									: {
											type: "toolCall",
											id: "recovered",
											name: "edit",
											arguments: { input: "@fixtures/x.ts\n+line\nanalysis to=functions.edit code\ufeff\n" },
										},
							],
						},
						{ content: ["later answer"] },
					],
				});
				const tool: AgentTool = {
					name: "edit",
					label: "Edit",
					description: "Records recovered execution",
					parameters: type({ input: "string" }),
					async execute() {
						throw new Error("recovered tool must not execute");
					},
				};
				const detection =
					action === "recovered"
						? vi.spyOn(harmonyLeak, "detectHarmonyLeakInAssistantMessage").mockImplementationOnce(message => {
								const input = message.content[0];
								if (input?.type !== "toolCall") throw new Error("Expected recovered call");
								const text = String(input.arguments.input);
								return {
									surface: "tool_arg",
									contentIndex: 0,
									toolName: "edit",
									toolCallId: "recovered",
									signals: [
										{
											classes: ["M", "T"],
											start: text.indexOf("analysis"),
											end: text.length,
											text: "to=functions.edit",
										},
									],
								};
							})
						: undefined;
				const observed = observeRefusalRun(
					agentLoop(
						[createUserMessage("request")],
						{ systemPrompt: [""], messages: [], tools: [tool] },
						{
							model: createHarmonyMitigationModel(),
							convertToLlm,
							runRefusal: () => owner,
							syncContextBeforeModelCall: () => {
								preparations++;
							},
							getSteeringMessages: async () => {
								queueReads++;
								return [];
							},
							onHarmonyLeak: async () => {
								entered.resolve();
								await release.promise;
							},
						},
						undefined,
						mock.stream,
					),
					event => {
						if (
							owner.refusal &&
							event.type === "message_end" &&
							event.message.role === "assistant" &&
							event.message.stopReason !== "error"
						)
							projectedAfterRefusal++;
					},
				);
				try {
					await entered.promise;
					const reads = queueReads;
					refuse(refusal);
					release.resolve();
					const outcome = await observed.settled;
					expect({ preparations, queueReads, calls: mock.calls.length }).toEqual({
						preparations: 1,
						queueReads: reads,
						calls: 1,
					});
					expect(projectedAfterRefusal).toBe(0);
					expect(outcome).toEqual({ kind: "rejected", error: refusal });
				} finally {
					release.resolve();
					await observed.settled;
					detection?.mockRestore();
				}
			},
		);
	}

	it.each(refusalValues)("does not prepare after a paused turn resumes with %s", async (_label, refusal) => {
		const { owner, refuse } = refusalOwner();
		const parked = Promise.withResolvers<void>();
		let preparations = 0;
		const mock = createMockModel({ responses: [{ content: ["must not send"] }] });
		agentPauseGate.pause();
		const observed = observeRefusalRun(
			agentLoop(
				[createUserMessage("request")],
				{ systemPrompt: [""], messages: [], tools: [] },
				{
					model: mock.model,
					convertToLlm,
					runRefusal: () => owner,
					onPauseChange: paused => {
						if (paused) parked.resolve();
					},
					syncContextBeforeModelCall: () => {
						preparations++;
					},
				},
				undefined,
				mock.stream,
			),
		);
		try {
			await parked.promise;
			refuse(refusal);
			agentPauseGate.resume();
			const outcome = await observed.settled;
			expect(preparations).toBe(0);
			expect(mock.calls).toHaveLength(0);
			expect(outcome).toEqual({ kind: "rejected", error: refusal });
		} finally {
			agentPauseGate.resume();
			await observed.settled;
		}
	});
});

describe("Agent terminal selection after pending Cursor transforms", () => {
	for (const transform of ["fulfilled", "rejected"] as const) {
		for (const order of ["refusal first", "refusal then cancellation", "cancellation first"] as const) {
			it.each(order === "cancellation first" ? refusalValues.slice(0, 1) : refusalValues)(
				`projects %s after a ${transform} catch join with ${order}`,
				async (_label, refusal) => {
					const external = new AbortController();
					const captured = refusalOwner(external.signal);
					const successor = refusalOwner();
					let current = captured;
					const failurePropagated = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					const call = {
						type: "toolCall" as const,
						id: "cursor-completed",
						name: "shell",
						arguments: {},
						[kCursorExecResolved]: true,
					};
					const message = createAssistantMessage([call]);
					const mock = createMockModel({ responses: [] });
					const agent = new Agent({
						initialState: { model: mock.model, tools: [] },
						cursorOnToolResult: async result => {
							await release.promise;
							if (transform === "rejected") throw new Error("transform failed");
							return { ...result, content: [{ type: "text" as const, text: "transformed completed work" }] };
						},
						streamFn: (_model, _context, options) => {
							const stream = new AssistantMessageEventStream();
							void options?.cursorOnToolResult?.({
								role: "toolResult",
								toolCallId: call.id,
								toolName: call.name,
								content: [{ type: "text", text: "completed work" }],
								isError: false,
								timestamp: Date.now(),
							});
							stream.push({ type: "start", partial: message });
							stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
							stream.fail(new AIError.CredentialUnavailableError("provider credential failure"));
							// All rejection continuations drain before the next event-loop turn; the held transform remains pending.
							setImmediate(failurePropagated.resolve);
							return stream;
						},
					});
					agent.runRefusal = () => current.owner;
					const running = agent.prompt("request");
					try {
						await failurePropagated.promise;
						if (order === "cancellation first") {
							external.abort("cancel first");
							agent.abort("cancel first");
						}
						captured.refuse(refusal);
						if (order === "refusal then cancellation") {
							external.abort("cancel later");
							agent.abort("cancel later");
						}
						current = successor;
						release.resolve();
						await running;
						const failed = agent.state.messages.findLast(message => message.role === "assistant");
						expect(failed).toMatchObject({
							stopReason: order === "cancellation first" ? "aborted" : "error",
							errorMessage:
								order === "cancellation first"
									? "cancel first"
									: refusal instanceof Error
										? refusal.message
										: String(refusal),
						});
						if (failed?.role !== "assistant") throw new Error("Expected terminal assistant");
						expect(failed.credentialUnavailable).toBeUndefined();
						if (order !== "cancellation first")
							expect(agent.state.messages.find(message => message.role === "toolResult")).toMatchObject({
								toolCallId: call.id,
								content: [
									{
										type: "text",
										text: transform === "fulfilled" ? "transformed completed work" : "completed work",
									},
								],
							});
						expect(successor.owner.refusal).toBeUndefined();
					} finally {
						release.resolve();
						await running;
					}
				},
			);
		}
	}
});

it("does not publish an old catch after its Cursor join resumes in a successor run", async () => {
	const failurePropagated = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const captured = refusalOwner();
	const next = refusalOwner();
	let current = captured;
	const mock = createMockModel({ responses: [{ content: ["successor answer"] }] });
	const agent = new Agent({
		initialState: { model: mock.model },
		cursorOnToolResult: async message => {
			await release.promise;
			return message;
		},
		streamFn: (_model, _context, options) => {
			void options?.cursorOnToolResult?.({
				role: "toolResult",
				toolCallId: "old-completed",
				toolName: "shell",
				content: [{ type: "text", text: "old work" }],
				isError: false,
				timestamp: Date.now(),
			});
			const stream = new AssistantMessageEventStream();
			stream.fail(new Error("old provider failure"));
			setImmediate(failurePropagated.resolve);
			return stream;
		},
	});
	agent.runRefusal = () => current.owner;
	const running = agent.prompt("old request");
	try {
		await failurePropagated.promise;
		agent.reset();
		current = next;
		agent.streamFn = mock.stream;
		await agent.prompt("successor request");
		const messages = [...agent.state.messages];
		captured.refuse("old refusal");
		release.resolve();
		await running;
		expect(agent.state.messages).toEqual(messages);
		expect(agent.state.error).toBeUndefined();
		expect(next.owner.refusal).toBeUndefined();
	} finally {
		release.resolve();
		await running;
	}
});

it("does not start another Agent model hook after its captured request refuses", async () => {
	const { owner, refuse } = refusalOwner();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const mock = createMockModel({ responses: [{ content: ["must not send"] }] });
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
	agent.runRefusal = () => owner;
	let laterHooks = 0;
	agent.addBeforeModelCallHook(async () => {
		entered.resolve();
		await release.promise;
	});
	agent.addBeforeModelCallHook(() => {
		laterHooks++;
	});
	const running = agent.prompt("request");
	try {
		await entered.promise;
		refuse("model hook refused");
		release.resolve();
		await running;
		expect(laterHooks).toBe(0);
		expect(mock.calls).toHaveLength(0);
		expect(agent.state.error).toBe("model hook refused");
	} finally {
		release.resolve();
		await running;
	}
});

describe("fulfilled queue resumptions keep captured ownership and aside custody", () => {
	for (const boundary of ["work steering", "stop steering", "stop asides", "stop follow-up"] as const) {
		it.each(refusalValues)(`starts no later effect after ${boundary} accepts %s`, async (_label, refusal) => {
			const { owner, refuse } = refusalOwner();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const effects: string[] = [];
			const discarded: string[] = [];
			let committed = 0;
			const aside = createUserMessage("ready aside");
			Object.defineProperties(aside, {
				[ASIDE_MESSAGE_COMMIT]: {
					value: () => {
						committed++;
					},
				},
				[ASIDE_MESSAGE_DISCARD]: {
					value: () => {
						discarded.push("ready");
					},
				},
			});
			const tool: AgentTool = {
				name: "completed",
				label: "Completed",
				description: "Completes before queue refusal",
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: "completed before refusal" }] };
				},
			};
			const mock = createMockModel({
				responses: [
					{
						content:
							boundary === "work steering"
								? [{ type: "toolCall", id: "completed", name: tool.name, arguments: {} }]
								: ["done"],
					},
				],
			});
			let steeringPolls = 0;
			const config: AgentLoopConfig = {
				model: mock.model,
				convertToLlm,
				runRefusal: () => owner,
				getSteeringMessages: async () => {
					if (owner.refusal) effects.push("steering");
					steeringPolls++;
					if (
						(boundary === "work steering" && steeringPolls === 2) ||
						(boundary === "stop steering" && steeringPolls === 3)
					) {
						entered.resolve();
						await release.promise;
					}
					return [];
				},
				getAsideMessages: async () => {
					if (owner.refusal) effects.push("aside getter");
					if (boundary === "stop asides") {
						entered.resolve();
						await release.promise;
						return [
							aside,
							() => {
								effects.push("unstarted aside thunk");
								return null;
							},
						];
					}
					return boundary === "stop follow-up" ? [aside] : [];
				},
				getFollowUpMessages: async () => {
					if (owner.refusal) effects.push("follow-up");
					if (boundary === "stop follow-up") {
						entered.resolve();
						await release.promise;
					}
					return [];
				},
			};
			const observed = observeRefusalRun(
				agentLoop(
					[createUserMessage("request")],
					{ systemPrompt: [""], messages: [], tools: [tool] },
					config,
					undefined,
					mock.stream,
				),
			);
			try {
				await entered.promise;
				refuse(refusal);
				release.resolve();
				const outcome = await observed.settled;
				expect(effects).toEqual([]);
				expect({ committed, discarded }).toEqual({
					committed: 0,
					discarded: boundary === "stop asides" || boundary === "stop follow-up" ? ["ready"] : [],
				});
				expect(mock.calls).toHaveLength(1);
				expect(observed.events.some(event => event.type === "message_end" && event.message === aside)).toBe(false);
				if (boundary === "work steering")
					expect(
						observed.events.find(event => event.type === "message_end" && event.message.role === "toolResult"),
					).toMatchObject({
						message: {
							toolCallId: "completed",
							isError: false,
							content: [{ type: "text", text: "completed before refusal" }],
						},
					});
				expect(outcome).toEqual({ kind: "rejected", error: refusal });
				if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
			} finally {
				release.resolve();
				await observed.settled;
			}
		});
	}

	it.each(refusalValues)(
		"discards produced asides without starting another thunk after %s",
		async (_label, refusal) => {
			const { owner, refuse } = refusalOwner();
			const started: string[] = [];
			const discarded: string[] = [];
			const produced = createUserMessage("produced aside");
			const ready = createUserMessage("ready aside");
			for (const [name, message] of [
				["produced", produced],
				["ready", ready],
			] as const) {
				Object.defineProperty(message, ASIDE_MESSAGE_DISCARD, {
					value: () => {
						discarded.push(name);
					},
				});
			}
			let followUps = 0;
			const entries: AsideMessage[] = [
				() => {
					started.push("first");
					refuse(refusal);
					return produced;
				},
				() => {
					started.push("second");
					return null;
				},
				ready,
			];
			const mock = createMockModel({ responses: [{ content: ["done"] }] });
			const observed = observeRefusalRun(
				agentLoop(
					[createUserMessage("request")],
					{ systemPrompt: [""], messages: [], tools: [] },
					{
						model: mock.model,
						convertToLlm,
						runRefusal: () => owner,
						getAsideMessages: async () => entries,
						getFollowUpMessages: async () => {
							followUps++;
							return [];
						},
					},
					undefined,
					mock.stream,
				),
			);
			const outcome = await observed.settled;
			expect(started).toEqual(["first"]);
			expect(discarded).toEqual(["produced", "ready"]);
			expect(followUps).toBe(0);
			expect(outcome).toEqual({ kind: "rejected", error: refusal });
			if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
		},
	);
});

describe("aside discard failure still completes mandatory loop cleanup", () => {
	for (const decision of [...refusalValues, ["ordinary error", new Error("no refusal recorded")]] as const) {
		it(`cleans soft state and deadline before reporting ${decision[0]}`, async () => {
			const [kind, refusal] = decision;
			const { owner, refuse } = refusalOwner();
			const cleanupError = new Error("aside error observer failed");
			const softState: NonNullable<AgentLoopConfig["softToolRequirementState"]> = { escalations: 0 };
			const timers = vi.spyOn(globalThis, "setTimeout");
			const cleared = vi.spyOn(globalThis, "clearTimeout");
			vi.spyOn(logger, "error").mockImplementation(() => {
				throw cleanupError;
			});
			const discarded: string[] = [];
			let idAtDiscard: string | undefined;
			const aside = createUserMessage("uncommitted aside");
			const sibling = createUserMessage("uncommitted sibling aside");
			Object.defineProperty(sibling, ASIDE_MESSAGE_DISCARD, {
				value: () => {
					discarded.push("sibling");
				},
			});
			Object.defineProperties(aside, {
				[ASIDE_MESSAGE_COMMIT]: {
					value: () => {
						if (kind !== "ordinary error") refuse(refusal);
						throw new Error("aside commit failed");
					},
				},
				[ASIDE_MESSAGE_DISCARD]: {
					value: () => {
						discarded.push("first");
						idAtDiscard = softState.id;
						throw new Error("aside discard failed");
					},
				},
			});
			const tool: AgentTool = {
				name: "completed",
				label: "Completed",
				description: "Completes before aside delivery",
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: "completed" }] };
				},
			};
			const mock = createMockModel({
				responses: [{ content: [{ type: "toolCall", id: "completed", name: tool.name, arguments: {} }] }],
			});
			let supplied = false;
			const observed = observeRefusalRun(
				agentLoop(
					[createUserMessage("request")],
					{ systemPrompt: [""], messages: [], tools: [tool] },
					{
						model: mock.model,
						convertToLlm,
						runRefusal: () => owner,
						deadline: Date.now() + 60_000,
						softToolRequirementState: softState,
						getToolChoice: () => ({ soft: true, id: "aside-owner", toolName: tool.name, reminder: [] }),
						getAsideMessages: async () => {
							if (supplied) return [];
							supplied = true;
							return [aside, sibling];
						},
					},
					undefined,
					mock.stream,
				),
			);
			try {
				const outcome = await observed.settled;
				const timer = timers.mock.results[0];
				if (timer?.type !== "return") throw new Error("Expected loop deadline timer");
				expect({ state: softState, cleared: cleared.mock.calls.some(([value]) => value === timer.value) }).toEqual({
					state: { id: undefined, forcedToolChoice: undefined, escalations: 0 },
					cleared: true,
				});
				expect({ discarded, idAtDiscard }).toEqual({ discarded: ["first", "sibling"], idAtDiscard: "aside-owner" });
				expect(outcome).toEqual({ kind: "rejected", error: kind === "ordinary error" ? cleanupError : refusal });
				if (outcome.kind === "rejected")
					expect(outcome.error).toBe(kind === "ordinary error" ? cleanupError : refusal);
			} finally {
				for (const timer of timers.mock.results) if (timer.type === "return") clearTimeout(timer.value);
				await observed.settled;
			}
		});
	}
});

describe("original refusal values that cannot be converted to text", () => {
	it.each(conversionRefusalValues)("keeps a direct loop's live %s refusal by identity", async (_kind, refusal) => {
		const { owner, refuse } = refusalOwner();
		const mock = createMockModel({ responses: [] });
		let calls = 0;
		const observed = observeRefusalRun(
			agentLoop(
				[createUserMessage("request")],
				{ systemPrompt: [""], messages: [], tools: [] },
				{
					model: mock.model,
					convertToLlm,
					runRefusal: () => owner,
				},
				undefined,
				() => {
					calls++;
					refuse(refusal);
					const stream = new AssistantMessageEventStream();
					stream.fail(new Error("later provider failure"));
					return stream;
				},
			),
		);
		const outcome = await observed.settled;
		expect(calls).toBe(1);
		expect(outcome).toEqual({ kind: "rejected", error: refusal });
		if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
		expect(observed.events.some(event => event.type === "agent_end")).toBe(false);
	});

	it.each(conversionRefusalValues)(
		"projects one safe Agent end for a live %s refusal and accepts a later request",
		async (kind, refusal) => {
			const { owner, refuse } = refusalOwner();
			const events: AgentEvent[] = [];
			let calls = 0;
			const mock = createMockModel({ responses: [{ content: ["later explicit request"] }] });
			const agent = new Agent({
				initialState: { model: mock.model, systemPrompt: [""], tools: [] },
				streamFn: () => {
					calls++;
					refuse(refusal);
					const stream = new AssistantMessageEventStream();
					stream.fail(new Error("later provider failure"));
					return stream;
				},
			});
			agent.runRefusal = () => owner;
			agent.subscribe(event => events.push(event));
			const outcome = await agent.prompt("request").then(
				() => ({ kind: "result" as const }),
				error => ({ kind: "error" as const, error }),
			);
			expect(outcome).toEqual({ kind: "result" });
			expect(owner.refusal?.error).toBe(refusal);
			expect(calls).toBe(1);
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
			const failed = agent.state.messages.at(-1);
			if (failed?.role !== "assistant") throw new Error("Expected terminal assistant");
			expect(failed.stopReason).toBe("error");
			expect(typeof failed.errorMessage).toBe("string");
			if (kind === "Error") expect(failed.errorMessage).toBe("dispatch refused");
			else expect(failed.errorMessage).toMatch(/refus/i);
			expect(failed.errorMessage).not.toContain(refusalConversionError.message);
			expect(failed.credentialUnavailable).toBeUndefined();
			expect(failed.errorId).toBeUndefined();
			expect(agent.state.isStreaming).toBe(false);
			agent.runRefusal = undefined;
			agent.streamFn = mock.stream;
			await agent.prompt("new explicit request");
			expect(mock.calls).toHaveLength(1);
			expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(2);
		},
	);

	it.each(conversionRefusalValues)(
		"discards already-produced asides before rethrowing a %s refusal",
		async (_kind, refusal) => {
			const { owner, refuse } = refusalOwner();
			const discarded: string[] = [];
			const discardErrors: Error[] = [];
			let committed = 0;
			let laterThunks = 0;
			const ready = createUserMessage("ready conversion aside");
			const produced = createUserMessage("produced conversion aside");
			for (const [name, message] of [
				["ready", ready],
				["produced", produced],
			] as const) {
				Object.defineProperties(message, {
					[ASIDE_MESSAGE_COMMIT]: {
						value: () => {
							committed++;
						},
					},
					[ASIDE_MESSAGE_DISCARD]: {
						value: (error: Error) => {
							discarded.push(name);
							discardErrors.push(error);
						},
					},
				});
			}
			const mock = createMockModel({ responses: [{ content: ["completed before aside refusal"] }] });
			const observed = observeRefusalRun(
				agentLoop(
					[createUserMessage("request")],
					{ systemPrompt: [""], messages: [], tools: [] },
					{
						model: mock.model,
						convertToLlm,
						runRefusal: () => owner,
						getAsideMessages: async () => [
							ready,
							() => produced,
							() => {
								refuse(refusal);
								throw refusal;
							},
							() => {
								laterThunks++;
								return null;
							},
						],
					},
					undefined,
					mock.stream,
				),
			);
			const outcome = await observed.settled;
			expect({ discarded, committed, laterThunks }).toEqual({
				discarded: ["ready", "produced"],
				committed: 0,
				laterThunks: 0,
			});
			expect(discardErrors.every(error => error instanceof Error)).toBe(true);
			if (refusal instanceof Error) expect(discardErrors).toEqual([refusal, refusal]);
			expect(outcome).toEqual({ kind: "rejected", error: refusal });
			if (outcome.kind === "rejected") expect(outcome.error).toBe(refusal);
			expect(mock.calls).toHaveLength(1);
		},
	);

	it.each(conversionRefusalValues.slice(1))(
		"does not hide an Agent's ordinary %s conversion failure",
		async (kind, failure) => {
			const { owner } = refusalOwner();
			const events: AgentEvent[] = [];
			const mock = createMockModel({ responses: [{ content: ["later ordinary request"] }] });
			const agent = new Agent({ initialState: { model: mock.model }, streamFn: mock.stream });
			agent.runRefusal = () => owner;
			agent.subscribe(event => events.push(event));
			agent.setRouteHook(async () => {
				throw failure;
			});
			const outcome = await agent.prompt("ordinary failure").then(
				() => ({ kind: "result" as const }),
				error => ({ kind: "error" as const, error }),
			);
			expect(outcome.kind).toBe("error");
			if (outcome.kind === "error") {
				if (kind === "null-prototype") expect(outcome.error).toBeInstanceOf(TypeError);
				else expect(outcome.error).toBe(refusalConversionError);
			}
			expect(owner.refusal).toBeUndefined();
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(0);
			expect(agent.state.isStreaming).toBe(false);
			agent.setRouteHook(undefined);
			await agent.prompt("new explicit request");
			expect(mock.calls).toHaveLength(1);
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		},
	);

	it.each(conversionRefusalValues.slice(1))(
		"does not hide an aside thunk's ordinary %s conversion failure",
		async (kind, failure) => {
			const { owner } = refusalOwner();
			const mock = createMockModel({ responses: [{ content: ["done"] }] });
			const observed = observeRefusalRun(
				agentLoop(
					[createUserMessage("request")],
					{ systemPrompt: [""], messages: [], tools: [] },
					{
						model: mock.model,
						convertToLlm,
						runRefusal: () => owner,
						getAsideMessages: async () => [
							createUserMessage("ready ordinary aside"),
							() => {
								throw failure;
							},
						],
					},
					undefined,
					mock.stream,
				),
			);
			const outcome = await observed.settled;
			expect(outcome.kind).toBe("rejected");
			if (outcome.kind === "rejected") {
				if (kind === "null-prototype") expect(outcome.error).toBeInstanceOf(TypeError);
				else expect(outcome.error).toBe(refusalConversionError);
				expect(outcome.error).not.toBe(failure);
			}
			expect(owner.refusal).toBeUndefined();
			expect(mock.calls).toHaveLength(1);
		},
	);
});

describe("live claim diagnostics preserve recoverable failure and message custody", () => {
	for (const boundary of ["dequeue", "provider conversion"] as const) {
		for (const decision of ["ordinary failure", "accepted refusal"] as const) {
			it.each([...refusalValues, ...conversionRefusalValues.slice(1)] as const)(
				`returns no live claim for %s at ${boundary} with ${decision} and retains its steering`,
				async (_kind, failure) => {
					const { owner, refuse } = refusalOwner();
					const steer = createUserMessage("diagnostic steer");
					const later = createUserMessage("later cohort steer");
					const events: AgentEvent[] = [];
					const mock = createMockModel({ handler: { content: ["response"] } });
					let requestingClaim = false;
					let failed = false;
					let requests = 0;
					let claimOutcome: { kind: "result"; claimed: boolean } | { kind: "error"; error: unknown } | undefined;
					const agent = new Agent({
						initialState: { model: mock.model },
						steeringMode: "all",
						convertToLlm,
						transformContext: async messages => {
							if (boundary === "provider conversion" && requestingClaim && !failed) {
								failed = true;
								if (decision === "accepted refusal") refuse(failure);
								throw failure;
							}
							return messages;
						},
						streamFn: async (model, context, options) => {
							requests++;
							if (requests === 1) {
								if (!options?.liveSteering || !options.signal) throw new Error("Expected live steering");
								agent.steer(steer);
								requestingClaim = true;
								claimOutcome = await options.liveSteering.claim(options.signal).then(
									claim => ({ kind: "result" as const, claimed: claim !== undefined }),
									error => ({ kind: "error" as const, error }),
								);
								requestingClaim = false;
								agent.steer(later);
							}
							return mock.stream(model, context, options);
						},
					});
					agent.runRefusal = () => owner;
					agent.prepareQueuedMessages = async () => {
						if (boundary === "dequeue" && requestingClaim && !failed) {
							failed = true;
							if (decision === "accepted refusal") refuse(failure);
							throw failure;
						}
						return undefined;
					};
					agent.subscribe(event => events.push(event));
					const outcome = await agent.prompt("start").then(
						() => ({ kind: "result" as const }),
						error => ({ kind: "error" as const, error }),
					);
					expect(failed).toBe(true);
					expect(claimOutcome).toEqual({ kind: "result", claimed: false });
					expect(outcome).toEqual({ kind: "result" });
					if (decision === "accepted refusal") {
						expect(owner.refusal?.error).toBe(failure);
						expect(requests).toBe(1);
						expect(agent.peekSteeringQueue()).toEqual([steer, later]);
						expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
						expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
						agent.runRefusal = undefined;
						await agent.prompt("explicitly release retained steering");
					} else {
						expect(owner.refusal).toBeUndefined();
						expect(requests).toBe(2);
					}
					expect(agent.peekSteeringQueue()).toEqual([]);
					expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
					expect(agent.state.messages.filter(message => message === later)).toHaveLength(1);
					expect(liveSteeredTexts(agent.state.messages)).toEqual([]);
					const delivered = mock.calls.at(-1)?.context.messages.map(textOf) ?? [];
					expect(
						delivered.filter(
							text => text === "<user>diagnostic steer</user>" || text === "<user>later cohort steer</user>",
						),
					).toEqual(["<user>diagnostic steer</user>", "<user>later cohort steer</user>"]);
					expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
				},
			);
		}
	}
});
