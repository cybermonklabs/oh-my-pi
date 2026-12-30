import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { PipeStreams } from "@oh-my-pi/pi-natives";
import { errorText, isRecord, logger, truncate } from "@oh-my-pi/pi-utils";
import type { StructuredSubagentOutput } from "../task/task-details";
import type { OutputMeta } from "../tools/output-meta-format";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { IrcBus } from "../irc/bus";
import { deriveJobSlug, sanitizeJobSlug } from "./job-id";
import type { JobOutputSet, JobResultTail } from "./job-output";
import type { NotifyBatch } from "./notify";
import {
	type AttemptReceipt,
	type ClaimToken,
	decodeResultPayload,
	type JobIncarnation,
	type ManagedResultRecord,
	newResultIdentity,
	type PendingResultTransfer,
	ResultCustody,
	type ResultCustodyState,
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
import { TailCursorStore } from "./wait-output";

import type { HandedOffJob } from "../session/agent-session-types";
import { yieldQueueStaleMessage } from "../session/yield-queue";
import type { JobWidgetInputs, JobWidgetRegistry } from "../job-widgets/types";

/**
 * How the session's async-result sink rejects a queued push that went stale because this manager
 * suppressed its delivery. Matched by message: the sink may sit behind the thread RPC boundary.
 */
const STALE_ASYNC_RESULT_ERROR = yieldQueueStaleMessage("async-result");
/** A passive run closed (or another transcript now owns the id). Never retry or mark consumed. */
export const CLOSED_ASYNC_DELIVERY = "Async job delivery scope has closed";
/** Receiver name of a claim the manager takes for a sink that settles by returning. */
const RETURNING_SINK_RECEIVER = "returning delivery sink";
const DEFAULT_RETENTION_MS = 5 * 60 * 1000;

/** Maximum characters kept in a command-derived async job label. */
export const ASYNC_JOB_LABEL_MAX_CHARS = 120;

/** Collapse a launch command to one display line (inline scripts embed newlines/tabs). */
export function collapseCommand(command: string | undefined): string {
	return command ? command.replaceAll(/\s+/gu, " ").trim() : "";
}

/** Format a command into a single-line bounded label stored on a managed job row. */
export function formatAsyncJobLabel(command: string): string {
	return truncate(collapseCommand(command), ASYNC_JOB_LABEL_MAX_CHARS, "...");
}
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
 * How long a settled `wake: "all"` member's push waits for its siblings (see {@link AsyncJob.deliveryGroup}): a
 * quarter of its own run, between 5s and 60s. Siblings of one fan-out finish within a share of their runtime of each
 * other, so the window scales with it; the floor still catches near-simultaneous finishes, and the cap keeps a result
 * from waiting long on a slow sibling, well inside a 5-minute prompt-cache lifetime.
 */
export function defaultWaveHoldMs(runMs: number): number {
	return Math.min(60_000, Math.max(5_000, Math.round(runMs / 4)));
}
/** Evicted job ids remembered for {@link AsyncJobManager.getEvictedJob}; the oldest go first. */
const EVICTED_JOB_LIMIT = 256;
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
/** Abort reason used only when the owning session shuts down the entire manager. */
export const ASYNC_JOB_MANAGER_SHUTDOWN_REASON = Symbol("AsyncJobManager shutdown");

/** Kind of work a managed job runs; drives job-row badges and delivery labels. */
export type AsyncJobType = "bash" | "task" | "eval" | "extension";

export type AsyncJobOrigin = "command" | "shellChild" | "eval";
export const QUIET_SUCCESS_MS = 1_000;
export const RETIRED_SHELL_PARENT = "Shell job observation has ended";

/** Serializable notification; routing and generation are checked on the manager's thread. */
export interface JobNotify extends NotifyBatch {
	id: string;
	generation: number;
	command?: string;
	pattern: string;
}

/** Settled job-body payload: delivery text plus its parsed structured output. */
export interface AsyncJobRunResult {
	text: string;
	structured?: StructuredSubagentOutput;
	/** See {@link AsyncJob.agentOutputPublished}. */
	agentOutputPublished?: boolean;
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

/**
 * What an evicted job's id still answers once its row is gone, so a reader
 * learns where its result went instead of a bare "not found".
 */
export interface EvictedJob {
	id: string;
	type: AsyncJobType;
	label: string;
	ownerId?: string;
	status: AsyncJob["status"];
	/** When the job's run settled. */
	endTime?: number;
	evictedAt: number;
	/** Whether its result reached the owner (pushed, or read by a snapshot) before the row went. */
	delivered: boolean;
	/** `expired`: retention ran out; `cleared`: its owner's session was reset, replaced, or switched. */
	reason: "expired" | "cleared";
}

export interface AsyncJob {
	readonly generation: number;
	/** Names this incarnation of the job: a reused id gets a new one. Set on every row the manager creates. */
	jobIncarnation?: JobIncarnation;
	/** Names this job's one result in custody (see `result-custody.ts`). Set on every row the manager creates. */
	resultId?: ResultId;
	/** The result owner captured at launch: whose conversation the result belongs to. */
	ownerBinding?: ResultOwnerBinding;
	origin?: AsyncJobOrigin;
	holdsRun?: boolean;
	deadlineAt?: number;
	quietEligible?: boolean;
	quiet?: boolean;
	outputs?: JobOutputSet;
	resultTail?: JobResultTail;
	/** Unused long-first-wait credit: this job spent its nonzero foreground window before promotion. */
	foregroundWindowSpent?: boolean;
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
	/**
	 * The tool call whose run this job is (an `eval` cell, a `bash` command). A session tool
	 * called from inside that run (eval's tool bridge, a shell tool command) carries it as
	 * `parentToolCallId`, so it can tell the job it runs in from the jobs it may wait on.
	 */
	toolCallId?: string;
	/**
	 * The user's request a `/tan` job carries out, verbatim. The owner never ran
	 * that work, so its completion reaches the owner as a breadcrumb and a hidden
	 * record linking the output, never as an `async-result` turn, and the job
	 * never holds the owner's run open ({@link holdsOwnerRun}).
	 */
	request?: string;
	abortController: AbortController;
	promise: Promise<void>;
	resultText?: string;
	errorText?: string;
	/**
	 * Parsed structured completion for a job whose work selected an output
	 * schema. Set from the body's {@link AsyncJobRunResult} or from an
	 * {@link AsyncJobError}. The job row is the carrier — every delivery
	 * attempt, redelivery, and `proc://` snapshot reads it from here.
	 */
	structured?: StructuredSubagentOutput;
	/** Latest progress text the running job reported (a bash job's output tail). */
	progressText?: string;
	/** Latest tool-render details reported by the running job. */
	latestDetails?: AsyncJobDetails;
	/**
	 * Registry id of the agent that owns the job (e.g. "Main", "AuthLoader"):
	 * the one that registered it, or the parent a finishing subagent handed it
	 * to ({@link AsyncJobManagerApi.transferJobs}). Used by scoped cancel/list
	 * APIs so a subagent's teardown does not cancel its parent's jobs, and to
	 * route the result. Undefined for callers that don't supply an id (e.g.
	 * legacy tests, SDK consumers without an agent context).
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
	 * Wave key shared by the jobs one `task` call started with `wake: "all"`.
	 * A member that settles while another of the same owner and key still runs
	 * holds its push for a window ({@link AsyncJobManagerOptions.waveHoldMs});
	 * each later settle restarts the window for every member it holds. The
	 * window's end, or the last member settling or being cancelled (a cancelled
	 * job delivers nothing, so its run need not finish unwinding), releases the
	 * held pushes back to back in registration order, so the owner wakes once
	 * per batch, never blocked for long on one slow member.
	 */
	deliveryGroup?: string;
	/** Epoch ms when this settled wave member's held push is released, while held (see {@link deliveryGroup}). */
	waveHeldUntil?: number;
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
	/** Stable PID of a lone external eligible for service adoption, never a pipeline stage. */
	readonly adoptablePid?: number;
	/** Full command line; the job label is cut to 120 characters. */
	readonly command: string;
	/** Directory the command started in. */
	readonly cwd: string;
	/** Live pids the command spawned, in spawn order; empty before it starts and after it ends. */
	pids(): readonly number[];
	/** Whether the shell child's whole process tree has ended, even while its output is still being saved. */
	exited?(): boolean;
	/**
	 * The command's output that never reaches its own: copies of the bytes crossing its pipes and the files it
	 * redirects into, kept with the job row (`proc://<id>/streams`).
	 */
	readonly streams?: PipeStreams;
	/** Milliseconds since the UNIX epoch the command last wrote its own output; undefined before it wrote. */
	outputModified?(): number | undefined;
	/**
	 * The run's shell trace: the live one while it runs, the final one once it ended. Undefined before the first
	 * poll, and always with the shell visualization off.
	 */
	trace?(): ShellTrace | undefined;
}

/**
 * Delivery callback for a settled job's result text. `job` is the live row while it still names this result, else
 * the result as custody accepted it; `receipt` names this delivery attempt. A sink registered by owner id settles by
 * returning: resolving accepts the result, throwing retries it after a backoff. A sink registered with a
 * {@link ResultOwnerBinding} may report a {@link ResultDeliveryOutcome} instead; returning nothing still accepts.
 */
export type AsyncJobDeliverySink = (
	jobId: string,
	text: string,
	job: AsyncJob,
	receipt: AttemptReceipt,
) => void | ResultDeliveryOutcome | Promise<void | ResultDeliveryOutcome>;

export interface AsyncJobManagerOptions {
	backgroundLifecycle?: "interactive" | "externalHost";
	/** A worker warm-up keeps its results in custody of its own, closed with the manager. */
	resultScope?: "worker-warm-up";
	/**
	 * Delivery sink for UNOWNED completions (jobs registered without an
	 * `ownerId`). Owned deliveries route exclusively through
	 * {@link AsyncJobManager.registerDeliverySink}; when the owner has no live
	 * sink, custody holds the result until one registers — never routed here,
	 * which would leak one agent's result into another session.
	 */
	onJobComplete?: AsyncJobDeliverySink;
	/** Running-job cap; a function is re-read on every capacity check so a live setting resizes the cap. */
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
	/**
	 * Hold window of a settled `wake: "all"` member, from its run's length (see {@link AsyncJob.deliveryGroup}).
	 * Defaults to {@link defaultWaveHoldMs}.
	 */
	waveHoldMs?: (runMs: number) => number;
}

/**
 * Whether `job`'s owner keeps its run open for the job's result. An observed job
 * (`holdsRun: false`) is only noted, and a `/tan` ({@link AsyncJob.request}) was the
 * user's work: neither completion starts a turn in the owner.
 */
export function holdsOwnerRun(job: Pick<AsyncJob, "holdsRun" | "request">): boolean {
	return job.holdsRun !== false && job.request === undefined;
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
	/** Inherit the executing launcher's live owner on the registry thread, including a concurrent handoff. */
	parentJob?: Pick<AsyncJob, "id" | "generation">;
	origin?: AsyncJobOrigin;
	holdsRun?: boolean;
	deadlineAt?: number;
	quietEligible?: boolean;
	outputs?: JobOutputSet;
	startTime?: number;
	admitted?: boolean;
	/** Releases the row's output/native observation, never signals its process. */
	onRetire?: () => void | Promise<void>;
	id?: string;
	/** Preferred auto-generated base slug when `id` is omitted; disambiguated across the session. */
	slug?: string;
	/** Registry id of the agent that owns this job; used to scope cancelAll. */
	ownerId?: string;
	/** The result owner to capture instead of the owner's live attachment; see {@link AsyncJob.ownerBinding}. */
	ownerBinding?: ResultOwnerBinding;
	/** Registry id of the subagent this job runs; see {@link AsyncJob.agentId}. */
	agentId?: string;
	onProgress?: (text: string, details?: AsyncJobDetails) => void | Promise<void>;
	/** Register the job in queued state; see {@link AsyncJob.queued}. */
	queued?: boolean;
	/** Register the job as backing a foreground call; see {@link AsyncJob.foreground}. */
	foreground?: boolean;
	/** The process the job runs; see {@link AsyncJob.process}. */
	process?: AsyncJobProcess;
	/** See {@link AsyncJob.intent}. */
	intent?: string;
	/** See {@link AsyncJob.toolCallId}. */
	toolCallId?: string;
	/** See {@link AsyncJob.request}. */
	request?: string;
	/** See {@link AsyncJob.widgetInputs}. */
	widgetInputs?: JobWidgetInputs;
	/** See {@link AsyncJob.deliveryGroup}. */
	deliveryGroup?: string;
}

/**
 * Filter applied to job query/cancel/delivery APIs. Matches jobs registered by
 * exactly `ownerId` (registry id from `AgentRegistry`, e.g. "Main",
 * "AuthLoader"); `ownerId: undefined` matches only unowned jobs. Omit the
 * filter entirely for a manager-wide view.
 */
export interface AsyncJobFilter {
	ownerId: string | undefined;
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

/** Where {@link AsyncJobManagerApi.publishCompleted} and {@link AsyncJobManagerApi.publishFailed} file a result. */
export interface AsyncJobPublishOptions {
	id?: string;
	ownerId?: string;
	agentId?: string;
	ownerBinding?: ResultOwnerBinding;
}

/** Options of {@link AsyncJobManagerApi.backgroundJob}; the manager that owns the row checks its condition. */
export interface AsyncJobBackgroundOptions extends Pick<AsyncJob, "foregroundWindowSpent"> {
	/** Refuse promotion once the job has settled, was cancelled, or is already visible. */
	onlyIfRunningInForeground?: boolean;
}

/**
 * The job surface sessions, tools and subagents use on their root's manager.
 * {@link AsyncJobManager} implements it on the root's thread; a subagent worker
 * holds a remote implementation (`thread/services/async-jobs-remote.ts`) whose
 * job ids, rows and deliveries stay on the root's manager.
 */
export interface AsyncJobManagerApi {
	/** Refuse if this owner's jobs (or their retained cleanups) can still write; otherwise fence new jobs. */
	freezeProjectJobs(ownerId?: string): void;
	thawProjectJobs(ownerId?: string): void;
	readonly tailCursors: TailCursorStore;
	/** Live widgets of this root's jobs, when the root session provides them. */
	readonly widgets: JobWidgetRegistry | undefined;
	/** True when the running-job count has reached the configured cap. */
	readonly atCapacity: boolean;
	readonly availableSlots: number;
	/** Current generation watermark for a session's passive-delivery cutoff. */
	readonly latestGeneration: number;
	retireShellJob(id: string, generation: number): boolean;
	notifyJob(batch: JobNotify): void;
	/** Calls `listener` whenever a job settles; returns the unsubscribe. */
	onJobSettled(listener: () => void): () => void;
	/**
	 * Calls `listener` whenever a completion may have stopped being pending for its
	 * owner with no job settling at that moment: a delivery attempt ended (delivered,
	 * dropped, or queued for a retry), or deliveries were acknowledged (consuming a
	 * result, retiring a shell job and evicting a settled job acknowledge too). An
	 * owner re-checks what it still waits on. Returns the unsubscribe.
	 */
	onDeliverySettled(listener: () => void): () => void;
	/**
	 * Calls `listener` whenever what a job view shows may have moved: a job was
	 * registered, started, reported progress, settled, was promoted to the
	 * background, had its result consumed, or was evicted. Pass ids to watch only those jobs.
	 */
	onJobsChanged(listener: () => void, ids?: readonly string[]): () => void;
	/** Start tracking `run` as a job; returns its id. */
	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string;
	/** Deliver an already-completed result without consuming a running-job slot. */
	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: AsyncJobPublishOptions,
	): string;
	/** Deliver an already-failed result without consuming a running-job slot. */
	publishFailed(type: AsyncJobType, label: string, errorText: string, options: AsyncJobPublishOptions): string;
	/** Cancel one running job; a filter whose owner does not match reads as not-found. */
	cancel(id: string, filter?: AsyncJobFilter): boolean;
	getJob(id: string): AsyncJob | undefined;
	/** Running background jobs; foreground-backed jobs stay hidden until promoted. */
	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[];
	/** Settled background jobs, newest first. */
	getRecentJobs(limit?: number, filter?: AsyncJobFilter): AsyncJob[];
	/** Every background job row. */
	getAllJobs(filter?: AsyncJobFilter): AsyncJob[];
	/** Promote a foreground-backed job to a background job; false for unknown ids or a condition its row fails. */
	backgroundJob(jobId: string, options?: AsyncJobBackgroundOptions): boolean;
	/** Drop a foreground-backed job whose result the foreground call already returned. */
	releaseForegroundJob(jobId: string): void;
	/**
	 * Queued and in-flight deliveries; `holdingOnly` counts only those of jobs that
	 * hold their owner's run ({@link holdsOwnerRun}).
	 */
	getDeliveryState(filter?: AsyncJobFilter, holdingOnly?: boolean): AsyncJobDeliveryState;
	hasPendingDeliveries(filter?: AsyncJobFilter): boolean;
	watchJobs(jobIds: string[]): number;
	/** Stop watching jobs, re-enqueueing skipped deliveries. */
	unwatchJobs(jobIds: string[]): number;
	acknowledgeDeliveries(jobIds: string[]): number;
	/** Mark settled job results as recovered by a foreground snapshot. */
	consumeJobResults(jobIds: string[]): number;
	/** True once a result was auto-delivered or recovered by a foreground snapshot. */
	isJobResultConsumed(jobId: string): boolean;
	/** Cancel running jobs (scoped by `filter`), aborting each with `reason`. */
	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void;
	closeOwnerJobs(ownerId: string, lifecycle: "interactive" | "externalHost", reason?: unknown): void;
	/**
	 * Hand all of a finishing subagent's running bash jobs to its parent, atomically
	 * with respect to registration. Returns the rows the parent must hear about.
	 */
	transferJobs(fromOwnerId: string, ownerId: string): HandedOffJob[];
	/** Evict settled jobs matching the filter now; returns how many. */
	evictCompletedJobs(filter?: AsyncJobFilter): number;
	/** The record an evicted job left behind; undefined for live or unknown ids, or a filter whose owner does not match. */
	getEvictedJob(id: string, filter?: AsyncJobFilter): EvictedJob | undefined;
	/** Records of evicted jobs matching the filter, most recently evicted first. */
	getEvictedJobs(filter?: AsyncJobFilter): EvictedJob[];
	waitForAll(): Promise<void>;
	/**
	 * Route completions of jobs owned by `owner` to `sink`; returns the unregister. An owner id routes every result
	 * of that owner; a {@link ResultOwnerBinding} routes only the results whose launch conversation it proves.
	 * `launchBinding` reads the binding a job launched now carries (the conversation's current entry as its
	 * witness); without it, or when it reads none, a launch carries the attachment's own binding.
	 */
	registerDeliverySink(
		owner: string | ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		notify?: (batch: JobNotify) => void,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
		launchBinding?: () => ResultOwnerBinding | undefined,
	): () => void;
	/** Wait until every job owned by `ownerId` settled; false when `timeoutMs` elapses first. */
	waitForOwnerJobs(ownerId: string, options?: { timeoutMs?: number; excludeSuppressed?: boolean }): Promise<boolean>;
	/** Cancel every job owned by `ownerId`, then wait until `deadlineAt`. */
	cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number): Promise<AsyncJobReapResult>;
	drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean>;
	isDeliverySuppressed(jobId: string): boolean;
	/** True while a settled job's completion is queued or in flight — its push is on the way. */
	isDeliveryPending(jobId: string): boolean;
	/** True when a foreground snapshot consumed this job's result while its push was still queued. */
	isDeliverySuperseded(jobId: string): boolean;
	/** Custody state of one result; undefined for an identity custody never accepted. */
	getResultCustodyState(identity: ResultIdentity): ResultCustodyState | undefined;
	/** The binding a job `ownerId` launches now captures: its live attachment's, when it has one. */
	getResultOwnerBinding(ownerId: string): ResultOwnerBinding | undefined;
	/** True while `receipt` names the current offer of its result, not revoked by a detach, freeze or watch. */
	isDeliveryCurrent(receipt: AttemptReceipt): boolean;
	/** Adopt the current offer: from now on only `confirm` or `abandon` with the claim settles the result. */
	adoptDelivery(receipt: AttemptReceipt, receiver: string): ClaimToken | undefined;
	/** The adopted result is durably in its conversation: custody ends it as delivered. */
	confirm(token: ClaimToken): boolean;
	/** The adopted result did not land: custody holds it for the next offer. */
	abandon(token: ClaimToken): boolean;
	/** Stop offers to `owner` until the returned release; open offers are revoked. */
	freezeResultOwner(owner: ResultOwnerIdentity): () => void;
	/** Detach every attachment of `owner`: its generation was replaced or removed. */
	retireResultOwner(owner: ResultOwnerIdentity): void;
	/** Freeze `source` and `target` while a journal copy decides which conversation the results follow. */
	beginResultTransfer(source: ResultOwnerBinding, target: ResultOwnerBinding): string;
	finishResultTransfer(transferId: string, outcome: "source" | "destination"): boolean;
	getPendingResultTransfers(owner: ResultOwnerIdentity): PendingResultTransfer[];
	/** Supply the launch witness of an attachment that could not name one when its jobs launched. */
	supplyResultWitness(binding: ResultOwnerBinding): void;
}

/** The message a thrown value carries; undefined when reading it throws (a revoked proxy, a hostile getter). */
function failureMessage(error: unknown): string | undefined {
	try {
		return error instanceof Error ? error.message : errorText(error);
	} catch {
		return undefined;
	}
}

/** Trimmed, non-empty job ids from caller input, each once in first-seen order. */
function distinctJobIds(jobIds: string[]): string[] {
	return Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
}

/** Holders a job-limit refusal names before counting the rest as "N more". */
const MAX_LISTED_JOB_HOLDERS = 8;

/**
 * `"Main" 20, "Scout" 12, 3 more; 2 without an owner`: running jobs per owner, most first, then by id. Ownerless jobs
 * get their own clause so no owner id can pass for them.
 */
function formatJobHolders(jobs: Iterable<AsyncJob>): string {
	const holders = new Map<string, number>();
	let ownerless = 0;
	for (const job of jobs) {
		if (job.status !== "running" || job.queued) continue;
		if (job.ownerId === undefined) ownerless++;
		else holders.set(job.ownerId, (holders.get(job.ownerId) ?? 0) + 1);
	}
	const sorted = [...holders].sort(([a, m], [b, n]) => n - m || a.localeCompare(b));
	const parts = sorted.slice(0, MAX_LISTED_JOB_HOLDERS).map(([holder, count]) => `${JSON.stringify(holder)} ${count}`);
	if (sorted.length > parts.length) parts.push(`${sorted.length - parts.length} more`);
	const listed = parts.join(", ");
	if (ownerless === 0) return listed;
	return listed ? `${listed}; ${ownerless} without an owner` : `${ownerless} without an owner`;
}

export class AsyncJobManager implements AsyncJobManagerApi {
	readonly tailCursors = new TailCursorStore(this);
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
	readonly #projectHolds = new Map<string | undefined, number>();
	readonly #artifactCleanups = new Set<AsyncJob>();
	#nextGeneration = 1;
	readonly #interactive: boolean;
	readonly #retire = new Map<string, NonNullable<AsyncJobRegisterOptions["onRetire"]>>();
	readonly #notifySinks = new Map<string, (batch: JobNotify) => void>();
	/** Names this manager's delivery scope in custody, and the root of its owners registered by id. */
	readonly #scope = crypto.randomUUID();
	readonly #custody: ResultCustody;
	readonly #isolated: boolean;
	readonly #unsubscribeCustody: () => void;
	/** Bindings of the attachments sessions registered here, newest last. */
	readonly #attachmentBindings = new Map<ResultOwnerBinding, (() => ResultOwnerBinding | undefined) | undefined>();
	/** Results this manager handed to custody and custody has not ended: the job id and whether it holds its owner's run. */
	readonly #results = new Map<ResultId, { jobId: string; holdsRun: boolean }>();
	/** Results a sink was offered at least once, so their wave rows are no longer owed (see {@link #waveRowOwed}). */
	readonly #offered = new Set<ResultId>();
	/** Results this manager is ending itself: their end is not a push the owner received. */
	readonly #withdrawing = new Set<ResultId>();
	/** Open results whose rows were evicted, by job id, so id-based calls still reach them. */
	readonly #retiredIdentities = new Map<string, ResultIdentity>();
	readonly #suppressedDeliveries = new Set<string>();
	/**
	 * Settled jobs whose completion push a foreground snapshot superseded: the
	 * snapshot consumed the result, so the push it raced will not reach the owner
	 * even though it was queued or in flight when the snapshot read it. Kept apart
	 * from custody's states so the delivery line can say "superseded" instead of
	 * promising a follow-up that cannot arrive (#16135 review).
	 */
	readonly #supersededDeliveries = new Set<string>();
	/** Watch counts by job id, and the result identity the watch holds in custody once one exists. */
	readonly #watchedJobs = new Map<string, { count: number; identity?: ResultIdentity }>();
	readonly #consumedJobResults = new Set<string>();
	readonly #evictionTimers = new Map<string, NodeJS.Timeout>();
	readonly #evicted = new Map<string, EvictedJob>();
	readonly #releasedForegroundJobs = new Set<string>();
	/** Session-wide ids already exposed on background/settled jobs; auto slugs never recycle these. */
	readonly #usedAutoIds = new Set<string>();
	readonly #maxRunningJobsOption: AsyncJobManagerOptions["maxRunningJobs"];
	readonly #retentionMs: number;
	readonly #retainedArtifactsCleanupGraceMs: number;
	readonly #retainedArtifactsCleanupMaxWaitMs: number;
	readonly #consumedResultEvictionMs: number;
	readonly #waveHoldMs: (runMs: number) => number;
	/** Release timer of each wave holding pushes, keyed by owner and wave key. */
	readonly #waveTimers = new Map<string, NodeJS.Timeout>();
	#disposed = false;
	/** Live widgets of this root's jobs; set by the root session when widgets are available. */
	widgets: JobWidgetRegistry | undefined;
	readonly #settleListeners = new Set<() => void>();
	readonly #deliverySettleListeners = new Set<() => void>();
	readonly #changeListeners = new Set<(id: string) => void>();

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

	#notifyDeliverySettled(): void {
		for (const listener of this.#deliverySettleListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("Async job delivery settle listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	onJobsChanged(listener: () => void, ids?: readonly string[]): () => void {
		const notify = ids
			? (id: string) => {
					if (ids.includes(id)) listener();
				}
			: listener;
		this.#changeListeners.add(notify);
		return () => {
			this.#changeListeners.delete(notify);
		};
	}

	#notifyJobsChanged(jobId: string): void {
		for (const listener of this.#changeListeners) {
			try {
				listener(jobId);
			} catch (error) {
				logger.warn("Async job change listener failed", {
					jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	#filterJobs(jobs: Iterable<AsyncJob>, filter?: AsyncJobFilter): AsyncJob[] {
		if (!filter) return Array.from(jobs);
		const out: AsyncJob[] = [];
		for (const job of jobs) {
			if (job.ownerId === filter.ownerId) out.push(job);
		}
		return out;
	}

	#visibleJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#filterJobs(this.#jobs.values(), filter).filter(job => !job.foreground);
	}

	constructor(options: AsyncJobManagerOptions) {
		this.#isolated = options.resultScope === "worker-warm-up";
		this.#custody = this.#isolated ? new ResultCustody() : ResultCustody.global();
		if (options.onJobComplete) this.#attach(this.#unbound(), options.onJobComplete, true);
		this.#unsubscribeCustody = this.#custody.subscribe((record, deliveryOwner) =>
			this.#onCustodyChange(record, deliveryOwner),
		);
		this.#interactive = options.backgroundLifecycle === "interactive";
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
		this.#waveHoldMs = options.waveHoldMs ?? defaultWaveHoldMs;
	}

	/** Effective running-job cap (at least 1), resolved at check time. */
	get #maxRunningJobs(): number {
		const option = this.#maxRunningJobsOption;
		const value = typeof option === "function" ? option() : option;
		return Math.max(1, Math.floor(value ?? DEFAULT_MAX_RUNNING_JOBS));
	}

	/** True when the running-job count has reached the configured cap. */
	get atCapacity(): boolean {
		return this.availableSlots === 0;
	}

	get latestGeneration(): number {
		return this.#nextGeneration - 1;
	}

	get availableSlots(): number {
		if (this.#disposed) return 0;
		let available = this.#maxRunningJobs;
		for (const job of this.#jobs.values()) {
			if (job.status === "running" && !job.queued) available--;
		}
		return Math.max(0, available);
	}

	freezeProjectJobs(ownerId?: string): void {
		for (const job of this.#jobs.values()) {
			if (ownerId !== undefined && job.ownerId !== ownerId) continue;
			if (
				job.status === "running" ||
				(job.status === "cancelled" && job.endTime === undefined) ||
				job.retainedArtifactsCleanup
			) {
				throw new Error(`Cannot freeze project with active job ${job.id}`);
			}
		}
		for (const job of this.#artifactCleanups) {
			if (ownerId === undefined || job.ownerId === ownerId)
				throw new Error(`Job ${job.id} still owns retained artifacts`);
		}
		this.#projectHolds.set(ownerId, (this.#projectHolds.get(ownerId) ?? 0) + 1);
	}

	thawProjectJobs(ownerId?: string): void {
		const count = this.#projectHolds.get(ownerId);
		if (count && count > 1) this.#projectHolds.set(ownerId, count - 1);
		else this.#projectHolds.delete(ownerId);
	}

	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
		if (this.#disposed) {
			throw new Error(options?.parentJob ? RETIRED_SHELL_PARENT : "Async job manager is disposed");
		}
		// Queued jobs hold no execution slot yet — only count jobs that are
		// actually running so a large parked batch cannot starve registration.
		if (!options?.admitted && this.atCapacity) {
			const maxRunningJobs = this.#maxRunningJobs;
			// Subagents' jobs share this cap but are not listed to their parent: name who holds the slots.
			throw new Error(
				`Background job limit reached (${maxRunningJobs}). Running: ${formatJobHolders(this.#jobs.values())}. Wait for running jobs to finish or cancel one.`,
			);
		}

		const parent = options?.parentJob && this.#jobs.get(options.parentJob.id);
		if (options?.parentJob && parent?.generation !== options.parentJob.generation) {
			throw new Error(RETIRED_SHELL_PARENT);
		}
		// An explicit binding names its agent; an unbound one (no agent) leaves the plain owner id.
		const ownerId = parent ? parent.ownerId : options?.ownerBinding?.owner.agentId || options?.ownerId;
		const ownerBinding = parent?.ownerBinding ?? this.#captureBinding(ownerId, options?.ownerBinding);
		if (this.#projectHolds.has(undefined) || this.#projectHolds.has(ownerId)) {
			throw new Error("Cannot start a background job while its owner's project is frozen");
		}
		const id = this.#claimJobId({
			preferredId: options?.id,
			slug: options?.slug,
			type,
			label,
			command: options?.process?.command,
			foreground: options?.foreground,
		});
		if (options?.foreground) this.#suppressedDeliveries.add(id);
		const abortController = new AbortController();
		const startTime = options?.startTime ?? Date.now();

		const job: AsyncJob = {
			id,
			type,
			generation: this.#nextGeneration++,
			...newResultIdentity(),
			ownerBinding,
			status: "running",
			startTime,
			origin: options?.origin ?? (type === "bash" ? "command" : type === "eval" ? "eval" : undefined),
			holdsRun: options?.holdsRun,
			deadlineAt: options?.deadlineAt,
			quietEligible: options?.quietEligible && (!parent || parent.ownerId === options.ownerId),
			outputs: options?.outputs,
			label,
			...(options?.intent ? { intent: options.intent } : {}),
			...(options?.toolCallId ? { toolCallId: options.toolCallId } : {}),
			...(options?.request ? { request: options.request } : {}),
			abortController,
			promise: Promise.resolve(),
			ownerId,
			agentId: options?.agentId,
			process: options?.process,
			widgetInputs: options?.widgetInputs,
			queued: options?.queued === true,
			...(options?.foreground ? { foreground: true } : {}),
			...(options?.deliveryGroup ? { deliveryGroup: options.deliveryGroup } : {}),
		};

		const reportProgress = async (text: string, details?: AsyncJobDetails): Promise<void> => {
			job.progressText = text;
			if (details) job.latestDetails = details;
			this.#notifyJobsChanged(id);
			if (!options?.onProgress) return;
			try {
				await options.onProgress(text, details);
			} catch (error) {
				logger.warn("Async job progress callback failed", {
					jobId: id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		this.#jobs.set(id, job);
		this.#evicted.delete(id);
		this.#watchRow(job);
		if (options?.onRetire) this.#retire.set(id, options.onRetire);
		job.promise = (async () => {
			try {
				const outcome = await run({
					jobId: id,
					signal: abortController.signal,
					reportProgress,
					markRunning: () => {
						if (!job.queued) return;
						job.queued = false;
						this.#notifyJobsChanged(id);
					},
				});
				if (this.#jobs.get(id) !== job) return;
				job.endTime ??= Date.now();
				const text = typeof outcome === "string" ? outcome : outcome.text;
				const structured = typeof outcome === "string" ? undefined : outcome.structured;
				if (structured) job.structured = structured;
				if (typeof outcome !== "string" && outcome.agentOutputPublished !== undefined) {
					job.agentOutputPublished = outcome.agentOutputPublished;
				}
				if (job.status === "cancelled") {
					job.resultText = text;
				} else {
					job.status = "completed";
					job.resultText = text;
					this.#recordAgentReply(job);
					if (job.quietEligible && job.endTime - startTime <= QUIET_SUCCESS_MS) job.quiet = true;
					else if (!job.deliveryGroup) this.#acceptResult(job);
				}
			} catch (error) {
				if (this.#jobs.get(id) !== job) return;
				job.endTime ??= Date.now();
				// A thrown proxy or getter can trap classification, the message, or the structured payload.
				try {
					const message = error instanceof Error ? error.message : undefined;
					if (typeof message === "string") job.errorText = message;
				} catch {}
				try {
					if (error instanceof AsyncJobError && error.structured) job.structured = error.structured;
				} catch {}
				job.errorText ??= errorText(error);
				if (job.status !== "cancelled") {
					job.status = "failed";
					this.#recordAgentReply(job);
					if (!job.deliveryGroup) this.#acceptResult(job);
				}
			}
			// A cancelled job released its wave when it was cancelled.
			if (job.deliveryGroup && job.status !== "cancelled") this.#holdWaveMember(job);
			if (job.origin === "shellChild" && job.status === "cancelled") this.#acceptResult(job);
			if (this.#releasedForegroundJobs.has(id)) this.#discardForegroundJob(id);
			else this.#scheduleEviction(id);
			for (const listener of this.#settleListeners) {
				try {
					listener();
				} catch (error) {
					logger.warn("Async job settle listener failed", {
						jobId: id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			this.#notifyJobsChanged(id);
		})();

		this.#notifyJobsChanged(id);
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
		return this.#publishSettled(type, label, options, {
			status: "completed",
			resultText: result.text,
			structured: result.structured,
			agentOutputPublished: result.agentOutputPublished,
		});
	}

	/**
	 * Deliver an already-failed result through the normal owner-scoped job
	 * queue without consuming a running-job slot.
	 */
	publishFailed(type: AsyncJobType, label: string, errorText: string, options: AsyncJobPublishOptions): string {
		return this.#publishSettled(type, label, options, { status: "failed", errorText });
	}

	/** Record an already-settled job outside the running slots, then queue its delivery and eviction. */
	#publishSettled(
		type: AsyncJobType,
		label: string,
		options: AsyncJobPublishOptions,
		settled: Pick<AsyncJob, "status" | "resultText" | "errorText" | "structured" | "agentOutputPublished">,
	): string {
		if (this.#disposed) throw new Error("Async job manager is disposed");
		const now = Date.now();
		const job: AsyncJob = {
			id: this.#claimJobId({ preferredId: options.id, type, label }),
			generation: this.#nextGeneration++,
			...newResultIdentity(),
			ownerBinding: this.#captureBinding(options.ownerId, options.ownerBinding),
			type,
			origin: type === "bash" ? "command" : type === "eval" ? "eval" : undefined,
			startTime: now,
			endTime: now,
			label,
			abortController: new AbortController(),
			promise: Promise.resolve(),
			ownerId: options.ownerBinding?.owner.agentId || options.ownerId,
			agentId: options.agentId,
			...settled,
		};
		this.#jobs.set(job.id, job);
		this.#evicted.delete(job.id);
		this.#watchRow(job);
		this.#recordAgentReply(job);
		this.#acceptResult(job);
		this.#scheduleEviction(job.id);
		this.#notifyJobsChanged(job.id);
		return job.id;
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
	 * Cancel a single job by id. When a filter is given and its owner does not
	 * match the job's owner, the call is treated as not-found (returns false)
	 * so cross-agent cancellation is rejected at the manager level.
	 */
	cancel(id: string, filter?: AsyncJobFilter): boolean {
		const job = this.#jobs.get(id);
		if (!job) return false;
		if (filter && job.ownerId !== filter.ownerId) return false;
		if (job.status !== "running") return false;
		job.status = "cancelled";
		job.abortController.abort();
		this.#notifyJobsChanged(id);
		if (job.deliveryGroup && !this.#waveOpen(job)) this.#releaseWave(job);
		return true;
	}

	getJob(id: string): AsyncJob | undefined {
		return this.#jobs.get(id);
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
	 * already settled during the foreground wait). Returns false for unknown ids,
	 * and for a row that fails `options`: a caller decided from what it saw of the
	 * row before, and main may have cancelled it since (a worker asks over a bridge).
	 */
	backgroundJob(jobId: string, options?: AsyncJobBackgroundOptions): boolean {
		const job = this.#jobs.get(jobId);
		if (!job) return false;
		if (options?.onlyIfRunningInForeground && (job.status !== "running" || !job.foreground)) return false;
		if (!job.foreground) return true;
		if (options?.foregroundWindowSpent) job.foregroundWindowSpent = true;
		job.foreground = undefined;
		this.#usedAutoIds.add(jobId);
		this.#suppressedDeliveries.delete(jobId);
		if (job.status === "completed" || job.status === "failed") this.#acceptResult(job);
		this.#notifyJobsChanged(jobId);
		return true;
	}

	/**
	 * Drop a foreground-backed job whose result the foreground call already
	 * returned (or whose call aborted). The row is discarded as soon as its run
	 * settles and never surfaces as a background job.
	 */
	releaseForegroundJob(jobId: string): void {
		const job = this.#jobs.get(jobId);
		if (!job?.foreground) return;
		if (job.endTime !== undefined) this.#discardForegroundJob(jobId);
		else this.#releasedForegroundJobs.add(jobId);
	}

	getDeliveryState(filter?: AsyncJobFilter, holdingOnly = false): AsyncJobDeliveryState {
		// A held result waits for its owner's conversation to attach: it is in custody, not on its way.
		const deliveries = this.#custody
			.active(this.#scope)
			.map(({ record }) => record)
			.filter(
				record =>
					record.state.kind !== "held" &&
					// An acknowledged attempt still on its way is no longer owed to its owner.
					!this.#suppressedDeliveries.has(record.jobId) &&
					(!filter || record.ownerId === filter.ownerId) &&
					(!holdingOnly || this.#results.get(record.resultId)?.holdsRun !== false) &&
					!this.#custody.isWatched(record),
			);
		let nextRetryAt: number | undefined;
		for (const record of deliveries) {
			if (record.state.kind !== "scheduled") continue;
			nextRetryAt = Math.min(nextRetryAt ?? Number.POSITIVE_INFINITY, record.nextAttemptAt);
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

	watchJobs(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		for (const jobId of uniqueJobIds) {
			const watch = this.#watchedJobs.get(jobId) ?? { count: 0 };
			watch.count += 1;
			this.#watchedJobs.set(jobId, watch);
			const identity = this.#identityOf(jobId);
			if (watch.count === 1 && identity && this.#custody.watch(this.#scope, identity)) watch.identity = identity;
			const job = this.#jobs.get(jobId);
			if (job?.quietEligible) job.quietEligible = false;
		}
		return uniqueJobIds.length;
	}

	/**
	 * Stop watching jobs. A settled result custody held back while watched is offered again unless it was consumed.
	 */
	unwatchJobs(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		let removed = 0;
		for (const jobId of uniqueJobIds) {
			const watch = this.#watchedJobs.get(jobId);
			if (!watch) continue;
			if (watch.count > 1) {
				watch.count -= 1;
				continue;
			}
			this.#dropWatch(jobId);
			removed += 1;
		}
		// Wave rows stayed for this watch (see #waveRowOwed); arm the eviction of those nothing else takes now.
		for (const jobId of uniqueJobIds) this.#armWaveEviction(jobId);
		return removed;
	}

	acknowledgeDeliveries(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		if (uniqueJobIds.length === 0) return 0;
		let dropped = 0;
		for (const jobId of uniqueJobIds) {
			this.#suppressedDeliveries.add(jobId);
			const state = this.#stateOf(jobId);
			if ((state?.kind === "scheduled" || state?.kind === "held") && this.#withdraw(jobId, "withdrawn")) dropped++;
			else if (state?.kind === "offered") this.#withdraw(jobId, "withdrawn");
		}
		this.#notifyDeliverySettled();
		return dropped;
	}

	/**
	 * Mark settled job results as recovered by a foreground snapshot.
	 *
	 * Ends their custody so no push follows, and marks retained bodies as consumed so later
	 * snapshots report execution state without replaying the same result.
	 */
	consumeJobResults(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		// Record the superseded push BEFORE custody ends it: `isDeliveryPending` is false once it ended, and the
		// delivery line could no longer tell a push this snapshot superseded from one that was never queued (#16135
		// review).
		for (const jobId of uniqueJobIds) {
			if (this.isDeliveryPending(jobId)) this.#supersededDeliveries.add(jobId);
			const state = this.#stateOf(jobId);
			if (state && state.kind !== "ended" && state.kind !== "adopted") this.#withdraw(jobId, "delivered");
		}
		this.acknowledgeDeliveries(uniqueJobIds);
		let consumed = 0;
		for (const jobId of uniqueJobIds) {
			if (this.#consumeJobResult(jobId)) consumed += 1;
		}
		return consumed;
	}

	/** True once a result was auto-delivered or recovered by a foreground snapshot. */
	isJobResultConsumed(jobId: string): boolean {
		return this.#consumedJobResults.has(jobId);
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
		this.#cancelJobs(filter, reason);
	}

	transferJobs(fromOwnerId: string, ownerId: string): HandedOffJob[] {
		if (this.#projectHolds.has(undefined) || this.#projectHolds.has(ownerId)) {
			throw new Error("Cannot hand a background job to a frozen session");
		}
		const moved: HandedOffJob[] = [];
		// Select AND move on the registry thread. A nested launch either enters this
		// batch or registers afterwards under the transferred launcher's new owner.
		for (const job of this.#jobs.values()) {
			if (job.ownerId !== fromOwnerId || job.type !== "bash" || job.foreground || job.status !== "running") continue;
			job.ownerId = ownerId;
			job.ownerBinding = this.#captureBinding(ownerId);
			job.quietEligible = false;
			this.#dropWatch(job.id);
			moved.push({ id: job.id, label: job.label, deadlineAt: job.deadlineAt, observeOnly: job.holdsRun === false });
		}
		for (const job of moved) this.#notifyJobsChanged(job.id);
		return moved;
	}

	retireShellJob(id: string, generation: number): boolean {
		const job = this.#jobs.get(id);
		if (job?.origin !== "shellChild" || job.generation !== generation) return false;
		this.acknowledgeDeliveries([id]);
		return this.#evictJob(id);
	}

	closeOwnerJobs(ownerId: string, lifecycle: "interactive" | "externalHost", reason?: unknown): void {
		this.#closeJobs({ ownerId }, lifecycle === "interactive", reason);
	}

	#closeJobs(filter: AsyncJobFilter | undefined, interactive: boolean, reason?: unknown): void {
		for (const job of this.#jobs.values()) {
			if (job.origin !== "shellChild" || (filter && job.ownerId !== filter.ownerId)) continue;
			if (!interactive) {
				this.retireShellJob(job.id, job.generation);
				continue;
			}
			this.#suppressedDeliveries.add(job.id);
			const state = this.#stateOf(job.id);
			if (state && state.kind !== "ended" && state.kind !== "adopted") this.#withdraw(job.id, "withdrawn");
		}
		this.#cancelJobs(filter, reason);
	}

	notifyJob(batch: JobNotify): void {
		const job = this.#jobs.get(batch.id);
		if (job?.generation === batch.generation && job.ownerId) this.#notifySinks.get(job.ownerId)?.(batch);
	}

	#cancelJobs(filter?: AsyncJobFilter, reason?: unknown): void {
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "running") continue;
			job.status = "cancelled";
			job.abortController.abort(reason);
			this.#notifyJobsChanged(job.id);
			if (job.deliveryGroup && !this.#waveOpen(job)) this.#releaseWave(job);
		}
	}

	/**
	 * Immediately evict completed and failed jobs matching the filter instead of
	 * waiting for retention expiry. Returns the number of jobs evicted.
	 *
	 * A result bound to its owner's conversation stays in custody: only that
	 * conversation can receive it, so a prior session's result can never be
	 * injected into a later transcript, and it reaches its own transcript when
	 * that is loaded again. A result routed by owner id alone has no such
	 * conversation, so its pending delivery is dropped with the row.
	 */
	evictCompletedJobs(filter?: AsyncJobFilter): number {
		let evicted = 0;
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "completed" && job.status !== "failed") continue;
			if (!job.ownerBinding || this.#isUnbound(job.ownerBinding)) this.acknowledgeDeliveries([job.id]);
			if (this.#evictJob(job.id, "cleared")) evicted += 1;
		}
		return evicted;
	}

	getEvictedJob(id: string, filter?: AsyncJobFilter): EvictedJob | undefined {
		const record = this.#evicted.get(id);
		if (!record || (filter && record.ownerId !== filter.ownerId)) return undefined;
		return record;
	}

	getEvictedJobs(filter?: AsyncJobFilter): EvictedJob[] {
		const records = [...this.#evicted.values()].reverse();
		return filter ? records.filter(record => record.ownerId === filter.ownerId) : records;
	}

	async waitForAll(): Promise<void> {
		await Promise.all(Array.from(this.#jobs.values()).map(job => job.promise));
	}

	/**
	 * Route completions to `sink`. An owner id routes every result of jobs that owner launched without a live
	 * attachment of its own, and settles by returning. A {@link ResultOwnerBinding} (a session's attachment)
	 * receives only the results whose launch conversation it proves, and reports how each offer ended.
	 *
	 * Owned results with no live sink stay in custody until one attaches — `onJobComplete` serves only unowned
	 * results. Last registration wins for an owner; the returned unregister clears only its own registration, so a
	 * revived session's fresh registration survives its parked predecessor's late cleanup.
	 */
	registerDeliverySink(
		owner: string | ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		notify?: (batch: JobNotify) => void,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
		launchBinding?: () => ResultOwnerBinding | undefined,
	): () => void {
		if (this.#disposed) return () => {};
		const returning = typeof owner === "string";
		const binding = returning ? this.#unbound(owner) : structuredClone(owner);
		const ownerId = binding.owner.agentId;
		if (!returning) {
			for (const previous of this.#attachmentBindings.keys()) {
				if (sameResultOwner(previous.owner, binding.owner)) this.#attachmentBindings.delete(previous);
			}
			this.#attachmentBindings.set(binding, launchBinding);
		}
		if (notify) this.#notifySinks.set(ownerId, notify);
		else this.#notifySinks.delete(ownerId);
		const detach = this.#attach(binding, sink, returning, proof, readProof);
		let registered = true;
		return () => {
			if (!registered) return;
			registered = false;
			this.#attachmentBindings.delete(binding);
			detach();
			if (notify && this.#notifySinks.get(ownerId) === notify) this.#notifySinks.delete(ownerId);
		};
	}

	getResultOwnerBinding(ownerId: string): ResultOwnerBinding | undefined {
		for (const binding of Array.from(this.#attachmentBindings.keys()).reverse()) {
			if (binding.owner.agentId !== ownerId) continue;
			const attachmentId = this.#custody.captureAttachment(binding.owner, this.#scope);
			if (attachmentId) return { ...structuredClone(binding), attachmentId };
		}
		return undefined;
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

	confirm(token: ClaimToken): boolean {
		return this.#custody.confirm(token);
	}

	abandon(token: ClaimToken): boolean {
		return this.#custody.abandon(token);
	}

	freezeResultOwner(owner: ResultOwnerIdentity): () => void {
		return this.#custody.freeze(owner);
	}

	retireResultOwner(owner: ResultOwnerIdentity): void {
		for (const binding of this.#attachmentBindings.keys()) {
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

	/** Offer custody's results for `binding` to `sink`; see {@link registerDeliverySink} for `returning`. */
	#attach(
		binding: ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		returning: boolean,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
	): () => void {
		return this.#custody.attach(
			this.#scope,
			binding,
			(record, receipt) => this.#deliver(record, receipt, sink, returning),
			proof,
			readProof,
		);
	}

	/**
	 * One offer to one sink. A returning sink cannot adopt the offer itself, so the manager adopts it before the call:
	 * a sink replaced while this attempt runs is not offered the same result again, and custody settles the attempt
	 * by its outcome. A thrown error retries the result after a backoff, except a closed delivery scope, which
	 * withdraws it.
	 */
	async #deliver(
		record: ManagedResultRecord,
		receipt: AttemptReceipt,
		sink: AsyncJobDeliverySink,
		returning: boolean,
	): Promise<ResultDeliveryOutcome> {
		const claim = returning ? this.#custody.adopt(receipt, RETURNING_SINK_RECEIVER) : undefined;
		if (returning && !claim) return { kind: "declined", reason: "The offer was revoked before delivery" };
		const payload = decodeResultPayload(record.payload);
		const live = this.#jobs.get(record.jobId);
		const current = live?.resultId === record.resultId ? live : undefined;
		const job = current ?? this.#acceptedJob(record, payload);
		// Custody holds a copy cut to its per-result bound; while the row lives, its owner gets the whole text.
		const text = current && payload.lostBytes ? this.#resultPayload(current).text : payload.text;
		this.#offered.add(record.resultId);
		let outcome: void | ResultDeliveryOutcome;
		try {
			const settled = sink(record.jobId, text, job, { ...receipt });
			// The sink took this push, so a wave row is no longer owed for it: retention bounds the receipt.
			this.#armWaveEviction(record.jobId);
			outcome = await settled;
		} catch (error) {
			const message = failureMessage(error);
			const withdrawn =
				message === CLOSED_ASYNC_DELIVERY ||
				(message === STALE_ASYNC_RESULT_ERROR && this.isDeliverySuppressed(record.jobId));
			// An acknowledged result, or a legacy one whose row is gone, is not retried; a watched one waits for its
			// watch to end.
			const row = this.#jobs.get(record.jobId);
			const dropped =
				this.#suppressedDeliveries.has(record.jobId) ||
				(row?.resultId !== record.resultId && this.#isUnbound(record.binding));
			outcome = withdrawn
				? { kind: "withdrawn", reason: String(message) }
				: dropped
					? { kind: "failed", error, retry: "never" }
					: this.#custody.isWatched(record)
						? { kind: "failed", error, retry: "hold" }
						: { kind: "failed", error };
			if (withdrawn) {
				logger.debug("Async job completion delivery superseded", { jobId: record.jobId, error: message });
			}
		}
		// Returning nothing accepts the result. Any other outcome of an attempt the manager adopted settles in custody.
		if (outcome === undefined || (claim && outcome.kind === "adopted")) {
			const adopted = claim ?? this.#custody.adopt(receipt, RETURNING_SINK_RECEIVER);
			if (adopted) this.#custody.confirm(adopted);
			return { kind: "adopted" };
		}
		return outcome;
	}

	/** The job a sink receives once its row is gone: the result as custody accepted it. */
	#acceptedJob(record: ManagedResultRecord, payload: ResultPayload): AsyncJob {
		return {
			id: record.jobId,
			generation: payload.generation,
			resultId: record.resultId,
			jobIncarnation: record.jobIncarnation,
			ownerId: record.ownerId,
			ownerBinding: structuredClone(record.binding),
			type: payload.type,
			status: payload.status,
			startTime: payload.startTime,
			endTime: payload.endTime,
			label: payload.label,
			origin: payload.origin,
			holdsRun: payload.holdsRun,
			deadlineAt: payload.deadlineAt,
			resultTail: payload.resultTail,
			request: payload.request,
			deliveryGroup: payload.deliveryGroup,
			toolCallId: payload.toolCallId,
			intent: payload.intent,
			agentId: payload.agentId,
			agentOutputPublished: payload.agentOutputPublished,
			structured: payload.structured,
			latestDetails: payload.latestDetails,
			abortController: new AbortController(),
			promise: Promise.resolve(),
			process: payload.command === undefined ? undefined : { command: payload.command, cwd: "", pids: () => [] },
			resultText: payload.status === "failed" ? undefined : payload.text,
			errorText: payload.status === "failed" ? payload.text : undefined,
		};
	}

	/**
	 * The owner a job launched now by `ownerId` belongs to: `explicit`, else the owner's live session attachment,
	 * else the owner id alone within this manager.
	 */
	#captureBinding(ownerId: string | undefined, explicit?: ResultOwnerBinding): ResultOwnerBinding {
		if (explicit) return structuredClone(explicit);
		if (ownerId === undefined) return this.#unbound(ownerId);
		return this.#launchBinding(ownerId) ?? this.getResultOwnerBinding(ownerId) ?? this.#unbound(ownerId);
	}

	/**
	 * The binding the owner's live session reads for a launch now: its current entry, not the entry it had when it
	 * attached, so a result of a later turn waits for a branch that holds that turn.
	 */
	#launchBinding(ownerId: string): ResultOwnerBinding | undefined {
		for (const [binding, read] of Array.from(this.#attachmentBindings).reverse()) {
			if (binding.owner.agentId !== ownerId) continue;
			if (!read || !this.#custody.captureAttachment(binding.owner, this.#scope)) return undefined;
			const launch = read();
			return launch?.attachmentId && launch.owner.agentId === ownerId ? structuredClone(launch) : undefined;
		}
		return undefined;
	}

	/** An owner known only by its id within this manager: its results follow the id, as without custody. */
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

	#isUnbound(binding: ResultOwnerBinding): boolean {
		return binding.owner.rootToken === this.#scope && binding.owner.generation === -1;
	}

	#resultPayload(job: AsyncJob): ResultPayload {
		const text =
			job.status === "completed"
				? job.resultText
				: job.status === "failed"
					? job.errorText
					: (job.errorText ?? job.resultText ?? "cancelled");
		return {
			type: job.type,
			status: job.status === "running" ? "completed" : job.status,
			text: text ?? "",
			startTime: job.startTime,
			endTime: job.endTime,
			label: job.label,
			generation: job.generation,
			origin: job.origin,
			holdsRun: job.holdsRun,
			deadlineAt: job.deadlineAt,
			resultTail: job.resultTail,
			request: job.request,
			deliveryGroup: job.deliveryGroup,
			toolCallId: job.toolCallId,
			intent: job.intent,
			agentId: job.agentId,
			agentOutputPublished: job.agentOutputPublished,
			structured: job.structured,
			latestDetails: job.latestDetails,
			command: job.process?.command,
		};
	}

	/**
	 * Hand a settled job's result to custody once. An acknowledged or foreground-held job has no push; a held wave
	 * member waits for its batch (see {@link #releaseWave}). A watched result is accepted and held back until the
	 * watch ends.
	 */
	#acceptResult(job: AsyncJob): void {
		if (this.#suppressedDeliveries.has(job.id) || job.waveHeldUntil !== undefined) return;
		if (!job.resultId || !job.jobIncarnation) return;
		let binding = job.ownerBinding ?? this.#unbound(job.ownerId);
		// An owner known only by id when it launched follows its id: a session that attached since takes the result.
		if (this.#isUnbound(binding) && job.ownerId !== undefined) {
			binding = this.getResultOwnerBinding(job.ownerId) ?? binding;
		}
		if (this.#disposed && this.#isUnbound(binding)) return;
		const identity: ResultIdentity = { resultId: job.resultId, jobIncarnation: job.jobIncarnation };
		if (this.#custody.state(identity)) return;
		this.#results.set(job.resultId, { jobId: job.id, holdsRun: holdsOwnerRun(job) });
		this.#custody.accept(
			this.#scope,
			identity,
			job.id,
			job.ownerId,
			binding,
			this.#resultPayload(job),
			false,
			binding.attachmentId,
		);
	}

	#onCustodyChange(record: ManagedResultRecord, deliveryOwner: ResultOwnerIdentity): void {
		const known = this.#results.get(record.resultId);
		// Another manager accepted it, and it is on its way through none of this manager's attachments.
		if (!known && !this.#custody.captureAttachment(deliveryOwner, this.#scope)) return;
		if (known && record.state.kind === "ended") {
			this.#results.delete(record.resultId);
			this.#offered.delete(record.resultId);
			const row = this.#jobs.get(record.jobId);
			if (row?.resultId === record.resultId && this.#consumedJobResults.has(row.id)) {
				// A snapshot consumed the result while an attempt was on its way: that attempt kept the row (see
				// #consumeJobResult), and the short grace starts now it settled.
				if (this.#consumedResultMayShorten(row)) this.#scheduleEviction(row.id, this.#consumedResultEvictionMs);
			} else if (
				record.state.reason === "delivered" &&
				!this.#withdrawing.has(record.resultId) &&
				row?.resultId === record.resultId
			) {
				this.#consumeJobResult(row.id);
			}
			if (this.#retiredIdentities.get(record.jobId)?.resultId === record.resultId) {
				this.#retiredIdentities.delete(record.jobId);
				if (this.#watchedJobs.get(record.jobId)?.identity?.resultId === record.resultId) {
					this.#watchedJobs.delete(record.jobId);
				}
			}
			this.#armWaveEviction(record.jobId);
		}
		// The owner's last look saw this result on its way: tell it once that changed.
		this.#notifyDeliverySettled();
	}

	#identityOf(jobId: string): ResultIdentity | undefined {
		const row = this.#jobs.get(jobId);
		if (row?.resultId && row.jobIncarnation) return { resultId: row.resultId, jobIncarnation: row.jobIncarnation };
		return this.#retiredIdentities.get(jobId);
	}

	#stateOf(jobId: string): ResultCustodyState | undefined {
		const identity = this.#identityOf(jobId);
		return identity && this.#custody.state(identity);
	}

	/** End `jobId`'s open result without a push; true when custody still held it. */
	#withdraw(jobId: string, reason: "delivered" | "withdrawn"): boolean {
		const identity = this.#identityOf(jobId);
		if (!identity) return false;
		this.#withdrawing.add(identity.resultId);
		try {
			return this.#custody.withdraw(identity, reason);
		} finally {
			this.#withdrawing.delete(identity.resultId);
		}
	}

	/** A row registered under a watched id: the watch holds this row's result. */
	#watchRow(job: AsyncJob): void {
		const watch = this.#watchedJobs.get(job.id);
		if (!watch || !job.resultId || !job.jobIncarnation) return;
		if (watch.identity) this.#custody.unwatch(this.#scope, watch.identity);
		const identity: ResultIdentity = { resultId: job.resultId, jobIncarnation: job.jobIncarnation };
		watch.identity = this.#custody.watch(this.#scope, identity) ? identity : undefined;
	}

	#dropWatch(jobId: string): void {
		const watch = this.#watchedJobs.get(jobId);
		if (!watch) return;
		this.#watchedJobs.delete(jobId);
		if (watch.identity) this.#custody.unwatch(this.#scope, watch.identity);
	}

	/**
	 * Wait until every job owned by `ownerId` has settled — its run promise
	 * resolved, which for cancelled jobs means the underlying process actually
	 * exited. Jobs registered while waiting (e.g. by a follow-up turn) are
	 * awaited too. Returns false when `timeoutMs` elapses first.
	 *
	 * `excludeSuppressed` skips jobs whose delivery is suppressed (acknowledged
	 * or `wait`-watched) and jobs that do not hold their owner's run
	 * ({@link holdsOwnerRun}): those can never re-wake a run, so quiescence barriers
	 * pass it to share one contract with the pending-async-wake predicate.
	 * Teardown reaps omit it — worktree safety concerns every owner process.
	 */
	async waitForOwnerJobs(
		ownerId: string,
		options?: { timeoutMs?: number; excludeSuppressed?: boolean },
	): Promise<boolean> {
		const deadline =
			options?.timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + Math.max(0, options.timeoutMs);
		const awaited = new Set<number>();
		for (;;) {
			const pending = this.#filterJobs(this.#jobs.values(), { ownerId }).filter(
				job =>
					!awaited.has(job.generation) &&
					(!options?.excludeSuppressed || (holdsOwnerRun(job) && !this.isDeliverySuppressed(job.id))),
			);
			if (pending.length === 0) return true;
			for (const job of pending) awaited.add(job.generation);
			const settled = await this.#waitForDeliveryPromise(
				Promise.all(pending.map(job => job.promise)).then(() => {}),
				deadline,
			);
			if (!settled) return false;
		}
	}

	/**
	 * Cancel every job owned by `ownerId`, then wait only until `deadlineAt`.
	 * The returned completion keeps waiting for actual process settlement when
	 * the deadline expires, so callers can move that cleanup out of the
	 * user-visible Task wait without losing ownership of the live work.
	 */
	async cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number): Promise<AsyncJobReapResult> {
		this.#closeJobs({ ownerId }, this.#interactive);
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
		const timeoutMs = options?.timeoutMs;
		const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + Math.max(timeoutMs, 0);
		while (this.hasPendingDeliveries(options?.filter)) {
			if (!(await this.#waitForDeliveryPromise(this.#custody.changed, deadline))) return false;
		}
		return true;
	}

	async dispose(options?: { timeoutMs?: number }): Promise<boolean> {
		this.#disposed = true;
		this.#clearEvictionTimers();
		this.#closeJobs(undefined, this.#interactive, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
		const timeoutMs = Math.max(options?.timeoutMs ?? 3_000, 0);
		const deadline = Date.now() + timeoutMs;
		const jobsSettled = await this.#waitForAllUntil(deadline);
		const drained = await this.drainDeliveries({ timeoutMs: Math.max(deadline - Date.now(), 0) });
		this.#clearEvictionTimers();
		// The scope's attachments go; a result bound to a session's conversation stays in custody for the next
		// attachment that proves it owns that conversation, and one this manager routed by owner id alone ends.
		this.#custody.disposeScope(this.#scope);
		if (this.#isolated) this.#custody.close();
		this.#unsubscribeCustody();
		// Bypass the grace-period sleep: dispose has already drained/cancelled
		// deliveries above, so there is nothing left for the model to read via
		// `agent://<id>` — sleeping the retention window here would only leak
		// temp dirs for up to `retainedArtifactsCleanupGraceMs` (or past
		// process exit, since dispose does not await these cleanups).
		for (const job of this.#jobs.values()) this.#runRetainedArtifactsCleanup(job, { bypassGrace: true });
		for (const id of this.#jobs.keys()) this.#evictJob(id);
		this.#suppressedDeliveries.clear();
		this.#supersededDeliveries.clear();
		this.#watchedJobs.clear();
		this.#consumedJobResults.clear();
		this.#releasedForegroundJobs.clear();
		this.#usedAutoIds.clear();
		this.#attachmentBindings.clear();
		this.#results.clear();
		this.#offered.clear();
		this.#retiredIdentities.clear();
		this.#notifySinks.clear();
		this.widgets?.dispose();
		this.widgets = undefined;
		return jobsSettled && drained;
	}

	/** Whether a consumed result's row can take the short grace: no tail, or a tail spilled out of `proc://`. */
	#consumedResultMayShorten(job: AsyncJob): boolean {
		if (job.origin !== "shellChild" || !job.resultTail) return true;
		return job.resultTail.spilled === true;
	}

	#consumeJobResult(jobId: string): boolean {
		const job = this.#jobs.get(jobId);
		if (!job || job.status === "running" || this.#consumedJobResults.has(jobId)) return false;
		if (job.resultText === undefined && job.errorText === undefined) return false;
		this.#consumedJobResults.add(jobId);
		this.#notifyJobsChanged(jobId);
		// A shell child's unspilled `proc://` tail is only readable while the
		// row (and its native stream buffer) survives; the short grace would
		// free it before the model's next turn can follow the advertised
		// handle. Keep such rows on the full retention window instead.
		if (!this.#consumedResultMayShorten(job)) return true;
		// The result reached its consumer (sink delivery or foreground snapshot):
		// the row no longer needs to outlive the full retention window. Re-arm the
		// eviction timer with the short consumed grace — but only when no delivery
		// for this job is still queued or in flight. An in-flight delivery is an
		// async-result entry parked on the owner's yield queue, and the foreground
		// snapshot that consumed this result suppressed exactly that entry via
		// #suppressedDeliveries; evicting now would clear that marker (#evictJob)
		// before the queue's isStale check drains it, letting the already-consumed
		// result inject a duplicate async-result follow-up. A parked entry keeps
		// the row until its delivery settles (see #scheduleEviction), which then
		// arms the consumed grace. Clamping inside #scheduleEviction keeps a
		// shorter configured retention the effective cap.
		if (!this.isDeliveryPending(jobId)) {
			this.#scheduleEviction(jobId, this.#consumedResultEvictionMs);
		}
		return true;
	}

	/**
	 * Evict a released foreground job. Foreground-backed jobs stay out of
	 * `#usedAutoIds` until promoted, so discarding one frees its slug cleanly
	 * regardless of completion order.
	 */
	#discardForegroundJob(jobId: string): void {
		this.#releasedForegroundJobs.delete(jobId);
		this.#evictJob(jobId);
	}

	#claimJobId(request: {
		preferredId?: string;
		slug?: string;
		type: AsyncJobType;
		label: string;
		command?: string;
		foreground?: boolean;
	}): string {
		const id = this.#resolveJobId(request);
		if (!request.foreground) this.#usedAutoIds.add(id);
		this.#suppressedDeliveries.delete(id);
		this.#supersededDeliveries.delete(id);
		this.#consumedJobResults.delete(id);
		this.#releasedForegroundJobs.delete(id);
		this.#retiredIdentities.delete(id);
		return id;
	}

	#resolveJobId(request: {
		preferredId?: string;
		slug?: string;
		type: AsyncJobType;
		label: string;
		command?: string;
	}): string {
		const preferredId = request.preferredId?.trim();
		if (preferredId) {
			if (!this.#jobs.has(preferredId)) return preferredId;
			let suffix = 2;
			let candidate = `${preferredId}-${suffix}`;
			while (this.#jobs.has(candidate)) {
				suffix += 1;
				candidate = `${preferredId}-${suffix}`;
			}
			return candidate;
		}

		const base = sanitizeJobSlug(request.slug) ?? deriveJobSlug(request.type, request.label, request.command);
		// A one-word id (`test`, `sleep`) reads as a prose word wherever a reply mentions it, so it is
		// always numbered (`test-1`); a two-word id (`bun-test`) is distinct as is.
		const oneWord = !base.includes("-");
		if (!oneWord && !this.#jobs.has(base) && !this.#usedAutoIds.has(base)) return base;

		let suffix = oneWord ? 1 : 2;
		let candidate = `${base}-${suffix}`;
		while (this.#jobs.has(candidate) || this.#usedAutoIds.has(candidate)) {
			suffix += 1;
			candidate = `${base}-${suffix}`;
		}
		return candidate;
	}

	/**
	 * Fire a retained temporary artifacts cleanup exactly once, deferred
	 * until this job's `async-result` delivery has settled (delivered,
	 * dead-lettered, or given up retrying) plus a grace period. Job-row
	 * eviction happens on its own timer independent of delivery — a still-
	 * streaming owner session can leave a delivery in flight (its sink
	 * awaits `yieldQueue.enqueueWithReceipt()`) well past the retention
	 * window, and deleting the retained directory before that receipt
	 * settles would advertise an `agent://` URL whose backing files are
	 * already gone.
	 * The receipt itself resolves at `ASIDE_MESSAGE_COMMIT` — when the
	 * follow-up is inserted into the transcript, but *before* the next
	 * provider call that actually shows it to the model (agent-loop fires
	 * the commit hook, then starts the call). Running cleanup immediately
	 * on settlement would delete the artifacts before the model's very next
	 * turn has any chance to read the pointer via a tool call, so a grace
	 * period covers that round trip.
	 * Errors are logged, not thrown — a failed disposal must not block job
	 * eviction or manager teardown.
	 */
	#runRetainedArtifactsCleanup(job: AsyncJob, options?: { bypassGrace?: boolean }): void {
		const cleanup = job.retainedArtifactsCleanup;
		if (!cleanup) return;
		job.retainedArtifactsCleanup = undefined;
		const jobId = job.id;
		this.#artifactCleanups.add(job);
		const bypassGrace = options?.bypassGrace === true;
		void this.#waitForJobDeliverySettledBounded(job)
			.then(() =>
				!bypassGrace && this.#retainedArtifactsCleanupGraceMs > 0
					? Bun.sleep(this.#retainedArtifactsCleanupGraceMs)
					: undefined,
			)
			.then(cleanup)
			.catch(error => {
				logger.warn("Async job retained artifacts cleanup failed", {
					jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => this.#artifactCleanups.delete(job));
	}

	/**
	 * Bounded variant of {@link #waitForJobDeliverySettled}: gives up and
	 * resolves after {@link #retainedArtifactsCleanupMaxWaitMs} even if the
	 * delivery sink never settles (e.g. a yield-queue receipt whose owning
	 * session is gone) so a hung sink cannot leak the retained temp
	 * directory for the process lifetime (PR #10625 review). The unbounded
	 * wait keeps running in the background after the bound trips; it is
	 * harmless once orphaned since cleanup no longer depends on it.
	 */
	async #waitForJobDeliverySettledBounded(job: AsyncJob): Promise<void> {
		const jobId = job.id;
		const timedOut = Promise.withResolvers<true>();
		const timer = setTimeout(() => timedOut.resolve(true), this.#retainedArtifactsCleanupMaxWaitMs);
		timer.unref();
		try {
			const timedOutFirst = await Promise.race([
				this.#waitForJobDeliverySettled(job).then(() => false as const),
				timedOut.promise,
			]);
			if (timedOutFirst) {
				logger.warn(
					"Async job delivery did not settle before the retained artifacts cleanup bound; running cleanup anyway",
					{
						jobId,
						maxWaitMs: this.#retainedArtifactsCleanupMaxWaitMs,
					},
				);
			}
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Resolve once custody no longer holds `job`'s result: delivered, withdrawn, or never accepted. Loops because a
	 * failed attempt reschedules the result for a retry.
	 */
	async #waitForJobDeliverySettled(job: AsyncJob): Promise<void> {
		if (!job.resultId || !job.jobIncarnation) return;
		const identity: ResultIdentity = { resultId: job.resultId, jobIncarnation: job.jobIncarnation };
		for (;;) {
			const state = this.#custody.state(identity);
			if (!state || state.kind === "ended") return;
			await this.#custody.changed;
		}
	}

	/** Drop a job row; `reason` leaves an {@link EvictedJob} record for a background job's id. */
	#evictJob(jobId: string, reason?: EvictedJob["reason"]): boolean {
		clearTimeout(this.#evictionTimers.get(jobId));
		this.#evictionTimers.delete(jobId);
		this.#suppressedDeliveries.delete(jobId);
		this.#supersededDeliveries.delete(jobId);
		const delivered = this.#consumedJobResults.delete(jobId);
		const job = this.#jobs.get(jobId);
		// Custody keeps an open result past its row: id-based calls still reach it, and its watch still holds it.
		const identity = this.#identityOf(jobId);
		const open = identity ? this.#custody.state(identity) : undefined;
		if (identity && job && open && open.kind !== "ended") this.#retiredIdentities.set(jobId, identity);
		else if (job) this.#dropWatch(jobId);
		if (job) {
			this.tailCursors.forgetJob(jobId, job.generation);
			this.#runRetainedArtifactsCleanup(job);
		}
		if (job && reason && !job.foreground) {
			this.#evicted.delete(jobId);
			this.#evicted.set(jobId, {
				id: jobId,
				type: job.type,
				label: job.label,
				ownerId: job.ownerId,
				status: job.status,
				endTime: job.endTime,
				evictedAt: Date.now(),
				delivered,
				reason,
			});
			if (this.#evicted.size > EVICTED_JOB_LIMIT) {
				const oldest = this.#evicted.keys().next().value;
				if (oldest !== undefined) this.#evicted.delete(oldest);
			}
		}
		this.widgets?.forget(jobId);
		const removed = this.#jobs.delete(jobId);
		if (removed) {
			const retire = this.#retire.get(jobId);
			if (retire) {
				this.#retire.delete(jobId);
				try {
					void Promise.resolve(retire()).catch(error =>
						logger.warn("Async job release failed", { jobId, error: String(error) }),
					);
				} catch (error) {
					logger.warn("Async job release failed", { jobId, error: String(error) });
				}
			}
			this.#notifyJobsChanged(jobId);
		}
		return removed;
	}

	/**
	 * Arm (or re-arm) this job's eviction timer. The default delay is the full
	 * retention window; a consumed result passes the shorter
	 * {@link #consumedResultEvictionMs}. The delay is clamped to the configured
	 * retention so an explicit short retention always stays the effective cap.
	 * A timer that fires while a suppressed job's result is offered to or adopted by a sink evicts only once that
	 * attempt settles: a sink that settles by returning reads the suppression marker {@link #evictJob} clears.
	 * An unsuppressed attempt keeps the bounded lifecycle, so a sink that never settles cannot pin the row.
	 */
	#scheduleEviction(jobId: string, delayMs: number = this.#retentionMs): void {
		if (this.#disposed) return;
		const row = this.#jobs.get(jobId);
		if (row && this.#waveRowOwed(row)) return;
		if (this.#retentionMs <= 0) {
			this.#evictJob(jobId, "expired");
			return;
		}
		const delay = Math.max(0, Math.min(this.#retentionMs, delayMs));
		clearTimeout(this.#evictionTimers.get(jobId));
		const timer = setTimeout(() => {
			const current = this.#jobs.get(jobId);
			if (current && this.#waveRowOwed(current)) {
				// Owed again since this timer was armed: whoever takes the result arms it anew.
				this.#evictionTimers.delete(jobId);
				return;
			}
			if (!this.#attemptInFlight(jobId) || !this.isDeliverySuppressed(jobId)) {
				this.#evictJob(jobId, "expired");
				return;
			}
			// The settled attempt may re-arm this job's timer (consumed grace); only evict when nothing replaced
			// this one in the meantime.
			void this.#attemptSettled(jobId).then(() => {
				if (this.#evictionTimers.get(jobId) === timer) this.#evictJob(jobId, "expired");
			});
		}, delay);
		timer.unref();
		this.#evictionTimers.set(jobId, timer);
	}

	/** Whether `jobId`'s result is offered to or adopted by a sink right now. */
	#attemptInFlight(jobId: string): boolean {
		const state = this.#stateOf(jobId);
		return state?.kind === "offered" || state?.kind === "adopted";
	}

	async #attemptSettled(jobId: string): Promise<void> {
		while (this.#attemptInFlight(jobId)) await this.#custody.changed;
	}

	#clearEvictionTimers(): void {
		for (const timer of this.#evictionTimers.values()) {
			clearTimeout(timer);
		}
		this.#evictionTimers.clear();
		for (const timer of this.#waveTimers.values()) clearTimeout(timer);
		this.#waveTimers.clear();
	}

	isDeliverySuppressed(jobId: string): boolean {
		return this.#suppressedDeliveries.has(jobId) || this.#watchedJobs.has(jobId);
	}

	/**
	 * True while custody has a settled job's result scheduled for, offered to, or adopted by a live receiver — its
	 * push is on the way rather than lost. A `wait` that returns such a result handed it over first; the delivery it
	 * raced is not a missed push (#16052). Watch suppression is not consulted: a watched result custody already
	 * scheduled is still on the way once the watch ends, and treating it as lost mislabels the result this snapshot
	 * hands over (#18635). A held result waits for its owner's conversation, so it is not on the way.
	 */
	isDeliveryPending(jobId: string): boolean {
		const state = this.#stateOf(jobId);
		return state?.kind === "scheduled" || state?.kind === "offered" || state?.kind === "adopted";
	}

	/**
	 * True when a foreground snapshot recovered this job's result while its
	 * completion push was still queued or in flight. That push is superseded —
	 * the snapshot consumed the result, so the entry it suppressed cannot reach
	 * the owner. Lets the delivery line report a superseded push rather than
	 * "still on the way", which would make the model expect a duplicate (#16135
	 * review).
	 */
	isDeliverySuperseded(jobId: string): boolean {
		return this.#supersededDeliveries.has(jobId);
	}

	/** Whether a job of `job`'s wave and owner is still running, holding the wave's completion pushes. */
	#waveOpen(job: AsyncJob): boolean {
		if (job.deliveryGroup === undefined) return false;
		for (const member of this.#jobs.values()) {
			if (member.status !== "running" || member.ownerId !== job.ownerId) continue;
			if (member.deliveryGroup === job.deliveryGroup) return true;
		}
		return false;
	}

	/**
	 * Hold `settled`'s push with the rest its wave holds, restarting the window for all of them, or release them at
	 * once when no member of the wave still runs.
	 */
	#holdWaveMember(settled: AsyncJob): void {
		const until = Date.now() + this.#waveHoldMs(Math.max(0, (settled.endTime ?? Date.now()) - settled.startTime));
		settled.waveHeldUntil = until;
		if (!this.#waveOpen(settled)) {
			this.#releaseWave(settled);
			return;
		}
		for (const member of this.#waveMembers(settled)) {
			if (member.waveHeldUntil !== undefined && member !== settled) {
				member.waveHeldUntil = until;
				this.#notifyJobsChanged(member.id);
			}
		}
		const key = `${settled.ownerId ?? ""}\0${settled.deliveryGroup}`;
		clearTimeout(this.#waveTimers.get(key));
		const timer = setTimeout(() => {
			if (this.#waveTimers.get(key) === timer) this.#releaseWave(settled, false);
		}, until - Date.now());
		timer.unref();
		this.#waveTimers.set(key, timer);
	}

	/** Jobs sharing `job`'s owner and wave key, in registration order. */
	*#waveMembers(job: AsyncJob): Generator<AsyncJob> {
		for (const member of this.#jobs.values()) {
			if (member.deliveryGroup === job.deliveryGroup && member.ownerId === job.ownerId) yield member;
		}
	}

	/**
	 * Queue every push `settled`'s wave holds back to back and re-arm their eviction. `settledRunning` is true when
	 * `settled`'s own settle path is still on the stack and arms its eviction itself.
	 */
	#releaseWave(settled: AsyncJob, settledRunning = true): void {
		const key = `${settled.ownerId ?? ""}\0${settled.deliveryGroup}`;
		clearTimeout(this.#waveTimers.get(key));
		this.#waveTimers.delete(key);
		for (const member of this.#waveMembers(settled)) {
			if (member.waveHeldUntil === undefined) continue;
			member.waveHeldUntil = undefined;
			this.#notifyJobsChanged(member.id);
			const consumed = this.#consumedJobResults.has(member.id);
			const deliverable = (member.status === "completed" || member.status === "failed") && !consumed;
			if (deliverable) this.#acceptResult(member);
			// A job whose settle path is still running arms its own eviction.
			if ((settledRunning && member === settled) || member.endTime === undefined) continue;
			// An unspilled shell-child tail keeps full retention once consumed.
			const memberJob = this.#jobs.get(member.id);
			this.#scheduleEviction(
				member.id,
				consumed && (memberJob === undefined || this.#consumedResultMayShorten(memberJob))
					? this.#consumedResultEvictionMs
					: undefined,
			);
		}
	}

	/**
	 * Whether a wave member's row must stay: the owner's session batches a released wave from these rows when the
	 * first of its pushes reaches the sink, and a watching `wait` reports from them. A row outlives its hold, then
	 * its result until something takes it: its first offer reaches a sink (retention then bounds the receipt, as
	 * for any job), a snapshot consumes it, or the `wait` watching it ends. A result held for an owner with no live
	 * receiver does not keep its row: custody keeps the result.
	 */
	#waveRowOwed(row: AsyncJob): boolean {
		if (row.deliveryGroup === undefined) return false;
		if (row.waveHeldUntil !== undefined) return true;
		if (this.#consumedJobResults.has(row.id)) return false;
		if (this.#watchedJobs.has(row.id)) return true;
		return (
			row.resultId !== undefined && !this.#offered.has(row.resultId) && this.#stateOf(row.id)?.kind === "scheduled"
		);
	}

	/**
	 * Arm the eviction {@link #scheduleEviction} put off while a wave member's row was owed. A row whose run has
	 * not settled (a cancelled job still unwinding) is skipped: its settle path arms its own eviction.
	 */
	#armWaveEviction(jobId: string): void {
		const row = this.#jobs.get(jobId);
		if (row?.deliveryGroup === undefined || row.endTime === undefined || this.#evictionTimers.has(jobId)) return;
		this.#scheduleEviction(
			jobId,
			this.#consumedJobResults.has(jobId) && this.#consumedResultMayShorten(row)
				? this.#consumedResultEvictionMs
				: undefined,
		);
	}

	async #waitForDeliveryPromise(promise: Promise<void> | undefined, deadline: number): Promise<boolean> {
		if (!promise) return true;
		if (deadline === Number.POSITIVE_INFINITY) {
			await promise;
			return true;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) return false;
		let timedOut = false;
		await Promise.race([
			promise,
			Bun.sleep(remainingMs).then(() => {
				timedOut = true;
			}),
		]);
		return !timedOut;
	}
}
