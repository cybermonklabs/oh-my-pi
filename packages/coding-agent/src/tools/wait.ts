import { type } from "@oh-my-pi/omptype";
import {
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	TOOL_INTERRUPT_ABORT_REASON,
} from "@oh-my-pi/pi-agent-core";
import { formatDuration, logger, MAX_TIMER_DELAY_MS, prompt } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../irc/bus";
import { agentMesh } from "../irc/mesh";
import { parsePeerAddress } from "../irc/mesh-protocol";
import waitDescription from "../prompts/tools/wait.md" with { type: "text" };
import waitElapsedTemplate from "../prompts/tools/wait-elapsed.md" with { type: "text" };
import waitIdleTemplate from "../prompts/tools/wait-idle.md" with { type: "text" };
import waitIdleForkTemplate from "../prompts/tools/wait-idle-fork.md" with { type: "text" };
import type { ToolSession } from ".";
import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { collectElapsedTails, type ElapsedTails, tailCursors } from "../async/wait-output";
import {
	buildJobResult,
	buildJobResultAsync,
	describeEvictedJob,
	type JobResultOptions,
	leftWave,
	settledJobIds,
	settledJobIdsAsync,
	snapshotJobs,
	snapshotJobsAsync,
	stillRunning,
	undeliveredJobs,
	undeliveredJobsAsync,
	unwatchJobsOnMain,
	waveHeld,
} from "../async/job-control";
import {
	hasLiveOwnedService,
	listServicesTolerant,
	liveOwnedServiceNames,
	waitForOwnedServiceCompletion,
} from "../launch/services";
import { USER_AWAIT_ID } from "../registry/agent-awaits";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { PromptCacheEntry } from "../session/cache-warmer";
import { stalledWaiters } from "../session/stalled-waiters";
import { RpcTimeoutError } from "../thread/rpc";
import { RemoteAgentRegistry, RemoteIrcBus } from "../thread/services/agents-remote";
import { RemoteAsyncJob, RemoteAsyncJobManager } from "../thread/services/async-jobs-remote";
import type { IrcMessage } from "../irc/irc-types";
import { earlierCalls, everyCall } from "./earlier-calls";
import type { CoordinationDetails, JobSnapshot } from "./details/wait";
import { throwIfAborted } from "./tool-errors";

import { cfgLaunchEnabled, type WaitIdleTimeout, waitIdleTimeout } from "./settings";

const waitSchema = type({});
/**
 * Windows (ms) a blocking wait gives its first wake before it returns with
 * nothing new under `wait.idleTimeout: ladder` (the default; a job or service
 * wait otherwise takes the configured window, or none, every time; a reply or
 * parent wait always takes these). The first idle wait hands the agent its turn back early while
 * work warms up; a back-to-back idle wait means it has nothing else to do, so
 * it takes the top window, and keeps taking it while the waits stay
 * back-to-back. The first wait also skips the floor for a job that already
 * spent its foreground window, or for a job in the top-level interactive session.
 * Every idle return re-reads the whole prompt, and each one is a
 * request. Without a known prompt-cache lifetime, the top window stays inside
 * the shortest (5-minute) prompt-cache lifetime; when the session tracks a
 * longer cache lifetime (see {@link waitTopMs}), both job/service waits and
 * reply/parent waits stretch to `ttlMs - margin` (capped at 10m) so idle
 * returns still hit a warm cache with far fewer requests per hour of waiting
 * (live job progress still streams to the UI via `onUpdate` every 500ms).
 */
const WAIT_SHORT_MS = 5_000;
const WAIT_TOP_MIN_MS = 4 * 60_000;
/** How long before its cache entry expires a wait's top window returns. */
const WAIT_CACHE_MARGIN_MS = 60_000;
/** Longest top window of a wait, whatever the cache lifetime: how long a stuck job can go unnoticed. */
const WAIT_TOP_MAX_MS = 10 * 60_000;
/** A gap this long since the last idle wait returned means the agent worked in between: the ladder restarts at the floor. */
const WAIT_LADDER_RESET_MS = 60_000;
/** After one watched job settles, keep collecting briefly so near-simultaneous completions share one wait result. */
const WAIT_SETTLE_WINDOW_MS = 1500;
/** Coalesce job and widget change notifications at the wait card's update cadence. */
const PROGRESS_COALESCE_MS = 500;
/** How long after its row is evicted a job is still named by a wait that finds nothing to wait for. */
const RECENTLY_EVICTED_MS = 10 * 60_000;
/** Most evicted jobs such a wait names. */
const RECENTLY_EVICTED_SHOWN = 3;

/**
 * Top window of a blocking wait: the cache lifetime of the caller's latest
 * request less a margin, between the default 4m top window and
 * {@link WAIT_TOP_MAX_MS}; the default 4m top window without a known entry.
 */
function waitTopMs(entry: PromptCacheEntry | undefined): number {
	if (!entry) return WAIT_TOP_MIN_MS;
	return Math.min(Math.max(entry.ttlMs - WAIT_CACHE_MARGIN_MS, WAIT_TOP_MIN_MS), WAIT_TOP_MAX_MS);
}

/**
 * How long a wait on an agent's own jobs blocks with nothing new when the agent has nothing else to
 * do: the `wait.idleTimeout` duration, the ladder's top window, or no limit (undefined).
 */
export function jobWaitLimitMs(idleTimeout: WaitIdleTimeout, entry: PromptCacheEntry | undefined): number | undefined {
	if (idleTimeout === "none") return undefined;
	return idleTimeout === "ladder" ? waitTopMs(entry) : Math.min(idleTimeout, MAX_TIMER_DELAY_MS);
}

/** Back-to-back waits that each elapsed with nothing new. */
interface IdleStreak {
	/** When the latest elapsed wait returned. */
	endedAt: number;
	/** Window time spent across the streak. */
	waitedMs: number;
}

interface IdleSpan {
	ms: number;
	topMs: number;
	kind: "short" | "long" | "fixed";
}

interface WaitMessaging {
	registry: AgentRegistryApi;
	senderId: string;
	/** Set on a subagent worker: the registry and the IRC bus are main's, and each read of them is an awaited call. */
	onMain?: MainMessaging;
}

/** A subagent worker's proxies of main's registry and IRC bus. */
interface MainMessaging {
	registry: RemoteAgentRegistry;
	bus: RemoteIrcBus;
}

/** The caller's messaging state, with {@link WaitMessaging.onMain} set on a subagent worker. */
function waitMessaging(
	registry: AgentRegistryApi | undefined,
	senderId: string | undefined,
): WaitMessaging | undefined {
	if (!registry || !senderId) return undefined;
	const bus = IrcBus.global();
	return registry instanceof RemoteAgentRegistry && bus instanceof RemoteIrcBus
		? { registry, senderId, onMain: { registry, bus } }
		: { registry, senderId };
}

/**
 * Hands the caller's bus mail to its session, which injects each message as a
 * user turn once the wait returns; a wait result never carries a message, so
 * the model never mistakes one for tool output. The mail is `woke`, the
 * message that ended the wait, plus mailbox mail (a failed live hand-off,
 * which reaches the caller only through here). Returns the hand-off when a
 * message that ends a wait now waits for the caller: mail handed over here,
 * or a direct message already queued in its session. Peer broadcast legs and
 * progress notes queued there alone end nothing; they inject once the wait
 * returns. With no mail the check stays synchronous, so a wait registers its
 * bus waiter before a message sent right after the call can slip past it.
 */
function handOffMail(messaging: WaitMessaging, woke?: IrcMessage): Promise<boolean> | undefined {
	if (messaging.onMain) return handOffMailFromMain(messaging.senderId, messaging.onMain, woke);
	const inbox = messaging.registry.get(messaging.senderId)?.session;
	if (!inbox) return undefined;
	const bus = IrcBus.global();
	const mail = woke ? [woke] : [];
	for (let msg = bus.take(messaging.senderId); msg; msg = bus.take(messaging.senderId)) mail.push(msg);
	if (mail.length === 0) return inbox.hasIrcInterrupts() ? Promise.resolve(true) : undefined;
	return deliverMail(inbox, mail);
}

/**
 * {@link handOffMail} on a subagent worker, where the check itself is awaited calls to main; resolves whether mail
 * now waits for the caller. The bus waiter a wait registers next is a later call on the same link, which main
 * answers after these: a message that lands between the two is no loss. Main either hands it to the caller's
 * session, as an interrupt that ends the wait, or keeps it in the mailbox, which the waiter drains first.
 */
async function handOffMailFromMain(senderId: string, main: MainMessaging, woke?: IrcMessage): Promise<boolean> {
	const inbox = (await main.registry.getAsync(senderId))?.session;
	if (!inbox) return false;
	const mail = woke ? [woke] : [];
	for (let msg = await main.bus.takeAsync(senderId); msg; msg = await main.bus.takeAsync(senderId)) mail.push(msg);
	if (mail.length === 0) return inbox.hasIrcInterrupts();
	return deliverMail(inbox, mail);
}

/** Hands `mail` to `inbox` in send order. */
async function deliverMail(inbox: AgentSessionHandle, mail: IrcMessage[]): Promise<true> {
	// Bus ids are snowflakes: they order messages sent within one millisecond.
	mail.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	for (const msg of mail) await inbox.deliverIrcMessage(msg);
	return true;
}

/**
 * A wait cut short by news that injects right after it as its own turn: a
 * message, steering, or a completion notice. Not `useless`: the loop guard
 * must count it as progress, not an idle poll.
 */
function interruptedResult(): AgentToolResult<CoordinationDetails> {
	return {
		content: [{ type: "text", text: "Wait interrupted by message." }],
		details: { op: "wait", jobs: [], interrupted: true },
	};
}

/** An agent waiting on the caller, directly or through the agents `via` (nearest it first). */
interface BlockedOnCaller {
	id: string;
	via: readonly string[];
}

interface PendingReplies {
	/** Agents asked that can still answer: running, holding the question for a turn of its own, or that promised a reply and have something to wake them, and not blocked on the caller or the user; plus the caller's live parent (see {@link liveParent}). */
	from: string[];
	/** The caller's live parent, when it is in these lists without having been asked. */
	parent?: string;
	/** Agents asked that cannot answer before the caller acts: they wait on it (see `AgentAwaits.blockedVia`). */
	blocked: BlockedOnCaller[];
	/** Agents asked that cannot answer before the user does: a dialog of theirs waits on the user (`ask`, an approval), or a top-level agent is idle with nothing to wake it. */
	onUser: string[];
	/** Subagents that promised a reply, or the live parent, now idle with nothing to wake them but a message (see `AgentSessionHandle.hasPendingWake`). */
	stalled: string[];
	/** Agents asked whose turn ended without an answer, or that are gone. */
	stopped: string[];
	/** Agents asked that an extension runs elsewhere: they cannot message back; their turn results go to their owner. */
	elsewhere: string[];
}

/**
 * Agents the caller messaged during its current run that have not answered
 * yet, split by whether a reply can still come. A message back answers, and
 * so does a settled job of the agent the caller owns, which delivers its
 * result. A running agent, or one still holding the question for a turn of
 * its own (a subagent answers a message that reached it as it finished after
 * its result is out), can answer, and so can a live one that sent progress
 * promising a later reply while something can still wake it. Any other idle
 * agent has finished the turn it got the question in, and any automatic reply
 * (a woken subagent's relayed output) has arrived by then. An idle promiser
 * (or parent) with nothing to wake it acts only once messaged: a top-level
 * agent waits on the user, a subagent is stalled.
 */
function pendingReplies(messaging: WaitMessaging): PendingReplies {
	const { registry, senderId } = messaging;
	const replies: PendingReplies = { from: [], blocked: [], onUser: [], stalled: [], stopped: [], elsewhere: [] };
	const since = registry.get(senderId)?.session?.runStartedAt ?? 0;
	const asked = new Set<string>();
	const mesh = agentMesh();
	for (const { to, sentAt, promised, delivering } of IrcBus.global().unansweredSends(senderId, since)) {
		asked.add(to);
		if (delivering) {
			// Still being delivered (a parked agent is revived first): the agent sees it once delivered, and a failed
			// delivery tells the caller in a message.
			replies.from.push(to);
			continue;
		}
		const peer = mesh && parsePeerAddress(to);
		if (mesh && peer && !registry.get(to) && mesh.peer(peer.pid)) {
			// Another instance's agent: its state is not visible here, so a live instance can still answer.
			replies.from.push(to);
			continue;
		}
		const ref = registry.get(to);
		if (ref?.runsElsewhere) {
			replies.elsewhere.push(to);
			continue;
		}
		const session = ref?.session;
		const via = session ? registry.awaits.blockedVia(to, senderId, sentAt) : undefined;
		if (!ref || !session) replies.stopped.push(to);
		else if (via) replies.blocked.push({ id: to, via });
		else if (registry.awaits.blocksOn(to, USER_AWAIT_ID, sentAt)) replies.onUser.push(to);
		else if (session.isStreaming || session.hasQueuedIrcFrom(senderId)) replies.from.push(to);
		else if (!promised) replies.stopped.push(to);
		else if (session.hasPendingWake) replies.from.push(to);
		else (ref.kind === "main" ? replies.onUser : replies.stalled).push(to);
	}
	const parent = liveParent(messaging);
	const parentRef = parent ? registry.get(parent) : undefined;
	if (parent && parentRef && !asked.has(parent)) {
		replies.parent = parent;
		// Sent at 0: any block of the parent's counts, even one a message could end,
		// since the caller is waiting rather than sending one.
		const via = registry.awaits.blockedVia(parent, senderId, 0);
		if (via) replies.blocked.push({ id: parent, via });
		else if (registry.awaits.blocksOn(parent, USER_AWAIT_ID, 0)) replies.onUser.push(parent);
		else if (parentRef.session?.hasPendingWake) replies.from.push(parent);
		else (parentRef.kind === "main" ? replies.onUser : replies.stalled).push(parent);
	}
	return replies;
}

/** Where {@link pendingReplies} files one agent. */
type ReplyVerdict =
	| { list: "from" | "onUser" | "stalled" | "stopped" | "elsewhere" }
	| { list: "blocked"; via: readonly string[] };

/**
 * {@link pendingReplies} on a subagent worker, where the registry, the awaits table, the IRC bus and every session
 * homed elsewhere are main's: each read is an awaited call. The agents asked are read together; each lands in the
 * list the blocking reads would put it in, in the same order.
 */
async function pendingRepliesFromMain(messaging: WaitMessaging, main: MainMessaging): Promise<PendingReplies> {
	const { senderId } = messaging;
	const replies: PendingReplies = { from: [], blocked: [], onUser: [], stalled: [], stopped: [], elsewhere: [] };
	const self = await main.registry.getAsync(senderId);
	const parentId = self?.parentId;
	const [sends, parentRef] = await Promise.all([
		main.bus.unansweredSendsAsync(senderId, self?.session?.runStartedAt ?? 0),
		parentId ? main.registry.getAsync(parentId) : undefined,
	]);
	const mesh = agentMesh();
	const verdicts = await Promise.all(
		sends.map(async ({ to, sentAt, promised }): Promise<ReplyVerdict> => {
			const ref = await main.registry.getAsync(to);
			const peer = mesh && parsePeerAddress(to);
			// Another instance's agent: its state is not visible here, so a live instance can still answer.
			if (mesh && peer && !ref && mesh.peer(peer.pid)) return { list: "from" };
			if (ref?.runsElsewhere) return { list: "elsewhere" };
			const session = ref?.session;
			if (!ref || !session) return { list: "stopped" };
			const [via, onUser, answers] = await Promise.all([
				main.registry.awaits.blockedViaAsync(to, senderId, sentAt),
				main.registry.awaits.blocksOnAsync(to, USER_AWAIT_ID, sentAt),
				session.canAnswerAsync(senderId),
			]);
			if (via) return { list: "blocked", via };
			if (onUser) return { list: "onUser" };
			if (answers) return { list: "from" };
			if (!promised) return { list: "stopped" };
			if (await session.hasPendingWakeAsync()) return { list: "from" };
			return { list: ref.kind === "main" ? "onUser" : "stalled" };
		}),
	);
	sends.forEach(({ to }, index) => fileReply(replies, to, verdicts[index]!));
	const asked = new Set(sends.map(({ to }) => to));
	const parentSession = parentRef?.session;
	if (parentId && parentRef && parentSession && !asked.has(parentId)) {
		replies.parent = parentId;
		// Sent at 0, as in-process: any block of the parent's counts.
		const [via, onUser] = await Promise.all([
			main.registry.awaits.blockedViaAsync(parentId, senderId, 0),
			main.registry.awaits.blocksOnAsync(parentId, USER_AWAIT_ID, 0),
		]);
		const verdict: ReplyVerdict = via
			? { list: "blocked", via }
			: onUser
				? { list: "onUser" }
				: (await parentSession.hasPendingWakeAsync())
					? { list: "from" }
					: { list: parentRef.kind === "main" ? "onUser" : "stalled" };
		fileReply(replies, parentId, verdict);
	}
	return replies;
}

function fileReply(replies: PendingReplies, id: string, verdict: ReplyVerdict): void {
	if (verdict.list === "blocked") replies.blocked.push({ id, via: verdict.via });
	else replies[verdict.list].push(id);
}

/**
 * The caller's spawning parent while its session is live. A parent directs
 * its subagent and may message it at any time ("wait for my go"), so a
 * subagent's wait with nothing else to block on blocks for it, unless the
 * parent is itself waiting on the caller or the user.
 */
function liveParent(messaging: WaitMessaging): string | undefined {
	const parentId = messaging.registry.get(messaging.senderId)?.parentId;
	return parentId && messaging.registry.get(parentId)?.session ? parentId : undefined;
}

/**
 * A subagent a wait would block on, through its job, that itself waits on the
 * caller (directly or through others): the new hold would close the cycle that
 * parks both. Only a wait that subagents' jobs alone can end holds on them (a
 * bash job or service is another way out). A block that began before the
 * caller's latest message to the subagent is ending, so it does not count.
 */
function watchedAgentBlockedOnCaller(messaging: WaitMessaging, jobs: readonly AsyncJob[]): BlockedOnCaller | undefined {
	const agents = jobs.flatMap(job => (job.agentId ? [job.agentId] : []));
	if (agents.length === 0 || agents.length !== jobs.length) return undefined;
	const { registry, senderId } = messaging;
	const bus = IrcBus.global();
	for (const id of agents) {
		const via = registry.awaits.blockedVia(id, senderId, bus.lastMessageAt(senderId, id) ?? 0);
		if (via) return { id, via };
	}
	return undefined;
}

/** {@link watchedAgentBlockedOnCaller} on a subagent worker: every agent's block is read from main together. */
async function watchedAgentBlockedOnCallerFromMain(
	senderId: string,
	main: MainMessaging,
	jobs: readonly AsyncJob[],
): Promise<BlockedOnCaller | undefined> {
	const agents = jobs.flatMap(job => (job.agentId ? [job.agentId] : []));
	if (agents.length === 0 || agents.length !== jobs.length) return undefined;
	const vias = await Promise.all(
		agents.map(async id =>
			main.registry.awaits.blockedViaAsync(id, senderId, (await main.bus.lastMessageAtAsync(senderId, id)) ?? 0),
		),
	);
	const index = vias.findIndex(Boolean);
	return index < 0 ? undefined : { id: agents[index]!, via: vias[index]! };
}

/** `ids` as backticked names, comma-separated. */
function idList(ids: readonly string[]): string {
	return ids.map(id => `\`${id}\``).join(", ");
}

/** "`B` is waiting on you (via `C`)": each agent waiting on the caller, with the chain it waits through. */
function waitingOnCaller(blocked: readonly BlockedOnCaller[]): string {
	return blocked
		.map(({ id, via }) => `\`${id}\` is waiting on you${via.length > 0 ? ` (via ${idList(via)})` : ""}`)
		.join("; ");
}

/** Why a reply wait cannot (or can no longer) get its answer. */
function noReplyText(replies: PendingReplies): string {
	if (replies.blocked.length > 0) {
		return `${waitingOnCaller(replies.blocked)}, so it cannot reply before you act. Answer it first, or finish without its reply.`;
	}
	if (replies.stalled.length > 0) {
		return `${idList(replies.stalled)} is idle and nothing will wake it: message it (that wakes it), or finish with this item marked pending.`;
	}
	if (replies.onUser.length > 0) {
		return `${idList(replies.onUser)} is waiting on the user and cannot reply until they answer. Go on without the answer; its reply, if it comes, arrives as a message.`;
	}
	if (replies.stopped.length > 0) {
		return `${idList(replies.stopped)} finished its turn without replying. Ask again, or finish without the answer.`;
	}
	if (replies.elsewhere.length > 0) {
		return `${idList(replies.elsewhere)} runs outside this session and cannot message back; its turn results reach its owner as job results. Go on without a reply.`;
	}
	return "no background job or service you started is running, and no agent you messaged this run owes a reply. Other agents' results and messages arrive on their own.";
}

/** Whether a job's result starts the agent's next turn when the run is over, as in an interactive host. */
function jobsStartTurns(session: ToolSession): boolean {
	return session.backgroundLifecycle === "interactive" || session.hostTakesAgentTurns === true;
}

function elapsedReport(
	what: string,
	span: IdleSpan,
	endTurn: boolean,
	blocking: readonly string[],
	watchedOnly = false,
): string {
	return prompt.render(waitElapsedTemplate, {
		what,
		duration: formatDuration(span.ms),
		blocking: blocking.length > 0 ? idList(blocking) : "",
		short: span.kind === "short",
		endTurn,
		watchedOnly,
		top: formatDuration(span.topMs),
	});
}

/** Whether `session` has the `wait` tool active, so prompts may point blocked callers at it. */
export function hasWaitTool(session: ToolSession): boolean {
	return session.isToolActive?.("wait") ?? true;
}

/**
 * The running jobs among `jobs` plus the settled `wake: "all"` members their wave still holds (see {@link waveHeld}):
 * a wait watches those too, so their release cannot push them while it reports them.
 */
function waitedJobs(jobs: readonly AsyncJob[]): AsyncJob[] {
	const now = Date.now();
	return jobs.filter(job => stillRunning(job) || waveHeld(job, now));
}

/**
 * The jobs `ownerId` owns that a wait can wait on: all but the one running the call that issued it
 * (`caller`, the issuing call's `parentToolCallId`: a backgrounded eval cell's bridged `wait`, a command's
 * `wait` tool command). That job settles only once the wait returns, and watching it would suppress its
 * delivery, so it would stop holding its owner's run while it still runs.
 */
function waitableJobs(
	manager: AsyncJobManagerApi,
	ownerId: string | undefined,
	caller: string | undefined,
): AsyncJob[] | Promise<AsyncJob[]> {
	// On a subagent worker main's rows come by an awaited call.
	if (manager instanceof RemoteAsyncJobManager) {
		return manager.getAllJobsAsync({ ownerId }).then(jobs => withWaveControllers(exceptCaller(jobs, caller)));
	}
	return exceptCaller(manager.getAllJobs({ ownerId }), caller);
}

function exceptCaller(jobs: AsyncJob[], caller: string | undefined): AsyncJob[] {
	return caller === undefined ? jobs : jobs.filter(job => job.toolCallId !== caller);
}

/**
 * On a subagent worker, the rows of `waited` the caller still owns, read from main by awaited calls; see the
 * blocking read in `#blockUntilWake`.
 */
async function watchedRowsFromMain(
	manager: RemoteAsyncJobManager,
	waited: readonly AsyncJob[],
	reader: string | undefined,
): Promise<AsyncJob[]> {
	const rows = await Promise.all(waited.map(watched => manager.getJobAsync(watched.id)));
	return withWaveControllers(
		rows.flatMap((current, index) =>
			current && current.generation === waited[index]!.generation && current.ownerId === reader ? [current] : [],
		),
	);
}

/**
 * Reads main's abort signal for each running wave member among `jobs` (worker rows), each by an awaited call, so
 * the {@link leftWave} leg of its row makes no call to main.
 */
async function withWaveControllers(jobs: AsyncJob[]): Promise<AsyncJob[]> {
	await Promise.all(
		jobs.map(job =>
			job instanceof RemoteAsyncJob && job.deliveryGroup !== undefined && stillRunning(job)
				? job.readAbortControllerAsync()
				: undefined,
		),
	);
	return jobs;
}

/** One promise per running job; a wave member's settles once it leaves its wave (see {@link leftWave}). */
function settleLegs(jobs: readonly AsyncJob[]): Promise<void>[] {
	return jobs.filter(stillRunning).map(job =>
		(job.deliveryGroup === undefined ? job.promise : leftWave(job)).then(
			() => {},
			() => {},
		),
	);
}

/** Settles when the first member among `jobs` that its wave holds is released; never when none is held. */
function holdLeg(jobs: readonly AsyncJob[]): { promise: Promise<void>; clear(): void } {
	const now = Date.now();
	const release = Math.min(...jobs.filter(job => waveHeld(job, now)).map(job => job.waveHeldUntil!));
	const { promise, resolve } = Promise.withResolvers<void>();
	if (!Number.isFinite(release)) return { promise, clear: () => {} };
	const timer = setTimeout(resolve, release - now);
	timer.unref();
	return { promise, clear: () => clearTimeout(timer) };
}

/**
 * Settles once the jobs `read` returns have something to report: a job outside a wave settles, or a wave releases
 * a member (its hold window ends, or none of its siblings runs). A member its wave holds is not news yet, so a wait
 * keeps blocking through the window as the manager does, each sibling that settles restarting it. A job whose row
 * is gone once it settled counts as reportable, and so does one of `running` (jobs the caller read as running) that
 * settled before the first read: a worker's wait awaits main while it sets up, and a job can settle meanwhile. Never
 * settles while nothing runs or is held; `signal` ends the watch once the caller stopped listening.
 */
async function nextReport(
	read: () => readonly AsyncJob[] | Promise<readonly AsyncJob[]>,
	signal: AbortSignal,
	running: ReadonlySet<string> = new Set(),
): Promise<void> {
	const stopped = Promise.withResolvers<boolean>();
	const onAbort = () => stopped.resolve(true);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		// Each pass's read both checks the jobs the pass before saw running and gives the rows the next pass watches.
		let seen = running;
		for (;;) {
			// A worker's read is awaited; an in-process one stays synchronous.
			const read0 = read();
			const current = read0 instanceof Promise ? await read0 : read0;
			const byId = new Map(current.map(job => [job.id, job]));
			const now = Date.now();
			for (const id of seen) {
				const job = byId.get(id);
				if (!job || (!stillRunning(job) && !waveHeld(job, now))) return;
			}
			const rows = waitedJobs(current);
			if (rows.length === 0 || signal.aborted) break;
			seen = new Set(rows.filter(stillRunning).map(job => job.id));
			const hold = holdLeg(rows);
			try {
				const released = await Promise.race([
					...settleLegs(rows).map(leg => leg.then(() => false)),
					hold.promise.then(() => true),
					stopped.promise,
				]);
				if (released) return;
			} finally {
				hold.clear();
			}
		}
		await stopped.promise;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Swallow a sync read main did not answer in time, from a check a timer or listener runs while a
 * wait blocks. On a worker every job row and registry read is a sync call to main; thrown from there,
 * the timeout is an uncaught error that ends the worker and fails every agent homed on it.
 */
function skipLateRead(error: unknown, what: string): void {
	if (!(error instanceof RpcTimeoutError)) throw error;
	logger.warn(`${what} skipped: main did not answer in time`, { error: error.message });
}

/**
 * Blocks on background jobs and services the calling agent started, or on
 * the reply to a message it sent this run, or (for a subagent) its live
 * parent's next message. Other agents' work never sustains a wait: a peer
 * owes no message. A reply wait ends once no agent asked can
 * still answer soon: each one finished its turn, is blocked on the caller
 * itself (the cycle that would park both sides), is waiting on the user, or
 * is idle with nothing but a message to wake it. A wait that would block on
 * subagents waiting on the caller returns at once, naming them. While it
 * blocks on agents (subagents' jobs, the agents asked, the parent), a wait
 * holds on them in `AgentAwaits`, which their own waits and turn ends read.
 * With nothing new, a wait returns after a short first window and a long window
 * for back-to-back waits. The interactive session's job waits and jobs that have
 * already spent their foreground window start long. A job or service wait follows
 * `wait.idleTimeout` instead when set: one fixed window, or (`none`) no window,
 * blocking until a job or service finishes, a message arrives, or the call is
 * interrupted. A
 * direct message arriving mid-wait ends any wait. Messages never ride in the wait's result: each one
 * reaches the caller as a user turn right after it (see `handOffMail`).
 * A progress note, or a broadcast leg from a peer, asks the caller nothing, so
 * it never ends a wait and injects as an aside once it returns. A broadcast
 * from an agent a reply wait asked, or from the waiter's own ancestor (the only
 * broadcaster, the main agent), interrupts the wait without settling the
 * question (see `IrcBus.unansweredSends`). A progress note leaves its sender's
 * reply owed, so the reply wait goes on.
 */
export class WaitTool implements AgentTool<typeof waitSchema, CoordinationDetails> {
	readonly name = "wait";
	readonly label = "Wait";
	readonly summary = "Wait for the next result of a background job or service you started, or a reply you asked for";
	readonly parameters = waitSchema;
	readonly strict = true;
	readonly interruptible = true;
	readonly handlesToolInterrupt = true;
	readonly approval = "read";
	/** Later calls of its batch (reading `proc://`/`agent://` output) wait for it like for a write. */
	readonly effect = "write";
	readonly loadMode = "essential";
	readonly intent = "optional";
	#idle: IdleStreak | undefined;
	/** The top-level interactive session: every result and message starts its next turn, so it ends its turn instead of waiting. */
	readonly #endTurn: boolean;
	/** Subagents and `/tan` forks keep waiting while their assignment is blocked. */
	readonly #assignmentWait: boolean;
	#description = "";
	/** The `wait.idleTimeout` value {@link #description} was rendered for. */
	#descriptionFor: WaitIdleTimeout | undefined;

	constructor(private readonly session: ToolSession) {
		this.#endTurn = session.tuiTranscript === true;
		this.#assignmentWait = (session.taskDepth ?? 0) > 0 || session.tanFork === true;
	}

	get description(): string {
		const idleTimeout = waitIdleTimeout.get(this.session.settings);
		if (idleTimeout !== this.#descriptionFor) {
			this.#description = prompt.render(waitDescription, {
				endTurn: this.#endTurn,
				externalHost: !jobsStartTurns(this.session),
				subagent: (this.session.taskDepth ?? 0) > 0,
				ladder: idleTimeout === "ladder",
				untilNews: idleTimeout === "none",
				longest: formatDuration(typeof idleTimeout === "number" ? idleTimeout : WAIT_TOP_MIN_MS),
			});
			this.#descriptionFor = idleTimeout;
		}
		return this.#description;
	}

	async execute(
		_toolCallId: string,
		_params: typeof waitSchema.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<CoordinationDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<CoordinationDetails>> {
		// The earlier `task`/`bash`/`eval` calls of the batch register the jobs this call waits on.
		try {
			const earlier = earlierCalls(context, signal, everyCall);
			if (earlier) await earlier;
		} catch (error) {
			// An interrupt (queued before this call, or landing while earlier calls run) ends the wait through the
			// drain path below, which this call must run to consume the wake.
			if (signal?.reason !== TOOL_INTERRUPT_ABORT_REASON) throw error;
		}
		// Any wait ends the idle streak unless its window elapses too (`#elapsed`).
		const idle = this.#idle;
		this.#idle = undefined;
		const senderId = this.session.getAgentId?.() ?? undefined;
		const messaging = waitMessaging(this.session.agentRegistry, senderId);
		// Stamped once at entry, before any await: a job already settled here
		// was not handed over by this call (#16052).
		const callStartedAt = Date.now();
		const manager = this.session.asyncJobManager;
		// On a subagent worker every read of main's manager below is an awaited call, in the in-process order.
		const remote = manager instanceof RemoteAsyncJobManager ? manager : undefined;
		const caller = context?.parentToolCallId;
		// On a worker the entry state is main's answer to the call's first read of it.
		const settledAtEntry = remote
			? await settledJobIdsAsync(remote, senderId)
			: manager
				? settledJobIds(manager, senderId)
				: undefined;

		const handOff = messaging && handOffMail(messaging);
		if (handOff && (await handOff)) return interruptedResult();
		// Refreshes owned-service tracking only; jobs are in-process, so a hung
		// daemon must not turn every wait into an error.
		const awaitRefresh = async (pending: Promise<unknown>): Promise<void> => {
			try {
				await pending;
			} catch (error) {
				// An interrupt landing during the refresh (most often the notice
				// of the job this wait is for) ends the wait as one landing just
				// after it does: the checks below and the aborted wake path.
				if (signal?.reason !== TOOL_INTERRUPT_ABORT_REASON) throw error;
			}
		};
		// Set while the refresh is still out after a job settled first.
		let pendingRefresh: Promise<unknown> | undefined;
		if (cfgLaunchEnabled.get(this.session.settings)) {
			const refresh = listServicesTolerant(this.session, signal);
			let refreshed = false;
			void refresh.then(
				() => {
					refreshed = true;
				},
				() => {
					refreshed = true;
				},
			);
			// A result that lands while the daemon is still being reached ends the wait without it (#16303).
			const reportAbort = new AbortController();
			const settled = manager ? [nextReport(() => waitableJobs(manager, senderId, caller), reportAbort.signal)] : [];
			try {
				await awaitRefresh(Promise.race([refresh, ...settled]));
			} finally {
				reportAbort.abort();
			}
			if (!refreshed) pendingRefresh = refresh;
			const handOff = messaging && handOffMail(messaging);
			if (handOff && (await handOff)) return interruptedResult();
		}
		const waitable = manager ? waitableJobs(manager, senderId, caller) : [];
		const waited = waitedJobs(waitable instanceof Promise ? await waitable : waitable);
		const jobs = waited.filter(stillRunning);
		// Taken now: in-process rows are live objects, so a job settling mid-wait would read as held by the end.
		const heldAtEntry = new Set(waited.filter(job => !stillRunning(job)).map(job => job.id));
		// An accepted completion whose delivery has not reached the transcript
		// yet (queued, parked on the yield queue, or skipped while an earlier
		// wait watched it) is exactly what this wait is for: return it now.
		const undelivered = remote
			? await undeliveredJobsAsync(remote, senderId)
			: manager
				? undeliveredJobs(manager, senderId)
				: [];
		if (manager && undelivered.length > 0) {
			// Every member of a waited wave, held ones too: a wave that closes during these reads is reported whole.
			const reported = [...undelivered, ...waited];
			const options = { startedAtMs: callStartedAt, settledAtEntry, heldAtEntry, holdOpenWaves: true };
			return remote
				? buildJobResultAsync(this.session, remote, "wait", reported, [], [], options)
				: buildJobResult(this.session, manager, "wait", reported, [], [], options);
		}
		// Nothing settled to return: service state decides what is left to wait for.
		if (pendingRefresh) await awaitRefresh(pendingRefresh);
		const serviceRunning = hasLiveOwnedService(this.session);
		const cycle =
			messaging && !serviceRunning
				? messaging.onMain
					? await watchedAgentBlockedOnCallerFromMain(messaging.senderId, messaging.onMain, jobs)
					: watchedAgentBlockedOnCaller(messaging, jobs)
				: undefined;
		if (cycle) {
			return {
				content: [
					{
						type: "text",
						text: `${waitingOnCaller([cycle])}, so its job cannot finish before you act. Answer it first, or go on without its result.`,
					},
				],
				details: {
					op: "wait",
					jobs: remote ? await snapshotJobsAsync(remote, jobs) : snapshotJobs(this.session, jobs),
				},
			};
		}
		if (waited.length === 0 && !serviceRunning) {
			const replies: PendingReplies = messaging
				? messaging.onMain
					? await pendingRepliesFromMain(messaging, messaging.onMain)
					: pendingReplies(messaging)
				: { from: [], blocked: [], onUser: [], stalled: [], stopped: [], elsewhere: [] };
			if (replies.from.length === 0) {
				// An idle poll, not a failure: `useless` lets compaction elide it and
				// `noop` feeds the loop guard's empty-poll streak, so repeated empty
				// polls trip it despite the wait exemption, unless an interrupt (news
				// for the model) landed meanwhile, the text names an agent asked that
				// can no longer answer, or an agent waited on is stalled (only the
				// caller's message wakes it).
				const askedStuck = [
					...replies.blocked.map(({ id }) => id),
					...replies.onUser,
					...replies.stopped,
					...replies.elsewhere,
				].some(id => id !== replies.parent);
				const news = signal?.aborted || askedStuck || replies.stalled.length > 0;
				// Jobs whose rows are gone read as missing; say where their results went.
				const gone = (
					remote
						? await remote.getEvictedJobsAsync({ ownerId: senderId })
						: (manager?.getEvictedJobs({ ownerId: senderId }) ?? [])
				)
					.filter(record => callStartedAt - record.evictedAt < RECENTLY_EVICTED_MS)
					.slice(0, RECENTLY_EVICTED_SHOWN)
					.map(record => `\n- ${describeEvictedJob(record, callStartedAt)}`)
					.join("");
				return {
					content: [
						{
							type: "text",
							text: `Nothing to wait for: ${noReplyText(replies)}${gone ? `\nFinished earlier:${gone}` : ""}`,
						},
					],
					details: { op: "wait", jobs: [] },
					...(news ? {} : { useless: true, noop: true }),
				};
			}
		}
		return this.#blockUntilWake({
			jobs,
			waited,
			manager,
			remote,
			messaging,
			serviceRunning,
			idle,
			signal,
			onUpdate,
			startedAtMs: callStartedAt,
			settledAtEntry,
			heldAtEntry,
		});
	}

	/**
	 * Block until an owned job settles, an owned service finishes, a direct message arrives, the idle window (see {@link #idleSpan}) elapses, or the call aborts.
	 * With neither jobs nor a service, the block is a reply wait: it also ends once no agent asked can still reply.
	 * On a subagent worker each read, write and subscription of main's state below is an awaited call, in the same
	 * order: the watch, the bus waiter, the subscriptions and the hold are all in place before the wait blocks.
	 */
	async #blockUntilWake(args: {
		jobs: AsyncJob[];
		/** See {@link waitedJobs}; `jobs` are its running ones. */
		waited: AsyncJob[];
		manager: AsyncJobManagerApi | undefined;
		/** `manager` when it is main's, on a subagent worker. */
		remote: RemoteAsyncJobManager | undefined;
		messaging: WaitMessaging | undefined;
		serviceRunning: boolean;
		idle: IdleStreak | undefined;
		signal: AbortSignal | undefined;
		onUpdate: AgentToolUpdateCallback<CoordinationDetails> | undefined;
		/** Epoch ms when the enclosing `wait` call started; see {@link JobResultOptions.startedAtMs}. */
		startedAtMs: number;
		/** Jobs already settled when this call started; see {@link JobResultOptions.settledAtEntry}. */
		settledAtEntry: ReadonlySet<string> | undefined;
		/** Settled wave members `waited` held when the block began; see {@link JobResultOptions.heldAtEntry}. */
		heldAtEntry: ReadonlySet<string>;
	}): Promise<AgentToolResult<CoordinationDetails>> {
		const {
			jobs,
			waited,
			manager,
			remote,
			messaging,
			serviceRunning,
			idle,
			signal,
			onUpdate,
			startedAtMs,
			settledAtEntry,
			heldAtEntry,
		} = args;
		const onMain = messaging?.onMain;
		const streak = idle && Date.now() - idle.endedAt < WAIT_LADDER_RESET_MS ? idle : undefined;
		// Watching a whole wave keeps its release from pushing a member while this wait reports it.
		const watchedIds = waited.map(job => job.id);
		const reader = this.session.getAgentId?.() ?? undefined;
		const watchedJobs = () =>
			waited.flatMap(watched => {
				const current = manager?.getJob(watched.id);
				return current && current.generation === watched.generation && current.ownerId === reader ? [current] : [];
			});
		// The same rows on a worker, read from main by awaited calls.
		const readWatched = remote ? () => watchedRowsFromMain(remote, waited, reader) : undefined;
		if (remote) await remote.watchJobsAsync(watchedIds);
		else manager?.watchJobs(watchedIds);
		const replyWait = messaging !== undefined && waited.length === 0 && !serviceRunning;
		const serviceAbort = new AbortController();
		const busAbort = new AbortController();
		// Ends the job watch (see nextReport) once the wait settles.
		const reportAbort = new AbortController();
		// A reply wait re-checks whether an agent asked can still answer on
		// every block change (including an asked agent opening or closing a
		// dialog that waits on the user), status change, and end of an asked
		// agent's turn (after any automatic reply that turn owes has been sent).
		let noReply: PendingReplies | undefined;
		const replyGone = Promise.withResolvers<void>();
		const unsubscribers: Array<() => void> = [];
		const { promise: timeout, resolve: timedOut } = Promise.withResolvers<void>();
		const abort = Promise.withResolvers<void>();
		const onAbort = () => abort.resolve();
		let span: IdleSpan | undefined;
		let serviceLeg: Promise<void> | undefined;
		let asked: string[] = [];
		let parentOnly = false;
		let busLeg: Promise<IrcMessage | null> | undefined;
		let releaseHold: (() => void) | undefined;
		let elapsedMs = 0;
		let timer: NodeJS.Timeout | undefined;
		let progressTimer: NodeJS.Timeout | undefined;
		let watching = true;
		let elapsedTails: ElapsedTails | undefined;
		let wake: "job" | "message" | "service" | "unanswerable" | "timeout" | "abort";
		try {
			const spanRead = this.#idleSpan(replyWait, streak, waited, remote);
			span = spanRead instanceof Promise ? await spanRead : spanRead;
			serviceLeg = serviceRunning ? waitForOwnedServiceCompletion(this.session, serviceAbort.signal) : undefined;
			const initialReplies = replyWait
				? onMain
					? await pendingRepliesFromMain(messaging, onMain)
					: pendingReplies(messaging)
				: undefined;
			asked = initialReplies?.from ?? [];
			// Only the parent can end this wait, and the caller asked it nothing.
			parentOnly = asked.length === 1 && asked[0] === initialReplies?.parent;
			const inbox =
				messaging &&
				(onMain
					? (await onMain.registry.getAsync(messaging.senderId))?.session
					: messaging.registry.get(messaging.senderId)?.session);
			// Only `busAbort` can reject this leg, and it fires once the wait has settled.
			// Without a session to hand it to, a message the leg took would be lost.
			busLeg =
				messaging && inbox
					? IrcBus.global()
							.wait(messaging.senderId, { directOnly: true, repliesFrom: asked }, 0, busAbort.signal)
							.catch(() => null)
					: undefined;
			let recheckReplies: (() => void) | undefined;
			if (replyWait) {
				let checking = false;
				let checkAgain = false;
				// On a worker a check is awaited reads of main: one at a time, a change during one starts one more.
				const checkFromMain = async (main: MainMessaging): Promise<void> => {
					if (checking) {
						checkAgain = true;
						return;
					}
					checking = true;
					try {
						do {
							checkAgain = false;
							const replies = await pendingRepliesFromMain(messaging, main);
							// A check that lands once the wait has settled changes nothing.
							if (!watching) return;
							if (replies.from.length === 0) {
								noReply = replies;
								replyGone.resolve();
								return;
							}
						} while (checkAgain);
					} catch (error) {
						// The next change checks again; the reply wait's window ends it otherwise.
						logger.warn("Reply check skipped: a read of main failed", {
							error: error instanceof Error ? error.message : String(error),
						});
					} finally {
						checking = false;
					}
				};
				const checkReplies = onMain
					? () => void checkFromMain(onMain)
					: () => {
							let replies: PendingReplies;
							try {
								replies = pendingReplies(messaging);
							} catch (error) {
								// The next change checks again; the reply wait's window ends it otherwise.
								skipLateRead(error, "Reply check");
								return;
							}
							if (replies.from.length > 0) return;
							noReply = replies;
							replyGone.resolve();
						};
				// On a worker these two make no call to main while the caller's session lives: it keeps both
				// forwarded subscriptions open (see `AgentSession`'s constructor), and later listeners share them.
				unsubscribers.push(messaging.registry.awaits.onChange(checkReplies));
				unsubscribers.push(messaging.registry.onChange(checkReplies));
				for (const id of asked) {
					const session = onMain
						? (await onMain.registry.getAsync(id))?.session
						: messaging.registry.get(id)?.session;
					if (!session) continue;
					// Every turn settles idle just ahead of its `agent_end`. Unlike `subscribe`, this does not
					// make an agent homed on another thread stream its whole event feed and view here.
					const onRunState = (state: "running" | "idle") => {
						if (state === "idle") void session.waitForIrcReplies().then(checkReplies);
					};
					unsubscribers.push(
						onMain ? await session.subscribeRunStateAsync(onRunState) : session.subscribeRunState(onRunState),
					);
				}
				// The awaited setup above is not atomic on main: a change it overlapped reached no listener yet.
				if (onMain) recheckReplies = checkReplies;
			}
			// A wait that only these subagents' results can end blocks the caller on
			// them, and a reply or parent wait on the agents that can still answer (a
			// message from one ends it, a promise keeps it going): their own waits
			// and turn ends read these holds. A bash job or service is another way
			// out, so such a wait blocks on no one.
			const watchedAgents = jobs.flatMap(job => (job.agentId ? [job.agentId] : []));
			const awaited = replyWait
				? asked
				: !serviceRunning && watchedAgents.length === jobs.length
					? watchedAgents
					: [];
			const holdOptions = { interruptible: true, message: replyWait };
			releaseHold =
				onMain && messaging
					? await onMain.registry.awaits.holdAsync(messaging.senderId, awaited, holdOptions)
					: messaging?.registry.awaits.hold(messaging.senderId, awaited, holdOptions);
			recheckReplies?.();
			if (span) {
				const waitingSince = performance.now();
				timer = setTimeout(() => {
					elapsedMs = performance.now() - waitingSince;
					timedOut();
				}, span.ms);
			}
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}
			if (onUpdate && manager && jobs.length > 0) {
				const update = (snapshots: JobSnapshot[]) =>
					onUpdate({ content: [{ type: "text", text: "" }], details: { op: "wait", jobs: snapshots } });
				const emitProgress = remote
					? () => {
							progressTimer = undefined;
							// Awaited reads of main; a snapshot that lands once the wait has settled is dropped.
							void snapshotJobsAsync(remote, jobs, true)
								.then(snapshots => {
									if (watching) update(snapshots);
								})
								.catch(error => {
									// The card keeps its last job lines until the next change.
									logger.warn("Wait progress skipped: a read of main failed", {
										error: error instanceof Error ? error.message : String(error),
									});
								});
						}
					: () => {
							progressTimer = undefined;
							try {
								update(snapshotJobs(this.session, jobs, true));
							} catch (error) {
								// The card keeps its last job lines until the next change.
								skipLateRead(error, "Wait progress");
							}
						};
				const changed = () => {
					// A worker may receive an in-flight notification after it unsubscribed.
					if (watching && !progressTimer) progressTimer = setTimeout(emitProgress, PROGRESS_COALESCE_MS);
				};
				unsubscribers.push(
					remote
						? await remote.onJobsChangedAsync(changed, watchedIds)
						: manager.onJobsChanged(changed, watchedIds),
				);
				if (remote) {
					const widgets = await remote.widgetsAsync();
					if (widgets) unsubscribers.push(await widgets.subscribeAsync(changed));
				} else if (manager.widgets) unsubscribers.push(manager.widgets.subscribe(changed));
				emitProgress();
			}
			const otherLegs = [
				...(busLeg ? [busLeg.then(() => "message" as const)] : []),
				...(serviceLeg ? [serviceLeg.then(() => "service" as const)] : []),
				...(replyWait ? [replyGone.promise.then(() => "unanswerable" as const)] : []),
				...(span ? [timeout.then(() => "timeout" as const)] : []),
				abort.promise.then(() => "abort" as const),
			];
			// A member its wave holds is not news yet: the wait wakes once something is reportable. A job that settled
			// while the wait set up (on a worker, an awaited call to main) is.
			const runningAtEntry = new Set(jobs.map(job => job.id));
			const jobLegs =
				waited.length > 0
					? [nextReport(readWatched ?? watchedJobs, reportAbort.signal, runningAtEntry).then(() => "job" as const)]
					: [];
			wake = await Promise.race([...jobLegs, ...otherLegs]);
			if (
				wake === "job" &&
				(readWatched ? await readWatched() : watchedJobs()).some(job => job.status === "running")
			) {
				const settle = Promise.withResolvers<void>();
				const settleTimer = setTimeout(settle.resolve, WAIT_SETTLE_WINDOW_MS);
				try {
					wake = await Promise.race([
						Promise.all(settleLegs(waited)).then(() => "job" as const),
						settle.promise.then(() => "job" as const),
						...otherLegs,
					]);
				} finally {
					clearTimeout(settleTimer);
				}
			}
			const watched = wake === "timeout" && manager ? (readWatched ? await readWatched() : watchedJobs()) : [];
			// A member its wave still holds is not news yet: the elapsed report reads the rest.
			const candidates = watched.filter(
				job => job.deliveryGroup === undefined || job.status === "running" || !waveHeld(job),
			);
			if (manager && candidates.length && candidates.every(job => job.status === "running")) {
				const tailAbort = new AbortController();
				const reading = collectElapsedTails(tailCursors(manager), reader ?? "", candidates, Date.now(), {
					signal: tailAbort.signal,
				});
				try {
					const winner = await Promise.race([
						...jobLegs,
						...(busLeg ? [busLeg.then(() => "message" as const)] : []),
						...(serviceLeg ? [serviceLeg.then(() => "service" as const)] : []),
						abort.promise.then(() => "abort" as const),
						reading,
					]);
					if (typeof winner === "string") {
						wake = winner;
						// A scan already fulfilled in the same tick may have removed its abort listener.
						void reading.then(
							tails => tails.session.release(),
							() => {},
						);
					} else {
						elapsedTails = winner;
					}
				} finally {
					tailAbort.abort();
				}
			}
		} catch (error) {
			if (remote) unwatchJobsOnMain(remote, watchedIds);
			else manager?.unwatchJobs(watchedIds);
			throw error;
		} finally {
			clearTimeout(timer);
			watching = false;
			clearTimeout(progressTimer);
			busAbort.abort();
			serviceAbort.abort();
			reportAbort.abort();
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
			if (message && messaging) {
				await handOffMail(messaging, message);
				return interruptedResult();
			}
			if (signal?.aborted) {
				// Steering, a peer IRC, or a completion notice cut the wait short:
				// the designed wake path, so the message injects after a normal
				// result. Any other abort stops the run.
				if (signal.reason === TOOL_INTERRUPT_ABORT_REASON) return interruptedResult();
				throwIfAborted(signal);
			}
			if (manager && waited.length > 0) {
				// Fresh rows: a worker's job rows are snapshots whose status stays what it was when read. `waited` holds
				// every member of the waves it covers, so the report can tell which of them are still open.
				const current = readWatched ? await readWatched() : watchedJobs();
				const resultOptions: JobResultOptions = {
					startedAtMs,
					settledAtEntry,
					heldAtEntry,
					holdOpenWaves: true,
					elapsedTails:
						wake === "timeout" && elapsedTails
							? new Map(elapsedTails.jobs.map(row => [row.jobId, row]))
							: undefined,
				};
				const result = remote
					? await buildJobResultAsync(this.session, remote, "wait", current, [], [], resultOptions)
					: buildJobResult(this.session, manager, "wait", current, [], [], resultOptions);
				const reported = new Set(result.details?.jobs?.map(job => job.id));
				const liveJobs = current.filter(job => reported.has(job.id));
				if (wake === "timeout" && span && (result.useless || result.details?.hasNewOutput)) {
					// The report is one text block (`buildJobResult`); the timeout line joins it.
					const report = result.content.find(block => block.type === "text")?.text ?? "";
					const blocking = this.#blockedOnIdleCaller(messaging, jobs, serviceRunning);
					const watchedOnly = !jobsStartTurns(this.session) && liveJobs.every(job => job.holdsRun === false);
					const text = `${report}\n\n${elapsedReport("No job finished", span, this.#endTurn, blocking, watchedOnly)}`;
					const picks = elapsedTails?.picks.filter(pick =>
						liveJobs.some(job => job.id === pick.key.jobId && job.generation === pick.key.generation),
					);
					const returned = this.#elapsed(
						{
							...result,
							...(picks?.length ? { useless: false, noop: false } : {}),
							content: [{ type: "text", text }],
						},
						span,
						elapsedMs,
						streak,
					);
					if (picks) elapsedTails?.session.commit(picks);
					return returned;
				}
				// A finished service is news even while every watched job still runs.
				if (wake !== "service") return result;
				const { useless: _idle, ...woke } = result;
				return woke;
			}
			if (wake === "timeout" && span) {
				const blocking = this.#blockedOnIdleCaller(messaging, jobs, serviceRunning);
				const text = replyWait
					? elapsedReport(
							parentOnly ? `No message from \`${asked[0]}\`` : "No reply",
							span,
							this.#endTurn,
							blocking,
						)
					: `${elapsedReport("No service finished", span, this.#endTurn, blocking, this.session.backgroundLifecycle !== "interactive")} Read ${idList(liveOwnedServiceNames(this.session).map(name => `proc://${name}`)) || "proc://"} for status and logs.`;
				// A wait that ran out with nothing to report is an idle poll.
				const result: AgentToolResult<CoordinationDetails> = {
					content: [{ type: "text", text }],
					details: { op: "wait", jobs: [], expired: true },
					useless: true,
				};
				return this.#elapsed(result, span, elapsedMs, streak);
			}
			return {
				content: [
					{
						type: "text",
						text:
							wake === "unanswerable" && noReply
								? noReplyText(noReply)
								: "A service finished. Read proc:// for its status and output.",
					},
				],
				details: { op: "wait", jobs: [] },
			};
		} finally {
			elapsedTails?.session.release();
			if (remote) unwatchJobsOnMain(remote, watchedIds);
			else manager?.unwatchJobs(watchedIds);
		}
	}

	/**
	 * The window a wait blocks with nothing new before it returns, and the top
	 * window its elapsed report promises the next wait; `undefined` when only
	 * news ends it. A job or service wait follows `wait.idleTimeout`; a reply or
	 * parent wait always takes the ladder, since it also ends once no agent asked
	 * can still answer. On a subagent worker the credit spend is awaited calls, so the window is a promise.
	 */
	#idleSpan(
		replyWait: boolean,
		streak: IdleStreak | undefined,
		jobs: readonly AsyncJob[],
		remote: RemoteAsyncJobManager | undefined,
	): IdleSpan | undefined | Promise<IdleSpan> {
		const idleTimeout = replyWait ? "ladder" : waitIdleTimeout.get(this.session.settings);
		if (idleTimeout === "none") return undefined;
		if (idleTimeout !== "ladder") return { ms: idleTimeout, topMs: idleTimeout, kind: "fixed" };

		// Spend every watched credit on admission, even if a streak or endTurn already makes the wait long.
		const credited = jobs.filter(job => job.foregroundWindowSpent === true);
		if (remote) {
			// The credit is a field of main's row.
			return Promise.all(
				credited.map(job => remote.setForegroundWindowSpentAsync(job.id, job.generation, false)),
			).then(() => this.#ladderSpan(streak, jobs, credited.length > 0));
		}
		for (const job of credited) job.foregroundWindowSpent = false;
		return this.#ladderSpan(streak, jobs, credited.length > 0);
	}

	#ladderSpan(streak: IdleStreak | undefined, jobs: readonly AsyncJob[], tookCredit: boolean): IdleSpan {
		const long = Boolean(streak) || (this.#endTurn && jobs.length > 0) || tookCredit;
		const topMs = waitTopMs(this.session.getPromptCacheEntry?.());
		return { ms: long ? topMs : WAIT_SHORT_MS, topMs, kind: long ? "long" : "short" };
	}

	/**
	 * Agents blocked on an `endTurn` caller that nothing wakes once its turn
	 * ends (see `stalledWaiters`): no job of its own that can settle without it
	 * (a subagent's job whose subagent waits on it cannot), no live service, and
	 * no other wake of its session. Empty for any other caller, or when
	 * something will wake it.
	 */
	#blockedOnIdleCaller(
		messaging: WaitMessaging | undefined,
		jobs: readonly AsyncJob[],
		serviceRunning: boolean,
	): string[] {
		if (!this.#endTurn || !messaging || serviceRunning) return [];
		const { registry, senderId } = messaging;
		if (jobs.some(job => !job.agentId || !registry.awaits.blocksOn(job.agentId, senderId, 0))) return [];
		if (this.session.hasWakeAfterTurn?.()) return [];
		return stalledWaiters(registry, senderId).map(waiter => waiter.id);
	}

	/**
	 * End a wait whose window elapsed with nothing new: extend the idle streak
	 * and append the independent-work reminder on consecutive long waits.
	 */
	#elapsed(
		result: AgentToolResult<CoordinationDetails>,
		span: IdleSpan,
		elapsedMs: number,
		streak: IdleStreak | undefined,
	): AgentToolResult<CoordinationDetails> {
		const waitedMs = (streak?.waitedMs ?? 0) + elapsedMs;
		this.#idle = { endedAt: Date.now(), waitedMs };
		if (span.kind !== "long" || !streak || !result.useless) return result;
		const notice = prompt.render(this.#assignmentWait ? waitIdleForkTemplate : waitIdleTemplate, {
			waited: formatDuration(waitedMs),
			endTurn: this.#endTurn,
		});
		return { ...result, content: [...result.content, { type: "text", text: notice }] };
	}
}
