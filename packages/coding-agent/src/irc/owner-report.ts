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
import { AgentRegistry, refInstanceId } from "../registry/agent-registry";
import { addressedRecord } from "../registry/persisted-agents";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { type PeerStateField, readSessionFields, type SessionMirrorState } from "../thread/session-mirror";
import { IrcBus, type IrcSend, isInstanceChangedRefusal } from "./bus";

/**
 * An owner conversation as a report names it: its session-instance id, with its session id and title when read,
 * and the entry it asked at ({@link IrcSessionName.entryId}) when that was read too.
 */
export interface OwnerConversation extends Partial<IrcSessionName> {
	instanceId: string;
}

/**
 * The session id and title of `session`, with the id of its leaf entry, read from that session: what a send stamps
 * as `fromSession`, so the entry names where in the conversation the send asked. Undefined when the session names
 * none (a peer handle that lost its home thread, a test double).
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
		const entryId = manager.getLeafId?.() ?? undefined;
		return {
			sessionId,
			...(title ? { title } : {}),
			...(entryId !== undefined ? { entryId } : {}),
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

/** What an unconfirmed owner report carries besides its report. */
export interface UnconfirmedOwnerReportOptions {
	conversation?: OwnerConversation;
	replyTo?: string;
	sequence?: number;
	/** Session-instance id of the reporting agent's conversation: the sender. */
	fromInstance?: string;
	/**
	 * Asked before each send of {@link sendUnconfirmedOwnerReport}: false once the report's result reached the owner
	 * another way (a `wait` took it from the job that carries it), and nothing more is sent. Absent: always owed.
	 */
	owed?: () => boolean;
	/** Called once the report is delivered: the job that carries its result records that the owner has it. */
	onDelivered?: () => void;
}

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
 * change each time one ends, or one that goes on refusing outside any change.
 */
const REFUSED_REPORT_RESENDS = 8;

/**
 * Sends {@link unconfirmedOwnerReport} to the conversation that holds the owner's name, in words true for it. A
 * refusal by the session that holds the name delivered and kept nothing (it was changing conversation): the report
 * is sent again once that change ends, to the conversation that holds the name then, unless its result reached the
 * owner another way meanwhile (`owed`). A delivered report is recorded (`onDelivered`), so the job that carries its
 * result never hands it over a second time. Any other failed send is logged: the report has no other route.
 */
export async function sendUnconfirmedOwnerReport(
	agentId: string,
	ownerId: string,
	report: string,
	options: UnconfirmedOwnerReportOptions = {},
): Promise<void> {
	try {
		for (let resends = 0; ; resends++) {
			if (!stillOwed(agentId, ownerId, options)) return;
			// The instance a send to the name is addressed to now, read as the bus reads it (`IrcBus.send`).
			const ref = options.conversation !== undefined ? addressedRecord(AgentRegistry.global(), ownerId) : undefined;
			const holder = refInstanceId(ref);
			const asked = options.conversation;
			const holdsAsk =
				asked?.entryId !== undefined && holder === asked.instanceId
					? await holdsEntryOf(ref?.session, asked.entryId)
					: undefined;
			const receipt = await IrcBus.global().send(
				unconfirmedOwnerReport(agentId, ownerId, report, options, holder, holdsAsk),
			);
			if (receipt.outcome !== "failed") {
				recordDelivery(agentId, ownerId, options);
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

/** Whether the report is still owed (`options.owed`); a check that throws counts as owed: it has no other route. */
function stillOwed(agentId: string, ownerId: string, options: UnconfirmedOwnerReportOptions): boolean {
	try {
		return options.owed?.() ?? true;
	} catch (error) {
		logger.warn("Unconfirmed owner report could not check its job", {
			from: agentId,
			to: ownerId,
			error: error instanceof Error ? error.message : String(error),
		});
		return true;
	}
}

/** Calls `options.onDelivered`; a failure is logged, as the report itself was delivered. */
function recordDelivery(agentId: string, ownerId: string, options: UnconfirmedOwnerReportOptions): void {
	try {
		options.onDelivered?.();
	} catch (error) {
		logger.warn("Delivered owner report could not be recorded on its job", {
			from: agentId,
			to: ownerId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Until the session that holds `name` admits IRC messages again (its change of conversation ended, or it was
 * disposed); at once when no live session holds the name, or when the wait fails (its thread ended): the next send
 * reaches whoever holds the name then, or fails.
 */
async function admissionOf(name: string): Promise<void> {
	try {
		await AgentRegistry.global().get(name)?.session?.waitForIrcAdmission();
	} catch (error) {
		logger.debug("Owner admission wait failed", {
			to: name,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
