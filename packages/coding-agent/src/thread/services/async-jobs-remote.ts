/**
 * Worker-side {@link AsyncJobManagerApi} over the root's main-thread manager.
 *
 * Every query and command runs on main: synchronous methods through
 * `callSync` (`releaseForegroundJob`, which returns nothing, as an ordered
 * notification), async ones through `call`. Job rows come back as
 * {@link RemoteAsyncJob}s built from {@link AsyncJobWire} projections, with
 * local equivalents of the live fields:
 *
 * - `promise` resolves when main's run promise settles (one `whenSettled`
 *   call per job id while anyone awaits it);
 * - `abortController` is a local controller aborted with main's reason;
 * - `process` and `widgetInputs` are the original live objects for jobs this
 *   worker registered, and a pids snapshot otherwise;
 * - `retainedArtifacts` is bound at registration and stays in this thread (main releases it through the worker).
 *
 * A job registered here keeps its body in this thread: main calls the `run`
 * function across the link and aborts it through the run context's signal.
 * Its `process` / `widgetInputs` stay here too; main reads them through a
 * {@link WireJobFeed} whose pulls and final push this module answers.
 */
import { errorText, logger } from "@oh-my-pi/pi-utils";
import type { JobWidgetView } from "../../tools/details/job-widget";
import type {
	AsyncJob,
	AsyncJobDeliverySink,
	AsyncJobDetails,
	AsyncJobFilter,
	AsyncJobManagerApi,
	AsyncJobProcess,
	AsyncJobReceipt,
	AsyncJobRegisterOptions,
	AsyncJobRun,
	AsyncJobRunResult,
	AsyncJobType,
	JobNoticeRevoke,
	JobNotify,
} from "../../async/job-manager";
import type { JobOutputSet, JobResultTail } from "../../async/job-output";
import type { RetainedArtifacts } from "../../async/retained-artifacts";
import { TailCursorStore } from "../../async/wait-output";
import type { JobTextSource, JobWidgetInputs, JobWidgetRegistry } from "../../job-widgets/types";
import type { AgentRegistryApi } from "../../registry/agent-registry";
import type { HandedOffJob } from "../../session/agent-session-types";
import type { OwnerWake } from "../../session/owner-wake";
import { type RemoteObject, RpcClosedError, RpcTimeoutError, remoteClass } from "../rpc";
import {
	type AsyncJobManagerProtocol,
	type AsyncJobWire,
	fromWireSignal,
	type JobFeedDelta,
	type JobFeedSource,
	toWireReason,
	type WireJobFeed,
	type WireJobRun,
	type WireRegisterOptions,
} from "./async-jobs-protocol";
import { ignoreSettle, localUnsubscribe, openedOnMain } from "./support";

/** Live inputs of a job registered from this worker. */
interface LocalInputs {
	readonly outputs?: JobOutputSet;
	readonly process?: AsyncJobProcess;
	readonly widgetInputs?: JobWidgetInputs;
}

/** One registration in wire form; `landed` records main's row for it and returns the row's id. */
interface WiredRegistration {
	readonly run: WireJobRun;
	readonly options: WireRegisterOptions;
	readonly landed: (row: AsyncJobReceipt) => string;
}

/** Where a worker job's feed last read one source: the source object, its end, and whether it was open. */
interface FeedOffset {
	readonly source: JobTextSource;
	readonly end: number;
	readonly open: boolean;
}

/** One delta as read: the offsets main holds once it applies it, and the sources it drops. */
interface FeedRead {
	readonly offsets: ReadonlyMap<string, FeedOffset>;
	readonly gone: readonly string[];
}

/** The read of a feed with no widget inputs: nothing for main to acknowledge. */
const NO_FEED_READ: FeedRead = { offsets: new Map(), gone: [] };

/**
 * What main's `whenSettled` answer says of one row: it settled; the link closed, so main can no longer call the
 * row's body; or the request failed with the link still up, which says nothing of the row.
 */
type SettleOutcome = { readonly kind: "settled" | "closed" } | { readonly kind: "failed"; readonly error: unknown };

/** `error instanceof type`, and false where the check itself throws (a revoked proxy as the thrown value). */
function isErrorOf(error: unknown, type: new (message: string) => Error): boolean {
	try {
		return error instanceof type;
	} catch {
		return false;
	}
}

/**
 * Reads a worker job's live inputs as {@link JobFeedDelta}s: each source's text since the last delta main
 * acknowledged. A pulled delta counts only once main's next pull acknowledges its `seq`, so a reply lost on the way,
 * or a read that fails part way, moves no offset and its text comes again; main keeps only what goes past the text
 * it holds (`from`).
 */
class WorkerJobFeed {
	readonly #inputs: LocalInputs;
	/** Where main's copy of each source ends: the offsets of the last delta main acknowledged. */
	readonly #acked = new Map<string, FeedOffset>();
	/** The last pulled delta, until main acknowledges it. */
	#sent: { readonly seq: number; readonly read: FeedRead } | undefined;
	#seq = 0;

	constructor(inputs: LocalInputs) {
		this.#inputs = inputs;
	}

	wire(): WireJobFeed {
		const { process, widgetInputs } = this.#inputs;
		return {
			process: process
				? { command: process.command, cwd: process.cwd, adoptablePid: process.adoptablePid }
				: undefined,
			brief: widgetInputs?.brief(),
			pull: ack => this.delta(ack),
		};
	}

	/** The delta since the last one main acknowledged; `ack` acknowledges the previous pulled one. */
	delta(ack?: number): JobFeedDelta {
		const sent = this.#sent;
		if (sent && ack === sent.seq) {
			this.#sent = undefined;
			for (const [id, offset] of sent.read.offsets) this.#acked.set(id, offset);
			for (const id of sent.read.gone) this.#acked.delete(id);
		}
		const { delta, read } = this.#snapshot();
		const seq = ++this.#seq;
		this.#sent = { seq, read };
		return { ...delta, seq };
	}

	/**
	 * Send the job's last delta through `push`: everything since the last delta main acknowledged, so text of a pulled
	 * delta that never reached main comes again. Main may also hold that pulled delta (no later pull says whether it
	 * landed), so a source it carried and that is gone or replaced now is dropped or reset all the same. Never throws:
	 * the job's reply must not depend on it.
	 */
	pushFinal(push: (delta: JobFeedDelta) => unknown): void {
		try {
			ignoreSettle(push(this.#snapshot(this.#sent?.read).delta));
		} catch (error) {
			logger.warn("Worker job's last widget delta was not sent", { error: errorText(error) });
		}
	}

	/** The delta since the acknowledged offsets; `unacked` is a pulled delta main may hold, unacknowledged. */
	#snapshot(unacked?: FeedRead): { delta: JobFeedDelta; read: FeedRead } {
		const { process, widgetInputs } = this.#inputs;
		if (!widgetInputs) return { delta: { pids: process ? [...process.pids()] : undefined }, read: NO_FEED_READ };
		const sources: JobFeedSource[] = [];
		const offsets = new Map<string, FeedOffset>();
		const offered = widgetInputs.sources();
		for (const source of offered) {
			const known = this.#acked.get(source.id);
			const pulled = unacked?.offsets.get(source.id);
			// Another source under the id: main's copy (acknowledged, or pulled and maybe applied) is not this one's.
			const reset =
				(known !== undefined && known.source !== source) || (pulled !== undefined && pulled.source !== source);
			const chunk = source.read(known && !reset ? known.end : 0);
			offsets.set(source.id, { source, end: chunk.end, open: chunk.open });
			if (chunk.text.length === 0 && known && !reset && known.open === chunk.open) continue;
			sources.push({
				id: source.id,
				label: source.label,
				text: chunk.text,
				open: chunk.open,
				from: chunk.start,
				...(reset ? { reset: true } : {}),
			});
		}
		// A source no longer offered never comes back (a child job the root evicted): once main acknowledges this,
		// forget it here, where its entry holds the source and all of its text, and tell main to drop its copy.
		const gone: string[] = [];
		const held = new Set([...this.#acked.keys(), ...(unacked?.offsets.keys() ?? [])]);
		for (const id of held) {
			if (!offsets.has(id)) gone.push(id);
		}
		const delta: JobFeedDelta = {
			pids: process ? [...process.pids()] : undefined,
			brief: widgetInputs.brief(),
			sources,
			...(gone.length > 0 ? { gone } : {}),
		};
		return { delta, read: { offsets, gone } };
	}
}

/** Worker-side job row: a projection of main's row plus local stand-ins for its live fields. */
export class RemoteAsyncJob implements AsyncJob {
	readonly generation: number;
	readonly origin?: AsyncJob["origin"];
	readonly holdsRun?: boolean;
	readonly deadlineAt?: number;
	readonly quietEligible?: boolean;
	readonly quiet?: boolean;
	readonly outputs?: JobOutputSet;
	#resultTail?: JobResultTail;
	readonly id: string;
	readonly type: AsyncJobType;
	readonly status: AsyncJob["status"];
	readonly startTime: number;
	#endTime?: number;
	readonly label: string;
	readonly intent?: string;
	readonly toolCallId?: string;
	readonly resultText?: string;
	readonly errorText?: string;
	readonly structured?: AsyncJob["structured"];
	readonly progressText?: string;
	readonly latestDetails?: AsyncJobDetails;
	readonly ownerId?: string;
	readonly agentId?: string;
	readonly agentOutputPublished?: boolean;
	readonly queued?: boolean;
	readonly foreground?: boolean;
	readonly deliveryGroup?: string;
	readonly waveHeldUntil?: number;
	readonly process?: AsyncJobProcess;
	readonly widgetInputs?: JobWidgetInputs;
	readonly #manager: RemoteAsyncJobManager;
	#foregroundWindowSpent: boolean | undefined;
	#controller: AbortController | undefined;

	constructor(manager: RemoteAsyncJobManager, wire: AsyncJobWire, local: LocalInputs | undefined) {
		this.#manager = manager;
		this.id = wire.id;
		this.type = wire.type;
		this.status = wire.status;
		this.startTime = wire.startTime;
		this.generation = wire.generation;
		this.origin = wire.origin;
		this.holdsRun = wire.holdsRun;
		this.deadlineAt = wire.deadlineAt;
		this.quietEligible = wire.quietEligible;
		this.quiet = wire.quiet;
		this.#resultTail = wire.resultTail;
		this.#endTime = wire.endTime;
		if (wire.hasOutputs) this.outputs = local?.outputs ?? manager.outputsFor(wire.id, wire.generation);
		this.label = wire.label;
		this.intent = wire.intent;
		this.toolCallId = wire.toolCallId;
		this.resultText = wire.resultText;
		this.errorText = wire.errorText;
		this.structured = wire.structured;
		this.progressText = wire.progressText;
		this.latestDetails = wire.latestDetails;
		this.ownerId = wire.ownerId;
		this.agentId = wire.agentId;
		this.agentOutputPublished = wire.agentOutputPublished;
		this.queued = wire.queued;
		this.foreground = wire.foreground;
		this.deliveryGroup = wire.deliveryGroup;
		this.waveHeldUntil = wire.waveHeldUntil;
		this.#foregroundWindowSpent = wire.foregroundWindowSpent;
		const pids = wire.process?.pids ?? [];
		this.process =
			local?.process ??
			(wire.process
				? {
						command: wire.process.command,
						cwd: wire.process.cwd,
						adoptablePid: wire.process.adoptablePid,
						pids: () => pids,
					}
				: undefined);
		this.widgetInputs = local?.widgetInputs;
	}

	get resultTail(): JobResultTail | undefined {
		return this.#resultTail;
	}

	set resultTail(value: JobResultTail | undefined) {
		this.#manager.setResultTail(this.id, this.generation, value);
		this.#resultTail = value;
	}

	get endTime(): number | undefined {
		return this.#endTime;
	}

	set endTime(value: number | undefined) {
		this.#manager.setEndTime(this.id, this.generation, value);
		this.#endTime = value;
	}

	/** Settles when main's run promise settles; never rejects. */
	get promise(): Promise<void> {
		return this.#manager.whenSettled(this.id, this.generation);
	}

	/** Local controller aborted when main aborts the job. */
	get abortController(): AbortController {
		return this.#controller ?? this.#manager.controllerFor(this.id, this.generation);
	}

	/** {@link abortController} with main's signal read by an awaited call; later reads of this row make no call. */
	async readAbortControllerAsync(): Promise<AbortController> {
		this.#controller ??= await this.#manager.controllerForAsync(this.id, this.generation);
		return this.#controller;
	}

	get foregroundWindowSpent(): boolean | undefined {
		return this.#foregroundWindowSpent;
	}

	set foregroundWindowSpent(spent: boolean | undefined) {
		this.#manager.setForegroundWindowSpent(this.id, this.generation, spent);
		this.#foregroundWindowSpent = spent;
	}
}

/** Worker-side {@link JobWidgetRegistry} over the root's main-thread widgets. */
export class RemoteJobWidgets
	extends remoteClass<AsyncJobManagerProtocol>()({ forget: ["notify", "widgetForget"] })
	implements JobWidgetRegistry
{
	readonly #remote: RemoteObject<AsyncJobManagerProtocol>;

	constructor(remote: RemoteObject<AsyncJobManagerProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	view(job: AsyncJob): JobWidgetView | undefined {
		return this.#remote.callSync("widgetView", job.id);
	}

	/** {@link view}, awaited: the worker does not park on main while main's event loop is busy. */
	viewAsync(job: AsyncJob): Promise<JobWidgetView | undefined> {
		return this.#remote.call("widgetView", job.id);
	}

	caption(job: AsyncJob): string | undefined {
		return this.#remote.callSync("widgetCaption", job.id);
	}

	requestCaption(job: AsyncJob): void {
		this.#remote.notify("widgetRequestCaption", job.id);
	}

	/** Opened by an awaited call main serves before any later frame of this worker ({@link openedOnMain}). */
	subscribe(listener: () => void): () => void {
		return openedOnMain("widgetSubscribe", this.#remote.call("widgetSubscribe", listener));
	}

	/** {@link subscribe}, awaited: the subscription is in place on main once this settles. */
	async subscribeAsync(listener: () => void): Promise<() => void> {
		return localUnsubscribe(await this.#remote.call("widgetSubscribe", listener));
	}

	/** The root session owns the widgets; a worker never disposes them. */
	dispose(): void {}
}

/** Worker-side root job manager; see the module doc. */
export class RemoteAsyncJobManager
	extends remoteClass<AsyncJobManagerProtocol>()({
		atCapacity: "get",
		freezeProjectJobs: "callSync",
		thawProjectJobs: "callSync",
		availableSlots: "get",
		latestGeneration: "get",
		retireShellJob: "callSync",
		notifyJob: "notify",
		setResultTail: "callSync",
		setEndTime: "callSync",
		publishCompleted: "callSync",
		publishFailed: "callSync",
		cancel: "callSync",
		tellOwnerOfCancel: "callSync",
		backgroundJob: "callSync",
		/** A notification: nothing to wait for, and every later call reaches main after it. */
		releaseForegroundJob: "notify",
		setForegroundWindowSpent: "callSync",
		getDeliveryState: "callSync",
		hasPendingDeliveries: "callSync",
		watchJobs: "callSync",
		unwatchJobs: "callSync",
		acknowledgeDeliveries: "callSync",
		consumeJobResults: "callSync",
		consumeJobResultsAt: "callSync",
		isJobResultConsumed: "callSync",
		transferJobs: "callSync",
		evictCompletedJobs: "callSync",
		/** Answered asynchronously: a session bounds its wait for the answer, which a sync call cannot. */
		releaseOwnerWaves: "call",
		getEvictedJob: "callSync",
		getEvictedJobs: "callSync",
		waitForAll: "call",
		waitForOwnerJobs: "call",
		cancelAndReapOwnerJobs: "call",
		drainDeliveries: "call",
		isDeliverySuppressed: "callSync",
		isDeliveryPending: "callSync",
		isDeliverySuperseded: "callSync",
		// The same protocol methods in `call` mode: a bash call or a run's end awaits main's answer instead of holding
		// the worker while main's event loop is busy.
		availableSlotsAsync: ["call", "availableSlots"],
		publishCompletedAsync: ["call", "publishCompleted"],
		publishFailedAsync: ["call", "publishFailed"],
		cancelAsync: ["call", "cancel"],
		tellOwnerOfCancelAsync: ["call", "tellOwnerOfCancel"],
		backgroundJobAsync: ["call", "backgroundJob"],
		recordJobEndAsync: ["call", "recordJobEnd"],
		evictCompletedJobsAsync: ["call", "evictCompletedJobs"],
		retireShellJobAsync: ["call", "retireShellJob"],
		// More of the same, for the reads a `wait`, a job report or a result's delivery makes on a worker.
		getEvictedJobsAsync: ["call", "getEvictedJobs"],
		getEvictedJobAsync: ["call", "getEvictedJob"],
		watchJobsAsync: ["call", "watchJobs"],
		unwatchJobsAsync: ["call", "unwatchJobs"],
		consumeJobResultsAsync: ["call", "consumeJobResults"],
		consumeJobResultsAtAsync: ["call", "consumeJobResultsAt"],
		isJobResultConsumedAsync: ["call", "isJobResultConsumed"],
		isDeliverySuppressedAsync: ["call", "isDeliverySuppressed"],
		isDeliveryPendingAsync: ["call", "isDeliveryPending"],
		isDeliverySupersededAsync: ["call", "isDeliverySuperseded"],
		setForegroundWindowSpentAsync: ["call", "setForegroundWindowSpent"],
		// Whether this worker may take the deliveries its session holds queued: one awaited call at each take.
		claimQueuedDeliveriesAsync: ["call", "claimQueuedDeliveries"],
		// The newest row generation, when a run closes its passive deliveries.
		latestGenerationAsync: ["call", "latestGeneration"],
	})
	implements AsyncJobManagerApi
{
	readonly tailCursors = new TailCursorStore(id => this.getJobAsync(id));
	readonly #remote: RemoteObject<AsyncJobManagerProtocol>;
	readonly #local = new Map<number, LocalInputs>();
	readonly #settled = new Map<number, Promise<SettleOutcome>>();
	readonly #controllers = new Map<number, AbortController>();
	#widgets: RemoteJobWidgets | null | undefined;

	constructor(remote: RemoteObject<AsyncJobManagerProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	get widgets(): JobWidgetRegistry | undefined {
		if (this.#widgets === undefined) {
			this.#widgets = this.#remote.callSync("hasWidgets") ? new RemoteJobWidgets(this.#remote) : null;
		}
		return this.#widgets ?? undefined;
	}

	/** {@link widgets}, with main's answer whether it has any awaited on first use; later reads reuse it. */
	async widgetsAsync(): Promise<RemoteJobWidgets | undefined> {
		if (this.#widgets === undefined) {
			const has = await this.#remote.call("hasWidgets");
			this.#widgets ??= has ? new RemoteJobWidgets(this.#remote) : null;
		}
		return this.#widgets ?? undefined;
	}

	/** Opened by an awaited call main serves before any later frame of this worker ({@link openedOnMain}). */
	onJobSettled(listener: () => void): () => void {
		return openedOnMain("onJobSettled", this.#remote.call("onJobSettled", listener));
	}

	/** Opened by an awaited call main serves before any later frame of this worker ({@link openedOnMain}). */
	onDeliverySettled(listener: () => void): () => void {
		return openedOnMain("onDeliverySettled", this.#remote.call("onDeliverySettled", listener));
	}

	/** Opened by an awaited call main serves before any later frame of this worker ({@link openedOnMain}). */
	onJobsChanged(listener: () => void, ids?: readonly string[]): () => void {
		return openedOnMain("onJobsChanged", this.#remote.call("onJobsChanged", listener, ids));
	}

	/** {@link onJobsChanged}, awaited: the subscription is in place once this settles. */
	async onJobsChangedAsync(listener: () => void, ids?: readonly string[]): Promise<() => void> {
		return localUnsubscribe(await this.#remote.call("onJobsChanged", listener, ids));
	}

	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
		const wire = this.#wireRegistration(run, options);
		let row: AsyncJobReceipt;
		try {
			row = this.#remote.callSync("register", type, label, wire.run, wire.options);
		} catch (error) {
			// Main may have inserted the row before the reply was lost: it then calls this job's body all the same.
			if (isErrorOf(error, RpcTimeoutError)) {
				logger.warn("Worker job registration timed out; main may have started the job", {
					type,
					label,
					id: options?.id,
					agentId: options?.agentId,
				});
			}
			throw error;
		}
		return wire.landed(row);
	}

	async registerAsync(
		type: AsyncJobType,
		label: string,
		run: AsyncJobRun,
		options?: AsyncJobRegisterOptions,
	): Promise<string> {
		const wire = this.#wireRegistration(run, options);
		return wire.landed(await this.#remote.call("register", type, label, wire.run, wire.options));
	}

	async registerUnlessAtCapacity(
		type: AsyncJobType,
		label: string,
		run: AsyncJobRun,
		options?: AsyncJobRegisterOptions,
	): Promise<string | undefined> {
		const wire = this.#wireRegistration(run, options);
		const row = await this.#remote.call("registerUnlessAtCapacity", type, label, wire.run, wire.options);
		return row ? wire.landed(row) : undefined;
	}

	/** The wire form of one registration, shared by the blocking and the awaited register. */
	#wireRegistration(run: AsyncJobRun, options: AsyncJobRegisterOptions | undefined): WiredRegistration {
		const local: LocalInputs | undefined =
			options?.process || options?.widgetInputs || options?.outputs
				? { process: options.process, widgetInputs: options.widgetInputs, outputs: options.outputs }
				: undefined;
		const feed = local && (local.process || local.widgetInputs) ? new WorkerJobFeed(local) : undefined;
		let generation: number | undefined;
		const retained = options?.retainedArtifacts;
		/** Main's row, once `register` returns; main calls the body only after that. */
		let receipt: AsyncJobReceipt | undefined;
		const wired: WireJobRun = async ctx => {
			let settled: { value: string | AsyncJobRunResult } | { error: unknown };
			try {
				settled = {
					value: await run({
						jobId: ctx.jobId,
						signal: fromWireSignal(ctx.signal),
						// Best effort, as on main: a request that fails (a snapshot the link cannot encode, a closed link)
						// must not fail the job while its work runs on.
						reportProgress: async (text, details) => {
							try {
								await ctx.reportProgress(text, details);
							} catch (error) {
								logger.warn("Worker job progress report failed", { jobId: ctx.jobId, error: errorText(error) });
							}
						},
						markRunning: () => ignoreSettle(ctx.markRunning()),
					}),
				};
			} catch (error) {
				settled = { error };
			}
			// Sent ahead of the reply, so main's final widget read sees the job's last output; it never changes the reply.
			if (feed && ctx.pushFeed) feed.pushFinal(ctx.pushFeed);
			// Main may have missed the first notice of the job's artifacts; this one reaches it before the reply does,
			// so main does not release them as if there were none. Main ignores a repeat. Never throws.
			if (receipt && retained) this.#noticeIfHeld(receipt, retained);
			if ("error" in settled) throw settled.error;
			return settled.value;
		};
		const watchSettled = options?.onSettled;
		const wireOptions: WireRegisterOptions = {
			parentJob: options?.parentJob,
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
			feed: feed?.wire(),
			origin: options?.origin,
			holdsRun: options?.holdsRun,
			deadlineAt: options?.deadlineAt,
			quietEligible: options?.quietEligible,
			startTime: options?.startTime,
			admitted: options?.admitted,
			onRetire: local
				? () => {
						if (generation !== undefined) this.#local.delete(generation);
						return options?.onRetire?.();
					}
				: options?.onRetire,
			outputs: options?.outputs && {
				list: () => options.outputs!.list(),
				readLines: (stream, request) => options.outputs!.readLines(stream, request),
			},
			releaseRetainedArtifacts: retained ? () => retained.release() : undefined,
		};
		return {
			run: wired,
			options: wireOptions,
			landed: row => {
				receipt = row;
				generation = row.generation;
				if (local) this.#local.set(row.generation, local);
				// Main's row exists from here: nothing below may throw, or the caller would take an admitted job for a
				// refused one. Main keeps the release; it learns here when there is something to release.
				try {
					retained?.watchHeld?.(() => this.#noticeHeld(row));
				} catch (error) {
					// The notice after the body still tells main, before the reply.
					logger.warn("Worker job could not watch its retained artifacts", {
						jobId: row.id,
						error: errorText(error),
					});
				}
				if (watchSettled) this.#watchSettled(row, watchSettled);
				return row.id;
			},
		};
	}

	/** Tell main that a job's artifacts slot holds artifacts. Never throws; main ignores a repeat. */
	#noticeHeld(row: AsyncJobReceipt): void {
		try {
			this.#remote.notify("retainedArtifactsHeld", row.id, row.generation);
		} catch (error) {
			logger.warn("Worker job's retained-artifacts notice failed", { jobId: row.id, error: errorText(error) });
		}
	}

	/** Tell main again that the job's artifacts slot holds artifacts, if it does. Never throws, though the slot may. */
	#noticeIfHeld(row: AsyncJobReceipt, retained: RetainedArtifacts): void {
		try {
			if (retained.held) this.#noticeHeld(row);
		} catch (error) {
			logger.warn("Worker job's retained-artifacts notice failed", { jobId: row.id, error: errorText(error) });
		}
	}

	/**
	 * Call `hook` once main's row settles, or once the link to main closes (main can no longer call the body then).
	 * A request that fails with the link still up says nothing of the row, whose body may still be on its way: the
	 * hook does not run, and the failure is logged. Bound to the receipt: no lookup by id. A hook that throws is
	 * logged.
	 */
	#watchSettled(row: AsyncJobReceipt, hook: () => void): void {
		const settle = (outcome: SettleOutcome): void => {
			if (outcome.kind === "failed") {
				logger.warn("Worker job could not learn that its row settled; its settle hook does not run", {
					jobId: row.id,
					error: errorText(outcome.error),
				});
				return;
			}
			try {
				hook();
			} catch (error) {
				logger.warn("Worker job settled hook failed", { jobId: row.id, error: errorText(error) });
			}
		};
		try {
			void this.#settleOutcome(row.id, row.generation).then(settle);
		} catch (error) {
			settle(isErrorOf(error, RpcClosedError) ? { kind: "closed" } : { kind: "failed", error });
		}
	}

	getJob(id: string): AsyncJob | undefined {
		const wire = this.#remote.callSync("getJob", id);
		if (!wire) return undefined;
		return this.#row(wire);
	}

	async getJobAsync(id: string): Promise<AsyncJob | undefined> {
		const wire = await this.#remote.call("getJob", id);
		return wire ? this.#row(wire) : undefined;
	}

	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#rows(this.#remote.callSync("getRunningJobs", filter));
	}

	getRecentJobs(limit?: number, filter?: AsyncJobFilter): AsyncJob[] {
		return this.#rows(this.#remote.callSync("getRecentJobs", limit, filter));
	}

	getAllJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#rows(this.#remote.callSync("getAllJobs", filter));
	}

	async transferJobsAsync(fromOwnerId: string, ownerId: string): Promise<HandedOffJob[]> {
		return this.#remote.call("transferJobs", fromOwnerId, ownerId);
	}

	async getAllJobsAsync(filter?: AsyncJobFilter): Promise<AsyncJob[]> {
		return this.#rows(await this.#remote.call("getAllJobs", filter));
	}

	async getRunningJobsAsync(filter?: AsyncJobFilter): Promise<AsyncJob[]> {
		return this.#rows(await this.#remote.call("getRunningJobs", filter));
	}

	/** Main's `computeOwnerWake` over its manager and its own `registry` (this worker's proxy of it), in one round trip. */
	ownerWake(registry: AgentRegistryApi | undefined, agentId: string | undefined): OwnerWake {
		return this.#remote.callSync("ownerWake", registry, agentId);
	}

	/** {@link ownerWake}, awaited: the worker does not park on main while main's event loop is busy. */
	ownerWakeAsync(registry: AgentRegistryApi | undefined, agentId: string | undefined): Promise<OwnerWake> {
		return this.#remote.call("ownerWake", registry, agentId);
	}

	/**
	 * Whether a job registered from this worker still carries widget inputs. Rows take
	 * `widgetInputs` only from this worker's registrations, so without one no row has any.
	 */
	hasLocalWidgetInputs(): boolean {
		for (const local of this.#local.values()) if (local.widgetInputs) return true;
		return false;
	}

	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void {
		this.#remote.callSync("cancelAll", filter, toWireReason(reason));
	}

	closeOwnerJobs(ownerId: string, lifecycle: "interactive" | "externalHost", reason?: unknown): void {
		this.#remote.callSync("closeOwnerJobs", ownerId, lifecycle, toWireReason(reason));
	}

	async closeOwnerJobsAsync(
		ownerId: string,
		lifecycle: "interactive" | "externalHost",
		reason?: unknown,
	): Promise<void> {
		await this.#remote.call("closeOwnerJobs", ownerId, lifecycle, toWireReason(reason));
	}

	outputsFor(id: string, generation: number): JobOutputSet {
		return {
			list: async () => (await this.#remote.call("listOutputs", id, generation)) ?? [],
			readLines: (stream, request) => this.#remote.call("readOutputLines", id, stream, request, generation),
		};
	}

	/**
	 * Registered by an awaited call: main serves it before any later frame of this worker, so a job this worker
	 * registers, hands over or claims afterwards finds the sink in place ({@link openedOnMain}).
	 */
	registerDeliverySink(
		ownerId: string,
		sink: AsyncJobDeliverySink,
		notify?: (batch: JobNotify) => void,
		revoke?: (notice: JobNoticeRevoke) => void,
	): () => void {
		return openedOnMain(
			"registerDeliverySink",
			this.#remote.call(
				"registerDeliverySink",
				ownerId,
				(jobId, text, job) => sink(jobId, text, job ? this.#row(job) : undefined),
				notify,
				revoke,
			),
		);
	}

	/**
	 * One main `whenSettled` call per job id while it is pending; resolves (never rejects) on settle, on link loss, and
	 * on a request that failed; {@link #watchSettled} tells these apart.
	 */
	whenSettled(jobId: string, generation: number): Promise<void> {
		return this.#settleOutcome(jobId, generation).then(() => {});
	}

	#settleOutcome(jobId: string, generation: number): Promise<SettleOutcome> {
		let settled = this.#settled.get(generation);
		if (!settled) {
			settled = this.#remote.call("whenSettled", jobId, generation).then(
				(): SettleOutcome => {
					this.#settled.delete(generation);
					return { kind: "settled" };
				},
				(error: unknown): SettleOutcome => {
					this.#settled.delete(generation);
					return isErrorOf(error, RpcClosedError) ? { kind: "closed" } : { kind: "failed", error };
				},
			);
			this.#settled.set(generation, settled);
		}
		return settled;
	}

	/** Local controller for `jobId`, aborted with main's (unmapped) reason; one per job while it runs. */
	controllerFor(jobId: string, generation: number): AbortController {
		const existing = this.#controllers.get(generation);
		if (existing) return existing;
		return this.#controllerOf(jobId, generation, this.#remote.callSync("signal", jobId, generation));
	}

	/** {@link controllerFor} with main's signal read by an awaited call. */
	async controllerForAsync(jobId: string, generation: number): Promise<AbortController> {
		const existing = this.#controllers.get(generation);
		if (existing) return existing;
		const signal = await this.#remote.call("signal", jobId, generation);
		return this.#controllers.get(generation) ?? this.#controllerOf(jobId, generation, signal);
	}

	#controllerOf(jobId: string, generation: number, signal: AbortSignal | undefined): AbortController {
		const controller = new AbortController();
		if (!signal) return controller;
		const local = fromWireSignal(signal);
		if (local.aborted) {
			controller.abort(local.reason);
			return controller;
		}
		this.#controllers.set(generation, controller);
		local.addEventListener("abort", () => controller.abort(local.reason), { once: true });
		void this.whenSettled(jobId, generation).then(() => {
			this.#controllers.delete(generation);
		});
		return controller;
	}

	#row(wire: AsyncJobWire): RemoteAsyncJob {
		return new RemoteAsyncJob(this, wire, this.#local.get(wire.generation));
	}

	#rows(wires: AsyncJobWire[]): AsyncJob[] {
		return wires.map(wire => this.#row(wire));
	}
}
