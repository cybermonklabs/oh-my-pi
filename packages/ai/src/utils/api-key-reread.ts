/**
 * Every copy of an aging key a request sends carries the key's value at the send.
 *
 * Some keys age: a `!command` config key with an output age limit
 * (`apiKeyMaxAgeSeconds` in coding-agent's `models.yml`) is good only while
 * its output is younger than the limit. The host installs, once per JS realm
 * (the main thread, each worker), an {@link ApiKeySource}: every value such a
 * source produced that the realm knows, now or before, and the source's value
 * now. One rewrite, keyed by the value and by nothing narrower (no attempt,
 * resolution or thread), then puts each source's current value in place of
 * any of its values a send carries, wherever that copy came from: a header
 * built earlier, headers frozen into a model, a copy a retry kept, a key a
 * worker got from main.
 *
 * - {@link fetchWithApiKeyReread} runs it on every send of a fetch, over the
 *   headers and the URL's search params; `transportFetch` applies it to every
 *   inference HTTP send, a provider's own retries included.
 * - {@link refreshApiKeysInHeaders} runs it over headers that go out without
 *   a fetch (a socket handshake, an HTTP/2 request), after their last wait.
 * - {@link rereadApiKey} reads a key a request builds from (a URL, a body, a
 *   derived value) after its last wait.
 *
 * With no source installed, or when a send carries no value the source knows,
 * nothing is copied, awaited or run: a send without the setting is unchanged.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { FetchImpl } from "../types";

/** Where the values of aging keys come from: installed by the host once per JS realm ({@link setApiKeySource}). */
export interface ApiKeySource {
	/**
	 * Each value of an aging source this realm knows, current or earlier,
	 * mapped to the source that produced it. A change replaces the map (it is
	 * never mutated in place); with none, nothing is rewritten.
	 */
	readonly values: ReadonlyMap<string, string>;
	/**
	 * `source`'s value now under its age rule (reuse it, run its command or
	 * join the run in flight, or ask the thread that owns it); `undefined`
	 * keeps the value sent.
	 */
	current(source: string, signal?: AbortSignal): Promise<string | undefined>;
}

let keySource: ApiKeySource | undefined;

/** Install this realm's {@link ApiKeySource}, or remove it with `undefined`. */
export function setApiKeySource(source: ApiKeySource | undefined): void {
	keySource = source;
}

/** Turns a key into the credential a provider sends for it, where the two differ; `undefined` for a key it cannot read. */
export type ApiKeyDerivation = (key: string) => string | undefined;

const derivations = new Set<ApiKeyDerivation>();

/**
 * Declare, once at module level, how a provider turns a key into the
 * credential its requests carry where that is not the key itself (a token
 * inside a JSON credential): the rewrite then also replaces the credential
 * of an earlier value with the credential of the current one.
 */
export function registerApiKeyDerivation(derive: ApiKeyDerivation): void {
	derivations.add(derive);
}

function derive(derivation: ApiKeyDerivation, key: string): string | undefined {
	try {
		return derivation(key) || undefined;
	} catch {
		return undefined;
	}
}

/** A credential derived from a known value: the value, and the derivation that gives the credential. */
interface DerivedCredential {
	value: string;
	derivation: ApiKeyDerivation;
}

/** The credentials derived from one {@link ApiKeySource.values} map, built on first need. */
let derivedIndex:
	| { values: ReadonlyMap<string, string>; derivations: number; credentials: Map<string, DerivedCredential> }
	| undefined;

function derivedCredentials(values: ReadonlyMap<string, string>): Map<string, DerivedCredential> {
	if (derivedIndex?.values === values && derivedIndex.derivations === derivations.size) {
		return derivedIndex.credentials;
	}
	const credentials = new Map<string, DerivedCredential>();
	for (const value of values.keys()) {
		for (const derivation of derivations) {
			const credential = derive(derivation, value);
			if (credential !== undefined && !values.has(credential)) credentials.set(credential, { value, derivation });
		}
	}
	derivedIndex = { values, derivations: derivations.size, credentials };
	return credentials;
}

/** A value of an aging source found in a send: its source, and the derivation when the send carries a derived credential. */
interface SourceMatch {
	source: string;
	derivation?: ApiKeyDerivation;
}

function matchValue(source: ApiKeySource, text: string): SourceMatch | undefined {
	const direct = source.values.get(text);
	if (direct !== undefined) return { source: direct };
	if (derivations.size === 0) return undefined;
	const derived = derivedCredentials(source.values).get(text);
	if (!derived) return undefined;
	const derivedSource = source.values.get(derived.value);
	return derivedSource === undefined ? undefined : { source: derivedSource, derivation: derived.derivation };
}

/** The header shapes a request accepts: a `Headers`, an entry list or a record. */
type RequestHeaders = NonNullable<RequestInit["headers"]>;

const BEARER_SCHEME = /^bearer /i;

/** Note `value` (a header value or URL param) and the token of a `Bearer` value in `found` when they are values of an aging source. */
function scanValue(source: ApiKeySource, value: string, found: Map<string, SourceMatch>): void {
	noteValue(source, value, found);
	if (BEARER_SCHEME.test(value)) noteValue(source, value.slice(7), found);
}

function noteValue(source: ApiKeySource, text: string, found: Map<string, SourceMatch>): void {
	if (found.has(text)) return;
	const match = matchValue(source, text);
	if (match) found.set(text, match);
}

function scanHeaders(source: ApiKeySource, headers: RequestHeaders, found: Map<string, SourceMatch>): void {
	if (headers instanceof Headers || Array.isArray(headers)) {
		for (const [, value] of headers) scanValue(source, value, found);
		return;
	}
	for (const value of Object.values(headers)) {
		if (typeof value === "string") scanValue(source, value, found);
		else for (const item of value) scanValue(source, item, found);
	}
}

function scanUrl(source: ApiKeySource, url: string, found: Map<string, SourceMatch>): void {
	if (!url.includes("?") || !URL.canParse(url)) return;
	for (const value of new URL(url).searchParams.values()) scanValue(source, value, found);
}

const sentKeys = new AsyncLocalStorage<Set<string>>();

/**
 * Run `fn` (one auth attempt) recording into `sent` each key the rewrite or
 * {@link rereadApiKey} put in place of another while it ran, the async work
 * it starts included: the driver then knows which keys the provider saw, so
 * it never retries a rejected key and names it as the one that failed. The
 * record only serves that bookkeeping; freshness never depends on it. Without
 * a value of an aging source in this realm, `fn()` alone.
 */
export function recordSentApiKeys<T>(sent: Set<string>, fn: () => T): T {
	return keySource && keySource.values.size > 0 ? sentKeys.run(sent, fn) : fn();
}

/**
 * Read each source of `found` once and return, for each value found, what
 * goes out in its place (only the values that change); each key put in
 * place of another is recorded for the running attempt ({@link recordSentApiKeys}).
 */
async function replacementsFor(
	source: ApiKeySource,
	found: Map<string, SourceMatch>,
	signal: AbortSignal | undefined,
): Promise<Map<string, string>> {
	const currents = new Map<string, Promise<string | undefined>>();
	for (const match of found.values()) {
		if (!currents.has(match.source)) currents.set(match.source, source.current(match.source, signal));
	}
	const replacements = new Map<string, string>();
	const sent = sentKeys.getStore();
	for (const [text, match] of found) {
		const current = await currents.get(match.source);
		if (!current) continue;
		const next = match.derivation ? derive(match.derivation, current) : current;
		if (next === undefined || next === text) continue;
		replacements.set(text, next);
		sent?.add(current);
	}
	return replacements;
}

function rewriteValue(value: string, replacements: Map<string, string>): string {
	const direct = replacements.get(value);
	if (direct !== undefined) return direct;
	if (!BEARER_SCHEME.test(value)) return value;
	const token = replacements.get(value.slice(7));
	return token === undefined ? value : `${value.slice(0, 7)}${token}`;
}

/** `headers` with each replaced value rewritten, in the shape given; `headers` itself when none changes. */
function rewriteHeaders<T extends RequestHeaders>(headers: T, replacements: Map<string, string>): T {
	if (replacements.size === 0) return headers;
	let changed = false;
	const rewrite = (value: string): string => {
		const next = rewriteValue(value, replacements);
		if (next !== value) changed = true;
		return next;
	};
	const source: RequestHeaders = headers;
	let next: RequestHeaders;
	if (source instanceof Headers) {
		const rewritten = new Headers();
		for (const [name, value] of source) rewritten.append(name, rewrite(value));
		next = rewritten;
	} else if (Array.isArray(source)) {
		next = source.map(([name, value]) => [name, rewrite(value)]);
	} else {
		const rewritten: Record<string, string | readonly string[]> = {};
		for (const [name, value] of Object.entries(source)) {
			rewritten[name] = typeof value === "string" ? rewrite(value) : value.map(rewrite);
		}
		next = rewritten;
	}
	return changed ? (next as T) : headers;
}

/** `url` with each replaced search-param value rewritten; `url` itself when none changes. */
function rewriteUrl(url: string, replacements: Map<string, string>): string {
	if (replacements.size === 0 || !url.includes("?") || !URL.canParse(url)) return url;
	const parsed = new URL(url);
	let changed = false;
	const params = new URLSearchParams();
	for (const [name, value] of parsed.searchParams) {
		const next = rewriteValue(value, replacements);
		if (next !== value) changed = true;
		params.append(name, next);
	}
	if (!changed) return url;
	parsed.search = params.toString();
	return parsed.href;
}

/**
 * Whether `key`, or a value in `headers`, is a value of an aging source this
 * realm knows: a synchronous check, so a caller awaits a read only when one
 * can change what it sends. False without a source or its values.
 */
export function carriesAgingApiKey(key: string | undefined, headers?: RequestHeaders): boolean {
	const source = keySource;
	if (!source || source.values.size === 0) return false;
	if (key !== undefined && matchValue(source, key)) return true;
	if (!headers) return false;
	const found = new Map<string, SourceMatch>();
	scanHeaders(source, headers, found);
	return found.size > 0;
}

/**
 * `key`, and every other value this realm knows of the aging source `key`
 * (or the value it was derived from) belongs to: each value a send of `key`
 * may have carried in its place. Synchronous; reads no source, runs nothing.
 * `[key]` for any other key.
 */
export function knownApiKeyValues(key: string): string[] {
	const source = keySource;
	if (!source || source.values.size === 0) return [key];
	const match = matchValue(source, key);
	if (!match) return [key];
	const values = [key];
	for (const [value, valueSource] of source.values) {
		if (valueSource === match.source && value !== key) values.push(value);
	}
	return values;
}

/**
 * The value to send for `key` now: when it is a value of an aging source (or
 * a credential derived from one), that source's current value (or the
 * credential derived from it); `key` itself otherwise. For a request built
 * from the key (a URL, a body, a derived value): call it after the last wait
 * before the send.
 */
export async function rereadApiKey(key: string, signal?: AbortSignal): Promise<string> {
	const source = keySource;
	if (!source || source.values.size === 0) return key;
	const match = matchValue(source, key);
	if (!match) return key;
	const current = await source.current(match.source, signal);
	if (!current) return key;
	const next = match.derivation ? derive(match.derivation, current) : current;
	if (next === undefined || next === key) return key;
	sentKeys.getStore()?.add(current);
	return next;
}

/**
 * `headers` with each value of an aging source, and each such value after
 * `Bearer `, replaced by its source's current value (each source read once),
 * in the shape given (a `Headers`, a record or an entry list). For headers
 * that go out without a fetch (a socket handshake, an HTTP/2 request): call
 * it after the last wait before they go out. Returns `headers` itself when
 * nothing changes.
 */
export async function refreshApiKeysInHeaders<T extends RequestHeaders>(headers: T, signal?: AbortSignal): Promise<T> {
	const source = keySource;
	if (!source || source.values.size === 0) return headers;
	const found = new Map<string, SourceMatch>();
	scanHeaders(source, headers, found);
	if (found.size === 0) return headers;
	return rewriteHeaders(headers, await replacementsFor(source, found, signal));
}

/** The send `fetch` makes once each aging value in it is replaced: the init headers, a `Request`'s own headers and its URL's search params. */
async function refreshSend(
	source: ApiKeySource,
	found: Map<string, SourceMatch>,
	input: string | URL | Request,
	init: RequestInit | undefined,
): Promise<[string | URL | Request, RequestInit | undefined]> {
	const replacements = await replacementsFor(source, found, init?.signal ?? undefined);
	if (replacements.size === 0) return [input, init];
	let sendInit = init;
	if (init?.headers) {
		const headers = rewriteHeaders(init.headers, replacements);
		if (headers !== init.headers) sendInit = { ...init, headers };
	}
	if (input instanceof Request) {
		let request = input;
		const headers = rewriteHeaders(input.headers, replacements);
		if (headers !== input.headers) request = new Request(request, { headers });
		const url = rewriteUrl(input.url, replacements);
		if (url !== input.url) request = new Request(url, request);
		return [request, sendInit];
	}
	const url = typeof input === "string" ? input : input.href;
	const sendUrl = rewriteUrl(url, replacements);
	return [sendUrl === url ? input : sendUrl, sendInit];
}

/**
 * `fetch` whose every send carries, in place of each value of an aging source
 * in its init headers, a `Request`'s own headers and its URL's search params,
 * that source's current value. For a caller that sends a key it holds, or
 * headers built earlier, after a wait: a retry loop, a transport whose later
 * requests reuse its headers, a page loop. A send that carries no such value
 * goes to `fetch` as is, in the same tick.
 */
export function fetchWithApiKeyReread(fetch: FetchImpl): FetchImpl {
	const refreshing: FetchImpl = (input, init) => {
		const source = keySource;
		if (!source || source.values.size === 0) return fetch(input, init);
		const found = new Map<string, SourceMatch>();
		if (init?.headers) scanHeaders(source, init.headers, found);
		if (input instanceof Request) {
			scanHeaders(source, input.headers, found);
			scanUrl(source, input.url, found);
		} else {
			scanUrl(source, typeof input === "string" ? input : input.href, found);
		}
		if (found.size === 0) return fetch(input, init);
		return refreshSend(source, found, input, init).then(([sendInput, sendInit]) => fetch(sendInput, sendInit));
	};
	if (fetch.preconnect) refreshing.preconnect = fetch.preconnect;
	return refreshing;
}
