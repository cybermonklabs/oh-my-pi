/**
 * Turns the agent starts itself, for an ACP client that asks for them in `initialize`
 * (`clientCapabilities._meta.omp.agentTurns`): they run at once, stream between `_omp/turn/start` and
 * `_omp/turn/end`, and take the client's steering. Driven through a real `AgentSession`, because which
 * run a prompt, a plugin message or a finished job becomes is decided there.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ACP_BOOTSTRAP_RACE_GUARD_MS, AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type {
	AgentSideConnection,
	PromptResponse,
	RequestError,
	SessionNotification,
	SessionUpdate,
} from "@oh-my-pi/pi-utils/acp";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const AGENT_TURNS = { agentTurns: true };
const OWNER = "owner";
const WAIT_MS = 15_000;
// Longer than every wait above, so a missing report fails with its own message.
setDefaultTimeout(60_000);

/** One notification the client received, in wire order: a session update, or an extension's params. */
interface Sent {
	method: string;
	params: Record<string, unknown>;
	update?: SessionUpdate;
}

interface Harness {
	agent: AcpAgent;
	session: AgentSession;
	sessionId: string;
	jobs: AsyncJobManager;
	mock: MockModel;
	sent: Sent[];
	/** What the client had been sent when `session/new` was answered. */
	sentBeforeKnown: Sent[];
	/** Sends a plugin message that asks for a turn. */
	card(content: string, deliverAs?: "aside" | "steer" | "nextTurn"): void;
	/** Starts a background job of this agent that ends with `result`. */
	startJob(result: string | Promise<string>): void;
	/** Starts a background shell command of this agent, in the session's directory. */
	startShell(command: string, timeout: number): Promise<void>;
	/** Runs a shell command of this agent that leaves a job running, and resolves to the job's end. */
	leaveRunning(command: string, timeout?: number): Promise<{ ended: Promise<void> }>;
	/** The turn reports among {@link sent}. */
	reports(): Sent[];
	/** `start` / `end` per turn report, in wire order. */
	reportKinds(): string[];
	/** Assistant text the client has been sent. */
	text(): string;
	/** Index in {@link sent} of the first session update of `kind`. */
	indexOf(kind: SessionUpdate["sessionUpdate"]): number;
	/** Resolves once `count` turn ends were sent. */
	turnEnds(count: number): Promise<void>;
	/** Resolves once `count` turn starts were sent. */
	turnStarts(count: number): Promise<void>;
	/** Resolves once the session is idle and no job delivery is pending. */
	settled(): Promise<void>;
	prompt(text: string): Promise<PromptResponse>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AsyncJobManager.resetForTests();
});

async function openSession(options: {
	omp?: Record<string, unknown>;
	responses?: MockHandler[];
	streamFn?: AgentOptions["streamFn"];
	/** A plugin of the session; `session` returns the session once ACP has created it. */
	extension?: (pi: ExtensionAPI, session: () => AgentSession) => void;
	/** Holds back each notification until it resolves. */
	gate?: (sent: Sent) => Promise<void> | void;
	/** How long the job manager keeps the row of a job that ended. */
	jobRetentionMs?: number;
	/** The client may not know the session until this resolves, in place of the time the agent allows for it. */
	unknownUntil?: Promise<unknown>;
}): Promise<Harness> {
	const temp = await TempDir.create("@acp-agent-turns-");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const jobs = new AsyncJobManager({ retentionMs: options.jobRetentionMs });
	AsyncJobManager.setInstance(jobs);
	const mock = createMockModel({ responses: options.responses ?? [] });
	const sessionManager = SessionManager.inMemory(temp.path());
	const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
	const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
	const runtime = new ExtensionRuntime();
	let created: AgentSession | undefined;
	const currentSession = (): AgentSession => {
		if (!created) throw new Error("ACP has not created the session yet");
		return created;
	};
	const loaded = Promise.withResolvers<ExtensionAPI>();
	const extension = await loadExtensionFromFactory(
		api => {
			options.extension?.(api, currentSession);
			loaded.resolve(api);
		},
		temp.path(),
		new EventBus(),
		runtime,
		"turns-test-extension",
	);
	const pi = await loaded.promise;
	const tools: ToolSession = {
		cwd: temp.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => sessionManager.getSessionId(),
		getSessionSpawns: () => "*",
		getAgentId: () => OWNER,
		asyncJobManager: jobs,
		settings,
	};
	let toolSession = tools;
	const createSession: ConstructorParameters<typeof AcpAgent>[1] = async (_cwd, factoryOptions) => {
		toolSession = { ...tools, hostTakesAgentTurns: factoryOptions?.agentTurns };
		created = new AgentSession({
			evalToolSession: toolSession,
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
					systemPrompt: ["Test"],
					tools: [],
				},
				convertToLlm,
				streamFn: options.streamFn ?? mock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry,
			agentId: OWNER,
			asyncJobManager: jobs,
			extensionRunner: new ExtensionRunner([extension], runtime, temp.path(), sessionManager, modelRegistry),
		});
		return created;
	};

	const sent: Sent[] = [];
	const waiters: Array<() => void> = [];
	const deliver = async (entry: Sent): Promise<void> => {
		if (options.gate) await options.gate(entry);
		sent.push(entry);
		for (const wake of waiters.splice(0)) wake();
	};
	const sentUntil = (done: () => boolean, failure: string): Promise<void> =>
		withTimeout(
			(async () => {
				while (!done()) {
					const next = Promise.withResolvers<void>();
					waiters.push(next.resolve);
					await next.promise;
				}
			})(),
			WAIT_MS,
			failure,
		);
	const connection = {
		sessionUpdate: (notification: SessionNotification) =>
			deliver({ method: "session/update", params: {}, update: notification.update }),
		extNotification: (method: string, params: Record<string, unknown>) => deliver({ method, params }),
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const agent = new AcpAgent(connection, createSession);
	cleanups.push(
		() => temp.remove(),
		() => authStorage.close(),
		() => agent.dispose(),
	);
	await agent.initialize({
		protocolVersion: 1,
		clientCapabilities: options.omp ? { _meta: { omp: options.omp } } : {},
	});
	let sentBeforeKnown: Sent[] | undefined;
	const { unknownUntil } = options;
	const setTimer = globalThis.setTimeout;
	const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
		if (!unknownUntil || ms !== ACP_BOOTSTRAP_RACE_GUARD_MS) return setTimer(run, ms);
		void unknownUntil.then(() => {
			sentBeforeKnown = [...sent];
			run();
		});
		return setTimer(() => {}, 0);
	}) as typeof setTimeout);
	const { sessionId } = await agent
		.newSession({ cwd: temp.path(), mcpServers: [] })
		.finally(() => timers.mockRestore());
	const session = currentSession();
	// The bootstrap updates end the window in which the client may not know the session yet.
	await sentUntil(
		() => sent.some(entry => entry.update?.sessionUpdate === "available_commands_update"),
		"The client never got the bootstrap updates",
	);

	const reports = () => sent.filter(entry => entry.method.startsWith("_omp/turn/"));
	const reportKinds = () => reports().map(entry => entry.method.replace("_omp/turn/", ""));
	return {
		agent,
		session,
		sessionId,
		jobs,
		mock,
		sent,
		sentBeforeKnown: sentBeforeKnown ?? [],
		card: (content, deliverAs = "steer") =>
			pi.sendMessage({ customType: "card", content, display: true }, { deliverAs, triggerTurn: true }),
		startJob: result => {
			jobs.register("bash", "job", async () => await result, { ownerId: OWNER });
		},
		startShell: async (command, timeout) => {
			const started = await new BashTool(toolSession).execute("shell", { command, async: true, timeout });
			expect(started.details?.async?.jobId).toBeDefined();
		},
		leaveRunning: async (command, timeout) => {
			const left = await new BashTool(toolSession).execute("shell", { command, timeout });
			const job = jobs.getJob(left.details?.backgroundJobs?.[0]?.id ?? "");
			if (!job) throw new Error(`"${command}" left no job running`);
			return { ended: withTimeout(job.promise, WAIT_MS, `The job of "${command}" never ended`) };
		},
		reports,
		reportKinds,
		text: () =>
			sent
				.map(({ update }) =>
					update?.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
						? update.content.text
						: "",
				)
				.join(""),
		indexOf: kind => sent.findIndex(entry => entry.update?.sessionUpdate === kind),
		turnEnds: count =>
			sentUntil(
				() => reportKinds().filter(kind => kind === "end").length >= count,
				`The client never got ${count} _omp/turn/end`,
			),
		turnStarts: count =>
			sentUntil(
				() => reportKinds().filter(kind => kind === "start").length >= count,
				`The client never got ${count} _omp/turn/start`,
			),
		settled: async () => {
			await session.waitForIdle();
			await jobs.drainDeliveries({ timeoutMs: WAIT_MS });
			await session.waitForIdle();
		},
		prompt: text =>
			withTimeout(
				agent.prompt({ sessionId, prompt: [{ type: "text", text }] }),
				WAIT_MS,
				`session/prompt "${text}" was never answered`,
			),
	};
}

/** A model call that fails the way a provider's catch block reports it. */
function providerFailure(errorMessage: string, errorStatus: number): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const error: AssistantMessage = {
		...createAssistantMessage(""),
		model: "claude-sonnet-4-5",
		content: [],
		stopReason: "error",
		errorMessage,
		errorStatus,
	};
	queueMicrotask(() => stream.push({ type: "error", reason: "error", error }));
	return stream;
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

describe("ACP agentTurns capability", () => {
	const initialize = (clientCapabilities: Record<string, unknown>) =>
		new AcpAgent({ signal: new AbortController().signal } as unknown as AgentSideConnection, async () => {
			throw new Error("initialize opens no session");
		}).initialize({ protocolVersion: 1, clientCapabilities });

	it("grants agentTurns to a client that asks, and answers _meta.omp only to a client that sent it", async () => {
		// A client gates its own turn handling on the answer: an unknown or non-boolean flag echoed back
		// would promise something the agent does not do.
		const always = { steering: { supported: true }, "dev.theorem.legion/messageId": true };
		const asked = await initialize({ _meta: { omp: { agentTurns: true, unknownFlag: true } } });
		expect(asked._meta).toEqual({ ...always, omp: { agentTurns: true } });
		const calls = await initialize({ _meta: { omp: { agentTurns: true, agentMessageCalls: true } } });
		expect(calls._meta).toEqual({ ...always, omp: { agentTurns: true, agentMessageCalls: true } });
		const malformed = await initialize({ _meta: { omp: { agentTurns: "yes", agentMessageCalls: "yes" } } });
		expect(malformed._meta).toEqual({ ...always, omp: { agentTurns: false } });
		const silent = await initialize({});
		expect(silent._meta).toEqual(always);
	});
});

describe("ACP turns the agent starts", () => {
	it("waits out a turn the agent starts while a prompt waits for the plan mode's model", async () => {
		const switching = Promise.withResolvers<void>();
		const switched = Promise.withResolvers<void>();
		const ownRun = heldResponse("OWN");
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [ownRun.handler, { content: ["ANSWER"] }],
		});
		const { session } = harness;
		cfgPlanEnabled.set(session.settings, true);
		session.settings.setModelRole("plan", "anthropic/claude-haiku-4-5");
		const resolved = spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
			model: getBundledModel("anthropic", "claude-haiku-4-5")!,
			thinkingLevel: "off",
			explicitThinkingLevel: false,
			warning: undefined,
		});
		const setModel = spyOn(session, "setModelTemporary").mockImplementation(async () => {
			switching.resolve();
			await switched.promise;
		});
		cleanups.push(
			() => resolved.mockRestore(),
			() => setModel.mockRestore(),
		);
		const mode = harness.agent.setSessionMode({ sessionId: harness.sessionId, modeId: "plan" });
		await withTimeout(switching.promise, WAIT_MS, "Plan mode never switched the model");

		const answer = harness.prompt("CLIENT PROMPT");
		harness.card("CARD");
		await ownRun.started();
		await harness.turnStarts(1);
		switched.resolve();
		await mode;
		// The prompt can go on now: it must find the agent's turn.
		await Bun.sleep(20);
		ownRun.release();

		expect((await answer).stopReason).toBe("end_turn");
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.text()).toBe("OWNANSWER");
		expect(harness.sent.findIndex(entry => entry.method === "_omp/turn/end")).toBeLessThan(
			harness.sent.findLastIndex(entry => entry.update?.sessionUpdate === "agent_message_chunk"),
		);
	});

	it.each([
		{ timeout: 0, owed: false },
		{ timeout: 30, owed: true },
	])(
		"says moreWorkOwed $owed while a shell command with timeout $timeout runs, and starts a turn at its end",
		async ({ timeout, owed }) => {
			const harness = await openSession({
				omp: AGENT_TURNS,
				responses: [{ content: ["WAITING"] }, { content: ["DONE"] }],
			});
			const go = path.join(harness.session.sessionManager.getCwd(), "go");
			await harness.startShell("while [ ! -e go ]; do sleep 0.02; done; printf JOBDONE", timeout);
			harness.card("CARD");
			await harness.turnEnds(1);
			expect(harness.reports()[1].params.moreWorkOwed).toBe(owed);

			await Bun.write(go, "");
			await harness.turnEnds(2);
			await harness.settled();
			expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
			expect(harness.reports()[3].params.moreWorkOwed).toBe(false);
			expect(JSON.stringify(harness.mock.calls[1]?.context.messages)).toContain("JOBDONE");
		},
	);

	it("runs the turn a finished background job starts only for a client that asked, between a start and an end", async () => {
		// Without the capability the result waits for the next prompt, as for any ACP client.
		const quiet = await openSession({ responses: [{ content: ["unseen"] }] });
		quiet.startJob("JOBDONE");
		await quiet.settled();
		expect(quiet.mock.calls).toHaveLength(0);
		expect(quiet.reports()).toEqual([]);

		const harness = await openSession({ omp: AGENT_TURNS, responses: [{ content: ["saw the job"] }] });
		harness.startJob("JOBDONE");
		await harness.turnEnds(1);

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const [start, end] = harness.reports();
		expect(start.params).toEqual({
			sessionId: harness.sessionId,
			turnId: expect.any(String),
			cause: "agent",
			detail: "async-result",
		});
		expect(end.params).toEqual({
			sessionId: harness.sessionId,
			turnId: start.params.turnId,
			stopReason: "end_turn",
			moreWorkOwed: false,
		});
		expect(harness.text()).toBe("saw the job");
		expect(JSON.stringify(harness.mock.calls[0]?.context.messages)).toContain("JOBDONE");
		// The answer and the turn's usage come between the start and the end.
		const answer = harness.indexOf("agent_message_chunk");
		const usage = harness.indexOf("usage_update");
		expect(harness.sent.indexOf(start)).toBeLessThan(answer);
		expect(answer).toBeLessThan(usage);
		expect(usage).toBeLessThan(harness.sent.indexOf(end));
	});

	it.each(["aside", "steer", "nextTurn"] as const)(
		"runs and reports a plugin's %s triggerTurn message on an idle session",
		async deliverAs => {
			const harness = await openSession({ omp: AGENT_TURNS, responses: [{ content: ["the answer"] }] });
			harness.card("CARD", deliverAs);
			await harness.turnEnds(1);
			await harness.settled();

			expect(harness.reportKinds()).toEqual(["start", "end"]);
			const [start, end] = harness.reports();
			expect(start.params).toMatchObject({ cause: "agent", detail: "card" });
			expect(end.params).toMatchObject({ turnId: start.params.turnId, stopReason: "end_turn" });
			expect(harness.text()).toBe("the answer");
		},
	);

	it("never interleaves two agent turns when the first one's updates are slow to deliver", async () => {
		// The second start overtaking the first end would pair the wrong start and end.
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["one"] }, { content: ["two"] }],
			gate: async entry => {
				if (!hold || entry.update?.sessionUpdate !== "usage_update") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.card("ONE");
		await withTimeout(holding.promise, WAIT_MS, "The first turn never sent its usage");
		harness.card("TWO");
		await harness.settled();
		release.resolve();
		await harness.turnEnds(2);

		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		const ids = harness.reports().map(entry => entry.params.turnId);
		expect(ids[0]).toBe(ids[1]);
		expect(ids[2]).toBe(ids[3]);
		expect(ids[0]).not.toBe(ids[2]);
		expect(harness.text()).toBe("onetwo");
		const secondAnswer = harness.sent.findIndex(
			entry => entry.update?.sessionUpdate === "agent_message_chunk" && JSON.stringify(entry.update).includes("two"),
		);
		expect(harness.sent.indexOf(harness.reports()[1])).toBeLessThan(secondAnswer);
	});

	it("holds a turn a plugin starts from session_start until the client can know the session", async () => {
		// An update for a session ID the client has not been given yet is dropped.
		const held = heldResponse("early answer");
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [held.handler],
			unknownUntil: held.started(),
			extension: pi => {
				pi.on("session_start", () => {
					pi.sendMessage({ customType: "card", content: "EARLY", display: true }, { triggerTurn: true });
				});
			},
		});
		expect(harness.sentBeforeKnown).toEqual([]);
		held.release();
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.text()).toBe("early answer");
	});

	it("says more work is owed when an agent turn ends with a background job still running", async () => {
		// Read as a plain end, the client counts the work done while the job still runs.
		const job = Promise.withResolvers<string>();
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["started it"] }, { content: ["saw the job"] }],
		});
		harness.startJob(job.promise);
		harness.card("CARD");
		await harness.turnEnds(1);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "end_turn", moreWorkOwed: true });

		job.resolve("JOBDONE");
		await harness.turnEnds(2);
		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		expect(harness.reports()[2].params).toMatchObject({ cause: "agent", detail: "async-result" });
		expect(harness.reports()[3].params).toMatchObject({ stopReason: "end_turn", moreWorkOwed: false });
		expect(harness.text()).toBe("started itsaw the job");
	});

	it("streams the turn a job starts while the previous agent turn is closing, as that turn runs", async () => {
		// Held until it is over, the second turn would show the client nothing for as long as it runs.
		const job = Promise.withResolvers<string>();
		const second = heldResponse("saw the job");
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["started it"] }, second.handler],
			gate: async entry => {
				if (!hold || entry.update?.sessionUpdate !== "usage_update") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.startJob(job.promise);
		harness.card("CARD");
		await withTimeout(holding.promise, WAIT_MS, "The first turn never sent its usage");
		job.resolve("JOBDONE");
		await second.started();
		release.resolve();
		await harness.turnStarts(2);
		expect(harness.reportKinds()).toEqual(["start", "end", "start"]);
		second.release();
		await harness.turnEnds(2);
		expect(harness.reports()[3].params).toMatchObject({ stopReason: "end_turn", moreWorkOwed: false });
	});

	it("answers a client prompt whose model is done while its background job runs, then runs the job's turn", async () => {
		// Held open until the job ends, the prompt would keep the client from sending anything else.
		const job = Promise.withResolvers<string>();
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["started it"] }, { content: ["saw the job"] }],
		});
		harness.startJob(job.promise);
		expect((await harness.prompt("start a job")).stopReason).toBe("end_turn");
		// The prompt's answer is its end: a prompted turn gets no report.
		expect(harness.reports()).toEqual([]);

		job.resolve("JOBDONE");
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[0].params).toMatchObject({ cause: "agent", detail: "async-result" });
		expect(harness.text()).toBe("started itsaw the job");
	});

	it("holds a prompt open over the pause for its background job until the model read the result, for a client that did not ask", async () => {
		// No turn of the job's own could carry the result to this client, so the pause must not end the prompt.
		const job = Promise.withResolvers<string>();
		const paused = Promise.withResolvers<void>();
		const harness = await openSession({
			responses: [{ content: ["started it"] }, { content: [", saw the job"] }],
		});
		cleanups.push(
			harness.session.subscribe(event => {
				if (event.type === "agent_pause" && event.awaiting) paused.resolve();
			}),
		);
		harness.startJob(job.promise);
		let answered = false;
		const answer = harness.prompt("start a job").finally(() => {
			answered = true;
		});
		await withTimeout(paused.promise, WAIT_MS, "The run never paused for the job");
		await Bun.sleep(50);
		expect(answered).toBe(false);
		job.resolve("JOBDONE");
		expect((await answer).stopReason).toBe("end_turn");
		expect(harness.text()).toBe("started it, saw the job");
		expect(harness.reports()).toEqual([]);
	});

	it.each([undefined, 0, 60])(
		"runs the turn that the end of a command left running with `&` starts, only for a client that asked (timeout %p)",
		async timeout => {
			const answers = async (omp?: Record<string, unknown>) => {
				const first = heldResponse("left it running");
				const harness = await openSession({ omp, responses: [first.handler, { content: [", saw the job"] }] });
				const prompt = harness.prompt("start a job");
				await first.started();
				// Longer than the success that stays in `proc://` (QUIET_SUCCESS_MS).
				const job = await harness.leaveRunning("(sleep 1.2; printf 'JOB%s' DONE) &", timeout);
				first.release();
				expect((await prompt).stopReason).toBe("end_turn");
				expect(harness.reports()).toEqual([]);
				await job.ended;
				return harness;
			};

			// Without the capability no turn follows the prompt, so nothing can carry the result.
			const quiet = await answers();
			await quiet.settled();
			expect(quiet.mock.calls).toHaveLength(1);

			const harness = await answers(AGENT_TURNS);
			await harness.turnEnds(1);
			await harness.settled();
			expect(harness.reportKinds()).toEqual(["start", "end"]);
			expect(harness.reports()[0].params).toMatchObject({ cause: "agent" });
			expect(harness.text()).toBe("left it running, saw the job");
			expect(harness.mock.calls).toHaveLength(2);
			expect(JSON.stringify(harness.mock.calls[1]?.context.messages).split("JOBDONE")).toHaveLength(2);
		},
	);

	it("answers a prompt that paused for its job and reports the job's run as its own turn when the job ends as the prompt closes", async () => {
		// Folded into the prompt, the job's run would hold the answer back and go unreported.
		const job = Promise.withResolvers<string>();
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["started it"] }, { content: ["saw the job"] }],
			gate: async entry => {
				if (!hold || entry.update?.sessionUpdate !== "usage_update") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.startJob(job.promise);
		const answer = harness.prompt("start a job");
		await withTimeout(holding.promise, WAIT_MS, "The prompt never sent its usage");
		job.resolve("JOBDONE");
		await harness.settled();
		release.resolve();
		expect((await answer).stopReason).toBe("end_turn");
		await harness.turnEnds(1);

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const [start, end] = harness.reports();
		expect(start.params).toMatchObject({ cause: "agent", detail: "async-result" });
		expect(end.params).toMatchObject({ turnId: start.params.turnId, stopReason: "end_turn", moreWorkOwed: false });
		expect(harness.text()).toBe("started itsaw the job");
		const jobAnswer = harness.sent.findIndex(
			entry => entry.update?.sessionUpdate === "agent_message_chunk" && JSON.stringify(entry.update).includes("saw"),
		);
		expect(harness.sent.indexOf(start)).toBeLessThan(jobAnswer);
		expect(jobAnswer).toBeLessThan(harness.sent.indexOf(end));
	});

	it("answers a prompt that pauses for a job while it settles, before the turn that takes the job's result is over", async () => {
		// The prompt's first run is over; a plugin's message starts another one in it, which pauses for a job. The job
		// ends just then, and the next message's turn takes its result over after a short first step: waited for, that
		// turn would hold back the answer and every update of its own.
		const job = Promise.withResolvers<string>();
		const more = heldResponse("more");
		const next = heldResponse(" saw both");
		const settling = Promise.withResolvers<void>();
		const paused = Promise.withResolvers<void>();
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [
				{ content: ["done"] },
				more.handler,
				{ content: ["looking,", { type: "toolCall", name: "missing", arguments: {} }] },
				next.handler,
			],
			gate: async entry => {
				if (!hold || entry.update?.sessionUpdate !== "usage_update") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		const { session } = harness;
		const answer = harness.prompt("go");
		await withTimeout(holding.promise, WAIT_MS, "The prompt never sent its usage");
		harness.card("MORE");
		await more.started();
		harness.startJob(job.promise);
		const waitForIdle = session.waitForIdle.bind(session);
		const idle = spyOn(session, "waitForIdle").mockImplementationOnce(async () => {
			settling.resolve();
			await waitForIdle();
			await paused.promise;
			// The settling prompt has waited out the run that paused: all this comes before it looks again.
			job.resolve("JOBDONE");
			while (!session.yieldQueue.has("async-result")) await Bun.sleep(1);
			harness.card("NEXT");
		});
		cleanups.push(
			session.subscribe(event => {
				if (event.type === "agent_pause" && event.awaiting) paused.resolve();
			}),
			() => idle.mockRestore(),
		);
		release.resolve();
		await withTimeout(settling.promise, WAIT_MS, "The prompt never waited for the session");
		more.release();
		expect((await answer).stopReason).toBe("end_turn");
		await next.started();
		await harness.turnStarts(1);
		expect(harness.reportKinds()).toEqual(["start"]);
		next.release();
		await harness.turnEnds(1);

		expect(JSON.stringify(harness.mock.calls[3]?.context.messages)).toContain("JOBDONE");
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[0].params).toMatchObject({ cause: "agent", detail: "card" });
		expect(harness.text()).toBe("donemorelooking, saw both");
	});

	it("reports a job's run that still streams when the prompt that paused for the job closes as an agent turn", async () => {
		// Taken for the rest of the prompt's own run, it would go out as `cause: "prompt"` with no detail.
		const job = Promise.withResolvers<string>();
		const jobRun = heldResponse("saw the job");
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["started it"] }, jobRun.handler],
			gate: async entry => {
				if (!hold || entry.update?.sessionUpdate !== "usage_update") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.startJob(job.promise);
		const answer = harness.prompt("start a job");
		await withTimeout(holding.promise, WAIT_MS, "The prompt never sent its usage");
		job.resolve("JOBDONE");
		await jobRun.started();
		release.resolve();
		expect((await answer).stopReason).toBe("end_turn");
		jobRun.release();
		await harness.turnEnds(1);

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const [start, end] = harness.reports();
		expect(start.params).toMatchObject({ cause: "agent", detail: "async-result" });
		expect(end.params).toMatchObject({ turnId: start.params.turnId, stopReason: "end_turn", moreWorkOwed: false });
		expect(harness.text()).toBe("started itsaw the job");
	});

	it("makes a client prompt sent during an agent turn wait for that turn's end, then runs it as its own", async () => {
		// Cancelling the agent's turn for it would lose that turn's work.
		const held = heldResponse("agent answer");
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [held.handler, { content: ["prompt answer"] }],
		});
		harness.card("CARD");
		await held.started();
		const prompt = harness.prompt("me too");
		held.release();
		expect((await prompt).stopReason).toBe("end_turn");

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const end = harness.reports()[1];
		expect(end.params).toMatchObject({ stopReason: "end_turn" });
		expect(harness.text()).toBe("agent answerprompt answer");
		const promptAnswer = harness.sent.findIndex(
			entry =>
				entry.update?.sessionUpdate === "agent_message_chunk" && JSON.stringify(entry.update).includes("prompt"),
		);
		expect(harness.sent.indexOf(end)).toBeLessThan(promptAnswer);
	});

	it("makes a client prompt sent while an agent turn's end is on its way wait for it and for the run held behind it", async () => {
		// Let in early, the prompt would take the slot that the held run's updates go to, and they would be lost.
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["one"] }, { content: ["two"] }, { content: ["prompt answer"] }],
			gate: async entry => {
				if (!hold || entry.method !== "_omp/turn/end") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.card("ONE");
		await withTimeout(holding.promise, WAIT_MS, "The first turn never sent its end");
		harness.card("TWO");
		await harness.settled();
		const prompt = harness.prompt("me too");
		release.resolve();
		expect((await prompt).stopReason).toBe("end_turn");

		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		expect(harness.text()).toBe("onetwoprompt answer");
		const promptAnswer = harness.sent.findIndex(
			entry =>
				entry.update?.sessionUpdate === "agent_message_chunk" && JSON.stringify(entry.update).includes("prompt"),
		);
		expect(harness.sent.indexOf(harness.reports()[3])).toBeLessThan(promptAnswer);
	});

	it("keeps streaming the run a client's command started after the command is answered", async () => {
		const held = heldResponse("the command's work");
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [held.handler],
			extension: pi => {
				pi.registerCommand("kick", {
					description: "Starts a turn",
					handler: async () => {
						pi.sendMessage({ customType: "card", content: "KICK", display: true }, { triggerTurn: true });
						await held.started();
					},
				});
			},
		});
		expect((await harness.prompt("/kick")).stopReason).toBe("end_turn");
		held.release();
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[0].params).toMatchObject({ cause: "prompt" });
		expect(harness.text()).toBe("the command's work");
	});

	it("puts the error a prompt would get into the end of an agent turn whose model call failed", async () => {
		const failing = () => providerFailure("Service Unavailable", 503);
		const prompted = await openSession({ streamFn: failing });
		const promptError = await prompted.prompt("go").then(
			() => undefined,
			(error: RequestError) => error,
		);
		expect(promptError?.code).toBe(-32603);

		const harness = await openSession({ omp: AGENT_TURNS, streamFn: failing });
		harness.card("CARD");
		await harness.turnEnds(1);
		expect(harness.reports()[1].params).toMatchObject({
			stopReason: "end_turn",
			moreWorkOwed: false,
			error: { code: promptError?.code, message: promptError?.message, data: promptError?.data },
		});
		expect(harness.reports()[1].params.error).toMatchObject({
			data: { provider: "anthropic", model: "claude-sonnet-4-5", httpStatus: 503 },
		});
	});

	it("puts the stop of a turn that no model may serve into its end and into a prompt's answer while a background job runs", async () => {
		// The running job turns the stopped run's end into a pause. Reported as a plain end, the client would wait
		// for the job, and never learn that no model read the message.
		const job = Promise.withResolvers<string>();
		const harness = await openSession({ omp: AGENT_TURNS });
		harness.startJob(job.promise);
		const route = "anthropic/claude-sonnet-4-5";
		const retryAtMs = Date.now() + 60 * 60_000;
		harness.session.modelRegistry.suppressSelector(route, retryAtMs, { cause: "usage limit" });
		const stop = { code: -32603, data: { code: "model_cooldown", retryable: true, route, retryAtMs } };

		harness.card("CARD");
		await harness.turnEnds(1);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "end_turn", moreWorkOwed: true, error: stop });
		await expect(harness.prompt("go")).rejects.toMatchObject(stop);
		expect(harness.mock.calls).toHaveLength(0);
	});
});

describe("ACP agent turns that end early", () => {
	it("ends a cancelled agent turn as cancelled", async () => {
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: AGENT_TURNS, responses: [held.handler] });
		harness.card("CARD");
		await held.started();
		await harness.agent.cancel({ sessionId: harness.sessionId });
		held.release();
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "cancelled", moreWorkOwed: false });
	});

	it("reports a run that starts while a cancelled agent turn still closes, so a steer into it lands in a turn the client sees", async () => {
		// Dropped, the run would take the steer, and the client would see neither.
		const first = heldResponse("never sent");
		const second = heldResponse("second answer");
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [
				{ content: ["first words", { type: "toolCall", name: "missing", arguments: {} }] },
				first.handler,
				second.handler,
				{ content: ["steered answer"] },
			],
			gate: async entry => {
				// The cancelled turn's first update is slow: its cancel waits for that accepted delivery.
				if (!hold || entry.update?.sessionUpdate !== "agent_message_chunk") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.agent.setCancelCleanupTimeoutForTesting(WAIT_MS * 2);
		harness.card("ONE");
		await withTimeout(holding.promise, WAIT_MS, "The first turn never sent its first update");
		await first.started();
		await harness.agent.cancel({ sessionId: harness.sessionId });
		first.release();
		harness.card("TWO");
		await second.started();
		expect(
			await harness.agent.extMethod("_session/steering", {
				sessionId: harness.sessionId,
				prompt: [{ type: "text", text: "CHANGE COURSE" }],
			}),
		).toEqual({ outcome: "injected", queue: "steering" });
		release.resolve();
		second.release();
		await harness.turnEnds(2);

		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		const [, cancelled, start, end] = harness.reports();
		expect(cancelled.params).toMatchObject({ stopReason: "cancelled" });
		expect(start.params).toMatchObject({ cause: "agent", detail: "card" });
		expect(end.params).toMatchObject({ turnId: start.params.turnId, stopReason: "end_turn" });
		expect(JSON.stringify(harness.mock.calls[3]?.context.messages)).toContain("CHANGE COURSE");
		const steered = harness.sent.findIndex(
			entry =>
				entry.update?.sessionUpdate === "agent_message_chunk" && JSON.stringify(entry.update).includes("steered"),
		);
		expect(harness.sent.indexOf(start)).toBeLessThan(steered);
		expect(steered).toBeLessThan(harness.sent.indexOf(end));
	});

	it("reports a run that starts while a cancelled prompt still waits for its last update to be delivered", async () => {
		// The cancelled prompt keeps the turn's place until then. Dropped, the run would answer unseen.
		const first = heldResponse("never sent");
		const second = heldResponse("second answer");
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [
				{ content: ["first words", { type: "toolCall", name: "missing", arguments: {} }] },
				first.handler,
				second.handler,
			],
			gate: async entry => {
				if (!hold || entry.update?.sessionUpdate !== "agent_message_chunk") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.agent.setCancelCleanupTimeoutForTesting(WAIT_MS * 2);
		const answer = harness.prompt("go");
		await withTimeout(holding.promise, WAIT_MS, "The prompt never sent its first update");
		await first.started();
		await harness.agent.cancel({ sessionId: harness.sessionId });
		first.release();
		harness.card("CARD");
		await second.started();
		// The run belongs to no turn the client knows yet.
		expect(harness.reports()).toEqual([]);
		release.resolve();
		expect((await answer).stopReason).toBe("cancelled");
		second.release();
		await harness.turnEnds(1);

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const [start, end] = harness.reports();
		expect(start.params).toMatchObject({ cause: "agent", detail: "card" });
		expect(end.params).toMatchObject({ turnId: start.params.turnId, stopReason: "end_turn" });
		expect(harness.text()).toBe("first wordssecond answer");
	});

	it("ends an agent turn whose session a plugin replaced", async () => {
		// The replaced session's run publishes no end; without one the client counts the agent busy for good.
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: AGENT_TURNS, responses: [held.handler, { content: ["fresh"] }] });
		harness.card("CARD");
		await held.started();
		const replaced = harness.session.newSession();
		held.release();
		await replaced;
		await harness.turnEnds(1);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "cancelled" });

		expect((await harness.prompt("hello")).stopReason).toBe("end_turn");
		expect(harness.reportKinds()).toEqual(["start", "end"]);
	});

	it("ends the turn of a run that a plugin cut off by replacing the session before the client knew it", async () => {
		// Released with no end, the run's turn would stay open, and the client's next prompt would wait for good.
		let current: () => AgentSession;
		let replaced = false;
		const replacement = Promise.withResolvers<unknown>();
		const harness = await openSession({
			omp: AGENT_TURNS,
			unknownUntil: replacement.promise,
			responses: [
				async (_context, streamOptions) => {
					current().newSession().then(replacement.resolve, replacement.reject);
					const signal = streamOptions?.signal;
					if (signal && !signal.aborted) {
						const aborted = Promise.withResolvers<void>();
						signal.addEventListener("abort", () => aborted.resolve(), { once: true });
						await aborted.promise;
					}
					return { content: ["cut off"] };
				},
				{ content: ["hello back"] },
			],
			extension: (pi, session) => {
				current = session;
				pi.on("session_start", () => {
					if (replaced) return;
					replaced = true;
					pi.sendMessage({ customType: "card", content: "EARLY", display: true }, { triggerTurn: true });
				});
			},
		});
		expect(harness.sentBeforeKnown).toEqual([]);
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "cancelled" });
		expect((await harness.prompt("hello")).stopReason).toBe("end_turn");
		expect(harness.text()).toContain("hello back");
	});

	it("keeps one turn through a manual compaction that cuts the agent's run off and resumes it", async () => {
		// The resumed loop is the same run: a second start, or no end, would leave the client's count wrong.
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: AGENT_TURNS, responses: [held.handler, { content: ["resumed"] }] });
		harness.card("CARD");
		await held.started();
		const compacted = harness.session.compact().catch(() => undefined);
		held.release();
		await compacted;
		await harness.turnEnds(1);
		await harness.settled();
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "end_turn", moreWorkOwed: false });
		expect(harness.text()).toBe("resumed");
	});

	it.each([
		["session/close", ({ agent, sessionId }: Harness): Promise<unknown> => agent.closeSession({ sessionId })],
		["the agent's shutdown", ({ agent }: Harness): Promise<unknown> => agent.dispose()],
	])("ends an agent turn that %s cut off", async (_what, stop) => {
		// The session stops publishing before its run is aborted: without an end the client counts the
		// agent busy for good.
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: AGENT_TURNS, responses: [held.handler] });
		harness.card("CARD");
		await held.started();
		const stopped = stop(harness);
		held.release();
		await stopped;
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const [start, end] = harness.reports();
		expect(end.params).toMatchObject({ turnId: start.params.turnId, stopReason: "cancelled" });
	});

	it.each([
		["session/close", ({ agent, sessionId }: Harness): Promise<unknown> => agent.closeSession({ sessionId })],
		["the agent's shutdown", ({ agent }: Harness): Promise<unknown> => agent.dispose()],
	])("reports no turn after %s, also for a run held behind a turn's end on its way", async (_what, stop) => {
		// Reported after the close, the held run would get a start and never an end.
		const second = heldResponse("never sent");
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["one"] }, second.handler],
			gate: async entry => {
				if (!hold || entry.method !== "_omp/turn/end") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.card("ONE");
		await withTimeout(holding.promise, WAIT_MS, "The first turn never sent its end");
		harness.card("TWO");
		await second.started();
		const stopped = stop(harness);
		second.release();
		await stopped;
		release.resolve();
		await harness.turnEnds(1);
		// The held run would be reported a task after the end: a bounded real wait proves it is not.
		await Bun.sleep(50);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
	});
});

describe("ACP stop while messages wait for the model", () => {
	/** Longer than any delay with which a settled session starts a run. */
	const QUIET_MS = 1_000;
	const TEXT = "CHANGE COURSE";

	/** Sends `TEXT` into the run that streams, on one of the ways in which a message can reach it. */
	const send = {
		"a client's message": async (harness: Harness) => {
			expect(
				await harness.agent.extMethod("_session/steering", {
					sessionId: harness.sessionId,
					prompt: [{ type: "text", text: TEXT }],
				}),
			).toEqual({ outcome: "injected", queue: "steering" });
		},
		"a plugin's steering": async (harness: Harness) => harness.card(TEXT, "steer"),
		"a plugin's aside": async (harness: Harness) => harness.card(TEXT, "aside"),
		"a peer's message": async (harness: Harness) => {
			await harness.session.deliverIrcMessage({ id: "peer-1", from: "Peer", to: OWNER, body: TEXT, ts: Date.now() });
		},
	};

	/** How many times each model request held `TEXT`. */
	const copies = (harness: Harness): number[] =>
		harness.mock.calls.map(call => JSON.stringify(call.context.messages).split(TEXT).length - 1);

	// `session/cancel` is the one way in which a client ends a turn, and it says nothing of who asked for that.
	const stops = [
		{ client: "takes agent turns", omp: AGENT_TURNS, turn: "a prompted turn" },
		{ client: "takes agent turns", omp: AGENT_TURNS, turn: "an agent turn" },
		{ client: "takes no agent turns", omp: undefined, turn: "a prompted turn" },
	] as const;
	const waiting = Object.keys(send) as Array<keyof typeof send>;

	it.each(stops.flatMap(stop => waiting.map(waits => ({ ...stop, waits }))))(
		"stays idle after the stop of $turn and gives $waits to the next prompt once, for a client that $client",
		async ({ omp, turn, waits }) => {
			const held = heldResponse("never sent");
			const harness = await openSession({ omp, responses: [held.handler, { content: ["next answer"] }] });
			const answer = turn === "a prompted turn" ? harness.prompt("go") : undefined;
			if (!answer) harness.card("CARD");
			await held.started();
			await send[waits](harness);
			await harness.agent.cancel({ sessionId: harness.sessionId });
			held.release();
			if (answer) expect((await answer).stopReason).toBe("cancelled");
			else await harness.turnEnds(1);
			await harness.settled();
			await Bun.sleep(QUIET_MS);
			expect(copies(harness)).toEqual([0]);

			expect((await harness.prompt("go on")).stopReason).toBe("end_turn");
			await harness.settled();
			await Bun.sleep(QUIET_MS);
			expect(copies(harness)).toEqual([0, 1]);
			expect(harness.reportKinds()).toEqual(answer ? [] : ["start", "end"]);
		},
	);

	it("starts a run for a message that comes after the stop, which takes the one that waited along", async () => {
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: AGENT_TURNS, responses: [held.handler, { content: ["card answer"] }] });
		const answer = harness.prompt("go");
		await held.started();
		await send["a client's message"](harness);
		await harness.agent.cancel({ sessionId: harness.sessionId });
		held.release();
		await answer;
		await harness.settled();
		harness.card("LATER");
		await harness.turnEnds(1);
		await harness.settled();
		expect(copies(harness)).toEqual([0, 1]);
		expect(JSON.stringify(harness.mock.calls[1].context.messages)).toContain("LATER");
	});

	it("gives what waited to the prompt that replaces a running one, and starts no run of its own", async () => {
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: AGENT_TURNS, responses: [held.handler, { content: ["next answer"] }] });
		const replaced = harness.prompt("go");
		await held.started();
		await send["a client's message"](harness);
		const next = harness.prompt("do this instead");
		expect((await replaced).stopReason).toBe("cancelled");
		held.release();
		expect((await next).stopReason).toBe("end_turn");
		await harness.settled();
		await Bun.sleep(QUIET_MS);
		expect(copies(harness)).toEqual([0, 1]);
		expect(harness.reports()).toEqual([]);
	});

	it("stays idle after the stop of an agent turn that a peer's message starts, while the turn still prepares, and gives the message to the next prompt once", async () => {
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["next answer"] }],
			extension: pi => {
				pi.on("before_agent_start", async () => {
					if (!hold) return;
					hold = false;
					preparing.resolve();
					await release.promise;
				});
			},
		});
		cleanups.push(release.resolve);
		await send["a peer's message"](harness);
		await withTimeout(preparing.promise, WAIT_MS, "the peer's turn never prepared");
		const stopped = harness.agent.cancel({ sessionId: harness.sessionId });
		release.resolve();
		await stopped;
		await harness.settled();
		await Bun.sleep(QUIET_MS);
		expect(copies(harness)).toEqual([]);

		expect((await harness.prompt("go on")).stopReason).toBe("end_turn");
		await harness.settled();
		await Bun.sleep(QUIET_MS);
		expect(copies(harness)).toEqual([1]);
	});

	it.each([
		{ client: "takes agent turns", omp: AGENT_TURNS },
		{ client: "takes no agent turns", omp: undefined },
	])(
		"stays idle after a stop between turns while a peer's message waits to start one, and gives it to the next prompt once, for a client that $client",
		async ({ omp }) => {
			const harness = await openSession({ omp, responses: [{ content: ["next answer"] }] });
			await send["a peer's message"](harness);
			expect(harness.session.isStreaming).toBe(false);
			await harness.agent.cancel({ sessionId: harness.sessionId });
			await harness.settled();
			// The message's delivery window, about a second from its delivery, closes within the first of these.
			await Bun.sleep(2 * QUIET_MS);
			expect(copies(harness)).toEqual([]);
			expect(harness.reports()).toEqual([]);

			expect((await harness.prompt("go on")).stopReason).toBe("end_turn");
			await harness.settled();
			await Bun.sleep(QUIET_MS);
			expect(copies(harness)).toEqual([1]);
		},
	);

	/** Waits until the idle delivery of a peer's message has taken it, so a transition that is open holds it. */
	const peerTaken = () => {
		const taken = Promise.withResolvers<void>();
		const drain = IrcBridge.prototype.drainIdleWakes;
		const spy = spyOn(IrcBridge.prototype, "drainIdleWakes").mockImplementation(function (this: IrcBridge) {
			const records = drain.call(this);
			if (records.some(record => JSON.stringify(record).includes(TEXT))) taken.resolve();
			return records;
		});
		cleanups.push(() => spy.mockRestore());
		return withTimeout(taken.promise, WAIT_MS, "the peer's message never left its queue");
	};

	it.each(
		[false, true].flatMap(stop =>
			(["a peer's message", "a plugin's steering", "a plugin's aside"] as const).map(waits => ({ stop, waits })),
		),
	)(
		"with a stop: $stop, gives $waits that a refused new session held to a run of its own only without the stop",
		async ({ stop, waits }) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const harness = await openSession({
				omp: AGENT_TURNS,
				responses: [{ content: ["own answer"] }, { content: ["next answer"] }],
			});
			const detach = spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async () => {
				entered.resolve();
				await release.promise;
				throw new Error("new session refused");
			});
			cleanups.push(() => detach.mockRestore(), release.resolve);
			const reset = harness.session.newSession().catch((error: Error) => error.message);
			await withTimeout(entered.promise, WAIT_MS, "the new session never began");
			if (waits === "a peer's message") {
				const taken = peerTaken();
				await send[waits](harness);
				await taken;
			} else await send[waits](harness);
			if (stop) await harness.agent.cancel({ sessionId: harness.sessionId });
			release.resolve();
			expect(await reset).toBe("new session refused");
			await harness.settled();
			await Bun.sleep(2 * QUIET_MS);
			expect(copies(harness)).toEqual(stop ? [] : [1]);

			expect((await harness.prompt("go on")).stopReason).toBe("end_turn");
			await harness.settled();
			expect(copies(harness).at(-1)).toBe(1);
			expect(copies(harness)).toHaveLength(stop ? 1 : 2);
		},
	);

	it.each([false, true])(
		"with a stop: %p, gives a peer's message that a refused switch of the session put back to a run of its own only without the stop",
		async stop => {
			const flushing = Promise.withResolvers<void>();
			const flushed = Promise.withResolvers<void>();
			const loading = Promise.withResolvers<void>();
			const loaded = Promise.withResolvers<void>();
			const harness = await openSession({
				omp: AGENT_TURNS,
				responses: [{ content: ["own answer"] }, { content: ["next answer"] }],
			});
			const manager = harness.session.sessionManager;
			const flushBeforeLeaving = manager.flushBeforeLeaving.bind(manager);
			const flush = spyOn(manager, "flushBeforeLeaving").mockImplementationOnce(async () => {
				flushing.resolve();
				await flushed.promise;
				await flushBeforeLeaving();
			});
			const load = spyOn(manager, "setSessionFile").mockImplementationOnce(async () => {
				loading.resolve();
				await loaded.promise;
				throw new Error("switch refused");
			});
			cleanups.push(
				() => flush.mockRestore(),
				() => load.mockRestore(),
				flushed.resolve,
				loaded.resolve,
			);
			const switching = harness.session
				.switchSession(path.join(manager.getCwd(), "refused.jsonl"), { keepModel: true })
				.catch((error: Error) => error.message);
			await withTimeout(flushing.promise, WAIT_MS, "the switch never began");
			await send["a peer's message"](harness);
			flushed.resolve();
			// The switch has taken what waited by now, to put it back if it is refused.
			await withTimeout(loading.promise, WAIT_MS, "the switch never loaded");
			if (stop) await harness.agent.cancel({ sessionId: harness.sessionId });
			loaded.resolve();
			expect(await switching).toBe("switch refused");
			await harness.settled();
			await Bun.sleep(2 * QUIET_MS);
			expect(copies(harness)).toEqual(stop ? [] : [1]);

			expect((await harness.prompt("go on")).stopReason).toBe("end_turn");
			await harness.settled();
			expect(copies(harness).at(-1)).toBe(1);
			expect(copies(harness)).toHaveLength(stop ? 1 : 2);
		},
	);

	it("takes a stop while a switch of the session holds a prompt of its hook, which gets its turn once after the switch", async () => {
		const prompted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [{ content: ["first answer"] }, { content: ["second answer"] }],
			extension: pi => {
				pi.on("session_switch", async () => {
					pi.sendUserMessage(TEXT);
					prompted.resolve();
					await release.promise;
				});
			},
		});
		cleanups.push(release.resolve);
		const manager = harness.session.sessionManager;
		const switching = harness.session.switchSession(path.join(manager.getCwd(), "next.jsonl"), { keepModel: true });
		await withTimeout(prompted.promise, WAIT_MS, "the hook never sent its prompt");
		// The prompt waits for the end of the switch.
		expect(harness.session.queuedMessageCount).toBe(1);
		await harness.agent.cancel({ sessionId: harness.sessionId });
		release.resolve();
		expect(await switching).toBe(true);
		await harness.turnEnds(1);
		await harness.settled();
		expect(copies(harness)).toEqual([1]);

		expect((await harness.prompt("go on")).stopReason).toBe("end_turn");
		await harness.settled();
		expect(copies(harness)).toEqual([1, 1]);
	});

	it.each(
		[false, true].flatMap(stop =>
			(["a peer's message", "a plugin's steering"] as const).map(waits => ({ stop, waits })),
		),
	)(
		"with a stop: $stop, gives $waits that came during a turn, and that a refused switch of the session put back, to a run of its own only without the stop",
		async ({ stop, waits }) => {
			const loading = Promise.withResolvers<void>();
			const loaded = Promise.withResolvers<void>();
			const held = heldResponse("never sent");
			const harness = await openSession({
				omp: AGENT_TURNS,
				responses: [held.handler, { content: ["own answer"] }, { content: ["next answer"] }],
			});
			cleanups.push(held.release, loaded.resolve);
			const first = harness.prompt("go");
			await held.started();
			// The message waits for the turn that streams.
			await send[waits](harness);
			const manager = harness.session.sessionManager;
			const load = spyOn(manager, "setSessionFile").mockImplementationOnce(async () => {
				loading.resolve();
				await loaded.promise;
				throw new Error("switch refused");
			});
			cleanups.push(() => load.mockRestore());
			const switching = harness.session
				.switchSession(path.join(manager.getCwd(), "refused.jsonl"), { keepModel: true })
				.catch((error: Error) => error.message);
			await withTimeout(loading.promise, WAIT_MS, "the switch never loaded");
			const stopped = stop ? harness.agent.cancel({ sessionId: harness.sessionId }) : undefined;
			loaded.resolve();
			held.release();
			await stopped;
			expect(await switching).toBe("switch refused");
			await first;
			await harness.settled();
			await Bun.sleep(2 * QUIET_MS);
			expect(copies(harness)).toEqual(stop ? [0] : [0, 1]);

			expect((await harness.prompt("go on")).stopReason).toBe("end_turn");
			await harness.settled();
			expect(copies(harness).at(-1)).toBe(1);
			expect(copies(harness)).toHaveLength(stop ? 2 : 3);
		},
	);
});

describe("ACP steering into an agent turn", () => {
	it("injects the text into the running agent turn, where the model reads it, only for a client that asked", async () => {
		// A client that did not ask gets no agent turn to steer into, so its steer still needs a prompt.
		const quiet = await openSession({});
		expect(
			await quiet.agent.extMethod("_session/steering", {
				sessionId: quiet.sessionId,
				prompt: [{ type: "text", text: "HELLO" }],
			}),
		).toEqual({ outcome: "promptRequired", queue: "steering" });

		// Answered promptRequired, the client would have to wait for the agent's turn to end to say anything.
		const held = heldResponse("agent answer");
		const harness = await openSession({
			omp: AGENT_TURNS,
			responses: [held.handler, { content: ["steered answer"] }],
		});
		harness.card("CARD");
		await held.started();
		expect(
			await harness.agent.extMethod("_session/steering", {
				sessionId: harness.sessionId,
				prompt: [{ type: "text", text: "CHANGE COURSE" }],
			}),
		).toEqual({ outcome: "injected", queue: "steering" });
		held.release();
		await harness.turnEnds(1);
		await harness.settled();

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.mock.calls).toHaveLength(2);
		expect(JSON.stringify(harness.mock.calls[1].context.messages)).toContain("CHANGE COURSE");
		expect(harness.text()).toBe("agent answersteered answer");
	});
});

describe("ACP agent turns and what is stored", () => {
	it.each(["stores", "fails to store"])("sends a turn's end only after the session %s the turn's rows", async how => {
		// The client reads the turn's cost and error from the stored rows once it has the end.
		const harness = await openSession({ omp: AGENT_TURNS, responses: [{ content: ["the answer"] }] });
		const storing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const flush = spyOn(harness.session.sessionManager, "flush").mockImplementation(async () => {
			storing.resolve();
			await release.promise;
			if (how === "fails to store") throw new Error("the store is gone");
		});
		cleanups.push(() => flush.mockRestore());
		harness.card("CARD");
		await withTimeout(storing.promise, WAIT_MS, "The turn's rows were never flushed");
		await harness.settled();
		expect(harness.text()).toBe("the answer");
		expect(harness.reportKinds()).toEqual(["start"]);
		release.resolve();
		await harness.turnEnds(1);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "end_turn" });
		expect(harness.reports()[1].params.error).toBeUndefined();
	});
});

describe("ACP background jobs", () => {
	const lists = (harness: Harness) =>
		harness.sent.filter(entry => entry.method === "_omp/jobs").map(entry => entry.params.jobs);

	it.each([
		["keeps", undefined],
		["has dropped", 1],
	])(
		"names a job until its result is in the conversation, when the manager %s its row",
		async (_what, jobRetentionMs) => {
			// Left out when it ended, the job's result would be lost unseen if the agent died before the model read it.
			const job = Promise.withResolvers<string>();
			const busy = heldResponse("worked");
			const harness = await openSession({
				omp: AGENT_TURNS,
				responses: [busy.handler, { content: ["saw the job"] }],
				jobRetentionMs,
			});
			harness.card("CARD");
			await busy.started();
			harness.startJob(job.promise);
			const id = harness.jobs.getRunningJobs({ ownerId: OWNER })[0].id;
			job.resolve("JOBDONE");
			await harness.jobs.waitForAll();
			if (jobRetentionMs !== undefined) {
				await withTimeout(
					(async () => {
						while (harness.jobs.getJob(id)) await Bun.sleep(1);
					})(),
					WAIT_MS,
					"The manager never dropped the job's row",
				);
			}
			const named = [{ id, type: "bash", label: "job", startedAt: expect.any(Number) }];
			expect(lists(harness)).toEqual([named]);

			busy.release();
			await harness.turnEnds(1);
			await harness.settled();
			expect(JSON.stringify(harness.mock.calls[1]?.context.messages)).toContain("JOBDONE");
			expect(lists(harness)).toEqual([named, []]);
		},
	);

	it("names no job to a client that did not ask", async () => {
		const quiet = await openSession({});
		quiet.startJob("JOBDONE");
		await quiet.settled();
		expect(lists(quiet)).toEqual([]);
	});
});
