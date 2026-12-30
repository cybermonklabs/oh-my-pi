import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { PipeStreams } from "@oh-my-pi/pi-natives";
import { errorText, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { StructuredSubagentOutput } from "@oh-my-pi/pi-tui/tools/task";
import type { EvalHeldAgentResult } from "@oh-my-pi/pi-tui/tools/eval";
import type { OutputMeta } from "@oh-my-pi/pi-tui/tools/output-meta";
import { IrcBus } from "../irc/bus";
import type { JobWidgetInputs, JobWidgetRegistry } from "../job-widgets/types";
import {
	type AttemptReceipt,
	type ClaimedResult,
	type ClaimToken,
	type EvalClaimRun,
	decodeResultPayload,
	type ManagedResultRecord,
	newResultIdentity,
	type PendingResultMarker,
	type PendingResultTransfer,
	type PreparedAggregateResult,
	ResultCustody,
	type ResultCustodyState,
	type ResultDetachReason,
	type ResultDeliveryOutcome,
	type ResultId,
	type ResultIdentity,
	type ResultOwnerBinding,
	type ResultOwnerIdentity,
	type ResultPayload,
	type ResultWitnessProof,
	type ResultWitnessReader,
	sameResultOwner,
} from "./result-custody";

const DEFAULT_RETENTION_MS = 5 * 60 * 1000;
/**
 * A settled job row whose result was already consumed — auto-delivered to its
 * sink, or recovered by a foreground `wait` snapshot — has
 * served its inspectability purpose: the model holds the result, and later
 * job snapshots listing it for the full retention window is exactly the
 * "background jobs hang around after they complete" complaint. Evict shortly
 * after consumption instead; the short grace still covers a follow-up
 * `agent://<id>` read of the just-delivered pointer. Unconsumed rows
 * (dead-lettered deliveries, still-retrying sinks, watch-suppressed jobs
 * nobody polled) keep the full {@link DEFAULT_RETENTION_MS} window.
 */
const CONSUMED_RESULT_EVICTION_MS = 30_000;
/**
 * Extra delay after an `async-result` delivery settles (its `ASIDE_MESSAGE_COMMIT`
 * hook fires, resolving `enqueueWithReceipt()`) before retained artifacts are
 * removed. The commit hook fires when the follow-up is inserted into the
 * transcript, not after the model's next provider call has actually read it —
 * this window gives that round trip time to complete before the backing
 * `<id>.md`/`.json` files disappear out from under an advertised `agent://` URL.
 */
const RETAINED_ARTIFACTS_CLEANUP_GRACE_MS = 60_000;
/**
 * Upper bound on how long retained-artifacts cleanup waits for a hung
 * delivery sink before giving up and running cleanup anyway. Without this,
 * a sink that never settles (e.g. a yield-queue receipt whose owning
 * session is gone) would leak the temp directory for the process lifetime
 * (PR #10625 review). Matches {@link DEFAULT_RETENTION_MS}: by the time a
 * job would have been evicted anyway, there is no realistic path left for
 * the model to still read the advertised `agent://` pointer.
 */
const RETAINED_ARTIFACTS_CLEANUP_MAX_WAIT_MS = DEFAULT_RETENTION_MS;
const DEFAULT_MAX_RUNNING_JOBS = 15;
/**
 * Abort reason of a shutdown: the owning session shutting down the entire manager, or a
 * session that goes away without a stop cutting its own jobs off. The task executor parks
 * (rather than tombstones) a subagent whose job it aborts, so `omp --restore` goes on with it.
 */
export const ASYNC_JOB_MANAGER_SHUTDOWN_REASON = Symbol("AsyncJobManager shutdown");

/** Kind of work a managed job runs; drives job-row badges and delivery labels. */
export type AsyncJobType = "bash" | "task" | "eval" | "message";

/** Settled job-body payload: delivery text plus its parsed structured output. */
export interface AsyncJobRunResult {
	text: string;
	structured?: StructuredSubagentOutput;
	/** See {@link AsyncJob.agentOutputPublished}. */
	agentOutputPublished?: boolean;
	/** Keep a successful result available to inspectors without pushing it. */
	silent?: boolean;
}

/**
 * Job-body failure that still carries the run's structured output, so a
 * strict-mode schema violation fails the job without dropping the parsed
 * (invalid) payload.
 */
export class AsyncJobError extends Error {
	constructor(
		message: string,
		readonly structured?: StructuredSubagentOutput,
	) {
		super(message);
		this.name = "AsyncJobError";
	}
}

/** Progress metadata retained for renderers and multimodal completion delivery. */
export interface AsyncJobDetails extends Record<string, unknown> {
	/** Images recovered from command output, independent of text truncation. */
	images?: ImageContent[];
	/** Tool output metadata needed when a completion is delivered or recovered later. */
	meta?: OutputMeta;
	/**
	 * The subagents whose results the job's own result hands over (a work pool's workers): its
	 * delivery, a `wait` snapshot and a kill's report name them, so `omp --restore` knows the owner
	 * holds their results once it took the job's.
	 */
	agentResults?: EvalHeldAgentResult[];
}

/**
 * Progress record of one task job's agent. A batch `task` call shares one
 * `progress` array across its jobs, so the entry whose `id` is `agentId` wins;
 * a job reporting only its own spawn falls back to the first entry. Used by job
 * snapshots and eval `wait()` progress rows.
 */
export function agentProgress(
	details: AsyncJobDetails | undefined,
	agentId: string,
): Record<string, unknown> | undefined {
	const progress = details?.progress;
	if (!Array.isArray(progress)) return undefined;
	let first: Record<string, unknown> | undefined;
	for (const record of progress) {
		if (!isRecord(record)) continue;
		if (record.id === agentId) return record;
		first ??= record;
	}
	return first;
}

export interface AsyncJob extends ResultIdentity {
	ownerBinding?: ResultOwnerBinding;
	durableRunId?: string;
	id: string;
	type: AsyncJobType;
	status: "running" | "completed" | "failed" | "cancelled";
	startTime: number;
	/** When the job's run settled; `endTime - startTime` is its frozen run duration. */
	endTime?: number;
	label: string;
	/**
	 * What the job is for, in the model's words: the `i` intent on the call
	 * that started it, as one line of plain text. Job views lead with it over
	 * the `label`. Only tools whose call starts a single job set it.
	 */
	intent?: string;
	abortController: AbortController;
	promise: Promise<void>;
	resultText?: string;
	errorText?: string;
	/**
	 * Parsed structured completion for a job whose work selected an output
	 * schema. The holder snapshots it at acceptance for delivery.
	 */
	structured?: StructuredSubagentOutput;
	/** Latest progress text the running job reported (a bash job's output tail). */
	progressText?: string;
	/** Latest tool-render details reported by the running job. */
	latestDetails?: AsyncJobDetails;
	/**
	 * Registry id of the agent that registered the job (e.g. "Main",
	 * "AuthLoader"). Used by scoped cancel/list APIs so a subagent's teardown
	 * does not cancel its parent's jobs. Undefined for callers that don't
	 * supply an id (e.g. legacy tests, SDK consumers without an agent context).
	 */
	ownerId?: string;
	/**
	 * Registry id of the subagent this job runs (task/tan/vibe jobs). Lets
	 * job-view code link a job row to its AgentRegistry ref even when the job
	 * id differs from the agent id (vibe turn jobs, tan clones).
	 */
	agentId?: string;
	/**
	 * Whether this job's turn published the agent's `<agentId>.md` output. A
	 * follow-up turn that neither yielded nor produced a message result writes
	 * none, so `agent://<agentId>` still holds an earlier turn's output; job
	 * bodies that know this report it so deliveries advertise only the handles
	 * that answer for this turn. Undefined where the body does not report it.
	 */
	agentOutputPublished?: boolean;
	/** The process the job runs, when it spawns one. */
	process?: AsyncJobProcess;
	/** What the job's live widget reads; set by bash and task jobs. */
	widgetInputs?: JobWidgetInputs;
	/**
	 * Job is registered but parked behind a caller-managed gate (e.g. a task
	 * batch semaphore). Queued jobs do not count toward the running-job limit
	 * until the caller invokes `markRunning()` from the run context.
	 */
	queued?: boolean;
	/**
	 * Job backs a foreground tool call that may still auto-background. It is
	 * hidden from job listings and its delivery is suppressed until
	 * {@link AsyncJobManager.backgroundJob} promotes it; a call that finishes in
	 * the foreground hands it to {@link AsyncJobManager.releaseForegroundJob}.
	 */
	foreground?: boolean;
	/**
	 * Disposal closure for a detached spawn's temporary artifacts directory
	 * that `runStructuredSubagent()` retained past completion (so a
	 * delayed `agent://<id>` handle in an `async-result` delivery still
	 * resolves). The manager invokes and clears this exactly once — on
	 * eviction or manager disposal — so the retained directory does not
	 * outlive the job row it was kept alive for.
	 */
	retainedArtifactsCleanup?: () => Promise<void>;
}

/**
 * The process a job runs, for job inspectors (the jobs sheet): set by bodies
 * that spawn one (bash), absent for in-process work (eval, task).
 */
export interface AsyncJobProcess {
	/** Full command line; the job label is cut to 120 characters. */
	readonly command: string;
	/** Directory the command started in. */
	readonly cwd: string;
	/** Live pids the command spawned, in spawn order; empty before it starts and after it ends. */
	pids(): readonly number[];
	/** Copies of the bytes crossing the command's pipes, kept with the job row (`proc://<id>/streams`). */
	readonly streams?: PipeStreams;
}

export type AsyncJobDeliverySink = (
	jobId: string,
	text: string,
	job: AsyncJob,
	receipt: AttemptReceipt,
) => ResultDeliveryOutcome | Promise<ResultDeliveryOutcome>;

export interface AsyncJobManagerOptions {
	/** Explicitly give worker warm-up its own lifetime for accepted results. */
	resultScope?: "worker-warm-up";
	/** Delivery sink for jobs registered without an owner. */
	onJobComplete?: AsyncJobDeliverySink;
	/**
	 * Running-job cap; `0` or less means no limit. A function is re-read on every capacity check so a
	 * live setting resizes the cap.
	 */
	maxRunningJobs?: number | (() => number);
	retentionMs?: number;
	/**
	 * Delay after a job's `async-result` delivery settles before its retained
	 * artifacts are removed (see {@link RETAINED_ARTIFACTS_CLEANUP_GRACE_MS}).
	 * Defaults to that constant; tests override to `0` to assert cleanup
	 * without a real-time wait.
	 */
	retainedArtifactsCleanupGraceMs?: number;
	/**
	 * Upper bound on how long retained-artifacts cleanup waits for a job's
	 * delivery to settle before giving up and running cleanup anyway (see
	 * {@link RETAINED_ARTIFACTS_CLEANUP_MAX_WAIT_MS}). Defaults to that
	 * constant; tests override to a small value to assert the bound without
	 * a real-time wait.
	 */
	retainedArtifactsCleanupMaxWaitMs?: number;
	/**
	 * Delay before a settled job row is evicted once its result has been
	 * consumed (delivered to a sink or recovered by a foreground snapshot).
	 * Defaults to {@link CONSUMED_RESULT_EVICTION_MS}; tests override to a
	 * small value to assert eviction without real-time waits.
	 */
	consumedResultEvictionMs?: number;
}

interface MessageDeliveryOwner {
	binding: ResultOwnerBinding;
	attachmentId: string;
}

interface AggregateJob {
	readonly job: AsyncJob;
	readonly watches: Map<ResultId, ResultIdentity>;
	prepared?: PreparedAggregateResult & { readonly text: string };
}

export interface AsyncJobDeliveryState {
	queued: number;
	delivering: boolean;
	nextRetryAt?: number;
	pendingJobIds: string[];
}

export interface AsyncJobReapResult {
	settled: boolean;
	pendingJobIds: string[];
	completion: Promise<void>;
}

export interface AsyncJobRegisterOptions {
	id?: string;
	/** Registry id of the agent that owns this job; used to scope cancelAll. */
	ownerId?: string;
	ownerBinding?: ResultOwnerBinding;
	durableRunId?: string;
	messageFailureOwners?: readonly string[];
	/** Registry id of the subagent this job runs; see {@link AsyncJob.agentId}. */
	agentId?: string;
	onProgress?: (text: string, details?: AsyncJobDetails) => void | Promise<void>;
	/** Register the job in queued state; see {@link AsyncJob.queued}. */
	queued?: boolean;
	/** Track a task that started outside the manager even when the execution limit is reached. */
	alreadyRunning?: boolean;
	/** Register the job as backing a foreground call; see {@link AsyncJob.foreground}. */
	foreground?: boolean;
	/** Hold member results under the lifetime of this task job. */
	aggregate?: boolean;
	/** The process the job runs; see {@link AsyncJob.process}. */
	process?: AsyncJobProcess;
	/** See {@link AsyncJob.intent}. */
	intent?: string;
	/** See {@link AsyncJob.widgetInputs}. */
	widgetInputs?: JobWidgetInputs;
}

export type AsyncJobPublishOptions = Pick<
	AsyncJobRegisterOptions,
	"id" | "ownerId" | "ownerBinding" | "agentId" | "durableRunId"
>;

/**
 * Filter applied to job query/cancel/delivery APIs. Matches jobs registered by
 * exactly `ownerId` (registry id from `AgentRegistry`, e.g. "Main",
 * "AuthLoader"); `ownerId: undefined` matches only unowned jobs. Omit the
 * filter entirely for a manager-wide view.
 */
export interface AsyncJobFilter {
	ownerId?: string;
	owner?: ResultOwnerIdentity;
	identity?: ResultIdentity;
}

/** What a job body receives from {@link AsyncJobManagerApi.register}. */
export interface AsyncJobRunContext {
	jobId: string;
	signal: AbortSignal;
	reportProgress: (text: string, details?: AsyncJobDetails) => Promise<void>;
	/** Clear the queued flag once the job actually starts executing. */
	markRunning: () => void;
}

/** A job body: the work {@link AsyncJobManagerApi.register} runs and tracks. */
export type AsyncJobRun = (ctx: AsyncJobRunContext) => Promise<string | AsyncJobRunResult>;

export interface AsyncJobBackgroundOptions {
	/** Refuse promotion once the job has settled or is already visible. */
	onlyIfRunningInForeground: boolean;
}

/**
 * The job surface sessions, tools and subagents use on their root's manager.
 * {@link AsyncJobManager} implements it on the root's thread; a subagent worker
 * holds a remote implementation (`thread/services/async-jobs-remote.ts`) whose
 * job ids, rows and deliveries stay on the root's manager.
 */
export interface AsyncJobManagerApi {
	/** Live widgets of this root's jobs, when the root session provides them. */
	readonly widgets: JobWidgetRegistry | undefined;
	/** True when the running-job count has reached the configured cap. */
	readonly atCapacity: boolean;
	/** Calls `listener` whenever a job settles; returns the unsubscribe. */
	onJobSettled(listener: () => void): () => void;
	/** Calls `listener` after an owned delivery attempt leaves the pending-delivery bookkeeping. */
	onDeliverySettled(listener: () => void): () => void;
	/** Start tracking `run` as a job; returns its id. */
	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string;
	/** Deliver an already-completed result without consuming a running-job slot. */
	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: AsyncJobPublishOptions,
	): string;
	/**
	 * Cancel one running job, aborting it with `reason`; a filter whose owner does not
	 * match reads as not-found.
	 */
	cancel(id: string, filter?: AsyncJobFilter, reason?: unknown): boolean;
	getJob(id: string, filter?: AsyncJobFilter): AsyncJob | undefined;
	/** Running background jobs; foreground-backed jobs stay hidden until promoted. */
	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[];
	/** Settled background jobs, newest first. */
	getRecentJobs(limit?: number, filter?: AsyncJobFilter): AsyncJob[];
	/** Every background job row. */
	getAllJobs(filter?: AsyncJobFilter): AsyncJob[];
	/** Promote a foreground-backed job to a background job; false for unknown ids. */
	backgroundJob(jobId: string, options?: AsyncJobBackgroundOptions): boolean;
	/** Drop a foreground-backed job whose result the foreground call already returned. */
	releaseForegroundJob(jobId: string): void;
	getDeliveryState(filter?: AsyncJobFilter): AsyncJobDeliveryState;
	hasPendingDeliveries(filter?: AsyncJobFilter): boolean;
	watchJobs(jobs: readonly ResultIdentity[]): number;
	unwatchJobs(jobs: readonly ResultIdentity[]): number;
	watchAggregateMember(aggregate: ResultIdentity, member: ResultIdentity): boolean;
	claimAggregateMember(
		aggregate: ResultIdentity,
		member: ResultIdentity,
		owner: ResultOwnerIdentity,
	): ClaimedResult | undefined;
	prepareAggregateResult(
		aggregate: ResultIdentity,
		text: string,
		details: AsyncJobDetails | undefined,
		included: readonly ClaimToken[],
	): boolean;
	isJobResultConsumed(identity: ResultIdentity): boolean;
	getResultCustodyState(identity: ResultIdentity): ResultCustodyState | undefined;
	getResultOwnerBinding(ownerId: string): ResultOwnerBinding | undefined;
	isDeliveryCurrent(receipt: AttemptReceipt): boolean;
	adoptDelivery(receipt: AttemptReceipt, receiver: string): ClaimToken | undefined;
	claim(identity: ResultIdentity, receiver: string, destination: ResultOwnerIdentity): ClaimedResult | undefined;
	isCurrentClaim(token: ClaimToken): boolean;
	matchesEvalClaim(token: ClaimToken, agentId: string, durableRunId: string): boolean;
	getEvalClaimRuns(token: ClaimToken): EvalClaimRun[] | undefined;
	confirm(token: ClaimToken): boolean;
	confirmClaims(tokens: readonly ClaimToken[], markerEntryId?: string): boolean;
	abandon(token: ClaimToken, markerEntryId?: string): boolean;
	markClaimSubmitted(token: ClaimToken, markerEntryId: string): boolean;
	markClaimsSubmitted(tokens: readonly ClaimToken[], markerEntryId: string): boolean;
	markResultMarkerWriterFenced(token: ClaimToken): boolean;
	getPendingResultMarkers(owner: ResultOwnerIdentity): PendingResultMarker[];
	freezeResultOwner(owner: ResultOwnerIdentity): () => void;
	retireResultOwner(owner: ResultOwnerIdentity): void;
	beginResultTransfer(source: ResultOwnerBinding, target: ResultOwnerBinding): string;
	finishResultTransfer(transferId: string, outcome: "source" | "destination"): boolean;
	getPendingResultTransfers(owner: ResultOwnerIdentity): PendingResultTransfer[];
	supplyResultWitness(binding: ResultOwnerBinding): void;
	/** Cancel running jobs (scoped by `filter`), aborting each with `reason`. */
	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void;
	/** Evict settled jobs matching the filter now; returns how many. */
	evictCompletedJobs(filter?: AsyncJobFilter): number;
	waitForAll(): Promise<void>;
	registerDeliverySink(
		binding: ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
	): (reason?: ResultDetachReason) => void;
	/** Wait until every job owned by `ownerId` settled; false when `timeoutMs` elapses first. */
	waitForOwnerJobs(ownerId: string, options?: { timeoutMs?: number; excludeSuppressed?: boolean }): Promise<boolean>;
	/** Cancel every job owned by `ownerId`, aborting each with `reason`, then wait until `deadlineAt`. */
	cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number, reason: unknown): Promise<AsyncJobReapResult>;
	drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean>;
	isDeliverySuppressed(identity: ResultIdentity): boolean;
	isDeliveryPending(identity: ResultIdentity): boolean;
	isDeliverySuperseded(identity: ResultIdentity): boolean;
}

export class AsyncJobManager implements AsyncJobManagerApi {
	static #instance: AsyncJobManager | undefined;

	/** Legacy pointer to the first live root; child routing uses the parent's scoped manager instead. */
	static instance(): AsyncJobManager | undefined {
		return AsyncJobManager.#instance;
	}

	/** Install or clear the process-global instance. */
	static setInstance(value: AsyncJobManager | undefined): void {
		AsyncJobManager.#instance = value;
	}

	/** Reset the process-global instance. Test-only. */
	static resetForTests(): void {
		AsyncJobManager.#instance = undefined;
	}

	readonly #jobs = new Map<string, AsyncJob>();
	readonly #aggregateJobs = new Map<ResultId, AggregateJob>();
	readonly #scope = crypto.randomUUID();
	readonly #custody: ResultCustody;
	readonly #isolated: boolean;
	readonly #unsubscribeCustody: () => void;
	readonly #attachmentBindings = new Set<ResultOwnerBinding>();
	readonly #captureAttachments = new WeakMap<AsyncJob, string>();
	readonly #silent = new WeakSet<AsyncJob>();
	readonly #evictionTimers = new Map<string, NodeJS.Timeout>();
	readonly #releasedForegroundJobs = new Set<ResultId>();
	/** Who hears that a released foreground job's row was discarded; dropped with the row or its promotion. */
	readonly #discardListeners = new WeakMap<AsyncJob, () => void>();
	#nextAutoId = 1;
	readonly #messageOwners = new WeakMap<AsyncJob, readonly MessageDeliveryOwner[]>();
	readonly #maxRunningJobsOption: AsyncJobManagerOptions["maxRunningJobs"];
	readonly #retentionMs: number;
	readonly #retainedArtifactsCleanupGraceMs: number;
	readonly #retainedArtifactsCleanupMaxWaitMs: number;
	readonly #consumedResultEvictionMs: number;
	#disposal?: Promise<boolean>;
	#disposed = false;
	/** Live widgets of this root's jobs; set by the root session when widgets are available. */
	widgets: JobWidgetRegistry | undefined;
	readonly #settleListeners = new Set<() => void>();
	readonly #deliverySettleListeners = new Set<() => void>();

	/**
	 * Calls `listener` whenever a job settles (completed, failed or cancelled), so
	 * views counting running jobs repaint even when no result delivery follows.
	 * Returns the unsubscribe.
	 */
	onJobSettled(listener: () => void): () => void {
		this.#settleListeners.add(listener);
		return () => {
			this.#settleListeners.delete(listener);
		};
	}

	onDeliverySettled(listener: () => void): () => void {
		this.#deliverySettleListeners.add(listener);
		return () => {
			this.#deliverySettleListeners.delete(listener);
		};
	}

	#filterJobs(jobs: Iterable<AsyncJob>, filter?: AsyncJobFilter): AsyncJob[] {
		return Array.from(jobs).filter(job =>
			this.#matchesFilter(job, job.ownerId, this.#custody.binding(job, job.ownerBinding)?.owner, filter),
		);
	}

	#matchesFilter(
		identity: ResultIdentity,
		ownerId: string | undefined,
		owner: ResultOwnerIdentity | undefined,
		filter?: AsyncJobFilter,
	): boolean {
		return (
			(!filter || !("ownerId" in filter) || filter.ownerId === ownerId) &&
			(!filter?.owner || (owner !== undefined && sameResultOwner(owner, filter.owner))) &&
			(!filter?.identity ||
				(filter.identity.jobIncarnation === identity.jobIncarnation &&
					filter.identity.resultId === identity.resultId))
		);
	}

	#visibleJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#filterJobs(this.#jobs.values(), filter).filter(job => !job.foreground);
	}

	constructor(options: AsyncJobManagerOptions) {
		this.#isolated = options.resultScope === "worker-warm-up";
		this.#custody = this.#isolated ? new ResultCustody() : ResultCustody.global();
		if (options.onJobComplete) this.#attach(this.#unbound(), options.onJobComplete);
		this.#unsubscribeCustody = this.#custody.subscribe((record, deliveryOwner) =>
			this.#onCustodyChange(record, deliveryOwner),
		);
		this.#maxRunningJobsOption = options.maxRunningJobs;
		this.#retentionMs = Math.max(0, Math.floor(options.retentionMs ?? DEFAULT_RETENTION_MS));
		this.#retainedArtifactsCleanupGraceMs = Math.max(
			0,
			Math.floor(options.retainedArtifactsCleanupGraceMs ?? RETAINED_ARTIFACTS_CLEANUP_GRACE_MS),
		);
		this.#retainedArtifactsCleanupMaxWaitMs = Math.max(
			0,
			Math.floor(options.retainedArtifactsCleanupMaxWaitMs ?? RETAINED_ARTIFACTS_CLEANUP_MAX_WAIT_MS),
		);
		this.#consumedResultEvictionMs = Math.max(
			0,
			Math.floor(options.consumedResultEvictionMs ?? CONSUMED_RESULT_EVICTION_MS),
		);
	}

	/**
	 * Effective running-job cap, resolved at check time: `Infinity` when the configured cap is `0` or
	 * less, else the cap floored to at least 1.
	 */
	get #maxRunningJobs(): number {
		const option = this.#maxRunningJobsOption;
		const value = (typeof option === "function" ? option() : option) ?? DEFAULT_MAX_RUNNING_JOBS;
		return value > 0 ? Math.max(1, Math.floor(value)) : Number.POSITIVE_INFINITY;
	}

	/** True when the running-job count has reached the configured cap. */
	get atCapacity(): boolean {
		if (this.#disposed) return true;
		// Mirror register(): queued jobs hold no execution slot.
		let activeCount = 0;
		for (const job of this.#jobs.values()) {
			if (job.status === "running" && !job.queued) activeCount++;
		}
		return activeCount >= this.#maxRunningJobs;
	}

	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
		if (this.#disposed) {
			throw new Error("Async job manager is disposed");
		}
		if (options?.aggregate && (options.foreground || type !== "task")) {
			throw new Error("Only background task jobs can admit aggregate results");
		}
		// Queued jobs hold no execution slot yet — only count jobs that are
		// actually running so a large parked batch cannot starve registration.
		let activeCount = 0;
		for (const existing of this.#jobs.values()) {
			if (existing.status === "running" && !existing.queued) activeCount++;
		}
		const maxRunningJobs = this.#maxRunningJobs;
		// A running job may need a peer's reply before it can give up its slot.
		const tracksExistingTask = type === "task" && options?.alreadyRunning === true;
		if (activeCount >= maxRunningJobs && !tracksExistingTask && (type !== "message" || options?.queued !== true)) {
			throw new Error(
				`Background job limit reached (${maxRunningJobs}). Wait for running jobs to finish or cancel one.`,
			);
		}

		const id = this.#resolveJobId(options?.id);
		const abortController = new AbortController();
		const startTime = Date.now();
		const completion = Promise.withResolvers<void>();

		const job: AsyncJob = {
			...newResultIdentity(),
			id,
			type,
			status: "running",
			startTime,
			label,
			...(options?.intent ? { intent: options.intent } : {}),
			abortController,
			promise: completion.promise,
			ownerId: options?.ownerBinding?.owner.agentId ?? options?.ownerId,
			ownerBinding: this.#captureBinding(options),
			durableRunId: options?.durableRunId,
			agentId: options?.agentId,
			process: options?.process,
			widgetInputs: options?.widgetInputs,
			queued: options?.queued === true,
			...(options?.foreground ? { foreground: true } : {}),
		};
		this.#rememberAttachment(job);
		if (type === "message" && job.ownerId !== undefined) {
			const owners: MessageDeliveryOwner[] = [];
			for (const ownerId of new Set([job.ownerId, ...(options?.messageFailureOwners ?? [])])) {
				const binding = ownerId === job.ownerId ? job.ownerBinding : this.getResultOwnerBinding(ownerId);
				const attachmentId = binding?.attachmentId;
				if (binding && attachmentId) owners.push({ binding, attachmentId });
			}
			this.#messageOwners.set(job, owners);
		}
		this.#jobs.set(id, job);
		const aggregate: AggregateJob | undefined = options?.aggregate ? { job, watches: new Map() } : undefined;
		if (aggregate) this.#aggregateJobs.set(job.resultId, aggregate);

		const reportProgress = async (text: string, details?: AsyncJobDetails): Promise<void> => {
			if (job.endTime !== undefined) return;
			job.progressText = text;
			if (details) job.latestDetails = details;
			if (!options?.onProgress) return;
			try {
				await options.onProgress(text, details);
			} catch (error) {
				logger.warn("Async job progress callback failed", {
					jobId: id,
					error: errorText(error),
				});
			}
		};
		void (async () => {
			try {
				const outcome = await run({
					jobId: id,
					signal: abortController.signal,
					reportProgress,
					markRunning: () => {
						job.queued = false;
					},
				});
				job.endTime = Date.now();
				if (aggregate && job.status !== "cancelled") {
					const prepared = aggregate.prepared;
					if (!prepared || typeof outcome !== "string" || outcome !== prepared.text) {
						throw new Error("The aggregate job returned a different result than it prepared");
					}
					const payload = decodeResultPayload(prepared.bytes);
					job.endTime = payload.endTime;
					job.latestDetails = payload.latestDetails;
				}
				const text = typeof outcome === "string" ? outcome : outcome.text;
				const structured = typeof outcome === "string" ? undefined : outcome.structured;
				if (structured) job.structured = structured;
				if (typeof outcome !== "string" && outcome.agentOutputPublished !== undefined) {
					job.agentOutputPublished = outcome.agentOutputPublished;
				}
				job.resultText = text;
				if (typeof outcome !== "string" && outcome.silent) this.#silent.add(job);
				if (job.status !== "cancelled") job.status = "completed";
			} catch (error) {
				job.endTime = Date.now();
				try {
					if (error instanceof AsyncJobError) job.structured = error.structured;
					const message = error instanceof Error ? error.message : undefined;
					if (typeof message === "string") job.errorText = message;
				} catch {
					// A thrown proxy can trap classification or access to its structured payload.
				}
				job.errorText ??= errorText(error);
				if (job.status !== "cancelled") job.status = "failed";
			}
			if (job.status !== "cancelled") this.#recordAgentReply(job);
			if (aggregate && job.status !== "completed") job.latestDetails = undefined;
			if (!job.foreground) this.#acceptResult(job);
			if (this.#releasedForegroundJobs.has(job.resultId)) this.#discardForegroundJob(id);
			else this.#scheduleEviction(job);
			for (const listener of this.#settleListeners) {
				try {
					listener();
				} catch (error) {
					logger.warn("Async job settle listener failed", {
						jobId: id,
						error: errorText(error),
					});
				}
			}
		})().then(completion.resolve, completion.reject);
		return id;
	}

	/**
	 * Deliver an already-completed result through the normal owner-scoped job
	 * queue without consuming a running-job slot.
	 */
	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: AsyncJobPublishOptions,
	): string {
		if (this.#disposed) throw new Error("Async job manager is disposed");
		const id = this.#resolveJobId(options.id);
		const now = Date.now();
		const job: AsyncJob = {
			...newResultIdentity(),
			id,
			type,
			status: "completed",
			startTime: now,
			endTime: now,
			label,
			abortController: new AbortController(),
			promise: Promise.resolve(),
			ownerId: options.ownerBinding?.owner.agentId ?? options.ownerId,
			ownerBinding: this.#captureBinding(options),
			durableRunId: options.durableRunId,
			agentId: options.agentId,
			resultText: result.text,
			structured: result.structured,
			agentOutputPublished: result.agentOutputPublished,
		};
		this.#rememberAttachment(job);
		this.#jobs.set(id, job);
		this.#recordAgentReply(job);
		if (result.silent) this.#silent.add(job);
		this.#acceptResult(job);
		this.#scheduleEviction(job);
		return id;
	}

	/**
	 * A settled job that runs a subagent carries that agent's outcome to the
	 * job's owner, which answers whatever the owner asked the agent before now:
	 * a reply `wait` must not keep reporting as owed.
	 */
	#recordAgentReply(job: AsyncJob): void {
		if (job.agentId !== undefined && job.ownerId !== undefined) IrcBus.recordReply(job.agentId, job.ownerId);
	}

	/**
	 * Once no job of agent `agentId` is left here, the IRC bus forgets the
	 * agent (see {@link IrcBus.forgetAgent}); a job of it still registered
	 * keeps its marks, since that job still carries the agent's outcome.
	 */
	#forgetAgentWithoutJobs(agentId: string): void {
		for (const job of this.#jobs.values()) {
			if (job.agentId === agentId) return;
		}
		IrcBus.forgetAgent(agentId);
	}

	/**
	 * Cancel a single job by id, aborting it with `reason` (the platform's own
	 * abort reason without one). When a filter is given and its owner does not
	 * match the job's owner, the call is treated as not-found (returns false)
	 * so cross-agent cancellation is rejected at the manager level.
	 */
	cancel(id: string, filter?: AsyncJobFilter, reason?: unknown): boolean {
		const job = this.getJob(id, filter);
		if (!job) return false;
		if (job.status !== "running") return false;
		job.status = "cancelled";
		job.abortController.abort(reason);
		return true;
	}

	getJob(id: string, filter?: AsyncJobFilter): AsyncJob | undefined {
		const job = this.#jobs.get(id);
		return job && this.#matchesFilter(job, job.ownerId, this.#custody.binding(job, job.ownerBinding)?.owner, filter)
			? job
			: undefined;
	}

	/** Running background jobs; foreground-backed jobs stay hidden until promoted. */
	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#visibleJobs(filter).filter(job => job.status === "running");
	}

	/** Settled background jobs, newest first; foreground-backed jobs stay hidden. */
	getRecentJobs(limit = 10, filter?: AsyncJobFilter): AsyncJob[] {
		return this.#visibleJobs(filter)
			.filter(job => job.status !== "running")
			.sort((a, b) => b.startTime - a.startTime)
			.slice(0, limit);
	}

	/** Every background job row; foreground-backed jobs stay hidden until promoted. */
	getAllJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#visibleJobs(filter);
	}

	/**
	 * Promote a foreground-backed job to a real background job: it becomes
	 * visible to listings and its completion is delivered (re-enqueued when it
	 * already settled during the foreground wait). Check eligibility on this
	 * row because a worker's snapshot can become stale before promotion.
	 */
	backgroundJob(jobId: string, options?: AsyncJobBackgroundOptions): boolean {
		const job = this.#jobs.get(jobId);
		if (!job) return false;
		if (options?.onlyIfRunningInForeground && (job.status !== "running" || !job.foreground)) return false;
		if (!job.foreground) return true;
		job.foreground = undefined;
		// A release that came first no longer discards the row once its run settles.
		this.#releasedForegroundJobs.delete(job.resultId);
		this.#discardListeners.delete(job);
		if (job.status === "completed" || job.status === "failed") this.#acceptResult(job);
		return true;
	}

	/**
	 * Drop a foreground-backed job whose result the foreground call already
	 * returned (or whose call aborted). The row is discarded as soon as its run
	 * settles and never surfaces as a background job, unless
	 * {@link backgroundJob} promotes it first.
	 */
	releaseForegroundJob(jobId: string): void {
		const job = this.#jobs.get(jobId);
		if (!job?.foreground) return;
		if (job.endTime !== undefined) this.#discardForegroundJob(jobId);
		else this.#releasedForegroundJobs.add(job.resultId);
	}

	/**
	 * Call `listener` once the row of `job`, a foreground job, is discarded after
	 * {@link releaseForegroundJob}. A promotion or any other end of the row drops it unheard.
	 */
	onForegroundDiscard(job: AsyncJob, listener: () => void): void {
		if (job.foreground && this.#jobs.get(job.id) === job) this.#discardListeners.set(job, listener);
	}

	getDeliveryState(filter?: AsyncJobFilter): AsyncJobDeliveryState {
		const deliveries = this.#custody
			.active(this.#scope)
			.filter(
				({ record, deliveryOwner }) =>
					record.state.kind !== "held" &&
					!(record.state.kind === "adopted" && record.state.markerEntryId !== undefined) &&
					!this.#custody.isWatched(record) &&
					this.#matchesFilter(record, record.ownerId, deliveryOwner, filter),
			)
			.map(({ record }) => record);
		let nextRetryAt: number | undefined;
		for (const record of deliveries) {
			if (record.state.kind !== "scheduled") continue;
			nextRetryAt = Math.min(nextRetryAt ?? Infinity, record.nextAttemptAt);
		}
		return {
			queued: deliveries.length,
			delivering: deliveries.some(record => record.state.kind === "offered" || record.state.kind === "adopted"),
			nextRetryAt,
			pendingJobIds: deliveries.map(record => record.jobId),
		};
	}

	hasPendingDeliveries(filter?: AsyncJobFilter): boolean {
		return this.getDeliveryState(filter).queued > 0;
	}

	watchJobs(jobs: readonly ResultIdentity[]): number {
		let watched = 0;
		for (const job of new Map(jobs.map(job => [job.resultId, job])).values()) {
			const exists = Array.from(this.#jobs.values()).some(
				row => row.resultId === job.resultId && row.jobIncarnation === job.jobIncarnation,
			);
			if (exists && this.#custody.watch(this.#scope, job)) watched++;
		}
		return watched;
	}

	unwatchJobs(jobs: readonly ResultIdentity[]): number {
		let removed = 0;
		for (const job of new Map(jobs.map(job => [job.resultId, job])).values()) {
			if (this.#custody.unwatch(this.#scope, job)) removed++;
		}
		return removed;
	}

	watchAggregateMember(aggregate: ResultIdentity, member: ResultIdentity): boolean {
		const record = this.#runningAggregate(aggregate);
		if (!record || member.resultId === aggregate.resultId) return false;
		const { job, watches } = record;
		const previous = watches.get(member.resultId);
		if (previous) return previous.jobIncarnation === member.jobIncarnation;
		const row = Array.from(this.#jobs.values()).find(
			candidate => candidate.resultId === member.resultId && candidate.jobIncarnation === member.jobIncarnation,
		);
		if (!row || row.foreground || row.type !== "task") return false;
		const aggregateOwner = this.#custody.binding(job, job.ownerBinding)?.owner ?? this.#unbound(job.ownerId).owner;
		const memberOwner = this.#custody.binding(row, row.ownerBinding)?.owner ?? this.#unbound(row.ownerId).owner;
		if (!sameResultOwner(aggregateOwner, memberOwner) || !this.#custody.watch(this.#scope, member)) return false;
		watches.set(member.resultId, { resultId: member.resultId, jobIncarnation: member.jobIncarnation });
		return true;
	}

	claimAggregateMember(
		aggregate: ResultIdentity,
		member: ResultIdentity,
		owner: ResultOwnerIdentity,
	): ClaimedResult | undefined {
		const record = this.#runningAggregate(aggregate);
		if (!record || record.watches.get(member.resultId)?.jobIncarnation !== member.jobIncarnation) return undefined;
		const aggregateOwner = this.#custody.binding(record.job, record.job.ownerBinding)?.owner;
		if (!aggregateOwner || !sameResultOwner(aggregateOwner, owner)) return undefined;
		return this.#custody.claim(this.#scope, member, "workpool:drain", owner, aggregate);
	}

	prepareAggregateResult(
		aggregate: ResultIdentity,
		text: string,
		details: AsyncJobDetails | undefined,
		included: readonly ClaimToken[],
	): boolean {
		const record = this.#runningAggregate(aggregate);
		if (!record) return false;
		const payload = this.#resultPayload(record.job);
		const prepared = this.#custody.prepareAggregate(
			aggregate,
			{ ...payload, text, latestDetails: details },
			included,
		);
		if (!prepared) return false;
		record.prepared = { ...prepared, text };
		return true;
	}

	#runningAggregate(identity: ResultIdentity): AggregateJob | undefined {
		const record = this.#aggregateJobs.get(identity.resultId);
		return record?.job.jobIncarnation === identity.jobIncarnation && record.job.status === "running"
			? record
			: undefined;
	}

	isJobResultConsumed(identity: ResultIdentity): boolean {
		const state = this.getResultCustodyState(identity);
		return state?.kind === "ended" && state.reason === "delivered";
	}

	getResultCustodyState(identity: ResultIdentity): ResultCustodyState | undefined {
		return this.#custody.state(identity);
	}

	isDeliveryCurrent(receipt: AttemptReceipt): boolean {
		return this.#custody.isCurrentOffer(receipt);
	}

	adoptDelivery(receipt: AttemptReceipt, receiver: string): ClaimToken | undefined {
		return this.#custody.adopt(receipt, receiver);
	}

	claim(identity: ResultIdentity, receiver: string, destination: ResultOwnerIdentity): ClaimedResult | undefined {
		return this.#custody.claim(this.#scope, identity, receiver, destination);
	}

	isCurrentClaim(token: ClaimToken): boolean {
		return this.#custody.isCurrentClaim(token);
	}

	matchesEvalClaim(token: ClaimToken, agentId: string, durableRunId: string): boolean {
		return this.#custody.matchesEvalClaim(token, agentId, durableRunId);
	}

	getEvalClaimRuns(token: ClaimToken): EvalClaimRun[] | undefined {
		return this.#custody.evalClaimRuns(token);
	}

	confirm(token: ClaimToken): boolean {
		return this.#custody.confirm(token);
	}

	confirmClaims(tokens: readonly ClaimToken[], markerEntryId?: string): boolean {
		return this.#custody.confirmClaims(tokens, markerEntryId);
	}

	abandon(token: ClaimToken, markerEntryId?: string): boolean {
		return this.#custody.abandon(token, markerEntryId);
	}

	markClaimSubmitted(token: ClaimToken, markerEntryId: string): boolean {
		return this.markClaimsSubmitted([token], markerEntryId);
	}

	markClaimsSubmitted(tokens: readonly ClaimToken[], markerEntryId: string): boolean {
		return this.#custody.submitClaims(tokens, markerEntryId);
	}

	markResultMarkerWriterFenced(token: ClaimToken): boolean {
		return this.#custody.markMarkerWriterFenced(token);
	}

	getPendingResultMarkers(owner: ResultOwnerIdentity): PendingResultMarker[] {
		return this.#custody.pendingMarkers(owner);
	}

	freezeResultOwner(owner: ResultOwnerIdentity): () => void {
		return this.#custody.freeze(owner);
	}

	retireResultOwner(owner: ResultOwnerIdentity): void {
		for (const binding of this.#attachmentBindings) {
			if (sameResultOwner(binding.owner, owner)) this.#attachmentBindings.delete(binding);
		}
		this.#custody.retire(owner);
	}

	beginResultTransfer(source: ResultOwnerBinding, target: ResultOwnerBinding): string {
		return this.#custody.beginTransfer(source, target);
	}

	finishResultTransfer(transferId: string, outcome: "source" | "destination"): boolean {
		return this.#custody.finishTransfer(transferId, outcome);
	}

	getPendingResultTransfers(owner: ResultOwnerIdentity): PendingResultTransfer[] {
		return this.#custody.pendingTransfers(owner);
	}

	supplyResultWitness(binding: ResultOwnerBinding): void {
		this.#custody.supplyWitness(binding);
	}

	isDeliverySuppressed(identity: ResultIdentity): boolean {
		return (
			this.#custody.isWatched(identity) ||
			Array.from(this.#jobs.values()).some(
				job =>
					job.resultId === identity.resultId &&
					job.jobIncarnation === identity.jobIncarnation &&
					(job.foreground || this.#silent.has(job)),
			) ||
			this.getResultCustodyState(identity)?.kind === "ended"
		);
	}

	isDeliveryPending(identity: ResultIdentity): boolean {
		const state = this.getResultCustodyState(identity);
		return state?.kind === "scheduled" || state?.kind === "offered" || state?.kind === "adopted";
	}

	isDeliverySuperseded(identity: ResultIdentity): boolean {
		return this.#custody.isForegroundDelivered(identity);
	}

	/**
	 * Cancel running jobs. With a filter, cancels only jobs the matching owner
	 * registered; with no filter, cancels every running job
	 * (used by `dispose()` to nuke the manager's state).
	 *
	 * `reason` is forwarded to each job's `AbortController.abort`, so a session
	 * teardown can tag its owned jobs with {@link ASYNC_JOB_MANAGER_SHUTDOWN_REASON}
	 * before `dispose()` runs — the task executor reads it to park (not
	 * tombstone) a subagent interrupted purely by process shutdown.
	 */
	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void {
		if (filter?.ownerId !== undefined || filter?.owner) this.#handoffMessageJobs(filter);
		this.#cancelJobs(filter, reason);
	}

	#handoffMessageJobs(filter: AsyncJobFilter): void {
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "running" && job.status !== "failed") continue;
			const owners = this.#messageOwners.get(job);
			if (!owners) continue;
			const remaining = owners.slice(owners.findIndex(({ binding }) => binding.owner.agentId === job.ownerId) + 1);
			const fallback = this.#liveMessageOwner(remaining);
			if (!fallback) continue;
			if (job.status === "failed" && !this.#custody.redirectMessage(job, fallback.binding, fallback.attachmentId))
				continue;
			this.#setMessageOwner(job, fallback);
			this.#messageOwners.set(job, remaining.slice(remaining.indexOf(fallback)));
		}
	}

	#liveMessageOwner(owners: readonly MessageDeliveryOwner[] | undefined): MessageDeliveryOwner | undefined {
		return owners?.find(
			({ binding, attachmentId }) => this.#custody.captureAttachment(binding.owner) === attachmentId,
		);
	}

	#setMessageOwner(job: AsyncJob, { binding, attachmentId }: MessageDeliveryOwner): void {
		job.ownerId = binding.owner.agentId;
		job.ownerBinding = binding;
		this.#captureAttachments.set(job, attachmentId);
	}

	#cancelJobs(filter?: AsyncJobFilter, reason?: unknown): void {
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "running") continue;
			job.status = "cancelled";
			job.abortController.abort(reason);
		}
	}

	/** Retire completed rows while leaving accepted results in the holder. */
	evictCompletedJobs(filter?: AsyncJobFilter): number {
		let evicted = 0;
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "completed" && job.status !== "failed") continue;
			if (this.#evictJob(job.id)) evicted += 1;
		}
		return evicted;
	}

	async waitForAll(): Promise<void> {
		await Promise.all(Array.from(this.#jobs.values()).map(job => job.promise));
	}

	registerDeliverySink(
		binding: ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
	): (reason?: ResultDetachReason) => void {
		if (this.#disposed) throw new Error("Async job manager is disposed");
		const captured = structuredClone(binding);
		for (const previous of this.#attachmentBindings) {
			if (sameResultOwner(previous.owner, captured.owner)) this.#attachmentBindings.delete(previous);
		}
		this.#attachmentBindings.add(captured);
		const detach = this.#attach(captured, sink, proof, readProof);
		return reason => {
			this.#attachmentBindings.delete(captured);
			detach(reason);
		};
	}

	getResultOwnerBinding(ownerId: string): ResultOwnerBinding | undefined {
		for (const binding of Array.from(this.#attachmentBindings).reverse()) {
			if (binding.owner.agentId !== ownerId) continue;
			const attachmentId = this.#custody.captureAttachment(binding.owner, this.#scope);
			if (attachmentId) return { ...structuredClone(binding), attachmentId };
		}
		return undefined;
	}

	getResultAttachmentId(owner: ResultOwnerIdentity): string | undefined {
		return this.#custody.captureAttachment(owner, this.#scope);
	}

	#attach(
		binding: ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
	): (reason?: ResultDetachReason) => void {
		return this.#custody.attach(
			this.#scope,
			binding,
			(record, receipt) => {
				const payload = decodeResultPayload(record.payload);
				const job: AsyncJob = {
					id: record.jobId,
					resultId: record.resultId,
					jobIncarnation: record.jobIncarnation,
					ownerId: record.ownerId,
					ownerBinding: structuredClone(record.binding),
					type: payload.type,
					status: payload.status,
					startTime: payload.startTime,
					endTime: payload.endTime,
					label: payload.label,
					intent: payload.intent,
					agentId: payload.agentId,
					agentOutputPublished: payload.agentOutputPublished,
					structured: payload.structured,
					latestDetails: payload.latestDetails,
					durableRunId: payload.durableRunId,
					abortController: new AbortController(),
					promise: Promise.resolve(),
					process:
						payload.command === undefined ? undefined : { command: payload.command, cwd: "", pids: () => [] },
					resultText: payload.status === "completed" ? payload.text : undefined,
					errorText: payload.status === "failed" ? payload.text : undefined,
				};
				return sink(record.jobId, payload.text, job, receipt);
			},
			proof,
			readProof,
		);
	}

	#captureBinding(
		options?: Pick<AsyncJobRegisterOptions, "ownerBinding" | "ownerId">,
	): ResultOwnerBinding | undefined {
		if (options?.ownerBinding) return structuredClone(options.ownerBinding);
		return options?.ownerId === undefined ? undefined : this.getResultOwnerBinding(options.ownerId);
	}

	#rememberAttachment(job: AsyncJob): void {
		const attachmentId =
			job.ownerBinding?.attachmentId ??
			(job.ownerId === undefined ? this.getResultAttachmentId(this.#unbound().owner) : undefined);
		if (attachmentId) this.#captureAttachments.set(job, attachmentId);
	}

	#unbound(ownerId?: string): ResultOwnerBinding {
		return {
			owner: {
				rootToken: this.#scope,
				agentId: ownerId ?? "",
				generation: -1,
				conversation: { kind: "memory", memoryId: this.#scope, resetEntryId: null },
			},
			witness: { kind: "live" },
		};
	}

	#resultPayload(job: AsyncJob): ResultPayload {
		return {
			type: job.type,
			status: job.status === "failed" ? "failed" : "completed",
			text: (job.status === "failed" ? job.errorText : job.resultText) ?? "",
			startTime: job.startTime,
			endTime: job.endTime ?? Date.now(),
			label: job.label,
			intent: job.intent,
			agentId: job.agentId,
			agentOutputPublished: job.agentOutputPublished,
			structured: job.structured,
			latestDetails: job.latestDetails,
			command: job.process?.command,
			durableRunId: job.durableRunId,
		};
	}

	#acceptResult(job: AsyncJob): void {
		const messageOwner = this.#liveMessageOwner(this.#messageOwners.get(job));
		if (messageOwner) this.#setMessageOwner(job, messageOwner);
		const aggregate = this.#aggregateJobs.get(job.resultId);
		if (aggregate) this.#aggregateJobs.delete(job.resultId);
		this.#custody.accept(
			this.#scope,
			job,
			job.id,
			job.ownerId,
			job.ownerBinding ?? this.#unbound(job.ownerId),
			this.#resultPayload(job),
			this.#silent.has(job) || job.status === "cancelled",
			this.#captureAttachments.get(job),
			aggregate && {
				watches: aggregate.watches.values(),
				prepared: job.status === "completed" ? aggregate.prepared : undefined,
			},
		);
	}

	#onCustodyChange(record: ManagedResultRecord, deliveryOwner: ResultOwnerIdentity): void {
		const job = this.getJob(record.jobId, { identity: record });
		if (record.state.kind === "ended" && record.state.reason === "delivered" && job) {
			this.#scheduleEviction(job, this.#consumedResultEvictionMs);
		}
		if (record.ownerId === undefined || (!job && !this.#custody.captureAttachment(deliveryOwner, this.#scope)))
			return;
		for (const listener of this.#deliverySettleListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("Async job delivery settle listener failed", {
					resultId: record.resultId,
					error: errorText(error),
				});
			}
		}
	}

	/**
	 * Wait until every job owned by `ownerId` has settled — its run promise
	 * resolved, which for cancelled jobs means the underlying process actually
	 * exited. Jobs registered while waiting (e.g. by a follow-up turn) are
	 * awaited too. Returns false when `timeoutMs` elapses first.
	 *
	 * `excludeSuppressed` skips jobs whose delivery is suppressed (acknowledged
	 * or `wait`-watched): those can never re-wake a run, so quiescence barriers
	 * pass it to share one contract with the pending-async-wake predicate.
	 * Teardown reaps omit it — worktree safety concerns every owner process.
	 */
	async waitForOwnerJobs(
		ownerId: string,
		options?: { timeoutMs?: number; excludeSuppressed?: boolean },
	): Promise<boolean> {
		const deadline =
			options?.timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + Math.max(0, options.timeoutMs);
		const awaited = new Set<ResultId>();
		for (;;) {
			const pending = this.#filterJobs(this.#jobs.values(), { ownerId }).filter(
				job =>
					!awaited.has(job.resultId) && (options?.excludeSuppressed !== true || !this.isDeliverySuppressed(job)),
			);
			if (pending.length === 0) return true;
			for (const job of pending) awaited.add(job.resultId);
			const settled = await this.#waitForDeliveryPromise(
				Promise.all(pending.map(job => job.promise)).then(() => {}),
				deadline,
			);
			if (!settled) return false;
		}
	}

	/**
	 * Cancel every job owned by `ownerId`, aborting each with `reason`, then wait only
	 * until `deadlineAt`. A subagent of a job reads the kind of the cancel from `reason`
	 * (`turnAbortKind`), so every caller says it.
	 * The returned completion keeps waiting for actual process settlement when
	 * the deadline expires, so callers can move that cleanup out of the
	 * user-visible Task wait without losing ownership of the live work.
	 */
	async cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number, reason: unknown): Promise<AsyncJobReapResult> {
		this.cancelAll({ ownerId }, reason);
		const timeoutMs = Math.max(0, deadlineAt - Date.now());
		const settled = await this.waitForOwnerJobs(ownerId, { timeoutMs });
		if (settled) {
			return { settled: true, pendingJobIds: [], completion: Promise.resolve() };
		}
		const pendingJobIds = this.#filterJobs(this.#jobs.values(), { ownerId })
			.filter(job => job.status === "running" || job.status === "cancelled")
			.map(job => job.id);
		const completion = this.waitForOwnerJobs(ownerId).then(() => {});
		return { settled: false, pendingJobIds, completion };
	}

	async #waitForAllUntil(deadline: number): Promise<boolean> {
		const promises = Array.from(this.#jobs.values()).map(job => job.promise);
		if (promises.length === 0) return true;
		if (deadline === Number.POSITIVE_INFINITY) {
			await Promise.all(promises);
			return true;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) return false;

		const timeout = Promise.withResolvers<"timeout">();
		const timer = setTimeout(() => timeout.resolve("timeout"), remainingMs);
		timer.unref();
		try {
			const result = await Promise.race([Promise.all(promises).then(() => "settled" as const), timeout.promise]);
			return result === "settled";
		} finally {
			clearTimeout(timer);
		}
	}

	async drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean> {
		const deadline = options?.timeoutMs === undefined ? Infinity : Date.now() + Math.max(options.timeoutMs, 0);
		while (this.hasPendingDeliveries(options?.filter)) {
			if (!(await this.#waitForDeliveryPromise(this.#custody.changed, deadline))) return false;
		}
		return true;
	}

	dispose(options?: { timeoutMs?: number }): Promise<boolean> {
		if (this.#disposal) return this.#disposal;
		const disposed = Promise.withResolvers<boolean>();
		this.#disposal = disposed.promise;
		void this.#dispose(options).then(disposed.resolve, disposed.reject);
		return disposed.promise;
	}

	async #dispose(options?: { timeoutMs?: number }): Promise<boolean> {
		this.#disposed = true;
		this.#custody.disposeScope(this.#scope);
		this.#attachmentBindings.clear();
		this.#unsubscribeCustody();
		this.#clearEvictionTimers();
		this.#cancelJobs(undefined, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
		const deadline = Date.now() + Math.max(options?.timeoutMs ?? 3_000, 0);
		const jobsSettled = await this.#waitForAllUntil(deadline);
		if (this.#isolated) await this.#custody.close();
		const agentIds = new Set<string>();
		// Only already-ended results can skip the normal artifact grace on disposal.
		for (const job of this.#jobs.values()) {
			this.#runRetainedArtifactsCleanup(job, {
				bypassGrace: !this.isDeliveryPending(job) && this.getResultCustodyState(job)?.kind !== "held",
			});
			if (job.agentId !== undefined) agentIds.add(job.agentId);
		}
		this.#jobs.clear();
		for (const agentId of agentIds) IrcBus.forgetAgent(agentId);
		this.#releasedForegroundJobs.clear();
		this.widgets?.dispose();
		this.widgets = undefined;
		return jobsSettled;
	}

	/**
	 * Evict a released foreground job and, when it holds the newest auto id,
	 * return that id to the counter: it was never listed or delivered, so the
	 * next background job reuses it without gaps or ambiguity.
	 */
	#discardForegroundJob(jobId: string): void {
		const job = this.#jobs.get(jobId);
		const listener = job ? this.#discardListeners.get(job) : undefined;
		this.#evictJob(jobId);
		if (jobId === `bg_${this.#nextAutoId - 1}`) this.#nextAutoId -= 1;
		try {
			listener?.();
		} catch (error) {
			logger.warn("Async job discard listener failed", {
				jobId,
				error: errorText(error),
			});
		}
	}

	#resolveJobId(preferredId?: string): string {
		preferredId = preferredId?.trim();
		if (!preferredId) {
			// Monotonic for the manager's lifetime: evicted ids are never recycled,
			// so `bg_N` names one job for the whole session.
			while (true) {
				const id = `bg_${this.#nextAutoId}`;
				this.#nextAutoId += 1;
				if (!this.#jobs.has(id)) return id;
			}
		}

		const base = preferredId.trim();
		if (!this.#jobs.has(base)) return base;

		let suffix = 2;
		let candidate = `${base}-${suffix}`;
		while (this.#jobs.has(candidate)) {
			suffix += 1;
			candidate = `${base}-${suffix}`;
		}
		return candidate;
	}

	/**
	 * Give a receiver time to follow the artifact reference after it commits
	 * the result. Row eviction can precede both delivery and the grace period.
	 */
	#runRetainedArtifactsCleanup(job: AsyncJob, options?: { bypassGrace?: boolean }): void {
		const cleanup = job.retainedArtifactsCleanup;
		if (!cleanup) return;
		job.retainedArtifactsCleanup = undefined;
		const jobId = job.id;
		const bypassGrace = options?.bypassGrace === true;
		void this.#waitForJobDeliverySettledBounded(job, jobId)
			.then(() =>
				!bypassGrace && this.#retainedArtifactsCleanupGraceMs > 0
					? Bun.sleep(this.#retainedArtifactsCleanupGraceMs)
					: undefined,
			)
			.then(cleanup)
			.catch(error => {
				logger.warn("Async job retained artifacts cleanup failed", {
					jobId,
					error: errorText(error),
				});
			});
	}

	/** Give up waiting for an unsettled result so it cannot pin temp files indefinitely. */
	async #waitForJobDeliverySettledBounded(identity: ResultIdentity, jobId: string): Promise<void> {
		const deadline = Date.now() + this.#retainedArtifactsCleanupMaxWaitMs;
		for (;;) {
			const state = this.getResultCustodyState(identity);
			if (!state || state.kind === "ended") return;
			if (!(await this.#waitForDeliveryPromise(this.#custody.changed, deadline, true))) {
				logger.warn(
					"Async job delivery did not settle before the retained artifacts cleanup bound; running cleanup anyway",
					{
						jobId,
						resultId: identity.resultId,
						maxWaitMs: this.#retainedArtifactsCleanupMaxWaitMs,
					},
				);
				return;
			}
		}
	}

	#evictJob(jobId: string): boolean {
		clearTimeout(this.#evictionTimers.get(jobId));
		this.#evictionTimers.delete(jobId);
		const job = this.#jobs.get(jobId);
		if (job) {
			this.#releasedForegroundJobs.delete(job.resultId);
			this.#runRetainedArtifactsCleanup(job);
			this.#discardListeners.delete(job);
		}
		this.widgets?.forget(jobId);
		const evicted = this.#jobs.delete(jobId);
		if (job?.agentId !== undefined) this.#forgetAgentWithoutJobs(job.agentId);
		return evicted;
	}

	#scheduleEviction(job: AsyncJob, delayMs: number = this.#retentionMs): void {
		if (this.#disposed || this.#jobs.get(job.id) !== job) return;
		const delay = Math.max(0, Math.min(this.#retentionMs, delayMs));
		if (delay === 0) {
			this.#evictJob(job.id);
			return;
		}
		clearTimeout(this.#evictionTimers.get(job.id));
		const timer = setTimeout(() => {
			if (this.#jobs.get(job.id) === job) this.#evictJob(job.id);
		}, delay);
		timer.unref();
		this.#evictionTimers.set(job.id, timer);
	}

	#clearEvictionTimers(): void {
		for (const timer of this.#evictionTimers.values()) {
			clearTimeout(timer);
		}
		this.#evictionTimers.clear();
	}

	async #waitForDeliveryPromise(promise: Promise<void>, deadline: number, unref = false): Promise<boolean> {
		if (deadline === Number.POSITIVE_INFINITY) {
			await promise;
			return true;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) return false;
		const elapsed = Promise.withResolvers<false>();
		const timer = setTimeout(() => elapsed.resolve(false), remainingMs);
		if (unref) timer.unref();
		try {
			return await Promise.race([promise.then(() => true), elapsed.promise]);
		} finally {
			clearTimeout(timer);
		}
	}
}
