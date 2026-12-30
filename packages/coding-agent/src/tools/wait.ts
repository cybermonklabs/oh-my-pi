import { type } from "@oh-my-pi/omptype";
import {
	type AgentTool,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	TOOL_INTERRUPT_ABORT_REASON,
} from "@oh-my-pi/pi-agent-core";
import { formatDuration, prompt } from "@oh-my-pi/pi-utils";
import { IrcBus, type IrcWaitFilter, ircWaitAccepts } from "../irc/bus";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import waitDescription from "../prompts/tools/wait.md" with { type: "text" };
import waitIdleTemplate from "../prompts/tools/wait-idle.md" with { type: "text" };
import type { ToolSession } from ".";
import type { AsyncJob, AsyncJobManagerApi, ResultViewer } from "../async/job-manager";
import { buildJobResult, settledJobIds, snapshotJobs, undeliveredJobs } from "../async/job-control";
import { hasLiveOwnedService, listServicesTolerant, waitForOwnedServiceCompletion } from "../launch/services";
import { drainPendingInbox, messageResult } from "../irc/messaging";
import { holdsAnAsk } from "../irc/owner-report";
import { USER_AWAIT_ID } from "../registry/agent-awaits";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import type { CoordinationDetails } from "@oh-my-pi/pi-tui/tools/wait";
import { throwIfAborted } from "./tool-errors";

import { cfgLaunchEnabled } from "./settings";

const waitSchema = type({});
/**
 * Windows (ms) a blocking wait gives its first wake before it returns with
 * nothing new. Each back-to-back idle wait climbs one rung, so the agent gets
 * its turn back early while work warms up, and a wait loop backs off.
 */
const WAIT_LADDER_MS = [5_000, 10_000, 30_000, 60_000, 300_000] as const;
/** A gap this long since the last idle wait returned means the agent worked in between: the ladder restarts at the floor. */
const WAIT_LADDER_RESET_MS = 60_000;
/** First rung whose elapsed window appends the progress reminder: one idle wait is patience, a second back-to-back is a loop. */
const WAIT_NOTICE_RUNG = 1;
/** After one watched job settles, keep collecting briefly so near-simultaneous completions share one wait result. */
const WAIT_SETTLE_WINDOW_MS = 1500;
const PROGRESS_INTERVAL_MS = 500;

/** Back-to-back waits that each elapsed with nothing new. */
interface IdleStreak {
	/** Rung of the latest elapsed wait. */
	rung: number;
	/** When the latest elapsed wait returned. */
	endedAt: number;
	/** Window time spent across the streak. */
	waitedMs: number;
}

/** The ladder window one wait call blocks in, kept when a reply wait hands over to the job that answers it. */
interface WaitWindow {
	rung: number;
	/** The idle streak the window extends, if it climbed one. */
	streak: IdleStreak | undefined;
	/** Epoch ms when the window elapses. */
	deadlineAt: number;
}

/**
 * `jobs` without those that are not the conversation of `self`'s: bound to another session instance
 * (`AsyncJob.ownerInstanceId`), or asked for only by turns a leaf move took off its branch (`holdsAnAsk`; a handle
 * that cannot place an entry keeps the job, and the result's claim checks it again where it can).
 */
function forCallerInstance<T extends Pick<AsyncJob, "ownerInstanceId" | "ownerConversation">>(
	jobs: T[],
	self: AgentSessionHandle | undefined,
): T[] {
	const instanceId = self?.instanceId;
	return jobs.filter(job => {
		if (instanceId !== undefined && job.ownerInstanceId !== undefined && job.ownerInstanceId !== instanceId) {
			return false;
		}
		return holdsAnAsk(job.ownerConversation, self?.holdsEntry?.bind(self));
	});
}

/**
 * `jobs` whose settled result the conversation of `self` may take, as the claim decides it
 * ({@link AsyncJobManagerApi.resultIsOpenTo}): one bound to another conversation of the caller's name is not this
 * caller's, while one whose report was lost is open to whichever conversation of that name the owner was told in.
 * This wait reaches a settled job by its identity and leaves who may take its result to the claim, so its own
 * filter cannot drop a job the claim would hand over.
 */
function forCallerResult(
	manager: AsyncJobManagerApi,
	jobs: AsyncJob[],
	self: AgentSessionHandle | undefined,
): AsyncJob[] {
	const viewer: ResultViewer = { instanceId: self?.instanceId, holdsEntry: self?.holdsEntry?.bind(self) };
	return jobs.filter(job => manager.resultIsOpenTo({ id: job.id, registration: job.registration }, viewer));
}

/** Registrations of `ownerId`'s jobs that have already settled: results a call starting now does not hand over. */
function settledRegistrations(manager: AsyncJobManagerApi, ownerId: string | undefined): Set<string> {
	return new Set(
		manager
			.getAllJobs({ ownerId })
			.flatMap(job => (job.status !== "running" && job.registration !== undefined ? [job.registration] : [])),
	);
}

/**
 * Jobs of the agents `asked` whose results answer the caller's conversation `instanceId`, other than results
 * already consumed or settled before the call started (`settled`, by registration: an evicted job's id can be
 * taken again): the job a wake turn the caller's question joined registers for that conversation, or binds to it,
 * after a reply wait began. Its result is the answer, so the wait returns it.
 */
function answerJobs(
	manager: AsyncJobManagerApi,
	senderId: string,
	instanceId: string | undefined,
	asked: readonly string[],
	settled: ReadonlySet<string> | undefined,
): AsyncJob[] {
	if (asked.length === 0) return [];
	return manager
		.getAllJobs({ ownerId: senderId })
		.filter(
			job =>
				job.agentId !== undefined &&
				asked.includes(job.agentId) &&
				(instanceId === undefined || job.ownerInstanceId === undefined || job.ownerInstanceId === instanceId) &&
				!(job.registration !== undefined && settled?.has(job.registration)) &&
				manager.resultClaimHolder(job.id) === undefined,
		);
}

interface WaitMessaging {
	registry: AgentRegistryApi;
	senderId: string;
	/** The caller's own session: its mail goes there, never to whichever session holds the caller's name now. */
	self?: AgentSessionHandle;
}

/**
 * Every message queued for the caller, oldest first: its bus mailbox and its
 * session inbox, plus `woke`, the message that ended the wait, if any. A wait
 * not already ending takes the inbox only when it holds a message that ends a
 * wait: broadcast legs and progress notes alone stay queued and inject as
 * asides once the wait returns. Mailbox mail (a failed live hand-off) reaches
 * the caller only through here, so it is always taken.
 */
function takeQueuedMessages(messaging: WaitMessaging, woke?: IrcMessage): IrcMessage[] {
	const { registry, senderId } = messaging;
	const bus = IrcBus.global();
	const queued = woke ? [woke] : [];
	// Mail addressed to another instance of the caller's name stays; the session checks what it gets again.
	const instanceId = messaging.self?.instanceId;
	for (let msg = bus.take(senderId, undefined, instanceId); msg;) {
		queued.push(msg);
		msg = bus.take(senderId, undefined, instanceId);
	}
	const wakes = queued.length > 0 ? undefined : (msg: IrcMessage) => ircWaitAccepts({ directOnly: true }, msg);
	queued.push(...drainPendingInbox(registry, senderId, messaging.self, wakes));
	// Bus ids are snowflakes: they order messages sent within one millisecond.
	return queued.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

interface PendingReplies {
	/** Agents asked that can still answer: running, holding the question for a turn of its own, or that promised a reply, and not blocked on the caller or the user. */
	from: string[];
	/** Of `from`, agents whose question the IRC bus holds until their model route's cooldown ends (`until`, epoch ms). */
	held: Array<{ to: string; until: number }>;
	/** Agents asked that cannot answer before the caller finishes (see `AgentAwaits.blocksOn`). */
	blocked: string[];
	/** Agents asked that cannot answer before the user does: a dialog of theirs waits on the user (`ask`, an approval). */
	onUser: string[];
	/** Agents asked whose turn ended without an answer, or that are gone. */
	stopped: string[];
}

/**
 * Agents the caller messaged during its current run that have not answered
 * yet, split by whether a reply can still come. A message back answers, and
 * so does a settled job of the agent the caller owns, which delivers its
 * result. A running agent, or one still holding the question for a turn of
 * its own (a subagent answers a message that reached it as it finished after
 * its result is out), can answer, and so can a live one that sent progress
 * promising a later reply. So can one whose question the IRC bus holds: it
 * took it, its run ended on a route stop, and the bus delivers it again once
 * the stop ends (`IrcBusApi.holdUndelivered`), also after it parked. Any
 * other idle agent has finished the turn it got the question in, and any
 * automatic reply (a woken subagent's relayed output) has arrived by then.
 * Only the caller's own conversation counts: a question another
 * conversation of its name asked, and a progress note or reply addressed to
 * one, are not the caller's to wait on.
 */
function pendingReplies(messaging: WaitMessaging): PendingReplies {
	const { registry, senderId } = messaging;
	const replies: PendingReplies = { from: [], held: [], blocked: [], onUser: [], stopped: [] };
	const since = registry.get(senderId)?.session?.runStartedAt ?? 0;
	const sends = IrcBus.global().unansweredSends(senderId, since, messaging.self?.instanceId);
	for (const { to, sentAt, promised, pendingReply, redelivering, heldUntil } of sends) {
		const session = registry.get(to)?.session;
		if (heldUntil !== undefined) replies.held.push({ to, until: heldUntil });
		// A held question, or one the bus is giving it again (it revives for that), can still get its answer.
		if (pendingReply || redelivering || heldUntil !== undefined) replies.from.push(to);
		else if (session && registry.awaits.blocksOn(to, senderId, sentAt)) replies.blocked.push(to);
		else if (session && registry.awaits.blocksOn(to, USER_AWAIT_ID, sentAt)) replies.onUser.push(to);
		else if (session && (promised || session.isStreaming || session.hasQueuedIrcFrom(senderId)))
			replies.from.push(to);
		else replies.stopped.push(to);
	}
	return replies;
}

/** Why a reply wait cannot (or can no longer) get its answer. */
function noReplyText(replies: PendingReplies): string {
	const ids = (list: string[]) => list.map(id => `\`${id}\``).join(", ");
	if (replies.blocked.length > 0) {
		return `${ids(replies.blocked)} cannot reply before you finish: it is waiting on your result. Finish without the answer.`;
	}
	if (replies.onUser.length > 0) {
		return `${ids(replies.onUser)} is waiting on the user and cannot reply until they answer. Go on without the answer; its reply, if it comes, arrives as a message.`;
	}
	if (replies.stopped.length > 0) {
		return `${ids(replies.stopped)} finished its turn without replying. Ask again, or finish without the answer.`;
	}
	return "no background job or service you started is running, and no agent you messaged this run owes a reply. Other agents' results and messages arrive on their own.";
}

/** The window a call's first block opens: one rung above `idle`'s while that streak is recent, else the floor. */
function openWindow(idle: IdleStreak | undefined): WaitWindow {
	const now = Date.now();
	const streak = idle && now - idle.endedAt < WAIT_LADDER_RESET_MS ? idle : undefined;
	const rung = streak ? Math.min(streak.rung + 1, WAIT_LADDER_MS.length - 1) : 0;
	return { rung, streak, deadlineAt: now + WAIT_LADDER_MS[rung] };
}

/**
 * The line an elapsed wait reports: the window it spent and the one a
 * back-to-back wait gets. A bare still-running snapshot reads as an empty
 * result, and agents then start `sleep` jobs to block for longer.
 */
function elapsedReport(what: string, rung: number): string {
	const next = WAIT_LADDER_MS[Math.min(rung + 1, WAIT_LADDER_MS.length - 1)];
	return `${what} within ${formatDuration(WAIT_LADDER_MS[rung])}; a back-to-back wait allows up to ${formatDuration(next)}.`;
}

/** Whether `session` has the `wait` tool active, so prompts may point blocked callers at it. */
export function hasWaitTool(session: ToolSession): boolean {
	return session.isToolActive?.("wait") ?? true;
}

/**
 * Blocks on background jobs and services the calling agent started, or on
 * the reply to a message it sent this run. Other agents' work never sustains
 * a wait: a peer owes no message. A reply wait ends once no agent asked can
 * still answer soon: each one finished its turn, is blocked on the caller
 * itself (the cycle that would park both sides), or is waiting on the user.
 * An agent asked whose answer comes as a job result for the caller's
 * conversation (its wake turn registers the job once the question joins the
 * turn, after the wait began) turns the reply wait into a wait on that job.
 * A watched job that another conversation of the caller's name asked for
 * meanwhile (a wake job rebound to it) is that conversation's when it
 * settles: the wait says it moved and leaves its result for that conversation.
 * With nothing new, a wait returns after a window from {@link WAIT_LADDER_MS}
 * that climbs across back-to-back idle waits. A direct message arriving
 * mid-wait ends any wait, returning every message queued by then. Broadcast
 * legs and progress notes ask the caller nothing, so they never end a wait
 * and inject as asides once it returns; the exception is a broadcast from an
 * agent a reply wait asked, which answers it (see `IrcBus.unansweredSends`).
 * A progress note leaves its sender's reply owed, so the reply wait goes on.
 */
export class WaitTool implements AgentTool<typeof waitSchema, CoordinationDetails> {
	readonly name = "wait";
	readonly label = "Wait";
	readonly summary = "Wait for the next result of a background job or service you started, or a reply you asked for";
	readonly description = prompt.render(waitDescription);
	readonly parameters = waitSchema;
	readonly strict = true;
	readonly interruptible = true;
	readonly handlesToolInterrupt = true;
	readonly approval = "read";
	readonly loadMode = "essential";
	readonly intent = "optional";
	#idle: IdleStreak | undefined;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		_params: typeof waitSchema.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<CoordinationDetails>,
	): Promise<AgentToolResult<CoordinationDetails>> {
		// Any wait ends the idle streak unless its window elapses too (`#elapsed`).
		const idle = this.#idle;
		this.#idle = undefined;
		const registry = this.session.agentRegistry;
		const senderId = this.session.getAgentId?.() ?? undefined;
		const messaging =
			registry && senderId ? { registry, senderId, self: this.session.getAgentSession?.() } : undefined;
		// Stamped once at entry, before any await: a job already settled here
		// was not handed over by this call (#16052).
		const callStartedAt = Date.now();
		const manager = this.session.asyncJobManager;
		const settledAtEntry = manager ? settledJobIds(manager, senderId) : undefined;
		const settledAtEntryRegistrations = manager ? settledRegistrations(manager, senderId) : undefined;

		if (messaging) {
			const queued = takeQueuedMessages(messaging);
			if (queued.length > 0) return messageResult(messaging.senderId, queued);
		}
		// Refreshes owned-service tracking only; jobs are in-process, so a hung
		// broker must not turn every wait into an error.
		if (cfgLaunchEnabled.get(this.session.settings)) {
			try {
				await listServicesTolerant(this.session, signal);
			} catch (error) {
				// An interrupt landing during the refresh (most often the notice
				// of the job this wait is for) ends the wait as one landing just
				// after it does: the checks below and the aborted wake path.
				if (signal?.reason !== TOOL_INTERRUPT_ABORT_REASON) throw error;
			}
			if (messaging) {
				const queued = takeQueuedMessages(messaging);
				if (queued.length > 0) return messageResult(messaging.senderId, queued);
			}
		}
		// A job bound to another conversation of the caller's name (a wake answer for an agent that held it
		// before) is not this caller's to wait on or read.
		const self = messaging?.self;
		const jobs = forCallerInstance(manager?.getRunningJobs({ ownerId: senderId }) ?? [], self);
		// An accepted completion whose delivery has not reached the transcript
		// yet (queued, parked on the yield queue, or skipped while an earlier
		// wait watched it) is exactly what this wait is for: return it now.
		const undelivered = manager ? forCallerResult(manager, undeliveredJobs(manager, senderId), self) : [];
		if (manager && undelivered.length > 0) {
			return buildJobResult(this.session, manager, "wait", [...undelivered, ...jobs], [], [], {
				startedAtMs: callStartedAt,
				settledAtEntry,
				instanceId: self?.instanceId,
			});
		}
		const serviceRunning = hasLiveOwnedService(this.session);
		if (jobs.length === 0 && !serviceRunning) {
			const replies = messaging
				? pendingReplies(messaging)
				: { from: [], held: [], blocked: [], onUser: [], stopped: [] };
			if (replies.from.length === 0) {
				// An idle poll, not a failure: flagged so the loop guard keeps counting
				// across it, unless an interrupt (news for the model) landed meanwhile
				// or the text names an agent asked that can no longer answer.
				const news =
					signal?.aborted || replies.blocked.length > 0 || replies.onUser.length > 0 || replies.stopped.length > 0;
				return {
					content: [{ type: "text", text: `Nothing to wait for: ${noReplyText(replies)}` }],
					details: { op: "wait", jobs: [] },
					...(news ? {} : { useless: true }),
				};
			}
		}
		return this.#blockUntilWake({
			jobs,
			manager,
			messaging,
			serviceRunning,
			idle,
			signal,
			onUpdate,
			startedAtMs: callStartedAt,
			settledAtEntry,
			settledAtEntryRegistrations,
		});
	}

	/**
	 * Block until an owned job settles, an owned service finishes, a direct message arrives, the ladder window elapses, or the call aborts.
	 * With neither jobs nor a service, the block is a reply wait: it also ends once no agent asked can still reply.
	 */
	async #blockUntilWake(args: {
		jobs: AsyncJob[];
		manager: AsyncJobManagerApi | undefined;
		messaging: WaitMessaging | undefined;
		serviceRunning: boolean;
		idle: IdleStreak | undefined;
		signal: AbortSignal | undefined;
		onUpdate: AgentToolUpdateCallback<CoordinationDetails> | undefined;
		/** Epoch ms when the enclosing `wait` call started; see {@link JobResultOptions.startedAtMs}. */
		startedAtMs: number;
		/** Jobs already settled when this call started; see {@link JobResultOptions.settledAtEntry}. */
		settledAtEntry: ReadonlySet<string> | undefined;
		/** Registrations of the caller's jobs already settled when this call started (see {@link answerJobs}). */
		settledAtEntryRegistrations: ReadonlySet<string> | undefined;
		/** The window of the reply wait this block takes over from; a call's first block opens its own. */
		window?: WaitWindow;
	}): Promise<AgentToolResult<CoordinationDetails>> {
		const { jobs, manager, messaging, serviceRunning, idle, signal, onUpdate, startedAtMs, settledAtEntry } = args;
		const ladder = args.window ?? openWindow(idle);
		const { rung, streak } = ladder;
		const watchedIds = jobs.map(job => job.id);
		manager?.watchJobs(watchedIds);
		const serviceAbort = new AbortController();
		const serviceLeg = serviceRunning ? waitForOwnedServiceCompletion(this.session, serviceAbort.signal) : undefined;
		const replyWait = messaging !== undefined && jobs.length === 0 && !serviceRunning;
		const asked = replyWait ? pendingReplies(messaging).from : [];
		const busAbort = new AbortController();
		// Only `busAbort` can reject this leg, and it fires once the wait has settled.
		// The wait takes a message only while the caller's session is still the conversation it was when the wait
		// started (E8's wait returns the message as its own result, so the check stands in for the session's
		// admission): a session that started another conversation meanwhile refuses it, and the sender is told.
		const self = messaging?.self;
		const waitInstance = self?.instanceId;
		const ownInstance: Pick<IrcWaitFilter, "instanceId" | "admit"> =
			self && waitInstance !== undefined
				? {
						instanceId: waitInstance,
						// A session that admits nothing now (a transition in progress, a `/clear` that could not
						// write its boundary) refuses with that reason, as its delivery path does: its sender must
						// not read that another session holds the name while this one still runs the conversation
						// the message was addressed to.
						admit: async () => {
							const refusal = self.ircAdmissionRefusal?.();
							if (refusal !== undefined) return { refused: refusal };
							return self.instanceId === waitInstance ? "injected" : "refused";
						},
					}
				: {};
		const busLeg = messaging
			? IrcBus.global()
					.wait(messaging.senderId, { directOnly: true, repliesFrom: asked, ...ownInstance }, 0, busAbort.signal)
					.catch(() => null)
			: undefined;
		// A reply wait re-checks whether an agent asked can still answer on
		// every block change (including an asked agent opening or closing a
		// dialog that waits on the user), status change, job settling, and end
		// of an asked agent's turn (after any automatic reply that turn owes has
		// been sent). An answer that comes as a job result ends it too: the wake
		// turn the question joined registers its job for this conversation, or
		// binds its job to it, only after the wait began.
		let noReply: PendingReplies | undefined;
		const replyGone = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		const unsubscribers: Array<() => void> = [];
		if (replyWait) {
			const checkReplies = () => {
				const answers = manager
					? answerJobs(manager, messaging.senderId, waitInstance, asked, args.settledAtEntryRegistrations)
					: [];
				if (answers.length > 0) {
					answered.resolve();
					return;
				}
				const replies = pendingReplies(messaging);
				if (replies.from.length > 0) return;
				noReply = replies;
				replyGone.resolve();
			};
			unsubscribers.push(messaging.registry.awaits.onChange(checkReplies));
			unsubscribers.push(messaging.registry.onChange(checkReplies));
			unsubscribers.push(IrcBus.global().onQueuedSendSettled(messaging.senderId, checkReplies));
			if (manager) unsubscribers.push(manager.onJobSettled(checkReplies));
			for (const id of asked) {
				const session = messaging.registry.get(id)?.session;
				if (!session) continue;
				// Every turn settles idle just ahead of its `agent_end`. Unlike `subscribe`, this does not
				// make an agent homed on another thread stream its whole event feed and view here.
				unsubscribers.push(
					session.subscribeRunState(state => {
						if (state === "idle") void session.waitForIrcReplies().then(checkReplies);
					}),
				);
			}
			// A remote receipt or alias check can settle between the snapshot and subscription.
			checkReplies();
		}
		// A wait that only these subagents' results can end blocks the caller on
		// them, which their own reply waits read. A bash job or service is
		// another way out, so such a wait blocks on no one.
		const watchedAgents = jobs.flatMap(job => (job.agentId ? [job.agentId] : []));
		const releaseHold =
			messaging && !serviceRunning && watchedAgents.length === jobs.length
				? messaging.registry.awaits.hold(messaging.senderId, watchedAgents, { interruptible: true })
				: undefined;
		const { promise: timeout, resolve: timedOut } = Promise.withResolvers<void>();
		// A block that takes over a reply wait's window ends when that window would have.
		const windowMs = args.window ? Math.max(0, ladder.deadlineAt - Date.now()) : WAIT_LADDER_MS[rung];
		const timer = setTimeout(timedOut, windowMs);
		const abort = Promise.withResolvers<void>();
		const onAbort = () => abort.resolve();
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		const emitProgress = () =>
			onUpdate?.({
				content: [{ type: "text", text: "" }],
				details: { op: "wait", jobs: snapshotJobs(this.session, jobs) },
			});
		const progressTimer = onUpdate && jobs.length > 0 ? setInterval(emitProgress, PROGRESS_INTERVAL_MS) : undefined;
		if (jobs.length > 0) emitProgress();
		let wake: "job" | "message" | "service" | "unanswerable" | "answered" | "timeout" | "abort";
		try {
			const otherLegs = [
				...(busLeg ? [busLeg.then(() => "message" as const)] : []),
				...(serviceLeg ? [serviceLeg.then(() => "service" as const)] : []),
				...(replyWait ? [replyGone.promise.then(() => "unanswerable" as const)] : []),
				...(replyWait ? [answered.promise.then(() => "answered" as const)] : []),
				timeout.then(() => "timeout" as const),
				abort.promise.then(() => "abort" as const),
			];
			wake = await Promise.race([...jobs.map(job => job.promise.then(() => "job" as const)), ...otherLegs]);
			if (wake === "job" && jobs.some(job => job.status === "running")) {
				const settle = Promise.withResolvers<void>();
				const settleTimer = setTimeout(settle.resolve, WAIT_SETTLE_WINDOW_MS);
				try {
					wake = await Promise.race([
						Promise.all(jobs.map(job => job.promise)).then(() => "job" as const),
						settle.promise.then(() => "job" as const),
						...otherLegs,
					]);
				} finally {
					clearTimeout(settleTimer);
				}
			}
		} finally {
			clearTimeout(timer);
			clearInterval(progressTimer);
			busAbort.abort();
			serviceAbort.abort();
			for (const unsubscribe of unsubscribers) unsubscribe();
			releaseHold?.();
			signal?.removeEventListener("abort", onAbort);
		}
		// Unwatch only after the result is built: a job recovered below is
		// consumed first, while one left unreported (message or interrupt won
		// the race) is re-enqueued for its ordinary async delivery.
		try {
			// A dequeued message wins a photo-finish with a job: the job remains
			// deliverable, whereas a lost message cannot be recovered from the bus.
			const message = await busLeg;
			if (message && messaging) return messageResult(messaging.senderId, takeQueuedMessages(messaging, message));
			if (signal?.aborted) {
				// Steering, a peer IRC, or a completion notice cut the wait short:
				// the designed wake path, so the message injects after a normal
				// result. Any other abort stops the run.
				if (signal.reason === TOOL_INTERRUPT_ABORT_REASON) {
					// A direct message queued in the session inbox (it missed the
					// bus waiter) is returned here rather than injected after.
					if (messaging) {
						const queued = takeQueuedMessages(messaging);
						if (queued.length > 0) return messageResult(messaging.senderId, queued);
					}
					// Not `useless`: a message woke the agent, which the loop guard
					// must treat as progress rather than an idle poll.
					return {
						content: [{ type: "text", text: "Wait interrupted by message." }],
						details: { op: "wait", jobs: [], interrupted: true },
					};
				}
				throwIfAborted(signal);
			}
			if (wake === "answered" && manager && messaging) {
				// The answer is a job result: wait on it as on any watched job, for the rest of this window. A result
				// its own push delivered meanwhile is no longer listed, so the caller gets it once.
				const { senderId } = messaging;
				const answers = answerJobs(manager, senderId, waitInstance, asked, args.settledAtEntryRegistrations);
				if (answers.length > 0) {
					const answerIds = new Set(answers.map(job => job.id));
					return this.#blockUntilWake({
						...args,
						jobs: answers,
						window: ladder,
						// They settled after the call started, whichever job held their ids before.
						settledAtEntry: settledAtEntry && new Set([...settledAtEntry].filter(id => !answerIds.has(id))),
					});
				}
				noReply = pendingReplies(messaging);
			}
			if (manager && jobs.length > 0) {
				// A watched job takes its result here only if it is still bound to this wait's conversation when it
				// settles. One that another conversation of the caller's name asked for meanwhile moved there: the
				// result reports only the move, and `unwatchJobs` below hands its delivery to that conversation.
				const result = buildJobResult(this.session, manager, "wait", jobs, [], [], {
					startedAtMs,
					settledAtEntry,
					instanceId: waitInstance,
				});
				if (wake === "timeout") {
					// The report is one text block (`buildJobResult`); the timeout line joins it.
					const report = result.content.find(block => block.type === "text")?.text ?? "";
					const text = `${report}\n\n${elapsedReport("No job finished", rung)}`;
					return this.#elapsed({ ...result, content: [{ type: "text", text }] }, rung, streak);
				}
				// A finished service is news even while every watched job still runs.
				if (wake !== "service") return result;
				const { useless: _idle, ...woke } = result;
				return woke;
			}
			if (wake === "timeout") {
				// An agent asked that holds the question until its route's cooldown ends answers late, not never.
				const held = (replyWait ? pendingReplies(messaging).held : []).map(
					({ to, until }) =>
						` \`${to}\` holds your question until its model route's cooldown ends at ${new Date(until).toISOString()}; its answer comes after that.`,
				);
				const text = replyWait
					? `${elapsedReport("No reply", rung)}${held.join("")}`
					: `${elapsedReport("No service finished", rung)} Read proc:// for status.`;
				// A wait that ran out with nothing to report is an idle poll.
				const result: AgentToolResult<CoordinationDetails> = {
					content: [{ type: "text", text }],
					details: { op: "wait", jobs: [] },
					useless: true,
				};
				return this.#elapsed(result, rung, streak);
			}
			return {
				content: [
					{
						type: "text",
						text:
							(wake === "unanswerable" || wake === "answered") && noReply
								? noReplyText(noReply)
								: "A service finished. Read proc:// for its status and output.",
					},
				],
				details: { op: "wait", jobs: [] },
			};
		} finally {
			manager?.unwatchJobs(watchedIds);
		}
	}

	/**
	 * End a wait whose window elapsed with nothing new: extend the idle streak
	 * and, from {@link WAIT_NOTICE_RUNG} on, append the reminder to get on with
	 * work that does not need the result instead of waiting again.
	 */
	#elapsed(
		result: AgentToolResult<CoordinationDetails>,
		rung: number,
		streak: IdleStreak | undefined,
	): AgentToolResult<CoordinationDetails> {
		const waitedMs = (streak?.waitedMs ?? 0) + WAIT_LADDER_MS[rung];
		this.#idle = { rung, endedAt: Date.now(), waitedMs };
		if (rung < WAIT_NOTICE_RUNG) return result;
		const notice = prompt.render(waitIdleTemplate, { waited: formatDuration(waitedMs) });
		return { ...result, content: [...result.content, { type: "text", text: notice }] };
	}
}
