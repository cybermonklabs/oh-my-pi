/**
 * The root `AsyncJobManager` across subagent worker links (kind
 * `"async-job-manager"`, protocol in `./async-jobs-protocol`).
 *
 * Main side: every manager crossing to a worker is served by reference. Job ids,
 * rows, the running-job cap, delivery queues and sinks stay on the root's
 * manager; a worker-registered job's body runs in the worker (its `run`
 * function crosses), and main's cancellation aborts it through the run
 * context's signal. Closing a worker link revokes its offers and watches.
 *
 * A worker job's `process` and `widgetInputs` arrive as a {@link WireJobFeed};
 * {@link JobFeedMirror} keeps the latest pids, brief and source text main
 * pulled (each synchronous read starts one background pull) or the body pushed
 * as it settled, so the widget registry's final read sees the job's last output.
 *
 * Every row a worker registers carries a `registrationId` no other row has, so
 * the worker attaches its live inputs only to the row of its own registration,
 * never to a later job main gives the same id.
 *
 * The run context's `reportProgress`, `markRunning` and `pushFeed` reach main's
 * job row and its mirror only until the run settles ({@link workerRunContext}):
 * the worker keeps those callbacks for as long as its body keeps the context,
 * so they must not keep a released row and its mirror alive, and a call made
 * after the result arrived does nothing.
 *
 * Worker side: see `./async-jobs-remote`.
 */
import {
	type AsyncJob,
	AsyncJobError,
	AsyncJobManager,
	type AsyncJobProcess,
	type AsyncJobRegisterOptions,
	type AsyncJobRunContext,
} from "../../async/job-manager";
import type { ClaimToken, ResultId, ResultIdentity, ResultOwnerIdentity } from "../../async/result-custody";
import { TextTap } from "../../job-widgets/text-tap";
import type { JobTextSource, JobWidgetBrief, JobWidgetInputs } from "../../job-widgets/types";
import { registerRpcError, type RpcServe, rpcSync } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import {
	ASYNC_JOB_MANAGER_KIND,
	type AsyncJobManagerProtocol,
	type AsyncJobWire,
	fromWireReason,
	type JobFeedDelta,
	toWireSignal,
	type WireJobFeed,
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
	readonly #pull: WireJobFeed["pull"];
	#pulling = false;
	#done = false;

	constructor(feed: WireJobFeed) {
		this.#pull = feed.pull;
		this.#brief = feed.brief;
		this.process = feed.process ? new MirroredProcess(feed.process.command, feed.process.cwd, this) : undefined;
		this.widgetInputs = feed.brief ? this : undefined;
	}

	/** Start one background pull unless one is in flight or the job settled. */
	refresh(): void {
		if (this.#pulling || this.#done) return;
		this.#pulling = true;
		Promise.resolve(this.#pull()).then(
			delta => {
				this.#pulling = false;
				if (!this.#done) this.apply(delta);
			},
			() => {
				// Closed link or dead worker: keep the last data, stop pulling.
				this.#done = true;
			},
		);
	}

	/** Adopt a delta; `final` is the settled body's last one, after which no pulls run. */
	apply(delta: JobFeedDelta, final = false): void {
		if (delta.pids) this.pids = delta.pids;
		if (delta.brief) this.#brief = delta.brief;
		for (const id of delta.gone ?? []) this.#sources.delete(id);
		for (const source of delta.sources ?? []) {
			let mirror = this.#sources.get(source.id);
			if (!mirror || source.reset) {
				mirror = new MirroredSource(source.id, source.label);
				this.#sources.set(source.id, mirror);
			}
			mirror.append(source.text);
			if (!source.open) mirror.close();
		}
		if (final) {
			this.#done = true;
			this.pids = [];
			for (const mirror of this.#sources.values()) mirror.close();
		}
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

/** The registration id of each row registered from a worker (see {@link AsyncJobWire.registrationId}). */
const registrationIds = new WeakMap<AsyncJob, number>();
let nextRegistrationId = 1;

/** Cloneable projection of a main job row. */
export function toJobWire(job: AsyncJob): AsyncJobWire {
	const process = job.process;
	return {
		id: job.id,
		resultId: job.resultId,
		jobIncarnation: job.jobIncarnation,
		type: job.type,
		status: job.status,
		startTime: job.startTime,
		endTime: job.endTime,
		label: job.label,
		intent: job.intent,
		resultText: job.resultText,
		errorText: job.errorText,
		structured: job.structured,
		progressText: job.progressText,
		latestDetails: job.latestDetails,
		ownerId: job.ownerId,
		ownerBinding: job.ownerBinding,
		durableRunId: job.durableRunId,
		agentId: job.agentId,
		agentOutputPublished: job.agentOutputPublished,
		queued: job.queued,
		foreground: job.foreground,
		process: process
			? {
					command: process.command,
					cwd: process.cwd,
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
		registrationId: registrationIds.get(job),
	};
}

function toJobWires(jobs: readonly AsyncJob[]): AsyncJobWire[] {
	return jobs.map(toJobWire);
}

/** Main-side registration options for a worker job. */
function mainRegisterOptions(options: WireRegisterOptions | undefined, feed: JobFeedMirror | undefined) {
	const result: AsyncJobRegisterOptions = {
		id: options?.id,
		ownerId: options?.ownerId,
		ownerBinding: options?.ownerBinding,
		durableRunId: options?.durableRunId,
		messageFailureOwners: options?.messageFailureOwners,
		agentId: options?.agentId,
		onProgress: options?.onProgress,
		queued: options?.queued,
		alreadyRunning: options?.alreadyRunning,
		foreground: options?.foreground,
		aggregate: options?.aggregate,
		intent: options?.intent,
		process: feed?.process,
		widgetInputs: feed?.widgetInputs,
	};
	return result;
}

/** A worker job's run context as it crosses, and the cut that ends it. */
interface WorkerRunContext {
	readonly wire: WireRunContext;
	/** Cut the callbacks off main's run context and mirror; later calls do nothing. */
	readonly revoke: () => void;
}

/**
 * The run context main hands a worker job body. Its callbacks stay exported to the worker for as
 * long as the body keeps them, so they reach main's `reportProgress`, `markRunning` (both close
 * over the job row) and `feed` only through a slot that {@link WorkerRunContext.revoke} empties
 * when the run settles. Module-level, so no callback's scope holds `register`'s `feed` or `run`.
 */
function workerRunContext(ctx: AsyncJobRunContext, feed: JobFeedMirror | undefined): WorkerRunContext {
	let live: { readonly ctx: AsyncJobRunContext; readonly feed: JobFeedMirror | undefined } | undefined = {
		ctx,
		feed,
	};
	const wire: WireRunContext = {
		jobId: ctx.jobId,
		signal: toWireSignal(ctx.signal),
		reportProgress: async (text, details) => {
			await live?.ctx.reportProgress(text, details);
		},
		markRunning: () => live?.ctx.markRunning(),
		pushFeed: feed ? delta => live?.feed?.apply(delta, true) : undefined,
	};
	return {
		wire,
		revoke: () => {
			live = undefined;
		},
	};
}

/** Everything workers registered on main managers (sinks, listeners, subscriptions). */
const cleanups = new PeerCleanups(ASYNC_JOB_MANAGER_KIND);
const claimCleanups = new PeerCleanups(ASYNC_JOB_MANAGER_KIND);
/** Exit releases the sink immediately; an adopted attempt needs separate proof the thread ended. */
const closedPeers = new WeakSet<WorkerPeer>();

interface PeerWatch {
	identity: ResultIdentity;
	count: number;
}

function serveManager(peer: WorkerPeer): RpcServe<AsyncJobManager, AsyncJobManagerProtocol> {
	const { threadId } = peer;
	const watchesByManager = new WeakMap<AsyncJobManager, Map<ResultId, PeerWatch>>();
	const claimsByManager = new WeakMap<AsyncJobManager, Map<string, ClaimToken>>();
	const offers = new Map<string, AsyncJobManager>();
	const bindings = new WeakMap<AsyncJobManager, Set<string>>();
	const activeAggregates = new Set<ResultId>();

	function ownsAttachment(manager: AsyncJobManager, owner: ResultOwnerIdentity): boolean {
		const attachmentId = manager.getResultAttachmentId(owner);
		return attachmentId !== undefined && (bindings.get(manager)?.has(attachmentId) ?? false);
	}

	function watchesFor(manager: AsyncJobManager): Map<ResultId, PeerWatch> {
		let watches = watchesByManager.get(manager);
		if (!watches) {
			const registered = new Map<ResultId, PeerWatch>();
			cleanups.track(threadId, () => {
				for (const { identity, count } of registered.values()) {
					for (let i = 0; i < count; i++) manager.unwatchJobs([identity]);
				}
				registered.clear();
			});
			watchesByManager.set(manager, registered);
			watches = registered;
		}
		return watches;
	}

	function trackClaim(manager: AsyncJobManager, claim: ClaimToken | undefined): ClaimToken | undefined {
		if (!claim) return undefined;
		let claims = claimsByManager.get(manager);
		if (!claims) {
			const registered = new Map<string, ClaimToken>();
			claimCleanups.track(threadId, () => {
				for (const token of registered.values()) {
					const state = manager.getResultCustodyState(token);
					if (state?.kind === "adopted" && state.markerEntryId === undefined) manager.abandon(token);
				}
				registered.clear();
			});
			claimsByManager.set(manager, registered);
			claims = registered;
		}
		for (const [attemptId, previous] of claims) {
			if (!manager.isCurrentClaim(previous)) claims.delete(attemptId);
		}
		claims.set(claim.attemptId, claim);
		return claim;
	}

	return {
		hasWidgets: manager => manager.widgets !== undefined,
		atCapacity: manager => manager.atCapacity,
		onJobSettled: (manager, listener) =>
			cleanups.track(
				threadId,
				manager.onJobSettled(() => ignoreSettle(listener())),
			),
		onDeliverySettled: (manager, listener) =>
			cleanups.track(
				threadId,
				manager.onDeliverySettled(() => ignoreSettle(listener())),
			),
		register: (manager, type, label, run, options) => {
			const feed = options?.feed ? new JobFeedMirror(options.feed) : undefined;
			const id = manager.register(
				type,
				label,
				async ctx => {
					const context = workerRunContext(ctx, feed);
					const aggregateId = options?.aggregate ? manager.getJob(ctx.jobId)?.resultId : undefined;
					if (aggregateId) activeAggregates.add(aggregateId);
					try {
						return await run(context.wire);
					} finally {
						context.revoke();
						if (aggregateId) activeAggregates.delete(aggregateId);
					}
				},
				mainRegisterOptions(options, feed),
			);
			const registrationId = nextRegistrationId++;
			const job = manager.getJob(id);
			if (job) {
				registrationIds.set(job, registrationId);
				const onDiscard = options?.onDiscard;
				if (onDiscard) manager.onForegroundDiscard(job, () => ignoreSettle(onDiscard(id, registrationId)));
			}
			return { id, registrationId };
		},
		publishCompleted: (manager, type, label, result, options) =>
			manager.publishCompleted(type, label, result, options),
		cancel: (manager, id, filter, reason) => manager.cancel(id, filter, fromWireReason(reason)),
		getJob: (manager, id, filter) => {
			const job = manager.getJob(id, filter);
			return job ? toJobWire(job) : undefined;
		},
		getRunningJobs: (manager, filter) => toJobWires(manager.getRunningJobs(filter)),
		getRecentJobs: (manager, limit, filter) => toJobWires(manager.getRecentJobs(limit, filter)),
		getAllJobs: (manager, filter) => toJobWires(manager.getAllJobs(filter)),
		backgroundJob: (manager, jobId, options) => manager.backgroundJob(jobId, options),
		releaseForegroundJob: (manager, jobId) => manager.releaseForegroundJob(jobId),
		getDeliveryState: (manager, filter) => manager.getDeliveryState(filter),
		hasPendingDeliveries: (manager, filter) => manager.hasPendingDeliveries(filter),
		watchJobs: (manager, jobs) => {
			const watches = watchesFor(manager);
			let accepted = 0;
			for (const identity of new Map(jobs.map(job => [job.resultId, job])).values()) {
				if (!manager.watchJobs([identity])) continue;
				const watch = watches.get(identity.resultId);
				if (watch) watch.count++;
				else watches.set(identity.resultId, { identity, count: 1 });
				accepted++;
			}
			return accepted;
		},
		unwatchJobs: (manager, jobs) => {
			const watches = watchesByManager.get(manager);
			let removed = 0;
			for (const identity of new Map(jobs.map(job => [job.resultId, job])).values()) {
				const watch = watches?.get(identity.resultId);
				if (!watch || watch.identity.jobIncarnation !== identity.jobIncarnation) continue;
				if (--watch.count === 0) watches?.delete(identity.resultId);
				removed += manager.unwatchJobs([identity]);
			}
			return removed;
		},
		isJobResultConsumed: (manager, identity) => manager.isJobResultConsumed(identity),
		getResultCustodyState: (manager, identity) => manager.getResultCustodyState(identity),
		getResultOwnerBinding: (manager, ownerId) => manager.getResultOwnerBinding(ownerId),
		isDeliveryCurrent: (manager, receipt) =>
			offers.get(receipt.attemptId) === manager && manager.isDeliveryCurrent(receipt),
		adoptDelivery: (manager, receipt, receiver) =>
			offers.get(receipt.attemptId) === manager
				? trackClaim(manager, manager.adoptDelivery(receipt, receiver))
				: undefined,
		claim: (manager, identity, receiver, destination) => {
			if (!ownsAttachment(manager, destination)) return undefined;
			const claimed = manager.claim(identity, receiver, destination);
			trackClaim(manager, claimed?.token);
			return claimed;
		},
		watchAggregateMember: (manager, aggregate, member) =>
			activeAggregates.has(aggregate.resultId) && manager.watchAggregateMember(aggregate, member),
		claimAggregateMember: (manager, aggregate, member, owner) =>
			activeAggregates.has(aggregate.resultId) && ownsAttachment(manager, owner)
				? manager.claimAggregateMember(aggregate, member, owner)
				: undefined,
		prepareAggregateResult: (manager, aggregate, text, details, included) =>
			activeAggregates.has(aggregate.resultId) && manager.prepareAggregateResult(aggregate, text, details, included),
		isCurrentClaim: (manager, token) => manager.isCurrentClaim(token),
		matchesEvalClaim: (manager, token, agentId, durableRunId) =>
			manager.matchesEvalClaim(token, agentId, durableRunId),
		getEvalClaimRuns: (manager, token) => manager.getEvalClaimRuns(token),
		confirm: (manager, token) => {
			const confirmed = manager.confirm(token);
			if (confirmed) claimsByManager.get(manager)?.delete(token.attemptId);
			return confirmed;
		},
		confirmClaims: (manager, tokens, markerEntryId) => {
			if (!manager.confirmClaims(tokens, markerEntryId)) return false;
			const claims = claimsByManager.get(manager);
			for (const token of tokens) claims?.delete(token.attemptId);
			return true;
		},
		abandon: (manager, token, markerEntryId) => {
			const abandoned = manager.abandon(token, markerEntryId);
			if (abandoned) claimsByManager.get(manager)?.delete(token.attemptId);
			return abandoned;
		},
		markClaimsSubmitted: (manager, tokens, markerEntryId) => manager.markClaimsSubmitted(tokens, markerEntryId),
		markResultMarkerWriterFenced: (manager, token) => manager.markResultMarkerWriterFenced(token),
		getPendingResultMarkers: (manager, owner) => manager.getPendingResultMarkers(owner),
		freezeResultOwner: (manager, owner) => rpcSync(cleanups.track(threadId, manager.freezeResultOwner(owner))),
		retireResultOwner: (manager, owner) => manager.retireResultOwner(owner),
		beginResultTransfer: (manager, source, target) => manager.beginResultTransfer(source, target),
		finishResultTransfer: (manager, transferId, outcome) => manager.finishResultTransfer(transferId, outcome),
		getPendingResultTransfers: (manager, owner) => manager.getPendingResultTransfers(owner),
		supplyResultWitness: (manager, binding) => manager.supplyResultWitness(binding),
		cancelAll: (manager, filter, reason) => manager.cancelAll(filter, fromWireReason(reason)),
		evictCompletedJobs: (manager, filter) => manager.evictCompletedJobs(filter),
		waitForAll: manager => manager.waitForAll(),
		registerDeliverySink: (manager, binding, sink, proof, readProof) => {
			const owners = bindings.get(manager) ?? new Set<string>();
			const detach = manager.registerDeliverySink(
				binding,
				async (jobId, text, job, receipt) => {
					offers.set(receipt.attemptId, manager);
					try {
						return await sink(jobId, text, toJobWire(job), receipt);
					} finally {
						offers.delete(receipt.attemptId);
					}
				},
				proof,
				readProof,
			);
			const attachmentId = manager.getResultAttachmentId(binding.owner);
			if (attachmentId) owners.add(attachmentId);
			bindings.set(manager, owners);
			return rpcSync(
				cleanups.track(threadId, () => {
					if (attachmentId) owners.delete(attachmentId);
					detach(closedPeers.has(peer) ? "worker-lost" : undefined);
				}),
			);
		},
		waitForOwnerJobs: (manager, ownerId, options) => manager.waitForOwnerJobs(ownerId, options),
		cancelAndReapOwnerJobs: (manager, ownerId, deadlineAt, reason) =>
			manager.cancelAndReapOwnerJobs(ownerId, deadlineAt, fromWireReason(reason)),
		drainDeliveries: (manager, options) => manager.drainDeliveries(options),
		isDeliverySuppressed: (manager, jobId) => manager.isDeliverySuppressed(jobId),
		isDeliveryPending: (manager, jobId) => manager.isDeliveryPending(jobId),
		isDeliverySuperseded: (manager, jobId) => manager.isDeliverySuperseded(jobId),
		whenSettled: async (manager, jobId, identity) => {
			await manager.getJob(jobId, { identity })?.promise;
		},
		signal: (manager, jobId, identity) => {
			const job = manager.getJob(jobId, { identity });
			return job ? toWireSignal(job.abortController.signal) : undefined;
		},
		setRetainedArtifactsCleanup: (manager, jobId, identity, cleanup) => {
			const job = manager.getJob(jobId, { identity });
			if (job) job.retainedArtifactsCleanup = cleanup;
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
			return cleanups.track(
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
		serveManager(peer),
	);
}

/**
 * Root `AsyncJobManager`s for subagent workers: main serves them by reference, workers use
 * {@link RemoteAsyncJobManager}. See the module doc.
 */
export const asyncJobsThreadService: ThreadService = {
	name: ASYNC_JOB_MANAGER_KIND,
	installMain,
	onWorkerExit(peer) {
		closedPeers.add(peer);
		cleanups.release(peer.threadId);
		void peer.ended?.then(() => claimCleanups.release(peer.threadId));
	},
	installWorker(link) {
		link.importClass<RemoteAsyncJobManager, AsyncJobManagerProtocol>(
			ASYNC_JOB_MANAGER_KIND,
			remote => new RemoteAsyncJobManager(remote),
		);
	},
};
