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
 * `registration`): a later job main gives the same id gets none of them.
 */
import type { JobWidgetView } from "@oh-my-pi/pi-tui/tools/job-widget";
import type {
	AsyncJob,
	AsyncJobBackgroundOptions,
	AsyncJobCancelFilter,
	AsyncJobDeliverySink,
	AsyncJobDeliveryState,
	AsyncJobDetails,
	AsyncJobFilter,
	AsyncJobManagerApi,
	AsyncJobProcess,
	AsyncJobReapResult,
	AsyncJobRegistrationRef,
	AsyncJobRegisterOptions,
	AsyncJobResultRef,
	AsyncJobRun,
	AsyncJobRunContext,
	AsyncJobRunResult,
	AsyncJobType,
	DeliverySinkOptions,
	OwnerConversationBinding,
	PublishSettledOptions,
	ResultClaim,
	ResultClaimant,
	ResultClaimHolder,
	ResultInspection,
	ResultViewer,
	RetireRegistrationsOptions,
} from "../../async/job-manager";
import { DELIVERY_REFUSED, reportUndeliveredOwnerResult, sinkTakesJob } from "../../async/job-manager";
import { logger } from "@oh-my-pi/pi-utils";
import type { JobTextSource, JobWidgetInputs, JobWidgetRegistry } from "../../job-widgets/types";
import type { RemoteObject } from "../rpc";
import {
	type AsyncJobManagerProtocol,
	type AsyncJobWire,
	fromWireSignal,
	type ResultClaimWire,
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
	/** Main's {@link AsyncJobWire.registration} of the row this worker registered. */
	readonly registration: string;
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

/**
 * Worker-side job row: a projection of main's row plus local stand-ins for its live fields. It carries no settled
 * result, as main's row does not: a worker's route takes one through `claimResult` or `inspectResult` on main.
 */
export class RemoteAsyncJob implements AsyncJob {
	readonly id: string;
	readonly registration?: string;
	readonly type: AsyncJobType;
	readonly status: AsyncJob["status"];
	readonly startTime: number;
	readonly endTime?: number;
	readonly label: string;
	readonly intent?: string;
	readonly progressText?: string;
	readonly latestDetails?: AsyncJobDetails;
	readonly ownerId?: string;
	readonly agentId?: string;
	readonly agentInstanceId?: string;
	readonly ownerInstanceId?: string;
	readonly ownerConversation?: AsyncJob["ownerConversation"];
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
		this.registration = wire.registration;
		this.type = wire.type;
		this.status = wire.status;
		this.startTime = wire.startTime;
		this.endTime = wire.endTime;
		this.label = wire.label;
		this.intent = wire.intent;
		this.progressText = wire.progressText;
		this.latestDetails = wire.latestDetails;
		this.ownerId = wire.ownerId;
		this.agentId = wire.agentId;
		this.agentInstanceId = wire.agentInstanceId;
		this.ownerInstanceId = wire.ownerInstanceId;
		this.ownerConversation = wire.ownerConversation;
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
		return this.#manager.whenSettled(this.id);
	}

	/** Local controller aborted when main aborts the job. */
	get abortController(): AbortController {
		return this.#manager.controllerFor(this.id);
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

/** Worker-side root job manager; see the module doc. */
export class RemoteAsyncJobManager implements AsyncJobManagerApi {
	readonly #remote: Remote;
	readonly #local = new Map<string, LocalJob>();
	/** Retention timers of settled jobs' local inputs, by id; each captures only its id. */
	readonly #expiry = new Map<string, NodeJS.Timeout>();
	/** Main discarded the row of a released foreground job: its inputs go, if they are still that registration's. */
	readonly #discarded = (jobId: string, registration: string): void => {
		if (this.#local.get(jobId)?.registration === registration) this.#dropLocal(jobId);
	};
	readonly #settled = new Map<string, Promise<void>>();
	readonly #controllers = new Map<string, AbortController>();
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
			messageFailureOwners: options?.messageFailureOwners,
			agentId: options?.agentId,
			agentInstanceId: options?.agentInstanceId,
			ownerInstanceId: options?.ownerInstanceId,
			ownerConversation: options?.ownerConversation,
			onProgress: options?.onProgress,
			queued: options?.queued,
			foreground: options?.foreground,
			intent: options?.intent,
			feed: feed?.wire(),
			onDiscard: inputs ? this.#discarded : undefined,
		};
		const { id, registration } = this.#remote.callSync("register", type, label, wired, wireOptions);
		// A reused id (a released foreground job's, an evicted job's) drops what the earlier job left here.
		this.#dropLocal(id);
		if (inputs && registration !== undefined) this.#local.set(id, { inputs, registration });
		return id;
	}

	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: PublishSettledOptions,
	): string {
		const id = this.#remote.callSync("publishCompleted", type, label, result, options);
		// A reused id drops what the earlier job left here; a published row has no live inputs.
		this.#dropLocal(id);
		return id;
	}

	cancel(id: string, filter?: AsyncJobCancelFilter, reason?: unknown): boolean {
		return this.#remote.callSync("cancel", id, filter, toWireReason(reason));
	}

	getJob(id: string): AsyncJob | undefined {
		const wire = this.#remote.callSync("getJob", id);
		if (!wire) {
			this.#dropLocal(id);
			return undefined;
		}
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
		return this.#remote.callSync("getDeliveryState", filter);
	}

	hasPendingDeliveries(filter?: AsyncJobFilter): boolean {
		return this.#remote.callSync("hasPendingDeliveries", filter);
	}

	watchJobs(jobIds: string[]): number {
		return this.#remote.callSync("watchJobs", jobIds);
	}

	unwatchJobs(jobIds: string[]): number {
		return this.#remote.callSync("unwatchJobs", jobIds);
	}

	acknowledgeDeliveries(jobIds: string[]): number {
		return this.#remote.callSync("acknowledgeDeliveries", jobIds);
	}

	consumeJobResults(jobIds: string[]): number {
		return this.#remote.callSync("consumeJobResults", jobIds);
	}

	isJobResultConsumed(jobId: string): boolean {
		return this.#remote.callSync("isJobResultConsumed", jobId);
	}

	/**
	 * Taken on main, which holds the row and every claim, by one synchronous call. Whether the claimant's branch
	 * still holds the asking turn is read here, on the claimant's own thread, where its branch is, and sent with
	 * the call: the thread does nothing else until main answers, so that read and main's compare-and-set act as
	 * one step, and main — which knows a lost report's result is open to any conversation of the owner's name —
	 * decides as it does for a claimant of its own.
	 */
	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim {
		const wire: ResultClaimWire = this.#remote.callSync("claimResult", ref, {
			route: claimant.route,
			instanceId: claimant.instanceId,
			holdsAsk: this.#holdsAsk(ref, claimant.holdsEntry),
			...(claimant.holder !== undefined ? { holder: claimant.holder } : {}),
		});
		if (!wire.won) return wire;
		const settled: AsyncJobResultRef = { id: ref.id, registration: wire.registration };
		return {
			won: true,
			payload: wire.payload,
			settle: delivered => this.settleResultClaim(settled, delivered),
			// Main's custody of a report's claim: given to main's bus with each copy, it crosses back as that function.
			...(wire.fate ? { rowThreadFate: wire.fate } : {}),
		};
	}

	settleResultClaim(ref: AsyncJobResultRef, delivered: boolean): void {
		this.#remote.callSync("settleResultClaim", ref, delivered);
	}

	/** Main's manager holds every withdrawal; nothing waits on the answer. */
	ownerReached(ownerId: string): void {
		this.#remote.notify("ownerReached", ownerId);
	}

	/** Whether the branch of this thread still holds one of the asks the row names; read here, decided on main. */
	#holdsAsk(ref: AsyncJobResultRef, holdsEntry: ((entryId: string) => boolean) | undefined): boolean {
		// With no entry test, every ask of the row counts as the caller's (`holdsAnAsk` of irc/owner-report), so no entry is read:
		// a report's claim and a sink's view ask nothing of the owner's conversation, and this thread makes no call
		// over the wire for them.
		if (!holdsEntry) return true;
		// The entries of the registration the result belongs to, which main resolves the same way, and not the ones
		// of whichever row holds the id here: a later job takes a freed id, and its ask is not this result's.
		const entries = this.#remote.callSync("resultAskingEntries", ref);
		return entries.length === 0 || entries.some(entryId => holdsEntry(entryId) !== false);
	}

	/** Read on main, as {@link claimResult} is; the asking turn is read here, on the viewer's thread. */
	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection {
		return this.#remote.callSync("inspectResult", ref, {
			instanceId: viewer.instanceId,
			holdsAsk: this.#holdsAsk(ref, viewer.holdsEntry),
		});
	}

	/** Read on main, as {@link inspectResult} is; the asking turn is read here, on the viewer's thread. */
	resultIsOpenTo(ref: AsyncJobResultRef, viewer: ResultViewer): boolean {
		return this.#remote.callSync("resultIsOpenTo", ref, {
			instanceId: viewer.instanceId,
			holdsAsk: this.#holdsAsk(ref, viewer.holdsEntry),
		});
	}

	resultAskingEntries(ref: AsyncJobResultRef): string[] {
		return this.#remote.callSync("resultAskingEntries", ref);
	}

	resultClaimHolder(jobId: string, registration?: string): ResultClaimHolder | undefined {
		return this.#remote.callSync("resultClaimHolder", jobId, registration);
	}

	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void {
		this.#remote.callSync("cancelAll", filter, toWireReason(reason));
	}

	getOwnedRegistrations(ownerId: string): AsyncJobRegistrationRef[] {
		return this.#remote.callSync("getOwnedRegistrations", ownerId);
	}

	retireRegistrations(
		refs: readonly AsyncJobRegistrationRef[],
		ownerId: string,
		reason?: unknown,
		options?: RetireRegistrationsOptions,
	): void {
		this.#remote.callSync("retireRegistrations", refs, ownerId, toWireReason(reason), options);
	}

	/** Asked on main, which holds every retirement; a worker session asks it while a delivery is on its way in. */
	isRegistrationRetired(registration: string | undefined): boolean {
		return this.#remote.callSync("isRegistrationRetired", registration);
	}

	evictCompletedJobs(filter?: AsyncJobFilter): number {
		return this.#remote.callSync("evictCompletedJobs", filter);
	}

	waitForAll(): Promise<void> {
		return this.#remote.call("waitForAll");
	}

	registerDeliverySink(ownerId: string, sink: AsyncJobDeliverySink, options?: DeliverySinkOptions): () => void {
		return localUnsubscribe(
			this.#remote.callSync(
				"registerDeliverySink",
				ownerId,
				async (jobId, text, job) => {
					const row = job ? this.#row(job) : undefined;
					// The conversation check runs here, on the sink's own thread, where its conversation is known: a
					// job bound to an owner instance goes to that instance only, while its branch holds the turn that
					// asked (`sinkTakesJob` in the job manager). A message's failure notice it refuses goes back to
					// main, which hands it on to the next owner captured with it. Any other result it refuses goes to
					// the owner's name by IRC, marked, from this thread, as the job manager sends one it refuses
					// itself: the report takes the result's claim on main's row first (`claimResult`, one synchronous
					// call), so no other route hands it over meanwhile. Main neither counts the result delivered nor
					// sends it again. A message's notice waits out a transition of that conversation that can still
					// roll back, as main's manager does for a sink it checks itself: its commit leaves the notice to
					// the next owner, its rollback keeps it here.
					if (row?.type === "message") await options?.transitionEnd?.();
					if (row && !sinkTakesJob(row, options)) {
						logger.warn("Async job delivery refused: the owner's name holds another conversation", {
							jobId,
							ownerId,
						});
						if (row.type !== "message") {
							reportUndeliveredOwnerResult({ ...row, ownerId: row.ownerId ?? ownerId }, this);
						}
						return DELIVERY_REFUSED;
					}
					return sink(jobId, text, row);
				},
				// Main hands a job bound to an instance only to a sink that names one.
				options?.instanceId !== undefined,
			),
		);
	}

	/**
	 * On main, which holds the job's row and deliveries; a delivery's instance check here (above) reads the row main
	 * hands over, so it follows the binding too.
	 */
	rebindOwnerConversation(ref: AsyncJobRegistrationRef, binding: OwnerConversationBinding): boolean {
		return this.#remote.callSync("rebindOwnerConversation", ref, binding);
	}

	waitForOwnerJobs(ownerId: string, options?: { timeoutMs?: number; excludeSuppressed?: boolean }): Promise<boolean> {
		return this.#remote.call("waitForOwnerJobs", ownerId, options);
	}

	cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number, reason: unknown): Promise<AsyncJobReapResult> {
		return this.#remote.call("cancelAndReapOwnerJobs", ownerId, deadlineAt, toWireReason(reason));
	}

	drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean> {
		return this.#remote.call("drainDeliveries", options);
	}

	isDeliverySuppressed(jobId: string, registration?: string): boolean {
		return this.#remote.callSync("isDeliverySuppressed", jobId, registration);
	}

	isDeliveryPending(jobId: string): boolean {
		return this.#remote.callSync("isDeliveryPending", jobId);
	}

	isDeliverySuperseded(jobId: string): boolean {
		return this.#remote.callSync("isDeliverySuperseded", jobId);
	}

	/** One main `whenSettled` call per job id while it is pending; resolves (never rejects) on settle or link loss. */
	whenSettled(jobId: string): Promise<void> {
		let settled = this.#settled.get(jobId);
		if (!settled) {
			settled = this.#remote.call("whenSettled", jobId).then(
				() => {
					this.#settled.delete(jobId);
				},
				() => {
					this.#settled.delete(jobId);
				},
			);
			this.#settled.set(jobId, settled);
		}
		return settled;
	}

	/** Local controller for `jobId`, aborted with main's (unmapped) reason; one per job while it runs. */
	controllerFor(jobId: string): AbortController {
		const existing = this.#controllers.get(jobId);
		if (existing) return existing;
		const controller = new AbortController();
		const signal = this.#remote.callSync("signal", jobId);
		if (!signal) return controller;
		const local = fromWireSignal(signal);
		if (local.aborted) {
			controller.abort(local.reason);
			return controller;
		}
		this.#controllers.set(jobId, controller);
		local.addEventListener("abort", () => controller.abort(local.reason), { once: true });
		void this.whenSettled(jobId).then(() => {
			if (this.#controllers.get(jobId) === controller) this.#controllers.delete(jobId);
		});
		return controller;
	}

	/** Forward a row's `retainedArtifactsCleanup` assignment to main. */
	setRetainedArtifactsCleanup(jobId: string, cleanup: (() => Promise<void>) | undefined): void {
		this.#remote.notify("setRetainedArtifactsCleanup", jobId, cleanup);
	}

	/** A row of `wire`, with this worker's live inputs only when it is the row their registration made. */
	#row(wire: AsyncJobWire): RemoteAsyncJob {
		let local = this.#local.get(wire.id);
		if (local && local.registration !== wire.registration) {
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
