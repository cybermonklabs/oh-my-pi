/**
 * Worker-side {@link AsyncJobManagerApi} over the root's main-thread manager.
 *
 * Every query and command runs on main: synchronous methods through
 * `callSync`, async ones through `call`. Job rows come back as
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
 * {@link WireJobFeed} whose pulls and final push this module answers. The
 * exported `run` runs its body once and keeps none of it afterwards, and the
 * feed lets go of the inputs after its final push; only the manager keeps
 * them, for as long as {@link LOCAL_INPUTS_RETENTION_MS} says, and attaches
 * them only to a row of the registration they came with (its
 * `registrationId`): a later job main gives the same id gets none of them.
 */
import type { JobWidgetView } from "@oh-my-pi/pi-tui/tools/job-widget";
import { errorText } from "@oh-my-pi/pi-utils";
import type {
	AsyncJob,
	AsyncJobBackgroundOptions,
	AsyncJobDeliverySink,
	AsyncJobDeliveryState,
	AsyncJobDetails,
	AsyncJobFilter,
	AsyncJobManagerApi,
	AsyncJobProcess,
	AsyncJobPublishOptions,
	AsyncJobReapResult,
	AsyncJobRegisterOptions,
	AsyncJobRun,
	AsyncJobRunContext,
	AsyncJobRunResult,
	AsyncJobType,
} from "../../async/job-manager";
import type {
	AttemptReceipt,
	ClaimToken,
	ClaimedResult,
	EvalClaimRun,
	PendingResultMarker,
	PendingResultTransfer,
	ResultCustodyState,
	ResultId,
	ResultIdentity,
	ResultOwnerBinding,
	ResultOwnerIdentity,
	ResultWitnessProof,
	ResultWitnessReader,
} from "../../async/result-custody";
import type { JobTextSource, JobWidgetInputs, JobWidgetRegistry } from "../../job-widgets/types";
import type { RemoteObject } from "../rpc";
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

/**
 * How long a settled job's live `process` / `widgetInputs` stay readable here
 * (e.g. `proc://<id>/streams` after the job ended). Longer than main's default
 * row retention, so the row is gone first. A released foreground job's inputs
 * go when main discards its row (at the later of its release and its settle),
 * as main tells this worker; a job main promoted first keeps them.
 */
const LOCAL_INPUTS_RETENTION_MS = 10 * 60 * 1000;

type Remote = RemoteObject<AsyncJobManagerProtocol>;

/** Live inputs of a job registered from this worker. */
interface LocalInputs {
	readonly process?: AsyncJobProcess;
	readonly widgetInputs?: JobWidgetInputs;
}

/** A job registered from this worker with live inputs, and which of main's rows they belong to. */
interface LocalJob {
	readonly inputs: LocalInputs;
	/** Main's {@link AsyncJobWire.registrationId} of the row this worker registered. */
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
			process: process ? { command: process.command, cwd: process.cwd } : undefined,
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

	/** Let go of the inputs once main has the final delta; a later pull reads none. */
	close(): void {
		this.#inputs = {};
		this.#offsets.clear();
	}
}

/** Worker-side job row: a projection of main's row plus local stand-ins for its live fields. */
export class RemoteAsyncJob implements AsyncJob {
	readonly id: string;
	readonly resultId: ResultId;
	readonly jobIncarnation: ResultIdentity["jobIncarnation"];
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
	readonly process?: AsyncJobProcess;
	readonly widgetInputs?: JobWidgetInputs;
	readonly #manager: RemoteAsyncJobManager;
	#cleanup: (() => Promise<void>) | undefined;

	constructor(manager: RemoteAsyncJobManager, wire: AsyncJobWire, local: LocalInputs | undefined) {
		this.#manager = manager;
		this.id = wire.id;
		this.resultId = wire.resultId;
		this.jobIncarnation = wire.jobIncarnation;
		this.type = wire.type;
		this.status = wire.status;
		this.startTime = wire.startTime;
		this.endTime = wire.endTime;
		this.label = wire.label;
		this.intent = wire.intent;
		this.resultText = wire.resultText;
		this.errorText = wire.errorText;
		this.structured = wire.structured;
		this.progressText = wire.progressText;
		this.latestDetails = wire.latestDetails;
		this.ownerId = wire.ownerId;
		this.ownerBinding = wire.ownerBinding;
		this.durableRunId = wire.durableRunId;
		this.agentId = wire.agentId;
		this.agentOutputPublished = wire.agentOutputPublished;
		this.queued = wire.queued;
		this.foreground = wire.foreground;
		const pids = wire.process?.pids ?? [];
		this.process =
			local?.process ??
			(wire.process ? { command: wire.process.command, cwd: wire.process.cwd, pids: () => pids } : undefined);
		this.widgetInputs = local?.widgetInputs;
	}

	/** Settles when main's run promise settles; never rejects. */
	get promise(): Promise<void> {
		return this.#manager.whenSettled(this.id, this);
	}

	/** Local controller aborted when main aborts the job. */
	get abortController(): AbortController {
		return this.#manager.controllerFor(this.id, this);
	}

	get retainedArtifactsCleanup(): (() => Promise<void>) | undefined {
		return this.#cleanup;
	}

	/** Hands the cleanup to main's row, which runs it on eviction. */
	set retainedArtifactsCleanup(cleanup: (() => Promise<void>) | undefined) {
		this.#cleanup = cleanup;
		this.#manager.setRetainedArtifactsCleanup(this.id, this, cleanup);
	}
}

/** Worker-side {@link JobWidgetRegistry} over the root's main-thread widgets. */
class RemoteJobWidgets implements JobWidgetRegistry {
	readonly #remote: Remote;

	constructor(remote: Remote) {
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

	forget(jobId: string): void {
		this.#remote.notify("widgetForget", jobId);
	}

	/** The root session owns the widgets; a worker never disposes them. */
	dispose(): void {}
}

/**
 * A worker job body's run context over main's. Module-level, so a body that keeps its context
 * keeps no scope of `register` or of the exported run.
 */
function localRunContext(ctx: WireRunContext): AsyncJobRunContext {
	return {
		jobId: ctx.jobId,
		signal: fromWireSignal(ctx.signal),
		reportProgress: ctx.reportProgress,
		markRunning: () => ignoreSettle(ctx.markRunning()),
	};
}

function resultIdentity({ resultId, jobIncarnation }: ResultIdentity): ResultIdentity {
	return { resultId, jobIncarnation };
}

function wireFilter(filter?: AsyncJobFilter): AsyncJobFilter | undefined {
	return filter?.identity ? { ...filter, identity: resultIdentity(filter.identity) } : filter;
}

/** Worker-side root job manager; see the module doc. */
export class RemoteAsyncJobManager implements AsyncJobManagerApi {
	readonly #remote: Remote;
	readonly #local = new Map<string, LocalJob>();
	/** Retention timers of settled jobs' local inputs, by id; each captures only its id. */
	readonly #expiry = new Map<string, NodeJS.Timeout>();
	/** Main discarded the row of a released foreground job: its inputs go, if they are still that registration's. */
	readonly #discarded = (jobId: string, registrationId: number): void => {
		if (this.#local.get(jobId)?.registrationId === registrationId) this.#dropLocal(jobId);
	};
	readonly #settled = new Map<ResultId, Promise<void>>();
	readonly #controllers = new Map<ResultId, AbortController>();
	#widgets: RemoteJobWidgets | null | undefined;

	constructor(remote: Remote) {
		this.#remote = remote;
	}

	get widgets(): JobWidgetRegistry | undefined {
		if (this.#widgets === undefined) {
			this.#widgets = this.#remote.callSync("hasWidgets") ? new RemoteJobWidgets(this.#remote) : null;
		}
		return this.#widgets ?? undefined;
	}

	get atCapacity(): boolean {
		return this.#remote.callSync("atCapacity");
	}

	onJobSettled(listener: () => void): () => void {
		return localUnsubscribe(this.#remote.callSync("onJobSettled", listener));
	}

	onDeliverySettled(listener: () => void): () => void {
		return localUnsubscribe(this.#remote.callSync("onDeliverySettled", listener));
	}

	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
		const inputs: LocalInputs | undefined =
			options?.process || options?.widgetInputs
				? { process: options.process, widgetInputs: options.widgetInputs }
				: undefined;
		const feed = inputs ? new WorkerJobFeed(inputs) : undefined;
		// One-shot: main runs each body once, and the exported `wired` keeps none of it afterwards.
		let pending: { readonly run: AsyncJobRun; readonly feed: WorkerJobFeed | undefined } | undefined = {
			run,
			feed,
		};
		const wired: WireJobRun = async ctx => {
			const body = pending;
			pending = undefined;
			if (!body) throw new Error(`Job ${ctx.jobId} already ran`);
			try {
				return await body.run(localRunContext(ctx));
			} finally {
				if (body.feed) {
					// Sent ahead of the result, so main's final widget read sees the job's last output.
					if (ctx.pushFeed) ignoreSettle(ctx.pushFeed(body.feed.delta()));
					body.feed.close();
					this.#settleLocal(ctx.jobId);
				}
			}
		};
		const wireOptions: WireRegisterOptions = {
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
			feed: feed?.wire(),
			onDiscard: inputs ? this.#discarded : undefined,
		};
		const { id, registrationId } = this.#remote.callSync("register", type, label, wired, wireOptions);
		// A reused id (a released foreground job's, an evicted job's) drops what the earlier job left here.
		this.#dropLocal(id);
		if (inputs) this.#local.set(id, { inputs, registrationId });
		return id;
	}

	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: AsyncJobPublishOptions,
	): string {
		const id = this.#remote.callSync("publishCompleted", type, label, result, options);
		// A reused id drops what the earlier job left here; a published row has no live inputs.
		this.#dropLocal(id);
		return id;
	}

	cancel(id: string, filter?: AsyncJobFilter, reason?: unknown): boolean {
		return this.#remote.callSync("cancel", id, wireFilter(filter), toWireReason(reason));
	}

	getJob(id: string, filter?: AsyncJobFilter): AsyncJob | undefined {
		const wire = this.#remote.callSync("getJob", id, wireFilter(filter));
		if (!wire) {
			if (!filter) this.#dropLocal(id);
			return undefined;
		}
		return this.#row(wire);
	}

	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#rows(this.#remote.callSync("getRunningJobs", wireFilter(filter)));
	}

	getRecentJobs(limit?: number, filter?: AsyncJobFilter): AsyncJob[] {
		return this.#rows(this.#remote.callSync("getRecentJobs", limit, wireFilter(filter)));
	}

	getAllJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#rows(this.#remote.callSync("getAllJobs", wireFilter(filter)));
	}

	backgroundJob(jobId: string, options?: AsyncJobBackgroundOptions): boolean {
		return this.#remote.callSync("backgroundJob", jobId, options);
	}

	/**
	 * A notification: nothing to wait for, and every later call reaches main after it. Main tells
	 * this worker once it discards the row, and the job's local inputs go then.
	 */
	releaseForegroundJob(jobId: string): void {
		this.#remote.notify("releaseForegroundJob", jobId);
	}

	getDeliveryState(filter?: AsyncJobFilter): AsyncJobDeliveryState {
		return this.#remote.callSync("getDeliveryState", wireFilter(filter));
	}

	hasPendingDeliveries(filter?: AsyncJobFilter): boolean {
		return this.#remote.callSync("hasPendingDeliveries", wireFilter(filter));
	}

	watchJobs(jobs: readonly ResultIdentity[]): number {
		return this.#remote.callSync("watchJobs", jobs.map(resultIdentity));
	}

	unwatchJobs(jobs: readonly ResultIdentity[]): number {
		return this.#remote.callSync("unwatchJobs", jobs.map(resultIdentity));
	}

	isJobResultConsumed(identity: ResultIdentity): boolean {
		return this.#remote.callSync("isJobResultConsumed", resultIdentity(identity));
	}

	getResultCustodyState(identity: ResultIdentity): ResultCustodyState | undefined {
		return this.#remote.callSync("getResultCustodyState", resultIdentity(identity));
	}

	getResultOwnerBinding(ownerId: string): ResultOwnerBinding | undefined {
		return this.#remote.callSync("getResultOwnerBinding", ownerId);
	}

	isDeliveryCurrent(receipt: AttemptReceipt): boolean {
		return this.#remote.callSync("isDeliveryCurrent", receipt);
	}

	adoptDelivery(receipt: AttemptReceipt, receiver: string): ClaimToken | undefined {
		return this.#remote.callSync("adoptDelivery", receipt, receiver);
	}

	claim(identity: ResultIdentity, receiver: string, destination: ResultOwnerIdentity): ClaimedResult | undefined {
		return this.#remote.callSync("claim", resultIdentity(identity), receiver, destination);
	}

	watchAggregateMember(aggregate: ResultIdentity, member: ResultIdentity): boolean {
		return this.#remote.callSync("watchAggregateMember", resultIdentity(aggregate), resultIdentity(member));
	}

	claimAggregateMember(
		aggregate: ResultIdentity,
		member: ResultIdentity,
		owner: ResultOwnerIdentity,
	): ClaimedResult | undefined {
		return this.#remote.callSync("claimAggregateMember", resultIdentity(aggregate), resultIdentity(member), owner);
	}

	prepareAggregateResult(
		aggregate: ResultIdentity,
		text: string,
		details: AsyncJobDetails | undefined,
		included: readonly ClaimToken[],
	): boolean {
		return this.#remote.callSync("prepareAggregateResult", resultIdentity(aggregate), text, details, included);
	}

	isCurrentClaim(token: ClaimToken): boolean {
		return this.#remote.callSync("isCurrentClaim", token);
	}

	matchesEvalClaim(token: ClaimToken, agentId: string, durableRunId: string): boolean {
		return this.#remote.callSync("matchesEvalClaim", token, agentId, durableRunId);
	}

	getEvalClaimRuns(token: ClaimToken): EvalClaimRun[] | undefined {
		return this.#remote.callSync("getEvalClaimRuns", token);
	}

	confirm(token: ClaimToken): boolean {
		return this.#remote.callSync("confirm", token);
	}

	confirmClaims(tokens: readonly ClaimToken[], markerEntryId?: string): boolean {
		return this.#remote.callSync("confirmClaims", tokens, markerEntryId);
	}

	abandon(token: ClaimToken, markerEntryId?: string): boolean {
		return this.#remote.callSync("abandon", token, markerEntryId);
	}

	markClaimSubmitted(token: ClaimToken, markerEntryId: string): boolean {
		return this.markClaimsSubmitted([token], markerEntryId);
	}

	markClaimsSubmitted(tokens: readonly ClaimToken[], markerEntryId: string): boolean {
		return this.#remote.callSync("markClaimsSubmitted", tokens, markerEntryId);
	}

	markResultMarkerWriterFenced(token: ClaimToken): boolean {
		return this.#remote.callSync("markResultMarkerWriterFenced", token);
	}

	getPendingResultMarkers(owner: ResultOwnerIdentity): PendingResultMarker[] {
		return this.#remote.callSync("getPendingResultMarkers", owner);
	}

	freezeResultOwner(owner: ResultOwnerIdentity): () => void {
		return localUnsubscribe(this.#remote.callSync("freezeResultOwner", owner));
	}

	retireResultOwner(owner: ResultOwnerIdentity): void {
		this.#remote.callSync("retireResultOwner", owner);
	}

	beginResultTransfer(source: ResultOwnerBinding, target: ResultOwnerBinding): string {
		return this.#remote.callSync("beginResultTransfer", source, target);
	}

	finishResultTransfer(transferId: string, outcome: "source" | "destination"): boolean {
		return this.#remote.callSync("finishResultTransfer", transferId, outcome);
	}

	getPendingResultTransfers(owner: ResultOwnerIdentity): PendingResultTransfer[] {
		return this.#remote.callSync("getPendingResultTransfers", owner);
	}

	supplyResultWitness(binding: ResultOwnerBinding): void {
		this.#remote.callSync("supplyResultWitness", binding);
	}

	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void {
		this.#remote.callSync("cancelAll", wireFilter(filter), toWireReason(reason));
	}

	evictCompletedJobs(filter?: AsyncJobFilter): number {
		return this.#remote.callSync("evictCompletedJobs", wireFilter(filter));
	}

	waitForAll(): Promise<void> {
		return this.#remote.call("waitForAll");
	}

	registerDeliverySink(
		binding: ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
	): () => void {
		return localUnsubscribe(
			this.#remote.callSync(
				"registerDeliverySink",
				binding,
				async (jobId, text, job, receipt) => {
					try {
						const outcome = await sink(jobId, text, new RemoteAsyncJob(this, job, undefined), receipt);
						return outcome.kind === "failed" ? { kind: "failed", error: errorText(outcome.error) } : outcome;
					} catch (error) {
						return { kind: "failed", error: errorText(error) };
					}
				},
				proof,
				readProof,
			),
		);
	}

	waitForOwnerJobs(ownerId: string, options?: { timeoutMs?: number; excludeSuppressed?: boolean }): Promise<boolean> {
		return this.#remote.call("waitForOwnerJobs", ownerId, options);
	}

	cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number, reason: unknown): Promise<AsyncJobReapResult> {
		return this.#remote.call("cancelAndReapOwnerJobs", ownerId, deadlineAt, toWireReason(reason));
	}

	drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean> {
		return this.#remote.call("drainDeliveries", options && { ...options, filter: wireFilter(options.filter) });
	}

	isDeliverySuppressed(identity: ResultIdentity): boolean {
		return this.#remote.callSync("isDeliverySuppressed", resultIdentity(identity));
	}

	isDeliveryPending(identity: ResultIdentity): boolean {
		return this.#remote.callSync("isDeliveryPending", resultIdentity(identity));
	}

	isDeliverySuperseded(identity: ResultIdentity): boolean {
		return this.#remote.callSync("isDeliverySuperseded", resultIdentity(identity));
	}

	/** Share the wait only among snapshots of the same job incarnation. */
	whenSettled(jobId: string, identity: ResultIdentity): Promise<void> {
		const { resultId } = identity;
		let settled = this.#settled.get(resultId);
		if (!settled) {
			const forget = () => {
				this.#settled.delete(resultId);
			};
			settled = this.#remote.call("whenSettled", jobId, resultIdentity(identity)).then(forget, forget);
			this.#settled.set(resultId, settled);
		}
		return settled;
	}

	/** Local controller for this job incarnation, aborted with main's reason. */
	controllerFor(jobId: string, identity: ResultIdentity): AbortController {
		const { resultId } = identity;
		const existing = this.#controllers.get(resultId);
		if (existing) return existing;
		const controller = new AbortController();
		const signal = this.#remote.callSync("signal", jobId, resultIdentity(identity));
		if (!signal) return controller;
		const local = fromWireSignal(signal);
		if (local.aborted) {
			controller.abort(local.reason);
			return controller;
		}
		this.#controllers.set(resultId, controller);
		local.addEventListener("abort", () => controller.abort(local.reason), { once: true });
		void this.whenSettled(jobId, identity).then(() => {
			if (this.#controllers.get(resultId) === controller) this.#controllers.delete(resultId);
		});
		return controller;
	}

	/** Forward a row's `retainedArtifactsCleanup` assignment to main. */
	setRetainedArtifactsCleanup(
		jobId: string,
		identity: ResultIdentity,
		cleanup: (() => Promise<void>) | undefined,
	): void {
		this.#remote.notify("setRetainedArtifactsCleanup", jobId, resultIdentity(identity), cleanup);
	}

	/** A row of `wire`, with this worker's live inputs only when it is the row their registration made. */
	#row(wire: AsyncJobWire): RemoteAsyncJob {
		let local = this.#local.get(wire.id);
		if (local && local.registrationId !== wire.registrationId) {
			// Main gave the id to a later job: the inputs belong to a row that is gone.
			this.#dropLocal(wire.id);
			local = undefined;
		}
		return new RemoteAsyncJob(this, wire, local?.inputs);
	}

	#rows(wires: AsyncJobWire[]): AsyncJob[] {
		return wires.map(wire => this.#row(wire));
	}

	/**
	 * The run of `jobId` settled here: its inputs stay readable for the retention time, unless main
	 * discards its row first (see {@link #discarded}).
	 */
	#settleLocal(jobId: string): void {
		if (!this.#local.has(jobId)) return;
		const timer = setTimeout(() => this.#dropLocal(jobId), LOCAL_INPUTS_RETENTION_MS);
		timer.unref();
		this.#expiry.set(jobId, timer);
	}

	/** Forget the local inputs of `jobId` and stop its retention timer. */
	#dropLocal(jobId: string): void {
		clearTimeout(this.#expiry.get(jobId));
		this.#expiry.delete(jobId);
		this.#local.delete(jobId);
	}
}
