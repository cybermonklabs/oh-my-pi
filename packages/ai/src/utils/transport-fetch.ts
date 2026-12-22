import { logger, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { assertModelCallAllowed } from "../model-call-guard";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import type { Api, DispatchHold, FetchImpl, Model, StreamOptions, TransportWrapper } from "../types";
import { dispatchWhenOpen, notifyRequestDispatched } from "./dispatch-hold";
import { preResponseGuard } from "./idle-iterator";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";

/** Stamped on a fetch already built by {@link transportFetch} ({@link TransportStamp}): rebuilds that transport. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");
const SKIP_DISPATCH_OBSERVATION = Symbol("omp.skipDispatchObservation");
type AuxiliaryRequestInit = RequestInit & { [SKIP_DISPATCH_OBSERVATION]?: true };

/** Stamped on an admission that wraps another: transports dedupe admissions by the callback they stand for. */
const WRAPPED_ADMISSION = Symbol("omp.wrappedAdmission");

/**
 * Stamped on a request root's admission ({@link createDispatchRefusalFence}): runs any admission of that request through
 * the root, so a transport rebuilt with the root's admission reports every admission it holds to the root.
 */
const REQUEST_ROOT = Symbol("omp.requestRoot");

/**
 * Runs one admission of a logical request through the request's root, as the root runs the request's own. `accepted`
 * hears the refusal the root records for that admission, or the one it recorded before and throws again, and never a
 * throw the root ends as the caller's cancellation. The observer's own failure is only logged.
 */
type RootAdmission = (admission: () => void, accepted?: (error: unknown) => void) => void;

type Admission = (() => void) & { [WRAPPED_ADMISSION]?: Admission; [REQUEST_ROOT]?: RootAdmission };

/** What {@link transportFetch} stamps on a fetch it built. */
interface TransportStamp {
	/** Whether the transport runs an admission at its sends. */
	readonly admits: boolean;
	/**
	 * Every dispatch hold the transport awaits, in the order they were supplied. A live build's list grows in place,
	 * and every fetch layered over or rebuilt from that build shares it, so a hold added through any of them gates them
	 * all.
	 */
	readonly holds: DispatchHold[];
	/** Every caller wrapper baked in, innermost first. */
	readonly wraps: readonly TransportWrapper[];
	/**
	 * Whether this is its request's live transport: a build that carries a caller's wrapper, whose state is that
	 * request's. A later hold joins a live build and a later wrapper is layered outside it; any other build is rebuilt
	 * instead.
	 */
	readonly live: boolean;
	/**
	 * The same transport with no hold, no caller wrapper, no admission and no refusal observer, for traffic that is
	 * not a model payload.
	 */
	withoutDispatchHold(): TransportFetch;
	/**
	 * The same transport with one more admission and refusal observer. Its admissions run through `root`: by default
	 * the root `beforeDispatch` is the admission of, else the root the transport already reported to.
	 */
	rebuild(
		beforeDispatch: (() => void) | undefined,
		onDispatchRefusal?: (error: unknown) => void,
		root?: RootAdmission,
	): TransportFetch;
	/** The same transport waiting on one more hold and passing through one more caller wrapper ({@link transportFetch}). */
	hold(hold: DispatchHold | undefined, wrap: TransportWrapper | undefined): TransportFetch;
}

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: TransportStamp };

/** What {@link transportFetch} stamped on `fetchImpl`, if it built it. */
function transportStamp(fetchImpl: FetchImpl | undefined): TransportStamp | undefined {
	return (fetchImpl as TransportFetch | undefined)?.[TRANSPORT_FETCH];
}

/** Whether `fetchImpl` was built by {@link transportFetch}. */
function isTransportFetch(fetchImpl: FetchImpl | undefined): boolean {
	return transportStamp(fetchImpl) !== undefined;
}

/** The root `admission` is a request root's admission of ({@link createDispatchRefusalFence}), if it is one. */
function rootOf(admission: (() => void) | undefined): RootAdmission | undefined {
	return (admission as Admission | undefined)?.[REQUEST_ROOT];
}

/** Whether `outer` is `inner` or wraps it, directly or through other wrappers. */
function wrapsAdmission(outer: Admission, inner: Admission): boolean {
	for (let current: Admission | undefined = outer; current; current = current[WRAPPED_ADMISSION]) {
		if (current === inner) return true;
	}
	return false;
}

/** The caller callback an admission stands for, past every wrapper. */
function admissionOrigin(admission: Admission): Admission {
	let current = admission;
	while (current[WRAPPED_ADMISSION]) current = current[WRAPPED_ADMISSION];
	return current;
}

/** Tells `onRefusal` of a refusal; the observer's own failure is only logged, so the refusal stays the outcome. */
function tellRefusal(onRefusal: ((error: unknown) => void) | undefined, error: unknown): void {
	try {
		onRefusal?.(error);
	} catch (observerError) {
		logger.debug("Dispatch refusal observer threw", { error: observerError });
	}
}

/**
 * Runs a caller's synchronous admission. A refusal is reported to `onRefusal`, whose own failure is only logged, and
 * rethrown: the caller's refusal is always the outcome. A request root's admission runs through its root, so
 * `onRefusal` hears only a refusal the root accepted, never a throw the root ends as the caller's cancellation.
 *
 * @internal Used by this package's providers; not part of the SDK surface.
 */
export function admitDispatch(admit: () => void, onRefusal?: (error: unknown) => void): void {
	admitThrough(rootOf(admit), admit, onRefusal);
}

/**
 * Runs `admit`, a check a layer above the provider adds to a request's own admission (a cost cap), as that request's
 * admission: a request with a root ({@link rootDispatchOptions}) runs it through the root, which records the refusal
 * and ends the request with it; otherwise the request's `onDispatchRefusal` hears the refusal, unless the request
 * was already cancelled. The refusal is rethrown either way.
 *
 * @internal Shared with this repository's coding-agent package (the cost gate); not part of the SDK surface.
 */
export function admitWithinRequest(
	options: Pick<StreamOptions, "beforeDispatch" | "onDispatchRefusal" | "signal"> | undefined,
	admit: () => void,
): void {
	const root = rootOf(options?.beforeDispatch);
	if (root) {
		root(admit, options?.onDispatchRefusal);
		return;
	}
	try {
		admit();
	} catch (error) {
		if (!options?.signal?.aborted) tellRefusal(options?.onDispatchRefusal, error);
		throw error;
	}
}

/**
 * {@link admitDispatch} of an admission of a request with a root, run through `root` as the root runs its own. The root
 * decides what a throw is: `onRefusal` hears a refusal the root records or throws again, never a cancellation.
 */
function admitThrough(
	root: RootAdmission | undefined,
	admit: () => void,
	onRefusal: ((error: unknown) => void) | undefined,
): void {
	if (root) {
		root(admit, onRefusal);
		return;
	}
	try {
		admit();
	} catch (error) {
		tellRefusal(onRefusal, error);
		throw error;
	}
}

/**
 * One logical request's record of the refusal that ended it: the request's credential, protocol and retry attempts,
 * and every automatic recovery of it, share this one terminal state. Create one per logical request with
 * {@link createDispatchRefusalRecord}.
 */
export interface DispatchRefusalRecord {
	/** The first refusal recorded, whatever value the admission refused with (`undefined` included). */
	readonly refusal: { error: unknown } | undefined;
	/**
	 * Records `error` as the request's refusal, as a send below the request's owner reports it; only the first
	 * counts. The owner reads {@link refusal} before it classifies a failure.
	 */
	refuse(error: unknown): void;
	/** What the request's failure surfaces as: the recorded refusal when one ended it, else `error`. */
	outcome(error: unknown): unknown;
	/** Throws the recorded refusal's value when one ended the request, as `AbortSignal.throwIfAborted` throws. */
	throwIfRefused(): void;
}

/**
 * A record of one logical request's refusal, kept by the value it holds so a primitive (which no mark can carry) is
 * a refusal as an Error is. `onRefusal` is told the first refusal, before anything converts it; its own failure is
 * only logged.
 */
export function createDispatchRefusalRecord(onRefusal?: (error: unknown) => void): DispatchRefusalRecord {
	let refusal: { error: unknown } | undefined;
	return {
		get refusal() {
			return refusal;
		},
		refuse: error => {
			if (refusal) return;
			refusal = { error };
			tellRefusal(onRefusal, error);
		},
		outcome: error => (refusal ? refusal.error : error),
		throwIfRefused: () => {
			if (refusal) throw refusal.error;
		},
	};
}

/**
 * A logical request's root: its refusal record and the fence that enforces it ({@link createDispatchRefusalFence}).
 *
 * @internal Shared with this repository's agent and coding-agent packages; not part of the SDK surface.
 */
export interface DispatchRefusalFence extends DispatchRefusalRecord {
	/**
	 * Runs the admission; a refusal is recorded, aborts {@link signal} and is rethrown. Once the request is refused it
	 * rethrows that refusal without calling the admission again. Stands for `admit`; a transport rebuilt with it runs
	 * every other admission it holds through the root the same way.
	 */
	readonly beforeDispatch: () => void;
	/** The request's signal: the caller's, aborted too by a refusal, so no SDK or `fetchWithRetry` loop replays it. */
	readonly signal: AbortSignal;
	/**
	 * Aborted by a refusal only, never by the caller's signal: an attempt with a signal of its own (the loop guard's, a
	 * thinking probe's) still stops on the request's refusal.
	 */
	readonly refusalSignal: AbortSignal;
}

/**
 * The root of one logical request admitted by `admit`, created above every automatic attempt of it (credential
 * rotation, thinking negotiation, protocol and completion retries, compaction windows): each send of the request
 * goes through {@link DispatchRefusalFence.beforeDispatch}, and the first refusal, of any value, is recorded before
 * it is told to `onRefusal` or converted, aborts the request's private signal (never the caller's), and ends the
 * request: the admission is not called again, and the owner fails the request with the refused value in place of the
 * abort or connection error that ended it. An admission that throws once `signal` aborted refused nothing: the
 * request ends as that cancellation, with the signal's reason, and no refusal is recorded or told. Transports treat
 * {@link DispatchRefusalFence.beforeDispatch} as `admit` itself, so one built with `admit` runs it once per send.
 *
 * A transport rebuilt with that admission ({@link transportFetch}) runs every admission it retained from an earlier
 * pass through the root as well, before `admit` or after it: their refusal is the request's, recorded and told as
 * `admit`'s is, a throw once `signal` aborted is that cancellation, and after a refusal none of them is called again.
 * The refusal observers that transport kept hear the refusal the root recorded, each time the root throws it, and
 * never that cancellation. A root over another root's admission (a lower owner's fence over its owner's) records
 * the ancestor's accepted refusal before interpreting cancellation, for its own admission and retained admissions.
 *
 * @internal Shared with this repository's agent and coding-agent packages; not part of the SDK surface.
 */
export function createDispatchRefusalFence(
	admit: () => void,
	signal: AbortSignal | undefined,
	onRefusal?: (error: unknown) => void,
): DispatchRefusalFence {
	const refused = new AbortController();
	const record = createDispatchRefusalRecord(error => {
		refused.abort(error);
		onRefusal?.(error);
	});
	const outer = rootOf(admit);
	const run = (admission: () => void, accepted: ((error: unknown) => void) | undefined): void => {
		const recorded = record.refusal;
		if (recorded) {
			tellRefusal(accepted, recorded.error);
			throw recorded.error;
		}
		try {
			if (outer) outer(admission, record.refuse);
			else admission();
		} catch (error) {
			// An ancestor's accepted refusal was recorded before its abort reaches this descendant.
			if (!record.refusal && signal?.aborted) throw signal.reason;
			record.refuse(error);
			const original = record.outcome(error);
			tellRefusal(accepted, original);
			throw original;
		}
	};
	const beforeDispatch: Admission = () => run(admit, undefined);
	beforeDispatch[WRAPPED_ADMISSION] = admit;
	beforeDispatch[REQUEST_ROOT] = (admission, accepted) => {
		run(admission === beforeDispatch ? admit : admission, accepted);
	};
	// Built on first read, which every root that reads it does before its first admission: a root that never reads it
	// keeps no listener on the caller's signal.
	let requestSignal: AbortSignal | undefined;
	return {
		beforeDispatch,
		get signal() {
			requestSignal ??= signal ? AbortSignal.any([signal, refused.signal]) : refused.signal;
			return requestSignal;
		},
		refusalSignal: refused.signal,
		get refusal() {
			return record.refusal;
		},
		refuse: record.refuse,
		outcome: record.outcome,
		throwIfRefused: record.throwIfRefused,
	};
}

/** The admission of a request with none of its own, rooted for the admissions its transport retained. */
const admitEverySend = (): void => {};

/**
 * Roots the logical request `options` describe ({@link createDispatchRefusalFence}) when they carry a `beforeDispatch`
 * or a `fetch` built by {@link transportFetch} with admissions retained from an earlier pass. The returned options
 * carry the root's admission (one admitting every send when the caller gave none) and no observer of their own, since
 * the root tells the caller's once. Their `fetch` runs the retained admissions through the root at every send, whether
 * the request is admitted at its send or at entry, as does the caller's fetch once a lower owner rebuilds it with the
 * root's admission. Otherwise there is no root, and the options are returned as given.
 *
 * @internal Shared with this repository's agent package (compaction); not part of the SDK surface.
 */
export function rootDispatchOptions<
	T extends Pick<StreamOptions, "beforeDispatch" | "onDispatchRefusal" | "fetch"> | undefined,
>(options: T, signal: AbortSignal | undefined): { root: DispatchRefusalFence | undefined; options: T } {
	const transport = transportStamp(options?.fetch);
	const retained = transport?.admits ? transport : undefined;
	const admit = options?.beforeDispatch ?? (retained ? admitEverySend : undefined);
	if (!options || !admit) return { root: undefined, options };
	const root = createDispatchRefusalFence(admit, signal, options.onDispatchRefusal);
	const rooted = { ...options, beforeDispatch: root.beforeDispatch, onDispatchRefusal: undefined };
	if (!retained) return { root, options: rooted };
	return { root, options: { ...rooted, fetch: retained.rebuild(undefined, undefined, rootOf(root.beforeDispatch)) } };
}

/**
 * The fetch a request that bypasses `stream` (remote and native compaction) sends through with its admission. A
 * transport built by {@link transportFetch} is rebuilt with it, so it runs at each POST; any other fetch, a plain
 * caller fetch, is called as it is, the admission running right before each call. A provider fetch that works
 * asynchronously before its send (Bedrock's request signing) takes the admission in the transport beneath it instead.
 *
 * @internal Shared with this repository's agent package (compaction); not part of the SDK surface.
 */
export function admittedFetch(
	model: Model<Api> | undefined,
	fetchImpl: FetchImpl,
	beforeDispatch: (() => void) | undefined,
	onRefusal?: (error: unknown) => void,
): FetchImpl {
	if (!beforeDispatch && !onRefusal) return fetchImpl;
	if (model && isTransportFetch(fetchImpl))
		return transportFetchWithRefusal(model, fetchImpl, beforeDispatch, onRefusal);
	const admitted: FetchImpl = (input, init) => {
		if (beforeDispatch) admitDispatch(beforeDispatch, onRefusal);
		return fetchImpl(input, init);
	};
	return Object.assign(admitted, fetchImpl.preconnect ? { preconnect: fetchImpl.preconnect } : {});
}

/**
 * The same transport without the caller's dispatch holds, wrappers and admissions, for two kinds of traffic. The first
 * is traffic whose purpose is to *stop* paid work: a workflow stop, a cancellation, a session teardown. Gating those
 * behind a hold a human releases is backwards — the remote work the request would end keeps running, and spending, for
 * the whole pause. The second is a request's own credential and token prerequisites: an AWS credential lookup, a
 * Google access token, a provider's session-token exchange. They are not model payloads: they bill nothing, they go to
 * an identity endpoint rather than the provider's inference host, and the inference request they prepare still holds
 * and is admitted at the wire right after them. Holding them as well only parks them under their own absolute
 * timeouts, which a pause outlasts, and admitting them would let an admission of the payload spend or refuse traffic
 * that is not the payload. Everything else the transport does (User-Agent, `NODE_EXTRA_CA_CERTS`, proxy,
 * `PI_REQ_DEBUG`) still applies. A fetch this layer did not build, or one that neither holds nor admits anything and
 * that no hold can join later, is returned unchanged.
 *
 * The caller's `wrapTransport` does not apply either. Its state is the inference request's — an attempt budget, the
 * caller's report-back — and this traffic is not one of that request's attempts. Sharing the live wrapper would let a
 * workflow stop or a token refresh spend the request's budget, or be declined by it; running the factory again would
 * hand this traffic a copy whose state is nobody's. No caller wrapper has a job on cleanup traffic.
 *
 * @internal Used by this package's providers; not part of the SDK surface.
 */
export function withoutDispatchHold(fetchImpl: FetchImpl): FetchImpl {
	const stamp = transportStamp(fetchImpl);
	// A live build never stands in for its own unheld transport, even while it has no hold: a hold that joins it later
	// would gate the unheld traffic too, and it runs the caller's wrappers.
	if (!stamp || (stamp.holds.length === 0 && !stamp.live && !stamp.admits)) return fetchImpl;
	return stamp.withoutDispatchHold();
}

/** Keep holds, admissions and caller wrappers for setup traffic, but do not report it as an inference send. */
export function withoutDispatchObservation(fetchImpl: FetchImpl): FetchImpl {
	const stamp = transportStamp(fetchImpl);
	if (!stamp) return fetchImpl;
	const auxiliary: TransportFetch = (input, init) =>
		fetchImpl(input, { ...init, [SKIP_DISPATCH_OBSERVATION]: true } as AuxiliaryRequestInit);
	if (fetchImpl.preconnect) auxiliary.preconnect = fetchImpl.preconnect;
	auxiliary[TRANSPORT_FETCH] = stamp;
	return auxiliary;
}

/**
 * Adds what authorizes a request and expires — a SigV4 signature, a
 * short-lived token — to the request as the transport will send it.
 */
export type WireAuthorization = (init: RequestInit) => Promise<RequestInit>;

const WIRE_AUTHORIZATION = Symbol("omp.wireAuthorization");

type AuthorizedRequestInit = RequestInit & { [WIRE_AUTHORIZATION]?: WireAuthorization };

/**
 * Send a request through `fetchImpl`, authorized for the moment it leaves
 * rather than the moment it was built.
 *
 * A dispatch hold that a human releases can outlast any authorization that
 * expires: AWS rejects a SigV4 signature more than five minutes old, and an
 * access token minted before a pause may be dead after it. Through a transport
 * fetch, `authorize` therefore runs inside the dispatch barrier, after the
 * holds have answered and before their probes are read, and again on every
 * round a closed gate sends the request back to wait ({@link dispatchWhenOpen}).
 * Through any other fetch there is no hold this layer can reach, so
 * `authorize` runs just before the call; a fetch that wraps a transport must
 * itself send through this helper to keep the ordering.
 *
 * The step rides on the request's init, so a caller's `wrapTransport` must
 * pass on the init it was given, as it must for the body and the signal.
 */
export async function fetchAuthorizedAtWire(
	fetchImpl: FetchImpl,
	input: string | URL | Request,
	init: RequestInit,
	authorize: WireAuthorization,
): Promise<Response> {
	if (isTransportFetch(fetchImpl)) {
		const deferred: AuthorizedRequestInit = { ...init, [WIRE_AUTHORIZATION]: authorize };
		return fetchImpl(input, deferred);
	}
	return fetchImpl(input, await authorize(init));
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the caller's `wrap` (outermost), the inference User-Agent default,
 * `NODE_EXTRA_CA_CERTS`, the per-provider proxy and `PI_REQ_DEBUG` request
 * recording; then it waits on the caller's dispatch holds, and in the step that
 * sends it runs the request's admissions and calls `fetchImpl` (or the model's
 * default fetch) exactly once. Providers never layer transport concerns
 * themselves.
 *
 * `hold` is the caller's `dispatchHold`. It belongs here because this is the
 * only place every HTTP attempt passes through: a provider's own retry loop
 * and its setup requests reach the wire through this fetch and nothing else.
 * It runs after the request-debug dump: a hold with nothing of ours after it is
 * the whole point, and the debug session awaits the body and the filesystem.
 * The request's own `signal` ends the wait, so cancelling a request parked on a
 * hold no longer leaves it parked forever. Several holds are awaited in order
 * and then probed together in the same synchronous step that calls `fetchImpl`
 * ({@link dispatchWhenOpen}): a request never goes out while a hold that
 * carries a probe reads closed. A hold without one is only awaited. A hold
 * never refuses: one that rejects ends the request as cancelled.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs once for every other POST attempt (a model
 * payload send), including retries and resends, in the synchronous step of the
 * send: after the awaited `PI_REQ_DEBUG` recording, the first-use load of the
 * default Anthropic transport, the holds and the wire authorization, and
 * before dispatch bookkeeping; nothing awaits between it and the send, so it is
 * never checked before a long pause. A thrown refusal prevents that attempt.
 * Other methods (result polls, generation lookups) carry no payload and are not
 * admitted.
 *
 * `wrap` is the caller's `wrapTransport`: a wrapper around the built fetch,
 * for a caller that must *see* each attempt and its response — the only way
 * to answer a provider SDK's own HTTP retry loop, whose budget is a
 * constructor literal. It sits outside everything above, so an attempt it
 * declines costs no hold, no admission, no debug dump and no wire traffic, and
 * the hold and the admission stay the last steps before a request that does go
 * out. It is per-request state (an attempt counter, the caller's report-back):
 * build one per request and never share it between requests, or one request's
 * decision leaks into another's.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes
 * that supply no callback or its own. `streamSimple` re-enters `stream`, and
 * `streamSimpleRequest` re-enters itself on auth retries, so without the stamp
 * each entry point would add another layer (three PI_REQ_DEBUG dumps for one
 * request). A pass with a new admission rebuilds the same transport once; the
 * rebuilt fetch runs the stamped fetch's admissions and then the new one. An
 * admission standing for one the transport already runs (a
 * {@link createDispatchRefusalFence} of it) replaces it instead, so the caller's
 * admission still runs once per send.
 *
 * A hold or a wrapper the stamp does not already carry is not dropped, and
 * never costs a second transport layer. A build without a caller's wrapper is
 * rebuilt with it added. A build that carries one is live for its request: its
 * wrappers count that request's attempts. So a hold added later gates that
 * build — the fetch passed in, and every reference to it, waits on the hold
 * from then on — and a wrapper added later is layered outside it, sharing its
 * holds. An admission added to a live build rebuilds it with its wrappers
 * constructed again; owners add admissions when the request starts, before any
 * attempt was counted.
 *
 * An admission that is a request root's admission ({@link createDispatchRefusalFence})
 * makes the rebuilt fetch report to that root: every admission it runs, those an
 * earlier pass stamped on it included, runs through the root at each send, so
 * a refusal by any of them is the request's refusal, which ends its retries,
 * and a throw once the caller cancelled is that cancellation, which no
 * refusal observer hears. A later pass with a plain callback keeps the root.
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	hold?: DispatchHold,
	wrap?: TransportWrapper,
): FetchImpl {
	return transportFetchWithRefusal(model, fetchImpl, beforeDispatch, undefined, hold, wrap);
}

/**
 * {@link transportFetch} with a refusal observer: `onDispatchRefusal` hears the refusal of an admission the transport
 * runs, before it is rethrown, so a caller with a retrying transport can stop its request without wrapping the
 * admission callback or changing its identity.
 *
 * @internal Shared with this repository's agent package; not part of the SDK surface.
 */
export function transportFetchWithRefusal(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch: (() => void) | undefined,
	onDispatchRefusal: ((error: unknown) => void) | undefined,
	hold?: DispatchHold,
	wrap?: TransportWrapper,
): FetchImpl {
	const stamp = transportStamp(fetchImpl);
	if (fetchImpl && stamp) {
		const held = hold || wrap ? stamp.hold(hold, wrap) : (fetchImpl as TransportFetch);
		const heldStamp = held[TRANSPORT_FETCH] ?? stamp;
		return beforeDispatch || onDispatchRefusal ? heldStamp.rebuild(beforeDispatch, onDispatchRefusal) : held;
	}
	// With no fetch of its own, an Anthropic Messages request goes out through the Cowork transport, loaded on first use.
	const cowork = !fetchImpl && model.provider === "anthropic" && model.api === "anthropic-messages";
	const direct: FetchImpl | undefined = fetchImpl ?? (cowork ? undefined : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = cowork ? "standard" : undefined;
	// The same transport without holds, wrappers or admissions, built once on first use for traffic that is not a
	// model payload.
	let unheld: TransportFetch | undefined;

	const build = (
		admissions: readonly Admission[],
		onRefusal: ((error: unknown) => void) | undefined,
		root: RootAdmission | undefined,
		holds: DispatchHold[],
		wraps: readonly TransportWrapper[],
	): TransportFetch => {
		const admit = (): void => {
			for (const admission of admissions) admitThrough(root, admission, onRefusal);
		};
		const inner: FetchImpl = async (input, init) => {
			// A wrapper above the transport (body compression) can still be preparing
			// when the caller aborts; a fetch that ignores the signal would send anyway.
			const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
			signal?.throwIfAborted();
			const post = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
			const authorize = (init as AuthorizedRequestInit | undefined)?.[WIRE_AUTHORIZATION];
			const observeDispatch = (init as AuxiliaryRequestInit | undefined)?.[SKIP_DISPATCH_OBSERVATION] !== true;
			// A pre-response budget bounds the provider's latency, so its clock must
			// not run while we prepare the request or hold it: a hold a human
			// releases would otherwise fail the resumed request with `TimeoutError`
			// instead of sending it. It starts again below — with what is left of
			// it, not a fresh budget — when the request goes out.
			const deadline = preResponseGuard(signal);
			deadline?.suspend();
			init = withInferenceUserAgent(input, init);
			const extraCa = resolveExtraCa();
			if (extraCa) init = withExtraCaInit(init, extraCa);
			if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
			// Recording the request awaits a file write, so the holds and the admission wait for it.
			const session = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
			if (session) signal?.throwIfAborted();
			let send = direct;
			if (!send) {
				// Loaded before the holds, so nothing awaits between the last probe and the send.
				coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
				send = await coworkFetchPromise;
				signal?.throwIfAborted();
			}
			const wireFetch = send;
			const prepared = init;
			let wireInit = init;
			// The holds' probes are read in the same synchronous step as the call
			// below, so nothing in this callback may await before the send:
			// the guards, the admissions, recording the origin and restarting the
			// pre-response clock are all synchronous.
			const response = await dispatchWhenOpen(
				holds,
				signal,
				() => {
					// A request that waited on a hold or on its wire authorization reads the
					// model-call guards in the step of its send as well: either wait can
					// outlast the provider's own read. A held request is not sent, and the
					// fetch rejects with the hold's error. Unheld traffic (a workflow stop,
					// a cancellation, a token mint) is built with no hold and no
					// authorization, and goes out.
					if (post && (holds.length > 0 || authorize)) assertModelCallAllowed(model);
					if (post) {
						admit();
						recordDispatchOrigin(model, input);
					}
					deadline?.resume();
					const holdCount = holds.length;
					const pending = wireFetch(input, wireInit);
					if (post && observeDispatch) {
						notifyRequestDispatched(holds.length === holdCount ? holds : holds.slice(0, holdCount));
					}
					return pending;
				},
				// Authorized after the last wait, so what goes out was authorized
				// for the moment it goes out (see `fetchAuthorizedAtWire`).
				authorize &&
					(async () => {
						wireInit = await authorize(prepared ?? {});
					}),
			);
			return session ? session.wrapResponse(response) : response;
		};
		// Outermost: an attempt the caller's wrapper declines never reaches the
		// preparation, the hold, the admission or the wire above.
		const fetch = wraps.reduce<TransportFetch>((wrapped, wrapper) => wrapper(wrapped), inner);
		return seal(fetch, admissions, onRefusal, root, holds, wraps);
	};

	const seal = (
		fetch: TransportFetch,
		admissions: readonly Admission[],
		onRefusal: ((error: unknown) => void) | undefined,
		root: RootAdmission | undefined,
		holds: DispatchHold[],
		wraps: readonly TransportWrapper[],
	): TransportFetch => {
		if (direct?.preconnect) fetch.preconnect = direct.preconnect;
		fetch[TRANSPORT_FETCH] = {
			admits: admissions.length > 0,
			holds,
			wraps,
			live: wraps.length > 0,
			withoutDispatchHold: () => {
				unheld ??= build([], undefined, undefined, [], []);
				return unheld;
			},
			rebuild: (extra, reportRefusal, nextRoot = rootOf(extra) ?? root) => {
				let next = admissions;
				if (extra) {
					const index = admissions.findIndex(admit => admissionOrigin(admit) === admissionOrigin(extra));
					if (index < 0) next = [...admissions, extra];
					else if (!wrapsAdmission(admissions[index], extra)) next = admissions.with(index, extra);
				}
				const report =
					onRefusal && reportRefusal && onRefusal !== reportRefusal
						? (error: unknown) => {
								try {
									onRefusal(error);
								} finally {
									reportRefusal(error);
								}
							}
						: (reportRefusal ?? onRefusal);
				return next === admissions && report === onRefusal && nextRoot === root
					? fetch
					: build(next, report, nextRoot, holds, wraps);
			},
			hold: (extraHold, extraWrap) => {
				const addHold = extraHold && !holds.includes(extraHold) ? extraHold : undefined;
				const addWrap = extraWrap && !wraps.includes(extraWrap) ? extraWrap : undefined;
				if (!addHold && !addWrap) return fetch;
				if (wraps.length > 0) {
					if (addHold) holds.push(addHold);
					// A wrapper added to a live build goes outside it, where a rebuild would have
					// put it, so the wrappers already inside keep the attempts they counted.
					return addWrap ? seal(addWrap(fetch), admissions, onRefusal, root, holds, [...wraps, addWrap]) : fetch;
				}
				return build(
					admissions,
					onRefusal,
					root,
					addHold ? [...holds, addHold] : [...holds],
					addWrap ? [...wraps, addWrap] : wraps,
				);
			},
		};
		return fetch;
	};

	return build(
		beforeDispatch ? [beforeDispatch] : [],
		onDispatchRefusal,
		rootOf(beforeDispatch),
		hold ? [hold] : [],
		wrap ? [wrap] : [],
	);
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	let origin: string;
	try {
		origin = new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return;
	}
	const key = dispatchKey(model);
	if (dispatchOrigins.get(key) === origin) return;
	if (dispatchOrigins.size >= DISPATCH_ORIGIN_CACHE_MAX) dispatchOrigins.clear();
	dispatchOrigins.set(key, origin);
}

/**
 * Origin of the last inference request {@link model} actually sent, after
 * every dispatch-time rewrite (credential endpoints, env overrides, regional
 * hosts); `undefined` before its first request.
 */
export function lastDispatchOrigin(model: Model<Api>): string | undefined {
	return dispatchOrigins.get(dispatchKey(model));
}

/** Test hook: forgets every recorded dispatch origin. */
export function resetDispatchOriginsForTesting(): void {
	dispatchOrigins.clear();
}

/**
 * Options-bag form of {@link transportFetch}; returns `options` untouched when
 * its fetch is already built and it neither holds nor observes anything new. A
 * `dispatchHold` and a `wrapTransport` travel into the built fetch, so every
 * HTTP attempt the transport makes waits on the one and passes through the
 * other. The request's `beforeDispatch` is not taken here: the request's root
 * ({@link rootDispatchOptions}) adds it.
 */
export function withTransportFetch<
	T extends { fetch?: FetchImpl; dispatchHold?: DispatchHold; wrapTransport?: TransportWrapper },
>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(model, options.fetch, undefined, options.dispatchHold, options.wrapTransport);
	return fetch === options.fetch ? options : { ...options, fetch };
}
