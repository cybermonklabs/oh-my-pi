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
 * {@link WireJobFeed} whose pulls and final push this module answers.
 */
import type { JobWidgetView } from "../../tools/details/job-widget";
import type {
	AsyncJob,
	AsyncJobDeliverySink,
	AsyncJobDetails,
	AsyncJobFilter,
	AsyncJobManagerApi,
	AsyncJobProcess,
	AsyncJobPublishOptions,
	AsyncJobRegisterOptions,
	AsyncJobRun,
	AsyncJobRunResult,
	AsyncJobType,
	JobNotify,
} from "../../async/job-manager";
import type {
	JobIncarnation,
	ResultId,
	ResultOwnerBinding,
	ResultOwnerIdentity,
	ResultWitnessProof,
	ResultWitnessReader,
} from "../../async/result-custody";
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
} from "./async-jobs-protocol";
import { ignoreSettle, localUnsubscribe } from "./support";

/** Live inputs of a job registered from this worker. */
interface LocalInputs {
	readonly outputs?: JobOutputSet;
	readonly process?: AsyncJobProcess;
	readonly widgetInputs?: JobWidgetInputs;
}

/** Reads a worker job's live inputs as {@link JobFeedDelta}s: each source's text since the last read. */
class WorkerJobFeed {
	readonly #inputs: LocalInputs;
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
	readonly resultId?: ResultId;
	readonly jobIncarnation?: JobIncarnation;
	readonly ownerBinding?: ResultOwnerBinding;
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
		this.resultId = wire.resultId;
		this.jobIncarnation = wire.jobIncarnation;
		this.ownerBinding = wire.ownerBinding;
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
		cancel: "callSync",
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
		cancelAndReapOwnerJobs: "call",
		drainDeliveries: "call",
		isDeliverySuppressed: "callSync",
		isDeliveryPending: "callSync",
		isDeliverySuperseded: "callSync",
		getResultCustodyState: "callSync",
		getResultOwnerBinding: "callSync",
		isDeliveryCurrent: "callSync",
		adoptDelivery: "callSync",
		confirm: "callSync",
		abandon: "callSync",
		retireResultOwner: "callSync",
		beginResultTransfer: "callSync",
		finishResultTransfer: "callSync",
		getPendingResultTransfers: "callSync",
		supplyResultWitness: "callSync",
		/** Forward a row's `retainedArtifactsCleanup` assignment to main. */
		setRetainedArtifactsCleanup: "notify",
	})
	implements AsyncJobManagerApi
{
	readonly tailCursors = new TailCursorStore(this);
	readonly #remote: RemoteObject<AsyncJobManagerProtocol>;
	readonly #local = new Map<number, LocalInputs>();
	readonly #settled = new Map<number, Promise<void>>();
	readonly #controllers = new Map<number, AbortController>();
	/** Launch-binding readers of this thread's session sinks, by owner id; main cannot call them synchronously. */
	readonly #launchBindings = new Map<string, () => ResultOwnerBinding | undefined>();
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

	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
		const local: LocalInputs | undefined =
			options?.process || options?.widgetInputs || options?.outputs
				? { process: options.process, widgetInputs: options.widgetInputs, outputs: options.outputs }
				: undefined;
		const feed = local && (local.process || local.widgetInputs) ? new WorkerJobFeed(local) : undefined;
		const wired: WireJobRun = async ctx => {
			try {
				return await run({
					jobId: ctx.jobId,
					signal: fromWireSignal(ctx.signal),
					reportProgress: ctx.reportProgress,
					markRunning: () => ignoreSettle(ctx.markRunning()),
				});
			} finally {
				// Sent ahead of the result, so main's final widget read sees the job's last output.
				if (feed && ctx.pushFeed) ignoreSettle(ctx.pushFeed(feed.delta()));
			}
		};
		const wireOptions: WireRegisterOptions = {
			parentJob: options?.parentJob,
			id: options?.id,
			slug: options?.slug,
			ownerId: options?.ownerId,
			ownerBinding:
				options?.ownerBinding ?? (options?.parentJob ? undefined : this.#launchBinding(options?.ownerId)),
			agentId: options?.agentId,
			onProgress: options?.onProgress,
			queued: options?.queued,
			foreground: options?.foreground,
			deliveryGroup: options?.deliveryGroup,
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
						this.#local.delete(row.generation);
						return options?.onRetire?.();
					}
				: options?.onRetire,
			outputs: options?.outputs && {
				list: () => options.outputs!.list(),
				readLines: (stream, request) => options.outputs!.readLines(stream, request),
			},
		};
		const row = this.#remote.callSync("register", type, label, wired, wireOptions);
		if (local) this.#local.set(row.generation, local);
		return row.id;
	}

	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: AsyncJobPublishOptions,
	): string {
		return this.#remote.callSync("publishCompleted", type, label, result, this.#publishOptions(options));
	}

	publishFailed(type: AsyncJobType, label: string, errorText: string, options: AsyncJobPublishOptions): string {
		return this.#remote.callSync("publishFailed", type, label, errorText, this.#publishOptions(options));
	}

	getJob(id: string): AsyncJob | undefined {
		const wire = this.#remote.callSync("getJob", id);
		if (!wire) return undefined;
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

	registerDeliverySink(
		owner: string | ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		notify?: (batch: JobNotify) => void,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
		launchBinding?: () => ResultOwnerBinding | undefined,
	): () => void {
		const unsubscribe = localUnsubscribe(
			this.#remote.callSync(
				"registerDeliverySink",
				owner,
				(jobId, text, job, receipt) => sink(jobId, text, this.#row(job), receipt),
				notify,
				proof,
				readProof,
			),
		);
		if (typeof owner === "string") return unsubscribe;
		const ownerId = owner.owner.agentId;
		if (launchBinding) this.#launchBindings.set(ownerId, launchBinding);
		else this.#launchBindings.delete(ownerId);
		return () => {
			if (this.#launchBindings.get(ownerId) === launchBinding) this.#launchBindings.delete(ownerId);
			unsubscribe();
		};
	}

	freezeResultOwner(owner: ResultOwnerIdentity): () => void {
		return localUnsubscribe(this.#remote.callSync("freezeResultOwner", owner));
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
		return new RemoteAsyncJob(this, wire, this.#local.get(wire.generation));
	}

	/** The binding a job `ownerId` launches now carries, read from its session in this thread. */
	#launchBinding(ownerId: string | undefined): ResultOwnerBinding | undefined {
		return ownerId === undefined ? undefined : this.#launchBindings.get(ownerId)?.();
	}

	#publishOptions(options: AsyncJobPublishOptions): AsyncJobPublishOptions {
		return options.ownerBinding ? options : { ...options, ownerBinding: this.#launchBinding(options.ownerId) };
	}

	#rows(wires: AsyncJobWire[]): AsyncJob[] {
		return wires.map(wire => this.#row(wire));
	}
}
