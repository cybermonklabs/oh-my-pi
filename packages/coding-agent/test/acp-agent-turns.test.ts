/**
 * Turn control for an ACP client that asks for it in `initialize` (`clientCapabilities._meta.omp`):
 * turns the agent starts itself run and are reported, and each turn's end says why it ended.
 * Driven through a real `AgentSession`, because which run a prompt, a plugin message or a finished
 * job becomes is decided there.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentOptions, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, StopDetails } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { ACP_LINE_BYTE_LIMIT, WIRE_TRUNCATED_META_KEY } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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

const TURNS = { agentTurns: true, turnReports: true };
const OWNER = "owner";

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
	/** Sends the plugin's message that asks for a turn. */
	card(content: string, deliverAs?: "aside" | "steer" | "nextTurn"): void;
	/** Finishes a background job of this agent. */
	finishJob(result: string): void;
	/** The turn reports among {@link sent}. */
	reports(): Sent[];
	/** `start` / `end` per turn report, in wire order. */
	reportKinds(): string[];
	/** Assistant text the client has been sent. */
	text(): string;
	/** Resolves once `count` turn ends were sent. */
	turnEnds(count: number): Promise<void>;
	/** Resolves once no run is live or owed. */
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
	extension?: (pi: ExtensionAPI) => void;
	/** Tools the model can call. */
	tools?: AgentTool[];
	/** Holds back each notification until it resolves. */
	gate?: (sent: Sent) => Promise<void> | void;
	/** Sees each session event before the ACP agent does. */
	observe?: (event: AgentSessionEvent) => void;
}): Promise<Harness> {
	const temp = await TempDir.create("@acp-agent-turns-");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const jobs = new AsyncJobManager({});
	AsyncJobManager.setInstance(jobs);
	const mock = createMockModel({ responses: options.responses ?? [] });
	const sessionManager = SessionManager.inMemory(temp.path());
	const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
	const runtime = new ExtensionRuntime();
	const loaded = Promise.withResolvers<ExtensionAPI>();
	const extension = await loadExtensionFromFactory(
		api => {
			options.extension?.(api);
			loaded.resolve(api);
		},
		temp.path(),
		new EventBus(),
		runtime,
		"turns-test-extension",
	);
	const pi = await loaded.promise;
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				tools: options.tools ?? [],
			},
			convertToLlm,
			streamFn: options.streamFn ?? mock.stream,
		}),
		toolRegistry: new Map(options.tools?.map(tool => [tool.name, tool])),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry,
		agentId: OWNER,
		asyncJobManager: jobs,
		skillsSettings: { enableSkillCommands: true },
		skills: [
			{
				name: "probe",
				description: "A test skill",
				filePath: temp.join("probe/SKILL.md"),
				baseDir: temp.join("probe"),
				source: "test",
			},
		],
		extensionRunner: new ExtensionRunner([extension], runtime, temp.path(), sessionManager, modelRegistry),
	});
	await Bun.write(temp.join("probe/SKILL.md"), "---\nname: probe\ndescription: A test skill\n---\nDo it.\n");

	if (options.observe) session.subscribe(options.observe);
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
			5_000,
			failure,
		);
	const connection = {
		sessionUpdate: (notification: SessionNotification) =>
			deliver({ method: "session/update", params: {}, update: notification.update }),
		extNotification: (method: string, params: Record<string, unknown>) => deliver({ method, params }),
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const agent = new AcpAgent(connection, async () => session);
	cleanups.push(
		() => temp.remove(),
		() => authStorage.close(),
		() => agent.dispose(),
	);
	await agent.initialize({
		protocolVersion: 1,
		clientCapabilities: options.omp ? { _meta: { omp: options.omp } } : {},
	});
	const { sessionId } = await agent.newSession({ cwd: temp.path(), mcpServers: [] });
	const sentBeforeKnown = [...sent];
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
		sentBeforeKnown,
		card: (content, deliverAs = "steer") =>
			pi.sendMessage({ customType: "card", content, display: true }, { deliverAs, triggerTurn: true }),
		finishJob: result => {
			jobs.register("bash", "job", async () => result, { ownerId: OWNER });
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
		turnEnds: count =>
			sentUntil(
				() => reportKinds().filter(kind => kind === "end").length >= count,
				`The client never got ${count} _omp/turn/end`,
			),
		settled: async () => {
			await session.waitForIdle();
			await session.settleAsyncWork();
			await session.waitForIdle();
		},
		prompt: text =>
			withTimeout(
				agent.prompt({ sessionId, prompt: [{ type: "text", text }] }),
				5_000,
				`session/prompt "${text}" was never answered`,
			),
	};
}

/** A model call that fails the way a provider's catch block reports it: text plus HTTP status or stop details. */
function providerFailure(
	errorMessage: string,
	details: { errorStatus?: number; stopDetails?: StopDetails } = {},
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const error: AssistantMessage = {
		...createAssistantMessage(""),
		model: "claude-sonnet-4-5",
		content: [],
		stopReason: "error",
		errorMessage,
		...details,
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
	return { handler, started: started.promise, release: release.resolve };
}

describe("ACP turn capability", () => {
	const initialize = (omp: unknown) =>
		new AcpAgent({ signal: new AbortController().signal } as unknown as AgentSideConnection, async () => {
			throw new Error("initialize opens no session");
		}).initialize({ protocolVersion: 1, clientCapabilities: { _meta: { omp } } });

	it("grants only the flags it knows, and reads the grant back beside steering", async () => {
		// A client gates its own turn handling on the answer: an unknown or non-boolean flag echoed
		// back would promise something the agent does not do.
		const both = await initialize({ agentTurns: true, turnReports: true, unknownFlag: true });
		expect(both._meta).toEqual({
			steering: { supported: true },
			omp: { agentTurns: true, turnReports: true },
		});
		const reportsOnly = await initialize({ turnReports: true, agentTurns: "yes" });
		expect(reportsOnly._meta?.omp).toEqual({ agentTurns: false, turnReports: true });
	});

	it("refuses agentTurns without turnReports, so no turn can run that the client cannot see", async () => {
		const refused = await initialize({ agentTurns: true }).then(
			() => undefined,
			(error: RequestError) => error,
		);
		expect(refused?.code).toBe(-32602);
	});
});

describe("ACP turn reports", () => {
	it("brackets a client prompt's updates, and only for a client that asked", async () => {
		const run = async (omp?: Record<string, unknown>) => {
			const harness = await openSession({ omp, responses: [{ content: ["pong"] }] });
			expect((await harness.prompt("ping")).stopReason).toBe("end_turn");
			expect(harness.text()).toBe("pong");
			return harness;
		};

		expect((await run()).reports()).toEqual([]);

		const reporting = await run(TURNS);
		expect(reporting.reportKinds()).toEqual(["start", "end"]);
		const [start, end] = reporting.reports();
		expect(start.params).toMatchObject({
			sessionId: reporting.sessionId,
			origin: "client",
			cause: "prompt",
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
		});
		expect(end.params).toMatchObject({
			sessionId: reporting.sessionId,
			turnId: start.params.turnId,
			origin: "client",
			stopReason: "end_turn",
			// The model that answered is the reply's own, not the session's configured one, which the
			// start reports: a fallback or a routed provider answers under another name, and a client
			// that shows or records who answered would name the wrong model.
			answeredBy: { provider: "mock", id: "mock-model" },
			models: [{ provider: "mock", id: "mock-model", calls: 1 }],
		});
		// A whole run's messages have no bound below 64 MiB, and a client that bounds its reader would
		// lose the agent at the end of its longest turns, so the end carries a summary and no record.
		expect(end.params).not.toHaveProperty("record");
		// The end is already on the wire when the prompt is answered, after every update of the turn.
		const chunk = reporting.sent.findIndex(entry => entry.update?.sessionUpdate === "agent_message_chunk");
		expect(reporting.sent.indexOf(start)).toBeLessThan(chunk);
		expect(reporting.sent.at(-1)).toBe(end);
	});

	it("says more work is owed when a client's turn ends with its background job still running", async () => {
		// Without the pause fields a client reads a plain end_turn as "the work is done".
		const jobGate = Promise.withResolvers<string>();
		const harness = await openSession({ omp: TURNS, responses: [{ content: ["started it"] }, { content: ["ok"] }] });
		harness.jobs.register("bash", "long job", () => jobGate.promise, { ownerId: OWNER });

		await harness.prompt("start a job");
		expect(harness.reports()[1].params).toMatchObject({ willContinue: true, awaitingAsyncWork: true });

		jobGate.resolve("JOBDONE");
		await harness.turnEnds(2);
		const { params } = harness.reports()[3];
		expect(params.origin).toBe("agent");
		expect(params.willContinue).toBeUndefined();
		expect(params.awaitingAsyncWork).toBeUndefined();
	});

	it("reports a cancelled client turn once, with no late end for the aborted run", async () => {
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: TURNS, responses: [held.handler, { content: ["next"] }] });
		const prompt = harness.prompt("slow");
		await held.started;
		await harness.agent.cancel({ sessionId: harness.sessionId });
		held.release();
		expect((await prompt).stopReason).toBe("cancelled");
		await harness.prompt("after");

		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "cancelled", error: { kind: "aborted" } });
		expect(harness.reports()[3].params).toMatchObject({ stopReason: "end_turn", origin: "client" });
	});

	it("shows the run a queued message starts while a cancelled prompt still unwinds", async () => {
		// Counted as the cancelled prompt's, the run would go on where the client cannot see it.
		const held = heldResponse("never sent");
		const cardRun = heldResponse("card answer");
		const harness = await openSession({ omp: TURNS, responses: [held.handler, cardRun.handler] });
		const abort = harness.session.abort.bind(harness.session);
		harness.session.abort = async options => {
			await abort(options);
			await cardRun.started;
		};
		const prompt = harness.prompt("slow");
		await held.started;
		harness.card("CARD");
		const cancelled = harness.agent.cancel({ sessionId: harness.sessionId });
		held.release();
		expect((await prompt).stopReason).toBe("cancelled");
		await cancelled;
		cardRun.release();
		await harness.turnEnds(2);

		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		expect(harness.reports()[3].params).toMatchObject({ origin: "agent", stopReason: "end_turn" });
		expect(harness.text()).toBe("card answer");
	});

	it("does not report a prompt cancelled as its run opens as a turn of the agent's own", async () => {
		const opened = Promise.withResolvers<void>();
		let cancel = () => {};
		const harness = await openSession({
			omp: TURNS,
			responses: [{ content: ["never sent"] }],
			observe: event => {
				if (event.type !== "agent_start") return;
				cancel();
				opened.resolve();
			},
		});
		cancel = () => void harness.agent.cancel({ sessionId: harness.sessionId });
		const prompt = harness.prompt("slow");
		await opened.promise;
		expect((await prompt).stopReason).toBe("cancelled");
		await harness.settled();
		expect(harness.reports()).toEqual([]);
	});
});

describe("ACP turns the agent starts", () => {
	it.each([
		["nothing", undefined],
		["turnReports alone", { turnReports: true }],
	])("starts no turn of its own for a client that asked for %s", async (_asked, omp) => {
		const harness = await openSession({ omp, responses: [{ content: ["unseen"] }] });
		harness.card("CARD", "aside");
		await harness.settled();
		harness.finishJob("JOBDONE");
		await harness.settled();
		expect(harness.mock.calls).toHaveLength(0);
		expect(harness.reports()).toEqual([]);
	});

	it.each([
		["nothing", undefined, []],
		["turnReports alone", { turnReports: true }, ["start", "end"]],
	])("keeps a run outside any prompt off the updates of a client that asked for %s", async (_asked, omp, kinds) => {
		// Such a run is a wake for a peer agent's message, which no client setting defers.
		const harness = await openSession({ omp, responses: [{ content: ["unprompted"] }] });
		await harness.session.agent.prompt("wake");
		await harness.settled();
		expect(harness.mock.calls).toHaveLength(1);
		expect(harness.text()).toBe("");
		expect(harness.reportKinds()).toEqual(kinds);
	});

	it.each(["aside", "steer", "nextTurn"] as const)(
		"runs and reports a plugin's %s triggerTurn message on an idle session",
		async deliverAs => {
			const harness = await openSession({ omp: TURNS, responses: [{ content: ["the answer"] }] });
			harness.card("CARD", deliverAs);
			await harness.turnEnds(1);
			await harness.settled();

			expect(harness.reportKinds()).toEqual(["start", "end"]);
			const [start, end] = harness.reports();
			expect(start.params).toMatchObject({ origin: "agent", cause: "message" });
			expect(end.params).toMatchObject({ turnId: start.params.turnId, origin: "agent", stopReason: "end_turn" });
			expect(harness.text()).toBe("the answer");
			const chunk = harness.sent.findIndex(entry => entry.update?.sessionUpdate === "agent_message_chunk");
			const usage = harness.sent.findIndex(entry => entry.update?.sessionUpdate === "usage_update");
			expect(harness.sent.indexOf(start)).toBeLessThan(chunk);
			expect(chunk).toBeLessThan(usage);
			expect(usage).toBeLessThan(harness.sent.indexOf(end));
		},
	);

	it("runs and reports the turn a finished background job starts", async () => {
		const harness = await openSession({ omp: TURNS, responses: [{ content: ["saw the job"] }] });
		harness.finishJob("JOBDONE");
		await harness.turnEnds(1);

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[0].params).toMatchObject({ origin: "agent", cause: "asyncJob" });
		expect(harness.text()).toBe("saw the job");
	});

	it("gives one turn when a message lands on an idle session while a finished job is being delivered", async () => {
		// Two turns for one message would run the model twice and show the client two answers to it.
		const harness = await openSession({
			omp: TURNS,
			responses: [{ content: ["first"] }, { content: ["second"] }, { content: ["third"] }],
		});
		const { yieldQueue } = harness.session;
		const enqueue = yieldQueue.enqueueWithReceipt.bind(yieldQueue);
		yieldQueue.enqueueWithReceipt = (kind, entry) => {
			// The job's result is on its way in and no run is live yet: the message arrives right here.
			harness.card("CARD");
			return enqueue(kind, entry);
		};
		expect(harness.session.isStreaming).toBe(false);
		harness.finishJob("JOBDONE");
		await harness.turnEnds(1);
		await harness.settled();

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const seen = JSON.stringify(harness.mock.calls.at(-1)?.context.messages);
		expect(seen).toContain("CARD");
		expect(seen).toContain("JOBDONE");
	});

	it("gives one turn when a job ends while the message's turn is running", async () => {
		const held = heldResponse("first");
		const harness = await openSession({ omp: TURNS, responses: [held.handler, { content: ["second"] }] });
		harness.card("CARD");
		await held.started;
		const delivered = Promise.withResolvers<void>();
		const { yieldQueue } = harness.session;
		const enqueue = yieldQueue.enqueueWithReceipt.bind(yieldQueue);
		yieldQueue.enqueueWithReceipt = (kind, entry) => {
			const receipt = enqueue(kind, entry);
			delivered.resolve();
			return receipt;
		};
		harness.finishJob("JOBDONE");
		await delivered.promise;
		held.release();
		await harness.turnEnds(1);
		await harness.settled();

		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.text()).toBe("firstsecond");
	});

	it("holds a turn a plugin starts from session_start until the client can know the session", async () => {
		// An update for a session ID the client has not been given yet is dropped.
		const held = heldResponse("early answer");
		const harness = await openSession({
			omp: TURNS,
			responses: [held.handler],
			extension: pi => {
				pi.on("session_start", async () => {
					pi.sendMessage({ customType: "card", content: "EARLY", display: true }, { triggerTurn: true });
					await held.started;
				});
			},
		});
		expect(harness.sentBeforeKnown).toEqual([]);
		held.release();
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.text()).toBe("early answer");
	});

	it("never interleaves two agent turns when the first one's updates are slow to deliver", async () => {
		// The second start overtaking the first end would pair the wrong start and end.
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let hold = true;
		const harness = await openSession({
			omp: TURNS,
			responses: [{ content: ["one"] }, { content: ["two"] }],
			gate: async entry => {
				if (!hold || entry.update?.sessionUpdate !== "usage_update") return;
				hold = false;
				holding.resolve();
				await release.promise;
			},
		});
		harness.card("ONE");
		await holding.promise;
		harness.card("TWO");
		await harness.settled();
		release.resolve();
		await harness.turnEnds(2);

		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		const ids = harness.reports().map(entry => entry.params.turnId);
		expect(ids[0]).toBe(ids[1]);
		expect(ids[2]).toBe(ids[3]);
		expect(ids[0]).not.toBe(ids[2]);
	});

	it("reports the end of a cancelled agent turn as cancelled", async () => {
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: TURNS, responses: [held.handler] });
		harness.card("CARD");
		await held.started;
		await harness.agent.cancel({ sessionId: harness.sessionId });
		held.release();
		await harness.turnEnds(1);
		expect(harness.reports()[1].params).toMatchObject({ origin: "agent", stopReason: "cancelled" });
	});

	it("hands a plugin that awaits its abort a session it can restart in", async () => {
		// A watchdog aborts a stalled turn, then sends the message that restarts the work. Sent while
		// the abort still unwinds, the message finds a busy session and may get no turn.
		const held = heldResponse("never sent");
		const started = Promise.withResolvers<ExtensionContext>();
		const harness = await openSession({
			omp: TURNS,
			responses: [held.handler, { content: ["restarted"] }],
			extension: pi => pi.on("session_start", (_event, ctx) => started.resolve(ctx)),
		});
		const ctx = await started.promise;
		const stalled = harness.prompt("stall");
		await held.started;

		await ctx.abort();
		expect({ idle: ctx.isIdle(), aborting: harness.session.isAborting }).toEqual({ idle: true, aborting: false });

		harness.card("RESTART");
		expect((await stalled).stopReason).toBe("cancelled");
		await harness.turnEnds(2);
		expect(harness.text()).toBe("restarted");
		expect(harness.reports()[2].params).toMatchObject({ origin: "agent", cause: "message" });
	});

	it("ends an agent turn whose session a plugin replaced", async () => {
		// The replaced session's run publishes no end; without one the client counts the agent busy
		// for good.
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: TURNS, responses: [held.handler, { content: ["fresh"] }] });
		harness.card("CARD");
		await held.started;
		const replaced = harness.session.newSession();
		held.release();
		await replaced;
		await harness.turnEnds(1);
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "cancelled" });

		await harness.prompt("hello");
		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		expect(harness.reports()[2].params.origin).toBe("client");
	});

	it("ends an agent turn that a manual compaction cut off", async () => {
		// Compaction aborts the run while it is detached from the session's events: no end follows.
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: TURNS, responses: [held.handler] });
		harness.card("CARD");
		await held.started;
		const compacted = harness.session.compact().catch(() => undefined);
		held.release();
		await compacted;
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.reports()[1].params).toMatchObject({ origin: "agent", stopReason: "cancelled" });
	});

	it.each([
		["session/close", ({ agent, sessionId }: Harness): Promise<unknown> => agent.closeSession({ sessionId })],
		["the agent's shutdown", ({ agent }: Harness): Promise<unknown> => agent.dispose()],
	])("ends an agent turn that %s cut off", async (_what, stop) => {
		// The session stops publishing before its run is aborted: without an end the client counts the
		// agent busy for good.
		const held = heldResponse("never sent");
		const harness = await openSession({ omp: TURNS, responses: [held.handler] });
		harness.card("CARD");
		await held.started;
		const stopped = stop(harness);
		held.release();
		await stopped;
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		const [start, end] = harness.reports();
		expect(end.params).toMatchObject({ turnId: start.params.turnId, origin: "agent", stopReason: "cancelled" });
	});

	it.each(["me too", "/skill:probe me too"])(
		"refuses the client prompt %j as busy during an agent turn, and keeps that turn whole",
		async text => {
			// Queued into the agent's run instead, the prompt would have no run to answer it.
			const held = heldResponse("agent answer");
			const harness = await openSession({ omp: TURNS, responses: [held.handler] });
			harness.card("CARD");
			await held.started;
			const refused = await harness.prompt(text).then(
				() => undefined,
				(error: RequestError) => error,
			);
			expect(refused?.data).toMatchObject({ reason: "session_busy" });
			held.release();
			await harness.turnEnds(1);
			expect(harness.reportKinds()).toEqual(["start", "end"]);
			expect(harness.text()).toBe("agent answer");
		},
	);

	it("answers a client prompt that lands before a finished job turn published its end", async () => {
		// The session replaces the job turn's unpublished end with the prompt's own: matched to the
		// wrong turn, it leaves session/prompt unanswered for good.
		const stopping = Promise.withResolvers<void>();
		const releaseStop = Promise.withResolvers<void>();
		const promptRunning = heldResponse("prompt answer");
		let holdStop = true;
		const harness = await openSession({
			omp: TURNS,
			responses: [{ content: ["job answer"] }, promptRunning.handler],
			extension: pi => {
				pi.on("session_stop", async () => {
					if (!holdStop) return;
					holdStop = false;
					stopping.resolve();
					await releaseStop.promise;
				});
			},
		});
		harness.finishJob("JOBDONE");
		await stopping.promise;
		const prompt = harness.prompt("hello");
		await withTimeout(promptRunning.started, 5_000, "The prompt's run never started");
		releaseStop.resolve();
		promptRunning.release();
		expect((await prompt).stopReason).toBe("end_turn");

		expect(harness.reportKinds()).toEqual(["start", "end", "start", "end"]);
		expect(harness.reports().map(entry => entry.params.origin)).toEqual(["agent", "agent", "client", "client"]);
		expect(harness.reports()[1].params.stopReason).toBe("end_turn");
	});

	it("keeps reporting a run that a client's command started after the command is answered", async () => {
		const held = heldResponse("the command's work");
		const harness = await openSession({
			omp: TURNS,
			responses: [held.handler],
			extension: pi => {
				pi.registerCommand("kick", {
					description: "Starts a turn",
					handler: async () => {
						pi.sendMessage({ customType: "card", content: "KICK", display: true }, { triggerTurn: true });
						await held.started;
					},
				});
			},
		});
		expect((await harness.prompt("/kick")).stopReason).toBe("end_turn");
		expect(harness.reportKinds()).toEqual(["start"]);
		held.release();
		await harness.turnEnds(1);
		expect(harness.reportKinds()).toEqual(["start", "end"]);
		expect(harness.text()).toBe("the command's work");
	});
});

describe("ACP steering into an agent turn", () => {
	it("answers promptRequired and consumes nothing, so the client's own resend delivers the text once", async () => {
		// A client sends the same blocks again with session/prompt on promptRequired: an answer that
		// does not match what happened delivers the message twice, or loses it.
		const held = heldResponse("agent answer");
		const harness = await openSession({ omp: TURNS, responses: [held.handler, { content: ["prompt answer"] }] });
		harness.card("CARD");
		await held.started;
		expect(
			await harness.agent.extMethod("_session/steering", {
				sessionId: harness.sessionId,
				prompt: [{ type: "text", text: "CHANGE COURSE" }],
			}),
		).toEqual({ outcome: "promptRequired", queue: "steering" });
		held.release();
		await harness.turnEnds(1);
		await harness.settled();
		expect(harness.mock.calls).toHaveLength(1);
		expect(JSON.stringify(harness.session.agent.state.messages)).not.toContain("CHANGE COURSE");

		await harness.prompt("CHANGE COURSE");
		expect(harness.mock.calls).toHaveLength(2);
		expect(JSON.stringify(harness.mock.calls[1].context.messages).split("CHANGE COURSE")).toHaveLength(2);
	});
});

describe("a tool call too long for one line to the client", () => {
	it("is cut for the client and whole in the model's next request", async () => {
		const asked = `ask ${"i".repeat(5 * 1024 * 1024)}`;
		const found = `found ${"o".repeat(5 * 1024 * 1024)}`;
		const harness = await openSession({
			tools: [
				{
					name: "lookup",
					label: "Lookup",
					description: "Looks a text up",
					parameters: type({ query: "string" }),
					execute: async () => ({ content: [{ type: "text", text: found }], details: { found } }),
				},
			],
			responses: [
				{ content: [{ type: "toolCall", id: "call-1", name: "lookup", arguments: { query: asked } }] },
				{ content: ["done"] },
			],
		});
		await harness.prompt("go");

		const updates = harness.sent.flatMap(({ update }) => (update ? [update] : []));
		for (const update of updates) {
			const params = { sessionId: harness.sessionId, update };
			const line = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params });
			expect(Buffer.byteLength(line)).toBeLessThan(ACP_LINE_BYTE_LIMIT);
		}
		const cuts = updates.flatMap(({ _meta }) => {
			const mark = _meta?.[WIRE_TRUNCATED_META_KEY] as { parts: Array<{ path: string }> } | undefined;
			return mark ? [mark.parts.map(part => part.path)] : [];
		});
		expect(cuts).toEqual([
			["rawInput.query", "title"],
			["rawOutput.content[0].text", "rawOutput.details.found"],
		]);

		expect(harness.mock.calls).toHaveLength(2);
		const messages = harness.mock.calls[1].context.messages;
		const call = messages
			.flatMap(message => (message.role === "assistant" ? message.content : []))
			.find(block => block.type === "toolCall");
		const result = messages.find(message => message.role === "toolResult");
		expect(call?.arguments.query === asked).toBe(true);
		expect(result?.content.some(block => block.type === "text" && block.text === found)).toBe(true);
	});
});

describe("ACP typed model errors", () => {
	it("reports a refused connection as a provider error with its status, never a refusal", async () => {
		// A client that reads "refusal" drops the prompt instead of trying it again.
		const harness = await openSession({
			omp: TURNS,
			streamFn: () => providerFailure("upstream connection refused", { errorStatus: 400 }),
		});
		const response = await harness.prompt("go");
		const error = {
			kind: "provider",
			message: "upstream connection refused",
			status: 400,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			retryable: false,
		};
		expect(response).toMatchObject({ stopReason: "end_turn", _meta: { omp: { error } } });
		expect(harness.reports()[1].params).toMatchObject({ stopReason: "end_turn", error });
	});

	it("marks an overloaded provider retryable and keeps a content filter a refusal", async () => {
		const overloaded = await openSession({
			omp: TURNS,
			streamFn: () => providerFailure("Overloaded", { errorStatus: 529 }),
		});
		overloaded.card("CARD");
		await overloaded.turnEnds(1);
		expect(overloaded.reports()[1].params).toMatchObject({
			stopReason: "end_turn",
			error: { kind: "provider", status: 529, retryable: true },
		});

		const refused = await openSession({
			omp: TURNS,
			streamFn: () => providerFailure("Response blocked: content_filter"),
		});
		expect(await refused.prompt("go")).toMatchObject({
			stopReason: "refusal",
			_meta: { omp: { error: { kind: "refusal" } } },
		});
	});

	it.each([
		["refusal", "The provider declined to answer"],
		["sensitive", "Content flagged by safety filters"],
	])(
		"reads a reply the provider marked %j as a refusal, though its error text does not say so",
		async (type, text) => {
			// Answered as a clean end, the declined prompt looks answered and stays in the conversation.
			const harness = await openSession({
				omp: TURNS,
				streamFn: () => providerFailure(text, { stopDetails: { type } }),
			});
			expect(await harness.prompt("go")).toMatchObject({
				stopReason: "refusal",
				_meta: { omp: { error: { kind: "refusal", message: text } } },
			});
		},
	);

	it("answers a client that did not ask with end_turn and no typed error", async () => {
		const harness = await openSession({
			streamFn: () => providerFailure("upstream connection refused", { errorStatus: 400 }),
		});
		const response = await harness.prompt("go");
		expect(response.stopReason).toBe("end_turn");
		expect(response._meta).toBeUndefined();
	});

	it("cuts a provider's endless error text in the end and in the answer", async () => {
		// A proxy can answer with a whole page: a client that bounds the line it reads would lose the agent to it.
		const harness = await openSession({
			omp: TURNS,
			streamFn: () => providerFailure(`upstream said ${"x".repeat(200_000)}`, { errorStatus: 400 }),
		});
		const answer = await harness.prompt("go");
		for (const carrier of [harness.reports().at(-1)?.params, answer._meta]) {
			const line = JSON.stringify(carrier);
			expect(line).toContain("upstream said xxx");
			expect(line.length).toBeLessThan(20_000);
		}
	});

	it("counts no model call for a turn whose only reply failed", async () => {
		// The provider answered nothing: counted, the failed request would be billed to a model that
		// never replied, and that model named as the one that answered.
		const harness = await openSession({
			omp: TURNS,
			streamFn: () => providerFailure("upstream connection refused", { errorStatus: 400 }),
		});
		await harness.prompt("go");
		const end = harness.reports().at(-1);
		expect(end?.params).toMatchObject({ error: { kind: "provider", status: 400 } });
		expect(end?.params.models).toBeUndefined();
		expect(end?.params.answeredBy).toBeUndefined();
	});
});
