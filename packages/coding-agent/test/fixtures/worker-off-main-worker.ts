/**
 * Subagent worker for the rows that check a worker's reads of main do not hold it while main's event loop is busy.
 * It links to the test's main thread as a subagent worker does (identity, agents, async-jobs and integrations
 * services), builds a real `AgentSession` homed here whose job manager and registry are main's, runs its agent's
 * `wait`, `cancel` and `proc://` calls on main's state, and measures its own event loop: the longest gap between ticks
 * of a short timer.
 * A blocking call to a busy main stops those ticks; an awaited one does not.
 */
import { type MessagePort, parentPort } from "node:worker_threads";
import { Agent, type AgentMessage, type AsideBoundary, type AsideMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Shell } from "@oh-my-pi/pi-natives";
import { postmortem } from "@oh-my-pi/pi-utils";
import { executeCancel } from "../../src/async/job-control";
import { ModelRegistry } from "../../src/config/model-registry";
import type { ArtifactManagerApi } from "../../src/session/artifacts";
import { getFileChangePrivacyAsync } from "../../src/exec/file-change-privacy";
import { shellJobController, type ShellJobLaunch } from "../../src/exec/shell-job-controller";
import { Settings } from "../../src/config/settings";
import type { LocalProtocolOptions } from "../../src/internal-urls/local-root";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { ProcProtocolHandler } from "../../src/internal-urls/proc-protocol";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import type { CustomMessage } from "../../src/session/transcript/messages";
import { attachIrcWakeTurnMonitor, finalizeSubagentLifecycle } from "../../src/task/executor";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentMainApi, SubagentWorkerApi, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { agentsThreadService } from "../../src/thread/services/agents";
import { RemoteAgentRegistry } from "../../src/thread/services/agents-remote";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { identityThreadService } from "../../src/thread/services/identity";
import { integrationsThreadService } from "../../src/thread/services/integrations";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { WaitTool } from "../../src/tools/wait";

/** Worker-side probe the test calls through the function it registers at boot. */
export type OffMainProbe = (op: string, ...args: unknown[]) => unknown;

/** One entry the worker session put on its yield queue: its kind and the job it is for. */
export interface QueuedEntry {
	kind: string;
	id: string;
}

/** Id of the session this worker homes; the test names it the same. */
const WORKER_AGENT_ID = "Worker";

/** Thread id of this worker; the test's main side names its peer the same. */
const THREAD_ID = "w1";

/** Far above any hold a row uses: a blocking call waits out the whole hold instead of failing first. */
const SYNC_TIMEOUT_MS = 60_000;

/** Tick of the event-loop meter. */
const METER_TICK_MS = 5;

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

let session: AgentSession | undefined;
let mainManager: RemoteAsyncJobManager | undefined;
const queued: QueuedEntry[] = [];
/** The last entry queued for each job id. */
const lastEntries = new Map<string, unknown>();
let keepRealResultReceipts = false;
let stagedNotices: AsideMessage[] = [];
/** Each agent's step-boundary provider, as the session sets it: `stageNotices` takes what a step boundary takes. */
const asideProviders = new WeakMap<Agent, (boundary: AsideBoundary) => AsideMessage[] | Promise<AsideMessage[]>>();
const setAsideMessageProvider = Agent.prototype.setAsideMessageProvider;
Agent.prototype.setAsideMessageProvider = function (this: Agent, provider) {
	if (provider) asideProviders.set(this, provider);
	else asideProviders.delete(this);
	setAsideMessageProvider.call(this, provider);
};
/** What the executor's wake-turn monitor gives the session: it starts a turn's monitoring and returns its end. */
type WakeObserver = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

/** The executor's wake-turn observer on this worker's session, once `armWakeMonitor` attached it. */
let wakeObserver: WakeObserver | undefined;
let meterTimer: Timer | undefined;
/** Reached by a format step once `holdArtifact` holds this session's artifact allocation. */
const artifactReached = Promise.withResolvers<void>();
/** Ends the hold `holdArtifact` put on this session's artifact allocation. */
const artifactRelease = Promise.withResolvers<void>();
/** Reached once the switch `pauseAfterLoad` holds has loaded the file it goes to. */
const loadReached = Promise.withResolvers<void>();
/** Lets that switch go on. */
const loadRelease = Promise.withResolvers<void>();
/** The text of each notice this worker's session gave once `watchNotices` ran. */
const notices: string[] = [];
let detachReceiver: (() => void) | undefined;
let jobChanges = 0;
let meterLast = 0;
let meterLongest = 0;

function current(): AgentSession {
	if (!session) throw new Error("open the worker session first");
	return session;
}

/**
 * The tool session a `wait`, `cancel` or `proc://` call of this worker's agent sees: main's job manager and registry.
 * `idleTimeout` is the `wait.idleTimeout` setting.
 */
function toolSession(idleTimeout = "none"): ToolSession {
	if (!mainManager) throw new Error("open the worker session first");
	const tools = {
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": false, "wait.idleTimeout": idleTimeout }),
		asyncJobManager: mainManager,
		agentRegistry: AgentRegistry.global(),
		getAgentId: () => WORKER_AGENT_ID,
	};
	return tools as unknown as ToolSession;
}

/** Text of a tool's result. */
function resultText(content: readonly { type: string }[]): string {
	return content.map(block => (block.type === "text" && "text" in block ? String(block.text) : "")).join("\n");
}

function entryId(entry: unknown): string {
	if (typeof entry !== "object" || entry === null) return "";
	const id = Reflect.get(entry, "jobId") ?? Reflect.get(entry, "id");
	return typeof id === "string" ? id : "";
}

/**
 * A real session homed here on a mock model, whose job manager and agent registry are main's. Its transcript is in
 * memory, or in a session file under `sessionDir`.
 */
async function open(manager: RemoteAsyncJobManager, interactive: boolean, sessionDir?: string): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const opened = new AgentSession({
		agent,
		sessionManager: sessionDir ? SessionManager.create(sessionDir, sessionDir) : SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: WORKER_AGENT_ID,
		asyncJobManager: manager,
		agentRegistry: AgentRegistry.global(),
		evalToolSession: interactive ? { ...toolSession(), backgroundLifecycle: "interactive" } : undefined,
	});
	// Record what reaches the yield queue: each result and notice the session took, once per enqueue. No host takes
	// this session's queued entries (an external host's queue starts no turn of its own), so a receipt settles once
	// its entry is queued: main's delivery then settles, and a row can wait for that before it counts.
	const queue = opened.yieldQueue;
	const enqueue = queue.enqueue.bind(queue);
	const enqueueWithReceipt = queue.enqueueWithReceipt.bind(queue);
	queue.enqueue = (kind, entry) => {
		queued.push({ kind, id: entryId(entry) });
		lastEntries.set(entryId(entry), entry);
		enqueue(kind, entry);
	};
	queue.enqueueWithReceipt = (kind, entry) => {
		queued.push({ kind, id: entryId(entry) });
		lastEntries.set(entryId(entry), entry);
		const receipt = enqueueWithReceipt(kind, entry);
		if (keepRealResultReceipts) return receipt;
		receipt.catch(() => {});
		return Promise.resolve();
	};
	return opened;
}

/** A message from `from` that woke this worker's agent, as the IRC bridge records it. */
function ircMessage(from: string): CustomMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: "retry",
		display: false,
		details: { id: "msg-1", from, message: "retry" },
		attribution: "agent",
		timestamp: Date.now(),
	};
}

function remoteManager(value: unknown): RemoteAsyncJobManager {
	if (!(value instanceof RemoteAsyncJobManager)) throw new Error("expected main's job manager");
	return value;
}

function remoteRegistry(): RemoteAgentRegistry {
	const registry = AgentRegistry.global();
	if (!(registry instanceof RemoteAgentRegistry)) throw new Error("expected main's agent registry");
	return registry;
}

/** An assistant reply of the worker's model, with `content`, for a history a row seeds. */
function reply(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

/**
 * Main's artifacts directory, read through main's `local://` options, as the manager a subagent adopts from its parent
 * (`RemoteArtifactManager`, thread/services/runtime-remote.ts) gives it: `sessionDir` waits for main, `readSessionDir`
 * awaits it, and, as there, the first answer is kept and every later read returns it without asking main.
 */
function mainArtifacts(options: LocalProtocolOptions): ArtifactManagerApi {
	const unused = (): never => {
		throw new Error("this row allocates no artifact");
	};
	let sessionDir: string | null | undefined;
	return {
		get dir(): string {
			return unused();
		},
		get sessionDir(): string | null {
			if (sessionDir === undefined) sessionDir = options.getArtifactsDir?.() ?? null;
			return sessionDir;
		},
		readSessionDir: async () => {
			if (sessionDir !== undefined) return sessionDir;
			const read = options.readArtifactsDir ? await options.readArtifactsDir() : null;
			// A read that answered meanwhile stands.
			if (sessionDir === undefined) sessionDir = read;
			return sessionDir;
		},
		allocatePath: unused,
		save: unused,
		exists: unused,
		getPath: unused,
	};
}

/** Main's `local://` options as this worker decodes them: getters that read main. */
function isLocalProtocolOptions(value: unknown): value is LocalProtocolOptions {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "getArtifactsDir") === "function";
}

const probe: OffMainProbe = async (op, ...args) => {
	switch (op) {
		case "open":
			mainManager = remoteManager(args[0]);
			session = await open(mainManager, args[1] === true, typeof args[2] === "string" ? args[2] : undefined);
			return true;
		case "meterStart":
			clearInterval(meterTimer);
			meterLast = performance.now();
			meterLongest = 0;
			meterTimer = setInterval(() => {
				const now = performance.now();
				meterLongest = Math.max(meterLongest, now - meterLast);
				meterLast = now;
			}, METER_TICK_MS);
			return true;
		// The longest gap between ticks since `meterStart`, the last one up to now included.
		case "meterStop":
			if (!meterTimer) throw new Error("meter not started");
			clearInterval(meterTimer);
			meterTimer = undefined;
			return Math.max(meterLongest, performance.now() - meterLast);
		case "queued":
			return queued.slice();
		case "stageNotices": {
			// A step boundary's take, left unbuilt: on a worker the session asks main first, then drains.
			const provider = asideProviders.get(current().agent);
			stagedNotices = provider ? await provider("work") : [];
			return stagedNotices.length > 0;
		}
		case "buildStagedNotices":
			return stagedNotices.splice(0).flatMap(build => {
				const message = typeof build === "function" ? build() : build;
				return message?.role === "custom" && message.customType === "async-notify" ? [message.content] : [];
			});
		// Whether the last notice queued for job args[0] reads its job as running, as the notice does when built.
		case "noticeRunning": {
			const entry = lastEntries.get(String(args[0]));
			const running = typeof entry === "object" && entry !== null ? Reflect.get(entry, "running") : undefined;
			if (typeof running !== "function") throw new Error(`no notice queued for ${String(args[0])}`);
			return Boolean(running());
		}
		// The row generation of the last notice queued for job args[0].
		case "noticeGeneration": {
			const entry = lastEntries.get(String(args[0]));
			return typeof entry === "object" && entry !== null ? Reflect.get(entry, "generation") : undefined;
		}
		// Control: a blocking call to main from this worker.
		case "listAgents":
			return AgentRegistry.global().list().length;
		case "readWakeSources": {
			const read = current().readWakeSources();
			const sources = read instanceof Promise ? await read : read;
			return sources?.jobs ?? [];
		}
		case "readRunningJobs": {
			const read = current().readRunningJobs();
			return (read instanceof Promise ? await read : read).map(job => job.id);
		}
		case "handOff":
			return (await current().handOffBashJobs(String(args[0]))).map(job => job.id);
		case "lifecycle":
			return current().backgroundLifecycle;
		case "dispose":
			await current().dispose();
			return true;
		// Dispose this worker's session and return the job results it wrote to the transcript while this probe's
		// subscription was live, that is before the dispose detached. args[0] "sigterm": the process is ending.
		case "disposeKeeping": {
			const kept: unknown[] = [];
			const unsubscribe = current().subscribe(event => {
				if (event.type !== "message_end") return;
				const { message } = event;
				if (message.role === "custom" && message.customType === "async-result") kept.push(message.content);
			});
			try {
				await current().dispose(args[0] === "sigterm" ? { reason: postmortem.Reason.SIGTERM } : {});
			} finally {
				unsubscribe();
			}
			return kept;
		}
		// Begin this worker's session's dispose and run no full dispose after it, as a teardown that throws after
		// `beginDispose` leaves it; return the job results written to the transcript within args[0] ms.
		case "beginDisposeKeeping": {
			const kept: unknown[] = [];
			const written = Promise.withResolvers<void>();
			const unsubscribe = current().subscribe(event => {
				if (event.type !== "message_end") return;
				const { message } = event;
				if (message.role !== "custom" || message.customType !== "async-result") return;
				kept.push(message.content);
				written.resolve();
			});
			try {
				current().beginDispose();
				await Promise.race([written.promise, Bun.sleep(Number(args[0]))]);
			} finally {
				unsubscribe();
			}
			return kept;
		}
		// Hold this session's artifact allocation, the format step of a result too long to carry inline, until
		// `releaseArtifact`; `artifactHeld` returns once a format step reached it.
		case "holdArtifact": {
			const manager = current().sessionManager;
			const allocate = manager.allocateArtifactPath.bind(manager);
			manager.allocateArtifactPath = async (...params) => {
				artifactReached.resolve();
				await artifactRelease.promise;
				return allocate(...params);
			};
			return true;
		}
		case "artifactHeld":
			await artifactReached.promise;
			return true;
		case "releaseArtifact":
			artifactRelease.resolve();
			return true;
		// Hold this session's next load of a session file after the load, as a switch makes it, until `resumeLoad`.
		case "pauseAfterLoad": {
			const manager = current().sessionManager;
			const load = manager.setSessionFile.bind(manager);
			manager.setSessionFile = async (...params) => {
				manager.setSessionFile = load;
				await load(...params);
				loadReached.resolve();
				await loadRelease.promise;
			};
			return true;
		}
		case "loadReached":
			await loadReached.promise;
			return true;
		case "resumeLoad":
			loadRelease.resolve();
			return true;
		case "watchNotices":
			current().subscribe(event => {
				if (event.type === "notice") notices.push(event.message);
			});
			return true;
		case "notices":
			return [...notices];
		// This worker's agent takes its messages on main's bus here, as an extension's agent run does.
		case "attachReceiver":
			detachReceiver = IrcBus.global().attachReceiver(WORKER_AGENT_ID, () => {});
			return true;
		case "detachReceiver":
			detachReceiver?.();
			detachReceiver = undefined;
			return true;
		// Watch main's job changes through the manager's plain (not awaited) subscribe; `jobChanges` counts them.
		case "watchJobs":
			remoteManager(mainManager).onJobsChanged(() => {
				jobChanges++;
			});
			return true;
		case "jobChanges":
			return jobChanges;
		// Watch main's job widgets through the plain subscribe.
		case "watchWidgets": {
			const widgets = await remoteManager(mainManager).widgetsAsync();
			if (!widgets) throw new Error("main's job manager has no widgets");
			widgets.subscribe(() => {});
			return true;
		}
		case "openNotify": {
			const send = current().openAsyncNotify({
				id: String(args[0]),
				type: "bash",
				pattern: "hit",
				running: () => true,
			});
			send({ lines: ["hit"], omitted: 0, stopped: false });
			return true;
		}
		case "prompt":
			await current().prompt(String(args[0]));
			return true;
		// A new session, as `/new` starts one: whether it went on.
		case "newSession":
			return await current().newSession();
		// A clear of the conversation, as `/clear` makes one: whether it went on.
		case "clear":
			return (await current().resetSessionContext()) !== undefined;
		case "sessionFile":
			return current().sessionFile ?? null;
		// A switch to the session file args[0], as `/resume` makes one: whether it went on.
		case "switchTo":
			return await current().switchSession(String(args[0]), { keepModel: true });
		// How many times the text args[0] is in this session's entries.
		case "entriesWith":
			return JSON.stringify(current().sessionManager.getEntries()).split(String(args[0])).length - 1;
		// A history in which the tool call args[0] launched a job: a prompt, that call and its result, a reply, a prompt
		// and a reply. Returns the second prompt's entry: a move onto it keeps the launch on the branch.
		case "seedLaunch": {
			const manager = current().sessionManager;
			const call = String(args[0]);
			manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
			manager.appendMessage(
				reply([{ type: "toolCall", id: call, name: "bash", arguments: { command: "sleep 1" } }], "toolUse"),
			);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: call,
				toolName: "bash",
				content: [{ type: "text", text: "Started background job." }],
				isError: false,
				timestamp: Date.now(),
			});
			manager.appendMessage(reply([{ type: "text", text: "launched" }]));
			const second = manager.appendMessage({ role: "user", content: "second prompt", timestamp: Date.now() });
			manager.appendMessage(reply([{ type: "text", text: "second reply" }]));
			return second;
		}
		// A rewind onto entry args[0], as the extension API makes one (abortForRewind, then navigateTree): whether it
		// moved.
		case "rewindTo": {
			if (await current().abortForRewind()) throw new Error("the rewind kept the turn");
			return !(await current().navigateTree(String(args[0]), { requireIdle: true })).cancelled;
		}
		// Give this session main's artifacts directory, read through main's `local://` options args[0] (see
		// `mainArtifacts`), as a subagent adopts its parent's artifact manager (task/executor.ts).
		case "adoptMainArtifacts": {
			const options = args[0];
			if (!isLocalProtocolOptions(options)) throw new Error("expected main's local:// options");
			await current().sessionManager.adoptArtifactManagerAsync(mainArtifacts(options));
			return true;
		}
		case "keepRealResultReceipts":
			keepRealResultReceipts = true;
			return true;
		case "deliveredResults":
			return current().messages.flatMap(message =>
				message.role === "custom" && message.customType === "async-result" ? [message.content] : [],
			);
		case "runActive":
			return current().isRunActive;
		// The idle-compaction timer's call on this worker's session.
		case "idleCompaction":
			await current().runIdleCompaction();
			return true;
		// This worker's agent in main's registry, with its session, as a subagent homed on a worker is.
		// One leg of an `all` broadcast to this worker's session, as the bus delivers it: the session's answer.
		case "deliverBroadcast":
			return await current().deliverIrcMessage({
				id: `broadcast-${String(args[0])}`,
				from: "Peer",
				to: WORKER_AGENT_ID,
				body: "to all",
				ts: Date.now(),
				broadcast: true,
			});
		case "register":
			AgentRegistry.global().register({
				id: WORKER_AGENT_ID,
				displayName: WORKER_AGENT_ID,
				kind: "sub",
				session: current(),
				status: "running",
			});
			return true;
		// A bash call of this worker's session with command args[0], as the agent makes it: `o2ctl services add` adopts a
		// process as a service. Its job calls go to main's job manager.
		case "bashAdoption": {
			const tools = {
				...toolSession(),
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				getSessionId: () => "review-bash-adoption",
				backgroundLifecycle: "interactive",
				timedPromotion: false,
				settings: Settings.isolated({ "launch.enabled": true, "bashInterceptor.enabled": false }),
				getClientBridge: () => undefined,
			} as ToolSession;
			const result = await new BashTool(tools).execute("bash-adopt-call", { command: String(args[0]) });
			return resultText(result.content);
		}
		// A bash call with command args[2] in directory args[1], whose `local://` options are main's (args[0]).
		case "bashLocal": {
			const options = args[0];
			if (!isLocalProtocolOptions(options)) throw new Error("expected main's local:// options");
			const tools = {
				cwd: String(args[1]),
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				localProtocolOptions: options,
				settings: Settings.isolated({ "bashInterceptor.enabled": false }),
				getClientBridge: () => undefined,
			} as unknown as ToolSession;
			const result = await new BashTool(tools).execute("bash-call", { command: String(args[2]) });
			return resultText(result.content);
		}
		// The file-change privacy of a shell run whose `local://` options are main's (args[0]): whether it keeps the
		// artifacts dir args[1] those options name private.
		case "filePrivacy": {
			const options = args[0];
			if (!isLocalProtocolOptions(options)) throw new Error("expected main's local:// options");
			const privacy = await getFileChangePrivacyAsync({ localProtocolOptions: options });
			return privacy.privatePaths.includes(String(args[1]));
		}
		// The end of this worker's agent's run, kept alive as the executor keeps it: main's ref goes idle and main's
		// lifecycle adopts the agent.
		case "finalize":
			await finalizeSubagentLifecycle({
				id: WORKER_AGENT_ID,
				session: current(),
				aborted: false,
				keepAlive: true,
				isolated: false,
				agentIdleTtlMs: 0,
				maxIdleAgents: 0,
				reviveSession: null,
			});
			return true;
		// This worker's agent on main as a subagent of args[0], with the executor's wake-turn monitor on its session. The
		// read after the attach lands after the monitor's own first read of the agent's ref (the link keeps call order).
		case "armWakeMonitor": {
			const owned = current();
			const setObserver = owned.setIrcWakeTurnObserver.bind(owned);
			owned.setIrcWakeTurnObserver = observer => {
				wakeObserver = observer;
				setObserver(observer);
			};
			AgentRegistry.global().register({
				id: WORKER_AGENT_ID,
				displayName: WORKER_AGENT_ID,
				kind: "sub",
				parentId: String(args[0]),
				session: owned,
				status: "idle",
			});
			attachIrcWakeTurnMonitor(owned, {
				id: WORKER_AGENT_ID,
				agent: { name: "worker", description: "test", systemPrompt: "test", source: "bundled" },
			});
			await AgentRegistry.global().getAsync(WORKER_AGENT_ID);
			return true;
		}
		// The start of a wake turn that a message from args[0] woke; whether the monitor took the turn.
		case "wakeTurnStart": {
			if (!wakeObserver) throw new Error("arm the wake monitor first");
			return wakeObserver([ircMessage(String(args[0]))]) !== undefined;
		}
		// The native job limit a shell run of this worker's agent gets from main's free slots: `undefined` is none.
		case "shellLimit": {
			if (!mainManager) throw new Error("open the worker session first");
			const admission = await shellJobController(mainManager).admit();
			try {
				return { unlimited: admission.jobLimit === undefined, slots: admission.jobLimit ?? null };
			} finally {
				admission.release();
			}
		}
		// A shell run of this worker's agent whose command args[0] leaves a background job: the run's admit, the job's
		// publish and its end go to main's job manager. Returns the job's id.
		case "shellJob": {
			if (!mainManager) throw new Error("open the worker session first");
			const shell = new Shell();
			const controller = shellJobController(mainManager);
			const launch: ShellJobLaunch = {
				manager: mainManager,
				ownerId: WORKER_AGENT_ID,
				sessionId: "worker",
				toolCallId: "launch",
				cwd: process.cwd(),
				startedAt: Date.now(),
				timeout: { kind: "omitted" },
				strictScope: false,
				lifecycle: "externalHost",
			};
			const admission = await controller.admit(shell, launch);
			const { jobs } = await shell.run({ command: String(args[0]), observeJobs: true });
			const [job] = await controller.publish(shell, jobs, launch, admission);
			if (!job) throw new Error("the run left no background job");
			return job.id;
		}
		// A `wait` of this worker's agent, with `wait.idleTimeout` args[0]; its progress card updates are dropped.
		case "wait": {
			const tool = new WaitTool(toolSession(args[0] === undefined ? undefined : String(args[0])));
			return resultText((await tool.execute("wait", {}, undefined, () => {})).content);
		}
		case "replyWait":
			return resultText((await new WaitTool(toolSession()).execute("reply-wait", {})).content);
		case "cancel": {
			const manager = toolSession().asyncJobManager;
			if (!manager) throw new Error("expected main's job manager");
			return resultText((await executeCancel(toolSession(), manager, WORKER_AGENT_ID, [String(args[0])])).content);
		}
		case "procKill": {
			const url = parseInternalUrl(`proc://${String(args[0])}/kill`);
			return resultText((await new ProcProtocolHandler().write(url, "", { session: toolSession() })).content);
		}
		case "procRead": {
			const url = parseInternalUrl(`proc://${String(args[0])}`);
			return (await new ProcProtocolHandler().resolve(url, { session: toolSession() })).content;
		}
		// The listing of job args[0]'s output streams (its `proc://<id>/streams` directory).
		case "procStreams": {
			const url = parseInternalUrl(`proc://${String(args[0])}/streams`);
			return (await new ProcProtocolHandler().resolve(url, { session: toolSession() })).content;
		}
		case "stalledWaiters":
			return (await remoteRegistry().stalledWaitersAsync(String(args[0]))).map(waiter => waiter.id);
		default:
			throw new Error(`unknown probe ${op}`);
	}
};

function isRegister(value: unknown): value is (probe: OffMainProbe) => Promise<void> {
	return typeof value === "function";
}

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId(THREAD_ID);
	const link: WorkerThreadLink = new RpcLink<SubagentWorkerApi, SubagentMainApi>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{
			name: "off-main-fixture",
			sync: { port: init.sync, counter: new Int32Array(init.counter) },
			syncTimeoutMs: SYNC_TIMEOUT_MS,
		},
	);
	identityThreadService.installWorker?.(link);
	agentsThreadService.installWorker?.(link);
	asyncJobsThreadService.installWorker?.(link);
	integrationsThreadService.installWorker?.(link);
	link.handle("boot", async globals => {
		await agentsThreadService.boot?.(globals.agents, link);
		const register = globals.probe;
		if (!isRegister(register)) throw new Error("boot expects a probe registrar");
		await register(probe);
	});
	link.handle("ping", nonce => nonce);
	port.postMessage({ ready: true });
});
