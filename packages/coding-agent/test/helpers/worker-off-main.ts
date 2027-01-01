/**
 * Main's side of the rows that check a subagent worker's reads of main do not hold it while main's event loop is busy
 * (the worker side is `test/fixtures/worker-off-main-worker.ts`). Main serves the worker's link through a gate that
 * can hold main's loop while it serves a chosen call, as a long synchronous task on main does, and the fixture
 * measures its own event loop meanwhile.
 */
import { afterEach, vi } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager, type AsyncJobRegisterOptions, type AsyncJobRunContext } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import type { SubagentMainApi, SubagentWorkerApi } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService, WorkerPeer } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import { integrationsThreadService } from "../../src/thread/services/integrations";
import type { OffMainProbe, QueuedEntry } from "../fixtures/worker-off-main-worker";
import { useAgentGlobals, waitFor } from "./t-coding-agen-34";

/** Main-side view of the fixture's probe: every call is async across the link. */
export type Probe = (...args: Parameters<OffMainProbe>) => Promise<unknown>;

/** Id of the session the fixture homes on the worker. */
export const WORKER_AGENT_ID = "Worker";

/** How long main's event loop is held while it serves the worker's read. */
export const HOLD_MS = 2_000;

/** A worker whose event loop stopped for at least this long waited for the hold. */
export const WAITED_MS = HOLD_MS / 2;

/** Per-row deadline: the hold, the worker's start, and slack for a loaded host. */
export const ROW_TIMEOUT_MS = HOLD_MS + 20_000;

/** The method name RpcLink gives a call on an exported object (`OBJ_METHOD`, rpc.ts); its args are [id, method, …]. */
const OBJECT_CALL = "\u0000obj";

/** The method name RpcLink gives a call of an exported function (`FN_METHOD`, rpc.ts); its args are [id, …]. */
const FUNCTION_FRAME = "\u0000fn";

/** What the gate calls the worker's call of a function main sent it, such as a getter of main's `local://` options. */
export const FUNCTION_CALL = "(function)";

/** Main-side halves of the services the fixture installs, in its order. */
const SERVICES: readonly ThreadService[] = [
	identityThreadService,
	agentsThreadService,
	asyncJobsThreadService,
	integrationsThreadService,
];

/**
 * Hold main's event loop for `ms`, as a long synchronous task on main does. A real hold, not fake time: what the rows
 * measure is whether the worker waits for main's loop.
 */
function blockMain(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The method of a worker's call on one of main's exported objects (job manager, registry, bus), or
 * {@link FUNCTION_CALL} for its call of one of main's functions; undefined for any other frame.
 */
function calledMethod(frame: RpcFrame): string | undefined {
	if (frame.t !== "call" && frame.t !== "sync") return undefined;
	return targetMethod(frame);
}

/** The method a worker's call or notification names on main's objects or functions (see {@link calledMethod}). */
function targetMethod(frame: { m: string; a: unknown[] }): string | undefined {
	if (frame.m === FUNCTION_FRAME) return FUNCTION_CALL;
	if (frame.m !== OBJECT_CALL) return undefined;
	const method = frame.a[1];
	return typeof method === "string" ? method : undefined;
}

/**
 * Main's side of the worker's link. It counts the worker's calls on main's objects and functions by method (see
 * {@link calledMethod}), holds main's loop while it serves a chosen one, answers a chosen one late with its loop free,
 * and runs a chosen step right after main served one (its reply goes out a microtask later).
 */
export class MainGate {
	/** Methods of the worker's calls main served, in order. */
	readonly served: string[] = [];
	/** Methods of the worker's blocking calls (`callSync`) main served, in order: each held the whole worker. */
	readonly blocking: string[] = [];
	/** Methods of the worker's notifications to main's objects and functions main served, in order; never held. */
	readonly notes: string[] = [];
	/** The method main is serving for the worker now; undefined outside those calls. */
	serving: string | undefined;
	readonly #holds = new Map<string, number>();
	readonly #holdsEvery = new Set<string>();
	readonly #after = new Map<string, () => void>();
	readonly #defers = new Map<string, number>();

	/** Hold main while it serves the worker's `nth` call of `method` from now. */
	hold(method: string, nth = 1): void {
		this.#holds.set(method, this.#count(method) + nth);
	}

	/** Hold main while it serves each call of `method` the worker makes from now. */
	holdEvery(method: string): void {
		this.#holdsEvery.add(method);
	}

	/**
	 * Answer the worker's next call of `method` `ms` after main received it, with main's loop free meanwhile: main
	 * serves the worker's later calls first, as it answers a call whose answer comes late.
	 */
	deferNext(method: string, ms: number): void {
		this.#defers.set(method, ms);
	}

	/** How many calls of `method` main served for the worker. */
	count(method: string): number {
		return this.#count(method);
	}

	/** Run `step` on main right after it served the worker's next call of `method`, before the reply goes out. */
	afterServing(method: string, step: () => void): void {
		this.#after.set(method, step);
	}

	receive(frame: RpcFrame, handler: (frame: RpcFrame) => void): void {
		const method = calledMethod(frame);
		if (method === undefined) {
			const noted = frame.t === "note" ? targetMethod(frame) : undefined;
			if (noted !== undefined) this.notes.push(noted);
			handler(frame);
			return;
		}
		this.served.push(method);
		if (frame.t === "sync") this.blocking.push(method);
		const deferMs = this.#defers.get(method);
		if (deferMs !== undefined) {
			this.#defers.delete(method);
			setTimeout(() => this.#serve(method, frame, handler), deferMs);
			return;
		}
		if (this.#holds.get(method) === this.#count(method)) {
			this.#holds.delete(method);
			blockMain(HOLD_MS);
		} else if (this.#holdsEvery.has(method)) blockMain(HOLD_MS);
		this.#serve(method, frame, handler);
	}

	#serve(method: string, frame: RpcFrame, handler: (frame: RpcFrame) => void): void {
		this.serving = method;
		try {
			handler(frame);
		} finally {
			this.serving = undefined;
		}
		const step = this.#after.get(method);
		if (step) {
			this.#after.delete(method);
			step();
		}
	}

	#count(method: string): number {
		return this.served.filter(served => served === method).length;
	}
}

export interface Started {
	probe: Probe;
	gate: MainGate;
	manager: AsyncJobManager;
	/** The longest gap in the worker's event loop while it opened its session; set only with `StartOptions.atOpen`. */
	openGapMs?: number;
}

/** What a test file that uses the fixture worker gets; everything it starts is torn down after each test. */
export interface OffMainWorkers {
	/** Start the fixture worker (see {@link startWorker}). */
	/** `interactive`: the worker session's background lifecycle; `maxRunningJobs`: main's manager's job cap. */
	start(options?: StartOptions): Promise<Started>;
	/** A real session of main's on a mock model, for the agent `id`. */
	mainSession(id: string): Promise<AgentSession>;
}

/** For the calling test file: reset the agent globals and mocks around each test; see {@link OffMainWorkers}. */
export function useOffMainWorker(): OffMainWorkers {
	const cleanups = useAgentGlobals();
	afterEach(() => {
		vi.restoreAllMocks();
	});
	return { start: options => startWorker(cleanups, options ?? {}), mainSession: id => mainSession(cleanups, id) };
}

async function mainSession(cleanups: Array<() => unknown>, id: string): Promise<AgentSession> {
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
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
	});
	cleanups.push(async () => {
		await session.dispose();
		authStorage.close();
	});
	return session;
}

/** Start the fixture worker, boot it with main's agents globals, and open its session on a fresh main job manager. */
/** See {@link OffMainWorkers.start}. */
export interface StartOptions {
	interactive?: boolean;
	maxRunningJobs?: number;
	/** Where the worker session keeps its session file; in memory without it. */
	sessionDir?: string;
	/** Set main's holds for the worker's session open, right before it; the open is then measured (`openGapMs`). */
	atOpen?: (gate: MainGate) => void;
}

async function startWorker(cleanups: Array<() => unknown>, options: StartOptions): Promise<Started> {
	const url = new URL("../fixtures/worker-off-main-worker.ts", import.meta.url);
	const worker = new Worker(url.href, { type: "module" });
	const crashed = Promise.withResolvers<never>();
	crashed.promise.catch(() => {});
	worker.addEventListener("error", event => crashed.reject(new Error(`worker crashed: ${event.message}`)));
	const channel = new MessageChannel();
	const counter = new SharedArrayBuffer(4);
	const ready = Promise.withResolvers<void>();
	const onReady = (event: MessageEvent): void => {
		if (!event.data?.ready) return;
		worker.removeEventListener("message", onReady);
		ready.resolve();
	};
	worker.addEventListener("message", onReady);
	worker.postMessage({ sync: channel.port2, counter }, [channel.port2]);
	await ready.promise;
	const gate = new MainGate();
	const link = new RpcLink<SubagentMainApi, SubagentWorkerApi>(
		{
			send: frame => worker.postMessage(frame),
			listen: handler => {
				const listener = (event: MessageEvent<RpcFrame>): void => gate.receive(event.data, handler);
				worker.addEventListener("message", listener);
				return () => worker.removeEventListener("message", listener);
			},
		},
		{ name: "main↔w1", syncReplies: { port: channel.port1, counter: new Int32Array(counter) } },
	);
	const peer: WorkerPeer = { threadId: "w1", link };
	for (const service of SERVICES) service.installMain?.(peer);
	const manager = new AsyncJobManager({ maxRunningJobs: options.maxRunningJobs });
	cleanups.push(async () => {
		for (const service of SERVICES) service.onWorkerExit?.(peer, "test end");
		link.close("test end");
		worker.terminate();
		await manager.dispose({ timeoutMs: 100 });
	});
	let registered: Probe | undefined;
	await link.call("boot", {
		agents: agentsThreadService.globals?.(peer),
		probe: (probe: Probe) => {
			registered = probe;
		},
	});
	if (!registered) throw new Error("fixture did not register its probe");
	const inner = registered;
	const probe: Probe = (...args) => Promise.race([inner(...args), crashed.promise]);
	const open = (): Promise<unknown> => probe("open", manager, options.interactive === true, options.sessionDir);
	if (!options.atOpen) {
		await open();
		return { probe, gate, manager };
	}
	options.atOpen(gate);
	const { longestGapMs } = await measured(probe, open);
	return { probe, gate, manager, openGapMs: longestGapMs };
}

/** Run `step` while the worker measures its event loop; the longest gap between its timer's ticks, in ms. */
export async function measured<T>(probe: Probe, step: () => Promise<T>): Promise<{ value: T; longestGapMs: number }> {
	await probe("meterStart");
	const value = await step();
	return { value, longestGapMs: Number(await probe("meterStop")) };
}

export async function queued(probe: Probe): Promise<QueuedEntry[]> {
	const entries = await probe("queued");
	if (!Array.isArray(entries)) throw new Error("queued entries missing");
	return entries;
}

/**
 * Until each job of `ids` has ended, no wave holds its result back, and main has no delivery of it queued or in
 * flight: its result went to the worker's session, and that delivery settled.
 */
export async function deliveriesSettled(manager: AsyncJobManager, ids: readonly string[]): Promise<void> {
	await waitFor(() =>
		ids.every(id => {
			const job = manager.getJob(id);
			const ended = job === undefined || (job.status !== "running" && job.waveHeldUntil === undefined);
			return ended && !manager.isDeliveryPending(id);
		}),
	);
}

/** How many times the worker session queued `kind` for job `id`. */
export async function queuedCount(probe: Probe, kind: string, id: string): Promise<number> {
	return (await queued(probe)).filter(entry => entry.kind === kind && entry.id === id).length;
}

/**
 * A job of main owned by the worker's agent, running until the returned `finish` is called or it is cancelled. The
 * options give its delivery group, its id (a fresh id by default), its output streams and the tool call that
 * launched it.
 */
export function ownedJob(
	manager: AsyncJobManager,
	label: string,
	options: Pick<AsyncJobRegisterOptions, "deliveryGroup" | "id" | "outputs" | "toolCallId"> = {},
) {
	const done = Promise.withResolvers<string>();
	const run = ({ signal }: AsyncJobRunContext): Promise<string> => {
		signal.addEventListener("abort", () => done.reject(signal.reason), { once: true });
		return done.promise;
	};
	const jobId = manager.register("bash", label, run, { ownerId: WORKER_AGENT_ID, ...options });
	return { id: jobId, finish: (text: string) => done.resolve(text) };
}
