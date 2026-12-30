<<<<<<< HEAD
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isUnexpectedSocketCloseMessage, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { ConnectionLostBeforeResponseError } from "../error";
||||||| 571236a1085b
import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
=======
import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { assertModelCallAllowed } from "../model-call-guard";
>>>>>>> 899836acd5f0
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
<<<<<<< HEAD
import { piNativeTunnelUrl } from "../providers/pi-native-client";
||||||| 571236a1085b
=======
import type { Api, DispatchHold, FetchImpl, Model, TransportWrapper } from "../types";
import { dispatchWhenOpen, notifyRequestDispatched, observeWireRequest } from "./dispatch-hold";
import { preResponseGuard } from "./idle-iterator";
>>>>>>> 899836acd5f0

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
const lazyCoworkFetch: FetchImpl = async (input, init) => {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
	const fn = await coworkFetchPromise;
	return fn(input, init);
};
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = async (input, init) => {
		if (!tunneled) {
			tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
			tunneled = (await tunnelFetchPromise)(direct, target);
		}
		return tunneled(input, init);
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	return fetch;
}

/**
 * The delta tunnel `model`'s inference POSTs may ride: the `omp auth-gateway` a pi-native provider
 * streams through, or Stencil Cloud for a provider whose catalog rule marks one; else none.
 */
function deltaTunnelUrl(model: Model<Api>): string | undefined {
	if (model.transport === "pi-native") return piNativeTunnelUrl(model);
	return resolveCatalogPolicy(model).supportsDeltaTunnel === true ? stencilCloudTunnelUrl(model.baseUrl) : undefined;
}

/** Bytes `fetch` sends for `body`, or `undefined` when only reading it would tell. */
function requestBodyBytes(body: RequestInit["body"]): number | undefined {
	if (typeof body === "string") return Buffer.byteLength(body);
	return body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body.byteLength : undefined;
}

/**
 * Calls `fetch` with the request untouched. A socket closed before the response
 * headers rejects with how long the request ran and how large its body was,
 * keeping Bun's error as `cause`. Once headers arrive `fetch` has resolved, so a
 * later drop fails the body read with its own error.
 */
async function fetchNamingLostConnection(
	fetch: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
): Promise<Response> {
	const startedAt = performance.now();
	try {
		return await fetch(input, init);
	} catch (error) {
		if (!(error instanceof Error) || !isUnexpectedSocketCloseMessage(error.message)) throw error;
		throw new ConnectionLostBeforeResponseError(error, {
			bodyBytes: requestBodyBytes(init?.body),
			bodySent: undefined,
			elapsedMs: performance.now() - startedAt,
		});
	}
}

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
}

const TRANSPORT_FETCH = Symbol("omp.transportFetch");
const SKIP_DISPATCH_OBSERVATION = Symbol("omp.skipDispatchObservation");
type AuxiliaryRequestInit = RequestInit & { [SKIP_DISPATCH_OBSERVATION]?: true };

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: TransportFetchStamp };

/**
 * The one fetch every inference request goes through. Per call it applies, in
<<<<<<< HEAD
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once. A connection
 * the default fetch loses before the response is reported with the request's
 * elapsed time and body size.
||||||| 571236a1085b
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
=======
 * order: the caller's `wrap` (outermost), the inference User-Agent default,
 * `NODE_EXTRA_CA_CERTS`, the per-provider proxy, `PI_REQ_DEBUG` request
 * recording, then the caller's dispatch holds — and then calls `fetchImpl` (or
 * the model's default fetch) exactly once. Providers never layer transport
 * concerns themselves.
>>>>>>> 899836acd5f0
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
 * awaited. As the POST is handed to `fetchImpl`, in that same step, each hold
 * is told it goes out ({@link DispatchHold.onDispatch}).
 *
<<<<<<< HEAD
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
||||||| 571236a1085b
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
=======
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
>>>>>>> 899836acd5f0
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
<<<<<<< HEAD
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
||||||| 571236a1085b
	beforeDispatch?: () => void,
=======
	hold?: DispatchHold,
	wrap?: TransportWrapper,
>>>>>>> 899836acd5f0
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
<<<<<<< HEAD
	if (given?.[TRANSPORT_FETCH]) return given;
	const direct =
||||||| 571236a1085b
	if (given?.[TRANSPORT_FETCH]) return given;
	const base =
=======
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
>>>>>>> 899836acd5f0
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
<<<<<<< HEAD
	const http: FetchImpl = given ?? ((input, init) => fetchNamingLostConnection(direct, input, init));
||||||| 571236a1085b
=======
	const holds = stamp ? [...stamp.holds] : [];
	if (addHold) holds.push(addHold);
	const wraps = addWrap ? [...(stamp?.wraps ?? []), addWrap] : (stamp?.wraps ?? []);
	return buildTransportFetch(model, base, holds, wraps, wraps.length > 0);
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

/** Keep holds and caller wrappers for setup traffic, but do not report it as an inference send. */
export function withoutDispatchObservation(fetchImpl: FetchImpl): FetchImpl {
	const stamp = (fetchImpl as TransportFetch)[TRANSPORT_FETCH];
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
	if ((fetchImpl as TransportFetch)[TRANSPORT_FETCH]) {
		const deferred: AuthorizedRequestInit = { ...init, [WIRE_AUTHORIZATION]: authorize };
		return fetchImpl(input, deferred);
	}
	return fetchImpl(input, await authorize(init));
}

function buildTransportFetch(
	model: Model<Api>,
	base: FetchImpl,
	holds: DispatchHold[],
	wraps: readonly TransportWrapper[],
	live: boolean,
): TransportFetch {
>>>>>>> 899836acd5f0
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const base =
		deltaTunnel && tunnelUrl
			? lazyTunnelFetch(http, {
					url: tunnelUrl,
					sessionId: deltaTunnel.sessionId,
					lane: model.transport === "pi-native" ? model.provider : undefined,
				})
			: http;

	const inner: FetchImpl = async (input, init) => {
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		// As in fetch, an explicit init.signal replaces the Request's own, even when it is null.
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		const authorize = (init as AuthorizedRequestInit | undefined)?.[WIRE_AUTHORIZATION];
		const observeDispatch = (init as AuxiliaryRequestInit | undefined)?.[SKIP_DISPATCH_OBSERVATION] !== true;
		// A pre-response budget bounds the provider's latency, so its clock must
		// not run while we prepare the request or hold it: a hold a human
		// releases would otherwise fail the resumed request with `TimeoutError`
		// instead of sending it. It starts again below — with what is left of
		// it, not a fresh budget — when the request goes out.
		const deadline = preResponseGuard(signal);
		deadline?.suspend();
		// Resolve the lazy default before the barrier: its import must not await
		// between the final probe and the actual network request.
		const wireFetch =
			base === lazyCoworkFetch
				? await (coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch))
				: base;
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		const debug = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
		const prepared = init;
		let wireInit = init;
		// The holds' probes are read in the same synchronous step as the call
		// below, so nothing in this callback may await before `base` runs:
		// recording the origin and restarting the pre-response clock are both
		// synchronous.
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
				if (method === "POST" && (holds.length > 0 || authorize)) assertModelCallAllowed(model);
				// Recorded for the request that is now going out, not for one a
				// hold still gates or an abort cancelled.
				if (method === "POST") recordDispatchOrigin(model, input);
				deadline?.resume();
				// Each hold hears of the request it held going out (`DispatchHold.onDispatch`), and of no request
				// the step above stopped: nothing between this and the call can still stop it. Told as the
				// request is handed to the fetch, not once the call returns: a fetch answers asynchronously, and
				// whatever it runs before it returns (a gateway that answers in the call) is the provider's time,
				// after the send, not ours.
				const sentAt = Date.now();
				const holdCount = holds.length;
				if (method === "POST" && observeDispatch) notifyRequestDispatched(holds, sentAt);
				const pending = wireFetch(input, wireInit);
				if (method === "POST" && observeDispatch && holdCount > 0) {
					const dispatched = holds.length === holdCount ? holds : holds.slice(0, holdCount);
					observeWireRequest(dispatched, "http", model, input, wireInit?.headers, wireInit?.body);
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
		return debug ? debug.wrapResponse(response) : response;
	};
<<<<<<< HEAD
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	fetch[TRANSPORT_FETCH] = true;
||||||| 571236a1085b
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = true;
=======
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
>>>>>>> 899836acd5f0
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

<<<<<<< HEAD
/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl; deltaTunnel?: boolean; sessionId?: string }>(
	model: Model<Api>,
	options: T,
): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		undefined,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
	);
||||||| 571236a1085b
/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl }>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(model, options.fetch);
=======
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
>>>>>>> 899836acd5f0
	return fetch === options.fetch ? options : { ...options, fetch };
}
