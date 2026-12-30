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
 * - assigning `retainedArtifactsCleanup` forwards the closure to main's row.
 *
 * A job registered here keeps its body in this thread: main calls the `run`
 * function across the link and aborts it through the run context's signal.
 * Its `process` / `widgetInputs` stay here too; main reads them through a
 * {@link WireJobFeed} whose pulls and final push this module answers. The run body is one-shot and the feed drops
 * its inputs after that push. Local inputs remain readable only for their registration, until main discards
 * a released foreground row or the settled background inputs expire.
 */
import type { JobWidgetView } from "../../tools/details/job-widget";
import type {
	AsyncJob,
	AsyncJobDeliverySink,
	AsyncJobDetails,
	AsyncJobFilter,
	AsyncJobManagerApi,
	AsyncJobProcess,
	AsyncJobReapResult,
	AsyncJobRegisterOptions,
	AsyncJobRun,
	AsyncJobRunContext,
	AsyncJobRunResult,
	AsyncJobType,
	JobNotify,
} from "../../async/job-manager";
import type { JobOutputSet, JobResultTail } from "../../async/job-output";
import { TailCursorStore } from "../../async/wait-output";
import type { JobTextSource, JobWidgetInputs, JobWidgetRegistry } from "../../job-widgets/types";
import type { AgentRegistryApi } from "../../registry/agent-registry";
import type { OwnerWake } from "../../session/owner-wake";
import { type RemoteObject, remoteClass } from "../rpc";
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
	type WireRunContext,
} from "./async-jobs-protocol";
import { ignoreSettle, localUnsubscribe } from "./support";

/** Live inputs of a job registered from this worker. */
interface LocalInputs {
	readonly outputs?: JobOutputSet;
	readonly process?: AsyncJobProcess;
	readonly widgetInputs?: JobWidgetInputs;
}

/** Live inputs belong to an exact registration, never just a display id. */
interface LocalJob {
	readonly inputs: LocalInputs;
	readonly registrationId: number;
}

/** Reads a worker job's live inputs as {@link JobFeedDelta}s: each source's text since the last read. */
class WorkerJobFeed {
	#inputs: LocalInputs;
	readonly #offsets = new Map<string, { source: JobTextSource; end: number; open: boolean }>();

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
			pull: () => this.delta(),
		};
	}

	delta(): JobFeedDelta {
		const { process, widgetInputs } = this.#inputs;
		if (!widgetInputs) return { pids: process ? [...process.pids()] : undefined };
		const sources: JobFeedSource[] = [];
		const offered = widgetInputs.sources();
		for (const source of offered) {
			const known = this.#offsets.get(source.id);
			const reset = known !== undefined && known.source !== source;
			const from = known && !reset ? known.end : 0;
			const chunk = source.read(from);
			this.#offsets.set(source.id, { source, end: chunk.end, open: chunk.open });
			if (chunk.text.length === 0 && known && !reset && known.open === chunk.open) continue;
			sources.push({
				id: source.id,
				label: source.label,
				text: chunk.text,
				open: chunk.open,
				...(reset ? { reset: true } : {}),
			});
		}
		// A source no longer offered never comes back (a child job the root evicted): forget it here, where
		// its entry holds the source and all of its text, and tell main to drop its copy.
		let gone: string[] | undefined;
		if (this.#offsets.size > offered.length) {
			const ids = new Set(offered.map(source => source.id));
			for (const id of this.#offsets.keys()) {
				if (ids.has(id)) continue;
				this.#offsets.delete(id);
				(gone ??= []).push(id);
			}
		}
		return {
			pids: process ? [...process.pids()] : undefined,
			brief: widgetInputs.brief(),
			sources,
			...(gone ? { gone } : {}),
		};
	}

	/** The final push transferred the output to main; later pulls retain no inputs. */
	close(): void {
		this.#inputs = {};
		this.#offsets.clear();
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
	#cleanup: (() => Promise<void>) | undefined;
	#foregroundWindowSpent: boolean | undefined;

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
		return this.#manager.controllerFor(this.id, this.generation);
	}

	get foregroundWindowSpent(): boolean | undefined {
		return this.#foregroundWindowSpent;
	}

	set foregroundWindowSpent(spent: boolean | undefined) {
		this.#manager.setForegroundWindowSpent(this.id, this.generation, spent);
		this.#foregroundWindowSpent = spent;
	}

	get retainedArtifactsCleanup(): (() => Promise<void>) | undefined {
		return this.#cleanup;
	}

	/** Hands the cleanup to main's row, which runs it on eviction. */
	set retainedArtifactsCleanup(cleanup: (() => Promise<void>) | undefined) {
		this.#cleanup = cleanup;
		this.#manager.setRetainedArtifactsCleanup(this.id, cleanup);
	}
}

/** Worker-side {@link JobWidgetRegistry} over the root's main-thread widgets. */
class RemoteJobWidgets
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

	caption(job: AsyncJob): string | undefined {
		return this.#remote.callSync("widgetCaption", job.id);
	}

	requestCaption(job: AsyncJob): void {
		this.#remote.notify("widgetRequestCaption", job.id);
	}

	subscribe(listener: () => void): () => void {
		return localUnsubscribe(this.#remote.callSync("widgetSubscribe", listener));
	}

	/** The root session owns the widgets; a worker never disposes them. */
	dispose(): void {}
}

/** Kept run contexts must not capture a registration's body or feed. */
function localRunContext(ctx: WireRunContext): AsyncJobRunContext {
	return {
		jobId: ctx.jobId,
		signal: fromWireSignal(ctx.signal),
		reportProgress: ctx.reportProgress,
		markRunning: () => ignoreSettle(ctx.markRunning()),
	};
}

/** Worker-side root job manager; see the module doc. */
export class RemoteAsyncJobManager
	extends remoteClass<AsyncJobManagerProtocol>()({
		atCapacity: "get",
<<<<<<< HEAD
		freezeProjectJobs: "callSync",
		thawProjectJobs: "callSync",
		availableSlots: "get",
		latestGeneration: "get",
		retireShellJob: "callSync",
		notifyJob: "notify",
		setResultTail: "callSync",
		setEndTime: "callSync",
		publishCompleted: "callSync",
||||||| 571236a1085b
		publishCompleted: "callSync",
=======
>>>>>>> 899836acd5f0
		publishFailed: "callSync",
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
		isJobResultConsumed: "callSync",
		transferJobs: "callSync",
		evictCompletedJobs: "callSync",
		getEvictedJob: "callSync",
		getEvictedJobs: "callSync",
		waitForAll: "call",
		waitForOwnerJobs: "call",
		drainDeliveries: "call",
		isDeliverySuppressed: "callSync",
		isDeliveryPending: "callSync",
		isDeliverySuperseded: "callSync",
		/** Forward a row's `retainedArtifactsCleanup` assignment to main. */
		setRetainedArtifactsCleanup: "notify",
	})
	implements AsyncJobManagerApi
{
	readonly tailCursors = new TailCursorStore(this);
	readonly #remote: RemoteObject<AsyncJobManagerProtocol>;
<<<<<<< HEAD
	readonly #local = new Map<number, LocalInputs>();
	readonly #settled = new Map<number, Promise<void>>();
	readonly #controllers = new Map<number, AbortController>();
||||||| 571236a1085b
	readonly #local = new Map<string, LocalInputs>();
	readonly #settled = new Map<string, Promise<void>>();
	readonly #controllers = new Map<string, AbortController>();
=======
	readonly #local = new Map<string, LocalJob>();
	readonly #expiry = new Map<string, NodeJS.Timeout>();
	readonly #discarded = (jobId: string, registrationId: number): void => {
		if (this.#local.get(jobId)?.registrationId === registrationId) this.#dropLocal(jobId);
	};
	readonly #settled = new Map<string, Promise<void>>();
	readonly #controllers = new Map<string, AbortController>();
>>>>>>> 899836acd5f0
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

	onJobSettled(listener: () => void): () => void {
		return localUnsubscribe(this.#remote.callSync("onJobSettled", listener));
	}

	onDeliverySettled(listener: () => void): () => void {
		return localUnsubscribe(this.#remote.callSync("onDeliverySettled", listener));
	}

	onJobsChanged(listener: () => void, ids?: readonly string[]): () => void {
		return localUnsubscribe(this.#remote.callSync("onJobsChanged", listener, ids));
	}

	onDeliverySettled(listener: () => void): () => void {
		return localUnsubscribe(this.#remote.callSync("onDeliverySettled", listener));
	}

	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
<<<<<<< HEAD
		const local: LocalInputs | undefined =
			options?.process || options?.widgetInputs || options?.outputs
				? { process: options.process, widgetInputs: options.widgetInputs, outputs: options.outputs }
||||||| 571236a1085b
		const local: LocalInputs | undefined =
			options?.process || options?.widgetInputs
				? { process: options.process, widgetInputs: options.widgetInputs }
=======
		const inputs: LocalInputs | undefined =
			options?.process || options?.widgetInputs
				? { process: options.process, widgetInputs: options.widgetInputs }
>>>>>>> 899836acd5f0
				: undefined;
<<<<<<< HEAD
		const feed = local && (local.process || local.widgetInputs) ? new WorkerJobFeed(local) : undefined;
||||||| 571236a1085b
		const feed = local ? new WorkerJobFeed(local) : undefined;
=======
		const feed = inputs ? new WorkerJobFeed(inputs) : undefined;
		let pending: { readonly run: AsyncJobRun; readonly feed: WorkerJobFeed | undefined } | undefined = { run, feed };
>>>>>>> 899836acd5f0
		const wired: WireJobRun = async ctx => {
			const body = pending;
			pending = undefined;
			if (!body) throw new Error(`Job ${ctx.jobId} already ran`);
			try {
				return await body.run(localRunContext(ctx));
			} finally {
<<<<<<< HEAD
				// Sent ahead of the result, so main's final widget read sees the job's last output.
				if (feed && ctx.pushFeed) ignoreSettle(ctx.pushFeed(feed.delta()));
||||||| 571236a1085b
				// Sent ahead of the result, so main's final widget read sees the job's last output.
				if (feed && ctx.pushFeed) ignoreSettle(ctx.pushFeed(feed.delta()));
				if (local) this.#expireLocal(ctx.jobId, local);
=======
				if (body.feed) {
					// Ordered before the result, so main's last widget read sees all output.
					if (ctx.pushFeed) ignoreSettle(ctx.pushFeed(body.feed.delta()));
					body.feed.close();
					this.#settleLocal(ctx.jobId);
				}
>>>>>>> 899836acd5f0
			}
		};
		const wireOptions: WireRegisterOptions = {
			parentJob: options?.parentJob,
			id: options?.id,
			slug: options?.slug,
			ownerId: options?.ownerId,
			messageFailureOwners: options?.messageFailureOwners,
			agentId: options?.agentId,
			onProgress: options?.onProgress,
			queued: options?.queued,
			foreground: options?.foreground,
			deliveryGroup: options?.deliveryGroup,
			intent: options?.intent,
			toolCallId: options?.toolCallId,
			feed: feed?.wire(),
<<<<<<< HEAD
			origin: options?.origin,
			holdsRun: options?.holdsRun,
			deadlineAt: options?.deadlineAt,
			quietEligible: options?.quietEligible,
			startTime: options?.startTime,
			admitted: options?.admitted,
			onRetire: local
				? () => {
						this.#local.delete(row.generation);
						return options?.onRetire?.();
					}
				: options?.onRetire,
			outputs: options?.outputs && {
				list: () => options.outputs!.list(),
				readLines: (stream, request) => options.outputs!.readLines(stream, request),
			},
||||||| 571236a1085b
=======
			onDiscard: inputs ? this.#discarded : undefined,
>>>>>>> 899836acd5f0
		};
<<<<<<< HEAD
		const row = this.#remote.callSync("register", type, label, wired, wireOptions);
		if (local) this.#local.set(row.generation, local);
		return row.id;
||||||| 571236a1085b
		const id = this.#remote.callSync("register", type, label, wired, wireOptions);
		if (local) this.#local.set(id, local);
		return id;
=======
		const { id, registrationId } = this.#remote.callSync("register", type, label, wired, wireOptions);
		this.#dropLocal(id);
		if (inputs) this.#local.set(id, { inputs, registrationId });
		return id;
>>>>>>> 899836acd5f0
	}

	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: { id?: string; ownerId?: string; agentId?: string },
	): string {
		const id = this.#remote.callSync("publishCompleted", type, label, result, options);
		this.#dropLocal(id);
		return id;
	}

	cancel(id: string, filter?: AsyncJobFilter, reason?: unknown): boolean {
		return this.#remote.callSync("cancel", id, filter, toWireReason(reason));
	}

	getJob(id: string): AsyncJob | undefined {
		const wire = this.#remote.callSync("getJob", id);
<<<<<<< HEAD
		if (!wire) return undefined;
||||||| 571236a1085b
		if (!wire) {
			this.#local.delete(id);
			return undefined;
		}
=======
		if (!wire) {
			this.#dropLocal(id);
			return undefined;
		}
>>>>>>> 899836acd5f0
		return this.#row(wire);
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

	/** Main's `computeOwnerWake` over its manager and its own `registry` (this worker's proxy of it), in one round trip. */
	ownerWake(registry: AgentRegistryApi | undefined, agentId: string | undefined): OwnerWake {
		return this.#remote.callSync("ownerWake", registry, agentId);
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

	outputsFor(id: string, generation: number): JobOutputSet {
		return {
			list: async () => (await this.#remote.call("listOutputs", id, generation)) ?? [],
			readLines: (stream, request) => this.#remote.call("readOutputLines", id, stream, request, generation),
		};
	}

	registerDeliverySink(ownerId: string, sink: AsyncJobDeliverySink, notify?: (batch: JobNotify) => void): () => void {
		return localUnsubscribe(
			this.#remote.callSync(
				"registerDeliverySink",
				ownerId,
				(jobId, text, job) => sink(jobId, text, job ? this.#row(job) : undefined),
				notify,
			),
		);
	}

	cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number, reason: unknown): Promise<AsyncJobReapResult> {
		return this.#remote.call("cancelAndReapOwnerJobs", ownerId, deadlineAt, toWireReason(reason));
	}

	/** One main `whenSettled` call per job id while it is pending; resolves (never rejects) on settle or link loss. */
	whenSettled(jobId: string, generation: number): Promise<void> {
		let settled = this.#settled.get(generation);
		if (!settled) {
			settled = this.#remote.call("whenSettled", jobId, generation).then(
				() => {
					this.#settled.delete(generation);
				},
				() => {
					this.#settled.delete(generation);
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
		const controller = new AbortController();
		const signal = this.#remote.callSync("signal", jobId, generation);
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
<<<<<<< HEAD
		return new RemoteAsyncJob(this, wire, this.#local.get(wire.generation));
||||||| 571236a1085b
		return new RemoteAsyncJob(this, wire, this.#local.get(wire.id));
=======
		let local = this.#local.get(wire.id);
		if (local && local.registrationId !== wire.registrationId) {
			this.#dropLocal(wire.id);
			local = undefined;
		}
		return new RemoteAsyncJob(this, wire, local?.inputs);
>>>>>>> 899836acd5f0
	}

	#rows(wires: AsyncJobWire[]): AsyncJob[] {
		return wires.map(wire => this.#row(wire));
	}
<<<<<<< HEAD
||||||| 571236a1085b

	/** Drop a settled job's live inputs once main's row is certainly gone. */
	#expireLocal(jobId: string, local: LocalInputs): void {
		const timer = setTimeout(() => {
			if (this.#local.get(jobId) === local) this.#local.delete(jobId);
		}, LOCAL_INPUTS_RETENTION_MS);
		timer.unref();
	}
=======

	/** Retain background inputs for stream readers; main's discard notification releases foreground inputs earlier. */
	#settleLocal(jobId: string): void {
		if (!this.#local.has(jobId)) return;
		const timer = setTimeout(() => this.#dropLocal(jobId), LOCAL_INPUTS_RETENTION_MS);
		timer.unref();
		this.#expiry.set(jobId, timer);
	}

	#dropLocal(jobId: string): void {
		clearTimeout(this.#expiry.get(jobId));
		this.#expiry.delete(jobId);
		this.#local.delete(jobId);
	}
>>>>>>> 899836acd5f0
}
