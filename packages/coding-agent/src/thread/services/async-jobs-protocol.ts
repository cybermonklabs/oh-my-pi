/**
 * Wire protocol of the root `AsyncJobManager` a subagent worker reaches by
 * reference (kind `"async-job-manager"`).
 *
 * Job rows cross as {@link AsyncJobWire} projections: data only, no
 * `AbortController`, run promise, process handle or widget inputs. The worker
 * rebuilds rows with local equivalents (`./async-jobs-remote`).
 *
 * Inputs the main thread reads synchronously from a job (`process.pids()`,
 * `widgetInputs.sources()`/`brief()`) cannot call back into a worker; a job
 * registered from a worker sends a {@link WireJobFeed} instead, and main keeps
 * the latest {@link JobFeedDelta} it pulled or was pushed.
 *
 * Abort reasons that are symbols cannot cross: {@link toWireReason} maps
 * `ASYNC_JOB_MANAGER_SHUTDOWN_REASON` to a plain sentinel and
 * {@link fromWireReason} maps it back on the receiving thread.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { JobWidgetView } from "@oh-my-pi/pi-tui/tools/job-widget";
import {
	ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
	type AsyncJob,
	type AsyncJobBackgroundOptions,
	type AsyncJobDeliveryState,
	type AsyncJobDetails,
	type AsyncJobFilter,
	type AsyncJobPublishOptions,
	type AsyncJobReapResult,
	type AsyncJobRunResult,
	type AsyncJobType,
} from "../../async/job-manager";
import type {
	AttemptReceipt,
	ClaimToken,
	ClaimedResult,
	EvalClaimRun,
	PendingResultMarker,
	PendingResultTransfer,
	ResultCustodyState,
	ResultDeliveryOutcome,
	ResultIdentity,
	ResultOwnerBinding,
	ResultOwnerIdentity,
	ResultWitnessProof,
	ResultWitnessReader,
} from "../../async/result-custody";
import type { JobWidgetBrief } from "../../job-widgets/types";
import type { RpcMethod } from "../rpc";
import type { WireCallback, WireUnsubscribe } from "./support";

/** Remote-object kind of the root `AsyncJobManager`. */
export const ASYNC_JOB_MANAGER_KIND = "async-job-manager";

/** Cloneable projection of one job row. */
export interface AsyncJobWire extends ResultIdentity {
	readonly id: string;
	readonly type: AsyncJobType;
	readonly status: AsyncJob["status"];
	readonly startTime: number;
	readonly endTime?: number;
	readonly label: string;
	readonly intent?: string;
	readonly resultText?: string;
	readonly errorText?: string;
	readonly structured?: AsyncJob["structured"];
	readonly progressText?: string;
	readonly latestDetails?: AsyncJobDetails;
	readonly ownerId?: string;
	readonly ownerBinding?: ResultOwnerBinding;
	readonly durableRunId?: string;
	readonly agentId?: string;
	readonly agentOutputPublished?: boolean;
	readonly queued?: boolean;
	readonly foreground?: boolean;
	/** The job's process: command line, start directory, and its live pids at projection time. */
	readonly process?: { readonly command: string; readonly cwd: string; readonly pids: readonly number[] };
	/** Whether the job offers widget inputs on the root's thread. */
	readonly hasWidgetInputs: boolean;
	/**
	 * Which registration from a worker this row is, unique on main for its lifetime (see
	 * {@link AsyncJobManagerProtocol.register}); absent for a row nothing registered from a worker.
	 */
	readonly registrationId?: number;
}

/** New text of one widget source since the previous delta. */
export interface JobFeedSource {
	readonly id: string;
	readonly label: string;
	readonly text: string;
	readonly open: boolean;
	/** The worker's source object for this id changed: drop the text kept so far. */
	readonly reset?: boolean;
}

/** What changed in a worker-registered job's process and widget inputs. */
export interface JobFeedDelta {
	readonly pids?: readonly number[];
	readonly brief?: JobWidgetBrief;
	readonly sources?: readonly JobFeedSource[];
	/** Sources the worker's job no longer offers (a child job the root evicted): drop the text kept for them. */
	readonly gone?: readonly string[];
}

/** Data stand-in for `process` / `widgetInputs` of a job registered from a worker. */
export interface WireJobFeed {
	readonly process?: { readonly command: string; readonly cwd: string };
	/** Present when the job offers widget inputs; their brief at registration. */
	readonly brief?: JobWidgetBrief;
	/** Reads the delta since the previous pull or push (a worker function). */
	readonly pull: () => JobFeedDelta | Promise<JobFeedDelta>;
}

/** Registration options as they cross: live inputs replaced by {@link WireJobFeed}. */
export interface WireRegisterOptions {
	readonly id?: string;
	readonly ownerId?: string;
	readonly ownerBinding?: ResultOwnerBinding;
	readonly durableRunId?: string;
	readonly messageFailureOwners?: readonly string[];
	readonly agentId?: string;
	readonly onProgress?: (text: string, details?: AsyncJobDetails) => void | Promise<void>;
	readonly queued?: boolean;
	readonly alreadyRunning?: boolean;
	readonly foreground?: boolean;
	readonly aggregate?: boolean;
	readonly intent?: string;
	readonly feed?: WireJobFeed;
	/**
	 * Called once main discards the row of this foreground job after its release, with its id and
	 * {@link AsyncJobWire.registrationId}; never once main promoted it.
	 */
	readonly onDiscard?: WireCallback<[jobId: string, registrationId: number]>;
}

/** The run context main hands a worker job body. */
export interface WireRunContext {
	readonly jobId: string;
	/** Aborts with the wire form of the job's abort reason (see {@link fromWireReason}). */
	readonly signal: AbortSignal;
	readonly reportProgress: (text: string, details?: AsyncJobDetails) => Promise<void>;
	readonly markRunning: WireCallback<[]>;
	/** Present for jobs registered with a feed: applies the body's final delta before its result lands. */
	readonly pushFeed?: WireCallback<[delta: JobFeedDelta]>;
}

/** A worker job body as main calls it. */
export type WireJobRun = (ctx: WireRunContext) => Promise<string | AsyncJobRunResult>;

/** A worker delivery sink as main calls it. */
export type WireDeliverySink = (
	jobId: string,
	text: string,
	job: AsyncJobWire,
	receipt: AttemptReceipt,
) => ResultDeliveryOutcome | Promise<ResultDeliveryOutcome>;

/** Remote-object protocol of kind {@link ASYNC_JOB_MANAGER_KIND}; sync methods are served synchronously on main. */
export type AsyncJobManagerProtocol = {
	hasWidgets: RpcMethod<[], boolean>;
	atCapacity: RpcMethod<[], boolean>;
	onJobSettled: RpcMethod<[listener: WireCallback<[]>], WireUnsubscribe>;
	onDeliverySettled: RpcMethod<[listener: WireCallback<[]>], WireUnsubscribe>;
	/** The job's id and its {@link AsyncJobWire.registrationId}, which no other row ever carries. */
	register: RpcMethod<
		[type: AsyncJobType, label: string, run: WireJobRun, options: WireRegisterOptions | undefined],
		{ id: string; registrationId: number }
	>;
	publishCompleted: RpcMethod<
		[type: AsyncJobType, label: string, result: AsyncJobRunResult, options: AsyncJobPublishOptions],
		string
	>;
	cancel: RpcMethod<[id: string, filter: AsyncJobFilter | undefined, reason: unknown], boolean>;
	getJob: RpcMethod<[id: string, filter: AsyncJobFilter | undefined], AsyncJobWire | undefined>;
	getRunningJobs: RpcMethod<[filter: AsyncJobFilter | undefined], AsyncJobWire[]>;
	getRecentJobs: RpcMethod<[limit: number | undefined, filter: AsyncJobFilter | undefined], AsyncJobWire[]>;
	getAllJobs: RpcMethod<[filter: AsyncJobFilter | undefined], AsyncJobWire[]>;
	backgroundJob: RpcMethod<[jobId: string, options?: AsyncJobBackgroundOptions], boolean>;
	releaseForegroundJob: RpcMethod<[jobId: string], void>;
	getDeliveryState: RpcMethod<[filter: AsyncJobFilter | undefined], AsyncJobDeliveryState>;
	hasPendingDeliveries: RpcMethod<[filter: AsyncJobFilter | undefined], boolean>;
	watchJobs: RpcMethod<[jobs: readonly ResultIdentity[]], number>;
	unwatchJobs: RpcMethod<[jobs: readonly ResultIdentity[]], number>;
	isJobResultConsumed: RpcMethod<[identity: ResultIdentity], boolean>;
	getResultCustodyState: RpcMethod<[identity: ResultIdentity], ResultCustodyState | undefined>;
	getResultOwnerBinding: RpcMethod<[ownerId: string], ResultOwnerBinding | undefined>;
	isDeliveryCurrent: RpcMethod<[receipt: AttemptReceipt], boolean>;
	adoptDelivery: RpcMethod<[receipt: AttemptReceipt, receiver: string], ClaimToken | undefined>;
	claim: RpcMethod<
		[identity: ResultIdentity, receiver: string, destination: ResultOwnerIdentity],
		ClaimedResult | undefined
	>;
	watchAggregateMember: RpcMethod<[aggregate: ResultIdentity, member: ResultIdentity], boolean>;
	claimAggregateMember: RpcMethod<
		[aggregate: ResultIdentity, member: ResultIdentity, owner: ResultOwnerIdentity],
		ClaimedResult | undefined
	>;
	prepareAggregateResult: RpcMethod<
		[aggregate: ResultIdentity, text: string, details: AsyncJobDetails | undefined, included: readonly ClaimToken[]],
		boolean
	>;
	isCurrentClaim: RpcMethod<[token: ClaimToken], boolean>;
	matchesEvalClaim: RpcMethod<[token: ClaimToken, agentId: string, durableRunId: string], boolean>;
	getEvalClaimRuns: RpcMethod<[token: ClaimToken], EvalClaimRun[] | undefined>;
	confirm: RpcMethod<[token: ClaimToken], boolean>;
	confirmClaims: RpcMethod<[tokens: readonly ClaimToken[], markerEntryId?: string], boolean>;
	abandon: RpcMethod<[token: ClaimToken, markerEntryId?: string], boolean>;
	markClaimsSubmitted: RpcMethod<[tokens: readonly ClaimToken[], markerEntryId: string], boolean>;
	markResultMarkerWriterFenced: RpcMethod<[token: ClaimToken], boolean>;
	getPendingResultMarkers: RpcMethod<[owner: ResultOwnerIdentity], PendingResultMarker[]>;
	freezeResultOwner: RpcMethod<[owner: ResultOwnerIdentity], WireUnsubscribe>;
	retireResultOwner: RpcMethod<[owner: ResultOwnerIdentity], void>;
	beginResultTransfer: RpcMethod<[source: ResultOwnerBinding, target: ResultOwnerBinding], string>;
	finishResultTransfer: RpcMethod<[transferId: string, outcome: "source" | "destination"], boolean>;
	getPendingResultTransfers: RpcMethod<[owner: ResultOwnerIdentity], PendingResultTransfer[]>;
	supplyResultWitness: RpcMethod<[binding: ResultOwnerBinding], void>;
	cancelAll: RpcMethod<[filter: AsyncJobFilter | undefined, reason: unknown], void>;
	evictCompletedJobs: RpcMethod<[filter: AsyncJobFilter | undefined], number>;
	waitForAll: RpcMethod<[], void>;
	registerDeliverySink: RpcMethod<
		[
			binding: ResultOwnerBinding,
			sink: WireDeliverySink,
			proof: ResultWitnessProof | undefined,
			readProof?: ResultWitnessReader,
		],
		WireUnsubscribe
	>;
	waitForOwnerJobs: RpcMethod<
		[ownerId: string, options: { timeoutMs?: number; excludeSuppressed?: boolean } | undefined],
		boolean
	>;
	cancelAndReapOwnerJobs: RpcMethod<[ownerId: string, deadlineAt: number, reason: unknown], AsyncJobReapResult>;
	drainDeliveries: RpcMethod<[options: { timeoutMs?: number; filter?: AsyncJobFilter } | undefined], boolean>;
	isDeliverySuppressed: RpcMethod<[identity: ResultIdentity], boolean>;
	isDeliveryPending: RpcMethod<[identity: ResultIdentity], boolean>;
	isDeliverySuperseded: RpcMethod<[identity: ResultIdentity], boolean>;
	/** Resolves once the job's run promise settled (immediately for unknown ids). */
	whenSettled: RpcMethod<[jobId: string, identity: ResultIdentity], void>;
	/** The job's abort signal in wire form, or undefined for unknown ids. */
	signal: RpcMethod<[jobId: string, identity: ResultIdentity], AbortSignal | undefined>;
	setRetainedArtifactsCleanup: RpcMethod<
		[jobId: string, identity: ResultIdentity, cleanup: (() => Promise<void>) | undefined],
		void
	>;
	widgetView: RpcMethod<[jobId: string], JobWidgetView | undefined>;
	widgetCaption: RpcMethod<[jobId: string], string | undefined>;
	widgetRequestCaption: RpcMethod<[jobId: string], void>;
	widgetSubscribe: RpcMethod<[listener: WireCallback<[]>], WireUnsubscribe>;
	widgetForget: RpcMethod<[jobId: string], void>;
};

const SHUTDOWN_SENTINEL_KEY = "__ompAsyncJobManagerShutdown";

/** Abort reason as it can cross: the shutdown symbol becomes a sentinel, other symbols their description. */
export function toWireReason(reason: unknown): unknown {
	if (reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON) return { [SHUTDOWN_SENTINEL_KEY]: true };
	if (typeof reason === "symbol") return String(reason);
	return reason;
}

/** Inverse of {@link toWireReason}. */
export function fromWireReason(reason: unknown): unknown {
	return isRecord(reason) && reason[SHUTDOWN_SENTINEL_KEY] === true ? ASYNC_JOB_MANAGER_SHUTDOWN_REASON : reason;
}

const kWireSignal = Symbol("async-jobs.wireSignal");
const kLocalSignal = Symbol("async-jobs.localSignal");

/**
 * Signal derived from `signal` that aborts with {@link toWireReason} of its reason; one per
 * source signal, cached on it.
 */
export function toWireSignal(signal: AbortSignal): AbortSignal {
	return derivedSignal(signal, kWireSignal, toWireReason);
}

/** Signal derived from a received wire signal that aborts with {@link fromWireReason} of its reason. */
export function fromWireSignal(signal: AbortSignal): AbortSignal {
	return derivedSignal(signal, kLocalSignal, fromWireReason);
}

function derivedSignal(signal: AbortSignal, key: symbol, map: (reason: unknown) => unknown): AbortSignal {
	const cached: unknown = Reflect.get(signal, key);
	if (cached instanceof AbortSignal) return cached;
	const controller = new AbortController();
	if (signal.aborted) controller.abort(map(signal.reason));
	else signal.addEventListener("abort", () => controller.abort(map(signal.reason)), { once: true });
	Reflect.set(signal, key, controller.signal);
	return controller.signal;
}
