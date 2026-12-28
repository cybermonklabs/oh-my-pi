/**
 * A retained turn's fact extraction and the session request it sends with.
 *
 * At a turn end Mnemopi stores the turn's transcript, and the store extracts facts from its user messages in the
 * background through the backend's completion (`backend.ts`). That request carries conversation text, so it takes the
 * session's `mnemopi-extract` ticket, taken when the turn's retention is requested ({@link takeTurnRequest}). The
 * ticket travels with the stored transcript: the retention stores it inside {@link inRetainedTurn}; the store's
 * `remember` starts the extraction task synchronously inside that call (`scheduleFactExtraction` in
 * `@oh-my-pi/pi-mnemopi/core/beam/store`), and an AsyncLocalStorage scope reaches every continuation of a task started
 * inside it, the backend's completion included ({@link carriedRetainedTurn}).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { clipToWindow, DEFAULT_INPUT_CHARS } from "@oh-my-pi/pi-mnemopi/core/text-window";
import { toError } from "@oh-my-pi/pi-utils";
import { type HindsightMessage, prepareUserRetentionTranscript } from "../hindsight/content";
import { messageEntryAt } from "../hindsight/transcript";
import { redactMemorySecrets } from "../memory-backend/redact";
import type { SessionSend } from "../session/provider-send";
import type { SessionRequestPath } from "../session/session-request-census";
import type { SessionManager } from "../session/session-manager";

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
