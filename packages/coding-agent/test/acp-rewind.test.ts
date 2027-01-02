/**
 * Taking a message back over ACP: a client that asks for session cursors (`clientCapabilities.session.cursors` in
 * `initialize`) gets one before each of its messages that started a turn, live and again after a load, and
 * `_session/rewind` takes that message and all after it out of the conversation. Driven through real `AgentSession`s
 * over stored sessions, because what the model reads next and what a new process loads are decided there.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, PromptResponse, SessionNotification, SessionUpdate } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { openLeaseDb } from "./session/sql-session-lease-fixture";

const OWNER = "owner";
const WAIT_MS = 5_000;
// Longer than every wait above, so a missing update fails with its own message.
setDefaultTimeout(20_000);

interface HostOptions {
	responses?: MockHandler[];
	/** False for a client that does not ask for cursors. */
	cursors?: boolean;
	agentTurns?: boolean;
	skills?: Skill[];
	/** Runs while a turn prepares its model request, before the request opens. */
	prepare?: () => Promise<void>;
}

interface Host {
	agent: AcpAgent;
	sessionId: string;
	session: AgentSession;
	jobs: AsyncJobManager;
	registry: AgentRegistry;
	mock: MockModel;
	/** The session updates the client was sent, in wire order. */
	updates: SessionUpdate[];
	prompt(text: string, messageId?: string): Promise<PromptResponse>;
	steer(text: string): Promise<void>;
	rewind(cursorId: string): Promise<{ [key: string]: unknown }>;
	/** The IDs of the cursors the client was sent, in wire order. */
	cursors(): string[];
	/** Resolves once the client was sent `count` cursors. */
	cursorsSent(count: number): Promise<void>;
	/** The user's messages and the cursors in {@link updates}, each cursor as the text of the message it names. */
	messagesAndCursors(): string[];
	/** The conversation of the newest model request. */
	lastRequest(): string;
}

interface World {
	cwd: string;
	open(options?: HostOptions): Promise<Host>;
	/** Loads a stored session in a new agent over the same store, as a new process does. */
	load(sessionId: string, options?: HostOptions): Promise<Host>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AsyncJobManager.resetForTests();
});

async function createWorld(): Promise<World> {
	const temp = await TempDir.create("@acp-rewind-");
	const previousAgentDir = getAgentDir();
	const agentDir = temp.join("agent");
	const cwd = temp.join("project");
	for (const dir of [agentDir, cwd]) await fs.mkdir(dir, { recursive: true });
	setAgentDir(agentDir);
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
	cleanups.push(async () => {
		closeSessionIndex();
		authStorage.close();
		setAgentDir(previousAgentDir);
		await temp.remove();
	});

	const start = async (stored: string | undefined, options: HostOptions): Promise<Host> => {
		const jobs = new AsyncJobManager({});
		AsyncJobManager.setInstance(jobs);
		const registry = new AgentRegistry();
		// The replies name the session's model: a load restores the model of the last reply.
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ provider: model.provider, id: model.id, responses: options.responses ?? [] });
		let created: AgentSession | undefined;
		const updates: SessionUpdate[] = [];
		const waiters: Array<() => void> = [];
		const connection = {
			sessionUpdate: async ({ update }: SessionNotification) => {
				updates.push(update);
				for (const wake of waiters.splice(0)) wake();
			},
			extNotification: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, async () => {
			created = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: {
						model,
						systemPrompt: ["Test"],
						tools: [],
					},
					convertToLlm,
					transformContext: async messages => {
						await options.prepare?.();
						return messages;
					},
					streamFn: mock.stream,
				}),
				sessionManager: SessionManager.create(cwd),
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
				modelRegistry,
				agentId: OWNER,
				agentRegistry: registry,
				asyncJobManager: jobs,
				skills: options.skills,
				skillsSettings: { enableSkillCommands: true },
			});
			return created;
		});
		cleanups.push(() => agent.dispose());
		await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: {
				...(options.cursors === false ? {} : { session: { cursors: {} } }),
				...(options.agentTurns ? { _meta: { omp: { agentTurns: true } } } : {}),
			},
		});
		const sessionId = stored ?? (await agent.newSession({ cwd, mcpServers: [] })).sessionId;
		if (stored) await agent.loadSession({ sessionId: stored, cwd, mcpServers: [] });
		if (!created) throw new Error("ACP created no session");

		const cursors = () =>
			updates.flatMap(update => (update.sessionUpdate === "cursor_update" ? [update.cursorId] : []));
		return {
			agent,
			sessionId,
			session: created,
			jobs,
			registry,
			mock,
			updates,
			prompt: (text, messageId) =>
				withTimeout(
					agent.prompt({
						sessionId,
						prompt: [{ type: "text", text }],
						...(messageId ? { _meta: { "dev.theorem.legion/messageId": messageId } } : {}),
					}),
					WAIT_MS,
					`session/prompt "${text}" was never answered`,
				),
			steer: async text => {
				expect(await agent.extMethod("_session/steering", { sessionId, prompt: [{ type: "text", text }] })).toEqual(
					{ outcome: "injected", queue: "steering" },
				);
			},
			rewind: cursorId => agent.extMethod("_session/rewind", { sessionId, cursorId }),
			cursors,
			cursorsSent: count =>
				withTimeout(
					(async () => {
						while (cursors().length < count) {
							const next = Promise.withResolvers<void>();
							waiters.push(next.resolve);
							await next.promise;
						}
					})(),
					WAIT_MS,
					`The client was never sent ${count} cursors`,
				),
			messagesAndCursors: () => {
				const texts = new Map<string, string>();
				return updates.flatMap(update => {
					if (update.sessionUpdate === "user_message_chunk" && update.content.type === "text") {
						texts.set(update.messageId ?? "", update.content.text);
						return [update.content.text];
					}
					if (update.sessionUpdate !== "cursor_update") return [];
					const { anchor } = update;
					return [anchor ? `${anchor.position} ${anchor.type} "${texts.get(anchor.messageId)}"` : "running turn"];
				});
			},
			lastRequest: () => JSON.stringify(mock.calls.at(-1)?.context.messages),
		};
	};
	return {
		cwd,
		open: (options = {}) => start(undefined, options),
		load: (sessionId, options = {}) => start(sessionId, options),
	};
}

/** Lets all that is ready run first. */
function nextTask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** A scripted response that starts, then waits for `release`. */
function heldResponse(text: string) {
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

describe("ACP session cursors", () => {
	it.each([{ messageId: undefined }, { messageId: "client-id" }])(
		"sends the cursor of a prompt once, while its turn runs (message ID $messageId)",
		async ({ messageId }) => {
			const world = await createWorld();
			const held = heldResponse("answer");
			const host = await world.open({ responses: [held.handler] });
			const answer = host.prompt("question", messageId);
			await held.started();
			await host.cursorsSent(1);
			const row = host.session.sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			expect(host.updates.filter(update => update.sessionUpdate === "cursor_update")).toEqual([
				{ sessionUpdate: "cursor_update", cursorId: `before:${row?.id}`, capabilities: { rewind: {} } },
			]);
			held.release();
			await answer;
			expect(host.cursors()).toHaveLength(1);
		},
	);

	it("gives each message that started a turn its cursor again after a load, and a steered one or the agent's own none", async () => {
		const world = await createWorld();
		const held = heldResponse("first answer");
		const host = await world.open({
			agentTurns: true,
			responses: [
				held.handler,
				{ content: ["steered answer"] },
				{ content: ["job answer"] },
				{ content: ["second answer"] },
			],
		});
		const answer = host.prompt("first question");
		await held.started();
		await host.steer("steered words");
		held.release();
		await answer;
		host.jobs.register("bash", "job", async () => "job result", { ownerId: OWNER });
		await host.jobs.drainDeliveries({ timeoutMs: WAIT_MS });
		await host.session.waitForIdle();
		expect(host.lastRequest()).toContain("job result");
		await host.prompt("second question");
		const live = host.cursors();
		expect(live).toHaveLength(2);
		await host.agent.dispose();

		const loaded = await world.load(host.sessionId, { responses: [{ content: ["third answer"] }] });
		expect(loaded.cursors()).toEqual(live);
		expect(loaded.messagesAndCursors()).toEqual([
			"first question",
			'before user_message "first question"',
			"steered words",
			expect.stringContaining("Background job"),
			"second question",
			'before user_message "second question"',
		]);

		// The cursor of a load takes the message back as the live one does.
		expect(await loaded.rewind(live[1])).toEqual({ rewound: true });
		await loaded.prompt("third question");
		expect(loaded.lastRequest()).toContain("steered words");
		expect(loaded.lastRequest()).not.toContain("second question");
	});

	it("sends none to a client that did not ask, live or after a load", async () => {
		const world = await createWorld();
		const counts: Record<string, number[]> = {};
		for (const cursors of [true, false]) {
			const host = await world.open({ cursors, responses: [{ content: ["answer"] }] });
			await host.prompt("question");
			await host.agent.dispose();
			const loaded = await world.load(host.sessionId, { cursors });
			expect(loaded.messagesAndCursors()[0]).toBe("question");
			counts[cursors ? "asked" : "did not ask"] = [host.cursors().length, loaded.cursors().length];
		}
		expect(counts).toEqual({ asked: [1, 1], "did not ask": [0, 0] });
	});

	it("gives a skill command its cursor, and takes the skill's text back with it", async () => {
		const world = await createWorld();
		const baseDir = path.join(world.cwd, "skills", "sample");
		const filePath = path.join(baseDir, "SKILL.md");
		await fs.mkdir(baseDir, { recursive: true });
		await Bun.write(filePath, "---\ndescription: sample\n---\nSAMPLE SKILL TEXT\n");
		const host = await world.open({
			skills: [{ name: "sample", description: "sample", filePath, baseDir, source: "test" }],
			responses: [{ content: ["skill answer"] }, { content: ["next answer"] }],
		});
		await host.prompt("/skill:sample extra words");
		expect(host.lastRequest()).toContain("SAMPLE SKILL TEXT");
		expect(host.cursors()).toHaveLength(1);
		expect(await host.rewind(host.cursors()[0])).toEqual({ rewound: true });
		await host.prompt("next question");
		expect(host.lastRequest()).not.toContain("SAMPLE SKILL TEXT");
	});
});

describe("ACP _session/rewind", () => {
	const THREE_ANSWERS = [{ content: ["first answer"] }, { content: ["second answer"] }, { content: ["third answer"] }];

	it("takes the message and all after it out of what the model reads next", async () => {
		const world = await createWorld();
		const host = await world.open({ responses: [...THREE_ANSWERS, { content: ["new answer"] }] });
		for (const text of ["first question", "second question", "third question"]) await host.prompt(text);
		expect(await host.rewind(host.cursors()[1])).toEqual({ rewound: true });
		await host.prompt("new question");
		const request = host.lastRequest();
		for (const kept of ["first question", "first answer", "new question"]) expect(request).toContain(kept);
		for (const gone of ["second", "third"]) expect(request).not.toContain(gone);
	});

	it("takes the first message back, and runs a prompt that came during the move on what is left", async () => {
		const world = await createWorld();
		const host = await world.open({ responses: [{ content: ["first answer"] }, { content: ["new answer"] }] });
		await host.prompt("first question");
		const moved = host.rewind(host.cursors()[0]);
		const answer = host.prompt("new question");
		expect(await moved).toEqual({ rewound: true });
		await answer;
		expect(host.lastRequest()).toContain("new question");
		expect(host.lastRequest()).not.toContain("first");
	});

	it("has saved the shorter conversation in the session's file when it answers", async () => {
		const world = await createWorld();
		const host = await world.open({ responses: THREE_ANSWERS });
		for (const text of ["first question", "second question", "third question"]) await host.prompt(text);
		const file = host.session.sessionManager.getSessionFile()!;
		expect(await host.rewind(host.cursors()[1])).toEqual({ rewound: true });
		// What a process killed here leaves: nothing that the agent writes from now on reaches the next one.
		const left = readFileSync(file);
		await host.agent.dispose();
		writeFileSync(file, left);

		const loaded = await world.load(host.sessionId);
		expect(loaded.messagesAndCursors()).toEqual(["first question", 'before user_message "first question"']);
	});

	it("has saved the shorter conversation in a shared database when it answers", async () => {
		const world = await createWorld();
		const db = await openLeaseDb("sqlite", "sqlite");
		cleanups.push(() => db[Symbol.asyncDispose]());
		let alive: Promise<void> = Promise.resolve();
		const gated = async <T>(statement: () => Promise<T>): Promise<T> => {
			// A statement that nobody waits for is behind an answer that is ready.
			await nextTask();
			await alive;
			return await statement();
		};
		const storage = await db.open({
			claims: false,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => gated(() => client.unsafe(query, values)),
				transaction: callback => gated(() => client.transaction(callback)),
			}),
		});
		const previous = defaultSessionStorage();
		cleanups.push(() => setDefaultSessionStorage(previous));
		setDefaultSessionStorage(storage);
		const host = await world.open({ responses: THREE_ANSWERS });
		for (const text of ["first question", "second question", "third question"]) await host.prompt(text);
		expect(await host.rewind(host.cursors()[1])).toEqual({ rewound: true });
		// The process is killed here: no statement that did not run yet reaches the database before the next one loads.
		const ended = Promise.withResolvers<void>();
		alive = ended.promise;
		cleanups.push(() => ended.resolve());

		setDefaultSessionStorage(await db.open({ claims: false }));
		const loaded = await world.load(host.sessionId);
		expect(loaded.messagesAndCursors()).toEqual(["first question", 'before user_message "first question"']);
	});

	it("refuses while a turn runs or starts, and changes nothing", async () => {
		const world = await createWorld();
		const held = heldResponse("second answer");
		const host = await world.open({
			responses: [{ content: ["first answer"] }, held.handler, { content: ["third answer"] }],
		});
		await host.prompt("first question");
		const [first] = host.cursors();
		const second = host.prompt("second question");
		// The prompt has not reached the model.
		expect(await host.rewind(first)).toEqual({ rewound: false, reason: "busy" });
		await held.started();
		expect(await host.rewind(first)).toEqual({ rewound: false, reason: "busy" });
		held.release();
		await second;
		await host.prompt("third question");
		for (const kept of ["first question", "second question"]) expect(host.lastRequest()).toContain(kept);
	});

	it.each(["job", "subagent"])("refuses while a background %s of the agent runs", async kind => {
		const world = await createWorld();
		const host = await world.open({ responses: [{ content: ["first answer"] }, { content: ["second answer"] }] });
		await host.prompt("first question");
		// The work of another agent does not stand in the way.
		const others = Promise.withResolvers<string>();
		host.jobs.register("bash", "other", () => others.promise, { ownerId: "other" });
		host.registry.register({
			id: "Other",
			displayName: "Other",
			kind: "sub",
			parentId: "other",
			session: null,
			status: "running",
			runsElsewhere: true,
		});
		const work = Promise.withResolvers<string>();
		if (kind === "job") host.jobs.register("bash", "job", () => work.promise, { ownerId: OWNER });
		else {
			host.registry.register({
				id: "Sub",
				displayName: "Sub",
				kind: "sub",
				parentId: OWNER,
				session: null,
				status: "running",
				runsElsewhere: true,
			});
		}
		const [first] = host.cursors();
		expect(await host.rewind(first)).toEqual({ rewound: false, reason: "backgroundWork" });
		work.resolve("job result");
		host.registry.unregister("Sub");
		await host.jobs.drainDeliveries({ timeoutMs: WAIT_MS, filter: { ownerId: OWNER } });
		await host.session.waitForIdle();
		expect(await host.rewind(first)).toEqual({ rewound: true });
		others.resolve("other result");
	});

	it("takes a message back right behind the answer to its cancel, while the run still unwinds", async () => {
		const world = await createWorld();
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		let requests = 0;
		const host = await world.open({
			// A call of a tool that the session lacks, so that the turn has a second request to prepare.
			responses: [{ content: [{ type: "toolCall", name: "missing", arguments: {} }] }, { content: ["new answer"] }],
			prepare: async () => {
				if (++requests !== 2) return;
				preparing.resolve();
				await prepared.promise;
			},
		});
		const answer = host.prompt("first question");
		await withTimeout(preparing.promise, WAIT_MS, "The turn never prepared its second request");
		await host.cursorsSent(1);
		const stopped = host.agent.cancel({ sessionId: host.sessionId });
		expect((await answer).stopReason).toBe("cancelled");
		const moved = host.rewind(host.cursors()[0]);
		// An answer that did not wait for the run would be here by now.
		await nextTask();
		prepared.resolve();
		expect(await moved).toEqual({ rewound: true });
		await stopped;
		await host.prompt("new question");
		expect(host.lastRequest()).not.toContain("first question");
	});

	it("answers a cursor it cannot go back to with invalid params", async () => {
		const world = await createWorld();
		const host = await world.open({ responses: THREE_ANSWERS });
		for (const text of ["first question", "second question"]) await host.prompt(text);
		const [first, second] = host.cursors();
		const reply = host.session.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "assistant");
		const code = (cursorId: string) =>
			host.rewind(cursorId).then(
				() => "answered",
				(error: { code?: number }) => error.code,
			);
		expect(await code("before:unknown")).toBe(-32602);
		expect(await code(first.replace("before:", "after:"))).toBe(-32602);
		expect(await code(`before:${reply?.id}`)).toBe(-32602);
		expect(await host.rewind(second)).toEqual({ rewound: true });
		// Its message has left the conversation.
		expect(await code(second)).toBe(-32602);
		await host.prompt("third question");
		expect(host.lastRequest()).toContain("first question");
	});

	it("drops a steer that a stop left waiting, and keeps what a peer sent", async () => {
		const world = await createWorld();
		const held = heldResponse("never sent");
		const host = await world.open({ responses: [held.handler, { content: ["new answer"] }] });
		const answer = host.prompt("first question");
		await held.started();
		await host.steer("STEERED WORDS");
		await host.session.deliverIrcMessage({ id: "1", from: "Peer", to: OWNER, body: "PEER WORDS", ts: Date.now() });
		await host.agent.cancel({ sessionId: host.sessionId });
		held.release();
		expect((await answer).stopReason).toBe("cancelled");
		expect(await host.rewind(host.cursors()[0])).toEqual({ rewound: true });
		await host.prompt("new question");
		await host.session.waitForIdle();
		const requests = JSON.stringify(host.mock.calls.slice(1).map(call => call.context.messages));
		expect(requests).toContain("PEER WORDS");
		expect(requests).not.toContain("STEERED WORDS");
		expect(requests).not.toContain("first question");
	});

	it("takes along a steer of an earlier, stopped turn that went to the model with the message", async () => {
		const world = await createWorld();
		const held = heldResponse("never sent");
		const host = await world.open({
			responses: [held.handler, { content: ["second answer"] }, { content: ["third answer"] }],
		});
		const answer = host.prompt("first question");
		await held.started();
		await host.steer("STEERED WORDS");
		await host.agent.cancel({ sessionId: host.sessionId });
		held.release();
		await answer;
		await host.prompt("second question");
		expect(host.lastRequest()).toContain("STEERED WORDS");
		expect(await host.rewind(host.cursors()[1])).toEqual({ rewound: true });
		await host.prompt("third question");
		expect(host.lastRequest()).toContain("first question");
		for (const gone of ["second question", "STEERED WORDS"]) expect(host.lastRequest()).not.toContain(gone);
	});

	it.each([
		{ takenBack: "the message that no request held yet", cursor: 1, copies: 1 },
		{ takenBack: "the message of the turn it was sent to", cursor: 0, copies: 0 },
	])("gives the next prompt $copies copies of a steer that still waits when $takenBack is taken back", async row => {
		const world = await createWorld();
		const held = heldResponse("never sent");
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		let prepare = async (): Promise<void> => {};
		const host = await world.open({
			responses: [held.handler, { content: ["third answer"] }],
			prepare: () => prepare(),
		});
		const first = host.prompt("first question");
		await held.started();
		await host.steer("STEERED WORDS");
		await host.agent.cancel({ sessionId: host.sessionId });
		held.release();
		await first;
		prepare = async () => {
			preparing.resolve();
			await prepared.promise;
		};
		const second = host.prompt("second question");
		await withTimeout(preparing.promise, WAIT_MS, "The second turn never prepared its request");
		const stopped = host.agent.cancel({ sessionId: host.sessionId });
		prepared.resolve();
		expect((await second).stopReason).toBe("cancelled");
		// The answer came after the cursor, although the message was saved only as the run unwound.
		expect(host.cursors()).toHaveLength(2);
		await stopped;
		expect(await host.rewind(host.cursors()[row.cursor])).toEqual({ rewound: true });
		await host.session.waitForIdle();
		expect(host.mock.calls).toHaveLength(1);
		await host.prompt("third question");
		expect(host.lastRequest().split("STEERED WORDS").length - 1).toBe(row.copies);
		expect(host.lastRequest()).not.toContain("second question");
	});

	it("keeps a steer that a run without a model request saved behind the message that goes", async () => {
		const world = await createWorld();
		const held = heldResponse("never sent");
		let prepare = async (): Promise<void> => {};
		const host = await world.open({
			responses: [held.handler, { content: ["third answer"] }],
			prepare: () => prepare(),
		});
		const first = host.prompt("first question");
		await held.started();
		await host.steer("STEERED WORDS");
		await host.agent.cancel({ sessionId: host.sessionId });
		held.release();
		await first;
		prepare = async () => {
			throw new Error("no request can be built");
		};
		await host.prompt("second question").catch(() => {});
		await host.session.waitForIdle();
		expect(host.mock.calls).toHaveLength(1);
		prepare = async () => {};
		expect(await host.rewind(host.cursors()[1])).toEqual({ rewound: true });
		await host.prompt("third question");
		expect(host.lastRequest().split("STEERED WORDS").length - 1).toBe(1);
		expect(host.lastRequest()).not.toContain("second question");
	});

	it("keeps the reports that no model read, and lets a job's result leave with the call that started the job", async () => {
		const world = await createWorld();
		const host = await world.open({ responses: THREE_ANSWERS });
		await host.prompt("first question");
		await host.prompt("second question");
		host.session.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-2",
			toolName: "bash",
			content: [{ type: "text", text: "Started." }],
			details: { async: { state: "running", jobId: "job-of-the-message", type: "bash" } },
			isError: false,
			timestamp: Date.now(),
		});
		// As a report that comes in at rest is saved: without the mark of a run's input.
		for (const [customType, content, jobId] of [
			["async-result", "REPORT OF AN EARLIER JOB", "earlier-job"],
			["async-result", "REPORT OF THE MESSAGE'S JOB", "job-of-the-message"],
			["a-plugin-message", "WORDS OF A PLUGIN", undefined],
		] as const) {
			const details = jobId ? { jobs: [{ jobId }] } : undefined;
			host.session.sessionManager.appendCustomMessageEntry(customType, content, true, details);
		}
		expect(await host.rewind(host.cursors()[1])).toEqual({ rewound: true });
		await host.prompt("third question");
		for (const kept of ["REPORT OF AN EARLIER JOB", "WORDS OF A PLUGIN"]) expect(host.lastRequest()).toContain(kept);
		expect(host.lastRequest()).toContain("first answer");
		for (const gone of ["second question", "REPORT OF THE MESSAGE'S JOB"]) {
			expect(host.lastRequest()).not.toContain(gone);
		}
	});

	it("keeps a peer's message that a stopped request held before a model read it", async () => {
		const world = await createWorld();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const call: MockHandler = async () => {
			started.resolve();
			await release.promise;
			// A call of a tool that the session lacks, so that the turn has a second request.
			return { content: [{ type: "toolCall", name: "missing", arguments: {} }] };
		};
		const held = heldResponse("never sent");
		const host = await world.open({ responses: [call, held.handler, { content: ["new answer"] }], agentTurns: true });
		const answer = host.prompt("first question");
		await withTimeout(started.promise, WAIT_MS, "The turn never asked the model");
		await host.session.sendCustomMessage(
			{ customType: "envoy-message", content: "WORDS OF A PEER", display: true },
			{ deliverAs: "aside", triggerTurn: true },
		);
		release.resolve();
		await held.started();
		expect(host.lastRequest()).toContain("WORDS OF A PEER");
		await host.agent.cancel({ sessionId: host.sessionId });
		held.release();
		expect((await answer).stopReason).toBe("cancelled");
		await host.session.waitForIdle();
		expect(await host.rewind(host.cursors()[0])).toEqual({ rewound: true });
		await host.prompt("new question");
		expect(host.lastRequest()).toContain("WORDS OF A PEER");
		expect(host.lastRequest()).not.toContain("first question");
	});

	it("puts the todo list back to that of the shorter conversation", async () => {
		const world = await createWorld();
		const host = await world.open({ responses: THREE_ANSWERS });
		const phases = (content: string) => [{ name: "Work", tasks: [{ content, status: "pending" as const }] }];
		await host.prompt("first question");
		host.session.commitTodoPhases(phases("first task"));
		await host.prompt("second question");
		host.session.commitTodoPhases(phases("second task"));
		expect(await host.rewind(host.cursors()[1])).toEqual({ rewound: true });
		expect(host.session.getTodoPhases()).toEqual(phases("first task"));
	});
});
