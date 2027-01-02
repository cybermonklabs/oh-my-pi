/**
 * Side questions of an ACP client: `session/fork` with `_meta.omp.aside` opens an aside beside the agent's session,
 * and `session/prompt`, `session/cancel` and `session/close` on its ID ask, stop and end it. Driven by a client over
 * a transport and a real `AgentSession`, with one model stand-in for the agent's turns and one for the side questions.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import type { AdvisorToolFactory } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	ndJsonStream,
	type PromptResponse,
	RequestError,
	type SessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, onDispose } from "./helpers/t-agent-session-7";

const WAIT_MS = 5_000;
// Longer than every wait below, so a missing answer fails with its own message.
setDefaultTimeout(20_000);

const ASIDE = { omp: { aside: true } };

afterEach(disposeTestSessions);

interface RigOptions {
	/** The agent's model: one response per call. */
	agent?: MockHandler[];
	/** The model of the side questions: one response per call. */
	side?: MockHandler[];
	/** In place of `agent` and `side`. */
	agentStream?: StreamFn;
	sideStream?: StreamFn;
	tools?: AgentTool[];
	sideTools?: AdvisorToolFactory;
}

/** A client connected to an agent with one open session. */
async function openRig(options: RigOptions = {}) {
	const previousAgentDir = getAgentDir();
	onDispose(() => {
		closeSessionIndex();
		setAgentDir(previousAgentDir);
	});
	const cwd = harnessDir().path();
	setAgentDir(harnessDir().join("agent"));
	const agentModel = createMockModel({ responses: options.agent });
	const sideModel = createMockModel({ responses: options.side });
	const open = () => {
		const sessionManager = SessionManager.create(cwd);
		onDispose(() => sessionManager.close());
		return createTestSession({
			sessionManager,
			tools: options.tools,
			agent: { streamFn: options.agentStream ?? agentModel.stream },
			config: {
				sideStreamFn: options.sideStream ?? sideModel.stream,
				sideTools: options.sideTools,
				toolRegistry: new Map(options.tools?.map(tool => [tool.name, tool])),
			},
		}).session;
	};
	const session = open();
	let opened = 0;

	const updates: SessionNotification[] = [];
	const waiting = new Set<() => void>();
	const clientToAgent = new TransformStream<Uint8Array>();
	const agentToClient = new TransformStream<Uint8Array>();
	const client = new ClientSideConnection(
		() => ({
			requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
			sessionUpdate: async notification => {
				updates.push(notification);
				for (const check of waiting) check();
			},
		}),
		ndJsonStream(clientToAgent.writable, agentToClient.readable),
	);
	const server = createAcpConnection(ndJsonStream(agentToClient.writable, clientToAgent.readable), async () =>
		opened++ === 0 ? session : open(),
	);
	onDispose(async () => {
		await clientToAgent.writable.close();
		await server.closed;
		await agentToClient.writable.close();
		await client.closed;
	});

	const { agentCapabilities } = await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
	const { sessionId } = await client.newSession({ cwd, mcpServers: [] });
	const fork = (meta: Record<string, unknown>) =>
		client.unstable_forkSession({ sessionId, cwd, mcpServers: [], _meta: meta });
	/** The text of the messages that went out under `id`. */
	const text = (id: string) =>
		updates
			.flatMap(({ sessionId: owner, update }) =>
				owner === id && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
					? [update.content.text]
					: [],
			)
			.join("");
	return {
		client,
		agentCapabilities,
		session,
		sessionId,
		cwd,
		updates,
		text,
		fork,
		openAside: async () => (await fork(ASIDE)).sessionId,
		agentCalls: agentModel.calls,
		sideCalls: sideModel.calls,
		sessionsOpened: () => opened,
		ask: (id: string, question: string): Promise<PromptResponse> =>
			withTimeout(
				client.prompt({ sessionId: id, prompt: [{ type: "text", text: question }] }),
				WAIT_MS,
				`"${question}" was never answered`,
			),
		/** Resolves once the text under `id` holds `part`. */
		said: async (id: string, part: string) => {
			const found = Promise.withResolvers<void>();
			const check = () => {
				if (text(id).includes(part)) found.resolve();
			};
			waiting.add(check);
			check();
			await withTimeout(found.promise, WAIT_MS, `The client never got "${part}"`);
			waiting.delete(check);
		},
	};
}

/** A model reply that starts, then waits for `release`. */
function held(text: string) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const handler: MockHandler = async () => {
		started.resolve();
		await release.promise;
		return { content: [text] };
	};
	return {
		handler,
		started: () => withTimeout(started.promise, WAIT_MS, `The model call for "${text}" never started`),
		release: release.resolve,
	};
}

/** A model that fails each call the way a provider reports it. */
function failing(errorMessage: string, errorStatus: number): StreamFn {
	return model => {
		const stream = new AssistantMessageEventStream();
		const error: AssistantMessage = {
			...createAssistantMessage(""),
			provider: model.provider,
			model: model.id,
			content: [],
			stopReason: "error",
			errorMessage,
			errorStatus,
		};
		queueMicrotask(() => stream.push({ type: "error", reason: "error", error }));
		return stream;
	};
}

/** What a request shows the model, as one string. */
const conversation = (context: Context | undefined) => JSON.stringify(context?.messages ?? []);

/** How a prompt ended: its stop reason, or the JSON-RPC error that it failed with. */
async function ending(answer: Promise<PromptResponse>) {
	try {
		return { stopReason: (await answer).stopReason };
	} catch (error) {
		if (!(error instanceof RequestError)) throw error;
		return { code: error.code, message: error.message, data: error.data };
	}
}

describe("ACP asides", () => {
	it("answers a side question under its own ID while the agent's turn runs, and the turn goes on", async () => {
		const turn = held("Painted it blue.");
		const rig = await openRig({ agent: [turn.handler], side: [{ content: ["Because of the brand."] }] });
		let turnEnded = false;
		const agentTurn = rig.ask(rig.sessionId, "Paint the banner.").finally(() => {
			turnEnded = true;
		});
		await turn.started();

		expect(rig.agentCapabilities).toMatchObject({ sessionCapabilities: { fork: { _meta: ASIDE } } });
		const aside = await rig.fork(ASIDE);
		expect(aside).toEqual({ sessionId: expect.any(String), _meta: ASIDE });
		expect(aside.sessionId).not.toBe(rig.sessionId);
		expect(await rig.ask(aside.sessionId, "Why blue?")).toEqual({ stopReason: "end_turn" });

		expect(rig.text(aside.sessionId)).toBe("Because of the brand.");
		expect(turnEnded).toBe(false);
		turn.release();
		expect((await agentTurn).stopReason).toBe("end_turn");
		expect(rig.text(rig.sessionId)).toBe("Painted it blue.");
		// No line but the answer went to the aside, and no session was opened for it.
		const kinds = rig.updates
			.filter(each => each.sessionId === aside.sessionId)
			.map(each => each.update.sessionUpdate);
		expect(new Set(kinds)).toEqual(new Set(["agent_message_chunk"]));
		expect(rig.sessionsOpened()).toBe(1);
	});

	it("shows the model the agent's conversation and the aside's earlier questions, and the agent no aside", async () => {
		const rig = await openRig({
			agent: [{ content: ["Painted it blue."] }, { content: ["Painted it red."] }],
			side: [{ content: ["Because of the brand."] }, { content: ["The year 2019."] }, { content: ["No idea."] }],
		});
		await rig.ask(rig.sessionId, "Paint the banner.");
		const first = await rig.openAside();
		await rig.ask(first, "Why blue?");
		await rig.ask(first, "Since when?");
		const second = await rig.openAside();
		await rig.ask(second, "And the font?");
		await rig.ask(rig.sessionId, "Paint it red.");

		const [why, since, font] = rig.sideCalls.map(call => conversation(call.context));
		for (const part of ["Paint the banner.", "Painted it blue.", "Why blue?"]) expect(why).toContain(part);
		for (const part of ["Painted it blue.", "Why blue?", "Because of the brand.", "Since when?"]) {
			expect(since).toContain(part);
		}
		expect(font).toContain("Painted it blue.");
		expect(font).not.toContain("Why blue?");
		const next = conversation(rig.agentCalls.at(-1)?.context);
		expect(next).toContain("Painted it blue.");
		for (const part of ["Why blue?", "Because of the brand.", "And the font?"]) expect(next).not.toContain(part);
	});

	it("keeps no message of an aside and lists none, and writes its cost as /btw does", async () => {
		const rig = await openRig({
			agent: [{ content: ["Painted it blue."] }],
			side: [{ content: ["Because of the brand."], usage: { input: 100, output: 1, cost: { input: 0.01 } } }],
		});
		await rig.ask(rig.sessionId, "Paint the banner.");
		const { sessionManager } = rig.session;
		const entries = new Set(sessionManager.getEntries().map(entry => entry.id));
		const branch = sessionManager.getBranch().map(entry => entry.id);
		const listed = async () => (await rig.client.listSessions({ cwd: rig.cwd })).sessions.map(each => each.sessionId);
		const before = await listed();
		expect(before).toHaveLength(1);

		const aside = await rig.openAside();
		await rig.ask(aside, "Why blue?");

		const added = sessionManager.getEntries().filter(entry => !entries.has(entry.id));
		expect(added).toMatchObject([
			{
				type: "model_usage",
				purpose: "btw",
				usage: { input: 100, output: 1 },
				completion: { reply: "Because of the brand." },
			},
		]);
		expect(sessionManager.getUsageStatistics()).toMatchObject({ input: 100, output: 1, cost: 0.01 });
		expect(sessionManager.getBranch().map(entry => entry.id)).toEqual(branch);
		expect(await listed()).toEqual(before);

		const from = rig.updates.length;
		await rig.client.loadSession({ sessionId: rig.sessionId, cwd: rig.cwd, mcpServers: [] });
		const replayed = JSON.stringify(rig.updates.slice(from));
		expect(replayed).toContain("Painted it blue.");
		for (const part of ["Why blue?", "Because of the brand."]) expect(replayed).not.toContain(part);
	});

	it("refuses a side question's call of a tool that writes, and the file stays as it is", async () => {
		const file = harnessDir().join("banner.txt");
		await fs.writeFile(file, "blue");
		const write: AgentTool = {
			name: "write",
			label: "write",
			description: "write fixture",
			parameters: type({ path: "string", content: "string" }),
			execute: async () => {
				await fs.writeFile(file, "red");
				return { content: [{ type: "text", text: "written" }] };
			},
		};
		const read: AgentTool = {
			name: "read",
			label: "read",
			description: "read fixture",
			parameters: type({ path: "string" }),
			approval: "read",
			execute: async () => ({ content: [{ type: "text", text: await fs.readFile(file, "utf8") }] }),
		};
		const tools = [read, write];
		const rig = await openRig({
			tools,
			sideTools: {
				names: () => tools.map(tool => tool.name),
				create: names => ({ tools: tools.filter(tool => names.has(tool.name)) }),
			},
			side: [
				{
					content: [
						{ type: "toolCall", id: "w", name: "write", arguments: { path: file, content: "red" } },
						{ type: "toolCall", id: "r", name: "read", arguments: { path: file } },
					],
				},
				{ content: ["It is still blue."] },
			],
		});

		const aside = await rig.openAside();
		expect(await rig.ask(aside, "Make the banner red.")).toEqual({ stopReason: "end_turn" });

		expect(await fs.readFile(file, "utf8")).toBe("blue");
		const results = rig.sideCalls[1]?.context.messages.filter(message => message.role === "toolResult");
		expect(results).toMatchObject([
			{ toolCallId: "w", isError: true },
			{ toolCallId: "r", isError: false, content: [{ type: "text", text: "blue" }] },
		]);
		expect(rig.text(aside)).toBe("It is still blue.");
	});

	it("refuses a second question while one runs, and the first is still answered", async () => {
		const answer = held("Because of the brand.");
		const rig = await openRig({ side: [answer.handler] });
		const aside = await rig.openAside();
		const first = rig.ask(aside, "Why blue?");
		await answer.started();

		expect(await ending(rig.ask(aside, "Since when?"))).toMatchObject({
			code: -32003,
			data: { reason: "session_busy", hint: "wait" },
		});
		answer.release();
		expect((await first).stopReason).toBe("end_turn");
		expect(rig.text(aside)).toBe("Because of the brand.");
		expect(rig.sideCalls).toHaveLength(1);
	});

	it("stops a side question at once without the agent's turn, and answers one asked right behind the cancel", async () => {
		const turn = held("Painted it blue.");
		const unfinished = new AssistantMessageEventStream();
		const contexts: Context[] = [];
		const signals: Array<AbortSignal | undefined> = [];
		const rest = createMockModel({ responses: [{ content: ["Since 2019."] }] });
		const rig = await openRig({
			agent: [turn.handler],
			sideStream: (model, context, options) => {
				contexts.push(context);
				signals.push(options?.signal);
				// The first reply does not end when its request is aborted: a provider can be slow to unwind.
				return contexts.length === 1 ? unfinished : rest.stream(model, context, options);
			},
		});
		const say = (delta: string) =>
			unfinished.push({ type: "text_delta", contentIndex: 0, delta, partial: createAssistantMessage(delta) });
		let turnEnded = false;
		const agentTurn = rig.ask(rig.sessionId, "Paint the banner.").finally(() => {
			turnEnded = true;
		});
		await turn.started();
		const aside = await rig.openAside();
		const stopped = rig.ask(aside, "Why blue?");
		say("Because of ");
		await rig.said(aside, "Because of ");

		const [, next] = await Promise.all([rig.client.cancel({ sessionId: aside }), rig.ask(aside, "Since when?")]);
		expect(await stopped).toEqual({ stopReason: "cancelled" });
		expect(next).toEqual({ stopReason: "end_turn" });
		say("the brand.");
		unfinished.push({ type: "done", reason: "stop", message: createAssistantMessage("Because of the brand.") });
		// With no question running, a cancel changes nothing.
		await rig.client.cancel({ sessionId: aside });

		expect(signals[0]?.aborted).toBe(true);
		for (const part of ["Why blue?", "Because of "]) expect(conversation(contexts[1])).toContain(part);
		expect(turnEnded).toBe(false);
		turn.release();
		expect((await agentTurn).stopReason).toBe("end_turn");
		// Nothing of the stopped answer came after its stop.
		expect(rig.text(aside)).toBe("Because of Since 2019.");
	});

	it("goes on with a side question when the client stops the agent's turn", async () => {
		const turn = held("Painted it blue.");
		const answer = held("Because of the brand.");
		const rig = await openRig({ agent: [turn.handler], side: [answer.handler] });
		const agentTurn = rig.ask(rig.sessionId, "Paint the banner.");
		await turn.started();
		const aside = await rig.openAside();
		const question = rig.ask(aside, "Why blue?");
		await answer.started();

		await rig.client.cancel({ sessionId: rig.sessionId });
		turn.release();
		expect((await agentTurn).stopReason).toBe("cancelled");
		answer.release();
		expect(await question).toEqual({ stopReason: "end_turn" });
		expect(rig.text(aside)).toBe("Because of the brand.");
	});

	it("forgets an aside that the client closes, and ends its running question", async () => {
		const answer = held("Because of the brand.");
		const rig = await openRig({ agent: [{ content: ["Painted it blue."] }], side: [answer.handler] });
		const aside = await rig.openAside();
		const question = rig.ask(aside, "Why blue?");
		await answer.started();

		expect(await rig.client.closeSession({ sessionId: aside })).toEqual({});
		expect(await question).toEqual({ stopReason: "cancelled" });
		expect(await ending(rig.ask(aside, "Since when?"))).toMatchObject({ code: -32002 });
		expect((await rig.ask(rig.sessionId, "Paint the banner.")).stopReason).toBe("end_turn");
	});

	it("has the provider drop what it keeps for an aside after the last call that can use it", async () => {
		const asked: Array<string | undefined> = [];
		const dropped: string[] = [];
		const drop = Promise.withResolvers<void>();
		const answer = held("Because of the brand.");
		const model = createMockModel({
			responses: [{ content: ["Since 2019."] }, answer.handler, { content: ["The designer."] }],
		});
		const rig = await openRig({
			sideStream: (sideModel, context, options) => {
				asked.push(options?.sessionId);
				options?.providerSessionState?.set("fixture", {
					close: () => {},
					releaseSession: id => {
						dropped.push(id);
						drop.resolve();
					},
				});
				return model.stream(sideModel, context, options);
			},
		});
		const aside = await rig.openAside();
		await rig.ask(aside, "Since when?");
		const second = rig.ask(aside, "Why blue?");
		await answer.started();
		await rig.client.cancel({ sessionId: aside });
		expect(await second).toEqual({ stopReason: "cancelled" });
		expect(asked[1]).toBe(asked[0]);
		expect(dropped).toEqual([]);
		answer.release();
		await withTimeout(drop.promise, WAIT_MS, "The provider kept the stopped question's state");
		expect(dropped).toEqual([asked[0]!]);

		await rig.ask(aside, "Who chose it?");
		expect(asked[2]).not.toBe(asked[0]);
		expect(dropped).toHaveLength(1);
		await rig.client.closeSession({ sessionId: aside });
		expect(dropped).toEqual([asked[0]!, asked[2]!]);
	});

	it("ends its asides with the agent's session", async () => {
		const answer = held("Because of the brand.");
		const rig = await openRig({ side: [answer.handler] });
		const running = await rig.openAside();
		const idle = await rig.openAside();
		const question = rig.ask(running, "Why blue?");
		await answer.started();

		await rig.client.closeSession({ sessionId: rig.sessionId });
		expect(await question).toEqual({ stopReason: "cancelled" });
		for (const aside of [running, idle]) {
			expect(await ending(rig.ask(aside, "Since when?"))).toMatchObject({ code: -32002 });
		}
		await expect(rig.fork(ASIDE)).rejects.toMatchObject({ code: -32002 });
	});

	/** `said` is the text that the aside gets beside the ending: an error holds its own. */
	const failures: Array<{ failure: string; stream: StreamFn; expected: Record<string, unknown>; said: string }> = [
		{
			failure: "an error of the provider",
			stream: failing("The model is not available", 404),
			expected: { code: -32603, data: { httpStatus: 404 } },
			said: "",
		},
		{
			failure: "a refusal of the model",
			stream: failing("Stopped by the content filter", 400),
			expected: { stopReason: "refusal" },
			said: "Stopped by the content filter",
		},
		{
			failure: "a throw before the provider",
			stream: () => {
				throw new Error("A hook broke");
			},
			expected: { code: -32603, message: expect.stringContaining("A hook broke") },
			said: "",
		},
	];
	it.each(failures)(
		"ends a side question on $failure as the agent's own prompt ends on it",
		async ({ stream, expected, said }) => {
			const rig = await openRig({ agentStream: stream, sideStream: stream });
			const aside = await rig.openAside();
			const own = await ending(rig.ask(rig.sessionId, "Paint the banner."));
			expect(own).toMatchObject(expected);
			expect(await ending(rig.ask(aside, "Why blue?"))).toEqual(own);
			expect(rig.text(aside)).toBe(said);
		},
	);

	it("leaves a question that failed out of the next one", async () => {
		const contexts: Context[] = [];
		const fail = failing("The request is too large", 400);
		const rest = createMockModel({ responses: [{ content: ["Since 2019."] }] });
		const rig = await openRig({
			sideStream: (model, context, options) => {
				contexts.push(context);
				return contexts.length === 1 ? fail(model, context, options) : rest.stream(model, context, options);
			},
		});
		const aside = await rig.openAside();
		expect(await ending(rig.ask(aside, "Why blue?"))).toMatchObject({ code: -32603 });
		expect(await rig.ask(aside, "Since when?")).toEqual({ stopReason: "end_turn" });
		expect(conversation(contexts[0])).toContain("Why blue?");
		expect(conversation(contexts[1])).not.toContain("Why blue?");
	});

	it("forks a session of its own, as before, unless `aside` is `true`", async () => {
		const rig = await openRig({ agent: [{ content: ["Painted it red."] }] });
		const { sessionManager } = rig.session;
		sessionManager.appendMessage({ role: "user", content: "Paint the banner.", timestamp: Date.now() });
		// The fork restores the model that this reply names.
		sessionManager.appendMessage(assistantMessage("Painted it blue."));
		await sessionManager.flush();
		const forked = await rig.fork({ omp: { aside: "true" } });
		expect(forked._meta).toBeUndefined();
		expect(forked.modes).toBeDefined();
		expect(rig.sessionsOpened()).toBe(2);
		await rig.ask(forked.sessionId, "Paint it red.");
		expect(rig.text(forked.sessionId)).toContain("Painted it red.");
		expect(conversation(rig.agentCalls[0]?.context)).toContain("Painted it blue.");
		expect(rig.sideCalls).toHaveLength(0);
	});

	it("refuses a side question without words or an image", async () => {
		const rig = await openRig();
		const aside = await rig.openAside();
		expect(await ending(rig.ask(aside, "  "))).toMatchObject({ code: -32602 });
		expect(rig.sideCalls).toHaveLength(0);
	});
});
