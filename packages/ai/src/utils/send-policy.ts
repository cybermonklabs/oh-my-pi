/**
 * The send policy of a guarded request: a remote compaction attempt, or the cache warmer's late-send guard.
 *
 * The policy is an explicit argument of the guarded entry points ({@link streamSimpleWithPolicy} in `../stream`, the
 * owned fetches {@link transportFetch} builds with it) and of each request function below them: it is never read from
 * the provider options bag, so an adapter that maps options by name has nothing to keep. Each owned send primitive (an
 * HTTP request, Cowork's `https.request`, a socket's construction, a frame's `socket.send`, the delta tunnel's open and
 * frames) asks it as its last synchronous step, after every preparation await (signing, a credential lookup, a debug
 * dump, a first-use import, the encoding of a frame). Nothing ambient carries it: work a guarded request starts that is
 * not its own request (a prewarm, a capability probe, a cache refresh) gets no policy and keeps its own transport.
 */
import { FetchRefusedError } from "@oh-my-pi/pi-utils/fetch-retry";

/** A refusal a send policy throws: the request it refused sent nothing. A retry, poll or fallback does not catch it. */
export class SendRefusedError extends FetchRefusedError {
	constructor(message: string) {
		super(message);
		this.name = "SendRefusedError";
	}
}

/**
 * A guarded request whose transport the dispatcher does not own: a provider hook or an extension's api (what it sends is
 * out of view), a provider's own transport, or a fetch or completion a caller supplied. It is refused before any of the
 * request's context is handed over.
 */
export class UnownedTransportError extends SendRefusedError {
	constructor(what: string) {
		super(`a guarded request cannot use ${what}: the dispatcher does not own its transport`);
		this.name = "UnownedTransportError";
	}
}

export interface SendPolicy {
	/**
	 * The last synchronous step before an owned primitive writes an inference request or the read of its answer (a
	 * stored Responses result): it throws a {@link SendRefusedError} to refuse it. A refusal that ends the guarded
	 * operation is recorded ({@link refusal}); one that stops only this send (a pause that came after the request's
	 * hold) is not.
	 */
	admit(): void;
	/**
	 * The last step before a credential lookup or a diagnostic read, which carry no history: a pause-only check. It
	 * neither reads nor records {@link refusal}.
	 */
	admitCredential(): void;
	/** Records `error` as the operation's refusal, unless one is recorded already, and throws the recorded one. */
	refuse(error: SendRefusedError): never;
	/** The refusal recorded first: every later {@link admit} throws it. */
	refusal(): SendRefusedError | undefined;
}

/**
 * Whether `error` is a send policy's refusal, or another refusal of a fetch that sent nothing: it ends the request at
 * once, before abort or retry classification. Not a type guard: a refusal has an Error's shape, so narrowing on it
 * would narrow an Error away.
 */
export function isSendRefusal(error: unknown): boolean {
	return error instanceof FetchRefusedError;
}
