import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { assertModelCallAllowed } from "../model-call-guard";
import { coworkFetch } from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import type { Api, DispatchHold, FetchImpl, Model, TransportWrapper } from "../types";
import {
	type DispatchRefusalFence,
	dispatchWhenOpen,
	fenceDispatchRefusal,
	reportDispatch,
	splitDispatchRefusalRecorder,
} from "./dispatch-hold";
import { preResponseGuard } from "./idle-iterator";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";

/** What {@link transportFetch} stamps on a fetch it built. */
interface TransportFetchStamp {
	/** The model it was built for, so {@link withoutDispatchHold} can rebuild it. */
	model: Model<Api>;
	/** The fetch it wraps, so a later hold rebuilds from it instead of layering onto it. */
	base: FetchImpl;
	/**
	 * Every hold the build awaits, in the order they were supplied. A live
	 * build's list grows in place, and every fetch layered over that build
	 * shares it, so a hold added through any of them gates them all.
	 */
	holds: DispatchHold[];
	/** Every caller wrapper baked in, innermost first. */
	wraps: readonly TransportWrapper[];
	/**
	 * Whether this is its request's live transport: a build that carries a
	 * caller's wrapper, whose state is that request's. A later hold joins a live
	 * build and a later wrapper is layered outside it; any other build is
	 * rebuilt instead.
	 */
	live: boolean;
	/**
	 * The same transport with neither the hold nor the caller's wrappers, built
	 * once on demand for cleanup and credential traffic.
	 */
	unheld?: FetchImpl;
	/**
	 * The same transport keeping its dispatch holds and wrappers, but not
	 * reporting POSTs as model dispatches, built once on demand for held setup
	 * traffic whose inference request leaves on another transport (e.g. a
	 * WebSocket frame).
	 */
	unreported?: FetchImpl;
}

const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: TransportFetchStamp };

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the caller's `wrap` (outermost), the inference User-Agent default,
 * `NODE_EXTRA_CA_CERTS`, the per-provider proxy, `PI_REQ_DEBUG` request
 * recording, then the caller's dispatch holds — and then calls `fetchImpl` (or
 * the model's default fetch) exactly once. Dispatch notifications follow that
 * handoff, before awaiting the response. Providers never layer transport concerns themselves.
 *
 * `hold` is the caller's `beforeDispatch`. It belongs here because this is the
 * only place every HTTP attempt passes through: a provider's own retry loop
 * and its setup requests reach the wire through this fetch and nothing else.
 * It runs last, after the request-debug dump: a hold with nothing of ours
 * after it is the whole point, and the debug session awaits the body and the
 * filesystem. The request's own `signal` ends the wait, so cancelling a
 * request parked on a hold no longer leaves it parked forever. Several holds
 * are awaited in order and then probed together in the same synchronous step
 * that calls `fetchImpl` ({@link dispatchWhenOpen}): a request never goes out
 * while a hold that carries a probe reads closed. A hold without one is only
 * awaited. Right after `fetchImpl` takes the POST, in that same step and before
 * awaiting its answer, each hold is told it went out ({@link DispatchHold.onDispatch}).
 * The notification carries the handoff timestamp so synchronous fetch work cannot
 * skew cache lifetimes. A synchronous fetch throw reports no dispatch.
 *
 * `wrap` is the caller's `wrapTransport`: a wrapper around the built fetch,
 * for a caller that must *see* each attempt and its response — the only way
 * to answer a provider SDK's own HTTP retry loop, whose budget is a
 * constructor literal. It sits outside everything above, so an attempt it
 * declines costs no hold, no debug dump and no wire traffic, and the hold
 * stays the last step before a request that does go out. It is per-request
 * state (an attempt counter, the caller's report-back): build one per request
 * and never share it between requests, or one request's decision leaks into
 * another's.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes,
 * hold and all — `streamSimple` re-enters `stream`, and `streamSimpleRequest`
 * re-enters itself on auth retries, so without the stamp each entry point
 * would add another layer (three PI_REQ_DEBUG dumps, and three holds, for one
 * request). A hold or a wrapper the stamp does not already carry is not
 * dropped, and never costs a second transport layer. A build without a
 * caller's wrapper is rebuilt from the stamped base with it added. A build
 * that carries one is live for its request: its wrappers have counted that
 * request's attempts, and a rebuild would construct them again with none
 * counted. So a hold added later gates that build — the fetch passed in, and
 * every reference to it, waits on the hold from then on — and a wrapper added
 * later is layered outside it, sharing its holds.
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	hold?: DispatchHold,
	wrap?: TransportWrapper,
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const stamp = given?.[TRANSPORT_FETCH];
	const addHold = hold && stamp?.holds.includes(hold) !== true ? hold : undefined;
	const addWrap = wrap && stamp?.wraps.includes(wrap) !== true ? wrap : undefined;
	if (given && stamp) {
		if (!addHold && !addWrap) return given;
		if (stamp.live) {
			if (addHold) stamp.holds.push(addHold);
			return addWrap ? layerWrapper(given, stamp, addWrap) : given;
		}
	}
	const base =
		stamp?.base ??
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? coworkFetch : globalThis.fetch);
	const holds = stamp ? [...stamp.holds] : [];
	if (addHold) holds.push(addHold);
	const wraps = addWrap ? [...(stamp?.wraps ?? []), addWrap] : (stamp?.wraps ?? []);
	return buildTransportFetch(model, base, holds, wraps, wraps.length > 0);
}

/** Whether `fetchImpl` is a transport {@link transportFetch} built, rather than a plain or provider-built fetch. */
function isTransportFetch(fetchImpl: FetchImpl | undefined): boolean {
	return (fetchImpl as TransportFetch | undefined)?.[TRANSPORT_FETCH] !== undefined;
}

/**
 * Whether `fetchImpl` is a transport {@link transportFetch} built that already holds its requests on a caller's hold:
 * one given to it before this request, which every send through it awaits whether or not the request brings a hold
 * of its own.
 */
export function retainsDispatchHold(fetchImpl: FetchImpl | undefined): boolean {
	return ((fetchImpl as TransportFetch | undefined)?.[TRANSPORT_FETCH]?.holds.length ?? 0) > 0;
}

/** Wrap a transport's retained holds in the request's refusal fence, leaving other fetches unchanged. */
export function wrapRetainedFetch<F extends FetchImpl | undefined>(fence: DispatchRefusalFence, fetchImpl: F): F {
	return retainsDispatchHold(fetchImpl) && fetchImpl ? (fence.wrap(fetchImpl) as F) : fetchImpl;
}

/**
 * One request's fence against its dispatch holds' refusals ({@link fenceDispatchRefusal}), told to `onRefusal`: the
 * request's own `hold` and any `fetchImpl` already carries ({@link retainsDispatchHold}). With neither there is no
 * fence and `fetchImpl` is returned as it is. `fetchImpl` is wrapped in the fence's wrap only when it carries a hold,
 * so that a send through it tells the fence what that hold refuses.
 */
export function fenceRequestHolds<F extends FetchImpl | undefined>(
	signal: AbortSignal | null | undefined,
	hold: DispatchHold | undefined,
	fetchImpl: F,
	onRefusal?: (error: unknown) => void,
): { fence: DispatchRefusalFence | undefined; fetch: F } {
	const retained = retainsDispatchHold(fetchImpl);
	if (!hold && !retained) return { fence: undefined, fetch: fetchImpl };
	const fence = fenceDispatchRefusal(signal, onRefusal);
	return { fence, fetch: wrapRetainedFetch(fence, fetchImpl) };
}

/** The method `input` goes out with. */
export function requestMethod(input: string | URL | Request, init: RequestInit | undefined): string {
	return init?.method ?? (input instanceof Request ? input.method : "GET");
}

/** The signal that cancels `input`. */
export function requestSignal(
	input: string | URL | Request,
	init: RequestInit | undefined,
): AbortSignal | null | undefined {
	return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}

/**
 * `fetchImpl` holding each request at its send on `hold`, for a request that enters below `stream` and so has no
 * transport of its own. A transport fetch takes `hold` as one of its holds ({@link transportFetch}); any other fetch,
 * plain or provider-built (a signed one), stays the transport it is, and `hold` is awaited and its probe read in the
 * same synchronous step that calls it ({@link dispatchWhenOpen}), so having a hold changes nothing else of the send.
 * A wire authorization a request is sent with ({@link fetchAuthorizedAtWire}) runs in that barrier as it runs in a
 * transport's: after the hold has answered, and again on every round a closed gate sends the request back to wait.
 *
 * `wrap` goes outside the hold either way. A transport fetch takes it as its outermost wrapper and stays a transport;
 * any other fetch is returned wrapped in it, and what is returned is marked as a fetch that authorizes at its send, so
 * a request sent through either is still authorized after its holds. Wrapping the returned fetch instead would hide
 * it from that ordering.
 */
export function heldFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	hold: DispatchHold,
	wrap?: TransportWrapper,
): FetchImpl {
	if (isTransportFetch(fetchImpl)) return transportFetch(model, fetchImpl, hold, wrap);
	const base = fetchImpl ?? globalThis.fetch;
	const held: FetchImpl = (input, fencedInit) => {
		// A send through a refusal fence carries its recorder, which hears what the hold refuses with; not sent on.
		const [init, onRefusal] = splitDispatchRefusalRecorder(fencedInit);
		return dispatchAuthorizedWhenOpen(
			hold,
			requestSignal(input, init),
			init,
			(init as TransportRequestInit | undefined)?.[WIRE_AUTHORIZATION],
			onRefusal,
			wireInit => {
				return handoffAndReport(base, input, wireInit, hold, requestMethod(input, init) === "POST");
			},
		);
	};
	if (base.preconnect) held.preconnect = base.preconnect;
	// Marked outside `wrap`, where `fetchAuthorizedAtWire` meets it, as a transport is stamped outside its wrappers;
	// the authorization it hands over rides the init through `wrap` to the send above.
	const fetch: HeldPlainFetch = wrap ? wrap(held) : held;
	fetch[AUTHORIZES_AT_SEND] = true;
	return fetch;
}

/**
 * The same transport without the caller's dispatch hold, for two kinds of
 * traffic. The first is traffic whose purpose is to *stop* paid work: a
 * workflow stop, a cancellation, a session teardown. Gating those behind a hold
 * a human releases is backwards — the remote work the request would end keeps
 * running, and spending, for the whole pause. The second is a request's own
 * credential and token prerequisites: an AWS credential lookup, a Google access
 * token, a provider's session-token exchange. They are not inference traffic:
 * they bill nothing, they go to an identity endpoint rather than the
 * provider's inference host, and the inference request they prepare still
 * holds at the wire right after them. Holding them as well only parks them
 * under their own absolute timeouts, which a pause outlasts. Everything else
 * the transport does (User-Agent, `NODE_EXTRA_CA_CERTS`, proxy, `PI_REQ_DEBUG`)
 * still applies. A fetch this layer did not build, or one with no hold that no
 * hold can join later, is returned unchanged.
 *
 * The caller's `wrapTransport` does not apply either. Its state is the
 * inference request's — an attempt budget, the caller's report-back — and this
 * traffic is not one of that request's attempts. Sharing the live wrapper would
 * let a workflow stop or a token refresh spend the request's budget, or be
 * declined by it; running the factory again would hand this traffic a copy
 * whose state is nobody's. No caller wrapper has a job on cleanup traffic.
 */
export function withoutDispatchHold(fetchImpl: FetchImpl): FetchImpl {
	const stamp = (fetchImpl as TransportFetch)[TRANSPORT_FETCH];
	// A live build never stands in for its own unheld transport, even while it
	// has no hold: a hold that joins it later would gate the unheld traffic
	// too, and it runs the caller's wrappers.
	if (!stamp || (stamp.holds.length === 0 && !stamp.live)) return fetchImpl;
	// Not live, so a hold given for it later builds another transport instead
	// of gating this one.
	stamp.unheld ??= buildTransportFetch(stamp.model, stamp.base, [], [], false);
	return stamp.unheld;
}

/**
 * The same transport with the caller's dispatch holds and wrappers still in
 * force, but without firing {@link DispatchHold.onDispatch} on POST requests.
 * Used for held setup traffic (such as GitLab Duo Workflow's `/direct_access`
 * and workflow-creation POSTs) that must pause under a hold yet carries no
 * conversation: the provider reports model dispatch when the model frame
 * itself goes out.
 */
export function withoutDispatchReport(fetchImpl: FetchImpl): FetchImpl {
	const stamp = (fetchImpl as TransportFetch)[TRANSPORT_FETCH];
	if (!stamp) return fetchImpl;
	if (!stamp.unreported) {
		const unreported: TransportFetch = (input, init) => {
			const tagged: TransportRequestInit = { ...init, [SKIP_DISPATCH_REPORT]: true };
			return fetchImpl(input, tagged);
		};
		if (fetchImpl.preconnect) unreported.preconnect = fetchImpl.preconnect;
		unreported[TRANSPORT_FETCH] = stamp;
		stamp.unreported = unreported;
	}
	return stamp.unreported;
}

/**
 * Adds what authorizes a request and expires — a SigV4 signature, a
 * short-lived token — to the request as the transport will send it.
 */
export type WireAuthorization = (init: RequestInit) => Promise<RequestInit>;

const WIRE_AUTHORIZATION = Symbol("omp.wireAuthorization");
const SKIP_DISPATCH_REPORT = Symbol("omp.skipDispatchReport");

type TransportRequestInit = RequestInit & {
	[WIRE_AUTHORIZATION]?: WireAuthorization;
	[SKIP_DISPATCH_REPORT]?: boolean;
};

/**
 * Marks a fetch {@link heldFetch} held without making it a transport: it runs the wire authorization a request is sent
 * with at its send ({@link fetchAuthorizedAtWire}), and does nothing else a transport does.
 */
const AUTHORIZES_AT_SEND = Symbol("omp.authorizesAtSend");

type HeldPlainFetch = FetchImpl & { [AUTHORIZES_AT_SEND]?: true };

/**
 * Send a request through `fetchImpl`, authorized for the moment it leaves
 * rather than the moment it was built.
 *
 * A dispatch hold that a human releases can outlast any authorization that
 * expires: AWS rejects a SigV4 signature more than five minutes old, and an
 * access token minted before a pause may be dead after it. Through a transport
 * fetch, or a fetch {@link heldFetch} held, `authorize` therefore runs inside
 * the dispatch barrier, after the holds have answered and before their probes
 * are read, and again on every round a closed gate sends the request back to
 * wait ({@link dispatchWhenOpen}). Through any other fetch there is no hold
 * this layer can reach, so `authorize` runs just before the call; a fetch that
 * wraps a transport must itself send through this helper to keep the ordering.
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
	if (isTransportFetch(fetchImpl) || (fetchImpl as HeldPlainFetch)[AUTHORIZES_AT_SEND] === true) {
		const deferred: TransportRequestInit = { ...init, [WIRE_AUTHORIZATION]: authorize };
		return fetchImpl(input, deferred);
	}
	return fetchImpl(input, await authorize(init));
}

/**
 * {@link dispatchWhenOpen} for a request sent with a wire authorization ({@link fetchAuthorizedAtWire}): `authorize`
 * is the barrier's preparation, run on `prepared` after the holds have answered and again on every round a closed gate
 * sends the request back to wait, and `send` gets the init it last made, so what goes out was authorized for the
 * moment it goes out. Without one, `send` gets `prepared` as it is. `onRefusal` is the request's record of its holds'
 * refusals ({@link splitDispatchRefusalRecorder}).
 */
function dispatchAuthorizedWhenOpen<T>(
	hold: DispatchHold | readonly DispatchHold[],
	signal: AbortSignal | null | undefined,
	prepared: RequestInit | undefined,
	authorize: WireAuthorization | undefined,
	onRefusal: ((error: unknown) => void) | undefined,
	send: (wireInit: RequestInit | undefined) => T | PromiseLike<T>,
): Promise<T> {
	let wireInit = prepared;
	return dispatchWhenOpen(
		hold,
		signal,
		() => send(wireInit),
		authorize &&
			(async () => {
				wireInit = await authorize(prepared ?? {});
			}),
		onRefusal,
	);
}

function handoffAndReport(
	base: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
	hold: DispatchHold | readonly DispatchHold[],
	report: boolean,
): Promise<Response> {
	const dispatchedAt = report ? Date.now() : undefined;
	const sent = base(input, init);
	if (report) reportDispatch(hold, dispatchedAt);
	return sent;
}

function buildTransportFetch(
	model: Model<Api>,
	base: FetchImpl,
	holds: DispatchHold[],
	wraps: readonly TransportWrapper[],
	live: boolean,
): TransportFetch {
	const proxyUrl = getProxyForProvider(model.provider);

	const inner: FetchImpl = async (input, init) => {
		// A send through a refusal fence carries its recorder, which hears what a hold refuses with; not sent on.
		const [unfenced, onRefusal] = splitDispatchRefusalRecorder(init);
		init = unfenced;
		const method = requestMethod(input, init);
		const signal = requestSignal(input, init);
		const authorize = (init as TransportRequestInit | undefined)?.[WIRE_AUTHORIZATION];
		const skipDispatchReport = (init as TransportRequestInit | undefined)?.[SKIP_DISPATCH_REPORT] === true;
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
		if (proxyUrl) init = withProxyInit(input, init, proxyUrl);
		const debug = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
		// The holds' probes are read in the same synchronous step as the call
		// below, so nothing in this callback may await before `base` runs:
		// recording the origin and restarting the pre-response clock are both
		// synchronous.
		const response = await dispatchAuthorizedWhenOpen(holds, signal, init, authorize, onRefusal, wireInit => {
			// A request that waited on a hold or on its wire authorization reads the
			// model-call guards in the step of its send as well: either wait can
			// outlast the provider's own read. A held request is not sent, and the
			// fetch rejects with the hold's error. Unheld traffic (a workflow stop,
			// a cancellation, a token mint) is built with no hold and no
			// authorization, and goes out.
			if (method === "POST" && (holds.length > 0 || authorize)) assertModelCallAllowed(model);
			// Recorded for the request that is now going out, not for one a
			// hold still gates or an abort cancelled.
			if (method === "POST") recordDispatchOrigin(model, input);
			deadline?.resume();
			// Capture the handoff time before synchronous fetch work can move the clock. Notify only after
			// `base` takes the request, before awaiting its answer: no caller callback can run between the
			// final admission and handoff, and a synchronous fetch throw reports nothing.
			return handoffAndReport(base, input, wireInit, holds, method === "POST" && !skipDispatchReport);
		});
		return debug ? debug.wrapResponse(response) : response;
	};
	// Outermost: an attempt the caller's wrapper declines never reaches the
	// preparation, the hold or the wire above.
	const fetch = wraps.reduce<TransportFetch>((wrapped, wrap) => wrap(wrapped), inner);
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = { model, base, holds, wraps, live };
	return fetch;
}

/**
 * A wrapper added to a live build goes outside it, where a rebuild would have
 * put it, so the wrappers already inside keep the attempts they counted.
 */
function layerWrapper(live: TransportFetch, stamp: TransportFetchStamp, wrap: TransportWrapper): TransportFetch {
	const fetch: TransportFetch = wrap(live);
	if (stamp.base.preconnect) fetch.preconnect = stamp.base.preconnect;
	fetch[TRANSPORT_FETCH] = {
		model: stamp.model,
		base: stamp.base,
		holds: stamp.holds,
		wraps: [...stamp.wraps, wrap],
		live: true,
	};
	return fetch;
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
 * its fetch is already built and it neither gates nor observes anything. A
 * `beforeDispatch` and a `wrapTransport` travel into the built fetch, so every
 * HTTP attempt the transport makes waits on the one and passes through the
 * other.
 */
export function withTransportFetch<
	T extends { fetch?: FetchImpl; beforeDispatch?: DispatchHold; wrapTransport?: TransportWrapper },
>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(model, options.fetch, options.beforeDispatch, options.wrapTransport);
	return fetch === options.fetch ? options : { ...options, fetch };
}
