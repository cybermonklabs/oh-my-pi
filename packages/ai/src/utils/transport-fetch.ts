import { credentialHeaderValues as markedHeaderValues } from "@oh-my-pi/pi-catalog/discovery/key-source";
import {
	attachSendCredential,
	type CredentialPatch,
	type CredentialPatchBuilder,
	hasPreparationList,
	markFinalStep,
	rebindSendCredential,
	resolveExtraCa,
	type SendCredentialSource,
	underSendCredential,
	withExtraCaInit,
} from "@oh-my-pi/pi-utils";
import { assertModelCallAllowed } from "../model-call-guard";
import { coworkFetch } from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import type { Api, DispatchHold, FetchImpl, Model, TransportWrapper } from "../types";
import { dispatchPreparedWhenOpen, reportDispatch } from "./dispatch-hold";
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
 * the model's default fetch) exactly once. Providers never layer transport
 * concerns themselves.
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
 * A request whose init carries a credential preparation list (pi-utils
 * `send-credential`) is the final preparation of a call's send
 * ({@link dispatchPreparedWhenOpen}). Its list runs after the holds answer,
 * on every barrier round, before the request's wire authorization, which
 * reads the prepared request. When the list moved the request to another
 * host, the proxy is decided again for that host. The send step takes the
 * call's first-send claim with the send; a round another send of the call
 * overtook sends nothing and goes round the barrier again, which resolves.
 * The debug dump shows the request as built, written before the holds as for
 * any request. A barrier that parks a request carrying an entry or a derived
 * step's mark carrier marks the call's source before its preparation runs.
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
 *
 * A transport bound to a call's credential source keeps its binding: the
 * unheld transport is built from the one below the binding, and bound again,
 * so the stamp caches no call's binding.
 */
export function withoutDispatchHold(fetchImpl: FetchImpl): FetchImpl {
	return underSendCredential(fetchImpl, transport => {
		const stamp = (transport as TransportFetch)[TRANSPORT_FETCH];
		// A live build never stands in for its own unheld transport, even while it
		// has no hold: a hold that joins it later would gate the unheld traffic
		// too, and it runs the caller's wrappers.
		if (!stamp || (stamp.holds.length === 0 && !stamp.live)) return transport;
		// Not live, so a hold given for it later builds another transport instead
		// of gating this one.
		stamp.unheld ??= buildTransportFetch(stamp.model, stamp.base, [], [], false);
		return stamp.unheld;
	});
}

/**
 * The same transport with the caller's dispatch holds and wrappers still in
 * force, but without firing {@link DispatchHold.onDispatch} on POST requests.
 * Used for held setup traffic (such as GitLab Duo Workflow's `/direct_access`
 * and workflow-creation POSTs) that must pause under a hold yet carries no
 * conversation: the provider reports model dispatch when the model frame
 * itself goes out. A transport bound to a call's credential source keeps its
 * binding, put back over the cached unreported transport.
 */
export function withoutDispatchReport(fetchImpl: FetchImpl): FetchImpl {
	return underSendCredential(fetchImpl, transport => {
		const stamp = (transport as TransportFetch)[TRANSPORT_FETCH];
		if (!stamp) return transport;
		if (!stamp.unreported) {
			const unreported: TransportFetch = (input, init) => {
				const tagged: TransportRequestInit = { ...init, [SKIP_DISPATCH_REPORT]: true };
				return transport(input, tagged);
			};
			if (transport.preconnect) unreported.preconnect = transport.preconnect;
			unreported[TRANSPORT_FETCH] = stamp;
			stamp.unreported = markFinalStep(unreported);
		}
		return stamp.unreported;
	});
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
		const deferred: TransportRequestInit = { ...init, [WIRE_AUTHORIZATION]: authorize };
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
	const proxyUrl = getProxyForProvider(model.provider);

	const inner: FetchImpl = async (input, init) => {
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		const authorize = (init as TransportRequestInit | undefined)?.[WIRE_AUTHORIZATION];
		const skipDispatchReport = (init as TransportRequestInit | undefined)?.[SKIP_DISPATCH_REPORT] === true;
		const listed = hasPreparationList(init);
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
		const unproxied = init;
		if (proxyUrl) init = withProxyInit(input, init, proxyUrl);
		const debug = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
		// The holds' probes are read in the same synchronous step as the call
		// below, so nothing in this callback may await before `base` runs:
		// recording the origin and restarting the pre-response clock are both
		// synchronous.
		const send = (wireInput: string | URL | Request, wireInit: RequestInit | undefined): Promise<Response> => {
			// Recorded for the request that is now going out, not for one a
			// hold still gates or an abort cancelled.
			if (method === "POST") recordDispatchOrigin(model, wireInput);
			deadline?.resume();
			// Each hold hears of the request it held going out (`DispatchHold.onDispatch`), and of no request
			// the step above stopped: nothing between this and the call can still stop it. Told as the
			// request is handed to the fetch, not once the call returns: a fetch answers asynchronously, and
			// whatever it runs before it returns (a gateway that answers in the call) is the provider's time,
			// after the send, not ours.
			if (method === "POST" && !skipDispatchReport) reportDispatch(holds);
			return base(wireInput, wireInit);
		};
		const response = await dispatchPreparedWhenOpen(holds, input, init, send, {
			// A request that waited on a hold, on its wire authorization or on its
			// credential preparation reads the model-call guards in the step of its
			// send as well: each wait can outlast the provider's own read. A held
			// request is not sent, and the fetch rejects with the hold's error.
			// Unheld traffic (a workflow stop, a cancellation, a token mint) is
			// built with no hold and no authorization, and goes out.
			guard: () => {
				if (method === "POST" && (holds.length > 0 || authorize || listed)) assertModelCallAllowed(model);
			},
			// Authorized after the last wait, so what goes out was authorized for the
			// moment it goes out (see `fetchAuthorizedAtWire`); the credential list
			// runs before it, so the authorization reads the prepared request.
			authorize:
				listed || authorize
					? async (wireInput, wireInit) => {
							const routed =
								listed && proxyUrl && originOf(wireInput) !== originOf(input)
									? reproxied(wireInput, wireInit, unproxied, proxyUrl)
									: wireInit;
							return authorize ? await authorize(routed) : routed;
						}
					: undefined,
		});
		return debug ? debug.wrapResponse(response) : response;
	};
	// Outermost: an attempt the caller's wrapper declines never reaches the
	// preparation, the hold or the wire above.
	const fetch = wraps.reduce<TransportFetch>((wrapped, wrap) => wrap(wrapped), inner);
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = { model, base, holds, wraps, live };
	return markFinalStep(fetch);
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
	return markFinalStep(fetch);
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function originOf(input: string | URL | Request): string | undefined {
	try {
		return new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return undefined;
	}
}

/**
 * `init`, prepared for a host the credential list moved the request to, with
 * the proxy decided again for that host from the init as it was before the
 * transport's proxy step. A caller's own proxy or socket stays.
 */
function reproxied(
	input: string | URL | Request,
	init: RequestInit,
	unproxied: RequestInit | undefined,
	proxyUrl: string,
): RequestInit {
	if (unproxied && (("unix" in unproxied && unproxied.unix) || ("proxy" in unproxied && unproxied.proxy))) return init;
	const { proxy: _previousHost, ...undecided } = init as RequestInit & { proxy?: string };
	return withProxyInit(input, undecided, proxyUrl) ?? undecided;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	const origin = originOf(input);
	if (origin === undefined) return;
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

/** What the layers above a provider build from one raw key of the call's source. */
export interface DerivedCredential {
	/** The key the provider sends: the raw key, or what a registry preparation derives from it. */
	readonly apiKey: string;
	/** The fields those layers own, by name: provenance-marked model headers and registry-derived fields. */
	readonly patch: CredentialPatch;
}

/**
 * A call's credential (`StreamOptions.sendCredential`): the source of its
 * auth attempt and the generic build of the layers above the provider.
 */
export interface CallCredential {
	readonly source: SendCredentialSource;
	readonly derive: (apiKey: string) => DerivedCredential;
}

/**
 * The values `apiKey` gives `model`'s provenance-marked headers, without the
 * names a caller header sets: the caller's layer replaces the model's.
 */
export function credentialHeaderValues(
	model: Model<Api>,
	apiKey: string,
	callerHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	const marks = model.credentialHeaders;
	if (!marks?.length) return undefined;
	const callerNames = new Set(Object.keys(callerHeaders ?? {}).map(name => name.toLowerCase()));
	return markedHeaderValues(
		marks.filter(mark => !callerNames.has(mark.name.toLowerCase())),
		apiKey,
	);
}

/**
 * `fetch` (the call's transport) bound to the call's source with one builder:
 * the generic patch of `credential.derive`, then `own`'s patch built from the
 * key the provider sends. A binding already on `fetch` is replaced, so each
 * request carries one entry for the source and each later send resolves it
 * once. Returns `fetch` without a credential: then nothing new runs.
 */
export function bindCallCredential(
	fetch: FetchImpl,
	credential: CallCredential | undefined,
	own?: CredentialPatchBuilder,
): FetchImpl {
	if (!credential) return fetch;
	return rebindSendCredential(fetch, credential.source, callCredentialBuilder(credential, own));
}

/**
 * The init form of {@link bindCallCredential}, for a physical send that is not
 * a fetch (a WebSocket handshake): `init` with the call's entry, for the send's
 * final step to prepare. Returns `init` without a credential.
 */
export function attachCallCredential(
	init: RequestInit,
	credential: CallCredential | undefined,
	own?: CredentialPatchBuilder,
): RequestInit {
	return credential ? attachSendCredential(init, credential.source, callCredentialBuilder(credential, own)) : init;
}

/** The call's builder: the generic patch of `credential.derive`, then `own`'s patch built from the key the provider sends. */
export function callCredentialBuilder(
	credential: CallCredential,
	own?: CredentialPatchBuilder,
): CredentialPatchBuilder {
	return async rawKey => {
		const { apiKey, patch } = credential.derive(rawKey);
		return own ? mergeCredentialPatches(patch, await own(apiKey)) : patch;
	};
}

type FieldPatch = CredentialPatch["headers"];

/** `first` then `second`, by name: a name `second` sets or removes takes `second`'s value or removal. */
export function mergeCredentialPatches(first: CredentialPatch, second: CredentialPatch): CredentialPatch {
	return {
		headers: mergeFieldPatches(first.headers, second.headers, name => name.toLowerCase()),
		query: mergeFieldPatches(first.query, second.query, name => name),
		input: second.input ?? first.input,
		body: second.body !== undefined ? second.body : first.body,
	};
}

function mergeFieldPatches(first: FieldPatch, second: FieldPatch, fold: (name: string) => string): FieldPatch {
	if (!first || !second) return first ?? second;
	const replaced = new Set([...(second.remove ?? []), ...Object.keys(second.set ?? {})].map(fold));
	const set: Record<string, string> = {};
	for (const [name, value] of Object.entries(first.set ?? {})) {
		if (!replaced.has(fold(name))) set[name] = value;
	}
	return { set: { ...set, ...second.set }, remove: [...(first.remove ?? []), ...(second.remove ?? [])] };
}
