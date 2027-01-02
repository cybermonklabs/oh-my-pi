import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isUnexpectedSocketCloseMessage, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { ConnectionLostBeforeResponseError } from "../error";
import { assertModelCallAllowed } from "../model-call-guard";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { piNativeTunnelUrl } from "../providers/pi-native-client";
import { reportRequestHeld } from "./idle-iterator";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
/** The loaded Cowork transport: once set, a request reaches it in the step it is sent. */
let loadedCoworkFetch: typeof CoworkFetchModule.coworkFetch | undefined;
function loadCoworkFetch(): Promise<typeof CoworkFetchModule.coworkFetch> {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => (loadedCoworkFetch = m.coworkFetch));
	return coworkFetchPromise;
}
const lazyCoworkFetch: FetchImpl = (input, init) => {
	const loaded = loadedCoworkFetch;
	return loaded ? loaded(input, init) : loadCoworkFetch().then(fn => fn(input, init));
};
import type { Api, FetchImpl, Model, WireRequestObserver } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled, type RequestDebugSession } from "./request-debug";
import { type SendPolicy, UnownedTransportError } from "./send-policy";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
/** The loaded tunnel wrapper: once set, a request reaches the tunnel in the step it is sent. */
let loadedTunnelFetch: typeof TunnelFetchModule.tunnelFetch | undefined;
function loadTunnelFetch(): Promise<typeof TunnelFetchModule.tunnelFetch> {
	tunnelFetchPromise ??= import("./tunnel-fetch").then(m => (loadedTunnelFetch = m.tunnelFetch));
	return tunnelFetchPromise;
}
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = (input, init) => {
		if (!tunneled && loadedTunnelFetch) tunneled = loadedTunnelFetch(direct, target);
		if (tunneled) return tunneled(input, init);
		return loadTunnelFetch().then(load => {
			tunneled ??= load(direct, target);
			return tunneled(input, init);
		});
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

/**
 * Stamped on a fetch already built by {@link transportFetch}: builds the same
 * transport with one more `beforeDispatch`, run after the build's own, and one
 * more wire observer; it returns the fetch itself when it adds neither.
 */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");
/**
 * Stamped beside {@link TRANSPORT_FETCH}: the same transport for traffic with no history, without its checks and
 * wire observers, and asking its send policy's credential check ({@link credentialFetch}).
 */
const CREDENTIAL_FETCH = Symbol("omp.transportFetch.credentials");
/**
 * Stamped beside {@link TRANSPORT_FETCH}: the send policy the build was given, or `null`. The credential view has
 * `null`: it asks only the pause-only check, so it is not a fetch a guarded request may send through.
 */
const FETCH_POLICY = Symbol("omp.transportFetch.policy");

type TransportFetch = FetchImpl & {
	[TRANSPORT_FETCH]?: (beforeDispatch?: () => void, onWireRequest?: WireRequestObserver) => TransportFetch;
	[CREDENTIAL_FETCH]?: () => TransportFetch;
	[FETCH_POLICY]?: SendPolicy | null;
};

/** Whether `fetchImpl` is a fetch {@link transportFetch} built with `policy`: the guarded entry points own it. */
export function fetchOwnedBy(fetchImpl: FetchImpl | undefined, policy: SendPolicy): boolean {
	return (fetchImpl as TransportFetch | undefined)?.[FETCH_POLICY] === policy;
}

/** The provider slot a request holds while it sends: a held attempt gives it up and takes it again before it is sent. */
export interface HeldDispatchSlot {
	/** Gives the slot up; the returned function takes it again (it rejects when the request aborts first). */
	yield(): () => Promise<void>;
}

/** Each request's slot, by the request's `beforeDispatch` hook; a hook two requests share at once gives none up. */
const heldDispatchSlots = new WeakMap<object, { slot: HeldDispatchSlot | undefined; requests: number }>();

/**
 * Lets an attempt that `beforeDispatch` holds give up `slot` while it waits, so requests that share the slot keep
 * going while a paused request's provider retry waits. Returns the undo, called when the request ends.
 */
export function bindHeldDispatchSlot(
	beforeDispatch: (() => void | Promise<void>) | undefined,
	slot: HeldDispatchSlot,
): () => void {
	if (!beforeDispatch) return () => {};
	const entry = heldDispatchSlots.get(beforeDispatch);
	if (entry) {
		entry.requests++;
		entry.slot = undefined;
	} else {
		heldDispatchSlots.set(beforeDispatch, { slot, requests: 1 });
	}
	return () => {
		const current = heldDispatchSlots.get(beforeDispatch);
		if (current && --current.requests === 0) heldDispatchSlots.delete(beforeDispatch);
	};
}

/**
 * Awaits `hold` for one attempt; a held attempt waits without the provider slot its request holds, and off the clock of
 * a pre-response timeout behind `signal`. It is refused when a guard holds `model` by then: a model can start to cool
 * while the attempt waits.
 */
export async function awaitDispatchHold(
	model: Model<Api>,
	hold: (() => void | Promise<void>) | undefined,
	signal: AbortSignal | null | undefined,
): Promise<void> {
	const held = hold?.();
	if (!held) return;
	const entry = hold ? heldDispatchSlots.get(hold) : undefined;
	const takeAgain = entry?.requests === 1 ? entry.slot?.yield() : undefined;
	const wait = (async (): Promise<void> => {
		await held;
		await takeAgain?.();
	})();
	reportRequestHeld(signal, wait);
	await wait;
	assertModelCallAllowed(model);
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once. A connection
 * the default fetch loses before the response is reported with the request's
 * elapsed time and body size.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, after the `PI_REQ_DEBUG` request dump and after the first-use load
 * of the send path's lazy modules (the Anthropic transport, the delta tunnel),
 * and before dispatch bookkeeping, as the last step before the send: the dump
 * awaits the body and the filesystem, and a load awaits an import. A thrown
 * refusal prevents that attempt. Through the delta tunnel a request can still
 * wait for the session's previous turn, the connection, its `HELLO` and the
 * encoding, so there `beforeDispatch` runs again as the last step before a socket
 * opens for it, before each of its frames goes on the socket, and before the HTTP
 * send when the tunnel sends nothing.
 *
 * `hold` runs first for every HTTP attempt, retries included: a returned promise
 * holds the attempt until it settles, and a throw or a rejection refuses it. It
 * can take as long as a process pause, so `beforeDispatch` checks after it. The
 * delta tunnel asks it again before it opens a socket and before a request's frames.
 *
 * A request with a `beforeDispatch` or a `policy` does not follow a redirect (`redirect: "manual"`):
 * the 3xx is its response, so no request reaches another address without the check.
 *
 * `policy` is the send policy of a guarded request ({@link SendPolicy}), given as its own argument. Its
 * {@link SendPolicy.admit} runs beside `beforeDispatch`, as the last step before the send, the delta tunnel's open
 * and frames included; the {@link credentialFetch} view asks {@link SendPolicy.admitCredential} instead. With a
 * policy, `fetchImpl` must be undefined or a fetch built with the same policy: any other function is the caller's
 * own transport, which the check cannot reach once it awaits, so each of its requests is refused with an
 * {@link UnownedTransportError} and it is never called. Such a fetch that is not a build of this function
 * ({@link ownedFetch}, {@link keepFetchPolicy}) asks the policy itself as its last step, so an HTTP request it sends
 * is not asked here too. An HTTP request the delta tunnel did not send is a new attempt: it waits on `hold` again
 * before the check.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes
 * that add no `beforeDispatch`. `streamSimple` re-enters `stream`, and
 * `streamSimpleRequest` re-enters itself on auth retries, so without the stamp
 * each entry point would add another layer (three PI_REQ_DEBUG dumps for one
 * request). A later pass that adds a `beforeDispatch` gets the same transport
 * (one dump, the same tunnel) with it run after the build's own, right before
 * the send.
 *
 * `onWireRequest` sees each POST once `fetchImpl` took it, with the headers and
 * body it was given; a `fetchImpl` that throws before it returns sent nothing,
 * and the observer does not hear of it. A throwing observer is ignored. A later
 * pass adds an observer the fetch already has no second time.
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
	hold?: () => void | Promise<void>,
	onWireRequest?: WireRequestObserver,
	policy?: SendPolicy,
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const extend = given?.[TRANSPORT_FETCH];
	if (policy && given && given[FETCH_POLICY] !== policy) return refusingFetch(policy, "a caller-supplied fetch");
	if (given && extend) return beforeDispatch || onWireRequest ? extend(beforeDispatch, onWireRequest) : given;
	const direct =
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const http: FetchImpl = given ?? ((input, init) => fetchNamingLostConnection(direct, input, init));
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const tunnel: TunnelFetchModule.TunnelFetchTarget | undefined =
		deltaTunnel && tunnelUrl
			? {
					url: tunnelUrl,
					sessionId: deltaTunnel.sessionId,
					lane: model.transport === "pi-native" ? model.provider : undefined,
				}
			: undefined;
	// Modules the send path imports on first use. A request with checks loads them first, so no
	// import runs between the checks and the send.
	const loads: (() => Promise<unknown>)[] = [];
	if (direct === lazyCoworkFetch) loads.push(loadCoworkFetch);
	if (tunnel) loads.push(loadTunnelFetch);

	const build = (
		checks: readonly (() => void)[],
		observers: readonly WireRequestObserver[],
		credential: boolean,
	): TransportFetch => {
		// Under a policy a given fetch was built with it (any other is refused above) and asks it as its own last
		// step, so with one the policy is asked here only where the delta tunnel can send in its place.
		const asks = given === undefined || tunnel !== undefined ? policy : undefined;
		const admit = asks && (credential ? () => asks.admitCredential() : () => asks.admit());
		const runChecks = (): void => {
			for (const check of checks) check();
			admit?.();
		};
		const guarded = checks.length > 0 || policy !== undefined;
		const base: FetchImpl = !tunnel
			? http
			: !guarded
				? lazyTunnelFetch(http, tunnel)
				: lazyTunnelFetch(
						async (input, init) => {
							// The tunnel sent nothing: this HTTP request is a new attempt, so it waits on the hold again.
							const signal = init?.signal ?? undefined;
							await awaitDispatchHold(model, hold, signal);
							signal?.throwIfAborted();
							runChecks();
							return http(input, init);
						},
						{ ...tunnel, beforeSend: runChecks, hold },
					);
		const fetch: TransportFetch = async (input, init) => {
			// A wrapper above the transport (body compression) can still be preparing
			// when the caller aborts; a fetch that ignores the signal would send anyway.
			const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
			signal?.throwIfAborted();
			await awaitDispatchHold(model, hold, signal);
			signal?.throwIfAborted();
			const post = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
			init = withInferenceUserAgent(input, init);
			const extraCa = resolveExtraCa();
			if (extraCa) init = withExtraCaInit(init, extraCa);
			if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
			if (guarded) init = { ...init, redirect: "manual" };
			let session: RequestDebugSession | undefined;
			if (isRequestDebugEnabled()) {
				session = await createFetchRequestDebugSession(input, init);
				signal?.throwIfAborted();
			}
			if (guarded && loads.length > 0) {
				for (const load of loads) await load();
				signal?.throwIfAborted();
			}
			runChecks();
			if (post) recordDispatchOrigin(model, input);
			const sent = base(input, init);
			if (post) {
				for (const observe of observers) {
					try {
						observe("http", model, input, init?.headers, init?.body);
					} catch {
						// An observer must neither refuse the request nor log a raw request.
					}
				}
			}
			if (!session) return sent;
			return session.wrapResponse(await sent);
		};
		if (direct.preconnect) fetch.preconnect = direct.preconnect;
		fetch[TRANSPORT_FETCH] = (check, observer) => {
			const added = observer && !observers.includes(observer) ? [...observers, observer] : observers;
			if (!check && added === observers) return fetch;
			return build(check ? [...checks, check] : checks, added, credential);
		};
		fetch[CREDENTIAL_FETCH] = () =>
			credential || (checks.length === 0 && observers.length === 0 && !policy) ? fetch : build([], [], true);
		fetch[FETCH_POLICY] = credential ? null : (policy ?? null);
		return fetch;
	};
	return build(beforeDispatch ? [beforeDispatch] : [], onWireRequest ? [onWireRequest] : [], false);
}

/** A fetch under `policy` that refuses each request it gets: `what` is a transport the dispatcher does not own. */
function refusingFetch(policy: SendPolicy, what: string): TransportFetch {
	const fetch: TransportFetch = () => {
		try {
			return policy.refuse(new UnownedTransportError(what));
		} catch (error) {
			return Promise.reject(error);
		}
	};
	fetch[FETCH_POLICY] = policy;
	return fetch;
}

/**
 * The fetch a guarded request sends through where no model transport applies (a configured summary endpoint, a direct
 * compaction request): it asks `policy.admit()` as the last synchronous step before it calls the global `fetch`, and
 * follows no redirect. `given`, a fetch built with `policy`, is returned as it is; any other `given` is the caller's
 * own transport, and each request through it is refused with an {@link UnownedTransportError}.
 */
export function ownedFetch(policy: SendPolicy, given?: FetchImpl): FetchImpl {
	if (given) return fetchOwnedBy(given, policy) ? given : refusingFetch(policy, "a caller-supplied fetch");
	const fetch: TransportFetch = (input, init) => {
		try {
			(init?.signal ?? (input instanceof Request ? input.signal : undefined))?.throwIfAborted();
			policy.admit();
		} catch (error) {
			return Promise.reject(error);
		}
		return globalThis.fetch(input, { ...init, redirect: "manual" });
	};
	fetch[FETCH_POLICY] = policy;
	return fetch;
}

/**
 * `wrapper` as a fetch built with the send policy `inner` was built with, for a wrapper that sends each request only by
 * calling `inner` (a dispatch hold, a CA option, a request signer): `inner`'s check then stays the last step before the
 * send, and a guarded entry takes the wrapper as its own transport. An `inner` built with no policy, or none, leaves
 * `wrapper` as it is.
 */
export function keepFetchPolicy(wrapper: FetchImpl, inner: FetchImpl | undefined): FetchImpl {
	const policy = (inner as TransportFetch | undefined)?.[FETCH_POLICY];
	if (!policy || wrapper === inner) return wrapper;
	const kept: TransportFetch = (input, init) => wrapper(input, init);
	kept[FETCH_POLICY] = policy;
	return kept;
}

/**
 * `fetchImpl` for traffic that carries no history (a token lookup, a credential refresh, a read of a sent request's
 * diagnostic metadata): a fetch {@link transportFetch} built, without its checks and wire observers, so a check that
 * refuses inference requests neither refuses nor counts it. Under a send policy it asks the policy's pause-only
 * credential check ({@link SendPolicy.admitCredential}), never its refusal of the operation. It keeps the build's
 * hold, proxy, CA and request recording, and the caller's signal. Any other fetch is returned as it is.
 */
export function credentialFetch(fetchImpl: FetchImpl): FetchImpl;
export function credentialFetch(fetchImpl: FetchImpl | undefined): FetchImpl | undefined;
export function credentialFetch(fetchImpl: FetchImpl | undefined): FetchImpl | undefined {
	return (fetchImpl as TransportFetch | undefined)?.[CREDENTIAL_FETCH]?.() ?? fetchImpl;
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
 * Options-bag form of {@link transportFetch}, with `beforeHttpAttempt` as its `beforeDispatch` and the request's
 * `beforeDispatch` as its `hold`, so a provider's own retries wait on it too, and `policy`, a guarded request's send
 * policy, passed on as it is; returns `options` untouched when its fetch is already built and it adds no check. The returned options carry the check in their built fetch only, so a
 * later pass over them (a provider entry point re-entering another) adds it no second time. They keep
 * `onWireRequest`, which a WebSocket transport reads too: the built fetch already has it, so a later pass adds it no
 * second time either.
 */
export function withTransportFetch<
	T extends {
		fetch?: FetchImpl;
		deltaTunnel?: boolean;
		sessionId?: string;
		beforeDispatch?: () => void | Promise<void>;
		beforeHttpAttempt?: () => void;
		onWireRequest?: WireRequestObserver;
	},
>(model: Model<Api>, options: T, policy?: SendPolicy): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		options.beforeHttpAttempt,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
		options.beforeDispatch,
		options.onWireRequest,
		policy,
	);
	if (fetch === options.fetch) return options;
	return { ...options, fetch, beforeHttpAttempt: undefined };
}
