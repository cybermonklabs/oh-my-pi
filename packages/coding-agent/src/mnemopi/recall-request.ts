/**
 * The session request a Mnemopi recall sends its query with.
 *
 * A recall's query is built from the conversation: a prompt's latest turns (`beforeAgentStartPrompt`), the turn a run
 * starts on (`maybeRecallOnAgentStart`), the messages a compaction summarizes (`recallForCompaction`). The request
 * Mnemopi sends over it is the query's embedding, on Mnemopi's own transport, so it carries conversation text. The
 * recall takes the session's `mnemopi-recall` ticket before it reads the conversation ({@link takeRecallRequest}) and
 * runs inside {@link inRecall}. The memory's dispatch hold meets the ticket there (`retainedTurnHold`) and checks it as
 * the last step before the request leaves: a query that a transition left behind is refused with nothing sent, and the
 * sender records the refusal ({@link recallRefusal}). A recall that the session gave no ticket sends nothing remote. A
 * recall whose banks live on another thread checks the ticket on this thread before the query crosses
 * ({@link checkCarriedRecall}).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { SessionSend } from "../session/provider-send";
import {
	SessionRequestCensusError,
	type SessionRequestPath,
	type StaleRequestError,
} from "../session/session-request-census";

/** What a recall reads of its session: the request builder. */
export interface RecallSession {
	requestSend(path: SessionRequestPath): SessionSend;
}

/** The request a recall took for its query, or why it took none. */
export interface RecallRequest {
	/** The session's `mnemopi-recall` request; undefined when the session gave none. */
	readonly request: SessionSend | undefined;
	/** Why there is no request. */
	readonly missing?: string;
}

const carried = new AsyncLocalStorage<RecallRequest>();
/** Recalls whose refusal for want of a ticket is logged already: one line per recall. */
const loggedMissing = new WeakSet<RecallRequest>();

/** The `mnemopi-recall` request of a recall `session` starts now, before the recall reads the conversation. */
export function takeRecallRequest(session: RecallSession): RecallRequest {
	try {
		return { request: session.requestSend("mnemopi-recall") };
	} catch (error) {
		return { request: undefined, missing: `the session refused the request: ${toError(error).message}` };
	}
}

/** Runs `recall`, a recall of one query, with `request` carried to every request Mnemopi sends for it. */
export function inRecall<T>(request: RecallRequest, recall: () => Promise<T>): Promise<T> {
	return carried.run(request, recall);
}

/** The recall whose query the running request carries; undefined outside {@link inRecall}. */
export function carriedRecall(): RecallRequest | undefined {
	return carried.getStore();
}

/** `recall`'s request, for a send over its query. Throws, and nothing is sent, when the session gave none. */
export function recallRequestOf(recall: RecallRequest): SessionSend {
	if (recall.request) return recall.request;
	const error = new SessionRequestCensusError(
		`A recall's query reached Mnemopi's transport without a session ticket: ${recall.missing ?? "the session gave none"}.`,
	);
	if (!loggedMissing.has(recall)) {
		loggedMissing.add(recall);
		logger.warn("Mnemopi: refused a recall's request on Mnemopi's own transport; nothing was sent", {
			cause: error.message,
		});
	}
	throw error;
}

/** The stale refusal that a send of `recall`'s query met, if any. */
export function recallRefusal(recall: RecallRequest): StaleRequestError | undefined {
	return recall.request?.refusal();
}

/**
 * For a recall whose banks live on another thread: the carried recall's ticket, checked on this thread inside the
 * `/pause` gate before the query crosses. The other thread sends the query's embedding behind its own hold, which this
 * thread's ticket cannot reach. Throws, and nothing crosses, when the ticket is stale or the session gave none.
 */
export async function checkCarriedRecall(signal?: AbortSignal): Promise<void> {
	const recall = carried.getStore();
	if (!recall) return;
	await recallRequestOf(recall).hold(signal)();
}
