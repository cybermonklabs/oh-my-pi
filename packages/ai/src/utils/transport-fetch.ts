import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs. `lazyCoworkFetch`
// selects that route; `transportFetch` resolves the module first (`loadCoworkFetch`),
// so its last abort check and the send report come after the import.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
const loadCoworkFetch = () => (coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch));
const lazyCoworkFetch: FetchImpl = async (input, init) => (await loadCoworkFetch())(input, init);
import type { Api, FetchImpl, Model } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: true };

/** Carries, on a request's `init`, the send report of an adapter's inference request ({@link withInferenceSend}). */
const INFERENCE_SENT = Symbol("omp.inferenceSent");

type InferenceRequestInit = RequestInit & { [INFERENCE_SENT]?: () => void };

/**
 * `init` marked as an adapter's inference request: {@link transportFetch} calls `onSent` as it hands the request to the
 * underlying fetch (`StreamOptions.onRequestSent`). A request without the mark (setup, credentials, keepalive) reports
 * nothing. A wrapper between the adapter and the transport keeps the mark when it spreads `init` into the one it passes.
 */
export function withInferenceSend<T extends RequestInit>(init: T, onSent: (() => void) | undefined): T {
	return onSent ? { ...init, [INFERENCE_SENT]: onSent } : init;
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, before dispatch bookkeeping; a thrown refusal prevents that attempt.
 * A request an adapter marked as its inference request ({@link withInferenceSend})
 * reports its send after `PI_REQ_DEBUG` recording and a last abort check, as it
 * goes to `fetchImpl`.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	if (given?.[TRANSPORT_FETCH]) return given;
	const base =
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = base === lazyCoworkFetch ? "standard" : undefined;

	const fetch: TransportFetch = async (input, init) => {
		// A wrapper above the transport (body compression) can still be preparing
		// when the caller aborts; a fetch that ignores the signal would send anyway.
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		beforeDispatch?.();
		const onSent = (init as InferenceRequestInit | undefined)?.[INFERENCE_SENT];
		if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		const session = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
		// The underlying fetch first (a first Anthropic request loads it), so the abort check and the report follow it.
		const send = base === lazyCoworkFetch ? await loadCoworkFetch() : base;
		if (onSent) {
			// Every await of the preparation is done: the request goes to the fetch now, unless the caller aborted.
			signal?.throwIfAborted();
			onSent();
		}
		if (!session) return send(input, init);
		return session.wrapResponse(await send(input, init));
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = true;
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

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl }>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(model, options.fetch);
	return fetch === options.fetch ? options : { ...options, fetch };
}
