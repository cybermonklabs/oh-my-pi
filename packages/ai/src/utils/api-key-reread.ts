/**
 * Late reads of a bearer whose source ages it: a `!command` config key with an
 * output age limit (`apiKeyMaxAgeSeconds` in coding-agent's `models.yml`), whose
 * resolution carries `ResolvedApiKey.reread`.
 *
 * The auth-retry drivers (`withAuth`, `streamSimple`'s resolver driver) run
 * each attempt inside {@link runWithApiKeyReread}. Code between the key read
 * and the send that can take time (header resolution, a provider in-flight
 * slot, a provider's own retry wait) calls {@link rereadApiKey} right before it
 * sends, so the request carries a key read then rather than one that aged
 * while it waited. Outside such a scope every helper here is a no-op.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** One attempt's bearer and the way to read it again. */
export interface ApiKeyRereadState {
	/** The key the attempt sends now; a read that returns another key replaces it. */
	key: string;
	/** Read the bearer again from its source; `undefined` keeps {@link key}. */
	reread(signal?: AbortSignal): Promise<string | undefined>;
}

const rereadScope = new AsyncLocalStorage<ApiKeyRereadState>();
/** Keys each attempt carried before its current {@link ApiKeyRereadState.key}. */
const supersededKeys = new WeakMap<ApiKeyRereadState, Set<string>>();

/**
 * Run `fn` with `state` as the attempt's bearer for every {@link rereadApiKey}
 * it reaches, the async work it starts included. Without `state`, `fn()`.
 */
export function runWithApiKeyReread<T>(state: ApiKeyRereadState | undefined, fn: () => T): T {
	return state ? rereadScope.run(state, fn) : fn();
}

/** The bearer state of the attempt running now, when its key can be read again. */
export function currentApiKeyReread(): ApiKeyRereadState | undefined {
	return rereadScope.getStore();
}

/**
 * Read the attempt's key again right before a send. When the running attempt
 * carries `key` (its current key, or one it carried before), its source is
 * read; a new non-empty value becomes the attempt's key. Returns the key to
 * send: `key` itself outside a re-read scope or for another bearer.
 */
export async function rereadApiKey(key: string, signal?: AbortSignal): Promise<string> {
	const state = rereadScope.getStore();
	if (!state || (state.key !== key && !supersededKeys.get(state)?.has(key))) return key;
	const fresh = await state.reread(signal);
	if (fresh && fresh !== state.key) {
		const superseded = supersededKeys.get(state);
		if (superseded) superseded.add(state.key);
		else supersededKeys.set(state, new Set([state.key]));
		state.key = fresh;
	}
	return state.key;
}

/** The header shapes a request accepts: a `Headers`, an entry list or a record. */
type RequestHeaders = NonNullable<RequestInit["headers"]>;

/**
 * `headers` with each value equal to `oldKey` set to `newKey`, and each
 * `Bearer <oldKey>` to `Bearer <newKey>`, in the shape given (a `Headers`, a
 * record or an entry list). Returns `headers` itself when no value matches.
 */
function replaceApiKeyInHeaders<T extends RequestHeaders>(headers: T, oldKey: string, newKey: string): T {
	if (!oldKey || oldKey === newKey) return headers;
	let changed = false;
	const replace = (value: string): string => {
		const scheme = value.slice(0, 7);
		const next =
			value === oldKey
				? newKey
				: /^bearer $/i.test(scheme) && value.slice(7) === oldKey
					? `${scheme}${newKey}`
					: value;
		if (next !== value) changed = true;
		return next;
	};
	const source: RequestHeaders = headers;
	let next: RequestHeaders;
	if (source instanceof Headers) {
		const replaced = new Headers();
		for (const [name, value] of source) replaced.append(name, replace(value));
		next = replaced;
	} else if (Array.isArray(source)) {
		next = source.map(([name, value]) => [name, replace(value)]);
	} else {
		const replaced: Record<string, string | readonly string[]> = {};
		for (const [name, value] of Object.entries(source)) {
			replaced[name] = typeof value === "string" ? replace(value) : value.map(replace);
		}
		next = replaced;
	}
	return changed ? (next as T) : headers;
}

/**
 * `headers` with every key `state`'s attempt carried before its current one
 * replaced by the current one ({@link replaceApiKeyInHeaders}): a request built
 * before the latest {@link rereadApiKey} then sends the key it read. Returns
 * `headers` itself when none of those keys appears.
 */
export function withCurrentApiKey<T extends RequestHeaders>(state: ApiKeyRereadState, headers: T): T {
	let result = headers;
	for (const key of supersededKeys.get(state) ?? []) result = replaceApiKeyInHeaders(result, key, state.key);
	return result;
}

/**
 * `headers` once the running attempt's key is read again ({@link rereadApiKey}):
 * every earlier key of the attempt in them replaced by the key read
 * ({@link withCurrentApiKey}). For a request built before a wait it sends
 * after (a dispatch hold, a retry wait). Outside a re-read scope, `headers`.
 */
export async function rereadApiKeyInHeaders<T extends RequestHeaders>(headers: T, signal?: AbortSignal): Promise<T> {
	const state = rereadScope.getStore();
	if (!state) return headers;
	await rereadApiKey(state.key, signal);
	return withCurrentApiKey(state, headers);
}

/**
 * One HTTP send's `input` and `init` once the running attempt's key is read
 * again: {@link rereadApiKeyInHeaders} on the headers of each. Outside a
 * re-read scope, `input` and `init` as given.
 */
export async function rereadApiKeyForSend(
	input: string | URL | Request,
	init: RequestInit | undefined,
	signal?: AbortSignal | null,
): Promise<[string | URL | Request, RequestInit | undefined]> {
	const state = rereadScope.getStore();
	if (!state) return [input, init];
	await rereadApiKey(state.key, signal ?? undefined);
	const headers = init?.headers && withCurrentApiKey(state, init.headers);
	if (headers && headers !== init?.headers) init = { ...init, headers };
	if (input instanceof Request) {
		const inputHeaders = withCurrentApiKey(state, input.headers);
		if (inputHeaders !== input.headers) input = new Request(input, { headers: inputHeaders });
	}
	return [input, init];
}
