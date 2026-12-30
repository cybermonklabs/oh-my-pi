/**
 * Subagent worker entry for the same-id launch tests: the real link wiring of
 * `subagent-worker-entry` with only the identity and agents services, so this
 * worker's agent registry and lifecycle are main's, plus a probe service that
 * hands the test the launches a parent homed here makes: an isolated launch
 * through the isolation runner, and a prepared (seance) launch through the
 * executor, each on this thread.
 */
import * as path from "node:path";
import { MessagePort, parentPort } from "node:worker_threads";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AuthStorage } from "../../src/session/auth-storage";
import {
	FileSessionStorage,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "../../src/session/session-storage";
import { getBundledAgent } from "../../src/task/agents";
import { runSubprocess } from "../../src/task/executor";
import { nativeWorkspace, runIsolatedSubprocess } from "../../src/task/isolation-runner";
import { taskIsolationBaseDir } from "../../src/task/worktree";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import {
	SUBAGENT_WORKER_RETIRE,
	type SubagentWorkerInit,
	type SubagentWorkerReady,
	type WorkerThreadLink,
} from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";

/** One isolated launch on this worker. */
export interface IsolatedLaunchArgs {
	agentId: string;
	repoRoot: string;
	artifactsDir: string;
}

/** How an isolated launch on this worker ended. */
export interface IsolatedLaunchOutcome {
	exitCode: number;
	error: string | undefined;
	/** Whether the launch went on to open its workspace. */
	openedWorkspace: boolean;
}

/** One prepared (seance) launch on this worker, consulting `sourceFile`. */
export interface SeanceLaunchArgs {
	agentId: string;
	cwd: string;
	artifactsDir: string;
	sourceFile: string;
	/** The directory the launch's transcript writes are recorded under, each by its path relative to it. */
	recordRoot: string;
}

/** How a prepared launch on this worker ended. */
export interface SeanceLaunchOutcome {
	exitCode: number;
	error: string | undefined;
	/**
	 * Every transcript the launch asked its storage to publish whole, append to, or delete with its artifacts under
	 * {@link SeanceLaunchArgs.recordRoot}, in order, as what was asked and the relative path.
	 */
	transcriptWrites: string[];
}

/** Operations the test drives on the worker. */
export interface HomedLaunchProbe {
	/** The workspace slot of `agentId` in `repoRoot`, as this worker computes it. */
	slotOf(repoRoot: string, agentId: string): Promise<string>;
	/**
	 * Launch `agentId` isolated in `repoRoot` through the isolation runner. The launch stops once its workspace is
	 * open: whether it may open one is settled by then, and a session here would need model stubs of its own.
	 */
	launchIsolated(args: IsolatedLaunchArgs): Promise<IsolatedLaunchOutcome>;
	/**
	 * Launch `agentId` as a seance consult of `sourceFile` through the executor, on this worker's own file storage.
	 * The launch stops at its first transcript write: it has passed every check that comes before a write by then,
	 * and a session here would need model stubs of its own.
	 */
	launchSeance(args: SeanceLaunchArgs): Promise<SeanceLaunchOutcome>;
}

/** Test-only boot globals of the probe service. */
export interface HomedLaunchProbeGlobals {
	ready(probe: HomedLaunchProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

/**
 * This worker's file storage, which records every transcript it is asked to publish whole, append to, or delete
 * with its artifacts under `root`, and calls `onFirst` at the first of them.
 */
class RecordingFileStorage extends FileSessionStorage {
	readonly asked: string[] = [];
	readonly #root: string;
	readonly #onFirst: () => void;

	constructor(root: string, onFirst: () => void) {
		super();
		this.#root = root;
		this.#onFirst = onFirst;
	}

	#record(what: string, file: string): void {
		const relative = path.relative(this.#root, path.resolve(file));
		if (relative.startsWith("..")) return;
		this.asked.push(`${what} ${relative}`);
		if (this.asked.length === 1) this.#onFirst();
	}

	// A whole-transcript publish of lines goes through this one too.
	override writeTextAtomic(file: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.#record("publish", file);
		return super.writeTextAtomic(file, content, options);
	}

	override openWriter(
		file: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		this.#record("append", file);
		return super.openWriter(file, options);
	}

	override deleteSessionWithArtifacts(file: string): Promise<void> {
		this.#record("delete", file);
		return super.deleteSessionWithArtifacts(file);
	}
}

function failure(id: string, error: unknown): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "The worker launch's task",
		assignment: "The worker launch's assignment",
		exitCode: 1,
		output: "",
		stderr: "",
		truncated: false,
		durationMs: 0,
		tokens: 0,
		requests: 0,
		error: String(error),
	};
}

const probe: HomedLaunchProbe = {
	slotOf: async (repoRoot, agentId) => taskIsolationBaseDir(repoRoot, agentId),
	launchIsolated: async ({ agentId, repoRoot, artifactsDir }) => {
		const stop = new AbortController();
		const openWorkspace = nativeWorkspace(undefined);
		let openedWorkspace = false;
		const result = await runIsolatedSubprocess({
			baseOptions: {
				cwd: repoRoot,
				artifactsDir,
				agent: {
					name: "task",
					description: "Task agent",
					systemPrompt: "test",
					tools: ["read"],
					source: "bundled",
				},
				task: "The worker launch's task",
				assignment: "The worker launch's assignment",
				index: 0,
				id: agentId,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
				keepAlive: false,
				signal: stop.signal,
			},
			context: { repoRoot },
			openWorkspace: async (root, id) => {
				openedWorkspace = true;
				const workspace = await openWorkspace(root, id);
				stop.abort("The worker launch's workspace is open.");
				return workspace;
			},
			agentId,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => failure(agentId, error),
		});
		return { exitCode: result.exitCode, error: result.error, openedWorkspace };
	},
	launchSeance: async ({ agentId, cwd, artifactsDir, sourceFile, recordRoot }) => {
		const seance = getBundledAgent("seance");
		if (!seance) throw new Error("The bundled seance agent is missing.");
		const stop = new AbortController();
		const storage = new RecordingFileStorage(recordRoot, () =>
			stop.abort("The worker launch wrote a transcript under its id."),
		);
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const result = await runSubprocess({
				cwd,
				artifactsDir,
				agent: seance,
				task: "The worker consult's task",
				assignment: "The worker consult's assignment",
				index: 0,
				id: agentId,
				parentToolCallId: "worker-consult-call",
				modelOverride: "mock/mock-model",
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				settings: Settings.isolated({
					"async.enabled": false,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
				}),
				preparedSession: { fork: { sourceFile }, promptSuffix: () => "Consulting the host session." },
				sessionStorage: storage,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
				signal: stop.signal,
			});
			return { exitCode: result.exitCode, error: result.error, transcriptWrites: [...storage.asked] };
		} finally {
			authStorage.close();
		}
	},
};

function isProbeGlobals(value: unknown): value is HomedLaunchProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "homed-launch-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [identityThreadService, agentsThreadService, probeService];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (message === SUBAGENT_WORKER_RETIRE) process.exit(0);
	if (!frameHandler) {
		if (!isInit(message)) return;
		setCurrentThreadId(message.threadId);
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});
