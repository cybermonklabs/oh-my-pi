/**
 * A worker-homed session's mirror on main after a compaction, fed by the worker session's own publisher: a manual
 * compaction disconnects the session from its agent before it aborts the turn, so neither side sees the events of
 * a call that ends meanwhile. The frames the worker drops as it comes back must leave the mirror too, both for the
 * strip after the live tail (a call behind the cut) and for the live tail's own card.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgCompactionAutoContinue } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	RemoteAgentSession,
	SessionHostClient,
	UNSAVED_CHANGE_LOST,
} from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import {
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionHostProtocol,
	type SessionOpened,
} from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { SessionPublisher } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import { MainSessionBridge } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createInteractiveModeContext, type SessionOverrides } from "../helpers/interactive-mode-context";

const CALL_ID = "toolu_running_wait";
const NOW = 1_700_000_000_000;

/** A link end that answers nothing: the mirror below asks its host nothing. */
function silentLink<P extends Record<string, { args: unknown[]; result: unknown }>>(
	notify: RemoteObject<P>["notify"] = () => {},
): RemoteObject<P> {
	return {
		id: 1,
		call: () => Promise.reject(new Error("nothing answers on this link")),
		callSync: () => {
			throw new Error("nothing answers on this link");
		},
		notify,
	};
}

/** `active`'s publisher, watched, and the mirror its notes build, each note cloned as a note between threads is. */
function watchedMirror(active: AgentSession, jobs: AsyncJobManagerApi) {
	let mirror: RemoteAgentSession | undefined;
	const deliver = (method: string, args: unknown[]): void => {
		if (method === "opened") {
			const opened = args[0] as SessionOpened;
			mirror = new RemoteAgentSession({
				key: opened.key,
				home: "w1",
				agentId: opened.agentId,
				host: new SessionHostClient(silentLink<SessionHostProtocol>()),
				state: structuredClone(opened.state),
				messages: structuredClone(opened.messages),
				asyncJobManager: jobs,
			});
			return;
		}
		const note = structuredClone(args.slice(1)) as never[];
		if (method === "patch") mirror?.applyPatch(note[0]);
		else if (method === "messages") mirror?.applyMessages(note[0]);
		else if (method === "event") mirror?.applyEvent(note[0]);
		else if (method === "runState") mirror?.applyRunState(note[0]);
		else if (method === "view") mirror?.applyView(note[0], note[1]);
		else if (method === "viewPatch") mirror?.applyViewPatch(note[0]);
		else if (method === "entries") mirror?.applyEntries(note[0]);
	};
	const publisher = new SessionPublisher(
		active,
		new SessionBridgeClient(silentLink<SessionBridgeProtocol>((method, ...args) => deliver(method, args))),
	);
	publisher.watch(true);
	if (!mirror) throw new Error("the publisher opened no mirror");
	return { mirror, publisher };
}

/**
 * Whether a rebuilt live tail over `mirror` that holds task call `toolCallId`, stored as the running background
 * job `jobId`, parks the call's card as running.
 */
async function liveTailParks(mirror: RemoteAgentSession, toolCallId: string, jobId: string): Promise<boolean> {
	const messages = [
		{
			role: "assistant",
			content: [{ type: "toolCall", id: toolCallId, name: "task", arguments: { tasks: [] } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: NOW,
		},
		{
			role: "toolResult",
			toolCallId,
			toolName: "task",
			content: [{ type: "text", text: "Task running" }],
			details: { async: { state: "running", jobId, type: "task" } },
			isError: false,
			timestamp: NOW + 1,
		},
	] as AgentMessage[];
	// The mirror answers every read but the transcript, which holds only this call.
	const session = new Proxy(mirror, {
		get(target, key) {
			if (key === "buildTranscriptSessionContext") return () => ({ messages }) as SessionContext;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	// A class instance passes through the helper unchanged; its type is the local session's, which the mirror's
	// read-only lists do not fit.
	const ctx = createInteractiveModeContext({
		session: session as unknown as SessionOverrides,
		initialChatRendered: false,
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
	await ctx.renderInitialMessages();
	return ctx.pendingTools.has(toolCallId);
}

describe("a worker-homed session's mirror after a compaction", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		await initTheme();
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-compaction-mirror-");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		tempDir.removeSync();
	});

	/**
	 * A session whose turn runs one call that reports progress and settles when the turn is aborted, like `wait` on
	 * a long job; `duringCompaction` runs inside a compaction, while the session is away from its agent.
	 */
	async function startRunningTool(jobs: AsyncJobManagerApi, duringCompaction: () => Promise<void>) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const toolStarted = Promise.withResolvers<void>();
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Waits until aborted",
			parameters: type({}),
			execute: async (_id, _params, signal, onUpdate) => {
				onUpdate?.({ content: [{ type: "text", text: "waiting" }], details: {} });
				toolStarted.resolve();
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
				return { content: [{ type: "text", text: "wait interrupted" }] };
			},
		};
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", id: CALL_ID, name: "wait", arguments: {} }] }],
			handler: { content: ["done"] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [waitTool] },
			streamFn: mock.stream,
		});
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async event => {
					await duringCompaction();
					return {
						compaction: {
							summary: "compacted",
							shortSummary: undefined,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					};
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"compaction-mirror",
		);
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });
		cfgCompactionAutoContinue.set(settings, false);
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map([[waitTool.name, waitTool]]),
			extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
			asyncJobManager: jobs,
		});
		const prompt = session.prompt("wait for the job");
		await toolStarted.promise;
		// The loop hands a tool's progress to the session from its event stream, after the tool reported it.
		const deadline = Date.now() + 5_000;
		while (session.toolExecutionUpdate(CALL_ID) === undefined && Date.now() < deadline) await Bun.sleep(5);
		return { active: session, prompt };
	}

	it("drops the frames of a call the compaction aborted and of a job that ended during it, for the strip and the live tail, and keeps a running job's", async () => {
		const jobs = new AsyncJobManager({});
		const job = (label: string) => {
			const done = Promise.withResolvers<string>();
			return { id: jobs.register("task", label, () => done.promise), done };
		};
		const ending = job("ENDING");
		const running = job("RUNNING");
		const frame = (toolCallId: string, jobId: string, state: "running" | "completed"): AgentEvent => ({
			type: "tool_execution_update",
			toolCallId,
			toolName: "task",
			args: {},
			partialResult: {
				content: [{ type: "text", text: `Task ${state}` }],
				details: { async: { state, jobId, type: "task" } },
			},
		});
		const { active, prompt } = await startRunningTool(jobs, async () => {
			session?.agent.emitExternalEvent(frame("ending-call", ending.id, "completed"));
			ending.done.resolve("done");
			await jobs.getJob(ending.id)?.promise;
		});
		try {
			const { mirror, publisher } = watchedMirror(active, jobs);
			active.agent.emitExternalEvent(frame("ending-call", ending.id, "running"));
			active.agent.emitExternalEvent(frame("running-call", running.id, "running"));
			const unsettled = () => mirror.unsettledToolExecutionUpdates().map(update => update.toolCallId);
			const before = { unsettled: unsettled(), endingParks: await liveTailParks(mirror, "ending-call", ending.id) };
			await active.compact();
			await prompt;
			// The mirror reads what the publisher's next flush sends: the next event, or the end of a command main sent.
			publisher.flush();
			expect({
				before,
				after: {
					unsettled: unsettled(),
					kept: [CALL_ID, "ending-call", "running-call"].map(id => mirror.toolExecutionUpdate(id) !== undefined),
					endingParks: await liveTailParks(mirror, "ending-call", ending.id),
					runningParks: await liveTailParks(mirror, "running-call", running.id),
				},
			}).toEqual({
				before: { unsettled: [CALL_ID, "ending-call", "running-call"], endingParks: true },
				after: { unsettled: ["running-call"], kept: [false, false, true], endingParks: false, runningParks: true },
			});
		} finally {
			running.done.resolve("done");
			await jobs.dispose();
		}
	});

	it("keeps the parked-mirror rules for mirrors whose frames a compaction dropped: an abandoned one is let go once its dispose settles, and a worker's exit charges only the ref a mirror was attached to", async () => {
		AgentRegistry.resetGlobalForTests();
		const registry = AgentRegistry.global() as AgentRegistry;
		const jobs = new AsyncJobManager({});
		const job = (label: string) => {
			const done = Promise.withResolvers<string>();
			return { id: jobs.register("task", label, () => done.promise), done };
		};
		const ending = job("ENDING");
		const running = job("RUNNING");
		const frame = (toolCallId: string, jobId: string, state: "running" | "completed"): AgentEvent => ({
			type: "tool_execution_update",
			toolCallId,
			toolName: "task",
			args: {},
			partialResult: {
				content: [{ type: "text", text: `Task ${state}` }],
				details: { async: { state, jobId, type: "task" } },
			},
		});
		const { active, prompt } = await startRunningTool(jobs, async () => {
			session?.agent.emitExternalEvent(frame("ending-call", ending.id, "completed"));
			ending.done.resolve("done");
			await jobs.getJob(ending.id)?.promise;
		});
		const homes = ["letGo", "stale", "current"] as const;
		type Home = (typeof homes)[number];
		const ended = new Map(homes.map(home => [home, Promise.withResolvers<void>()]));
		const bridges = new Map(
			homes.map(home => [
				home,
				new MainSessionBridge({ threadId: `w-${home}`, ended: ended.get(home)!.promise } as never),
			]),
		);
		let word: Int32Array | undefined;
		const deliver = (method: string, args: unknown[]): void => {
			if (method === "opened") {
				const opened = args[0] as SessionOpened;
				word = new Int32Array(opened.unsavedChange);
				for (const [home, bridge] of bridges) {
					bridge.opened({
						...opened,
						key: `${opened.key}:${home}`,
						agentId: undefined,
						host: new SessionHostClient(silentLink<SessionHostProtocol>()),
						state: structuredClone(opened.state),
						messages: structuredClone(opened.messages),
						asyncJobManager: jobs,
					});
				}
				return;
			}
			for (const [home, bridge] of bridges) {
				const mirror = bridge.session(`${args[0]}:${home}`);
				const note = structuredClone(args.slice(1)) as never[];
				if (method === "patch") mirror?.applyPatch(note[0]);
				else if (method === "messages") mirror?.applyMessages(note[0]);
				else if (method === "event") mirror?.applyEvent(note[0]);
				else if (method === "runState") mirror?.applyRunState(note[0]);
				else if (method === "view") mirror?.applyView(note[0], note[1]);
				else if (method === "viewPatch") mirror?.applyViewPatch(note[0]);
				else if (method === "entries") mirror?.applyEntries(note[0]);
			}
		};
		const publisher = new SessionPublisher(
			active,
			new SessionBridgeClient(silentLink<SessionBridgeProtocol>((method, ...args) => deliver(method, args))),
		);
		publisher.watch(true);
		const key = (home: Home) => `${active.instanceKey}:${home}`;
		const mirrorOf = (home: Home): RemoteAgentSession => {
			const mirror = bridges.get(home)!.session(key(home));
			if (!mirror) throw new Error(`the publisher opened no mirror on w-${home}`);
			return mirror;
		};
		const mirrors = new Map(homes.map(home => [home, mirrorOf(home)]));
		const refs = new Map(
			homes.map(home => {
				const mirror = mirrors.get(home)!;
				const ref = registry.register({
					id: home,
					displayName: home,
					kind: "sub",
					session: mirror,
					sessionFile: tempDir.join(`${home}.jsonl`),
				});
				bridges.get(home)!.attached(registry, home, mirror);
				return [home, ref];
			}),
		);
		try {
			active.agent.emitExternalEvent(frame("ending-call", ending.id, "running"));
			active.agent.emitExternalEvent(frame("running-call", running.id, "running"));
			await active.compact();
			await prompt;
			publisher.flush();
			const unsettledFrames = homes.map(home =>
				mirrors
					.get(home)!
					.unsettledToolExecutionUpdates()
					.map(update => update.toolCallId),
			);
			const stripParks = await liveTailParks(mirrors.get("stale")!, "running-call", running.id);

			// An abandoned dispose that settles: the bridge lets go of that mirror, and a later agent of its id runs.
			const letGo = bridges.get("letGo")!;
			letGo.abandon(key("letGo"), "no answer in time");
			const keptWhileClosing = letGo.unsettledForTests().includes(mirrors.get("letGo")!);
			letGo.disposed(key("letGo"), "the close could not write");
			// An abandoned dispose that never settles: the mirror stays until the exit, and a later agent of its id runs.
			bridges.get("stale")!.abandon(key("stale"), "no answer in time");
			const keptUnsettled = bridges.get("stale")!.unsettledForTests().includes(mirrors.get("stale")!);
			const later = new Map(
				(["letGo", "stale"] as const).map(home => {
					registry.unregister(home, refs.get(home));
					return [
						home,
						registry.register({
							id: home,
							displayName: home,
							kind: "sub",
							session: null,
							sessionFile: tempDir.join(`${home}-later.jsonl`),
							status: "parked",
						}),
					];
				}),
			);

			// The worker session holds a change its storage has not taken as every worker stops.
			if (!word) throw new Error("the publisher sent no word");
			Atomics.store(word, 0, 1);
			for (const home of homes) {
				bridges.get(home)!.exit("killed");
				ended.get(home)!.resolve();
				await ended.get(home)!.promise;
			}

			expect({
				unsettledFrames,
				stripParks,
				keptWhileClosing,
				letGo: letGo.unsettledForTests().length,
				keptUnsettled,
				afterExit: homes.map(home => bridges.get(home)!.unsettledForTests().length),
				later: (["letGo", "stale"] as const).map(home => {
					const ref = later.get(home)!;
					return { current: registry.get(home) === ref, parkError: ref.parkError };
				}),
				current: refs.get("current")!.parkError,
			}).toEqual({
				unsettledFrames: [["running-call"], ["running-call"], ["running-call"]],
				stripParks: true,
				keptWhileClosing: true,
				letGo: 0,
				keptUnsettled: true,
				afterExit: [0, 0, 0],
				later: [
					{ current: true, parkError: undefined },
					{ current: true, parkError: undefined },
				],
				current: `Subagent worker w-current ${UNSAVED_CHANGE_LOST}`,
			});
		} finally {
			running.done.resolve("done");
			await jobs.dispose();
		}
	});
});
