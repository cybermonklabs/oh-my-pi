import { randomUUID } from "node:crypto";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { PipeStreams } from "@oh-my-pi/pi-natives";
import { isRecord, logger, Snowflake } from "@oh-my-pi/pi-utils";
import type { StructuredSubagentOutput } from "@oh-my-pi/pi-tui/tools/task";
import type { EvalHeldAgentResult } from "@oh-my-pi/pi-tui/tools/eval";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import type { OutputMeta } from "@oh-my-pi/pi-tui/tools/output-meta";
import { IrcBus, type KeptMessageFate } from "../irc/bus";
import {
	askingEntries,
	holdsAnAsk,
	type LostNoticeSend,
	lostOwnerResultsWithdrawnBody,
	type OwnerConversation,
	sendLostOwnerReportNotice,
	sendUnconfirmedOwnerReport,
	type WithdrawnResult,
	warnOfUntoldLosses,
} from "../irc/owner-report";
import type { JobWidgetInputs, JobWidgetRegistry } from "../job-widgets/types";

const DELIVERY_RETRY_BASE_MS = 500;
const DELIVERY_RETRY_MAX_MS = 30_000;
const DELIVERY_RETRY_JITTER_MS = 200;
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
 * How many results the promises of lost reports hold here at once ({@link AsyncJobManager.#holdLostResult}). It is
 * the bus's own mailbox cap less the one slot this manager's withdrawal notice takes in an owner's mailbox: an owner
 * has one such notice of this manager's at a time, whatever children its jobs came from ({@link
 * AsyncJobManager.#withdraw}). So a full mailbox never drops a promise or a withdrawal of this manager's own making,
 * and an owner whose notices wait elsewhere — for a session to admit them, or in the send itself — costs no more than
 * the same.
 */
const HELD_RESULT_BUDGET = 99;
/**
 * How many times an owner's withdrawal notice is sent again after a mailbox dropped it unread ({@link
 * AsyncJobManager.#withdraw}). After the last try the person sees a warning that names each job, and the jobs stay
 * in the owner's record: the next time the owner takes anything of this manager's, or the next withdrawal, names
 * them again. No result of a lost report ends up neither readable nor named with nobody told.
 */
const WITHDRAWAL_RESENDS = 3;
/** One result an owner's withdrawal names ({@link AsyncJobManager.#withdraw}): the row's names, never the row. */
interface WithdrawnEntry {
	jobId: string;
	registration: string | undefined;
	agentId: string;
	conversation?: OwnerConversation;
}
/**
 * A withdrawn result as the owner's record holds it: `ready` once every promise of it this manager sent is with the
 * owner or nowhere (each send's `done`), so no notice names the loss before the promise it withdraws has landed.
 */
interface HeldWithdrawal extends WithdrawnEntry {
	ready: boolean;
}
/** The key of a withdrawn result: its registration, so a later row under a reused id is another result. */
function withdrawnKey(entry: WithdrawnEntry): string {
	return entry.registration ?? `\u0000${entry.jobId}`;
}
/** What one manager has withdrawn from one owner, and the one notice that says it ({@link AsyncJobManager.#withdraw}). */
interface WithdrawalRecord {
	ownerId: string;
	/** The withdrawn results, each under its own registration ({@link withdrawnKey}). */
	results: Map<string, HeldWithdrawal>;
	/** The notice the owner has now, so the next withdrawal takes back that one and nothing else. */
	messageId?: string;
	/** What that notice says: a withdrawal that would say the same leaves it where it is. */
	said?: string;
	/** The sends of this notice a mailbox dropped unread, up to {@link WITHDRAWAL_RESENDS}. */
	tries: number;
	/** Every send was dropped and the person warned: the next delivery that reaches the owner sends it again. */
	untold?: boolean;
	/** The last send of the notice, which the next one waits for. */
	sending?: Promise<void>;
}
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

/**
 * Job-body end of a run that something other than the job's owner cancelled: its user's stop, or a stop of the
 * run's own recovery. The job settles as cancelled and its owner gets the message, as it gets a failure; a cancel
 * the owner made itself ({@link AsyncJobManager.cancel}) delivers nothing.
 */
export class AsyncJobCancelledError extends AsyncJobError {
	constructor(message: string, structured?: StructuredSubagentOutput) {
		super(message, structured);
		this.name = "AsyncJobCancelledError";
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

/**
 * One job's row. A settled job's result (its text, its error and its structured output) is not on the row: the
 * manager holds it beside the row ({@link rowResults}) and hands it out only as the payload of
 * {@link AsyncJobManagerApi.claimResult} or `inspectResult`. A copy, a spread or a serialization of a row carries none
 * of it, and no key of the row reads it (test/async-job-result-payload.types.ts).
 */
export interface AsyncJob {
	id: string;
	/**
	 * This registration's own identity, minted by {@link AsyncJobManagerApi.register} and
	 * {@link AsyncJobManagerApi.publishCompleted}. A later job may take {@link id} once this row is
	 * evicted; no other row or delivery ever carries this value, so it names this row and its result
	 * alone ({@link AsyncJobManagerApi.retireRegistrations}). Set on every row the manager makes; a
	 * sink receives it on the job it is given, a delivery of an evicted row included.
	 */
	registration?: string;
	type: AsyncJobType;
	status: "running" | "completed" | "failed" | "cancelled";
	/**
	 * The job's own run ended it as cancelled ({@link AsyncJobCancelledError}), rather than its owner asking for the
	 * cancellation ({@link AsyncJobManager.cancel}). Its owner is owed the notice, as it is owed a failure's.
	 */
	cancelledByRun?: boolean;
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
	 * Session-instance id of the owner conversation this job's result is for (`session/session-instance.ts`):
	 * only a delivery sink registered with that instance takes it ({@link DeliverySinkOptions.instanceId}), never
	 * a newer holder of the owner's name. Unset, the owner's name decides. A message job's failure notice handed to
	 * one of its failure owners goes by that owner's name: the binding is the sender's name's.
	 */
	ownerInstanceId?: string;
	/**
	 * The owner conversation {@link ownerInstanceId} names, as the job's registrant read it when it bound the job:
	 * what the owner is told the result was for when the result cannot reach that conversation.
	 */
	ownerConversation?: OwnerConversation;
	/**
	 * Registry id of the subagent this job runs (task/tan/vibe jobs). Lets
	 * job-view code link a job row to its AgentRegistry ref even when the job
	 * id differs from the agent id (vibe turn jobs, tan clones).
	 */
	agentId?: string;
	/**
	 * Session-instance id the launch this job runs minted for its agent before the agent's session exists
	 * (`session/session-instance.ts`): its session starts with it, so a message held for the launch while it
	 * waits for a slot reaches that session and no later agent of the same id.
	 */
	agentInstanceId?: string;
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

/**
 * What a delivery sink returns when it did not take the result because the conversation it delivers into is not the
 * one the result is for (a worker's sink checks that on its own thread, where its conversation is known). For a
 * result that is no message, that sink has sent it to the owner's name by IRC, marked
 * ({@link reportUndeliveredOwnerResult}), under the result's claim, as the job manager sends a result it refuses
 * itself. The job manager neither counts it delivered nor tries the sink again. A message's failure notice it
 * refuses goes on to the next owner captured with it. A session's sink also refuses a message's notice it did not
 * put in its transcript because the session closed, or began another conversation, first; a claim its injection
 * took on the notice goes back with the refusal.
 */
export const DELIVERY_REFUSED = "refused";

/**
 * What a delivery sink returns when it put nothing in its conversation because the result's push was suppressed when
 * it looked ({@link AsyncJobManagerApi.isDeliverySuppressed}): acknowledged, silent, or watched by a live `wait`. The
 * job manager counts no delivery for a push a watch alone suppressed: the result stays owed until the wait takes it,
 * or the watch ends and the push goes again ({@link AsyncJobManagerApi.unwatchJobs}). An acknowledged push was taken
 * by whoever acknowledged it.
 */
export const DELIVERY_WITHHELD = "withheld";

/**
 * What a delivery sink returns: nothing once it took the result, {@link DELIVERY_REFUSED}, or
 * {@link DELIVERY_WITHHELD}.
 */
export type AsyncJobDeliveryOutcome = void | typeof DELIVERY_REFUSED | typeof DELIVERY_WITHHELD;

/** Delivery callback for a settled job's result text. */
export type AsyncJobDeliverySink = (
	jobId: string,
	text: string,
	job?: AsyncJob,
) => AsyncJobDeliveryOutcome | Promise<AsyncJobDeliveryOutcome>;

/** How a delivery sink names the conversation it delivers into; see {@link AsyncJobManagerApi.registerDeliverySink}. */
export interface DeliverySinkOptions {
	/** The session-instance id of the conversation the sink delivers into now (read at each delivery). */
	instanceId?: () => string | undefined;
	/**
	 * The sink reads the conversation it delivers into itself, on its own thread (a worker's sink, whose session
	 * this thread cannot read): it takes a job bound to an owner instance here, and returns {@link DELIVERY_REFUSED}
	 * there for one bound to another instance.
	 */
	instanceCheckedBySink?: true;
	/**
	 * Whether that conversation still holds the turn that asked at entry `entryId` ({@link OwnerConversation.entryId}):
	 * false once a leaf move left that turn off its branch, and its asker with it. Read at each delivery.
	 */
	holdsEntry?: (entryId: string) => boolean;
	/**
	 * While that conversation is in a transition to another one that can still roll back (a switch before its
	 * commit): a promise that settles once the transition ends, by its commit or its rollback; otherwise undefined.
	 * A message's notice bound to that conversation has neither stayed nor left meanwhile: the manager waits for the
	 * end before it hands the notice to this sink or to the next owner, and a sink that checks the conversation on its
	 * own thread waits for it before it checks.
	 */
	transitionEnd?: () => Promise<void> | undefined;
}

/** Options of an already-settled job's delivery (`publishCompleted`). */
export interface PublishSettledOptions {
	id?: string;
	ownerId?: string;
	/** See {@link AsyncJob.ownerInstanceId}. */
	ownerInstanceId?: string;
	/** See {@link AsyncJob.ownerConversation}. */
	ownerConversation?: OwnerConversation;
	agentId?: string;
}

/**
 * The owner conversation a job's result is for ({@link AsyncJob.ownerInstanceId}, {@link AsyncJob.ownerConversation}),
 * as {@link AsyncJobManagerApi.rebindOwnerConversation} sets it.
 */
export interface OwnerConversationBinding {
	ownerInstanceId: string;
	ownerConversation?: OwnerConversation;
}

/**
 * The {@link AsyncJob.ownerInstanceId} of a job whose owner had no conversation when the job was bound (its name
 * held no record): only a sink that names no conversation takes it, never a session that takes the name later.
 */
export const NO_OWNER_CONVERSATION = "no-owner-conversation";

/**
 * Whether a sink that delivers into the conversation `sink` names may take `job`: a job bound to an owner instance
 * goes to that instance only, and, when its binding names the entries the conversation asked at, only while that
 * conversation still holds a turn that asked at one of them ({@link holdsAnAsk}). A sink that names no instance never
 * takes a job bound to one; a job bound to no conversation ({@link NO_OWNER_CONVERSATION}) goes only to such a sink.
 * A sink that checks the conversation itself takes it here, and refuses it on its own thread
 * ({@link DeliverySinkOptions.instanceCheckedBySink}).
 */
export function sinkTakesJob(
	job: Pick<AsyncJob, "ownerInstanceId" | "ownerConversation"> | undefined,
	sink: DeliverySinkOptions | undefined,
): boolean {
	if (job?.ownerInstanceId === undefined || sink?.instanceCheckedBySink) return true;
	if (sink?.instanceId === undefined) return job.ownerInstanceId === NO_OWNER_CONVERSATION;
	if (sink.instanceId() !== job.ownerInstanceId) return false;
	return holdsAnAsk(job.ownerConversation, sink.holdsEntry);
}

/** The routes that hand a settled job's result to its owner; see {@link AsyncJobManagerApi.claimResult}. */
export type ResultClaimRoute = "snapshot" | "delivery" | "report";

/**
 * Who holds a settled job's result claim: a foreground snapshot recovered it (`wait`, a kill, an eval cell's
 * `wait()`), a sink's delivery put it in the conversation, or the marked owner report is on its way (`reporting`)
 * or arrived (`reported`).
 */
export type ResultClaimHolder = "recovered" | "delivered" | "reporting" | "reported";

/**
 * Who asks for a settled job's result, and for which conversation. `instanceId` and `holdsEntry` name the
 * conversation the route hands the result to: a job bound to another session instance ({@link AsyncJob.ownerInstanceId})
 * is not its, and neither is one whose asking entry ({@link OwnerConversation.entryId}) that conversation no longer holds
 * on its branch. Undefined: the route names no conversation (every binding is its), or cannot place the entry (held).
 * The report route carries the job's own binding (the report says which conversation it is for), so it checks neither.
 */
export interface ResultClaimant {
	route: ResultClaimRoute;
	instanceId: string | undefined;
	holdsEntry: ((entryId: string) => boolean) | undefined;
	/**
	 * A route that keeps what it claimed and may read it again (an eval cell's handle, a vibe session's turn): a claim
	 * of the same holder returns the payload again. No other route gets it.
	 */
	holder?: string;
}

/** A settled job's result, as only {@link AsyncJobManagerApi.claimResult} and `inspectResult` return it. */
export interface JobResultPayload {
	/** The completed job's result. */
	text?: string;
	/** The failed or cancelled job's error. */
	error?: string;
	structured?: StructuredSubagentOutput;
	meta?: OutputMeta;
}

/** Why a claim or an inspection returned no payload. */
export type ResultRefusal =
	/** No row of the registration is left: evicted, retired, or the id holds a later job. */
	| "gone"
	| "running"
	/** The row holds no result (an owner's cancel). */
	| "empty"
	/** Bound to another conversation of the owner's name. */
	| "moved"
	/** The conversation moved its leaf back past the turn that asked. */
	| "left"
	| ResultClaimHolder;

/**
 * The outcome of {@link AsyncJobManagerApi.claimResult}: the payload for the one route that won the claim, else why
 * none. A report's claim is held while its message is on its way: `settle(true)` once it arrived, `settle(false)` to
 * hand it back, so the next route may take it.
 */
export type ResultClaim =
	| {
			won: true;
			payload: JobResultPayload;
			settle(delivered: boolean): void;
			/**
			 * A report claim's {@link ReportCustody.fate}, a function of the thread that holds the job's row (main). A
			 * report gives it to the bus as the fate of a copy the bus keeps, so the claim settles where that copy is,
			 * also after the claimant's thread is gone; it crosses a worker link and back as that function. Only a
			 * report's claim carries one.
			 */
			rowThreadFate?: KeptMessageFate;
	  }
	| { won: false; reason: ResultRefusal };

/**
 * Why a report was lost: the bus dropped its kept copy unread, the thread that sent it ended first, or that thread
 * gave it up (it reached no one and sends no other copy).
 */
export type LostReportCause = "dropped unread" | "sender gone" | "sender gave up";

/**
 * Who a lost report's warning and notice name, read from the row as the report takes its claim: retention may take
 * the row before the report ends, and the owner is told either way ({@link ReportCustody}).
 */
interface LostReportTarget {
	jobId: string;
	agentId: string | undefined;
	ownerId: string | undefined;
	ownerConversation?: OwnerConversation;
}

/** The report custody each kept-copy fate belongs to, so the bus service on the row's thread finds it. */
const custodyOfFate = new WeakMap<KeptMessageFate, ReportCustody>();

/**
 * Where the copies of one report are, kept by the thread that holds the job's row (main) for the report's claim on
 * the job's result: on their way through that thread's bus, kept in a mailbox there, or with the thread that sends
 * the report (a subagent worker). The claim settles from each copy's end on that thread, also when the sending
 * thread is gone by then. A copy that reached the owner settles it as reported. One the bus dropped unread loses the
 * report, and so does the sending thread's end while no copy is on its way or kept: nothing can send another. The
 * manager then hands the claim back, lets any conversation of the owner's name take the result, logs a warning and
 * tells the owner. A failed copy the bus did not keep goes back to the sender, which sends it again or gives up.
 */
export class ReportCustody {
	/** Copies in this thread's bus: sends on their way ({@link sending}) and copies a mailbox kept. */
	#copies = 0;
	#senderGone = false;
	#ended = false;
	readonly #reached: () => void;
	readonly #lost: (cause: LostReportCause) => void;
	/** Run once the report ends, after its outcome: the row's thread drops what it kept for the report. */
	readonly #endListeners = new Set<() => void>();

	constructor(reached: () => void, lost: (cause: LostReportCause) => void) {
		this.#reached = reached;
		this.#lost = lost;
		custodyOfFate.set(this.fate, this);
	}

	/** The custody whose {@link fate} `fate` is, on the thread that made it; undefined for any other value. */
	static of(fate: unknown): ReportCustody | undefined {
		return typeof fate === "function" ? custodyOfFate.get(fate as KeptMessageFate) : undefined;
	}

	/** Whether the report reached the owner or was lost: no later copy may go. */
	get ended(): boolean {
		return this.#ended;
	}

	/** The fate of a copy the bus kept: a read took it (reached), or the bus dropped it unread (lost). */
	readonly fate: KeptMessageFate = read => {
		this.#copies = Math.max(0, this.#copies - 1);
		this.#end(read ? this.#reached : () => this.#lost("dropped unread"));
	};

	/** A copy from the sending thread starts on its way through this thread's bus. */
	sending(): void {
		this.#copies += 1;
	}

	/**
	 * The bus's receipt for a copy {@link sending} counted (undefined: the send threw). A kept copy stays counted until
	 * its {@link fate}; a delivered one reached the owner; a failed one goes back to the sender, and is lost when the
	 * sender is gone.
	 */
	received(receipt: Pick<IrcDeliveryReceipt, "outcome" | "kept"> | undefined): void {
		if (receipt?.kept) return;
		this.#copies = Math.max(0, this.#copies - 1);
		if (receipt && receipt.outcome !== "failed") this.#end(this.#reached);
		else if (this.#senderGone && this.#copies === 0) this.#end(() => this.#lost("sender gone"));
	}

	/** The sending thread ended: it sends no other copy, and with none in this thread's bus the report is lost. */
	senderGone(): void {
		this.#senderGone = true;
		if (this.#copies === 0) this.#end(() => this.#lost("sender gone"));
	}

	/**
	 * The report reached the owner, as the thread that sent it read from its send. The report ends here, so what
	 * the row's thread kept for it goes and its cleanup runs once, as it does for a copy the bus saw reach a read.
	 */
	delivered(): void {
		this.#end(this.#reached);
	}

	/**
	 * The sending thread gives the report up: its last copy reached no one and it sends no other, so the report is
	 * lost here, while that thread lives on. A report hands its claim back only then (`settleResultClaim`).
	 */
	senderGaveUp(): void {
		this.#senderGone = true;
		this.#end(() => this.#lost("sender gave up"));
	}

	/** Run `listener` once this report has ended, after the end's own outcome; at once when it already ended. */
	onEnded(listener: () => void): void {
		if (this.#ended) {
			listener();
			return;
		}
		this.#endListeners.add(listener);
	}

	#end(outcome: () => void): void {
		if (this.#ended) return;
		this.#ended = true;
		outcome();
		const listeners = [...this.#endListeners];
		this.#endListeners.clear();
		for (const listener of listeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("A report custody's end could not be read", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
}

/** The outcome of `inspectResult`: the payload for its conversation, without taking the claim, else why none. */
export type ResultInspection = { visible: true; payload: JobResultPayload } | { visible: false; reason: ResultRefusal };

/** The conversation that inspects a job (`proc://<id>`, the jobs sheet); see {@link ResultClaimant}. */
export type ResultViewer = Pick<ResultClaimant, "instanceId" | "holdsEntry">;

/** The report route's claimant: it carries the job's own binding, so it names no conversation of its own. */
const REPORT_CLAIMANT: ResultClaimant = { route: "report", instanceId: undefined, holdsEntry: undefined };

/**
 * Rows whose report was lost ({@link ReportCustody}). The report would have reached whoever holds the owner's name, so
 * its result is open to any conversation of that name: no `moved` or `left` refusal keeps it from the conversation
 * the owner told about it.
 */
const lostReportRows = new WeakSet<AsyncJob>();

/**
 * Why a conversation `viewer` names may not take or see `job`'s result: bound to another instance (`moved`), or its
 * asking entry is off that conversation's branch (`left`). Undefined when it may, and for a row whose report was lost.
 */
function conversationRefusal(job: AsyncJob, viewer: ResultViewer): "moved" | "left" | undefined {
	if (lostReportRows.has(job)) return undefined;
	if (
		viewer.instanceId !== undefined &&
		job.ownerInstanceId !== undefined &&
		job.ownerInstanceId !== viewer.instanceId
	) {
		return "moved";
	}
	return holdsAnAsk(job.ownerConversation, viewer.holdsEntry) ? undefined : "left";
}

/** A settled job's result as the manager holds it beside the row: its text, its error, its structured output. */
type RowResult = Pick<JobResultPayload, "text" | "error" | "structured">;

/**
 * Each row's settled result, held beside the row and never on it. Only this module reads it: {@link payloadOf} for a
 * claim or an inspection, `#resultRefusal` for whether a row holds a result at all, and `#enqueueDelivery` for the
 * text a delivery of the row carries. Keyed by the row object, so a copy of a row holds none of it, and a row nothing
 * keeps any more takes its result with it.
 */
const rowResults = new WeakMap<AsyncJob, RowResult>();

/** Record (part of) `job`'s settled result beside the row. */
function recordResult(job: AsyncJob, result: RowResult): void {
	rowResults.set(job, { ...rowResults.get(job), ...result });
}

/** The result `job` holds, as a claim or an inspection returns it. */
function payloadOf(job: AsyncJob): JobResultPayload {
	const result = rowResults.get(job);
	return {
		...(result?.text !== undefined ? { text: result.text } : {}),
		...(result?.error !== undefined ? { error: result.error } : {}),
		...(result?.structured ? { structured: result.structured } : {}),
		...(job.latestDetails?.meta ? { meta: job.latestDetails.meta } : {}),
	};
}

/**
 * A bound job's result that its owner conversation cannot take (another conversation holds the name, or none takes
 * deliveries for it): it goes to the owner's name by IRC, marked as a report for that conversation, instead of
 * staying only on the job row. An unbound result keeps the row alone, as before. A report the owner's session
 * refuses while it changes conversation goes again once that change ends (`sendUnconfirmedOwnerReport`); one that
 * still fails (the name is gone) is logged, and the job row keeps the result.
 *
 * The owner gets the result once: the report takes the result's claim in `manager` before it builds its message
 * ({@link AsyncJobManagerApi.claimResult}) and holds it while the message is on its way, so a `wait` or kill
 * meanwhile hands nothing over and says the report is on its way; a report whose result another route claimed first
 * is not sent. A report that fails for good hands the claim back. The text it sends is the claim's payload.
 */
export function reportUndeliveredOwnerResult(
	job: Pick<AsyncJob, "id" | "ownerId" | "ownerInstanceId" | "ownerConversation" | "agentId"> & {
		registration?: string | undefined;
	},
	manager: Pick<AsyncJobManagerApi, "claimResult">,
): void {
	if (job.ownerInstanceId === undefined || job.ownerId === undefined || job.agentId === undefined) return;
	const ref = { id: job.id, registration: job.registration };
	void sendUnconfirmedOwnerReport(
		job.agentId,
		job.ownerId,
		() => manager.claimResult(ref, REPORT_CLAIMANT),
		job.ownerConversation ? { conversation: job.ownerConversation } : {},
	);
}

export interface AsyncJobManagerOptions {
	/**
	 * Delivery sink for UNOWNED completions (jobs registered without an
	 * `ownerId`). Owned deliveries route exclusively through
	 * {@link AsyncJobManager.registerDeliverySink}; when the owner has no live
	 * sink they are dead-lettered (dropped with a warning; the job row keeps
	 * the result text until retention eviction) — never routed here, which
	 * would leak one agent's result into another session.
	 */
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

/**
 * An ancestor that may take a message's failure notice, with the session instance its name must still deliver into.
 * One recorded while it was changing conversation (`changing`) names no instance, and takes no notice.
 */
export interface MessageFailureOwner {
	readonly id: string;
	readonly instanceId?: string;
	readonly changing?: true;
}

interface MessageDeliveryOwner {
	ownerId: string;
	sink: AsyncJobDeliverySink;
	/** The conversation the owner's sink must still deliver into ({@link sinkTakesJob}). */
	instanceId?: string;
}

interface AsyncJobDelivery {
	jobId: string;
	/**
	 * The registration whose result this is ({@link AsyncJob.registration}), set from the row at
	 * completion and kept through retries: what the delivery does after its sink returns touches the
	 * row under {@link jobId} only while that row is still this registration's.
	 */
	registration: string | undefined;
	text: string;
	attempt: number;
	nextAttemptAt: number;
	lastError?: string;
	ownerId?: string;
	/**
	 * The job's {@link AsyncJob.ownerInstanceId}, taken when the delivery was queued: a retry after the job row
	 * was evicted still goes only to that owner instance.
	 */
	ownerInstanceId?: string;
	/** The job's {@link AsyncJob.ownerConversation}, taken with {@link ownerInstanceId}. */
	ownerConversation?: OwnerConversation;
	messageOwners?: readonly MessageDeliveryOwner[];
	promise?: Promise<void>;
	/**
	 * Job-body metadata a sink needs to render the delivered result,
	 * snapshotted at enqueue time. `#deliverDelivery` falls back to
	 * reconstructing an `AsyncJob`-shaped record from this when the live job
	 * row has already been evicted (retention elapsed while delivery kept
	 * retrying) or another registration took its id. It holds no result: the
	 * delivery carries its text, and a sink takes the result itself only as the
	 * payload of its claim.
	 */
	jobSnapshot: Pick<
		AsyncJob,
		| "type"
		| "status"
		| "startTime"
		| "endTime"
		| "label"
		| "intent"
		| "agentId"
		| "agentOutputPublished"
		| "latestDetails"
	>;
	/** Set when retention evicted the row of {@link registration} while this delivery was queued or in flight. */
	evicted?: EvictedResult;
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
	/** See {@link AsyncJob.ownerInstanceId}. */
	ownerInstanceId?: string;
	/** See {@link AsyncJob.ownerConversation}. */
	ownerConversation?: OwnerConversation;
	messageFailureOwners?: readonly MessageFailureOwner[];
	/** Registry id of the subagent this job runs; see {@link AsyncJob.agentId}. */
	agentId?: string;
	/** See {@link AsyncJob.agentInstanceId}. */
	agentInstanceId?: string;
	onProgress?: (text: string, details?: AsyncJobDetails) => void | Promise<void>;
	/** Register the job in queued state; see {@link AsyncJob.queued}. */
	queued?: boolean;
	/** Register the job as backing a foreground call; see {@link AsyncJob.foreground}. */
	foreground?: boolean;
	/** The process the job runs; see {@link AsyncJob.process}. */
	process?: AsyncJobProcess;
	/** See {@link AsyncJob.intent}. */
	intent?: string;
	/** See {@link AsyncJob.widgetInputs}. */
	widgetInputs?: JobWidgetInputs;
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

/**
 * The filter of {@link AsyncJobManagerApi.cancel}: {@link AsyncJobFilter}, and with `registration`, the job the caller
 * selected. The cancel then acts only while the row under the id is that registration, read in the same step as the
 * cancel, so a later job that took the id meanwhile is not touched.
 */
export interface AsyncJobCancelFilter extends AsyncJobFilter {
	registration?: string;
}

/** One job registration: the id it runs under and its own identity ({@link AsyncJob.registration}). */
export interface AsyncJobRegistrationRef {
	id: string;
	registration: string;
}

/** Options of {@link AsyncJobManagerApi.retireRegistrations}. */
export interface RetireRegistrationsOptions {
	/**
	 * Hand each message's failure notice among the refs that the owner still holds to the next owner captured with it,
	 * as a cancel for the owner does ({@link AsyncJobManagerApi.cancelAll}), and retire only the rest. A transition that
	 * leaves the owner's conversation with no such cancel passes it (a switch, which retires exactly the work it
	 * captured): a notice nobody took goes on, never with the conversation left.
	 */
	handOnNotices?: boolean;
}

/** A settled result's row: its id, and the registration that made it when the caller knows it. */
export interface AsyncJobResultRef {
	id: string;
	registration: string | undefined;
}

/** A taken claim ({@link AsyncJobManagerApi.claimResult}): who holds it, for which registration. */
interface HeldResultClaim {
	registration: string | undefined;
	holder: ResultClaimHolder;
	/** {@link ResultClaimant.holder} of the route that took it, which may read it again. */
	holderId?: string;
	/** A report's claim: where its report's copies are. */
	custody?: ReportCustody;
}

/**
 * A row retention evicted while a delivery of its registration was still queued or in flight: that delivery is then
 * the only carrier of the result. It keeps the row, the claim the row held and whether its push was acknowledged, so
 * {@link AsyncJobManagerApi.claimResult} and the stale checks of that registration read them here, never the marks of
 * the row's id, which a later job may hold. Dropped with the last delivery that carries it.
 */
interface EvictedResult {
	row: AsyncJob;
	claim: HeldResultClaim | undefined;
	acknowledged: boolean;
	/** When retention evicted the row: a failed attempt is retried for one more retention window from then. */
	evictedAt: number;
	/** The report still out when retention evicted the row, which keeps the result here until that report ends. */
	report?: ReportCustody;
}

/**
 * One loss notice's hold on the result it promises ({@link AsyncJobManager.#holdLostResult}). It ends once: with the
 * notice's own end (a read, a refusal no mailbox kept, a copy dropped unread, a cancel before it went to the bus),
 * with a read by the owner that has the row of another copy (every copy that already landed ends then), with the end
 * of the window that starts at that read while the copy is still on its way (it counts as dropped), or with every
 * hold of the row where the result itself goes. A notice whose hold already ended takes nothing from another notice's.
 */
interface LostNoticeHold {
	/** The owner the notice went to, recorded as it goes; unset while it is still here. A read counts only for it. */
	to?: string;
	/** Whether the copy is in a mailbox its owner reads from; until then it is on its way, queued or in admission. */
	landed?: boolean;
	/**
	 * Whether the owner that has the row read another copy while this one was on its way: the window that starts at
	 * that read bounds it ({@link AsyncJobManager.#dropCopiesOnTheirWay}).
	 */
	pastRead?: boolean;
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
		options: PublishSettledOptions,
	): string;
	/**
	 * Cancel one running job, aborting it with `reason`; a filter whose owner does not
	 * match, or whose `registration` is not the row's, reads as not-found.
	 */
	cancel(id: string, filter?: AsyncJobCancelFilter, reason?: unknown): boolean;
	getJob(id: string): AsyncJob | undefined;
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
	watchJobs(jobIds: string[]): number;
	/** Stop watching jobs, re-enqueueing skipped deliveries. */
	unwatchJobs(jobIds: string[]): number;
	acknowledgeDeliveries(jobIds: string[]): number;
	/**
	 * Take the claim on the settled result of `ref`'s registration for `claimant`'s route and return the result: one
	 * compare-and-set, so of every route that hands a settled result to its owner exactly one wins, and every other
	 * one gets no payload and the claim's holder as its reason. The routes: a foreground snapshot (`wait`, a kill, an
	 * eval cell's or a vibe `wait()`), a sink's delivery as the yield queue injects it, and the marked owner report
	 * before it builds its message. A snapshot or delivery bound for a conversation the job is not bound to (another
	 * session instance, or an asking entry off its branch; {@link ResultClaimant}) gets nothing and takes nothing. A
	 * snapshot that wins drops the result's queued push. A report holds the claim until it settles it
	 * ({@link settleResultClaim}); a delivery that took it and then failed hands it back when its attempt fails.
	 */
	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim;
	/** Settle a report's claim on `ref`'s result: delivered, it holds for good; else it is handed back. */
	settleResultClaim(ref: AsyncJobResultRef, delivered: boolean): void;
	/**
	 * Something reached `ownerId` that carries no claim of this manager's: a text-only report of a child's that the
	 * owner's session took or the owner read (`sendUnconfirmedOwnerReport`'s `reached`). Every other way the owner
	 * takes something of this manager's counts already: a claim taken by any route, a report or lost-report notice
	 * read. A withdrawal of lost results that every mailbox dropped goes to the owner again.
	 */
	ownerReached(ownerId: string): void;
	/**
	 * The settled result of `ref`'s registration for the conversation `viewer` names, without taking its claim:
	 * `proc://<id>` and the jobs sheet show it and leave its delivery as it was. Nothing for a conversation the job
	 * is not bound to, as for {@link claimResult}. Only those two inspectors call it (the `omp/job-result-claim` rule).
	 */
	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection;
	/**
	 * Who holds the claim on the result of the row under `jobId`; undefined while nobody does. With `registration`,
	 * of that registration's result only: a row of another registration under the id (a later job that took it) holds
	 * its own claim, and a result whose row retention evicted while its delivery was pending keeps its claim with
	 * that delivery.
	 */
	resultClaimHolder(jobId: string, registration?: string): ResultClaimHolder | undefined;
	/**
	 * The asking entries of the conversation `ref`'s own result is bound to, as `askingEntries` reads them: empty
	 * when the row asked for nothing, when no row or kept result carries that registration, and when it is retired.
	 * A thread that holds a caller's branch but not the row reads them to answer whether that branch still holds one
	 * of them ({@link ResultClaimant.holdsEntry}), for the registration the result belongs to and no other: a job id
	 * is reused once its row is gone, so the row under an id may be a later job's.
	 */
	resultAskingEntries(ref: AsyncJobResultRef): string[];
	/**
	 * Whether the conversation `viewer` names may take `ref`'s result, as {@link claimResult} decides it: false for
	 * one bound to another conversation of the owner's name, or asked for only by turns a leaf move took off that
	 * conversation's branch; true for one whose report was lost, which any conversation of that name may take. It
	 * hands over no result, so a caller that lists a settled job asks here before it claims by the job's identity.
	 */
	resultIsOpenTo(ref: AsyncJobResultRef, viewer: ResultViewer): boolean;
	/**
	 * Take the claim on settled results whose caller hands them over in its own output (a work pool's batches) as
	 * recovered by a foreground snapshot, dropping their queued pushes; returns how many it took.
	 */
	consumeJobResults(jobIds: string[]): number;
	/** True once a result's claim holds for good: delivered, recovered by a foreground snapshot, or reported by message. */
	isJobResultConsumed(jobId: string): boolean;
	/** Cancel running jobs (scoped by `filter`), aborting each with `reason`. */
	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void;
	/**
	 * The registrations `ownerId` holds now, each once: its rows (foreground-backed ones included),
	 * its queued deliveries and its in-flight deliveries. A delivery whose row retention already
	 * evicted is among them.
	 */
	getOwnedRegistrations(ownerId: string): AsyncJobRegistrationRef[];
	/**
	 * Retire exactly `refs` ({@link getOwnedRegistrations} of `ownerId`): mark every registration
	 * retired first, then, for each row that still has its ref's registration and `ownerId`, cancel it
	 * (aborting it with `reason`) while it runs, else evict it if its run has settled; and drop the queued
	 * deliveries of the retired registrations. No sink is called for a retired registration's result
	 * after this; a call already in progress (its receipt parked with the owner, which checks
	 * {@link isRegistrationRetired}) is never retried. A row or delivery of another registration under
	 * the same id is not touched. With `options.handOnNotices`, the message notices among `refs` go on
	 * first and are not retired ({@link RetireRegistrationsOptions}).
	 */
	retireRegistrations(
		refs: readonly AsyncJobRegistrationRef[],
		ownerId: string,
		reason?: unknown,
		options?: RetireRegistrationsOptions,
	): void;
	/**
	 * Whether {@link retireRegistrations} retired `registration`, for as long as a row or a queued or in-flight
	 * delivery still carries it (a parked receipt checks it then). Once none does, nothing can bring the
	 * registration back, and it is forgotten.
	 */
	isRegistrationRetired(registration: string | undefined): boolean;
	/** Evict settled jobs matching the filter now; returns how many. */
	evictCompletedJobs(filter?: AsyncJobFilter): number;
	waitForAll(): Promise<void>;
	/**
	 * Route completions of jobs owned by `ownerId` to `sink`; returns the unregister. With `options.instanceId`,
	 * a job bound to another owner instance ({@link AsyncJob.ownerInstanceId}) is not handed to it.
	 */
	registerDeliverySink(ownerId: string, sink: AsyncJobDeliverySink, options?: DeliverySinkOptions): () => void;
	/**
	 * Bind the job registration `ref` names to another conversation of its owner: its row (also one retention
	 * evicted while its result is held, which a lost report brings back), and each delivery of it (a queued retry
	 * included, also after its row was evicted). For a conversation that asked for the job's result after the job was
	 * bound to another one, or to none, and holds the owner's name now (a wake turn's consumed parent steer,
	 * `task/executor.ts`). An attempt already handed to a sink keeps that sink. False when no row or delivery of that
	 * registration is left.
	 */
	rebindOwnerConversation(ref: AsyncJobRegistrationRef, binding: OwnerConversationBinding): boolean;
	/** Wait until every job owned by `ownerId` settled; false when `timeoutMs` elapses first. */
	waitForOwnerJobs(ownerId: string, options?: { timeoutMs?: number; excludeSuppressed?: boolean }): Promise<boolean>;
	/** Cancel every job owned by `ownerId`, aborting each with `reason`, then wait until `deadlineAt`. */
	cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number, reason: unknown): Promise<AsyncJobReapResult>;
	drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean>;
	/**
	 * Whether the push of `jobId`'s result must not reach its owner: acknowledged, watched by a `wait`, or silent. With
	 * `registration`, of that registration's result only, as {@link resultClaimHolder} reads it; true when no row and no
	 * pending delivery carries that result any more.
	 */
	isDeliverySuppressed(jobId: string, registration?: string): boolean;
	/** True while a settled job's completion is queued or in flight — its push is on the way. */
	isDeliveryPending(jobId: string): boolean;
	/** True when a foreground snapshot consumed this job's result while its push was still queued. */
	isDeliverySuperseded(jobId: string): boolean;
}

/** The members of {@link AsyncJobManagerApi} that end jobs: cancel them, or retire their registrations. */
export type JobEnding = "cancel" | "cancelAll" | "cancelAndReapOwnerJobs" | "retireRegistrations";

/**
 * A job row as {@link AsyncJobManagerView} hands it out: the row without its `abortController`, the one field through
 * which a reader could end the job's run. It is a type of the same row object.
 */
export type AsyncJobView = Omit<AsyncJob, "abortController">;

/** The members of {@link AsyncJobManagerApi} that hand out job rows: the view returns them as {@link AsyncJobView}. */
type JobRows = "getJob" | "getRunningJobs" | "getRecentJobs" | "getAllJobs" | "registerDeliverySink";

/**
 * The job manager without the members that end jobs ({@link JobEnding}), and with each row it hands out typed as
 * {@link AsyncJobView}. It is a type of the same object, not a separate object: a holder of this type can read jobs,
 * register them and deliver their results, but cannot end one, either through the manager or through a row's
 * controller. The code that ends jobs holds the full {@link AsyncJobManagerApi}.
 */
export type AsyncJobManagerView = Omit<AsyncJobManagerApi, JobEnding | JobRows> & {
	getJob(id: string): AsyncJobView | undefined;
	getRunningJobs(filter?: AsyncJobFilter): AsyncJobView[];
	getRecentJobs(limit?: number, filter?: AsyncJobFilter): AsyncJobView[];
	getAllJobs(filter?: AsyncJobFilter): AsyncJobView[];
	registerDeliverySink(
		ownerId: string,
		sink: (
			jobId: string,
			text: string,
			job?: AsyncJobView,
		) => AsyncJobDeliveryOutcome | Promise<AsyncJobDeliveryOutcome>,
		options?: DeliverySinkOptions,
	): () => void;
};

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
	readonly #deliveries: AsyncJobDelivery[] = [];
	readonly #inFlightDeliveries: AsyncJobDelivery[] = [];
	readonly #suppressedDeliveries = new Set<string>();
	readonly #silentResults = new WeakSet<AsyncJob>();
	/**
	 * Settled jobs whose completion push a foreground snapshot superseded: the
	 * snapshot consumed the result, so the push it raced will not reach the owner
	 * even though it was queued or in flight when the snapshot read it. Kept apart
	 * from {@link #deliveries} so the delivery line can say "superseded" instead of
	 * promising a follow-up that cannot arrive (#16135 review).
	 */
	readonly #supersededDeliveries = new Set<string>();
	readonly #watchedJobs = new Set<string>();
	/**
	 * Evictions of settled rows a live `wait` watches, held until the watch ends, with the delay each takes then
	 * (`"now"` for one already due). A watched row is a delivery still pending, its push held for the wait, so neither
	 * retention nor {@link evictCompletedJobs} drops it under the wait: the wait's claim finds the row, not `gone`.
	 */
	readonly #evictionsAfterWatch = new Map<string, number | "now">();
	/**
	 * The claims taken on settled results, by job id ({@link AsyncJobManagerApi.claimResult}): one per row, dropped
	 * with the row or when a route hands it back.
	 */
	readonly #claims = new Map<string, HeldResultClaim>();
	/**
	 * Results whose row retention evicted while a report of them was still out, by registration: the report's end
	 * comes after that eviction, and reads the row, its claim and its retained artifacts here ({@link EvictedResult},
	 * {@link #reportEnded}). Held only while that report is out, which the bus bounds: a copy it keeps goes with the
	 * owner's next read, its park or kill, or the mailbox cap.
	 */
	readonly #openReportResults = new Map<string, EvictedResult>();
	/**
	 * The rows whose result a lost report's notice promised the owner, and the hold of each notice of theirs still
	 * waiting to be read ({@link #holdLostResult}, {@link LostNoticeHold}): each says `wait` takes the result, so no
	 * retention window removes it while one of them stands. The rows themselves, never their ids: a job id is reused
	 * once its row is gone, and a later job under the same id owns its own result. A notice stops waiting when a
	 * reader takes it, when no mailbox keeps it, or when a mailbox drops it unread; the hold also ends where the
	 * result itself goes — a claim takes it, the owner's conversation is retired, the row goes for another reason,
	 * or the manager is disposed. The cost is one held result per notice an owner has not read.
	 */
	readonly #heldLostResults = new Map<AsyncJob, Set<LostNoticeHold>>();
	/**
	 * The held rows whose own retention window ran out while the hold stood ({@link #scheduleEviction}): the last
	 * notice of such a row takes the result with it, since the window it would go back to is already over.
	 */
	readonly #endedHeldRetention = new Set<AsyncJob>();
	/** The rows whose promise a mailbox dropped unread: the owner is told where such a result goes. */
	readonly #unsaidPromises = new Set<AsyncJob>();
	/** The notices of each held row still on their way out, so a withdrawal never passes the promise it withdraws. */
	readonly #lostNoticeSends = new Map<AsyncJob, Set<LostNoticeSend>>();
	/** The hold of each loss notice still out: whom it went to ({@link LostNoticeHold.to}), for its withdrawal. */
	readonly #noticeHolds = new WeakMap<LostNoticeSend, LostNoticeHold>();
	/**
	 * The rows a copy of whose promise the bound dropped while it was still on its way ({@link #dropCopiesOnTheirWay}):
	 * that copy still lands, saying a `wait` takes the result, so where the row goes its owner is told, whatever read
	 * of another copy came between. Only a claim that takes the result, or a report the owner read, ends it.
	 */
	readonly #copiesPastWindow = new Set<AsyncJob>();
	/**
	 * What this manager has withdrawn from each owner, by owner: every job of every child, named together in that
	 * owner's one withdrawal notice ({@link #withdraw}).
	 */
	readonly #withdrawals = new Map<string, WithdrawalRecord>();
	readonly #evictionTimers = new Map<string, NodeJS.Timeout>();
	readonly #releasedForegroundJobs = new Set<string>();
	/** Who hears that a released foreground job's row was discarded; dropped with the row or its promotion. */
	readonly #discardListeners = new WeakMap<AsyncJob, () => void>();
	/**
	 * Registrations {@link retireRegistrations} retired that a row or a queued or in-flight delivery still
	 * carries; {@link #pruneRetired} forgets each once none does. Registrations are never minted twice, so a
	 * later job under the same id carries another one, and a forgotten one never comes back.
	 */
	readonly #retiredRegistrations = new Set<string>();
	#nextAutoId = 1;
	readonly #deliverySinks = new Map<string, AsyncJobDeliverySink>();
	/** The conversation each sink delivers into, or that it checks itself ({@link DeliverySinkOptions}). */
	readonly #sinkConversations = new WeakMap<AsyncJobDeliverySink, DeliverySinkOptions>();
	readonly #messageOwners = new WeakMap<AsyncJob, readonly MessageDeliveryOwner[]>();
	readonly #onJobComplete: AsyncJobManagerOptions["onJobComplete"];
	readonly #maxRunningJobsOption: AsyncJobManagerOptions["maxRunningJobs"];
	readonly #retentionMs: number;
	readonly #retainedArtifactsCleanupGraceMs: number;
	readonly #retainedArtifactsCleanupMaxWaitMs: number;
	readonly #consumedResultEvictionMs: number;
	#deliveryLoop: Promise<void> | undefined;
	#deliveryQueueChanged = Promise.withResolvers<void>();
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
		this.#onJobComplete = options.onJobComplete;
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
		// Queued jobs hold no execution slot yet — only count jobs that are
		// actually running so a large parked batch cannot starve registration.
		let activeCount = 0;
		for (const existing of this.#jobs.values()) {
			if (existing.status === "running" && !existing.queued) activeCount++;
		}
		const maxRunningJobs = this.#maxRunningJobs;
		// A running job may need a peer's reply before it can give up its slot.
		if (activeCount >= maxRunningJobs && (type !== "message" || options?.queued !== true)) {
			throw new Error(
				`Background job limit reached (${maxRunningJobs}). Wait for running jobs to finish or cancel one.`,
			);
		}

		const id = this.#claimJobId(options?.id);
		if (options?.foreground) this.#suppressedDeliveries.add(id);
		const abortController = new AbortController();
		const startTime = Date.now();

		const job: AsyncJob = {
			id,
			registration: Snowflake.next(),
			type,
			status: "running",
			startTime,
			label,
			...(options?.intent ? { intent: options.intent } : {}),
			abortController,
			promise: Promise.resolve(),
			ownerId: options?.ownerId,
			...(options?.ownerInstanceId ? { ownerInstanceId: options.ownerInstanceId } : {}),
			...(options?.ownerConversation ? { ownerConversation: options.ownerConversation } : {}),
			agentId: options?.agentId,
			...(options?.agentInstanceId ? { agentInstanceId: options.agentInstanceId } : {}),
			process: options?.process,
			widgetInputs: options?.widgetInputs,
			queued: options?.queued === true,
			...(options?.foreground ? { foreground: true } : {}),
		};
		if (type === "message" && options?.ownerId !== undefined) {
			const owners: MessageDeliveryOwner[] = [];
			const seen = new Set<string>();
			const sender = { id: options.ownerId, instanceId: options.ownerInstanceId };
			// An ancestor recorded while it was changing conversation names none the notice could be bound to.
			const ancestors = (options.messageFailureOwners ?? []).filter(owner => owner.instanceId !== undefined);
			for (const { id: ownerId, instanceId } of [sender, ...ancestors]) {
				if (seen.has(ownerId)) continue;
				seen.add(ownerId);
				const sink = this.#deliverySinks.get(ownerId);
				if (sink) owners.push({ ownerId, sink, ...(instanceId !== undefined ? { instanceId } : {}) });
			}
			this.#messageOwners.set(job, owners);
		}

		const reportProgress = async (text: string, details?: AsyncJobDetails): Promise<void> => {
			job.progressText = text;
			if (details) job.latestDetails = details;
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
		job.promise = (async () => {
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
				const text = typeof outcome === "string" ? outcome : outcome.text;
				const structured = typeof outcome === "string" ? undefined : outcome.structured;
				recordResult(job, { text, ...(structured ? { structured } : {}) });
				if (typeof outcome !== "string" && outcome.agentOutputPublished !== undefined) {
					job.agentOutputPublished = outcome.agentOutputPublished;
				}
				if (job.status !== "cancelled") {
					job.status = "completed";
					this.#recordAgentReply(job);
					if (typeof outcome !== "string" && outcome.silent) this.#silentResults.add(job);
					else this.#enqueueDelivery(job);
				}
			} catch (error) {
				job.endTime = Date.now();
				const errorText = error instanceof Error ? error.message : String(error);
				recordResult(job, {
					error: errorText,
					...(error instanceof AsyncJobError && error.structured ? { structured: error.structured } : {}),
				});
				if (job.status !== "cancelled") {
					const cancelledByRun = error instanceof AsyncJobCancelledError;
					job.status = cancelledByRun ? "cancelled" : "failed";
					if (cancelledByRun) job.cancelledByRun = true;
					this.#recordAgentReply(job);
					this.#enqueueDelivery(job);
				}
			}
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
		})();

		this.#jobs.set(id, job);
		this.#retellReusedId(job);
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
		options: PublishSettledOptions,
	): string {
		if (this.#disposed) throw new Error("Async job manager is disposed");
		const id = this.#claimJobId(options.id);
		const now = Date.now();
		const job: AsyncJob = {
			id,
			registration: Snowflake.next(),
			type,
			status: "completed",
			startTime: now,
			endTime: now,
			label,
			abortController: new AbortController(),
			promise: Promise.resolve(),
			ownerId: options.ownerId,
			...(options.ownerInstanceId ? { ownerInstanceId: options.ownerInstanceId } : {}),
			...(options.ownerConversation ? { ownerConversation: options.ownerConversation } : {}),
			agentId: options.agentId,
			agentOutputPublished: result.agentOutputPublished,
		};
		recordResult(job, { text: result.text, ...(result.structured ? { structured: result.structured } : {}) });
		this.#jobs.set(id, job);
		this.#retellReusedId(job);
		this.#recordAgentReply(job);
		if (result.silent) this.#silentResults.add(job);
		else this.#enqueueDelivery(job);
		this.#scheduleEviction(id);
		return id;
	}

	/**
	 * A settled job that runs a subagent carries that agent's outcome to the
	 * job's owner, which answers whatever the owner asked the agent before now:
	 * a reply `wait` must not keep reporting as owed.
	 */
	#recordAgentReply(job: AsyncJob): void {
		// The reply counts toward the owner instance the job's result was for, not every conversation of the name.
		if (job.agentId !== undefined && job.ownerId !== undefined) {
			IrcBus.recordReply(job.agentId, job.ownerId, job.ownerInstanceId);
		}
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
	 * so cross-agent cancellation is rejected at the manager level. A filter's
	 * `registration` is checked here too, in the same step as the abort: a row
	 * of another registration under the id is not the job the caller selected.
	 */
	cancel(id: string, filter?: AsyncJobCancelFilter, reason?: unknown): boolean {
		const job = this.#jobs.get(id);
		if (!job) return false;
		if (filter && job.ownerId !== filter.ownerId) return false;
		if (filter?.registration !== undefined && job.registration !== filter.registration) return false;
		if (job.status !== "running") return false;
		job.status = "cancelled";
		job.abortController.abort(reason);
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
		this.#releasedForegroundJobs.delete(jobId);
		this.#discardListeners.delete(job);
		this.#suppressedDeliveries.delete(jobId);
		if (job.status === "completed" || job.status === "failed") {
			this.#enqueueDelivery(job);
		}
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
		else this.#releasedForegroundJobs.add(jobId);
	}

	/**
	 * Call `listener` once the row of `job`, a foreground job, is discarded after
	 * {@link releaseForegroundJob}. A promotion or any other end of the row drops it unheard.
	 */
	onForegroundDiscard(job: AsyncJob, listener: () => void): void {
		if (job.foreground && this.#jobs.get(job.id) === job) this.#discardListeners.set(job, listener);
	}

	getDeliveryState(filter?: AsyncJobFilter): AsyncJobDeliveryState {
		const deliveries = this.#filterDeliveries(filter);
		const inFlightDeliveries = this.#filterInFlightDeliveries(filter);
		const nextRetryAt = deliveries.reduce<number | undefined>((next, delivery) => {
			if (next === undefined) return delivery.nextAttemptAt;
			return Math.min(next, delivery.nextAttemptAt);
		}, undefined);

		return {
			queued: deliveries.length + inFlightDeliveries.length,
			delivering: inFlightDeliveries.length > 0 || (this.#deliveryLoop !== undefined && deliveries.length > 0),
			nextRetryAt,
			pendingJobIds: deliveries.concat(inFlightDeliveries).map(delivery => delivery.jobId),
		};
	}

	hasPendingDeliveries(filter?: AsyncJobFilter): boolean {
		return this.getDeliveryState(filter).queued > 0;
	}

	watchJobs(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		for (const jobId of uniqueJobIds) {
			this.#watchedJobs.add(jobId);
		}
		this.#notifyDeliveryQueueChanged();
		return uniqueJobIds.length;
	}

	/**
	 * Stop watching jobs. Settled jobs whose delivery was skipped while watched and not consumed are re-enqueued, also
	 * one whose attempt a sink withheld for the watch ({@link DELIVERY_WITHHELD}): a completion, a failure, and a
	 * cancellation the job's own run reported ({@link AsyncJob.cancelledByRun}). A
	 * cancellation the owner asked for stays silent, as it does when nothing watched the job. An eviction the watch
	 * held runs then ({@link #evictionsAfterWatch}), after the re-enqueue, so a result the wait left keeps its delivery.
	 */
	unwatchJobs(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		let removed = 0;
		for (const jobId of uniqueJobIds) {
			if (!this.#watchedJobs.delete(jobId)) continue;
			removed += 1;
			const job = this.#jobs.get(jobId);
			const owed = job?.status === "completed" || job?.status === "failed" || job?.cancelledByRun === true;
			if (
				job &&
				owed &&
				!this.isDeliverySuppressed(jobId) &&
				!this.#claims.has(jobId) &&
				!this.#hasPendingDelivery(job)
			) {
				this.#enqueueDelivery(job);
			}
			const held = this.#evictionsAfterWatch.get(jobId);
			if (held === undefined) continue;
			this.#evictionsAfterWatch.delete(jobId);
			if (held === "now") this.#evictJob(jobId);
			else this.#scheduleEviction(jobId, held);
		}
		return removed;
	}

	/**
	 * Record that the caller took these jobs' results (a wait or a consume). Drops their queued deliveries. The
	 * acknowledgement outlives the row's eviction: the result an attempt in flight keeps then carries it
	 * ({@link EvictedResult}), so a sink that refuses that attempt hands it to no other owner (`#refuseDelivery`).
	 */
	acknowledgeDeliveries(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		for (const jobId of uniqueJobIds) {
			// The id's acknowledgement speaks for the row under it. With none, it speaks for the results its pending
			// deliveries still carry (a row retention evicted): a later job that takes the id has marks of its own.
			if (this.#jobs.has(jobId)) continue;
			for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
				if (delivery.jobId === jobId && delivery.evicted) delivery.evicted.acknowledged = true;
			}
		}
		return this.#suppressDeliveries(uniqueJobIds);
	}

	/**
	 * Suppress `jobIds` and drop their queued deliveries. Eviction takes this step alone, and it is no
	 * acknowledgement: the result an attempt in flight keeps once the row goes carries only the acknowledgement the
	 * row had before ({@link evictCompletedJobs}), so a notice nobody took still goes on along its route when a sink
	 * refuses it after the eviction.
	 */
	#suppressDeliveries(jobIds: readonly string[]): number {
		if (jobIds.length === 0) return 0;
		for (const jobId of jobIds) this.#suppressedDeliveries.add(jobId);

		const before = this.#deliveries.length;
		this.#deliveries.splice(
			0,
			this.#deliveries.length,
			...this.#deliveries.filter(delivery => !this.#isDeliveryDropped(delivery)),
		);
		this.#notifyDeliveryQueueChanged();
		return before - this.#deliveries.length;
	}

	/**
	 * Take the claim on settled results as recovered by a foreground snapshot whose caller hands them over in its own
	 * output, and drop their queued pushes; see {@link AsyncJobManagerApi.consumeJobResults}. The ids are
	 * acknowledged whatever their state, so a job still running never pushes either.
	 */
	consumeJobResults(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		// Record the superseded push BEFORE acknowledging: acknowledgement drops
		// the queued entry, so `isDeliveryPending` is false by the time the
		// per-job claim below runs, and the delivery line could no longer tell a
		// push this snapshot superseded from one that was never queued (#16135
		// review).
		for (const jobId of uniqueJobIds) {
			if (this.isDeliveryPending(jobId)) this.#supersededDeliveries.add(jobId);
		}
		this.acknowledgeDeliveries(uniqueJobIds);
		let consumed = 0;
		for (const jobId of uniqueJobIds) {
			const job = this.#jobs.get(jobId);
			if (job && this.#resultRefusal(job) === undefined && !this.#claims.has(jobId)) {
				this.#takeClaim(job, "recovered", undefined);
				consumed += 1;
			}
		}
		return consumed;
	}

	isJobResultConsumed(jobId: string): boolean {
		const held = this.#claims.get(jobId);
		return held !== undefined && held.holder !== "reporting";
	}

	/**
	 * Whether a claim that holds for good is on `job`'s own result: by its id while the row is live, else on the result
	 * a delivery kept when an eviction took the row ({@link #claimOf}). The claim a session's injection takes as it
	 * builds the message (`delivered`) holds for good only once the result is in the transcript, which its attempt
	 * learns when the sink returns: while an attempt of `job`'s own delivery is in flight, that claim is not yet held.
	 * A dispose then hands the notice on, and the attempt decides: a sink that took it keeps the claim, and one that
	 * refused it hands the claim back and sends the notice on along the new route.
	 */
	#isResultConsumed(job: AsyncJob): boolean {
		const held = this.#claimOf({ id: job.id, registration: job.registration });
		if (held === undefined || held.holder === "reporting") return false;
		if (held.holder !== "delivered") return true;
		return !this.#inFlightDeliveries.some(delivery => this.#isDeliveryOf(delivery, job));
	}

	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim {
		const job = this.#resultRow(ref);
		if (!job) return { won: false, reason: "gone" };
		const refusal =
			this.#resultRefusal(job) ?? (claimant.route === "report" ? undefined : conversationRefusal(job, claimant));
		if (refusal) return { won: false, reason: refusal };
		const resultRef: AsyncJobResultRef = { id: job.id, registration: job.registration };
		const won = (): ResultClaim => {
			const settle = (delivered: boolean) => this.settleResultClaim(resultRef, delivered);
			const custody = this.#claimOf(resultRef)?.custody;
			return { won: true, payload: payloadOf(job), settle, ...(custody ? { rowThreadFate: custody.fate } : {}) };
		};
		const held = this.#claimOf(resultRef);
		if (held) {
			// The route that holds the claim reads what it claimed again; any other route gets nothing.
			if (claimant.holder === undefined || held.holderId !== claimant.holder) {
				return { won: false, reason: held.holder };
			}
			// A later `wait()` of the eval cell or vibe session that holds it takes the result again, as the first did.
			this.#ownerReached(job.ownerId);
			return won();
		}
		// A snapshot supersedes the result's queued push: recorded before the acknowledgement drops it (#16135). The
		// id's marks are the live row's; an evicted row's delivery reads the claim this takes.
		if (claimant.route === "snapshot" && this.#jobs.get(job.id) === job) {
			if (this.isDeliveryPending(job.id)) this.#supersededDeliveries.add(job.id);
			this.acknowledgeDeliveries([job.id]);
		}
		const holder: ResultClaimHolder =
			claimant.route === "report" ? "reporting" : claimant.route === "delivery" ? "delivered" : "recovered";
		this.#takeClaim(job, holder, claimant.holder);
		return won();
	}

	settleResultClaim(ref: AsyncJobResultRef, delivered: boolean): void {
		const held = this.#claimOf(ref);
		if (held?.holder !== "reporting") return;
		if (ref.registration !== undefined && held.registration !== ref.registration) return;
		if (!delivered) {
			// A report hands its claim back only when it reached no one and sends no other copy: that is the report
			// lost, wherever it was sent from (`ReportCustody.senderGaveUp`). The row keeps the result for any
			// conversation of the owner's name, and the owner is told, once.
			if (held.custody && !held.custody.ended) held.custody.senderGaveUp();
			else this.#setClaim(ref, undefined);
			return;
		}
		held.holder = "reported";
		const job = this.#resultRow(ref);
		if (job) {
			// The owner read the report, so every notice of an earlier loss of the same result promises nothing
			// more ({@link #holdLostResult}).
			this.#heldLostResults.delete(job);
			this.#endedHeldRetention.delete(job);
			this.#unsaidPromises.delete(job);
			this.#copiesPastWindow.delete(job);
			if (this.#jobs.get(job.id) === job) this.#armConsumedEviction(job);
		}
		// The report reached the owner, so the report ends: the result the manager kept for it goes, and the row's
		// retention and cleanup own it again ({@link #reportEnded}). A custody the bus's receipt already ended
		// settled this claim itself, and does not run its end twice.
		if (held.custody && !held.custody.ended) held.custody.delivered();
		this.#ownerReached(job?.ownerId);
	}

	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection {
		const job = this.#resultRow(ref);
		if (!job) return { visible: false, reason: "gone" };
		const refusal = this.#resultRefusal(job) ?? conversationRefusal(job, viewer);
		return refusal ? { visible: false, reason: refusal } : { visible: true, payload: payloadOf(job) };
	}

	resultIsOpenTo(ref: AsyncJobResultRef, viewer: ResultViewer): boolean {
		const job = this.#resultRow(ref);
		return job !== undefined && conversationRefusal(job, viewer) === undefined;
	}

	resultClaimHolder(jobId: string, registration?: string): ResultClaimHolder | undefined {
		return this.#claimOf({ id: jobId, registration })?.holder;
	}

	resultAskingEntries(ref: AsyncJobResultRef): string[] {
		return askingEntries(this.#resultRow(ref)?.ownerConversation);
	}

	/**
	 * The row of `ref`'s result: the row under `ref.id` while it is still `ref.registration`'s (any row under the id when
	 * that is unknown), else the row a pending delivery of that registration kept when retention evicted it. None
	 * for a retired registration ({@link retireRegistrations}): a delivery still parked with its result carries it to
	 * no one, so no claim or inspection reads it. Retention alone leaves the result readable.
	 */
	#resultRow(ref: AsyncJobResultRef): AsyncJob | undefined {
		const row = this.#isLiveRef(ref) ? this.#jobs.get(ref.id) : this.#evictedResult(ref.registration)?.row;
		return row && !this.isRegistrationRetired(row.registration) ? row : undefined;
	}

	/** Whether the row under `ref.id` is `ref`'s (its registration, or any row when that is unknown). */
	#isLiveRef(ref: AsyncJobResultRef): boolean {
		const job = this.#jobs.get(ref.id);
		return job !== undefined && (ref.registration === undefined || job.registration === ref.registration);
	}

	/**
	 * The result of `registration` that a pending delivery carries since retention evicted its row, or that the
	 * manager kept for a report still out when it did ({@link EvictedResult}).
	 */
	#evictedResult(registration: string | undefined): EvictedResult | undefined {
		if (registration === undefined) return undefined;
		for (const delivery of [...this.#inFlightDeliveries, ...this.#deliveries]) {
			if (delivery.registration === registration && delivery.evicted) return delivery.evicted;
		}
		return this.#openReportResults.get(registration);
	}

	/** The claim on `ref`'s result: kept by its row's id while the row is live, else by the delivery that carries it. */
	#claimOf(ref: AsyncJobResultRef): HeldResultClaim | undefined {
		if (this.#isLiveRef(ref)) return this.#claims.get(ref.id);
		return this.#evictedResult(ref.registration)?.claim;
	}

	/** Record (or, with `held` undefined, hand back) the claim on `ref`'s result where {@link #claimOf} reads it. */
	#setClaim(ref: AsyncJobResultRef, held: HeldResultClaim | undefined): void {
		if (this.#isLiveRef(ref)) {
			if (held) this.#claims.set(ref.id, held);
			else this.#claims.delete(ref.id);
			return;
		}
		const evicted = this.#evictedResult(ref.registration);
		if (evicted) evicted.claim = held;
	}

	/** Why `job` has no result to hand over: still running, or none recorded (an owner's cancel). */
	#resultRefusal(job: AsyncJob): "running" | "empty" | undefined {
		if (job.status === "running") return "running";
		const result = rowResults.get(job);
		if (result?.text === undefined && result?.error === undefined) return "empty";
		return undefined;
	}

	/** Record `holder`'s claim on `job`'s result; a claim that holds for good arms the consumed row's short eviction. */
	#takeClaim(job: AsyncJob, holder: ResultClaimHolder, holderId: string | undefined): void {
		const ref: AsyncJobResultRef = { id: job.id, registration: job.registration };
		const held: HeldResultClaim = {
			registration: job.registration,
			holder,
			...(holderId !== undefined ? { holderId } : {}),
		};
		if (holder === "reporting") held.custody = this.#reportCustody(ref, job);
		this.#setClaim(ref, held);
		if (holder !== "reporting") {
			// Whoever takes the result owns what every lost report's notice promised: the holds end with it, and
			// the row's retention runs as it does for any row again ({@link #holdLostResult}). A report only tries:
			// a report lost again holds the result once more, and the notices of earlier losses keep the holds they
			// have until each of them is read or dropped.
			this.#heldLostResults.delete(job);
			this.#endedHeldRetention.delete(job);
			this.#unsaidPromises.delete(job);
			this.#copiesPastWindow.delete(job);
			if (this.#jobs.get(job.id) === job) this.#armConsumedEviction(job);
			// The owner took a result: every route that hands one over (`wait`, an eval or vibe `wait()`, a work
			// pool's batch, a sink's delivery) takes its claim here, so a withdrawal no mailbox kept goes with it.
			this.#ownerReached(job.ownerId);
		}
	}

	/**
	 * The custody of a report's claim on `ref`'s result: each end it reaches settles the claim, as long as the claim
	 * held on `ref` is still that report's. It carries the names the lost-report warning and notice need, read from
	 * `job` as the claim is taken, so a loss after retention took the row still reaches the owner.
	 */
	#reportCustody(ref: AsyncJobResultRef, job: AsyncJob): ReportCustody {
		const report: LostReportTarget = {
			jobId: job.id,
			agentId: job.agentId,
			ownerId: job.ownerId,
			...(job.ownerConversation ? { ownerConversation: job.ownerConversation } : {}),
		};
		const custody: ReportCustody = new ReportCustody(
			() => {
				if (this.#claimOf(ref)?.custody === custody) this.settleResultClaim(ref, true);
			},
			cause => this.#reportLost(ref, custody, cause, report),
		);
		custody.onEnded(() => this.#reportEnded(ref.registration, custody));
		return custody;
	}

	/**
	 * A report that holds the claim on `ref`'s result reached no one, and none of its copies can still reach the owner
	 * ({@link ReportCustody}). The claim goes back to the row, any conversation of the owner's name may take the result
	 * (the report would have reached whoever holds the name), and the owner is told by IRC that the report was lost
	 * and which job keeps its result. The message carries no result, so the owner gets it once, from the row. A row
	 * retention evicted while the report was out comes back for the owner the notice sends to it ({@link
	 * #restoreLostReportRow}); the warning and the notice go either way, and say which it was.
	 */
	#reportLost(ref: AsyncJobResultRef, custody: ReportCustody, cause: LostReportCause, report: LostReportTarget): void {
		const held = this.#claimOf(ref);
		if (held?.custody !== custody || held.holder !== "reporting") return;
		// The custody has ended by now, so `settleResultClaim` hands the claim back here and does not read it as
		// another loss.
		this.settleResultClaim(ref, false);
		const hold: LostNoticeHold = {};
		const job = this.#restoreLostReportRow(ref, hold);
		if (job) lostReportRows.add(job);
		logger.warn(
			job
				? "Unconfirmed owner report lost; the job row keeps the result"
				: "Unconfirmed owner report lost; the result went with the job row",
			{
				jobId: report.jobId,
				from: report.agentId,
				to: report.ownerId,
				cause,
			},
		);
		if (report.ownerId !== undefined && report.agentId !== undefined) {
			if (!job) {
				// The result went with its row: the owner hears it in this manager's one withdrawal notice of its own,
				// which goes again where a mailbox drops it and names the job until the owner reads it ({@link
				// #withdraw}).
				this.#withdraw(report.ownerId, {
					jobId: report.jobId,
					registration: ref.registration,
					agentId: report.agentId,
					...(report.ownerConversation ? { conversation: report.ownerConversation } : {}),
				});
				return;
			}
			// The notice holds the row's names, never the row: a send that stalls on an owner's admission must not
			// keep an evicted result and its payload reachable.
			const jobId = report.jobId;
			const registration = job.registration;
			const send = sendLostOwnerReportNotice(
				report.agentId,
				() => this.#addressNotice(hold, this.#noticeAddressee(jobId, registration, report)),
				jobId,
				{
					// A notice holds the result only while it waits to be read: the read itself, a refusal no mailbox
					// kept, and a kept copy dropped unread all end the wait and this notice's hold with it ({@link
					// #releaseLostResult}).
					noticeEnded: read => {
						const row = this.#heldRow(jobId, registration);
						if (row) {
							this.#lostNoticeSends.get(row)?.delete(send);
							this.#releaseLostResult(row, hold, read);
						}
						if (read) this.#ownerReached(hold.to);
					},
					// Landed, the copy is one the owner was given: a read of another copy ends its hold too.
					noticeLanded: () => {
						hold.landed = true;
					},
				},
			);
			const sends = this.#lostNoticeSends.get(job) ?? new Set<LostNoticeSend>();
			this.#noticeHolds.set(send, hold);
			sends.add(send);
			this.#lostNoticeSends.set(job, sends);
		}
	}

	/** Send the owner of `job` as it stands now its own notice of the result a lost report still holds for it. */
	#tellNewOwnerOfHeldResult(job: AsyncJob): void {
		const agentId = job.agentId;
		if (agentId === undefined || job.ownerId === undefined) return;
		const jobId = job.id;
		const registration = job.registration;
		const hold: LostNoticeHold = {};
		this.#holdLostResult(job, hold);
		const send = sendLostOwnerReportNotice(
			agentId,
			() => {
				const row = this.#heldRow(jobId, registration);
				return this.#addressNotice(hold, {
					ownerId: row?.ownerId,
					...(row?.ownerConversation ? { conversation: row.ownerConversation } : {}),
				});
			},
			jobId,
			{
				noticeEnded: read => {
					const row = this.#heldRow(jobId, registration);
					if (row) {
						this.#lostNoticeSends.get(row)?.delete(send);
						this.#releaseLostResult(row, hold, read);
					}
					if (read) this.#ownerReached(hold.to);
				},
				noticeLanded: () => {
					hold.landed = true;
				},
			},
		);
		const sends = this.#lostNoticeSends.get(job) ?? new Set<LostNoticeSend>();
		this.#noticeHolds.set(send, hold);
		sends.add(send);
		this.#lostNoticeSends.set(job, sends);
	}

	/** The row under `jobId` while it is still `registration`'s: what a notice on its way out names. */
	#heldRow(jobId: string, registration: string | undefined): AsyncJob | undefined {
		const row = this.#jobs.get(jobId);
		return row && row.registration === registration ? row : undefined;
	}

	/** Record in `hold` the owner its notice goes to, as the notice goes: a read of another copy reads it there. */
	#addressNotice<T extends { ownerId: string | undefined }>(hold: LostNoticeHold, to: T): T {
		hold.to = to.ownerId;
		return to;
	}

	/**
	 * Who the notice of `job`'s lost report goes to, read as the notice is sent: the owner of the row as it stands
	 * now, and the conversation the row is bound to then. A rebind ({@link rebindOwnerConversation}) may bind the row
	 * to another conversation between the loss and the send; a hand-off of the row in that window ({@link #handRowOn})
	 * takes this notice back and sends its own. The names the loss recorded answer for a row that is gone.
	 */
	#noticeAddressee(
		jobId: string,
		registration: string | undefined,
		report: LostReportTarget,
	): { ownerId: string | undefined; conversation?: OwnerConversation } {
		const row = this.#heldRow(jobId, registration);
		if (!row?.ownerId)
			return {
				ownerId: report.ownerId,
				...(report.ownerConversation ? { conversation: report.ownerConversation } : {}),
			};
		return { ownerId: row.ownerId, ...(row.ownerConversation ? { conversation: row.ownerConversation } : {}) };
	}

	/**
	 * The row of `ref`'s lost report, back in the job list when retention evicted it while that report was out: the
	 * owner is told to `wait` for it, so it is there to take. The row as it stands when nothing evicted it, and none
	 * when the result is gone or a later job holds the row's id (the kept result still answers a claim of its own
	 * registration). The row's retention window is armed as any row's is, and passes over it: `hold` holds it, for
	 * the notice of the loss ({@link #holdLostResult}).
	 */
	#restoreLostReportRow(ref: AsyncJobResultRef, hold: LostNoticeHold): AsyncJob | undefined {
		const job = this.#resultRow(ref);
		if (!job) return undefined;
		const live = this.#jobs.get(job.id);
		// A later job under the same id keeps its own row: this result goes when the report ends ({@link
		// #reportEnded}), so the owner is told the result went with the row.
		if (live && live !== job) return undefined;
		// The hold comes before the window is armed: with no retention at all, arming it evicts at once.
		this.#holdLostResult(job, hold);
		if (!live) {
			this.#jobs.set(job.id, job);
			this.#scheduleEviction(job.id);
		}
		return job;
	}

	/**
	 * Hold `job`'s result for the owner a lost report's notice promised it to: the notice says `wait` for that job
	 * takes it, so no retention window may remove it meanwhile, however often the row is re-armed ({@link
	 * #scheduleEviction}). Each notice of the row holds it with its own `hold`, which ends once ({@link
	 * #releaseLostResult}), so a result two reports lost stays for the second notice when the first one ends, and a
	 * notice whose hold already ended takes nothing from another's. Every hold of the row ends where the promise
	 * does: a claim takes the result ({@link #armConsumedEviction}), the owner's conversation is retired with its
	 * rows ({@link retireRegistrations}), the row is dropped for another reason ({@link #evictJob}: an explicit
	 * eviction, a released foreground row), or the manager is disposed. One unread notice holds one result, which
	 * is the cost of the promise.
	 */
	#holdLostResult(job: AsyncJob, hold: LostNoticeHold): void {
		const holds = this.#heldLostResults.get(job) ?? new Set<LostNoticeHold>();
		holds.add(hold);
		this.#heldLostResults.set(job, holds);
		// A removal queued for the end of a watch would take a result this notice promises. A window queued there (a
		// read's, {@link #scheduleEviction}) still runs once the watch ends, and passes over the held row as any
		// window does: it bounds only a copy a read left on its way ({@link #dropCopiesOnTheirWay}).
		if (this.#evictionsAfterWatch.get(job.id) === "now") this.#evictionsAfterWatch.delete(job.id);
		this.#enforceHeldResultBudget(job);
	}

	/**
	 * What the promises of lost reports cost this manager at once: {@link HELD_RESULT_BUDGET} results, counted from
	 * the moment each is held, whether its notice waits in a mailbox, waits for a session to admit it, or is still
	 * on its way. Over that, the result held longest goes, and the owner it was promised to is told that it no
	 * longer waits: a promise this manager cannot keep is withdrawn, never left to end as a silent `gone`.
	 */
	#enforceHeldResultBudget(added: AsyncJob): void {
		while (this.#heldLostResults.size > HELD_RESULT_BUDGET) {
			const oldest = this.#heldLostResults.keys().next().value;
			if (oldest === undefined || oldest === added) return;
			this.#heldLostResults.delete(oldest);
			this.#endedHeldRetention.delete(oldest);
			logger.warn("Lost report results over the budget; the result held longest is released", {
				jobId: oldest.id,
				ownerId: oldest.ownerId,
				agentId: oldest.agentId,
				budget: HELD_RESULT_BUDGET,
			});
			this.#withdrawResult(oldest);
			if (this.#jobs.get(oldest.id) === oldest) this.#evictJob(oldest.id);
		}
	}

	/**
	 * Tell the owner of `row` that the result a notice of ours promised no longer waits for it ({@link #withdraw}).
	 * A withdrawal never passes the promise it withdraws: a notice still here is taken back instead, and one already
	 * on its way is waited for.
	 */
	#withdrawResult(row: AsyncJob): void {
		const sends = this.#lostNoticeSends.get(row);
		this.#lostNoticeSends.delete(row);
		// This withdrawal says what an unread promise of the row, or a copy past its window, left unsaid: the row's
		// eviction after it does not say it again with nothing to wait for, which would let the notice pass a promise
		// still on its way.
		this.#unsaidPromises.delete(row);
		this.#copiesPastWindow.delete(row);
		const pending = [...(sends ?? [])].filter(send => !send.cancel());
		if (row.ownerId === undefined || row.agentId === undefined) return;
		const entry: WithdrawnEntry = { jobId: row.id, registration: row.registration, agentId: row.agentId };
		this.#withdraw(
			row.ownerId,
			row.ownerConversation ? { ...entry, conversation: row.ownerConversation } : entry,
			pending.map(send => send.done),
		);
		// A former owner whose copy of the promise is still out (on its way, or kept unread) was promised the result
		// too: it hears the withdrawal as well, after its own copies.
		const formerOwners = new Map<string, Promise<void>[]>();
		for (const send of pending) {
			const to = this.#noticeHolds.get(send)?.to;
			if (to === undefined || to === row.ownerId) continue;
			formerOwners.set(to, [...(formerOwners.get(to) ?? []), send.done]);
		}
		for (const [to, waitFor] of formerOwners) this.#withdraw(to, entry, waitFor);
	}

	/**
	 * Tell `ownerId` that `result` no longer waits for it. One notice holds every result this manager withdrew from
	 * that owner, from every child: the next withdrawal takes back that notice by its own name ({@link
	 * IrcBusApi.retract}) and says the same with one result more, so the withdrawals here never cost the owner more
	 * than the one slot the budget keeps for them, and no message of anyone else's is taken for one of ours. The
	 * record is the owner's word of what went. A read forgets the results the notice it read named and nothing else,
	 * a later registration under one of their ids included; a mailbox that drops the notice unread has it again; and
	 * when every try is dropped, the person sees a warning that names each job and the next time the owner takes
	 * anything of this manager's it has the notice again ({@link #ownerReached}). `waitFor` is the sends of the
	 * promise this result withdraws: the notice names the result only once each of them is with the owner or
	 * nowhere, so the owner's last word about the job is the withdrawal, never a promise that lands after it.
	 */
	#withdraw(ownerId: string, result: WithdrawnEntry, waitFor: readonly Promise<void>[] = []): void {
		const record: WithdrawalRecord = this.#withdrawals.get(ownerId) ?? { ownerId, results: new Map(), tries: 0 };
		const key = withdrawnKey(result);
		const entry: HeldWithdrawal = { ...result, ready: waitFor.length === 0 };
		record.results.set(key, entry);
		this.#withdrawals.set(ownerId, record);
		if (entry.ready) {
			this.#lossToTell(record);
			return;
		}
		void Promise.all(waitFor).then(() => {
			entry.ready = true;
			if (record.results.get(key) === entry) this.#lossToTell(record);
		});
	}

	/** A loss more is news of its own: the notice that says it has every resend again. */
	#lossToTell(record: WithdrawalRecord): void {
		record.tries = 0;
		record.untold = false;
		this.#tellWithdrawals(record);
	}

	/**
	 * The owner took something of this manager's: a result by any route (the one place a claim is taken, {@link
	 * #takeClaim}, which every `wait`, eval and vibe `wait()`, work pool batch and sink delivery goes through, and a
	 * holder's read of its claim again in {@link claimResult}), a report it read, a lost-report notice it read, or a
	 * text-only report of a child's that reached it ({@link AsyncJobManagerApi.ownerReached}). A withdrawal every
	 * mailbox dropped goes to it again now.
	 */
	#ownerReached(ownerId: string | undefined): void {
		const record = ownerId === undefined ? undefined : this.#withdrawals.get(ownerId);
		if (!record?.untold) return;
		record.untold = false;
		record.tries = 0;
		this.#tellWithdrawals(record);
	}

	ownerReached(ownerId: string): void {
		this.#ownerReached(ownerId);
	}

	/**
	 * A job that takes an id its owner's withdrawal names: the notice says again which job it means, so the copy the
	 * owner reads calls the earlier one "an earlier job" and never names the job the owner can wait for now.
	 */
	#retellReusedId(job: AsyncJob): void {
		const record = job.ownerId === undefined ? undefined : this.#withdrawals.get(job.ownerId);
		if (!record) return;
		for (const entry of record.results.values()) {
			if (entry.jobId === job.id && entry.registration !== job.registration) {
				this.#tellWithdrawals(record);
				return;
			}
		}
	}

	/** Send `record`'s notice once the one before it is where it can be replaced: one withdrawal of an owner's at a time. */
	#tellWithdrawals(record: WithdrawalRecord): void {
		const after = record.sending ?? Promise.resolve();
		record.sending = after
			.then(() => this.#sayWithdrawals(record))
			.catch(error => {
				// The names stay in the record: the next time the owner takes anything of this manager's, they go again.
				record.untold = true;
				logger.error("A withdrawal of lost results could not be sent", {
					ownerId: record.ownerId,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	/**
	 * Replace `record`'s notice with one that names every result in it whose promises have landed, unless the owner
	 * has those words already.
	 */
	async #sayWithdrawals(record: WithdrawalRecord): Promise<void> {
		const ownerId = record.ownerId;
		if (this.#disposed || this.#withdrawals.get(ownerId) !== record || record.results.size === 0) return;
		const named = [...record.results].filter(([, entry]) => entry.ready);
		if (named.length === 0) return;
		const results = named.map(([, entry], index) => this.#withdrawnResult(ownerId, entry, named.slice(index + 1)));
		const body = lostOwnerResultsWithdrawnBody(results);
		if (record.messageId !== undefined && record.said === body) return;
		const previous = record.messageId;
		// The notice taken back here is replaced, not lost: its end must not read as a mailbox drop.
		record.messageId = undefined;
		if (previous !== undefined) this.#retractWithdrawal(ownerId, previous);
		const messageId = `wake-withdrawal-${randomUUID()}`;
		record.messageId = messageId;
		record.said = body;
		const newest = named[named.length - 1]![1];
		await sendLostOwnerReportNotice(newest.agentId, { ownerId }, newest.jobId, {
			resultGone: true,
			messageId,
			body,
			noticeEnded: read => {
				if (record.messageId !== messageId) return;
				record.messageId = undefined;
				record.said = undefined;
				if (read) {
					// The owner has the word: what this notice named is the owner's now, and is not said twice.
					for (const [key, entry] of named) {
						if (record.results.get(key) === entry) record.results.delete(key);
					}
					if (record.results.size === 0 && this.#withdrawals.get(ownerId) === record) {
						this.#withdrawals.delete(ownerId);
					}
					return;
				}
				// Nobody read it and nobody can: it goes again, and what it named waits for the notice that does
				// reach the owner.
				if (this.#disposed || this.#withdrawals.get(ownerId) !== record) return;
				if (record.tries >= WITHDRAWAL_RESENDS) {
					record.untold = true;
					const jobIds = results.map(result => result.jobId);
					logger.error("A withdrawal of lost results reached no owner; the person is warned", {
						ownerId,
						jobIds,
						tries: record.tries,
					});
					warnOfUntoldLosses(ownerId, jobIds, body);
					return;
				}
				record.tries++;
				this.#tellWithdrawals(record);
			},
		}).done;
	}

	/**
	 * Take back `ownerId`'s notice `messageId`, which a new one replaces. A take-back that fails leaves that copy where
	 * it is: the replacement still goes, and names every result the old one did.
	 */
	#retractWithdrawal(ownerId: string, messageId: string): void {
		try {
			IrcBus.global().retract(ownerId, messageId);
		} catch (error) {
			logger.warn("A replaced withdrawal could not be taken back", {
				ownerId,
				messageId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * How `ownerId`'s notice names `entry`: "an earlier job" where a later job of the owner's holds its id now, or a
	 * later registration under its id comes `after` it in the same notice.
	 */
	#withdrawnResult(
		ownerId: string,
		entry: WithdrawnEntry,
		after: readonly [string, WithdrawnEntry][],
	): WithdrawnResult {
		const live = this.#jobs.get(entry.jobId);
		const later =
			live !== undefined && live.registration !== entry.registration && live.ownerId === ownerId
				? "stands"
				: after.some(([, next]) => next.jobId === entry.jobId)
					? "named"
					: undefined;
		return {
			jobId: entry.jobId,
			agentId: entry.agentId,
			...(entry.registration !== undefined ? { registration: entry.registration } : {}),
			...(entry.conversation ? { conversation: entry.conversation } : {}),
			...(later ? { later } : {}),
		};
	}

	/** Whether the row under `jobId` is one whose result a lost report's notice promised ({@link #holdLostResult}). */
	#resultPromised(jobId: string): boolean {
		const row = this.#jobs.get(jobId);
		return row !== undefined && this.#heldLostResults.has(row);
	}

	/**
	 * One of `job`'s loss notices stopped waiting to be read: a reader took it, no mailbox kept it, a mailbox dropped
	 * it unread, or the window that started at the owner's read of another copy ended while it was still on its way
	 * ({@link #dropCopiesOnTheirWay}). It releases its own `hold`, once; another notice of the same row keeps its own.
	 * A read is a read of the promise only where the notice went to the owner that has the row now
	 * ({@link LostNoticeHold.to}): a former owner that reads its own copy after a hand-off ({@link #handRowOn}) ends
	 * that copy's hold as an unread copy does, and takes nothing of the owner that has the row. With the last of them
	 * the result goes back to the ordinary retention it had before the loss: a window is armed where the loss left
	 * none, and the result goes now where the window it would go back to has already run out — a hold gives no result
	 * a second window.
	 */
	#releaseLostResult(job: AsyncJob, hold: LostNoticeHold, read: boolean): void {
		const holds = this.#heldLostResults.get(job);
		// A notice whose hold already ended (a read by the owner that has the row, or every hold of the row at once)
		// releases nothing: a hold is one notice's, and no notice's end takes another notice's hold.
		if (!holds?.delete(hold)) return;
		// Only the owner the notice went to can take what it promises, and only while the row is still that owner's.
		const taken = read && hold.to !== undefined && hold.to === job.ownerId;
		// The owner that has the row has the notice, which says a `wait` for this job takes its result: the hold of
		// every copy it was already given ends with it, so a copy that owner drops unread afterwards takes nothing
		// away, and a former owner's copy promises what that owner can no longer take. A copy still on its way
		// (queued here, or in a session's admission) keeps its hold: it lands as a promise of its own, and the result
		// stays for it until it is read or dropped, or the window that starts at this read ends before it lands.
		if (taken) {
			for (const other of holds) {
				if (other.landed) holds.delete(other);
				else other.pastRead = true;
			}
		}
		if (holds.size > 0 && !taken) return;
		if (holds.size === 0) this.#heldLostResults.delete(job);
		// With a read, the row stands on a window that starts at the read — the window it was on, however little of
		// it was left, is the window of a promise nobody had yet. A copy still on its way has until that window ends.
		if (taken) {
			this.#endedHeldRetention.delete(job);
			if (holds.size === 0) this.#unsaidPromises.delete(job);
			if (this.#jobs.get(job.id) !== job) return;
			// The row stands on one window, and the read is where it starts: the window the read replaces is
			// cancelled here, so exactly one window of this row is live, and the one it replaced takes nothing
			// if it fires ({@link #scheduleEviction}).
			clearTimeout(this.#evictionTimers.get(job.id));
			this.#evictionTimers.delete(job.id);
			this.#scheduleEviction(job.id);
			return;
		}
		const ended = this.#endedHeldRetention.delete(job);
		// Nobody read this promise and nobody can: where the result goes for it, the owner is told, as it is
		// told of a result the budget takes ({@link #withdrawResult}).
		this.#unsaidPromises.add(job);
		if (this.#jobs.get(job.id) !== job) return;
		if (ended) this.#evictJob(job.id);
		else if (!this.#evictionTimers.has(job.id)) this.#scheduleEviction(job.id);
	}

	/**
	 * The row's window ended while `job`'s result was held. A copy of the promise that was on its way when the owner
	 * that has the row read another copy ({@link LostNoticeHold.pastRead}), and has not landed by now, counts as
	 * dropped and takes the drop path ({@link #releaseLostResult}): the read started this window, so no hold the read
	 * left standing outlives a copy that never arrives. Where the result goes for it, the withdrawal waits for a copy
	 * still in admission and follows it ({@link #withdrawResult}), and a copy still queued here is taken back. A copy
	 * no read passed keeps its hold however many windows pass, as a notice in a mailbox does.
	 */
	#dropCopiesOnTheirWay(job: AsyncJob): void {
		const holds = this.#heldLostResults.get(job);
		if (!holds) return;
		for (const hold of [...holds]) {
			if (!hold.pastRead || hold.landed) continue;
			// The copy still lands later: a read of another copy in between does not make its promise true.
			this.#copiesPastWindow.add(job);
			this.#releaseLostResult(job, hold, false);
		}
	}

	/**
	 * A report the manager kept a result for ended ({@link #keepEvictedResult}): what it held goes, with the row's
	 * retained artifacts, unless the loss put that row back in the list for the owner.
	 */
	#reportEnded(registration: string | undefined, custody: ReportCustody): void {
		if (registration === undefined) return;
		const kept = this.#openReportResults.get(registration);
		if (kept?.report !== custody) return;
		this.#openReportResults.delete(registration);
		if (this.#jobs.get(kept.row.id) !== kept.row) this.#runRetainedArtifactsCleanup(kept.row);
		// Nothing carries the registration any more once its result is gone, so a retirement of it is forgotten.
		this.#pruneRetired(registration);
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
		if (filter?.ownerId !== undefined) this.#handoffMessageJobs(filter.ownerId);
		this.#cancelJobs(filter, reason);
	}

	/**
	 * A cancel for `ownerId` (a dispose, `/new`, a branch, a context reset) hands each message notice the owner still
	 * holds to the next owner captured with it, so the retirement that follows the cancel does not take it. The notices
	 * are on the owner's live rows, and on the rows an eviction (retention, zero retention, or an explicit one) took
	 * while a delivery of theirs was queued or in flight, which that delivery keeps ({@link EvictedResult}). A row
	 * goes on as the object itself, never a copy: its result is held beside it ({@link rowResults}), keyed by the row,
	 * and the next owner's sink and claim read it there. A consumed notice stays. A notice whose push was acknowledged,
	 * or whose registration was retired, goes on too, and the delivery drops it there as it would have dropped it at
	 * the owner ({@link #isDeliveryDropped}). With `registrations`, only the notices of those registrations go on (a
	 * switch's retirement of the work it captured, {@link RetireRegistrationsOptions.handOnNotices}). Returns the
	 * registrations of the notices that went on: handed on here, or, among `registrations`, held by another owner
	 * already, as a sink of this owner refused it meanwhile.
	 */
	#handoffMessageJobs(ownerId: string, registrations?: ReadonlySet<string>): Set<string> {
		const handed = new Set<string>();
		const rows = new Set(this.#jobs.values());
		for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
			if (delivery.evicted) rows.add(delivery.evicted.row);
		}
		for (const job of rows) {
			if (job.status !== "running" && job.status !== "failed") continue;
			if (registrations && (job.registration === undefined || !registrations.has(job.registration))) continue;
			const owners = this.#messageOwners.get(job);
			if (!owners) continue;
			if (job.ownerId !== ownerId) {
				if (registrations && job.registration !== undefined) handed.add(job.registration);
				continue;
			}
			const remaining = owners.slice(owners.findIndex(owner => owner.ownerId === ownerId) + 1);
			const fallback = this.#liveMessageOwner(remaining);
			if (!fallback || this.#isResultConsumed(job)) continue;
			this.#handRowOn(job, fallback);
			const route = remaining.slice(remaining.indexOf(fallback));
			this.#messageOwners.set(job, route);
			if (job.registration !== undefined) handed.add(job.registration);
			// A notice whose attempt already started stays with that attempt's sink, which can still take it; it is
			// the fallback's now, so the retirement that follows the owner's cancel (a dispose, `/new`, a branch) does
			// not take it, and a sink that refuses it sends it on along the new route (`#refuseDelivery`).
			for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
				if (!this.#isDeliveryOf(delivery, job)) continue;
				this.#handMessageJob(delivery, fallback);
				delivery.messageOwners = route;
			}
		}
		return handed;
	}

	/**
	 * Give message row `job` to `owner`: the one path by which a row's owner changes (a hand-off of an owner's
	 * notices, a delivery attempt that picks the next owner of its route, the settle that picks the first). A promise
	 * of its result that is out, addressed to the owner that had the row, is told to the owner that has it now, so
	 * whoever lists the job holds a notice for it ({@link #holdLostResult}). A loss notice still on its way holds the
	 * row until it lands, also past the owner's read of another copy ({@link #releaseLostResult}), so a row with no
	 * hold has no notice on its way to take back.
	 */
	#handRowOn(job: AsyncJob, owner: MessageDeliveryOwner): void {
		if (job.ownerId === owner.ownerId) return;
		this.#handMessageJob(job, owner);
		if (!this.#heldLostResults.has(job)) return;
		const unsent = [...(this.#lostNoticeSends.get(job) ?? [])];
		this.#tellNewOwnerOfHeldResult(job);
		// One notice per owner: a notice of the loss still here reads the owner the row has as it goes, so it would
		// reach this owner as a second copy of the same promise, in a mailbox slot an unread message may need. It is
		// taken back only after this owner's own notice holds the row: a cancel ends it unread and releases its own
		// hold ({@link #releaseLostResult}), which must never be the row's last. A notice the bus already has is not
		// taken back, and keeps its hold until its message ends.
		if ((this.#lostNoticeSends.get(job)?.size ?? 0) > unsent.length) {
			for (const send of unsent) send.cancel();
		}
	}

	/**
	 * Give a message job's notice (a queued delivery of it, or its row by {@link #handRowOn}) to `owner`, bound to the
	 * owner's conversation: the sender's ({@link AsyncJob.ownerInstanceId}), or the one a failure owner held when it
	 * was recorded.
	 */
	#handMessageJob(target: { ownerId?: string; ownerInstanceId?: string }, owner: MessageDeliveryOwner): void {
		if (target.ownerId === owner.ownerId) return;
		target.ownerId = owner.ownerId;
		if (owner.instanceId === undefined) delete target.ownerInstanceId;
		else target.ownerInstanceId = owner.instanceId;
	}

	/**
	 * The first of a message's notice owners whose sink is still the one recorded and takes the notice: not the
	 * sender's name once its sink delivers into another conversation than the sender's. An owner whose session is in a
	 * transition that can still roll back ({@link DeliverySinkOptions.transitionEnd}) counts too: the id it holds then
	 * is the one the transition started, so whether its conversation keeps the notice is decided only at the end, and
	 * the notice is not handed past it meanwhile. An attempt for it waits for that end ({@link #deliverAfterTransition}).
	 */
	#liveMessageOwner(owners: readonly MessageDeliveryOwner[] | undefined): MessageDeliveryOwner | undefined {
		return owners?.find(owner => {
			if (this.#deliverySinks.get(owner.ownerId) !== owner.sink) return false;
			const conversation = this.#sinkConversations.get(owner.sink);
			return (
				sinkTakesJob({ ownerInstanceId: owner.instanceId }, conversation) ||
				conversation?.transitionEnd?.() !== undefined
			);
		});
	}

	getOwnedRegistrations(ownerId: string): AsyncJobRegistrationRef[] {
		const refs = new Map<string, AsyncJobRegistrationRef>();
		for (const job of this.#jobs.values()) {
			if (job.ownerId !== ownerId || job.registration === undefined) continue;
			refs.set(job.registration, { id: job.id, registration: job.registration });
		}
		// A delivery outlives its row when retention evicts the row while the delivery is queued or parked.
		for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
			if (delivery.ownerId !== ownerId || delivery.registration === undefined) continue;
			if (!refs.has(delivery.registration)) {
				refs.set(delivery.registration, { id: delivery.jobId, registration: delivery.registration });
			}
		}
		// So does a result the manager keeps for a report still out ({@link #openReportResults}): it is the owner's
		// to retire, and nothing else names it once its row and deliveries are gone.
		for (const [registration, kept] of this.#openReportResults) {
			if (kept.row.ownerId !== ownerId || refs.has(registration)) continue;
			refs.set(registration, { id: kept.row.id, registration });
		}
		return [...refs.values()];
	}

	retireRegistrations(
		refs: readonly AsyncJobRegistrationRef[],
		ownerId: string,
		reason?: unknown,
		options?: RetireRegistrationsOptions,
	): void {
		// The notices a transition hands on are the next owner's now: their registrations are not retired.
		const handed = options?.handOnNotices
			? this.#handoffMessageJobs(ownerId, new Set(refs.map(ref => ref.registration)))
			: undefined;
		const retired = handed ? refs.filter(ref => !handed.has(ref.registration)) : refs;
		// Marked before anything below runs: an abort listener, a delivery that settles or retries, or a
		// result that lands while the rows are cancelled finds its registration already retired.
		for (const ref of retired) this.#retiredRegistrations.add(ref.registration);
		for (const ref of retired) {
			const job = this.#jobs.get(ref.id);
			if (!job || job.registration !== ref.registration || job.ownerId !== ownerId) continue;
			if (job.status === "running") {
				this.cancel(ref.id, { ownerId }, reason);
			} else if (job.endTime !== undefined) {
				this.#evictJob(ref.id);
			}
			// A cancelled run still unwinding keeps its row, as after any cancel, until it settles and
			// schedules its own eviction: evicting it now would free the id while that eviction is pending.
		}
		const before = this.#deliveries.length;
		this.#deliveries.splice(
			0,
			this.#deliveries.length,
			...this.#deliveries.filter(delivery => !this.isRegistrationRetired(delivery.registration)),
		);
		if (this.#deliveries.length !== before) this.#notifyDeliveryQueueChanged();
		// A retired conversation takes with it the result the manager keeps for a report of its own: the report may
		// still end afterwards, and must restore nothing and show no payload. A ref this call did not retire keeps
		// its result: a caller that hands a registration on to another conversation passes it here as one to keep.
		for (const ref of refs) {
			if (this.isRegistrationRetired(ref.registration)) this.#dropReportResult(ref.registration);
		}
		// Right after the removals above: a settled row evicted here, or a queued retry that outlived its row and was
		// dropped here, may have been a registration's last carrier, and no later eviction or settlement prunes it.
		// A ref with no row and no delivery at all is not kept either.
		for (const ref of retired) this.#pruneRetired(ref.registration);
	}

	/**
	 * Drop the result the manager keeps for a report of `registration` still out: its owner's conversation ended
	 * with it ({@link retireRegistrations}), so the report's own end finds nothing to restore or hand over, and
	 * the row's retained artifacts go now.
	 */
	#dropReportResult(registration: string | undefined): void {
		if (registration === undefined) return;
		const kept = this.#openReportResults.get(registration);
		if (!kept) return;
		this.#openReportResults.delete(registration);
		this.#heldLostResults.delete(kept.row);
		this.#endedHeldRetention.delete(kept.row);
		this.#lostNoticeSends.delete(kept.row);
		this.#unsaidPromises.delete(kept.row);
		this.#copiesPastWindow.delete(kept.row);
		if (this.#jobs.get(kept.row.id) !== kept.row) this.#runRetainedArtifactsCleanup(kept.row);
	}

	isRegistrationRetired(registration: string | undefined): boolean {
		return registration !== undefined && this.#retiredRegistrations.has(registration);
	}

	/** How many retired registrations are still kept (see {@link #pruneRetired}). For tests. */
	get retiredRegistrationCount(): number {
		return this.#retiredRegistrations.size;
	}

	/**
	 * Forget a retired registration once nothing can carry it to a sink or to an owner's check any more:
	 * no row has it, no queued or in-flight delivery does, and no result the manager keeps for a report still
	 * out. Called where a row is evicted, where a delivery leaves flight, where such a result goes, and at the
	 * end of {@link retireRegistrations}.
	 */
	#pruneRetired(registration: string | undefined): void {
		if (registration === undefined || !this.#retiredRegistrations.has(registration)) return;
		for (const job of this.#jobs.values()) {
			if (job.registration === registration) return;
		}
		const carries = (delivery: AsyncJobDelivery): boolean => delivery.registration === registration;
		if (this.#deliveries.some(carries) || this.#inFlightDeliveries.some(carries)) return;
		if (this.#openReportResults.has(registration)) return;
		this.#retiredRegistrations.delete(registration);
	}

	#cancelJobs(filter?: AsyncJobFilter, reason?: unknown): void {
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "running") continue;
			job.status = "cancelled";
			job.abortController.abort(reason);
		}
	}

	/**
	 * Immediately evict completed and failed jobs matching the filter instead of
	 * waiting for retention expiry, dropping every queued delivery so a prior
	 * session's result can never be injected into a later transcript. Returns the
	 * number of jobs evicted.
	 *
	 * A delivery whose sink call is already in flight (or drained onto a caller's
	 * yield queue) is guarded by the owner's delivery generation, not the per-id
	 * suppression marker — that marker is cleared when the id is reused.
	 *
	 * Eviction is no acknowledgement: the result an attempt in flight keeps once
	 * the row goes ({@link EvictedResult}) carries the acknowledgement the row had
	 * before this step suppressed its id, so a notice nobody took that a sink
	 * refuses after the eviction still goes on along its route
	 * ({@link acknowledgeDeliveries}, `#refuseDelivery`).
	 *
	 * A row a live `wait` watches is neither suppressed nor evicted here: it goes
	 * when the watch ends ({@link unwatchJobs}), after a wait that ended without
	 * its result queued the delivery it skipped. Suppressing it first would read
	 * as the wait's acknowledgement there, and the notice would go to no one.
	 */
	evictCompletedJobs(filter?: AsyncJobFilter): number {
		let evicted = 0;
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "completed" && job.status !== "failed") continue;
			// A row a live `wait` watches goes when the watch ends: the wait takes its result first.
			if (this.#watchedJobs.has(job.id)) {
				this.#evictionsAfterWatch.set(job.id, "now");
				continue;
			}
			// Whether a wait or a consume took the result, read before the suppress step below marks the id.
			const acknowledged = this.#suppressedDeliveries.has(job.id);
			this.#suppressDeliveries([job.id]);
			if (this.#evictJob(job.id, acknowledged)) evicted += 1;
		}
		return evicted;
	}

	async waitForAll(): Promise<void> {
		await Promise.all(Array.from(this.#jobs.values()).map(job => job.promise));
	}

	/**
	 * Route completions for jobs owned by `ownerId` to `sink`. Sessions register
	 * their own sink at construction and unregister on dispose. Owned deliveries
	 * with no live sink are dead-lettered — `onJobComplete` serves only unowned
	 * deliveries.
	 *
	 * Last registration wins for an owner id; the returned unregister clears the
	 * mapping only while it still points at `sink`, so a revived session's fresh
	 * registration survives its parked predecessor's late cleanup.
	 */
	registerDeliverySink(ownerId: string, sink: AsyncJobDeliverySink, options?: DeliverySinkOptions): () => void {
		this.#deliverySinks.set(ownerId, sink);
		if (options?.instanceId || options?.instanceCheckedBySink) this.#sinkConversations.set(sink, options);
		return () => {
			if (this.#deliverySinks.get(ownerId) === sink) this.#deliverySinks.delete(ownerId);
		};
	}

	/**
	 * Bind the registration `ref` names to the owner conversation `binding` names: its row, and each of its
	 * deliveries, whose own binding each attempt checks (`sinkTakesJob`), a retry after the row's eviction included.
	 * An attempt already handed to a sink keeps that sink; a retry of it takes the new binding. A row retention
	 * evicted while its result is still held is bound too: a lost report brings it back ({@link
	 * #restoreLostReportRow}), bound where its deliveries are, and its notice names that conversation. See
	 * {@link AsyncJobManagerApi.rebindOwnerConversation}.
	 */
	rebindOwnerConversation(ref: AsyncJobRegistrationRef, binding: OwnerConversationBinding): boolean {
		const bind = (target: { ownerInstanceId?: string; ownerConversation?: OwnerConversation }): void => {
			target.ownerInstanceId = binding.ownerInstanceId;
			if (binding.ownerConversation) target.ownerConversation = binding.ownerConversation;
			else delete target.ownerConversation;
		};
		let bound = false;
		const job = this.#jobs.get(ref.id);
		if (job && job.registration === ref.registration) {
			bind(job);
			bound = true;
		}
		const kept = this.#evictedResult(ref.registration)?.row;
		if (kept && kept !== job && kept.id === ref.id) {
			bind(kept);
			bound = true;
		}
		for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
			if (delivery.jobId !== ref.id || delivery.registration !== ref.registration) continue;
			bind(delivery);
			bound = true;
		}
		return bound;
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
		const awaited = new Set<string>();
		for (;;) {
			const pending = this.#filterJobs(this.#jobs.values(), { ownerId }).filter(
				job => !awaited.has(job.id) && (options?.excludeSuppressed !== true || !this.isDeliverySuppressed(job.id)),
			);
			if (pending.length === 0) return true;
			for (const job of pending) awaited.add(job.id);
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
		const timeoutMs = options?.timeoutMs;
		const filter = options?.filter;
		const hasDeadline = timeoutMs !== undefined;
		const deadline = hasDeadline ? Date.now() + Math.max(timeoutMs, 0) : Number.POSITIVE_INFINITY;

		while (this.hasPendingDeliveries(filter)) {
			if (filter) {
				const delivered = await this.#deliverNextFiltered(filter, deadline);
				if (delivered) continue;
				return false;
			}
			const inFlightDeliveries = this.#filterInFlightDeliveries();
			if (inFlightDeliveries.length > 0 && this.#filterDeliveries().length === 0) {
				const delivered = await this.#waitForDeliveryPromise(inFlightDeliveries[0]?.promise, deadline);
				if (delivered) continue;
				return false;
			}

			this.#ensureDeliveryLoop();
			const loop = this.#deliveryLoop;
			if (!loop) {
				continue;
			}

			if (!hasDeadline) {
				await loop;
				continue;
			}

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				return false;
			}

			await Promise.race([loop, Bun.sleep(remainingMs)]);
			if (Date.now() >= deadline && this.hasPendingDeliveries(filter)) {
				return false;
			}
		}

		return true;
	}

	async dispose(options?: { timeoutMs?: number }): Promise<boolean> {
		this.#disposed = true;
		this.#clearEvictionTimers();
		this.#cancelJobs(undefined, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
		const timeoutMs = Math.max(options?.timeoutMs ?? 3_000, 0);
		const deadline = Date.now() + timeoutMs;
		const jobsSettled = await this.#waitForAllUntil(deadline);
		const drained = await this.drainDeliveries({ timeoutMs: Math.max(deadline - Date.now(), 0) });
		this.#clearEvictionTimers();
		const agentIds = new Set<string>();
		// Bypass the grace-period sleep: dispose has already drained/cancelled
		// deliveries above, so there is nothing left for the model to read via
		// `agent://<id>` — sleeping the retention window here would only leak
		// temp dirs for up to `retainedArtifactsCleanupGraceMs` (or past
		// process exit, since dispose does not await these cleanups).
		for (const job of this.#jobs.values()) {
			this.#runRetainedArtifactsCleanup(job, { bypassGrace: true });
			if (job.agentId !== undefined) agentIds.add(job.agentId);
		}
		for (const kept of this.#openReportResults.values()) {
			this.#runRetainedArtifactsCleanup(kept.row, { bypassGrace: true });
		}
		this.#openReportResults.clear();
		this.#jobs.clear();
		for (const agentId of agentIds) IrcBus.forgetAgent(agentId);
		this.#deliveries.length = 0;
		this.#notifyDeliveryQueueChanged();
		this.#inFlightDeliveries.length = 0;
		this.#suppressedDeliveries.clear();
		this.#supersededDeliveries.clear();
		this.#watchedJobs.clear();
		this.#evictionsAfterWatch.clear();
		this.#claims.clear();
		this.#heldLostResults.clear();
		this.#endedHeldRetention.clear();
		this.#lostNoticeSends.clear();
		this.#unsaidPromises.clear();
		this.#copiesPastWindow.clear();
		this.#withdrawals.clear();
		this.#releasedForegroundJobs.clear();
		this.#deliverySinks.clear();
		this.widgets?.dispose();
		this.widgets = undefined;
		return jobsSettled && drained;
	}

	#armConsumedEviction(job: AsyncJob): void {
		// The result reached its consumer (sink delivery, foreground snapshot or
		// report): the row no longer needs to outlive the full retention window.
		// Re-arm the eviction timer with the short consumed grace — but only when
		// no delivery of this job's registration is still queued or in flight (one
		// of an earlier job that had the id is not this row's). An in-flight
		// delivery is an async-result entry parked on the owner's yield queue, and
		// the foreground snapshot that claimed this result suppressed exactly that
		// entry via #suppressedDeliveries; evicting now would clear that marker
		// (#evictJob) and the claim before the queue's injection check drains it,
		// letting the already-claimed result inject a duplicate async-result
		// follow-up. A parked entry keeps the row until its delivery settles (see
		// #scheduleEviction), which then arms the consumed grace. Clamping inside
		// #scheduleEviction keeps a shorter configured retention the effective cap.
		if (!this.#hasPendingDelivery(job)) {
			this.#scheduleEviction(job.id, this.#consumedResultEvictionMs);
		}
	}

	/**
	 * Evict a released foreground job and, when it holds the newest auto id,
	 * return that id to the counter: it was never listed or delivered, so the
	 * next background job reuses it without gaps or ambiguity.
	 */
	#discardForegroundJob(jobId: string): void {
		const job = this.#jobs.get(jobId);
		const listener = job ? this.#discardListeners.get(job) : undefined;
		this.#releasedForegroundJobs.delete(jobId);
		this.#evictJob(jobId);
		if (jobId === `bg_${this.#nextAutoId - 1}`) this.#nextAutoId -= 1;
		try {
			listener?.();
		} catch (error) {
			logger.warn("Async job discard listener failed", {
				jobId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#claimJobId(preferredId?: string): string {
		const id = this.#resolveJobId(preferredId);
		this.#suppressedDeliveries.delete(id);
		this.#supersededDeliveries.delete(id);
		this.#claims.delete(id);
		this.#releasedForegroundJobs.delete(id);
		return id;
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
		const bypassGrace = options?.bypassGrace === true;
		void this.#waitForJobDeliverySettledBounded(jobId)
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
			});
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
	async #waitForJobDeliverySettledBounded(jobId: string): Promise<void> {
		const timedOut = Promise.withResolvers<true>();
		const timer = setTimeout(() => timedOut.resolve(true), this.#retainedArtifactsCleanupMaxWaitMs);
		timer.unref();
		try {
			const timedOutFirst = await Promise.race([
				this.#waitForJobDeliverySettled(jobId).then(() => false as const),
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
	 * Resolve once no delivery for `jobId` is queued or in flight. Loops
	 * because a failed in-flight attempt may requeue itself for retry;
	 * terminates once the delivery succeeds, is dead-lettered (no live
	 * sink), or stops retrying (job already evicted from `#jobs`).
	 */
	async #waitForJobDeliverySettled(jobId: string): Promise<void> {
		for (;;) {
			const inFlight = this.#inFlightDeliveries.find(delivery => delivery.jobId === jobId);
			if (inFlight) {
				await inFlight.promise?.catch(() => {});
				continue;
			}
			const queued = this.#deliveries.find(delivery => delivery.jobId === jobId);
			if (!queued) return;
			this.#ensureDeliveryLoop();
			await this.#waitForDeliveryQueueChange(Math.max(50, queued.nextAttemptAt - Date.now()));
		}
	}

	#evictJob(jobId: string, acknowledged?: boolean): boolean {
		clearTimeout(this.#evictionTimers.get(jobId));
		this.#evictionTimers.delete(jobId);
		const row = this.#jobs.get(jobId);
		if (row) {
			// A promise of this result went unread, or a copy of it the bound dropped is still to land: its owner hears
			// that the result went, never nothing at all.
			const unsaid = this.#unsaidPromises.delete(row);
			const pastWindow = this.#copiesPastWindow.delete(row);
			if (unsaid || pastWindow) this.#withdrawResult(row);
			// This row goes, so a promise of its result ends with it; a later row under the id keeps its own hold.
			this.#heldLostResults.delete(row);
			this.#endedHeldRetention.delete(row);
			this.#lostNoticeSends.delete(row);
			this.#unsaidPromises.delete(row);
			this.#copiesPastWindow.delete(row);
			this.#keepEvictedResult(row, acknowledged);
		}
		this.#suppressedDeliveries.delete(jobId);
		this.#supersededDeliveries.delete(jobId);
		this.#watchedJobs.delete(jobId);
		this.#evictionsAfterWatch.delete(jobId);
		this.#claims.delete(jobId);
		const job = this.#jobs.get(jobId);
		if (job) {
			// A report still out keeps this row's result and its retained artifacts ({@link #keepEvictedResult});
			// both go when that report ends ({@link #reportEnded}).
			if (this.#openReportResults.get(job.registration ?? "")?.row !== job) {
				this.#runRetainedArtifactsCleanup(job);
			}
			this.#discardListeners.delete(job);
		}
		this.widgets?.forget(jobId);
		const evicted = this.#jobs.delete(jobId);
		if (job?.agentId !== undefined) this.#forgetAgentWithoutJobs(job.agentId);
		this.#pruneRetired(job?.registration);
		return evicted;
	}

	/**
	 * Hand `row`'s result to the deliveries of its registration still queued or in flight as its row goes
	 * ({@link EvictedResult}): the row, its claim and whether its push was acknowledged, read from the marks of its id
	 * before they go with it. An eviction that suppressed the id itself ({@link evictCompletedJobs}) passes the
	 * acknowledgement the row had before that step: the suppression is no acknowledgement. A report of the result
	 * still out keeps it the same way, under its registration: that report ends after this eviction, and its end reads
	 * the row here — a read takes the result, and a loss hands it back to the owner, which the owner's notice promises.
	 */
	#keepEvictedResult(row: AsyncJob, acknowledged = this.#suppressedDeliveries.has(row.id)): void {
		const pending = [...this.#deliveries, ...this.#inFlightDeliveries].filter(delivery =>
			this.#isDeliveryOf(delivery, row),
		);
		const held = this.#claims.get(row.id);
		const claim = held?.registration === row.registration ? held : undefined;
		const report = claim?.holder === "reporting" && claim.custody?.ended === false ? claim.custody : undefined;
		if (pending.length === 0 && !report) return;
		const evicted: EvictedResult = {
			row,
			claim,
			acknowledged: acknowledged || this.#silentResults.has(row),
			evictedAt: Date.now(),
			...(report ? { report } : {}),
		};
		for (const delivery of pending) delivery.evicted = evicted;
		if (report && row.registration !== undefined) this.#openReportResults.set(row.registration, evicted);
	}

	/**
	 * Arm (or re-arm) this job's eviction timer. The default delay is the full
	 * retention window; a consumed result passes the shorter
	 * {@link #consumedResultEvictionMs}. The delay is clamped to the configured
	 * retention so an explicit short retention always stays the effective cap.
	 * A timer that fires while a suppressed job's delivery is in flight (its
	 * async-result entry parked on a busy owner's yield queue) evicts only once
	 * that attempt settles: the parked entry's isStale check resolves through
	 * the suppression marker #evictJob clears, so evicting mid-park would
	 * re-inject a result a foreground snapshot already consumed. Unsuppressed
	 * in-flight deliveries keep the bounded lifecycle, so a receipt that never
	 * settles cannot pin the row and its retained artifacts.
	 */
	#scheduleEviction(jobId: string, delayMs: number = this.#retentionMs): void {
		if (this.#disposed) return;
		// A row a live `wait` watches is held for it: the eviction waits for the watch to end (`unwatchJobs`).
		if (this.#watchedJobs.has(jobId)) {
			// A promised result waits for no watch either ({@link #holdLostResult}). The window a read of its promise
			// starts does: it runs once the watch ends, so a copy that read left on its way is still bounded ({@link
			// #dropCopiesOnTheirWay}). Such a window evicts no held row; its end only marks the hold's window over.
			if (this.#resultPromised(jobId)) {
				if (this.#retentionMs > 0 && this.#evictionsAfterWatch.get(jobId) !== "now") {
					this.#evictionsAfterWatch.set(jobId, delayMs);
				}
				return;
			}
			clearTimeout(this.#evictionTimers.get(jobId));
			this.#evictionTimers.delete(jobId);
			if (this.#evictionsAfterWatch.get(jobId) !== "now") {
				this.#evictionsAfterWatch.set(jobId, this.#retentionMs <= 0 ? "now" : delayMs);
			}
			return;
		}
		if (this.#retentionMs <= 0) {
			// A promised result stays ({@link #holdLostResult}); with no window at all, there is nothing to arm,
			// and the window the hold passes over is over as soon as it begins.
			const promised = this.#jobs.get(jobId);
			if (promised && this.#heldLostResults.has(promised)) this.#endedHeldRetention.add(promised);
			else this.#evictJob(jobId);
			return;
		}
		const delay = Math.max(0, Math.min(this.#retentionMs, delayMs));
		clearTimeout(this.#evictionTimers.get(jobId));
		const timer = setTimeout(() => {
			// A window this row is no longer on, cancelled by a read of its promise or by a later arming, takes
			// nothing: only the row's own current window evicts it.
			if (this.#evictionTimers.get(jobId) !== timer) return;
			// A result a lost report's notice promised the owner stays until the notices end, a claim takes it, or
			// its conversation is retired ({@link #holdLostResult}): this window passes over the row and arms
			// nothing else. It is the row's last window: the hold outlived it, so the last notice to end takes the
			// result with it ({@link #releaseLostResult}). A copy the owner's read left on its way, not landed by
			// now, counts as dropped ({@link #dropCopiesOnTheirWay}).
			const held = this.#jobs.get(jobId);
			if (held && this.#heldLostResults.has(held)) {
				this.#endedHeldRetention.add(held);
				this.#evictionTimers.delete(jobId);
				this.#dropCopiesOnTheirWay(held);
				return;
			}
			if (this.#watchedJobs.has(jobId)) {
				this.#evictionTimers.delete(jobId);
				this.#evictionsAfterWatch.set(jobId, "now");
				return;
			}
			// Only the in-flight delivery of this row's own registration holds the row.
			const row = this.#jobs.get(jobId);
			const inFlight = row
				? this.#inFlightDeliveries.find(delivery => this.#isDeliveryOf(delivery, row))?.promise
				: undefined;
			if (!inFlight || !this.isDeliverySuppressed(jobId)) {
				this.#evictJob(jobId);
				return;
			}
			// The settled attempt may re-arm this job's timer (consumed grace);
			// only evict when nothing replaced this one in the meantime.
			void inFlight.then(() => {
				if (this.#evictionTimers.get(jobId) === timer) this.#evictJob(jobId);
			});
		}, delay);
		timer.unref();
		this.#evictionTimers.set(jobId, timer);
	}

	#clearEvictionTimers(): void {
		for (const timer of this.#evictionTimers.values()) {
			clearTimeout(timer);
		}
		this.#evictionTimers.clear();
	}

	#filterDeliveries(filter?: AsyncJobFilter): AsyncJobDelivery[] {
		return this.#deliveries.filter(
			delivery => (!filter || delivery.ownerId === filter.ownerId) && !this.#isDeliveryDropped(delivery),
		);
	}

	#filterInFlightDeliveries(filter?: AsyncJobFilter): AsyncJobDelivery[] {
		return this.#inFlightDeliveries.filter(
			delivery => (!filter || delivery.ownerId === filter.ownerId) && !this.#isDeliveryDropped(delivery),
		);
	}

	async #deliverNextFiltered(filter: AsyncJobFilter, deadline: number): Promise<boolean> {
		while (true) {
			let selected: AsyncJobDelivery | undefined;
			for (const delivery of this.#deliveries) {
				if (delivery.ownerId !== filter.ownerId) continue;
				if (this.#isDeliveryDropped(delivery)) continue;
				if (!selected || delivery.nextAttemptAt < selected.nextAttemptAt) {
					selected = delivery;
				}
			}

			if (!selected) {
				const inFlight = this.#filterInFlightDeliveries(filter);
				if (inFlight.length === 0) return true;
				return this.#waitForDeliveryPromise(inFlight[0]?.promise, deadline);
			}

			const now = Date.now();
			if (selected.nextAttemptAt > now) {
				if (selected.nextAttemptAt > deadline) return false;
				await this.#waitForDeliveryQueueChange(selected.nextAttemptAt - now);
				continue;
			}

			const index = this.#deliveries.indexOf(selected);
			if (index === -1) continue;
			this.#deliveries.splice(index, 1);
			this.#notifyDeliveryQueueChanged();
			if (this.#isDeliveryDropped(selected)) continue;

			return this.#waitForDeliveryPromise(this.#deliverDelivery(selected), deadline);
		}
	}

	isDeliverySuppressed(jobId: string, registration?: string): boolean {
		if (registration !== undefined && !this.#isLiveRef({ id: jobId, registration })) {
			// The row of that registration is gone: the id's marks are another row's, or nobody's. Only a pending
			// delivery that kept its result ({@link EvictedResult}) still carries it.
			const evicted = this.#evictedResult(registration);
			return evicted === undefined || evicted.acknowledged;
		}
		const job = this.#jobs.get(jobId);
		return this.#isDeliveryIdSuppressed(jobId) || (job !== undefined && this.#silentResults.has(job));
	}

	#isDeliveryIdSuppressed(jobId: string): boolean {
		return this.#suppressedDeliveries.has(jobId) || this.#watchedJobs.has(jobId);
	}

	/** Whether `delivery`'s push was acknowledged or is watched: by its own result's marks once its row is evicted. */
	#isDeliveryAcknowledged(delivery: AsyncJobDelivery): boolean {
		return delivery.evicted ? delivery.evicted.acknowledged : this.#isDeliveryIdSuppressed(delivery.jobId);
	}

	/** Whether `delivery` must not reach a sink: its push is acknowledged or watched, or its registration retired. */
	#isDeliveryDropped(delivery: AsyncJobDelivery): boolean {
		return this.#isDeliveryAcknowledged(delivery) || this.isRegistrationRetired(delivery.registration);
	}

	/** Whether `delivery` carries the result of `job`'s own registration, not of an earlier job that had its id. */
	#isDeliveryOf(delivery: AsyncJobDelivery, job: AsyncJob): boolean {
		return delivery.jobId === job.id && delivery.registration === job.registration;
	}

	/** The row under `delivery`'s id while that row is still the one of `delivery`'s registration. */
	#deliveryRow(delivery: AsyncJobDelivery): AsyncJob | undefined {
		const job = this.#jobs.get(delivery.jobId);
		return job && this.#isDeliveryOf(delivery, job) ? job : undefined;
	}

	/** Whether a delivery of `job`'s own registration is queued or in flight. */
	#hasPendingDelivery(job: AsyncJob): boolean {
		return (
			this.#deliveries.some(delivery => this.#isDeliveryOf(delivery, job)) ||
			this.#inFlightDeliveries.some(delivery => this.#isDeliveryOf(delivery, job))
		);
	}

	/**
	 * True while a settled job's completion is queued or in flight — its push
	 * is on the way rather than lost. A `wait` that returns such a result
	 * handed it over first; the delivery it raced is not a missed push
	 * (#16052). Watch suppression is not consulted: `watchJobs` blocks new
	 * enqueue attempts, but a push already queued or in flight when the watch
	 * began is still on the way, and treating it as lost mislabels the result
	 * this snapshot hands over (#18635). While a row holds `jobId`, only a
	 * delivery of that row's registration counts: an earlier job's push under
	 * the same id is not this job's.
	 */
	isDeliveryPending(jobId: string): boolean {
		const job = this.#jobs.get(jobId);
		if (job) return this.#hasPendingDelivery(job);
		return (
			this.#deliveries.some(delivery => delivery.jobId === jobId) ||
			this.#inFlightDeliveries.some(delivery => delivery.jobId === jobId)
		);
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

	/** Queue the delivery of settled `job`'s result: its text, or its error's for a failure or a run's own cancel. */
	#enqueueDelivery(job: AsyncJob): void {
		// Skip delivery if already acknowledged, or retired with its owner's transcript
		if (this.isDeliverySuppressed(job.id) || this.isRegistrationRetired(job.registration)) {
			return;
		}
		const messageOwners = this.#messageOwners.get(job);
		const messageOwner = this.#liveMessageOwner(messageOwners);
		if (messageOwner) this.#handRowOn(job, messageOwner);
		const result = rowResults.get(job);
		this.#queueDelivery({
			jobId: job.id,
			registration: job.registration,
			text: (job.status === "completed" ? result?.text : result?.error) ?? "",
			attempt: 0,
			nextAttemptAt: Date.now(),
			ownerId: job.ownerId,
			...(job.ownerInstanceId ? { ownerInstanceId: job.ownerInstanceId } : {}),
			...(job.ownerConversation ? { ownerConversation: job.ownerConversation } : {}),
			messageOwners,
			jobSnapshot: {
				type: job.type,
				status: job.status,
				startTime: job.startTime,
				endTime: job.endTime,
				label: job.label,
				intent: job.intent,
				agentId: job.agentId,
				agentOutputPublished: job.agentOutputPublished,
				latestDetails: job.latestDetails,
			},
		});
		this.#ensureDeliveryLoop();
	}

	#ensureDeliveryLoop(): void {
		if (this.#deliveryLoop) {
			return;
		}

		this.#deliveryLoop = this.#runDeliveryLoop()
			.catch(error => {
				logger.error("Async job delivery loop crashed", { error: String(error) });
			})
			.finally(() => {
				this.#deliveryLoop = undefined;
				if (this.#deliveries.length > 0) {
					this.#ensureDeliveryLoop();
				}
			});
	}

	async #runDeliveryLoop(): Promise<void> {
		while (this.#deliveries.length > 0) {
			const delivery = this.#deliveries[0];
			if (this.#isDeliveryDropped(delivery)) {
				this.#deliveries.shift();
				continue;
			}
			const waitMs = delivery.nextAttemptAt - Date.now();
			if (waitMs > 0) {
				await this.#waitForDeliveryQueueChange(waitMs);
				continue;
			}
			if (this.#deliveries[0] !== delivery) {
				continue;
			}
			if (this.#isDeliveryDropped(delivery)) {
				this.#deliveries.shift();
				continue;
			}

			this.#deliveries.shift();
			void this.#deliverDelivery(delivery);
		}
	}

	/**
	 * Resolve the sink for one delivery attempt: owned deliveries route ONLY to
	 * their owner's registered sink (a missing sink dead-letters — never the
	 * default, which would misroute a dead owner's result into another
	 * session); unowned deliveries use the constructor default. Resolved per
	 * attempt so a sink registered between retries (e.g. a revived session)
	 * picks up the retry.
	 */
	#resolveDeliverySink(ownerId: string | undefined): AsyncJobDeliverySink | undefined {
		if (ownerId !== undefined) return this.#deliverySinks.get(ownerId);
		return this.#onJobComplete;
	}

	#deliverDelivery(delivery: AsyncJobDelivery): Promise<void> {
		if (this.isRegistrationRetired(delivery.registration)) {
			// Retired with its owner's transcript: it settles as a suppressed delivery would, unseen by any sink.
			delivery.promise = Promise.resolve();
			this.#notifyDeliverySettled(delivery);
			this.#pruneRetired(delivery.registration);
			return delivery.promise;
		}
		const messageOwner = this.#liveMessageOwner(delivery.messageOwners);
		// The owner's session is in a transition that can still roll back: whether its conversation keeps the notice is
		// decided at the transition's end, not by the id the transition installed meanwhile.
		const transitionEnd = messageOwner && this.#sinkConversations.get(messageOwner.sink)?.transitionEnd?.();
		if (transitionEnd) return this.#deliverAfterTransition(delivery, transitionEnd);
		const sink =
			delivery.messageOwners === undefined ? this.#resolveDeliverySink(delivery.ownerId) : messageOwner?.sink;
		// A result another route already claimed (a `wait` recovered it, its report is on its way) is not handed over,
		// and its row keeps the owner it has: an attempt that hands over nothing changes no owner.
		const ref: AsyncJobResultRef = { id: delivery.jobId, registration: delivery.registration };
		const held = delivery.evicted ? delivery.evicted.claim : this.#claimOf(ref);
		if (held && held.registration === delivery.registration) {
			delivery.promise = Promise.resolve();
			this.#notifyDeliverySettled(delivery);
			return delivery.promise;
		}
		if (messageOwner && delivery.messageOwners) {
			this.#handMessageJob(delivery, messageOwner);
			// The rest of the route stays: a sink that checks its instance itself can still refuse on its own thread.
			delivery.messageOwners = delivery.messageOwners.slice(delivery.messageOwners.indexOf(messageOwner));
			// Also the row the result keeps once retention evicted it: the sink and the owner's claim read that row.
			// It goes on as every row does, by the hand-off: the owner it reaches is told of a promise still out.
			const job = this.#deliveryRow(delivery) ?? delivery.evicted?.row;
			if (job) {
				this.#handRowOn(job, messageOwner);
				this.#messageOwners.set(job, delivery.messageOwners);
			}
		}
		if (delivery.messageOwners !== undefined && !messageOwner) {
			// Neither the sending conversation nor an ancestor captured with it takes the notice: it goes to no other
			// agent. The job row keeps the result until retention eviction.
			logger.warn("Async job failure notice dropped: neither its sender nor a captured ancestor takes it", {
				jobId: delivery.jobId,
				ownerId: delivery.ownerId,
			});
			delivery.promise = Promise.resolve();
			this.#notifyDeliverySettled(delivery);
			return delivery.promise;
		}
		// The owner instance the delivery carries from its queueing: also after the job row was evicted, and
		// also for the live message owner this call just re-picked.
		if (sink && !sinkTakesJob(delivery, this.#sinkConversations.get(sink))) {
			// The owner's name now belongs to another conversation than the one this result is for, or that
			// conversation's branch no longer holds the turn that asked: it is not handed to that one. The job row
			// keeps the result until retention eviction, and the owner's name gets it by IRC, marked as a report for
			// the conversation it was bound to.
			logger.warn("Async job delivery refused: the owner's name holds another conversation", {
				jobId: delivery.jobId,
				ownerId: delivery.ownerId,
			});
			reportUndeliveredOwnerResult({ ...delivery, id: delivery.jobId, agentId: delivery.jobSnapshot.agentId }, this);
			delivery.promise = Promise.resolve();
			this.#notifyDeliverySettled(delivery);
			return delivery.promise;
		}
		if (!sink) {
			// Dead-letter: owned delivery with no live sink (session disposed or
			// parked), or unowned delivery with no default sink. Drop it — the
			// job row keeps its result/error text until retention eviction, so
			// the outcome stays inspectable via job queries and agent:// reads. A
			// result bound to an owner conversation also goes to the owner's name
			// by IRC, marked: no sink took it for that conversation.
			logger.warn("Async job delivery dead-lettered: no delivery sink", {
				jobId: delivery.jobId,
				ownerId: delivery.ownerId,
			});
			reportUndeliveredOwnerResult({ ...delivery, id: delivery.jobId, agentId: delivery.jobSnapshot.agentId }, this);
			delivery.promise = Promise.resolve();
			this.#notifyDeliverySettled(delivery);
			return delivery.promise;
		}
		const promise = (async () => {
			this.#inFlightDeliveries.push(delivery);
			let outcome: AsyncJobDeliveryOutcome | "failed" = "failed";
			let owed = false;
			// Every step below touches the row under this id only while it is still this delivery's
			// registration's: once retention or a retirement evicted it, a later job may hold the id.
			try {
				// The row of this result, the row it kept once retention evicted it, or its snapshot: never a later
				// job's row. A session's sink takes the result's claim as its yield queue injects it (`claimResult`,
				// route `delivery`).
				outcome = await sink(
					delivery.jobId,
					delivery.text,
					this.#deliveryRow(delivery) ?? delivery.evicted?.row ?? this.#reconstructEvictedJob(delivery),
				);
				// A sink that refused the result sent it on: a message's notice goes on to the next owner captured with
				// it, and any other result by the sink's marked owner report, under the result's claim. A session's sink
				// that refused after its injection took the claim (the session closed, or left the conversation, before
				// the notice reached its transcript) hands that claim back first, as a failed injection does.
				if (outcome === DELIVERY_REFUSED) {
					this.#handBackInjectionClaim(ref, delivery);
					this.#refuseDelivery(delivery, sink);
				}
				// A sink that withheld the result put nothing in its conversation: a push a watch alone suppressed is
				// still owed, and takes no claim below.
				if (outcome === DELIVERY_WITHHELD) owed = this.#withholdDelivery(delivery);
			} catch (error) {
				// An injection that took the claim and then failed hands it back with the attempt.
				this.#handBackInjectionClaim(ref, delivery);
				delivery.attempt += 1;
				delivery.lastError = error instanceof Error ? error.message : String(error);
				delivery.nextAttemptAt = Date.now() + this.#getRetryDelay(delivery.attempt);
				// A result whose row retention evicted is retried while the delivery still carries it, for one more
				// retention window: an injection that refused it (its conversation changing) leaves it pending.
				const carried =
					delivery.evicted !== undefined && Date.now() - delivery.evicted.evictedAt < this.#retentionMs;
				if (!this.#isDeliveryDropped(delivery) && (this.#deliveryRow(delivery) || carried)) {
					this.#queueDelivery(delivery);
				}
				logger.warn("Async job completion delivery failed", {
					jobId: delivery.jobId,
					attempt: delivery.attempt,
					nextRetryAt: delivery.nextAttemptAt,
					error: delivery.lastError,
				});
			} finally {
				const index = this.#inFlightDeliveries.indexOf(delivery);
				if (index !== -1) this.#inFlightDeliveries.splice(index, 1);
				if (this.#deliveries.length > 0) this.#ensureDeliveryLoop();
				// A retired result's parked receipt has settled: nothing carries its registration if no row does.
				this.#pruneRetired(delivery.registration);
			}
			const row = this.#deliveryRow(delivery);
			// A refused result went on in `#refuseDelivery`, and an owed one waits for its watch or went again in
			// `#withholdDelivery`: neither takes a claim here, and the row keeps its full retention.
			const delivered = outcome !== "failed" && outcome !== DELIVERY_REFUSED && !owed;
			if (delivered && row) {
				// A sink that took the result without the claim (one that is not a session's, or a session that dropped a
				// result of another kind than a message as it closed, retired with its conversation) holds it now. Either
				// way the claim holds for good once the attempt left #inFlightDeliveries, so it can arm the short eviction
				// grace; a later job that took the id keeps its own.
				if (!this.#claims.has(delivery.jobId)) this.#takeClaim(row, "delivered", undefined);
				else if (this.isJobResultConsumed(delivery.jobId)) {
					this.#scheduleEviction(delivery.jobId, this.#consumedResultEvictionMs);
				}
			}
			// The result reached the owner: a withdrawal no mailbox kept for it goes with it ({@link #ownerReached}).
			if (outcome !== "failed" && outcome !== DELIVERY_REFUSED) this.#ownerReached(delivery.ownerId);
			this.#notifyDeliverySettled(delivery);
		})();
		delivery.promise = promise;
		return promise;
	}

	/**
	 * Hold `delivery` until `transitionEnd`: its notice owner's session ended the transition it is in, by its commit
	 * or its rollback. Meanwhile it counts as in flight, where a commit's hand-on finds it and gives it, and the row
	 * it keeps, to the next owner captured with it ({@link #handoffMessageJobs}). Then it goes to the queue again, and
	 * the next attempt picks its owner from what the transition left: the next owner after a commit, the same one
	 * after a rollback.
	 */
	#deliverAfterTransition(delivery: AsyncJobDelivery, transitionEnd: Promise<void>): Promise<void> {
		const promise = (async () => {
			this.#inFlightDeliveries.push(delivery);
			try {
				await transitionEnd;
			} catch (error) {
				logger.warn("Async job delivery: the wait for an owner's transition failed", {
					jobId: delivery.jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				const index = this.#inFlightDeliveries.indexOf(delivery);
				if (index !== -1) this.#inFlightDeliveries.splice(index, 1);
			}
			if (this.#isDeliveryDropped(delivery)) {
				this.#notifyDeliverySettled(delivery);
			} else {
				delivery.nextAttemptAt = Date.now();
				this.#queueDelivery(delivery);
				this.#ensureDeliveryLoop();
			}
			this.#pruneRetired(delivery.registration);
		})();
		delivery.promise = promise;
		return promise;
	}

	/** Hand back the claim an attempt's injection took on `delivery`'s result (`delivered`), when it took no result. */
	#handBackInjectionClaim(ref: AsyncJobResultRef, delivery: AsyncJobDelivery): void {
		const claim = this.#claimOf(ref);
		if (claim?.holder === "delivered" && claim.registration === delivery.registration) this.#setClaim(ref, undefined);
	}

	/**
	 * `delivery`'s sink withheld its result ({@link DELIVERY_WITHHELD}): the push was suppressed when it looked, and it
	 * put nothing in its conversation. Returns whether the result is still owed: its push was not taken (acknowledged,
	 * or silent), only watched. A push the watch still holds goes when the watch ends (`unwatchJobs`). A watch that
	 * ended while the sink held the attempt queued nothing again, as the attempt was in flight: the push goes again
	 * now, unless its registration was retired.
	 */
	#withholdDelivery(delivery: AsyncJobDelivery): boolean {
		if (this.#isPushTaken(delivery)) return false;
		if (!this.#isDeliveryDropped(delivery)) {
			delivery.nextAttemptAt = Date.now();
			this.#queueDelivery(delivery);
		}
		return true;
	}

	/**
	 * Whether `delivery`'s push was taken, not only watched: acknowledged by a wait or a consume, or silent. Read from
	 * the result the delivery kept once its row was evicted ({@link EvictedResult}), else from its row's id.
	 */
	#isPushTaken(delivery: AsyncJobDelivery): boolean {
		if (delivery.evicted) return delivery.evicted.acknowledged;
		const row = this.#deliveryRow(delivery);
		return this.#suppressedDeliveries.has(delivery.jobId) || (row !== undefined && this.#silentResults.has(row));
	}

	/**
	 * `sink` did not take the result: it found on its own thread that its name delivers into another conversation than
	 * the one this result is for, or its session closed, or left that conversation, before a message's notice reached
	 * the transcript. A message's notice goes on to the next owner captured with it, at once, also once its row was
	 * evicted (the route is the delivery's own), unless its id is acknowledged or its registration retired. Any other
	 * result went by the sink's marked owner report, under the result's claim.
	 */
	#refuseDelivery(delivery: AsyncJobDelivery, sink: AsyncJobDeliverySink): void {
		logger.warn("Async job delivery refused by its sink: the owner's name holds another conversation, or closed", {
			jobId: delivery.jobId,
			ownerId: delivery.ownerId,
		});
		const route = delivery.messageOwners;
		// An attempt acknowledged while the sink held it stays acknowledged after the row's eviction cleared its id:
		// the result it keeps carries the acknowledgement ({@link EvictedResult}).
		if (route === undefined || this.#isDeliveryDropped(delivery)) return;
		delivery.messageOwners = route.slice(route.findIndex(owner => owner.sink === sink) + 1);
		const job = this.#deliveryRow(delivery) ?? delivery.evicted?.row;
		if (job) this.#messageOwners.set(job, delivery.messageOwners);
		delivery.nextAttemptAt = Date.now();
		this.#queueDelivery(delivery);
	}

	#notifyDeliverySettled(delivery: AsyncJobDelivery): void {
		if (delivery.ownerId === undefined) return;
		for (const listener of this.#deliverySettleListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("Async job delivery settle listener failed", {
					jobId: delivery.jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/**
	 * Rebuild a minimal {@link AsyncJob} from a delivery's enqueue-time
	 * snapshot when the live job row was already evicted by the time this
	 * delivery attempt runs (retention elapsed while delivery kept retrying),
	 * or a later job took its id. Lets the sink still render `type`/`label`
	 * and read the result's registration instead of silently losing them. It
	 * holds no result: the delivery hands the sink its text.
	 */
	#reconstructEvictedJob(delivery: AsyncJobDelivery): AsyncJob {
		const snapshot = delivery.jobSnapshot;
		return {
			id: delivery.jobId,
			registration: delivery.registration,
			type: snapshot.type,
			status: snapshot.status,
			startTime: snapshot.startTime,
			endTime: snapshot.endTime,
			label: snapshot.label,
			intent: snapshot.intent,
			abortController: new AbortController(),
			promise: Promise.resolve(),
			agentId: snapshot.agentId,
			agentOutputPublished: snapshot.agentOutputPublished,
			latestDetails: snapshot.latestDetails,
			...(delivery.ownerId !== undefined ? { ownerId: delivery.ownerId } : {}),
			...(delivery.ownerInstanceId ? { ownerInstanceId: delivery.ownerInstanceId } : {}),
			...(delivery.ownerConversation ? { ownerConversation: delivery.ownerConversation } : {}),
		};
	}

	#queueDelivery(delivery: AsyncJobDelivery): void {
		const index = this.#deliveries.findIndex(candidate => candidate.nextAttemptAt > delivery.nextAttemptAt);
		if (index === -1) this.#deliveries.push(delivery);
		else this.#deliveries.splice(index, 0, delivery);
		this.#notifyDeliveryQueueChanged();
	}

	async #waitForDeliveryQueueChange(delayMs: number): Promise<void> {
		const timerElapsed = Promise.withResolvers<void>();
		const timer = setTimeout(timerElapsed.resolve, delayMs);
		timer.unref();
		try {
			await Promise.race([timerElapsed.promise, this.#deliveryQueueChanged.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	#notifyDeliveryQueueChanged(): void {
		this.#deliveryQueueChanged.resolve();
		this.#deliveryQueueChanged = Promise.withResolvers<void>();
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

	#getRetryDelay(attempt: number): number {
		const exp = Math.min(Math.max(attempt - 1, 0), 8);
		const backoffMs = DELIVERY_RETRY_BASE_MS * 2 ** exp;
		const jitterMs = Math.floor(Math.random() * DELIVERY_RETRY_JITTER_MS);
		return Math.min(DELIVERY_RETRY_MAX_MS, backoffMs + jitterMs);
	}
}
