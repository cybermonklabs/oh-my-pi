/**
 * The root `AsyncJobManager` across subagent worker links (kind
 * `"async-job-manager"`, protocol in `./async-jobs-protocol`).
 *
 * Main side: every manager crossing to a worker is served by reference. Job ids,
 * rows, the running-job cap, delivery queues and sinks stay on the root's
 * manager; a worker-registered job's body runs in the worker (its `run`
 * function crosses), and main's cancellation aborts it through the run
 * context's signal. Delivery sinks, settle listeners and widget subscriptions a
 * worker registered are dropped when it exits, so owned deliveries dead-letter
 * exactly as for a disposed in-process session.
 *
 * A worker job's `process` and `widgetInputs` arrive as a {@link WireJobFeed};
 * {@link JobFeedMirror} keeps the latest pids, brief and source text main
 * pulled (each synchronous read starts one background pull) or the body pushed
 * as it settled, so the widget registry's final read sees the job's last output.
 *
 * Worker side: see `./async-jobs-remote`.
 */
import { errorText, logger } from "@oh-my-pi/pi-utils";
import {
	type AsyncJob,
	AsyncJobError,
	AsyncJobManager,
	type AsyncJobProcess,
	type AsyncJobRegisterOptions,
	type AsyncJobType,
} from "../../async/job-manager";
import type { RetainedArtifacts } from "../../async/retained-artifacts";
import { TextTap } from "../../job-widgets/text-tap";
import type { JobTextSource, JobWidgetBrief, JobWidgetInputs } from "../../job-widgets/types";
import { computeOwnerWake } from "../../session/owner-wake";
import { registerRpcError, type RpcServe } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import {
	ASYNC_JOB_MANAGER_KIND,
	type AsyncJobManagerProtocol,
	type AsyncJobWire,
	fromWireReason,
	type JobFeedDelta,
	toWireSignal,
	type WireJobFeed,
	type WireJobRun,
	type WireRegisterOptions,
	type WireRunContext,
} from "./async-jobs-protocol";
import { RemoteAsyncJobManager } from "./async-jobs-remote";
import { ignoreSettle, PeerCleanups } from "./support";

registerRpcError("AsyncJobError", message => new AsyncJobError(message));

// ─────────────────────────────────────────────────────────────────────────────
// Main side
// ─────────────────────────────────────────────────────────────────────────────

/** Main-side mirror of a worker job's process. */
class MirroredProcess implements AsyncJobProcess {
	constructor(
		readonly command: string,
		readonly cwd: string,
		readonly mirror: JobFeedMirror,
		readonly adoptablePid?: number,
	) {}

	pids(): readonly number[] {
		this.mirror.refresh();
		return this.mirror.pids;
	}
}

/** Main-side mirror of one worker widget source: the text received so far. */
class MirroredSource extends TextTap {}

/** Latest data of a worker job's {@link WireJobFeed}; implements its widget inputs over it. */
class JobFeedMirror implements JobWidgetInputs {
	readonly process: MirroredProcess | undefined;
	readonly widgetInputs: JobWidgetInputs | undefined;
	pids: readonly number[] = [];
	#brief: JobWidgetBrief | undefined;
	readonly #sources = new Map<string, MirroredSource>();
	/** Per source, the worker's offset where the text kept here ends; a resend before it adds nothing. */
	readonly #held = new Map<string, number>();
	readonly #pull: WireJobFeed["pull"];
	/** The `seq` of the last pulled delta applied; the next pull acknowledges it. */
	#applied: number | undefined;
	#pulling = false;
	/** A pull failed (a closed link): no more pulls, but the job's final delta still lands. */
	#pullsStopped = false;
	/** The job ended: the data kept is final, and nothing changes it. */
	#sealed = false;

	constructor(feed: WireJobFeed) {
		this.#pull = feed.pull;
		this.#brief = feed.brief;
		this.process = feed.process
			? new MirroredProcess(feed.process.command, feed.process.cwd, this, feed.process.adoptablePid)
			: undefined;
		this.widgetInputs = feed.brief ? this : undefined;
	}

	/** Start one background pull unless one is in flight, pulls stopped, or the job ended. */
	refresh(): void {
		if (this.#pulling || this.#pullsStopped || this.#sealed) return;
		this.#pulling = true;
		// A pull that fails to start or to apply ends the pulls: the widget keeps its last data until the final delta.
		Promise.try(() => this.#pull(this.#applied)).then(
			delta => {
				this.#pulling = false;
				try {
					this.apply(delta);
				} catch (error) {
					this.#pullsStopped = true;
					logger.warn("Worker job feed delta could not be applied", { error: errorText(error) });
				}
			},
			() => {
				// Closed link or dead worker: keep the last data, stop pulling.
				this.#pulling = false;
				this.#pullsStopped = true;
			},
		);
	}

	/** Adopt a delta; `final` is the settled body's last one, after which nothing changes the data. */
	apply(delta: JobFeedDelta, final = false): void {
		if (this.#sealed) return;
		if (delta.pids) this.pids = delta.pids;
		if (delta.brief) this.#brief = delta.brief;
		for (const id of delta.gone ?? []) {
			this.#sources.delete(id);
			this.#held.delete(id);
		}
		for (const source of delta.sources ?? []) {
			let mirror = this.#sources.get(source.id);
			if (!mirror || source.reset) {
				mirror = new MirroredSource(source.id, source.label);
				this.#sources.set(source.id, mirror);
				this.#held.delete(source.id);
			}
			const held = this.#held.get(source.id);
			const { from } = source;
			// A resend starts at or before the end of the text kept here: keep only what goes past it.
			const overlap = held !== undefined && from !== undefined ? Math.max(0, held - from) : 0;
			mirror.append(source.text.slice(overlap));
			if (from !== undefined) this.#held.set(source.id, Math.max(held ?? 0, from + source.text.length));
			if (!source.open) mirror.close();
		}
		if (delta.seq !== undefined) this.#applied = delta.seq;
		if (final) this.seal();
	}

	/**
	 * Freeze the data kept so far: the job ended, with or without its final delta. A pull still in flight lands on
	 * a sealed mirror and changes nothing.
	 */
	seal(): void {
		this.#sealed = true;
		this.pids = [];
		for (const mirror of this.#sources.values()) mirror.close();
	}

	sources(): readonly JobTextSource[] {
		this.refresh();
		return Array.from(this.#sources.values());
	}

	brief(): JobWidgetBrief {
		this.refresh();
		if (!this.#brief) throw new Error("Job has no widget brief");
		return this.#brief;
	}
}

/**
 * Longest wait for a worker's release of a job's retained artifacts. Past it main stops holding the worker for them
 * and logs that the release did not answer, so a disposal on the worker that never settles cannot keep the worker
 * alive. This bounds main's wait; it does not keep the worker alive. Stated limit: no release is promised a minimum
 * time. A worker main no longer holds retires after the pool's idle delay with no load (`DEFAULT_IDLE_MS`, 60 s,
 * thread/subagent-worker.ts:60 and :592-596), and retirement exits the thread at once
 * (thread/subagent-worker-entry.ts:100): a cleanup still running stops there, and its directory stays on disk. When
 * main holds the worker for the files as the release starts, the default delay gives that cleanup about this deadline
 * plus 60 s. A release that starts without that hold (main never heard that the worker holds files; see `markHeld`)
 * does not restart the worker's idle timer, a pool built with a shorter `idleMs` (thread/subagent-worker.ts:395)
 * gives less, and shutting down all subagent workers at process exit (thread/subagent-worker.ts:533-536, registered
 * at :650) ends every cleanup at once.
 */
export const workerArtifactRelease = { deadlineMs: 30_000 };

/**
 * Main's side of a worker job's retained artifacts. The worker's job keeps them in its own slot, bound to this row at
 * registration; the worker says when the slot first holds some, and main releases them through the worker. While
 * they are held, main holds the worker alive so the release can reach it: until the release answers, its deadline
 * passes ({@link workerArtifactRelease}), or the worker exits.
 */
class MirroredRetainedArtifacts implements RetainedArtifacts {
	readonly #release: () => Promise<void>;
	readonly #holdWorker: () => (() => void) | undefined;
	readonly #onReleased: () => void;
	#held = false;
	#released = false;
	#workerHold: (() => void) | undefined;

	constructor(release: () => Promise<void>, holdWorker: () => (() => void) | undefined, onReleased: () => void) {
		this.#release = release;
		this.#holdWorker = holdWorker;
		this.#onReleased = onReleased;
	}

	get held(): boolean {
		return this.#held;
	}

	/** The worker's slot holds artifacts now. */
	markHeld(): void {
		if (this.#held || this.#released) return;
		this.#held = true;
		this.#workerHold = this.#holdWorker();
	}

	async release(): Promise<void> {
		this.#released = true;
		const { promise: late, resolve } = Promise.withResolvers<"late">();
		const timer = setTimeout(() => resolve("late"), workerArtifactRelease.deadlineMs);
		timer.unref();
		try {
			this.#onReleased();
			const answer = await Promise.race([Promise.try(this.#release).then(() => "done" as const), late]);
			if (answer === "late") {
				logger.warn("Worker did not answer the release of a job's retained artifacts; main lets it go", {
					deadlineMs: workerArtifactRelease.deadlineMs,
				});
			}
		} finally {
			clearTimeout(timer);
			const hold = this.#workerHold;
			this.#workerHold = undefined;
			hold?.();
		}
	}
}

/** A worker job's artifacts mirror as its registration left it: the row's id and the mirror. */
interface RetainedMirrorEntry {
	readonly id: string;
	readonly mirror: MirroredRetainedArtifacts;
}

/** A worker job's row as its registration left it: the row's id and a promise that resolves once the row settles. */
interface RowSettleEntry {
	readonly id: string;
	readonly settled: Promise<void>;
}

/** Cloneable projection of a main job row. */
export function toJobWire(job: AsyncJob): AsyncJobWire {
	const process = job.process;
	return {
		generation: job.generation,
		origin: job.origin,
		holdsRun: job.holdsRun,
		deadlineAt: job.deadlineAt,
		quietEligible: job.quietEligible,
		quiet: job.quiet,
		resultTail: job.resultTail,
		hasOutputs: job.outputs !== undefined,
		id: job.id,
		type: job.type,
		status: job.status,
		startTime: job.startTime,
		endTime: job.endTime,
		label: job.label,
		intent: job.intent,
		toolCallId: job.toolCallId,
		resultText: job.resultText,
		errorText: job.errorText,
		structured: job.structured,
		progressText: job.progressText,
		latestDetails: job.latestDetails,
		ownerId: job.ownerId,
		agentId: job.agentId,
		agentOutputPublished: job.agentOutputPublished,
		queued: job.queued,
		foreground: job.foreground,
		deliveryGroup: job.deliveryGroup,
		waveHeldUntil: job.waveHeldUntil,
		foregroundWindowSpent: job.foregroundWindowSpent,
		process: process
			? {
					command: process.command,
					cwd: process.cwd,
					adoptablePid: process.adoptablePid,
					// A mirror's cached pids: projecting must not pull from the worker that runs the job.
					pids:
						job.status !== "running"
							? []
							: process instanceof MirroredProcess
								? process.mirror.pids
								: [...process.pids()],
				}
			: undefined,
		hasWidgetInputs: job.widgetInputs !== undefined,
	};
}

function toJobWires(jobs: readonly AsyncJob[]): AsyncJobWire[] {
	return jobs.map(toJobWire);
}

/** Main-side registration options for a worker job. */
function mainRegisterOptions(options: WireRegisterOptions | undefined, feed: JobFeedMirror | undefined) {
	const result: AsyncJobRegisterOptions = {
		parentJob: options?.parentJob,
		origin: options?.origin,
		holdsRun: options?.holdsRun,
		deadlineAt: options?.deadlineAt,
		quietEligible: options?.quietEligible,
		startTime: options?.startTime,
		admitted: options?.admitted,
		outputs: options?.outputs,
		onRetire: options?.onRetire,
		id: options?.id,
		slug: options?.slug,
		ownerId: options?.ownerId,
		agentId: options?.agentId,
		onProgress: options?.onProgress,
		queued: options?.queued,
		foreground: options?.foreground,
		deliveryGroup: options?.deliveryGroup,
		noDeadline: options?.noDeadline,
		intent: options?.intent,
		toolCallId: options?.toolCallId,
		process: feed?.process,
		widgetInputs: feed?.widgetInputs,
	};
	return result;
}

/** Everything workers registered on main managers (sinks, listeners, subscriptions). */
let cleanups: PeerCleanups | undefined;

function serveManager(
	peer: WorkerPeer,
	subscriptions: PeerCleanups,
): RpcServe<AsyncJobManager, AsyncJobManagerProtocol> {
	const { threadId } = peer;
	/** Each worker job's artifacts mirror by row generation, kept from its registration until its release. */
	const retainedMirrors = new WeakMap<AsyncJobManager, Map<number, RetainedMirrorEntry>>();
	/** Each worker job's settle by row generation, kept from its registration until the row goes. */
	const rowSettles = new WeakMap<AsyncJobManager, Map<number, RowSettleEntry>>();
	/** Registers a worker's job on main's manager: main's row id and generation. */
	const register = (
		manager: AsyncJobManager,
		type: AsyncJobType,
		label: string,
		run: WireJobRun,
		options: WireRegisterOptions | undefined,
	): Pick<AsyncJob, "id" | "generation"> => {
		const feed = options?.feed ? new JobFeedMirror(options.feed) : undefined;
		const opts = mainRegisterOptions(options, feed);
		const release = options?.outputs && peer.retain?.();
		const stop = release && subscriptions.track(threadId, release);
		if (stop) {
			opts.onRetire = async () => {
				try {
					await options?.onRetire?.();
				} finally {
					stop();
				}
			};
		}
		const releaseRetained = options?.releaseRetainedArtifacts;
		let mirrors = retainedMirrors.get(manager);
		if (!mirrors) {
			mirrors = new Map();
			retainedMirrors.set(manager, mirrors);
		}
		const byGeneration = mirrors;
		let generation: number | undefined;
		let settles = rowSettles.get(manager);
		if (!settles) {
			settles = new Map();
			rowSettles.set(manager, settles);
		}
		const settlesByGeneration = settles;
		const rowSettled = Promise.withResolvers<void>();
		// The manager calls it once the row settles: main answers the worker's `whenSettled` with no lookup.
		opts.onSettled = () => {
			rowSettled.resolve();
		};
		// Kept until the row goes, so a wait that reaches main after the settle needs no lookup either.
		const retire = opts.onRetire;
		opts.onRetire = () => {
			if (generation !== undefined) settlesByGeneration.delete(generation);
			return retire?.();
		};
		const retained = releaseRetained
			? new MirroredRetainedArtifacts(
					releaseRetained,
					() => {
						const hold = peer.retain?.();
						return hold && subscriptions.track(threadId, hold);
					},
					() => {
						if (generation !== undefined) byGeneration.delete(generation);
					},
				)
			: undefined;
		if (retained) opts.retainedArtifacts = retained;
		try {
			// The receipt comes from the row `admit` inserted: no lookup after the insert can fail the registration.
			const receipt = manager.admit(
				type,
				label,
				async ctx => {
					try {
						return await run({
							jobId: ctx.jobId,
							signal: toWireSignal(ctx.signal),
							reportProgress: ctx.reportProgress,
							markRunning: ctx.markRunning,
							pushFeed: feed ? delta => feed.apply(delta, true) : undefined,
						} satisfies WireRunContext);
					} finally {
						// The job ended, with or without its final delta: keep the widget's last data as it is.
						feed?.seal();
					}
				},
				opts,
			);
			generation = receipt.generation;
			settlesByGeneration.set(receipt.generation, { id: receipt.id, settled: rowSettled.promise });
			if (retained) byGeneration.set(receipt.generation, { id: receipt.id, mirror: retained });
			return receipt;
		} catch (error) {
			stop?.();
			throw error;
		}
	};
	return {
		hasWidgets: manager => manager.widgets !== undefined,
		atCapacity: manager => manager.atCapacity,
		freezeProjectJobs: (manager, ownerId) => manager.freezeProjectJobs(ownerId),
		thawProjectJobs: (manager, ownerId) => manager.thawProjectJobs(ownerId),
		availableSlots: manager => manager.availableSlots,
		latestGeneration: manager => manager.latestGeneration,
		retireShellJob: (manager, id, generation) => manager.retireShellJob(id, generation),
		closeOwnerJobs: (manager, ownerId, lifecycle, reason) =>
			manager.closeOwnerJobs(ownerId, lifecycle, fromWireReason(reason)),
		notifyJob: (manager, batch) => manager.notifyJob(batch),
		listOutputs: (manager, id, generation) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) return job.outputs?.list();
		},
		readOutputLines: (manager, id, stream, request, generation) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) return job.outputs?.readLines(stream, request);
		},
		setEndTime: (manager, id, generation, time) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) job.endTime = time;
		},
		setResultTail: (manager, id, generation, tail) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) job.resultTail = tail;
		},
		recordJobEnd: (manager, id, generation, end) => {
			const job = manager.getJob(id);
			if (job?.generation !== generation) return;
			if (end.resultTail) job.resultTail = end.resultTail;
			job.endTime = end.endTime;
		},
		ownerWake: (manager, registry, agentId) => computeOwnerWake(manager, registry, agentId),
		onJobSettled: (manager, listener) =>
			subscriptions.track(
				threadId,
				manager.onJobSettled(() => ignoreSettle(listener())),
			),
		onDeliverySettled: (manager, listener) =>
			subscriptions.track(
				threadId,
				manager.onDeliverySettled(() => ignoreSettle(listener())),
			),
		onJobsChanged: (manager, listener, ids) =>
			subscriptions.track(
				threadId,
				manager.onJobsChanged(() => ignoreSettle(listener()), ids),
			),
		register: (manager, type, label, run, options) => register(manager, type, label, run, options),
		registerUnlessAtCapacity: (manager, type, label, run, options) =>
			manager.atCapacity ? undefined : register(manager, type, label, run, options),
		publishCompleted: (manager, type, label, result, options) =>
			manager.publishCompleted(type, label, result, options),
		publishFailed: (manager, type, label, errorText, options) =>
			manager.publishFailed(type, label, errorText, options),
		cancel: (manager, id, filter, options) => manager.cancel(id, filter, options),
		tellOwnerOfCancel: (manager, id) => manager.tellOwnerOfCancel(id),
		getJob: (manager, id) => {
			const job = manager.getJob(id);
			return job ? toJobWire(job) : undefined;
		},
		getRunningJobs: (manager, filter) => toJobWires(manager.getRunningJobs(filter)),
		getRecentJobs: (manager, limit, filter) => toJobWires(manager.getRecentJobs(limit, filter)),
		getAllJobs: (manager, filter) => toJobWires(manager.getAllJobs(filter)),
		backgroundJob: (manager, jobId, options) => manager.backgroundJob(jobId, options),
		releaseForegroundJob: (manager, jobId) => manager.releaseForegroundJob(jobId),
		setForegroundWindowSpent: (manager, jobId, generation, spent) => {
			const job = manager.getJob(jobId);
			if (job?.generation === generation) job.foregroundWindowSpent = spent;
		},
		getDeliveryState: (manager, filter, holdingOnly) => manager.getDeliveryState(filter, holdingOnly),
		hasPendingDeliveries: (manager, filter) => manager.hasPendingDeliveries(filter),
		watchJobs: (manager, jobIds) => manager.watchJobs(jobIds),
		unwatchJobs: (manager, jobIds) => manager.unwatchJobs(jobIds),
		acknowledgeDeliveries: (manager, jobIds) => manager.acknowledgeDeliveries(jobIds),
		consumeJobResults: (manager, jobIds) => manager.consumeJobResults(jobIds),
		consumeJobResultsAt: (manager, jobs) => manager.consumeJobResultsAt(jobs),
		isJobResultConsumed: (manager, jobId) => manager.isJobResultConsumed(jobId),
		cancelAll: (manager, filter, reason) => manager.cancelAll(filter, fromWireReason(reason)),
		transferJobs: (manager, fromOwnerId, ownerId) => manager.transferJobs(fromOwnerId, ownerId),
		evictCompletedJobs: (manager, filter) => manager.evictCompletedJobs(filter),
		releaseOwnerWaves: (manager, ownerId) => manager.releaseOwnerWaves(ownerId),
		getEvictedJob: (manager, id, filter) => manager.getEvictedJob(id, filter),
		getEvictedJobs: (manager, filter) => manager.getEvictedJobs(filter),
		waitForAll: manager => manager.waitForAll(),
		registerDeliverySink: (manager, ownerId, sink, notify, revoke) =>
			subscriptions.track(
				threadId,
				manager.registerDeliverySink(
					ownerId,
					(jobId, text, job) => sink(jobId, text, job ? toJobWire(job) : undefined),
					notify ? batch => ignoreSettle(notify(batch)) : undefined,
					revoke ? notice => ignoreSettle(revoke(notice)) : undefined,
				),
			),
		waitForOwnerJobs: (manager, ownerId, options) => manager.waitForOwnerJobs(ownerId, options),
		cancelAndReapOwnerJobs: (manager, ownerId, deadlineAt) => manager.cancelAndReapOwnerJobs(ownerId, deadlineAt),
		drainDeliveries: (manager, options) => manager.drainDeliveries(options),
		isDeliverySuppressed: (manager, jobId) => manager.isDeliverySuppressed(jobId),
		isDeliveryPending: (manager, jobId) => manager.isDeliveryPending(jobId),
		isDeliverySuperseded: (manager, jobId) => manager.isDeliverySuperseded(jobId),
		claimQueuedDeliveries: (manager, ownerId, entries) => manager.claimQueuedDeliveries(ownerId, entries),
		whenSettled: async (manager, jobId, generation) => {
			// A row this worker registered and the manager still holds: the settle its registration bound, no lookup.
			const entry = rowSettles.get(manager)?.get(generation);
			if (entry?.id === jobId) return await entry.settled;
			const job = manager.getJob(jobId);
			if (job?.generation === generation) await job.promise;
		},
		signal: (manager, jobId, generation) => {
			const job = manager.getJob(jobId);
			return job?.generation === generation ? toWireSignal(job.abortController.signal) : undefined;
		},
		retainedArtifactsHeld: (manager, jobId, generation) => {
			// Kept from the registration: no lookup of the row, which an evicted row or a reused id would defeat.
			const entry = retainedMirrors.get(manager)?.get(generation);
			if (entry?.id === jobId) entry.mirror.markHeld();
		},
		widgetView: (manager, jobId) => {
			const job = manager.getJob(jobId);
			return job ? manager.widgets?.view(job) : undefined;
		},
		widgetCaption: (manager, jobId) => {
			const job = manager.getJob(jobId);
			return job ? manager.widgets?.caption(job) : undefined;
		},
		widgetRequestCaption: (manager, jobId) => {
			const job = manager.getJob(jobId);
			if (job) manager.widgets?.requestCaption(job);
		},
		widgetSubscribe: (manager, listener) => {
			const widgets = manager.widgets;
			if (!widgets) return () => {};
			return subscriptions.track(
				threadId,
				widgets.subscribe(() => ignoreSettle(listener())),
			);
		},
		widgetForget: (manager, jobId) => manager.widgets?.forget(jobId),
	};
}

function installMain(peer: WorkerPeer): void {
	peer.link.exportClass<AsyncJobManager, AsyncJobManagerProtocol>(
		ASYNC_JOB_MANAGER_KIND,
		(value): value is AsyncJobManager => value instanceof AsyncJobManager,
		serveManager(peer, (cleanups ??= new PeerCleanups(ASYNC_JOB_MANAGER_KIND))),
	);
}

/**
 * Root `AsyncJobManager`s for subagent workers: main serves them by reference, workers use
 * {@link RemoteAsyncJobManager}. See the module doc.
 */
export const asyncJobsThreadService: ThreadService = {
	name: ASYNC_JOB_MANAGER_KIND,
	installMain,
	onWorkerExit: peer => cleanups?.release(peer.threadId),
	installWorker(link) {
		link.importClass<RemoteAsyncJobManager, AsyncJobManagerProtocol>(
			ASYNC_JOB_MANAGER_KIND,
			remote => new RemoteAsyncJobManager(remote),
		);
	},
};
