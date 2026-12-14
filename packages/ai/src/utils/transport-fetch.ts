import { credentialHeaderValues as markedHeaderValues } from "@oh-my-pi/pi-catalog/discovery/key-source";
import {
	attachSendCredential,
	bindSendCredential,
	type CredentialPatch,
	type CredentialPatchBuilder,
	hasPreparationList,
	logger,
	markFinalStep,
	resolveExtraCa,
	runPreparationList,
	type SendCredentialSource,
	unboundFetch,
	withExtraCaInit,
} from "@oh-my-pi/pi-utils";
import { coworkFetch } from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import type { Api, FetchImpl, Model } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import {
	createFetchRequestDebugSession,
	createRequestDebugSession,
	isRequestDebugEnabled,
	type RequestDebugPayload,
	type RequestDebugSession,
	snapshotFetchRequest,
} from "./request-debug";

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: true };

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * per-provider proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
 *
 * A request whose init carries a credential preparation list (pi-utils
 * `send-credential`) is the final preparation of a call's send: the list runs
 * first, the settings above apply to the prepared request, its debug dump is
 * snapshotted, and the synchronous send step decides whether it goes out or
 * runs the list again because another send of the call went out first. Its
 * dump is written once the send started; an overtaken round writes none.
 *
 * `beforeDispatch` runs for every HTTP attempt, including retries, before
 * dispatch bookkeeping; a thrown refusal prevents that attempt.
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
		given ?? (model.provider === "anthropic" && model.api === "anthropic-messages" ? coworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);

	const sendBuilt = async (input: string | URL | Request, init: RequestInit | undefined): Promise<Response> => {
		beforeDispatch?.();
		if (isPost(input, init)) recordDispatchOrigin(model, input);
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl) init = withProxyInit(input, init, proxyUrl);
		if (!isRequestDebugEnabled()) return base(input, init);
		const session = await createFetchRequestDebugSession(input, init);
		return session.wrapResponse(await base(input, init));
	};

	const sendPrepared = async (input: string | URL | Request, init: RequestInit): Promise<Response> => {
		beforeDispatch?.();
		for (;;) {
			const round = await runPreparationList(input, init);
			const prepared = round.input;
			let preparedInit = withInferenceUserAgent(prepared, round.init);
			const extraCa = resolveExtraCa();
			if (extraCa) preparedInit = withExtraCaInit(preparedInit, extraCa);
			if (proxyUrl) preparedInit = withProxyInit(prepared, preparedInit, proxyUrl);
			const dump = isRequestDebugEnabled() ? await snapshotFetchRequest(prepared, preparedInit) : undefined;
			const sent = round.send(() => {
				if (isPost(prepared, preparedInit)) recordDispatchOrigin(model, prepared);
				return base(prepared, preparedInit);
			});
			if (!sent) continue;
			if (!dump) return sent;
			const session = writeRequestDump(dump);
			const response = await sent;
			return (await session)?.wrapResponse(response) ?? response;
		}
	};

	const fetch: TransportFetch = (input, init) =>
		init !== undefined && hasPreparationList(init) ? sendPrepared(input, init) : sendBuilt(input, init);
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = true;
	return markFinalStep(fetch);
}

function isPost(input: string | URL | Request, init: RequestInit | undefined): boolean {
	return (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
}

/** The request is already on the wire, so a dump that cannot be written is logged, not thrown. */
async function writeRequestDump(dump: RequestDebugPayload): Promise<RequestDebugSession | undefined> {
	try {
		return await createRequestDebugSession(dump);
	} catch (error) {
		logger.warn("PI_REQ_DEBUG request dump failed", { url: dump.url, error: String(error) });
		return undefined;
	}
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
	return bindSendCredential(unboundFetch(fetch), credential.source, callCredentialBuilder(credential, own));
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
