import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { DispatchHold, FetchImpl, TransportWrapper } from "../types";
import { raceWithSignal } from "./abort";

/**
 * Await a caller's dispatch hold immediately before one request-producing
 * transport operation, and let a cancellation interrupt it.
 *
 * Every site that puts bytes on the wire for an inference request funnels
 * through this or {@link dispatchWhenOpen}: the provider-dispatch chokepoint,
 * the one transport fetch, and each transport whose request is not an HTTP
 * fetch (the Codex websocket, the Cursor HTTP/2 stream, the GitLab Duo
 * workflow socket). Call it *after* that site's own asynchronous preparation —
 * a handshake, a payload build, a request-debug dump — so no await of ours can
 * still follow the hold.
 *
 * An indefinite hold is legitimate (`/pause` holds until a human resumes); an
 * indefinite hold after the request was cancelled is not. `signal` therefore
 * ends the wait with the caller's own abort reason, which fails that attempt
 * like any other dispatch error and lets its caller release whatever it holds
 * (a provider in-flight permit, a socket). The hold itself keeps running — it
 * is the caller's shared gate, not this request's — and stays observed, so a
 * later rejection is never unhandled.
 *
 * It returns once the hold has answered and its probe, if it has one
 * ({@link DispatchHold.isClosed}), reads open, asking the hold again while the
 * probe reads closed. That still leaves the microtasks between this return and
 * the caller's send, in which a gate can close. A site whose send is one
 * synchronous call is exact only through {@link dispatchWhenOpen}, which reads
 * the probe in the same step as the send.
 *
 * `onRefusal` is the request's record of its hold's refusals, told a refusal
 * of this wait as {@link dispatchWhenOpen} tells one of a send: a wait the
 * request makes before its sends belongs to the request as they do.
 */
export async function holdBeforeDispatch(
	hold: DispatchHold | undefined,
	signal?: AbortSignal | null,
	onRefusal?: (error: unknown) => void,
): Promise<void> {
	if (hold) await dispatchWhenOpen(hold, signal, () => {}, undefined, onRefusal);
}

/**
 * Await every hold on one request, then call `send` in the same synchronous
 * step as the last check that none of them is closed, and return what it
 * returns.
 *
 * That last check is what makes the holds a barrier, and it can only be made
 * for a hold that carries a probe ({@link DispatchHold.isClosed}). Awaiting a
 * hold proves it was open when it answered, not that it still is: a gate can
 * close in any microtask between that answer and the send. So once every hold
 * has answered, every probe is read and `send` runs with nothing awaited in
 * between; a probe that reads closed sends the barrier round again, awaiting
 * every hold afresh. Going round has no limit, because only a closed gate
 * causes it, and a gate that keeps closing is a gate that is closed: waiting
 * on it is the point. A request therefore never reaches `send` while any probe
 * reads closed.
 *
 * A hold without a probe is a plain function, and nothing can re-read it
 * without awaiting it again. For such a hold this guarantees the wait and
 * nothing more: it may close again after it answered and the request still
 * goes out. The re-asking described at {@link MAX_DISPATCH_HOLD_PASSES}
 * narrows that window for one answered before a later hold waited; it does
 * not close it.
 *
 * `send` must put the request on the wire before it awaits anything, or a gate
 * could close in that await too. A hold given to a live transport while this
 * waits is awaited before any probe is read.
 *
 * `signal` is the request's own cancellation, which no hold's probe need
 * encode. It ends the whole wait with the caller's reason, each hold and each
 * round's preparation alike, and it is read once more in the synchronous step
 * that calls `send`, after the probes: a request cancelled in any microtask
 * before its send never reaches it, whether it had holds or none. Neither a
 * hold nor a preparation is settled by that. Both belong to the caller and may
 * be shared with other requests, so they keep running, observed, and a later
 * rejection is never unhandled.
 *
 * `prepare` is work whose result must not be older than the last wait: a
 * signature, a short-lived token. It runs on every round, after the holds have
 * answered and before the probes are read, so a gate that closes while it runs
 * sends the barrier round again and the work is redone after that wait too. It
 * is not started for a request already cancelled.
 *
 * `onRefusal` is told each value a hold throws or rejects with, whatever that
 * value is, before it is rethrown: the hold's refusal of this send. A hold that
 * rejects once the request was cancelled refused nothing, and is not told. It
 * is the request's own record of its refusals ({@link fenceDispatchRefusal}):
 * the only place a refusal is known from, whatever value it is. One that throws
 * is logged, and the hold's value is rethrown all the same.
 */
export async function dispatchWhenOpen<T>(
	hold: DispatchHold | readonly DispatchHold[] | undefined,
	signal: AbortSignal | null | undefined,
	send: () => T | PromiseLike<T>,
	prepare?: () => Promise<void>,
	onRefusal?: (error: unknown) => void,
): Promise<T> {
	const holds = hold === undefined ? NO_HOLDS : typeof hold === "function" ? [hold] : hold;
	for (;;) {
		const asked = await awaitHolds(holds, signal, onRefusal);
		if (prepare) {
			throwIfAborted(signal);
			// Raced, not awaited: a refresh the caller shares with other
			// requests need not settle for this one to give up on it.
			await raceWithSignal(prepare(), signal ?? undefined);
		}
		// Synchronous from here to `send`. A hold that joined the live list
		// after the pass that asked the others has never been awaited, so it
		// sends the barrier round as a closed probe does. The signal is read
		// here as well as in the waits: a cancellation can land in the
		// microtasks between any await above and this step.
		if (asked === holds.length && !holds.some(held => held.isClosed?.() === true)) {
			throwIfAborted(signal);
			return send();
		}
	}
}

/**
 * Tell each hold of one request that the request went out ({@link DispatchHold.onDispatch}). Call it in the same
 * synchronous step as the wire operation in {@link dispatchWhenOpen}'s `send`, right after handoff and before awaiting
 * the response. A request stopped by a hold, guard, abort or synchronous wire-operation throw is not reported.
 * `dispatchedAt`, when available, is the timestamp captured at handoff. A hold whose callback throws is logged, and
 * the others are still told.
 */
export function reportDispatch(hold: DispatchHold | readonly DispatchHold[] | undefined, dispatchedAt?: number): void {
	const holds = hold === undefined ? NO_HOLDS : typeof hold === "function" ? [hold] : hold;
	for (const held of holds) {
		try {
			held.onDispatch?.(dispatchedAt);
		} catch (error) {
			logger.warn("Dispatch hold's onDispatch threw after its request went out", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/** One request's record of its dispatch holds' refusals ({@link recordDispatchRefusal}). */
export interface DispatchRefusalRecord {
	/**
	 * The first refusal recorded, once one was: `error` is the value the hold refused with, whatever it is (a string,
	 * or an object that is not an Error), as the hold gave it.
	 */
	readonly refusal: { readonly error: unknown } | undefined;
	/**
	 * Records `error`, a hold's refusal of one of the request's sends: the `onRefusal` of a {@link dispatchWhenOpen}
	 * of the request's own, or of a request layer below that keeps a record of its own. The first refusal counts; one
	 * once the caller's signal aborted refused nothing.
	 */
	readonly refuse: (error: unknown) => void;
	/** What the request fails with when `error` ended it: the hold's refusal once one was recorded, else `error`. */
	outcome(error: unknown): unknown;
}

/**
 * A record of one request's dispatch holds' refusals, for an owner that decides what a failure of the request means
 * (a retry, another credential, another method or transport): a refusal is final, whatever value the hold refused
 * with. The record is the request's own, and the only place its refusal is known from: it keeps any value, a string
 * and an object that an Error made of it would lose, and an unrelated request that meets the same value has a record
 * of its own, which stays empty. Hand `refuse` to each of the request's holds, and consult `refusal` before reading
 * the failure. `onRefusal` is told the first refusal once it is recorded, for an owner further up that keeps a record
 * of its own; one that throws is logged and changes nothing here.
 */
export function recordDispatchRefusal(
	signal: AbortSignal | null | undefined,
	onRefusal?: (error: unknown) => void,
): DispatchRefusalRecord {
	let refusal: { readonly error: unknown } | undefined;
	return {
		get refusal() {
			return refusal;
		},
		refuse: error => {
			if (refusal || signal?.aborted) return;
			refusal = { error };
			tellListener(onRefusal, error);
		},
		outcome: error => (refusal ? refusal.error : error),
	};
}

/**
 * One `onRefusal` that tells each listener given a refusal, in order: `undefined` when none is given, and the
 * listener itself when one is. Each listener is told on its own: one that throws is logged, and the ones after it are
 * still told.
 */
export function tellRefusal(
	...listeners: Array<((error: unknown) => void) | undefined>
): ((error: unknown) => void) | undefined {
	const told = listeners.filter(listener => listener !== undefined);
	if (told.length <= 1) return told[0];
	return error => {
		for (const listener of told) tellListener(listener, error);
	};
}

/**
 * Tells `listener` of `error`, a refusal the caller has already recorded. A listener that throws is logged, never
 * rethrown: its failure neither replaces the refusal nor keeps it from another owner.
 */
export function tellListener(listener: ((error: unknown) => void) | undefined, error: unknown): void {
	if (!listener) return;
	try {
		listener(error);
	} catch (listenerError) {
		logger.warn("Dispatch refusal listener threw", {
			error: listenerError instanceof Error ? listenerError.message : String(listenerError),
		});
	}
}

/** One request's fence against its dispatch holds' refusals ({@link fenceDispatchRefusal}). */
export interface DispatchRefusalFence extends DispatchRefusalRecord {
	/** The request's signal: the caller's, and aborted with the refusal once a hold refuses one of its sends. */
	readonly signal: AbortSignal;
	/** Wraps the request's held fetch, so that a hold's refusal of an attempt through it trips the fence. */
	readonly wrap: TransportWrapper;
}

const REFUSAL_RECORDER = Symbol("omp.dispatchRefusalRecorder");

type RefusalRecordingInit = RequestInit & { [REFUSAL_RECORDER]?: (error: unknown) => void };

/**
 * Fence one request against its dispatch holds' refusals at its sends: its record of them
 * ({@link recordDispatchRefusal}), which also stops the request's transport. A hold that throws or rejects at a send
 * of a live request refused that send, whatever value it refused with. A send through the fetch `wrap` wrapped
 * carries the fence to the transport that holds it ({@link splitDispatchRefusalRecorder}), and the first refusal trips
 * the fence: its signal aborts with the refusal, so no SDK, `fetchWithRetry` or provider retry loop takes the refused
 * send for a transport failure and sends again, and the request's owner fails the request with the refusal
 * ({@link DispatchRefusalFence.outcome}) instead of what the aborted transport reports.
 */
export function fenceDispatchRefusal(
	signal: AbortSignal | null | undefined,
	onRefusal?: (error: unknown) => void,
): DispatchRefusalFence {
	const refused = new AbortController();
	const record = recordDispatchRefusal(signal, error => {
		refused.abort(error);
		onRefusal?.(error);
	});
	const { refuse, outcome } = record;
	return {
		signal: signal ? AbortSignal.any([signal, refused.signal]) : refused.signal,
		wrap: fetch => {
			const fenced: FetchImpl = (input, init) => {
				const recording: RefusalRecordingInit = { ...init, [REFUSAL_RECORDER]: refuse };
				return fetch(input, recording);
			};
			if (fetch.preconnect) fenced.preconnect = fetch.preconnect;
			return fenced;
		},
		get refusal() {
			return record.refusal;
		},
		refuse,
		outcome,
	};
}

/**
 * For the transport that holds a send: the init without the fence a send through {@link DispatchRefusalFence.wrap}
 * carries on it, and that fence's recorder, which the transport hands its {@link dispatchWhenOpen} as `onRefusal`.
 * An init that carries none is returned as it is, with no recorder.
 */
export function splitDispatchRefusalRecorder(
	init: RequestInit | undefined,
): [init: RequestInit | undefined, onRefusal: ((error: unknown) => void) | undefined] {
	const onRefusal = (init as RefusalRecordingInit | undefined)?.[REFUSAL_RECORDER];
	if (!onRefusal) return [init, undefined];
	const { [REFUSAL_RECORDER]: _recorder, ...rest } = init as RefusalRecordingInit;
	return [rest, onRefusal];
}

/**
 * How many passes the best-effort re-check of holds without a probe makes
 * before it gives up. A hold without a probe that answered before a later hold
 * parked may have closed again in the meantime, and nothing can re-read it, so
 * the pass starts again from the first hold. A later hold that answered late
 * gave the earlier ones time to change too, if less of it, and costs one
 * confirming pass in which only a park starts again, so a hold that always
 * awaits something on its way to answering costs two passes, not an endless
 * loop. A hold with a probe never needs any of this: its probe is read at the
 * send. A hold that parks every time it is asked (a pacing delay) behind one
 * without a probe never lets a pass finish, and after this many passes the
 * attempt fails rather than loop forever or send past a hold nobody re-read.
 */
export const MAX_DISPATCH_HOLD_PASSES = 8;

/**
 * How a hold answered: `now` when what it returned had already settled, `late`
 * when its promise was still pending but settled in the microtasks that
 * followed, `parked` when the event loop turned first.
 */
type HoldAnswer = "now" | "late" | "parked";

const NO_HOLDS: readonly DispatchHold[] = [];

/**
 * Await every hold in order, and return how many the finishing pass asked.
 * While every hold before the current one carries a probe, nothing asked so
 * far can go stale unseen, and the current one is simply awaited; after a
 * hold without a probe, each later answer is classified and may restart the
 * pass ({@link MAX_DISPATCH_HOLD_PASSES}).
 */
async function awaitHolds(
	holds: readonly DispatchHold[],
	signal: AbortSignal | null | undefined,
	onRefusal: ((error: unknown) => void) | undefined,
): Promise<number> {
	let confirming = false;
	for (let pass = 1; ; pass++) {
		let worst: HoldAnswer = "now";
		let unprobed = false;
		let asked = 0;
		// Indexed, not iterated over a copy: a hold added to a live transport
		// while this request waits gates it too.
		for (; asked < holds.length && worst !== "parked"; asked++) {
			const hold = holds[asked]!;
			const answer = await askHold(hold, signal, unprobed, onRefusal);
			if (answer !== "now") worst = answer;
			if (!hold.isClosed) unprobed = true;
		}
		if (worst === "now" || (worst === "late" && confirming)) return asked;
		if (pass >= MAX_DISPATCH_HOLD_PASSES) {
			throw new AIError.ProviderResponseError(
				`Dispatch holds did not open together in ${MAX_DISPATCH_HOLD_PASSES} passes: a hold parks every time it is asked behind one without a probe, so that one cannot be re-checked`,
				{ kind: "runtime" },
			);
		}
		confirming = worst === "late";
	}
}

/**
 * `error`, a hold's rejection, told first, unless the request was cancelled, to the request's record of its refusals
 * (`onRefusal`), which keeps any value. A record that throws is logged: the hold's value is what the request fails
 * with.
 */
function tellHoldRefusal(
	error: unknown,
	signal: AbortSignal | null | undefined,
	onRefusal: ((error: unknown) => void) | undefined,
): unknown {
	if (!signal?.aborted) tellListener(onRefusal, error);
	return error;
}

/** Await one hold; when `observe` is set, report how it answered. */
async function askHold(
	hold: DispatchHold,
	signal: AbortSignal | null | undefined,
	observe: boolean,
	onRefusal: ((error: unknown) => void) | undefined,
): Promise<HoldAnswer> {
	throwIfAborted(signal);
	let parked = false;
	const marker = observe
		? setImmediate(() => {
				parked = true;
			})
		: undefined;
	// The marker only observes the hold; it must not keep a process alive.
	marker?.unref();
	try {
		let pending: Promise<void> | void;
		try {
			pending = hold();
		} catch (error) {
			throw tellHoldRefusal(error, signal, onRefusal);
		}
		const late = observe && pending !== undefined && Bun.peek.status(pending) === "pending";
		if (pending) {
			await raceWithSignal(
				pending.catch((error: unknown) => {
					throw tellHoldRefusal(error, signal, onRefusal);
				}),
				signal ?? undefined,
			);
		}
		throwIfAborted(signal);
		return parked ? "parked" : late ? "late" : "now";
	} finally {
		clearImmediate(marker);
	}
}

function throwIfAborted(signal: AbortSignal | null | undefined): void {
	if (signal?.aborted) throw signal.reason ?? new AIError.AbortError("Request aborted before dispatch");
}
