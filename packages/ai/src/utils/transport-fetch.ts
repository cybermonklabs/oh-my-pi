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
function loadCoworkFetch(): Promise<typeof CoworkFetchModule.coworkFetch> {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
	return coworkFetchPromise;
}
const lazyCoworkFetch: FetchImpl = async (input, init) => {
	const fn = await loadCoworkFetch();
	return fn(input, init);
};
import type { Api, FetchImpl, Model, WireRequestObserver } from "../types";
import { fetchConnectingWithin } from "./connect-timeout";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled, type RequestDebugSession } from "./request-debug";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
function loadTunnelFetch(): Promise<typeof TunnelFetchModule.tunnelFetch> {
	tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
	return tunnelFetchPromise;
}
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = async (input, init) => {
		if (!tunneled) tunneled = (await loadTunnelFetch())(direct, target);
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

/**
 * Stamped on a fetch already built by {@link transportFetch}: builds the same
 * transport with one more `beforeDispatch`, run after the build's own, one
 * more wire observer and one more `beforeWireDispatch`; it returns the fetch
 * itself when it adds none of them.
 */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

/** `StreamOptions.beforeWireDispatch`: `false` marks a send that only sets a request up. */
type WireDispatchCheck = (startsModelRequest?: boolean) => void;

type TransportFetch = FetchImpl & {
	[TRANSPORT_FETCH]?: (
		beforeDispatch?: () => void,
		onWireRequest?: WireRequestObserver,
		beforeWireDispatch?: WireDispatchCheck,
	) => TransportFetch;
};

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
 * encoding, so there `beforeDispatch` runs again as the last step before its
 * frames go on the socket, and before the HTTP send when the tunnel sends nothing.
 *
 * `beforeWireDispatch` runs right after `beforeDispatch` where the request's
 * bytes go out: before the HTTP send and, through the delta tunnel, only before
 * its frames or its HTTP fallback, not when the request is handed to the tunnel,
 * because it takes the model request as sent. A thrown refusal prevents that
 * send. Only a POST both let through records its dispatch origin. A GitLab Duo
 * Workflow request off the pi-native transport only sets the workflow up (its
 * model requests go over the workflow's socket): there it is called with
 * `false`, and no dispatch origin is recorded.
 *
 * `hold` runs first for every HTTP attempt, retries included: a returned promise
 * holds the attempt until it settles, and a throw or a rejection refuses it. It
 * can take as long as a process pause, so `beforeDispatch` checks after it.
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
 * the send. A later pass adds a `beforeWireDispatch` the fetch already has no
 * second time.
 *
 * `onWireRequest` sees each POST once `fetchImpl` took it, with the headers and
 * body it was given; a `fetchImpl` that throws before it returns sent nothing,
 * and the observer does not hear of it. Through the delta tunnel it sees the
 * POST once it went out: after its frames went to the socket, or once its HTTP
 * fallback took it. A request the tunnel's checks refuse, or that is aborted
 * before its frames go, is not seen, and a request the tunnel sends again is
 * seen once. A throwing observer is ignored. A later pass adds an observer the
 * fetch already has no second time.
 *
 * `connectTimeoutMs` bounds the time the default fetch takes to get a connection
 * (`StreamOptions.connectTimeoutMs`); a `fetchImpl` connects as it likes.
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
	hold?: () => void | Promise<void>,
	onWireRequest?: WireRequestObserver,
	connectTimeoutMs?: number,
	beforeWireDispatch?: WireDispatchCheck,
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const extend = given?.[TRANSPORT_FETCH];
	if (given && extend) {
		return beforeDispatch || onWireRequest || beforeWireDispatch
			? extend(beforeDispatch, onWireRequest, beforeWireDispatch)
			: given;
	}
	const direct =
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const connecting: FetchImpl =
		connectTimeoutMs === undefined
			? direct
			: direct === lazyCoworkFetch
				? (input, init) => {
						const limited: RequestInit & { connectTimeoutMs: number } = { ...init, connectTimeoutMs };
						return direct(input, limited);
					}
				: (input, init) => fetchConnectingWithin(connectTimeoutMs, direct, input, init);
	const http: FetchImpl = given ?? ((input, init) => fetchNamingLostConnection(connecting, input, init));
	// Off the pi-native transport, GitLab Duo Workflow's HTTP requests only set its workflow up.
	const gitLabSetup = model.api === "gitlab-duo-agent" && model.transport !== "pi-native";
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
		wireChecks: readonly WireDispatchCheck[],
	): TransportFetch => {
		const runChecks = (): void => {
			for (const check of checks) check();
		};
		// The last step before the request's bytes go out. A wire check takes the model request as sent, so it runs
		// only here, and only a request both checks let through records its origin.
		const admit = (input: string | URL | Request, post: boolean): void => {
			runChecks();
			for (const check of wireChecks) {
				if (gitLabSetup) check(false);
				else check();
			}
			if (post && !gitLabSetup) recordDispatchOrigin(model, input);
		};
		// Through the tunnel a request is admitted where its bytes go out: before its frames and before its HTTP
		// fallback. `observe` hears of it only once it went out: after its frames went to the socket, or once its HTTP
		// fallback took it. A send the server took nothing from goes again (a new socket, then HTTP) and is admitted
		// again, but it is the same request, so `observe` hears of it the first time it went out only.
		const tunneled = tunnel
			? (observe: () => void): FetchImpl => {
					let observed = false;
					const observeOnce = (post: boolean): void => {
						if (!post || observed) return;
						observed = true;
						observe();
					};
					return lazyTunnelFetch(
						(input, init) => {
							const signal =
								init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
							signal?.throwIfAborted();
							const post = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
							admit(input, post);
							const sent = http(input, init);
							observeOnce(post);
							return sent;
						},
						{
							...tunnel,
							beforeSend: url => admit(url, true),
							onSent: () => observeOnce(true),
						},
					);
				}
			: undefined;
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
			let session: RequestDebugSession | undefined;
			if (isRequestDebugEnabled()) {
				session = await createFetchRequestDebugSession(input, init);
				signal?.throwIfAborted();
			}
			if ((checks.length > 0 || wireChecks.length > 0) && loads.length > 0) {
				for (const load of loads) await load();
				signal?.throwIfAborted();
			}
			const notify = (): void => {
				for (const observe of observers) {
					try {
						observe("http", model, input, init?.headers, init?.body);
					} catch {
						// An observer must neither refuse the request nor log a raw request.
					}
				}
			};
			let sent: Promise<Response>;
			if (tunneled) {
				// The tunnel admits the request where its bytes go out and tells the observers once they went out; here
				// the checks refuse it before a socket opens.
				runChecks();
				sent = tunneled(notify)(input, init);
			} else {
				admit(input, post);
				sent = http(input, init);
				if (post) notify();
			}
			if (!session) return sent;
			return session.wrapResponse(await sent);
		};
		if (direct.preconnect) fetch.preconnect = direct.preconnect;
		fetch[TRANSPORT_FETCH] = (check, observer, wireCheck) => {
			const added = observer && !observers.includes(observer) ? [...observers, observer] : observers;
			const wired = wireCheck && !wireChecks.includes(wireCheck) ? [...wireChecks, wireCheck] : wireChecks;
			if (!check && added === observers && wired === wireChecks) return fetch;
			return build(check ? [...checks, check] : checks, added, wired);
		};
		return fetch;
	};
	return build(
		beforeDispatch ? [beforeDispatch] : [],
		onWireRequest ? [onWireRequest] : [],
		beforeWireDispatch ? [beforeWireDispatch] : [],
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
 * Options-bag form of {@link transportFetch}, with `beforeHttpAttempt` as its `beforeDispatch` and the request's
 * `beforeDispatch` as its `hold`, so a provider's own retries wait on it too; returns `options` untouched when its
 * fetch is already built and it adds no check. The returned options carry the check in their built fetch only, so a
 * later pass over them (a provider entry point re-entering another) adds it no second time. They keep
 * `onWireRequest`, which a WebSocket transport reads too: the built fetch already has it, so a later pass adds it no
 * second time either. They keep `beforeWireDispatch` for the same reason: the WebSocket, socket and process
 * transports call it themselves.
 */
export function withTransportFetch<
	T extends {
		fetch?: FetchImpl;
		deltaTunnel?: boolean;
		sessionId?: string;
		beforeDispatch?: () => void | Promise<void>;
		beforeHttpAttempt?: () => void;
		beforeWireDispatch?: WireDispatchCheck;
		onWireRequest?: WireRequestObserver;
		connectTimeoutMs?: number;
	},
>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		options.beforeHttpAttempt,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
		options.beforeDispatch,
		options.onWireRequest,
		options.connectTimeoutMs,
		options.beforeWireDispatch,
	);
	if (fetch === options.fetch) return options;
	return { ...options, fetch, beforeHttpAttempt: undefined };
}
