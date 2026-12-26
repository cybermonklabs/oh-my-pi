/**
 * A worker-homed session's mirror on main after a compaction, fed by the worker session's own publisher: a manual
 * compaction disconnects the session from its agent before it aborts the turn, so neither side sees the events of a
 * call that ends meanwhile. The frames the worker drops as it comes back must leave the mirror too, so a rebuilt
 * transcript over the mirror parks no card for a job that ended.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { RemoteAgentSession, SessionHostClient } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type {
	SessionBridgeClient,
	SessionHostProtocol,
	SessionOpened,
} from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { SessionPublisher } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import { initTheme } from "../../src/ui/theme/service";
import { stubTool, useSessionHarness } from "../helpers/agent-session-9";
import { createInteractiveModeContext, type SessionOverrides } from "../helpers/interactive-mode-context";

const CALL_ID = "toolu_running_wait";
const NOW = 1_700_000_000_000;

/** A host link that answers nothing: the mirror below asks its worker nothing. */
const silentHost: RemoteObject<SessionHostProtocol> = {
	id: 1,
	call: () => Promise.reject(new Error("nothing answers on this link")),
	callSync: () => {
		throw new Error("nothing answers on this link");
	},
	notify: () => {},
};

/** `active`'s publisher, watched, and the mirror its notes build, each note cloned as a note between threads is. */
function watchedMirror(active: AgentSession, jobs: AsyncJobManagerApi) {
	let mirror: RemoteAgentSession | undefined;
	const notify = (method: string, ...args: unknown[]): void => {
		if (method === "opened") {
			const opened = args[0] as SessionOpened;
			mirror = new RemoteAgentSession({
				// A worker's key names the worker's thread: the presenters read this view as a session homed elsewhere.
				key: `w1:${opened.key}`,
				home: "w1",
				agentId: opened.agentId,
				host: new SessionHostClient(silentHost),
				state: structuredClone(opened.state),
				messages: structuredClone(opened.messages),
				asyncJobManager: jobs,
			});
			return;
		}
		const note = structuredClone(args.slice(1)) as never[];
		if (method === "patch") mirror?.applyPatch(note[0]);
		else if (method === "messages") mirror?.applyMessages(note[0]);
		else if (method === "event") mirror?.applyEvent(note[0], note[1]);
		else if (method === "runState") mirror?.applyRunState(note[0]);
		else if (method === "view") mirror?.applyView(note[0], note[1], note[2]);
		else if (method === "viewPatch") mirror?.applyViewPatch(note[0]);
		else if (method === "entries") mirror?.applyEntries(note[0]);
	};
	const publisher = new SessionPublisher(active, { remote: { notify } } as unknown as SessionBridgeClient);
	publisher.watch(true);
	if (!mirror) throw new Error("the publisher opened no mirror");
	return { mirror, publisher };
}

/**
 * Whether a transcript rebuilt over `mirror` that holds task call `toolCallId`, stored as the running background job
 * `jobId`, parks the call's card as running.
 */
async function rebuildParks(mirror: RemoteAgentSession, toolCallId: string, jobId: string): Promise<boolean> {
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

/** Resolves once `ready` holds: an event reaches the session, and then the mirror, through the agent's stream. */
async function until(ready: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error("the condition never held");
		await Bun.sleep(5);
	}
}

describe("a worker-homed session's mirror after a compaction", () => {
	const h = useSessionHarness();

	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		await initTheme();
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	it("drops the frames of a call the compaction aborted and of a job that ended during it, and keeps a running job's", async () => {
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
		const live: { session?: AgentSession } = {};
		const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
		const extensionRunner = await h.extensions(pi => {
			pi.on("session_before_compact", async event => {
				live.session?.agent.emitExternalEvent(frame("ending-call", ending.id, "completed"));
				ending.done.resolve("done");
				await jobs.getJob(ending.id)?.promise;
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
		}, sessionManager);
		const started = Promise.withResolvers<void>();
		const tool = stubTool("wait", async (_id, _params, signal, onUpdate) => {
			onUpdate?.({ content: [{ type: "text", text: "waiting" }], details: {} });
			started.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			return { content: [{ type: "text", text: "wait settled" }] };
		});
		const created = h.create({
			tools: [tool],
			toolRegistry: new Map([["wait", tool]]),
			mock: {
				responses: [{ content: [{ type: "toolCall", id: CALL_ID, name: "wait", arguments: {} }] }],
				handler: { content: ["done"] },
			},
			settings: { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false },
			sessionManager,
			extensionRunner,
			asyncJobManager: jobs,
		});
		const active = created.session;
		live.session = active;
		const prompt = active.prompt("run wait");
		try {
			await started.promise;
			await until(() => active.toolExecutionUpdate(CALL_ID) !== undefined);
			const { mirror, publisher } = watchedMirror(active, jobs);
			active.agent.emitExternalEvent(frame("ending-call", ending.id, "running"));
			active.agent.emitExternalEvent(frame("running-call", running.id, "running"));
			await until(() => mirror.toolExecutionUpdate("running-call") !== undefined);
			const unsettled = () => mirror.unsettledToolExecutionUpdates().map(update => update.toolCallId);
			const before = { unsettled: unsettled(), endingParks: await rebuildParks(mirror, "ending-call", ending.id) };
			await active.compact();
			await prompt;
			// The mirror reads what the publisher's next flush sends: the next event, or the end of a command main sent.
			publisher.flush();
			expect({
				before,
				after: {
					unsettled: unsettled(),
					kept: [CALL_ID, "ending-call", "running-call"].map(id => mirror.toolExecutionUpdate(id) !== undefined),
					endingParks: await rebuildParks(mirror, "ending-call", ending.id),
					runningParks: await rebuildParks(mirror, "running-call", running.id),
				},
			}).toEqual({
				before: { unsettled: [CALL_ID, "ending-call", "running-call"], endingParks: true },
				after: { unsettled: ["running-call"], kept: [false, false, true], endingParks: false, runningParks: true },
			});
		} finally {
			running.done.resolve("done");
			await prompt.catch(() => {});
			await jobs.dispose();
		}
	}, 30_000);
});
