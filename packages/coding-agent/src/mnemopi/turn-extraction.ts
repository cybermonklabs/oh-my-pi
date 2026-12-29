/**
 * A retained turn's fact extraction and the session request it sends with.
 *
 * At a turn end Mnemopi stores the turn's transcript, and the store extracts facts from its user messages in the
 * background through the backend's completion (`backend.ts`). That request carries conversation text, so it takes the
 * session's `mnemopi-extract` ticket, taken when the turn's retention is requested ({@link takeTurnRequest}). The
 * ticket travels with the stored transcript: the retention stores it inside {@link inRetainedTurn}; the store's
 * `remember` starts the extraction task synchronously inside that call (`scheduleFactExtraction` in
 * `@oh-my-pi/pi-mnemopi/core/beam/store`), and an AsyncLocalStorage scope reaches every continuation of a task started
 * inside it, the backend's completion included ({@link carriedRetainedTurn}). A request Mnemopi sends over the turn's
 * text on its own transport (`llmMode: remote`, a remote embedding) meets the ticket in the memory's dispatch hold
 * ({@link retainedTurnHold}).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { DispatchHold } from "@oh-my-pi/pi-ai";
import type { MnemopiRemoteExtraction } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { clipToWindow, DEFAULT_INPUT_CHARS } from "@oh-my-pi/pi-mnemopi/core/text-window";
import { logger, toError } from "@oh-my-pi/pi-utils";
import { type HindsightMessage, prepareUserRetentionTranscript } from "../hindsight/content";
import { messageEntryAt } from "../hindsight/transcript";
import { redactMemorySecrets } from "../memory-backend/redact";
import { noConversation, type SendGates, type SessionSend, sendHold } from "../session/provider-send";
import {
	SessionRequestCensusError,
	type SessionRequestPath,
	StaleRequestError,
} from "../session/session-request-census";
import type { SessionManager } from "../session/session-manager";
import { carriedRecall, recallRequestOf } from "./recall-request";

/** What a retained turn's extraction reads of its session: the committed branch, and the request builder. */
export interface RetainedTurnSession {
	readonly sessionManager: Pick<
		SessionManager,
		"getLoadedBranch" | "getBranchView" | "isHistoryLoaded" | "withHistory"
	>;
	requestSend(path: SessionRequestPath): SessionSend;
}

/** The request a retention took for its turn's extraction, or why it took none. */
export interface TurnRequest {
	/** The session's `mnemopi-extract` request; undefined when the session gave none. */
	readonly request: SessionSend | undefined;
	/** Why there is no request. */
	readonly missing?: string;
}

/** What a retention carries to the fact extraction of the transcript it stores. */
export interface RetainedTurn extends TurnRequest {
	readonly session: RetainedTurnSession;
	/** The session entry of each message the retention read, in order. */
	readonly entryIds: readonly string[];
}

/** A retained turn's extraction built again after a stale refusal: a new request and its input, or why it is dropped. */
export type RetainedTurnRebuild =
	| { readonly request: SessionSend; readonly input: string; readonly dropped?: undefined }
	| { readonly request?: undefined; readonly input?: undefined; readonly dropped: string };

const carried = new AsyncLocalStorage<RetainedTurn>();

/** The `mnemopi-extract` request of the turn whose retention `session` requests now. */
export function takeTurnRequest(session: RetainedTurnSession): TurnRequest {
	try {
		return { request: session.requestSend("mnemopi-extract") };
	} catch (error) {
		return { request: undefined, missing: `the session refused the request: ${toError(error).message}` };
	}
}

/** Runs `store`, a retention's synchronous store of its transcript, with `turn` carried to the extraction it starts. */
export function inRetainedTurn<T>(turn: RetainedTurn, store: () => T): T {
	return carried.run(turn, store);
}

/** The retained turn whose transcript the running extraction reads; undefined outside a retention's store. */
export function carriedRetainedTurn(): RetainedTurn | undefined {
	return carried.getStore();
}

/** The hold under each memory's turn hold ({@link retainedTurnHold}), for {@link withoutTurnTicket}. */
const turnHoldBases = new WeakMap<DispatchHold, DispatchHold>();
/** Retained turns whose refused request is logged already: one line per turn. */
const loggedRefusals = new WeakSet<RetainedTurn>();

function noteRefusal(turn: RetainedTurn, error: unknown): void {
	if (loggedRefusals.has(turn)) return;
	loggedRefusals.add(turn);
	logger.warn("Mnemopi: refused a retained turn's request on Mnemopi's own transport; nothing was sent", {
		cause: toError(error).message,
	});
}

/**
 * The dispatch hold of a session's Mnemopi memory: `base`, its `/pause` hold, and for a request started inside a
 * retained turn's store ({@link inRetainedTurn}), the turn's `mnemopi-extract` ticket, checked as the last step before
 * the request leaves (`sendHold`), with the cost gate of the session that issued it. Any other request the memory
 * sends itself carries the `mnemopi-memory` ticket, under `gates`, the gates of the session that owns the memory: the
 * send point reads their cost gate in the same last step. Mnemopi's own transports send behind the memory's hold and
 * read it in the step that sends: the completion of `llmMode: remote` (and a pi-ai model Mnemopi calls itself), and a
 * remote embedding of the turn's text. So a request over the turn's text that a transition made stale is refused with nothing sent, and so is
 * one of a turn the session gave no ticket. Mnemopi then goes on as after any failed remote call; it built the
 * request, so it is not built again. The backend's completion sends with the ticket itself, and a new one after a
 * stale refusal, so it waits on `base` alone ({@link withoutTurnTicket}). A recall's query embedding meets the
 * recall's `mnemopi-recall` ticket here the same way (`recall-request.ts`); its caller builds it again.
 */
export function retainedTurnHold(base: DispatchHold, gates?: SendGates, lifetime?: AbortSignal): DispatchHold {
	const byRequest = new WeakMap<SessionSend, DispatchHold>();
	// `lifetime` ends the wait, as it ends `base`'s: a memory that closes fails its held requests with nothing sent.
	const others = gates ? sendHold(noConversation("mnemopi-memory"), lifetime, base, gates) : base;
	/** `request`'s ticket, checked after `base` as the last step before a send leaves, under the session's gates. */
	const ticketed = (request: SessionSend): DispatchHold => {
		let hold = byRequest.get(request);
		if (!hold) {
			hold = sendHold(request.ticket, lifetime, base, gates);
			byRequest.set(request, hold);
		}
		return hold;
	};
	/** The hold of the request running now, and the retained turn it belongs to, if any. */
	const current = (): { hold: DispatchHold; turn?: RetainedTurn } => {
		const recall = carriedRecall();
		if (recall) return { hold: ticketed(recallRequestOf(recall)) };
		const turn = carried.getStore();
		if (!turn) return { hold: others };
		const { request } = turn;
		if (!request) {
			const error = new SessionRequestCensusError(
				`A retained turn's request reached Mnemopi's transport without a session ticket: ${turn.missing ?? "the session gave none"}.`,
			);
			noteRefusal(turn, error);
			throw error;
		}
		return { hold: ticketed(request), turn };
	};
	const hold: DispatchHold = () => {
		const { hold: inner, turn } = current();
		if (!turn) return inner();
		try {
			const pending = inner();
			if (!pending) return pending;
			return Promise.resolve(pending).catch(error => {
				noteRefusal(turn, error);
				throw error;
			});
		} catch (error) {
			noteRefusal(turn, error);
			throw error;
		}
	};
	hold.isClosed = () => {
		const { hold: inner, turn } = current();
		try {
			return inner.isClosed?.() === true;
		} catch (error) {
			if (turn) noteRefusal(turn, error);
			throw error;
		}
	};
	if (base.onDispatch) {
		const onDispatch = base.onDispatch;
		hold.onDispatch = () => onDispatch.call(base);
	}
	hold.requiresWireRead = true;
	turnHoldBases.set(hold, base);
	return hold;
}

/** `hold` without a retained turn's ticket check: the base of a memory's {@link retainedTurnHold}, else `hold` itself. */
export function withoutTurnTicket(hold: DispatchHold | undefined): DispatchHold | undefined {
	return hold === undefined ? undefined : (turnHoldBases.get(hold) ?? hold);
}

/** The text a retention hands Mnemopi to extract facts from: the transcript of the user messages; null for none. */
export function retainedExtractText(messages: HindsightMessage[]): string | null {
	return prepareUserRetentionTranscript(messages).transcript;
}

/**
 * The input Mnemopi's extractor reads for a retention's extraction text: redacted as the store's write redacts it
 * (`redactRememberWrite`), then cut to the extractor's window (`extractFactCategories`).
 */
export function extractionInput(text: string): string {
	return clipToWindow(redactMemorySecrets(text), DEFAULT_INPUT_CHARS);
}

/**
 * `turn`'s extraction built again after a send with its ticket was refused as stale: the turn's entries still on the
 * committed branch, read into an extraction input as the retention read them, and a new `mnemopi-extract` request.
 * With none of the turn's user messages on the branch, the extraction is dropped. A turn entry the manager does not
 * hold (before a partial open's cut) is looked for after the history before the cut loads.
 */
export async function rebuildRetainedTurn(turn: RetainedTurn): Promise<RetainedTurnRebuild> {
	const wanted = new Set(turn.entryIds);
	const manager = turn.session.sessionManager;
	if (!manager.isHistoryLoaded()) {
		const loaded = new Set(manager.getLoadedBranch().map(entry => entry.id));
		if (turn.entryIds.some(id => !loaded.has(id))) {
			try {
				await manager.withHistory(() => manager.getBranchView());
			} catch (error) {
				return { dropped: `the committed branch could not be read: ${toError(error).message}` };
			}
		}
	}
	// No await from here on: the branch read and the new ticket bind the same committed conversation.
	const branch = turn.session.sessionManager.getLoadedBranch();
	const messages: HindsightMessage[] = [];
	for (let index = 0; index < branch.length; index++) {
		if (!wanted.has(branch[index]!.id)) continue;
		const kept = messageEntryAt(branch, index);
		if (kept) messages.push(kept.message);
	}
	const text = retainedExtractText(messages);
	if (text === null) return { dropped: "none of the turn's user messages is on the committed branch" };
	const { request, missing } = takeTurnRequest(turn.session);
	if (!request) return { dropped: missing ?? "the session gave no request" };
	return { request, input: extractionInput(text) };
}

/** Whether a send with `request`'s ticket was refused as stale: the error it ended with, or the sender's record. */
function refusedStale(request: SessionSend, error: unknown): boolean {
	return error instanceof StaleRequestError || request.refusal() !== undefined;
}

/**
 * The remote fact extraction of a retained turn (`llmMode: remote`, `MnemopiRuntimeOptions.remoteExtraction`): Mnemopi
 * sends it on its own transport, behind the memory's hold, which checks the turn's ticket ({@link retainedTurnHold}).
 * A stale refusal builds it again once from the turn's entries still on the committed branch
 * ({@link rebuildRetainedTurn}) and sends it under the new ticket. With none of them left, or at a second stale
 * refusal, it is dropped: no facts, and no local extraction over text a transition left. A rebuilt request that fails
 * for another reason falls back to Mnemopi's local extraction over the rebuilt input, logged with the reason. Any other
 * extraction (none of a retained turn, or a first send that failed for a reason other than staleness) ends as
 * Mnemopi's own send ends.
 */
export const retainedTurnRemoteExtraction: MnemopiRemoteExtraction = async call => {
	const turn = carried.getStore();
	const first = await call.send(call.prompt);
	if (first.text !== null || !turn?.request || !refusedStale(turn.request, first.error)) return { text: first.text };
	const rebuilt = await rebuildRetainedTurn(turn);
	if (!rebuilt.request) {
		logger.warn("Mnemopi: dropped a retained turn's remote fact extraction after a stale refusal", {
			cause: rebuilt.dropped,
		});
		return { dropped: rebuilt.dropped };
	}
	const { request, input } = rebuilt;
	const again = await inRetainedTurn({ ...turn, request }, () => call.send(call.buildPrompt(input)));
	if (again.text !== null) return { text: again.text, input };
	if (refusedStale(request, again.error)) {
		const cause = request.refusal()?.message ?? toError(again.error).message;
		logger.warn("Mnemopi: dropped a retained turn's remote fact extraction after a second stale refusal", { cause });
		return { dropped: cause };
	}
	const cause = again.error === undefined ? "the endpoint answered with no text" : toError(again.error).message;
	logger.warn("Mnemopi: a retained turn's rebuilt remote fact extraction failed; extracting it locally", { cause });
	return { text: null, input };
};
