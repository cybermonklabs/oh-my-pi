/**
 * A report for an agent's owner when the owner conversation it answers cannot be confirmed: the one that asked
 * has ended, or no record named one. The report goes by IRC to the conversation that holds the owner's name now,
 * marked as a report for another conversation and naming that conversation when it is known. It never arrives
 * there as a task result of that conversation. When the conversation that holds the name is the one that asked (a
 * `/new` that rolled back), the report says so instead: it is that conversation's report, sent as a message.
 *
 * An owner name no record holds gets nothing by IRC: the bus refuses a send to an unknown name at once
 * (`Unknown agent`), so the report never waits for whoever registers the name next. A session that holds the name
 * but is changing conversation (`/new`, a switch, a reset) refuses the report and keeps nothing; it is sent again
 * once that change ends, so it is never dropped there.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { IrcSessionName } from "@oh-my-pi/pi-tui/tools/irc";
import type { ResultClaim } from "../async/job-manager";
import { AgentRegistry, MAIN_AGENT_ID, refInstanceId } from "../registry/agent-registry";
import { addressedRecord } from "../registry/persisted-agents";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { CustomMessage } from "../session/messages";
import { type PeerStateField, readSessionFields, type SessionMirrorState } from "../thread/session-mirror";
import { IrcBus, type IrcSend, isInstanceChangedRefusal } from "./bus";

/**
 * An owner conversation as a report names it: its session-instance id, with its session id and title when read,
 * and the entry it asked at ({@link IrcSessionName.entryId}) when that was read too.
 */
export interface OwnerConversation extends Partial<IrcSessionName> {
	instanceId: string;
	/**
	 * Every entry this conversation asked at for the job it is bound to, oldest first, when it asked from more than
	 * one: a leaf move back past one ask leaves the others, and the job stays this conversation's while its branch
	 * holds any of them. {@link IrcSessionName.entryId} is the newest of them its branch held when it was bound.
	 */
	askedAt?: string[];
}

/**
 * The entries `conversation` asked at for the job it is bound to, oldest first: each ask the binding names
 * ({@link OwnerConversation.askedAt}), else the one entry it names. Empty when it names none.
 */
export function askingEntries(conversation: Pick<OwnerConversation, "entryId" | "askedAt"> | undefined): string[] {
	if (conversation?.askedAt?.length) return conversation.askedAt;
	return conversation?.entryId === undefined ? [] : [conversation.entryId];
}

/**
 * Whether the conversation a job is bound to (`conversation`) still holds one of its asks, as `holdsEntry` reads its
 * branch: some entry of {@link askingEntries} it does not deny. It holds when the binding names no entry, or when
 * there is no `holdsEntry` to read the branch with (the check is made again where the branch is).
 */
export function holdsAnAsk(
	conversation: Pick<OwnerConversation, "entryId" | "askedAt"> | undefined,
	holdsEntry: ((entryId: string) => boolean) | undefined,
): boolean {
	if (!holdsEntry) return true;
	const entries = askingEntries(conversation);
	return entries.length === 0 || entries.some(entryId => holdsEntry(entryId) !== false);
}

/**
 * The session id and title of `session`, with the id of its leaf entry, read from that session: what a send stamps
 * as `fromSession`, so the entry names where in the conversation the send asked; a session whose leaf is at the root
 * (no entry yet, or reset there) is marked `beforeFirstEntry` instead. Undefined when the session names none (a peer
 * handle that lost its home thread, a test double).
 */
export function sessionNameOf(session: AgentSessionHandle | null | undefined): IrcSessionName | undefined {
	if (!session) return undefined;
	try {
		const sessionId = session.sessionManager.getSessionId();
		if (!sessionId) return undefined;
		const manager = session.sessionManager as typeof session.sessionManager & {
			getSessionName?: () => string | undefined;
			getLeafId?: () => string | null;
		};
		const title = manager.getSessionName?.()?.trim();
		// A leaf read as none (`null`) is at the root, before any entry of the branch (a new session, or a leaf reset
		// there); a handle that cannot read it names none.
		const leaf = manager.getLeafId?.();
		return {
			sessionId,
			...(title ? { title } : {}),
			...(typeof leaf === "string" ? { entryId: leaf } : {}),
			...(leaf === null ? { beforeFirstEntry: true as const } : {}),
		};
	} catch {
		return undefined;
	}
}

/** The fields of a session that {@link conversationOf} reads together. */
const CONVERSATION_FIELDS = [
	"instanceId",
	"sessionId",
	"instanceChanging",
] as const satisfies readonly PeerStateField[];

/**
 * The conversation instance `instanceId` of `session`, with the session's id, title and leaf entry when the session
 * runs that instance; without `instanceId`, the one the session runs now: read where the session asks something, it
 * names where in the conversation it asked. The session's instance, its session id and whether it is changing
 * conversation are read in one read (one call to a session homed on another thread), so a change of conversation
 * cannot fall between them. While the session changes conversation (`/new`, a switch, a branch), its instance id is
 * the one the change would install, which no conversation holds yet: it names no conversation, and is never an
 * asker. Undefined for it then (without `instanceId`, or when `instanceId` is that id). The title and the leaf entry
 * are kept only when the same read, taken again after them, still finds that instance running.
 */
export function conversationOf(
	session: AgentSessionHandle | null | undefined,
	instanceId?: string,
): OwnerConversation | undefined {
	const named = instanceId === undefined ? undefined : { instanceId };
	if (!session) return named;
	const read = () => session.readFields?.(CONVERSATION_FIELDS) ?? readSessionFields(session, CONVERSATION_FIELDS);
	let identity: Partial<SessionMirrorState>;
	try {
		identity = read();
	} catch {
		return named;
	}
	const wanted = instanceId ?? identity.instanceId;
	if (wanted === undefined) return undefined;
	if (identity.instanceChanging) return wanted === identity.instanceId ? undefined : { instanceId: wanted };
	const { sessionId } = identity;
	if (identity.instanceId !== wanted || !sessionId) return { instanceId: wanted };
	// The title and the leaf entry are no identity: they are kept only when read from the same session while it still
	// ran the same conversation, read again after them.
	const name = sessionNameOf(session);
	if (name?.sessionId !== sessionId) return { instanceId: wanted, sessionId };
	let after: Partial<SessionMirrorState>;
	try {
		after = read();
	} catch {
		return { instanceId: wanted, sessionId };
	}
	if (after.instanceChanging || after.instanceId !== wanted) return { instanceId: wanted, sessionId };
	return {
		instanceId: wanted,
		sessionId,
		...(name.title ? { title: name.title } : {}),
		...(name.entryId !== undefined ? { entryId: name.entryId } : {}),
		...(name.beforeFirstEntry ? { beforeFirstEntry: true as const } : {}),
	};
}

function describeConversation(conversation: OwnerConversation): string {
	if (!conversation.sessionId) return `instance ${conversation.instanceId}`;
	return `session ${conversation.sessionId}${conversation.title ? ` ("${conversation.title}")` : ""}`;
}

/**
 * Who reads an owner report sent by IRC: the conversation it answers, still holding the turn that asked
 * (`"asker"`); that conversation after it moved its leaf back past the turn that asked (`"left"`); or another
 * conversation of the owner's name (`"other"`).
 */
export type OwnerReportReader = "asker" | "left" | "other";

/**
 * The body of an owner report sent by IRC, in words true for its reader. To the conversation the report answers
 * (it holds the owner's name again, as after a `/new` that rolled back), it says the report is this conversation's,
 * sent as a message because it could not be delivered there as a task result. To that conversation once it moved
 * back past the turn that asked, it says so: the ask is no longer in this conversation, so the report is not its
 * task result. To any other conversation of the owner's name it carries the mark: a report for another
 * conversation, named when it is known, and not a task result of the one that reads it. Then the report as a task
 * result would have carried it.
 */
export function unconfirmedOwnerReportBody(
	agentId: string,
	report: string,
	conversation: OwnerConversation | undefined,
	reader: OwnerReportReader = "other",
): string {
	if (conversation && reader === "asker") {
		return (
			`Report from ${agentId} for this conversation (${describeConversation(conversation)}), sent as a message ` +
			`because it could not be delivered here as a task result.\n\n${report}`
		);
	}
	if (conversation && reader === "left") {
		return (
			`Report from ${agentId} for a turn this conversation (${describeConversation(conversation)}) moved back ` +
			`past, so it could not be delivered here. It is not a task result of this conversation.\n\n${report}`
		);
	}
	const mark = conversation
		? `Report from ${agentId} for your conversation ${describeConversation(conversation)}, which no longer holds ` +
			"your name, so it could not be delivered there."
		: `Report from ${agentId} for a conversation of yours that could not be identified.`;
	return `${mark} It is not a task result of this conversation.\n\n${report}`;
}

/**
 * The body of the message that tells an owner a report was lost ({@link sendLostOwnerReportNotice}). It names the
 * job that keeps the result and how to take it, and carries no result itself. With `resultGone`, nothing keeps the
 * result any more (its row went before the report ended), which the message says instead of promising a `wait`.
 */
export function lostOwnerReportBody(
	agentId: string,
	jobId: string,
	conversation?: OwnerConversation,
	resultGone = false,
): string {
	const of = conversation
		? `for your conversation ${describeConversation(conversation)}`
		: "for a conversation of yours";
	if (resultGone) {
		return `A report from ${agentId} ${of} was lost before it was read. Job ${jobId} no longer keeps its result.`;
	}
	return (
		`A report from ${agentId} ${of} was lost before it was read. Job ${jobId} keeps its result: \`wait\` for job ` +
		`${jobId} takes it here, once.`
	);
}

/** Who a lost report's notice goes to, read when it is sent: whoever owns the result at that moment. */
export type LostNoticeAddressee =
	| { ownerId: string | undefined; conversation?: OwnerConversation }
	| (() => { ownerId: string | undefined; conversation?: OwnerConversation } | undefined);

/**
 * Tell the result's owner by IRC that `agentId`'s report of job `jobId` was lost (`ReportCustody`): the job row keeps
 * the result, open to any conversation of that owner's name. Who that is comes from `addressee`, read where the
 * notice is sent and not where the report was lost: an owner may hand the row on in between, and the notice goes
 * where the row went. The message asks nothing (`wakeRelay`) and holds no claim.
 * It is sent once the current call returns, since a report is lost inside the bus's own bookkeeping (a forget, a full
 * mailbox) or a thread's exit, and nothing sends to the bus from inside its own bookkeeping. A message that reaches no
 * one is logged.
 */
export function sendLostOwnerReportNotice(
	agentId: string,
	addressee: LostNoticeAddressee,
	jobId: string,
	options: {
		resultGone?: boolean;
		noticeEnded?: (read: boolean) => void;
		/**
		 * Called once when the notice lands in a mailbox its owner reads from (the bus kept it), unless it ended first.
		 * Until then the notice is still on its way: queued here, or on the bus while a session may be taking it in.
		 */
		noticeLanded?: () => void;
		body?: string;
		/** The name this notice carries, for a sender that must be able to take it back ({@link IrcBus.retract}). */
		messageId?: string;
	} = {},
): LostNoticeSend {
	// The notice stops waiting to be read once, whichever way it stops: a reader took it, no mailbox kept it, or
	// the copy a mailbox kept went unread. Its sender is told once, and told whether a reader has it.
	let ended = false;
	const end = (read: boolean): void => {
		if (ended) return;
		ended = true;
		options.noticeEnded?.(read);
	};
	// The sender may take the notice back while it is still here, and must know when it is too late: a withdrawal
	// of what the notice promises is never delivered before the notice itself ({@link LostNoticeSend}). Where the
	// notice is: `queued` here, where a cancel takes it back; `admitting`, from the moment the bus has it, as a
	// session of the owner's may be taking it in, so a cancel can no longer keep the message from landing and is
	// answered `false`, leaving the notice's hold to the message's own end (read, refused, dropped unread); or
	// `ended`, gone nowhere or taken back.
	let state: "queued" | "admitting" | "ended" = "queued";
	const done = Promise.withResolvers<void>();
	queueMicrotask(() => {
		if (state !== "queued") return;
		const to = typeof addressee === "function" ? addressee() : addressee;
		if (to?.ownerId === undefined) {
			logger.warn("Lost owner report notice has no owner to go to", { from: agentId, jobId });
			state = "ended";
			end(false);
			done.resolve();
			return;
		}
		state = "admitting";
		void deliverLostOwnerReportNotice(
			agentId,
			to.ownerId,
			jobId,
			to.conversation,
			options.resultGone === true,
			end,
			options.body,
			options.messageId,
		).then(fate => {
			if (fate !== "kept") end(fate === "read");
			else if (!ended) options.noticeLanded?.();
			done.resolve();
		});
	});
	return {
		cancel: () => {
			if (state !== "queued") return false;
			state = "ended";
			end(false);
			done.resolve();
			return true;
		},
		done: done.promise,
	};
}

/**
 * A lost report's notice on its way out: the sender takes it back with `cancel` while it is still queued and nothing
 * has gone to the bus (answered `true`). Once the bus has it (a session may be admitting it), or it went nowhere,
 * `cancel` answers `false` and changes nothing: a message that lands keeps its notice's hold until it ends. The
 * sender then waits on `done`, which settles once the notice is with its owner or nowhere.
 */
export interface LostNoticeSend {
	cancel(): boolean;
	readonly done: Promise<void>;
}

/**
 * One result a withdrawal names ({@link lostOwnerResultsWithdrawnBody}): the job, its registration (the identity of
 * that one run, which a later job under the same id never shares), the child whose report of it was lost, and the
 * conversation it was for. `later` says whether another job holds the same id: one of the owner's that `stands`
 * (its result is not this one), or one this same notice names after it (`named`).
 */
export interface WithdrawnResult {
	jobId: string;
	registration?: string;
	agentId: string;
	conversation?: OwnerConversation;
	later?: "stands" | "named";
}

/**
 * What one notice tells an owner about results of its own that no longer wait: it names every one of them, with the
 * child each came from where they came from more than one. A job under an id that a later job of the owner's holds
 * now is "an earlier job X (not the job X there is now)"; any other is named with its registration as well, which a
 * job that takes the id after the notice went never shares. So the notice never says that the job the owner can
 * wait for now lost its result, whenever it is read.
 */
export function lostOwnerResultsWithdrawnBody(results: readonly WithdrawnResult[]): string {
	const conversationOf = (result: WithdrawnResult): string =>
		result.conversation
			? `for your conversation ${describeConversation(result.conversation)}`
			: "for a conversation of yours";
	const children = [...new Set(results.map(result => result.agentId))];
	const conversations = [...new Set(results.map(conversationOf))];
	const of = conversations.length === 1 ? conversations[0]! : "for conversations of yours";
	const names = results.map(result => {
		const notes: string[] = [];
		if (children.length > 1) notes.push(`from ${result.agentId}`);
		if (conversations.length > 1) notes.push(conversationOf(result));
		if (result.later === "stands") notes.push(`not the job ${result.jobId} there is now`);
		else if (result.registration !== undefined) notes.push(`registration ${result.registration}`);
		const name = result.later === undefined ? result.jobId : `an earlier job ${result.jobId}`;
		return notes.length === 0 ? name : `${name} (${notes.join("; ")})`;
	});
	const only = results.length === 1 ? results[0] : undefined;
	if (only) {
		const name = names[0]!;
		const subject = only.later === undefined ? `Job ${name}` : `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
		return `A report from ${only.agentId} ${of} was lost before it was read. ${subject} no longer keeps its result.`;
	}
	return (
		`Reports from ${children.join(", ")} ${of} were lost before they were read. These jobs no longer keep their ` +
		`results: ${names.join(", ")}.`
	);
}

/**
 * Show the person that no message could tell `ownerId` that these results went: its mailbox dropped the withdrawal
 * that names them every time it was sent ({@link lostOwnerResultsWithdrawnBody} is `body`). The warning goes to the
 * owner's session and to the main one, display only: it reaches no model, and the owner hears it by IRC from the next
 * delivery that reaches it.
 */
export function warnOfUntoldLosses(ownerId: string, jobIds: readonly string[], body: string): void {
	const content =
		`Warning: ${ownerId} could not be told that results of lost reports are gone. Its mailbox dropped every ` +
		`notice of it, and the next delivery that reaches ${ownerId} tells it again.\n\n${body}`;
	const record: CustomMessage = {
		role: "custom",
		customType: UNTOLD_LOSSES_MESSAGE_TYPE,
		content,
		display: true,
		details: { ownerId, jobIds: [...jobIds], body },
		attribution: "agent",
		timestamp: Date.now(),
	};
	const registry = AgentRegistry.global();
	for (const name of new Set([ownerId, MAIN_AGENT_ID])) {
		try {
			registry.get(name)?.session?.emitIrcRelayObservation(record);
		} catch (error) {
			logger.warn("The warning of untold lost results reached no session", {
				ownerId,
				session: name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/** The custom message type of {@link warnOfUntoldLosses}. */
export const UNTOLD_LOSSES_MESSAGE_TYPE = "async-jobs:untold-losses";

/**
 * The notice's own sends. A refusal by the session that holds the owner's name is the state that loses reports in
 * the first place (a change of conversation), so the notice waits for that change to end and goes again, under the
 * report's own bound ({@link REFUSED_REPORT_RESENDS}). A notice that reaches no one, or that runs out of those
 * sends, is logged. A copy the bus keeps is delivered by the owner's next read, so it is done here.
 *
 * What it answers is where the notice stands: `read` where a reader or a session of the owner's took it, `kept`
 * where a mailbox holds it for a later read (`onEnded` then says when that read, or a drop, ends the wait), and
 * `gone` where nobody can read it.
 */
async function deliverLostOwnerReportNotice(
	agentId: string,
	ownerId: string,
	jobId: string,
	conversation: OwnerConversation | undefined,
	resultGone: boolean,
	onEnded?: (read: boolean) => void,
	text?: string,
	messageId?: string,
): Promise<"read" | "kept" | "gone"> {
	const body = text ?? lostOwnerReportBody(agentId, jobId, conversation, resultGone);
	try {
		for (let resends = 0; ; resends++) {
			// The fate of a copy a mailbox keeps: the owner's read takes it, and a bus the owner left or a full
			// mailbox drops it unread. Either way the notice stops waiting, and whatever it promised ends with it.
			// A copy settled before this send answers is reported once the answer names it as kept.
			let kept = false;
			let settledEarly: "read" | "dropped" | undefined;
			const receipt = await IrcBus.global().send(
				{ from: agentId, to: ownerId, body, wakeRelay: true, ...(messageId ? { id: messageId } : {}) },
				undefined,
				read => {
					if (kept) onEnded?.(read);
					else settledEarly = read ? "read" : "dropped";
				},
			);
			// A session of the owner's took the notice: it is read, and it waits for nothing.
			if (receipt.outcome !== "failed") return "read";
			if (receipt.kept) {
				kept = true;
				if (settledEarly !== undefined) onEnded?.(settledEarly === "read");
				return "kept";
			}
			if (resends >= REFUSED_REPORT_RESENDS || !isInstanceChangedRefusal(receipt)) {
				logger.warn("Lost owner report notice not delivered", {
					from: agentId,
					to: ownerId,
					jobId,
					error: receipt.error,
					resends,
				});
				return "gone";
			}
			await admissionOf(receipt.to);
		}
	} catch (error) {
		logger.warn("Lost owner report notice send threw", {
			from: agentId,
			to: ownerId,
			jobId,
			error: error instanceof Error ? error.message : String(error),
		});
		return "gone";
	}
}

/** What an unconfirmed owner report carries besides its report. */
export interface UnconfirmedOwnerReportOptions {
	conversation?: OwnerConversation;
	replyTo?: string;
	sequence?: number;
	/** Session-instance id of the reporting agent's conversation: the sender. */
	fromInstance?: string;
	/**
	 * Told once a text-only report reached the owner: its session took it, or the owner read the copy its mailbox
	 * kept (`AsyncJobManagerApi.ownerReached`). A report of a job's result needs none: its claim settles on the
	 * thread that holds the row and counts there.
	 */
	reached?: () => void;
}

/**
 * The report an unconfirmed owner report sends: its text, for a wake turn's report that no job carries, or the claim
 * on the settled result of the job that carries it (`AsyncJobManagerApi.claimResult`, route `report`), whose payload
 * is the text: the completed job's result, else its error.
 */
export type OwnerReportSource = string | (() => ResultClaim);

/**
 * The IRC send of an owner report. It asks nothing (`wakeRelay`), so the owner's turn does not answer it back.
 * `holder` is the session instance that holds the owner's name as the report is sent (undefined: none is known),
 * and `holdsAsk` whether that session still holds the turn that asked (`AgentSessionHandle.holdsEntry`; undefined:
 * not known, which counts as held, as an entry the session cannot place does). When the holder is the conversation
 * the report is for, the report says it is that conversation's, or that the conversation moved back past the turn
 * that asked, and is addressed to it (`toInstance`): a holder that changed conversation meanwhile refuses it, and
 * {@link sendUnconfirmedOwnerReport} sends it again, so those words never reach another conversation. Any other
 * report carries the mark and no `toInstance`: it goes to whoever holds the owner's name.
 */
export function unconfirmedOwnerReport(
	agentId: string,
	ownerId: string,
	report: string,
	options: UnconfirmedOwnerReportOptions = {},
	holder?: string,
	holdsAsk?: boolean,
): IrcSend {
	const conversation = options.conversation;
	const toAsker = conversation !== undefined && holder === conversation.instanceId;
	const reader: OwnerReportReader = !toAsker ? "other" : holdsAsk === false ? "left" : "asker";
	return {
		from: agentId,
		to: ownerId,
		body: unconfirmedOwnerReportBody(agentId, report, conversation, reader),
		wakeRelay: true,
		...(toAsker && conversation ? { toInstance: conversation.instanceId } : {}),
		...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
		...(options.sequence !== undefined ? { sequence: options.sequence } : {}),
		...(options.fromInstance !== undefined ? { fromInstance: options.fromInstance } : {}),
	};
}

/**
 * How many times one report is sent again after the name's holder refused it. Each time first waits for that
 * holder's change of conversation to end, so a report runs out of them only against a holder that starts another
 * change each time one ends, or one that goes on refusing outside any change. A wake-turn relay the waker refused
 * is sent again under the same bound (task executor `relayWakeTurnOutput`).
 */
export const REFUSED_REPORT_RESENDS = 8;

/**
 * Sends {@link unconfirmedOwnerReport} to the conversation that holds the owner's name, in words true for it. A
 * report of a job's result first takes the claim on that result, once, before it builds its message: a result another
 * route claimed first (a `wait`, a kill, a delivery) is not sent, and while the report holds the claim no other route
 * hands the result over. A refusal by the session that holds the name delivered and kept nothing (it was changing
 * conversation): the report is sent again once that change ends, to the conversation that holds the name then,
 * still under the claim. A delivered report keeps the claim for good. One the bus kept in the owner's mailbox for its
 * next read (`IrcDeliveryReceipt.kept`) holds it until that copy's fate is known: a read that takes it keeps the
 * claim for good; the bus dropping it unread (it forgot the owner, or the mailbox was full) loses the report: the
 * claim goes back to the row, any conversation of the owner's name may take the result, and the owner is told
 * (`ReportCustody`, {@link sendLostOwnerReportNotice}). One that fails for good hands it back, and is logged: the
 * report has no other route. The thread that holds the job's row settles a claim this thread took there (a subagent
 * worker's report) from each copy's end, also after this thread is gone. The send returns once the bus delivered,
 * kept or refused the copy for good: it never waits for a kept copy's fate, which settles the claim (when the report
 * holds one) on its own, so the owner's mailbox never holds back the sender's relay to anyone else.
 */
export async function sendUnconfirmedOwnerReport(
	agentId: string,
	ownerId: string,
	report: OwnerReportSource,
	options: UnconfirmedOwnerReportOptions = {},
): Promise<void> {
	let claim: Extract<ResultClaim, { won: true }> | undefined;
	let delivered = false;
	try {
		let text: string;
		if (typeof report === "string") {
			text = report;
		} else {
			const taken = report();
			if (!taken.won) return;
			claim = taken;
			text = taken.payload.text ?? taken.payload.error ?? "";
		}
		for (let resends = 0; ; resends++) {
			// The instance a send to the name is addressed to now, read as the bus reads it (`IrcBus.send`).
			const ref = options.conversation !== undefined ? addressedRecord(AgentRegistry.global(), ownerId) : undefined;
			const holder = refInstanceId(ref);
			const asked = options.conversation;
			// Whether the holder, when it is the conversation that asked, still holds one of its asks: undefined when no
			// ask names an entry, or when the first read that does not deny it cannot be made.
			let holdsAsk: boolean | undefined;
			if (asked && holder === asked.instanceId) {
				for (const entryId of askingEntries(asked)) {
					holdsAsk = await holdsEntryOf(ref?.session, entryId);
					if (holdsAsk !== false) break;
				}
			}
			// A report that holds a claim gives the bus, as the fate of a copy it keeps, the claim's custody on the thread
			// that holds the job's row (`rowThreadFate`): the bus settles the claim from that fate where the copy is, also
			// when this thread is gone by then. A text-only report holds no claim: the owner's read of its copy is told
			// to `reached`.
			const reached = options.reached;
			const receipt = await IrcBus.global().send(
				unconfirmedOwnerReport(agentId, ownerId, text, options, holder, holdsAsk),
				undefined,
				claim
					? (claim.rowThreadFate ?? claim.settle)
					: reached
						? read => {
								if (read) tellOwnerReached(reached, agentId, ownerId);
							}
						: undefined,
			);
			if (receipt.outcome !== "failed") {
				delivered = true;
				if (!claim && reached) tellOwnerReached(reached, agentId, ownerId);
				return;
			}
			// A message the bus kept in the owner's mailbox is the report's one copy: the claim stays the report's, so no
			// `wait` or kill hands the same result over beside it, until a read takes that copy (delivered) or the bus
			// drops it unread (the report is lost). The bus settles the claim from that fate; a report with no claim has
			// nothing to settle. Either way the send is done here.
			if (receipt.kept) {
				claim = undefined;
				return;
			}
			if (resends >= REFUSED_REPORT_RESENDS || !isInstanceChangedRefusal(receipt)) {
				logger.warn("Unconfirmed owner report not delivered", {
					from: agentId,
					to: ownerId,
					error: receipt.error,
					resends,
				});
				return;
			}
			await admissionOf(receipt.to);
		}
	} catch (error) {
		logger.warn("Unconfirmed owner report send threw", {
			from: agentId,
			to: ownerId,
			error: error instanceof Error ? error.message : String(error),
		});
	} finally {
		if (claim) settleReportClaim(claim, delivered, agentId, ownerId);
	}
}

/** Tell `reached` that a text-only owner report reached its owner; a failure is logged, never thrown at the bus. */
function tellOwnerReached(reached: () => void, agentId: string, ownerId: string): void {
	try {
		reached();
	} catch (error) {
		logger.warn("Owner report: its manager could not be told that the report reached the owner", {
			from: agentId,
			to: ownerId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Settle an owner report's `claim` on its job's result (kept for good when `delivered`, else handed back), logged. */
function settleReportClaim(
	claim: Extract<ResultClaim, { won: true }>,
	delivered: boolean,
	agentId: string,
	ownerId: string,
): void {
	try {
		claim.settle(delivered);
	} catch (error) {
		logger.warn("Owner report could not settle its claim on the job's result", {
			from: agentId,
			to: ownerId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Whether `session` still holds the turn that asked at `entryId` (`AgentSessionHandle.holdsEntry` on this thread,
 * `readHoldsEntry` by one call to a session homed on another). Undefined when that cannot be read: no session, a
 * handle without either, or a check that failed.
 */
async function holdsEntryOf(
	session: AgentSessionHandle | null | undefined,
	entryId: string,
): Promise<boolean | undefined> {
	try {
		if (session?.holdsEntry) return session.holdsEntry(entryId);
		return await session?.readHoldsEntry?.(entryId);
	} catch (error) {
		logger.warn("Owner report: whether the owner still holds the asking turn could not be read", {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * Until the session that holds `name` admits IRC messages again (its change of conversation ended, or it was
 * disposed); at once when no live session holds the name, or when the wait fails (its thread ended): the next send
 * reaches whoever holds the name then, or fails. An owner report and a wake-turn relay wait here after a refusal.
 */
export async function admissionOf(name: string): Promise<void> {
	try {
		await AgentRegistry.global().get(name)?.session?.waitForIrcAdmission();
	} catch (error) {
		logger.debug("IRC admission wait failed", {
			to: name,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
