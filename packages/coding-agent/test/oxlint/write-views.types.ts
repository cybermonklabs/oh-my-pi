/**
 * The views hold no writer, by type. A view is a type of the same object as the full one, not a separate object:
 * `SessionJournalView` (session/session-manager.ts) has no member that moves the session's leaf, changes its file,
 * releases its transcript or seals its writer, `AsyncJobManagerView` (async/job-manager.ts) has no member that ends a
 * job and hands out job rows without their `abortController`, and `IrcBusReads` (irc/bus.ts) has no `send`.
 * `bun check` (the package's `check:types`) compiles this file with src and proves it.
 *
 * For each holder of a view below, each way of reaching the view calls a writer through it, and each such call has a
 * `@ts-expect-error` directive on the line above it. While the holder's type lacks the writer, the call is an error
 * and the directive uses it. When the holder has the full type again, the call compiles, the directive is unused, and
 * `bun check` fails with TS2578 at that directive. Beside each writer call, a read call reaches the view the same way
 * with no directive: a row cannot pass because its way of reaching the view does not compile.
 *
 * The ways: an alias of a function that returns the view; `new Proxy(view, {})`, typed as its target; the result of
 * another object's method; `structuredClone(view)`, typed as its input; a callback parameter that shadows the view's
 * name; and an alias of a helper whose return type is inferred from the holder.
 *
 * The last rows prove that the full session manager fits the session view, and that the session view fits the
 * read-only session types that hosts and tools hold, so the view can stand where those types are.
 */
import type { AsyncJobManagerApi, AsyncJobManagerView } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { IrcBusApi, IrcBusReads, IrcSend, ircBusReads } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentViewSessionManager } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { BashAppendDestination } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import type {
	ReadonlySessionManager,
	SessionJournalView,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

/** The session's own journal: `AgentSession.sessionManager`. */
type SessionHeld = AgentSession["sessionManager"];

/** The session journal, returned with a type inferred from the session. */
function sessionJournal(session: AgentSession) {
	return session.sessionManager;
}

export function sessionHeldRows(session: AgentSession, view: SessionHeld, entryId: string): void {
	const read = (): SessionHeld => view;
	const lookup = read;
	lookup().getLeafId();
	// @ts-expect-error The session's journal has no `branch`: through an alias of a function.
	lookup().branch(entryId);

	const proxied = new Proxy(view, {});
	proxied.getLeafId();
	// @ts-expect-error The session's journal has no `branch`: through a proxy.
	proxied.branch(entryId);

	const holder = { journal: (): SessionHeld => view };
	holder.journal().getLeafId();
	// @ts-expect-error The session's journal has no `branch`: through another object's method.
	holder.journal().branch(entryId);

	const cloned = structuredClone(view);
	cloned.getLeafId();
	// @ts-expect-error The session's journal has no `branch`: through a structured clone.
	cloned.branch(entryId);

	[view].forEach(view => view.getLeafId());
	// @ts-expect-error The session's journal has no `branch`: through a shadowing callback parameter.
	[view].forEach(view => view.branch(entryId));

	const lookupJournal = sessionJournal;
	lookupJournal(session).getLeafId();
	// @ts-expect-error The session's journal has no `branch`: through an alias of a helper.
	lookupJournal(session).branch(entryId);
}

/** The journal a turn recovery reads: `TurnRecoveryHost.sessionManager`. */
type RecoveryHeld = TurnRecoveryHost["sessionManager"];

/** The turn recovery's journal, returned with a type inferred from its host. */
function recoveryJournal(host: TurnRecoveryHost) {
	return host.sessionManager;
}

export function recoveryHeldRows(host: TurnRecoveryHost, view: RecoveryHeld, entryId: string): void {
	const read = (): RecoveryHeld => view;
	const lookup = read;
	lookup().getLeafId();
	// @ts-expect-error The turn recovery's journal has no `branch`: through an alias of a function.
	lookup().branch(entryId);

	const proxied = new Proxy(view, {});
	proxied.getLeafId();
	// @ts-expect-error The turn recovery's journal has no `branch`: through a proxy.
	proxied.branch(entryId);

	const holder = { journal: (): RecoveryHeld => view };
	holder.journal().getLeafId();
	// @ts-expect-error The turn recovery's journal has no `branch`: through another object's method.
	holder.journal().branch(entryId);

	const cloned = structuredClone(view);
	cloned.getLeafId();
	// @ts-expect-error The turn recovery's journal has no `branch`: through a structured clone.
	cloned.branch(entryId);

	[view].forEach(view => view.getLeafId());
	// @ts-expect-error The turn recovery's journal has no `branch`: through a shadowing callback parameter.
	[view].forEach(view => view.branch(entryId));

	const lookupJournal = recoveryJournal;
	lookupJournal(host).getLeafId();
	// @ts-expect-error The turn recovery's journal has no `branch`: through an alias of a helper.
	lookupJournal(host).branch(entryId);
}

/** The journal a bash result is appended to: `BashAppendDestination.manager`. */
type BashHeld = BashAppendDestination["manager"];

/** The bash destination's journal, returned with a type inferred from the destination. */
function destinationJournal(destination: BashAppendDestination) {
	return destination.manager;
}

export function bashHeldRows(destination: BashAppendDestination, view: BashHeld, entryId: string): void {
	const read = (): BashHeld => view;
	const lookup = read;
	lookup().getLeafId();
	// @ts-expect-error The bash destination's journal has no `branch`: through an alias of a function.
	lookup().branch(entryId);

	const proxied = new Proxy(view, {});
	proxied.getLeafId();
	// @ts-expect-error The bash destination's journal has no `branch`: through a proxy.
	proxied.branch(entryId);

	const holder = { journal: (): BashHeld => view };
	holder.journal().getLeafId();
	// @ts-expect-error The bash destination's journal has no `branch`: through another object's method.
	holder.journal().branch(entryId);

	const cloned = structuredClone(view);
	cloned.getLeafId();
	// @ts-expect-error The bash destination's journal has no `branch`: through a structured clone.
	cloned.branch(entryId);

	[view].forEach(view => view.getLeafId());
	// @ts-expect-error The bash destination's journal has no `branch`: through a shadowing callback parameter.
	[view].forEach(view => view.branch(entryId));

	const lookupJournal = destinationJournal;
	lookupJournal(destination).getLeafId();
	// @ts-expect-error The bash destination's journal has no `branch`: through an alias of a helper.
	lookupJournal(destination).branch(entryId);
}

/** A holder of the job manager's view. */
interface JobsHolder {
	readonly jobs: AsyncJobManagerView;
}

/** The holder's job manager, returned with a type inferred from the holder. */
function heldJobs(holder: JobsHolder) {
	return holder.jobs;
}

export function jobsViewRows(jobsHolder: JobsHolder, view: AsyncJobManagerView): void {
	const read = (): AsyncJobManagerView => view;
	const lookup = read;
	lookup().getRunningJobs();
	// @ts-expect-error The job manager's view has no `cancelAll`: through an alias of a function.
	lookup().cancelAll();

	const proxied = new Proxy(view, {});
	proxied.getRunningJobs();
	// @ts-expect-error The job manager's view has no `cancelAll`: through a proxy.
	proxied.cancelAll();

	const holder = { jobs: (): AsyncJobManagerView => view };
	holder.jobs().getRunningJobs();
	// @ts-expect-error The job manager's view has no `cancelAll`: through another object's method.
	holder.jobs().cancelAll();

	const cloned = structuredClone(view);
	cloned.getRunningJobs();
	// @ts-expect-error The job manager's view has no `cancelAll`: through a structured clone.
	cloned.cancelAll();

	[view].forEach(view => view.getRunningJobs());
	// @ts-expect-error The job manager's view has no `cancelAll`: through a shadowing callback parameter.
	[view].forEach(view => view.cancelAll());

	const lookupJobs = heldJobs;
	lookupJobs(jobsHolder).getRunningJobs();
	// @ts-expect-error The job manager's view has no `cancelAll`: through an alias of a helper.
	lookupJobs(jobsHolder).cancelAll();
}

/**
 * The view's rows and the journal's release and seal. A row the job manager's view hands out has no
 * `abortController`, so a reader cannot end the job's run through it, however it got the row; the session's journal
 * has no `releaseRetainedEntries`, which clears the transcript held in memory and seals the writer, and no `seal`,
 * after which every write of the live session is a dropped no-op.
 */
export function viewRowRows(
	view: AsyncJobManagerView,
	session: AgentSession,
	journal: SessionJournalView,
	id: string,
): void {
	void view.getJob(id)?.status;
	// @ts-expect-error A row of the job manager's view has no `abortController`: through `getJob`.
	view.getJob(id)?.abortController.abort();
	void view.getRunningJobs()[0]?.status;
	// @ts-expect-error A row of the job manager's view has no `abortController`: through `getRunningJobs`.
	view.getRunningJobs()[0]?.abortController.abort();
	void view.getRecentJobs()[0]?.status;
	// @ts-expect-error A row of the job manager's view has no `abortController`: through `getRecentJobs`.
	view.getRecentJobs()[0]?.abortController.abort();
	void view.getAllJobs()[0]?.status;
	// @ts-expect-error A row of the job manager's view has no `abortController`: through `getAllJobs`.
	view.getAllJobs()[0]?.abortController.abort();
	view.registerDeliverySink(id, (_jobId, _text, job) => {
		void job?.status;
		// @ts-expect-error A row of the job manager's view has no `abortController`: through a delivery sink.
		job?.abortController.abort();
	});

	journal.getLeafId();
	// @ts-expect-error The session's journal has no `releaseRetainedEntries`.
	journal.releaseRetainedEntries();
	session.sessionManager.getLeafId();
	// @ts-expect-error The session's journal has no `releaseRetainedEntries`: through the session.
	session.sessionManager.releaseRetainedEntries();
	journal.getLeafId();
	// @ts-expect-error The session's journal has no `seal`.
	journal.seal();
	session.sessionManager.getLeafId();
	// @ts-expect-error The session's journal has no `seal`: through the session.
	session.sessionManager.seal();
}

/** A holder of the bus's reads. */
interface BusHolder {
	readonly bus: IrcBusReads;
}

/** The holder's bus, returned with a type inferred from the holder. */
function heldBus(holder: BusHolder) {
	return holder.bus;
}

/** `reads` is the bus module's own `ircBusReads`, the one way executor.ts gets the bus. */
export function busReadsRows(
	reads: typeof ircBusReads,
	busHolder: BusHolder,
	view: IrcBusReads,
	agentId: string,
	message: IrcSend,
): void {
	const lookup = reads;
	lookup().unreadCount(agentId);
	// @ts-expect-error The bus's reads have no `send`: through an alias of `ircBusReads`.
	void lookup().send(message);

	const proxied = new Proxy(view, {});
	proxied.unreadCount(agentId);
	// @ts-expect-error The bus's reads have no `send`: through a proxy.
	void proxied.send(message);

	const holder = { bus: (): IrcBusReads => view };
	holder.bus().unreadCount(agentId);
	// @ts-expect-error The bus's reads have no `send`: through another object's method.
	void holder.bus().send(message);

	const cloned = structuredClone(view);
	cloned.unreadCount(agentId);
	// @ts-expect-error The bus's reads have no `send`: through a structured clone.
	void cloned.send(message);

	[view].forEach(view => view.unreadCount(agentId));
	// @ts-expect-error The bus's reads have no `send`: through a shadowing callback parameter.
	[view].forEach(view => void view.send(message));

	const lookupBus = heldBus;
	lookupBus(busHolder).unreadCount(agentId);
	// @ts-expect-error The bus's reads have no `send`: through an alias of a helper.
	void lookupBus(busHolder).send(message);
}

type Assert<T extends true> = T;

/** Whether `P` is assignable to `T`, undistributed. */
type Fits<P, T> = [P] extends [T] ? true : false;

export type FullManagerFitsJournalView = Assert<Fits<SessionManager, SessionJournalView>>;
export type JournalViewFitsAgentView = Assert<Fits<SessionJournalView, AgentViewSessionManager>>;
export type JournalViewFitsReadonly = Assert<Fits<SessionJournalView, ReadonlySessionManager>>;
export type FullJobManagerFitsView = Assert<Fits<AsyncJobManagerApi, AsyncJobManagerView>>;
export type FullBusFitsReads = Assert<Fits<IrcBusApi, IrcBusReads>>;

// @ts-expect-error The session view lacks the writers, so it does not fit the full session manager.
export type JournalViewIsNotFull = Assert<Fits<SessionJournalView, SessionManager>>;
