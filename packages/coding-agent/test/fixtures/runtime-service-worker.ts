import { type MessagePort, parentPort } from "node:worker_threads";
import { raceJobSettlement, ToolCallBackgrounder } from "../../src/async/auto-background";
import {
	ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
	type AsyncJobManagerApi,
	type AsyncJobRegisterOptions,
	type AsyncJobRegistrationRef,
	type AsyncJobRun,
	type AsyncJobRunResult,
} from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { runEvalWait } from "../../src/eval/handle-bridge";
import type { JsStatusEvent } from "../../src/eval/js/shared/types";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { ProcProtocolHandler } from "../../src/internal-urls/proc-protocol";
import { IrcBus, type IrcBusApi } from "../../src/irc/bus";
import { TextTap } from "../../src/job-widgets/text-tap";
import type { ArtifactManagerApi } from "../../src/session/artifacts";
import { CostCapError, type CostGateApi } from "../../src/session/cost-gate";
import type { SubagentMainApi, SubagentWorkerApi, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { RemoteAsyncJob, RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { runtimeThreadService } from "../../src/thread/services/runtime";
import { RemoteArtifactManager, RemoteCostGate, RemoteEventBus } from "../../src/thread/services/runtime-remote";
import { settingsThreadService } from "../../src/thread/services/settings";
import type { ToolSession } from "../../src/tools";
import { EventBus, emitSubagentFrame } from "../../src/utils/event-bus";
import { collectGarbage } from "../helpers/heap-snapshot";
import { inspectedResult } from "../helpers/job-result";

/** Worker-side probe the test calls through the function it registers at boot. */
export type RuntimeProbe = (op: string, ...args: unknown[]) => unknown;

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

interface Body {
	/** The sources the job's widget inputs offer now; `dropSources` empties it, as an evicted child job does. */
	offered?: TextTap[];
	finish: PromiseWithResolvers<string | AsyncJobRunResult>;
	signal?: AbortSignal;
	report?: (text: string, assignment?: string) => Promise<void>;
	tap?: TextTap;
	/** Set by `registerJob` instead of `tap`: only the product's holders keep the job's tap alive. */
	tapRef?: WeakRef<TextTap>;
}

const bodies = new Map<string, Body>();
const deliveries: unknown[] = [];
const events: unknown[] = [];
const waitStarts = new Map<string, PromiseWithResolvers<void>>();

function waitStart(id: string): PromiseWithResolvers<void> {
	let started = waitStarts.get(id);
	if (!started) {
		started = Promise.withResolvers<void>();
		waitStarts.set(id, started);
	}
	return started;
}

function manager(value: unknown): AsyncJobManagerApi {
	if (!(value instanceof RemoteAsyncJobManager)) throw new Error("expected a remote job manager");
	return value;
}

function body(id: unknown): Body {
	const found = typeof id === "string" ? bodies.get(id) : undefined;
	if (!found) throw new Error(`no job body ${String(id)}`);
	return found;
}

function bus(value: unknown): EventBus | undefined {
	if (value === undefined || value === null) return undefined;
	if (!(value instanceof EventBus)) throw new Error("expected an event bus");
	return value;
}

function registerBody(jobs: AsyncJobManagerApi, ownerId: string, withInputs: boolean): string {
	const entry: Body = { finish: Promise.withResolvers() };
	const tap = withInputs ? new TextTap("out", "fixture output") : undefined;
	entry.tap = tap;
	entry.offered = tap ? [tap] : [];
	const id = jobs.register(
		"bash",
		"fixture job",
		async ({ signal, reportProgress, markRunning }) => {
			entry.signal = signal;
			entry.report = (text, assignment) =>
				reportProgress(text, assignment ? { progress: [{ assignment }] } : undefined);
			markRunning();
			const aborted = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
			try {
				return await Promise.race([entry.finish.promise, aborted.promise]);
			} finally {
				tap?.close();
			}
		},
		{
			ownerId,
			...(tap
				? {
						process: { command: "fixture --run", cwd: "/fixture", pids: () => [4242] },
						widgetInputs: {
							sources: () => entry.offered ?? [],
							brief: () => ({ kind: "bash" as const, command: "fixture --run" }),
						},
					}
				: {}),
		},
	);
	bodies.set(id, entry);
	return id;
}

/** Options of the `registerJob` probe. */
interface JobOptions {
	id?: string;
	foreground?: boolean;
	/** Give the job a process and a tap as its widget inputs, which this fixture holds only weakly. */
	inputs?: boolean;
}

function jobOptions(value: unknown): JobOptions {
	if (typeof value !== "object" || value === null) return {};
	const id = Reflect.get(value, "id");
	return {
		id: typeof id === "string" ? id : undefined,
		foreground: Reflect.get(value, "foreground") === true,
		inputs: Reflect.get(value, "inputs") === true,
	};
}

function registrationRefs(value: unknown): AsyncJobRegistrationRef[] {
	if (!Array.isArray(value)) throw new Error("expected registration refs");
	return value.map(ref => {
		const id: unknown = Reflect.get(ref, "id");
		const registration: unknown = Reflect.get(ref, "registration");
		if (typeof id !== "string" || typeof registration !== "string") throw new Error("expected a registration ref");
		return { id, registration };
	});
}

/**
 * A body that keeps its run context past its end, as a body may (here through `entry.report`), and
 * reaches its tap only through `entry.tapRef`. Built apart from the tap, so no closure it leaves
 * behind has the tap in its scope.
 */
function heldContextBody(entry: Body): AsyncJobRun {
	return async ({ signal, reportProgress, markRunning }) => {
		entry.signal = signal;
		entry.report = (text, assignment) =>
			reportProgress(text, assignment ? { progress: [{ assignment }] } : undefined);
		markRunning();
		const aborted = Promise.withResolvers<never>();
		signal.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
		try {
			return await Promise.race([entry.finish.promise, aborted.promise]);
		} finally {
			entry.tapRef?.deref()?.close();
		}
	};
}

/** Live inputs over a tap that `entry` holds only through a `WeakRef`. */
function weakTapInputs(entry: Body): Pick<AsyncJobRegisterOptions, "process" | "widgetInputs"> {
	const tap = new TextTap("out", "fixture output");
	entry.tapRef = new WeakRef(tap);
	return {
		process: { command: "fixture --run", cwd: "/fixture", pids: () => [4242] },
		widgetInputs: {
			sources: () => [tap],
			brief: () => ({ kind: "bash" as const, command: "fixture --run" }),
		},
	};
}

function registerJob(jobs: AsyncJobManagerApi, ownerId: string, options: JobOptions): string {
	const entry: Body = { finish: Promise.withResolvers() };
	const id = jobs.register("bash", "fixture job", heldContextBody(entry), {
		ownerId,
		id: options.id,
		foreground: options.foreground,
		...(options.inputs ? weakTapInputs(entry) : {}),
	});
	bodies.set(id, entry);
	return id;
}

const probe: RuntimeProbe = async (op, ...args) => {
	switch (op) {
		case "procKill": {
			// `proc://<id>/kill` as agent `args[1]` of this worker writes it, through the worker's manager of `args[0]`.
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated({ "launch.enabled": false }),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getAgentId: () => String(args[1]),
				asyncJobManager: manager(args[0]),
			};
			return new ProcProtocolHandler().write(parseInternalUrl(`proc://${String(args[2])}/kill`), "", { session });
		}
		case "plainRefusingSink": {
			// Owner `args[1]`'s delivery sink of the manager of `args[0]` refuses every result for conversation `args[2]`,
			// so a result goes to the owner as a report sent from here on this worker's own bus.
			manager(args[0]).registerDeliverySink(
				String(args[1]),
				() => {
					throw new Error("wrong conversation accepted the result");
				},
				{ instanceId: () => String(args[2]) },
			);
			return true;
		}
		case "refusingSink": {
			// This worker's bus sends through main's bus (`args[3]`, a function of main, as the agents service's bus does),
			// and owner `args[1]`'s delivery sink of the manager of `args[0]` refuses every result, so a result goes to
			// the owner as a report sent from here.
			if (typeof args[3] !== "function") throw new Error("refusingSink: no send on main");
			const sendOnMain = args[3] as IrcBusApi["send"];
			class SendOnMain extends IrcBus {
				override send(...params: Parameters<IrcBusApi["send"]>): ReturnType<IrcBusApi["send"]> {
					return sendOnMain(...params);
				}
			}
			IrcBus.installGlobal(new SendOnMain());
			manager(args[0]).registerDeliverySink(
				String(args[1]),
				() => {
					throw new Error("the sink refuses the result");
				},
				{ instanceId: () => String(args[2]) },
			);
			return true;
		}
		case "noop":
			return true;
		case "register":
			return registerBody(manager(args[0]), String(args[1]), args[2] === true);
		case "progress":
			await body(args[0]).report?.(String(args[1]), typeof args[2] === "string" ? args[2] : undefined);
			return true;
		case "finish":
			body(args[0]).finish.resolve(String(args[1]));
			return true;
		case "append":
			body(args[0]).tap?.append(String(args[1]));
			return true;
		case "dropSources":
			body(args[0]).offered = [];
			return true;
		case "abortState": {
			const signal = body(args[0]).signal;
			return {
				aborted: signal?.aborted === true,
				shutdown: signal?.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
			};
		}
		case "awaitJob": {
			const jobs = manager(args[0]);
			const job = jobs.getJob(String(args[1]));
			if (!job) return null;
			const aborted = job.abortController.signal.aborted;
			await job.promise;
			const settled = jobs.getJob(String(args[1]));
			return {
				isRow: job instanceof RemoteAsyncJob,
				abortedBefore: aborted,
				abortedAfter: job.abortController.signal.aborted,
				status: settled?.status,
				// The worker's row carries no result: the worker's manager inspects main's.
				resultText: inspectedResult(jobs, settled)?.text,
			};
		}
		case "awaitWaitStart": {
			await waitStart(String(args[0])).promise;
			return true;
		}
		case "evalWait":
		case "evalWaitProgress": {
			const jobs = manager(args[0]);
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getAgentId: () => String(args[1]),
				asyncJobManager: jobs,
			};
			const items = args.slice(2).map(id => ({ kind: "agent", id: String(id) }));
			const statusEvents: JsStatusEvent[] = [];
			const pending = runEvalWait(
				{ items, timeoutMs: 5_000 },
				{ session, emitStatus: op === "evalWaitProgress" ? event => statusEvents.push(event) : undefined },
			);
			for (const item of items) waitStart(item.id).resolve();
			const result = await pending;
			return op === "evalWaitProgress"
				? { result, progress: statusEvents.filter(event => event.op === "agent") }
				: result;
		}
		case "localInputs": {
			const job = manager(args[0]).getJob(String(args[1]));
			return { hasWidgetInputs: job?.widgetInputs !== undefined, pids: job?.process?.pids() ?? null };
		}
		case "listedInputs": {
			const job = manager(args[0])
				.getAllJobs()
				.find(row => row.id === String(args[1]));
			return job ? { hasWidgetInputs: job.widgetInputs !== undefined, pids: job.process?.pids() ?? null } : null;
		}
		case "publishCompleted":
			return manager(args[0]).publishCompleted(
				"task",
				"fixture result",
				{ text: String(args[2]) },
				{
					id: String(args[1]),
					ownerId: "Worker",
				},
			);
		case "registerJob":
			return registerJob(manager(args[0]), String(args[1]), jobOptions(args[2]));
		case "backgroundToolCall": {
			const jobs = manager(args[0]);
			const jobId = String(args[1]);
			const sessionId = "Worker";
			const toolCallId = "fixture-call";
			const backgrounder = new ToolCallBackgrounder({
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionId: () => sessionId,
				getSessionSpawns: () => null,
			});
			const abort = new AbortController();
			const wait = raceJobSettlement(body(jobId).finish.promise, 30_000, abort.signal, undefined, {
				backgrounder,
				sessionId,
				toolCallId,
				manager: jobs,
				jobId,
				canPromote: () => true,
				onBackground: () => {},
			});
			try {
				return backgrounder.backgroundToolCall(sessionId, toolCallId);
			} finally {
				abort.abort();
				await wait;
			}
		}
		case "appendHeld":
			body(args[0]).tapRef?.deref()?.append(String(args[1]));
			return true;
		case "releaseForeground":
			manager(args[0]).releaseForegroundJob(String(args[1]));
			return true;
		case "gc":
			await collectGarbage();
			return true;
		case "tapAlive":
			return body(args[0]).tapRef?.deref() !== undefined;
		case "localSources": {
			const job = manager(args[0]).getJob(String(args[1]));
			const sources = job?.widgetInputs?.sources() ?? [];
			return sources.map(source => {
				const { text, open } = source.read(0);
				return { text, open };
			});
		}
		case "cancelAllShutdown":
			manager(args[0]).cancelAll(undefined, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
			return true;
		case "sink":
			manager(args[0]).registerDeliverySink(String(args[1]), (jobId, text, job) => {
				deliveries.push({ jobId, text, status: job?.status, isRow: job instanceof RemoteAsyncJob });
			});
			return true;
		case "registrationSink": {
			const jobs = manager(args[0]);
			// Asks main while main waits on this very delivery, as a worker-homed session's check does.
			jobs.registerDeliverySink(String(args[1]), (jobId, text, job) => {
				const registration = job?.registration;
				deliveries.push({ jobId, text, registration, retired: jobs.isRegistrationRetired(registration) });
			});
			return true;
		}
		case "ownedRegistrations":
			return manager(args[0]).getOwnedRegistrations(String(args[1]));
		case "retireRegistrations":
			manager(args[0]).retireRegistrations(registrationRefs(args[1]), String(args[2]));
			return true;
		case "isRegistrationRetired":
			return manager(args[0]).isRegistrationRetired(typeof args[1] === "string" ? args[1] : undefined);
		case "deliveries":
			return deliveries.splice(0);
		case "cost": {
			const gate = costGate(args[0]);
			gate.record(Number(args[1]));
			let capError = false;
			try {
				gate.admit();
			} catch (error) {
				capError = error instanceof CostCapError;
			}
			return { spent: gate.spent, capped: gate.capped, capError };
		}
		case "emit":
			emitSubagentFrame(bus(args[0]), bus(args[1]), String(args[2]), args[3]);
			return { same: args[0] === args[1], remote: args[0] instanceof RemoteEventBus };
		case "hasListeners":
			return bus(args[0])?.hasListeners(String(args[1])) ?? false;
		case "listen":
			bus(args[0])?.on(String(args[1]), data => {
				events.push(data);
			});
			return true;
		case "events":
			return events.splice(0);
		case "allocate": {
			const artifacts = artifactManager(args[0]);
			const ids: number[] = [];
			const count = Number(args[1]);
			for (let i = 0; i < count; i++) {
				ids.push(artifacts.allocateId());
				// Interleave with the other worker's allocations.
				if (i % 5 === 0) await Bun.sleep(0);
			}
			return ids;
		}
		case "save": {
			const artifacts = artifactManager(args[0]);
			const id = await artifacts.save(String(args[1]), "fixture");
			return { id, dir: artifacts.dir };
		}
		case "storage": {
			const target = args[0];
			if (!(target instanceof Settings)) throw new Error("expected settings");
			const storage = target.getStorage();
			if (!storage) return { isNull: true };
			storage.setCache("fixture:key", "fixture-value", Math.floor(Date.now() / 1000) + 3_600);
			storage.recordModelUsage("fixture/model");
			return { isNull: false, cache: storage.getCache("fixture:key"), usage: storage.getModelUsageOrder()[0] };
		}
		default:
			throw new Error(`unknown probe ${op}`);
	}
};

function costGate(value: unknown): CostGateApi {
	if (!(value instanceof RemoteCostGate)) throw new Error("expected a remote cost gate");
	return value;
}

function artifactManager(value: unknown): ArtifactManagerApi {
	if (!(value instanceof RemoteArtifactManager)) throw new Error("expected a remote artifact manager");
	return value;
}

function isRegister(value: unknown): value is (probe: RuntimeProbe) => Promise<void> {
	return typeof value === "function";
}

port.once("message", async (init: { sync: MessagePort; counter: SharedArrayBuffer; agents?: true }) => {
	// With `agents`, the identity and agents services too, as a subagent worker has them (its `IrcBus.global()` is a
	// `RemoteIrcBus`), all in the product's order. The list comes from the services index, loaded before any service
	// module of its import cycle, and only in those workers: a static import would load the whole index, agent sessions
	// included, into every worker of this shared fixture.
	let services: readonly ThreadService[] = [settingsThreadService, runtimeThreadService, asyncJobsThreadService];
	let agentsService: ThreadService | undefined;
	if (init.agents) {
		const { THREAD_SERVICES } = await import("../../src/thread/services/index");
		const names = new Set(["identity", "agents", ...services.map(service => service.name)]);
		services = THREAD_SERVICES.filter(service => names.has(service.name));
		agentsService = services.find(service => service.name === "agents");
	}
	const link: WorkerThreadLink = new RpcLink<SubagentWorkerApi, SubagentMainApi>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "runtime-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	for (const service of services) service.installWorker?.(link);
	link.handle("boot", async globals => {
		await settingsThreadService.boot?.(globals.settings, link);
		await agentsService?.boot?.(globals.agents, link);
		const register = globals.probe;
		if (!isRegister(register)) throw new Error("boot expects a probe registrar");
		await register(probe);
	});
	link.handle("ping", nonce => nonce);
	port.postMessage({ ready: true });
});
