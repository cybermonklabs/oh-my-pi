/**
 * A call's credential, rebuilt from the call's own source at the final
 * preparation of each physical send.
 *
 * Wrappers that can send a request again only attach the call's preparation
 * entry to the request (`bindSendCredential`, `attachSendCredential`); they
 * never resolve a key. The final step (`preparedFetch`, or a transport stamped
 * with `markFinalStep`) runs the request's list after its last wait and then,
 * in one synchronous step, reads the signal, takes the source's first-send
 * claim and calls the send (`PreparedRound.send`). The first physical send of
 * a call carries the fields the call built; every later one resolves.
 *
 * Under the S rule ({@link resolveHeldFirstSend}) a first send that a hold
 * barrier delayed resolves as well. Each park of a barrier is a delayed mark
 * on the source; each resolution records the marks it followed, and a mark
 * that followed the key a round would use makes that round resolve.
 */
import { overlayHeaders } from "./header-overlay";
import type { FetchImpl } from "./tls-fetch";

/**
 * The credential fields a provider's builder derives from a raw key, applied
 * to a request by name. `query` sets or removes a query parameter the build
 * owns. `input` is set only by a key that selects the origin or base path, and
 * holds that origin and base path; the request keeps its path below the base,
 * its query and its fragment. `body` replaces the request body.
 */
export interface CredentialPatch {
	headers?: { set?: Record<string, string>; remove?: readonly string[] };
	query?: { set?: Record<string, string>; remove?: readonly string[] };
	input?: string | URL;
	body?: RequestInit["body"];
}

/** Builds a call's credential patch from a raw key; a derived builder (a token minted from a PAT) is async. */
export type CredentialPatchBuilder = (apiKey: string) => CredentialPatch | Promise<CredentialPatch>;

/**
 * Reads the call's key again: structurally pi-ai's `ApiKeyReread`, which utils
 * cannot import. `null` detaches the read from every signal; `undefined`
 * leaves the reread its own.
 */
export type SendCredentialReread = (signal?: AbortSignal | null) => Promise<{ apiKey: string }>;

export interface SendCredentialSourceOptions {
	/** The key the call was admitted with, from which it built its first request. */
	admitted: string;
	/** `undefined` for a key that cannot be read again, which gets no source. */
	reread: SendCredentialReread | undefined;
	/** The call's signal, for a resolution whose request carries none. */
	signal?: AbortSignal;
	/** A hold parked the call before it built its request (the provider-dispatch chokepoint): its first delayed mark. */
	delayed?: boolean;
}

interface SourceState {
	readonly reread: SendCredentialReread;
	readonly signal: AbortSignal | undefined;
	/** The key the source owns now: the admitted key until a resolution replaces it. */
	key: string;
	/** How many delayed marks came before the resolution of {@link key} started; 0 for the admitted key. */
	keyMarks: number;
	/** Whether {@link key} is a derived step's early resolution for the call's pending first send. */
	early: boolean;
	/** How many times a hold barrier parked a request of the call: the mark sequence. */
	marks: number;
	/** The call's stack is under the S rule: a first send that a hold delayed resolves its key. */
	heldFirstSendResolves: boolean;
	/** The first-send claim. Once taken it stays taken, even when that send fails or is aborted in flight. */
	claimed: boolean;
	/** A derived step's early resolution in flight, which another derived step joins. */
	resolving: Promise<string> | undefined;
}

let stateOf: (source: SendCredentialSource) => SourceState;

/** One call's credential source: its admitted key, its reread, its first-send claim and its delayed marks. */
class SendCredentialSource {
	readonly admitted: string;
	#state: SourceState;

	constructor(admitted: string, reread: SendCredentialReread, signal: AbortSignal | undefined, delayed: boolean) {
		this.admitted = admitted;
		this.#state = {
			reread,
			signal,
			key: admitted,
			keyMarks: 0,
			early: false,
			marks: delayed ? 1 : 0,
			heldFirstSendResolves: false,
			claimed: false,
			resolving: undefined,
		};
	}

	static {
		stateOf = source => source.#state;
	}
}

interface CredentialBinding {
	readonly source: SendCredentialSource;
	readonly build: CredentialPatchBuilder;
	/** The admitted key's patch, built once, when a resolution first needs the names it owned. */
	asBuilt?: Promise<CredentialPatch>;
}

interface PreparationEntry {
	readonly binding: CredentialBinding;
	/** Rounds this request's entry has run. */
	rounds: number;
}

/** The key one round chose for a source, with the mark sequence it followed. */
interface RoundKey {
	key: string;
	marks: number;
	/** The key came from a resolution: the round needs no claim, and a failure of its preparation is marked. */
	resolved: boolean;
}

type RoundKeys = Map<SendCredentialSource, RoundKey>;

const PREPARATION_LIST = Symbol("omp.sendCredential.list");
const MARK_CARRIER = Symbol("omp.sendCredential.markCarrier");
const ROUND_KEYS = Symbol("omp.sendCredential.roundKeys");
const FINAL_STEP = Symbol("omp.sendCredential.finalStep");
const BOUND_OVER = Symbol("omp.sendCredential.boundOver");
const BINDING = Symbol("omp.sendCredential.binding");

type ListedInit = RequestInit & {
	[PREPARATION_LIST]?: readonly PreparationEntry[];
	[MARK_CARRIER]?: SendCredentialSource;
	[ROUND_KEYS]?: RoundKeys;
};
type StampedFetch = FetchImpl & { [FINAL_STEP]?: true; [BOUND_OVER]?: FetchImpl; [BINDING]?: CredentialBinding };

/** The call's source, or `undefined` when its key cannot be read again: then nothing new runs. */
export function createSendCredentialSource(options: SendCredentialSourceOptions): SendCredentialSource | undefined {
	return options.reread
		? new SendCredentialSource(options.admitted, options.reread, options.signal, options.delayed === true)
		: undefined;
}

/**
 * Put `source`'s call under the S rule: one of the original stacks (Devin chat,
 * GitLab Duo, Codex SSE, the V2 Codex-transport compaction branch) whose first
 * send, when a hold delayed it, resolves its key after that hold instead of
 * carrying the fields the call built. Call it before the call's first derived
 * step or send. Without it a delayed mark changes no first send.
 */
export function resolveHeldFirstSend(source: SendCredentialSource | undefined): void {
	if (source) stateOf(source).heldFirstSendResolves = true;
}

/** Record that a hold barrier parked a request of `source`'s call: the next mark of its sequence. */
export function markSendDelayed(source: SendCredentialSource): void {
	stateOf(source).marks++;
}

/**
 * Whether a hold barrier observes its delay for this request: it carries a
 * preparation entry or a derived step's mark carrier ({@link unboundFetch}).
 */
export function observesSendDelay(init: RequestInit | undefined): boolean {
	return hasPreparationList(init) || (init as ListedInit | undefined)?.[MARK_CARRIER] !== undefined;
}

/** A barrier parked this request: mark each source it carries, from an entry or from the mark carrier, once. */
export function markRequestDelayed(init: RequestInit | undefined): void {
	const listed = init as ListedInit | undefined;
	const sources = new Set<SendCredentialSource>();
	for (const entry of listed?.[PREPARATION_LIST] ?? []) sources.add(entry.binding.source);
	const carried = listed?.[MARK_CARRIER];
	if (carried) sources.add(carried);
	for (const source of sources) markSendDelayed(source);
}

/**
 * Append the call's preparation entry to a request's init. Returns `init`
 * itself without a source. The admitted key's patch is built at most once,
 * without a resolution.
 */
export function attachSendCredential(
	init: RequestInit,
	source: SendCredentialSource | undefined,
	build: CredentialPatchBuilder,
): RequestInit;
export function attachSendCredential(
	init: RequestInit | undefined,
	source: SendCredentialSource | undefined,
	build: CredentialPatchBuilder,
): RequestInit | undefined;
export function attachSendCredential(
	init: RequestInit | undefined,
	source: SendCredentialSource | undefined,
	build: CredentialPatchBuilder,
): RequestInit | undefined {
	return source ? attachEntry(init, { source, build }) : init;
}

/** A new init with one more entry: the caller's init can be sent again, and must not grow a second entry. */
function attachEntry(init: RequestInit | undefined, binding: CredentialBinding): ListedInit {
	const list = (init as ListedInit | undefined)?.[PREPARATION_LIST] ?? [];
	return { ...init, [PREPARATION_LIST]: [...list, { binding, rounds: 0 }] };
}

/**
 * The fetch form of {@link attachSendCredential}: each request it forwards
 * gets the call's entry, and it awaits nothing. Returns `fetch` itself without
 * a source. A fetch that no final step stamped is wrapped in
 * {@link preparedFetch} first, so no entry reaches a raw fetch unrun. The
 * result carries every symbol stamp and the `preconnect` of the fetch below it.
 */
export function bindSendCredential(
	fetch: FetchImpl,
	source: SendCredentialSource | undefined,
	build: CredentialPatchBuilder,
): FetchImpl {
	return source ? bindWith(fetch, { source, build }) : fetch;
}

/** {@link bindSendCredential} over the fetch below every binding `fetch` carries, so its requests carry this entry alone. */
export function rebindSendCredential(
	fetch: FetchImpl,
	source: SendCredentialSource | undefined,
	build: CredentialPatchBuilder,
): FetchImpl {
	return source ? bindWith(belowBindings(fetch), { source, build }) : fetch;
}

function bindWith(fetch: FetchImpl, binding: CredentialBinding): FetchImpl {
	const below = preparedFetch(fetch);
	const bound: StampedFetch = (input, init) => below(input, attachEntry(init, binding));
	copyStamps(below, bound);
	bound[BOUND_OVER] = fetch;
	bound[BINDING] = binding;
	return bound;
}

function copyStamps(from: FetchImpl, to: FetchImpl): void {
	for (const stamp of Object.getOwnPropertySymbols(from)) {
		Object.defineProperty(to, stamp, Object.getOwnPropertyDescriptor(from, stamp)!);
	}
	if (from.preconnect) to.preconnect = from.preconnect;
}

function belowBindings(fetch: FetchImpl): FetchImpl {
	let current: StampedFetch = fetch;
	for (;;) {
		const below = current[BOUND_OVER];
		if (!below) return current;
		current = below;
	}
}

/**
 * `apply` (a helper that rebuilds a transport, such as one without its holds)
 * on the fetch below `fetch`'s bindings, with each binding put back over the
 * result; `apply(fetch)` for an unbound fetch, and `fetch` itself when `apply`
 * returns what it was given. So a helper that caches what it builds on a
 * transport's stamp caches only unbound transports, and the call's binding
 * stays on the result.
 */
export function underSendCredential(fetch: FetchImpl, apply: (below: FetchImpl) => FetchImpl): FetchImpl {
	const { [BOUND_OVER]: below, [BINDING]: binding } = fetch as StampedFetch;
	if (!below || !binding) return apply(fetch);
	const applied = underSendCredential(below, apply);
	return applied === below ? fetch : bindWith(applied, binding);
}

/**
 * The fetch below every binding of `fetch` (`fetch` itself when unbound). A
 * derived step, which sends a prerequisite of the call's model send, uses it
 * so its request carries no entry and takes no claim. Over a bound fetch, each
 * request carries the call's source under a mark carrier instead, which a
 * hold barrier that parks it reads to mark the source ({@link markRequestDelayed});
 * the wrapper carries the stamps and the `preconnect` of the fetch below.
 */
export function unboundFetch(fetch: FetchImpl): FetchImpl {
	const binding = (fetch as StampedFetch)[BINDING];
	if (!binding) return fetch;
	const below = belowBindings(fetch);
	const { source } = binding;
	const derived: FetchImpl = (input, init) => {
		const carried: ListedInit = { ...init, [MARK_CARRIER]: source };
		return below(input, carried);
	};
	copyStamps(below, derived);
	return derived;
}

/**
 * Stamp `fetch` as a final step that runs a request's list itself, so a
 * binding over it only attaches.
 */
export function markFinalStep<F extends FetchImpl>(fetch: F): F {
	(fetch as StampedFetch)[FINAL_STEP] = true;
	return fetch;
}

/**
 * The final step for a send with no transport. A request with no list is
 * `fetch(input, init)` with the same arguments. A request with a list has it
 * run, then the send step, and goes round again when it was overtaken; `fetch`
 * gets the prepared request without the list. Returns a final step unchanged.
 */
export function preparedFetch(fetch: FetchImpl): FetchImpl {
	if ((fetch as StampedFetch)[FINAL_STEP]) return fetch;
	const prepared: FetchImpl = (input, init) =>
		init !== undefined && hasPreparationList(init) ? sendPrepared(input, init, fetch) : fetch(input, init);
	if (fetch.preconnect) prepared.preconnect = fetch.preconnect;
	return markFinalStep(prepared);
}

/**
 * The final step for a physical send that is not a fetch, such as a WebSocket
 * handshake or an HTTP/2 request: the same steps as {@link preparedFetch},
 * with `start` in place of the fetch. A request with no list is
 * `start(input, init)` with the same arguments, called at once. A request with
 * a list has it run; then one synchronous step reads the signal, takes the
 * claim and calls `start` with the prepared request (`init` without the list),
 * or goes round again when the round was overtaken. Resolves to what `start`
 * returned.
 */
export async function sendPrepared<T>(
	input: string | URL | Request,
	init: RequestInit,
	start: (input: string | URL | Request, init: RequestInit) => T,
): Promise<Awaited<T>> {
	if (!hasPreparationList(init)) return await start(input, init);
	for (;;) {
		const started = startRound(await runPreparationList(input, init), start);
		if (started) return await started.value;
	}
}

/** Whether a request carries preparation entries, which only a final step may send. */
export function hasPreparationList(init: RequestInit | undefined): boolean {
	return ((init as ListedInit | undefined)?.[PREPARATION_LIST]?.length ?? 0) > 0;
}

/**
 * Run a request's list once, on its original `input` and `init`: each entry
 * leaves the request as built or resolves its source and patches the request.
 * The final step calls {@link PreparedRound.send} on the result after its own
 * remaining work; running the list again for an overtaken round resolves.
 * The prepared init carries the keys the round chose, for
 * {@link keyAfterCountedHolds} in a preparation that follows the list.
 */
export async function runPreparationList(input: string | URL | Request, init: RequestInit): Promise<PreparedRound> {
	const draft = new RequestDraft(input, init);
	const keys: RoundKeys = new Map();
	for (const entry of (init as ListedInit)[PREPARATION_LIST] ?? []) {
		const { source } = entry.binding;
		const chosen = keys.get(source);
		if (chosen) {
			entry.rounds++;
			if (chosen.resolved) await applyKey(entry.binding, draft, () => chosen);
			continue;
		}
		const state = stateOf(source);
		switch (preparationMode(entry)) {
			case "resolve":
				keys.set(
					source,
					await applyKey(entry.binding, draft, () => resolveKey(source, init.signal ?? state.signal)),
				);
				break;
			case "early":
				keys.set(
					source,
					await applyKey(entry.binding, draft, () => ({ key: state.key, marks: state.keyMarks, resolved: true })),
				);
				break;
			case "asBuilt":
				keys.set(source, { key: source.admitted, marks: state.marks, resolved: false });
				break;
		}
	}
	const prepared: ListedInit = draft.init;
	prepared[ROUND_KEYS] = keys;
	return new PreparedRound(draft.input(), prepared, keys);
}

/**
 * How an entry prepares its request this round. Only the first round of a
 * request before any physical send of the call may go as built, and only if
 * that request then takes the claim: a later send must not carry the as-built
 * credential (1), and a repeated round is one whose as-built try was
 * overtaken or held back by a closed gate (2). Under the S rule a first send
 * resolves after a delayed mark that followed the source's key (4); with no
 * such mark it uses a derived step's early resolution for it (3). Otherwise
 * it goes as built (5).
 */
function preparationMode(entry: PreparationEntry): "resolve" | "early" | "asBuilt" {
	const repeated = entry.rounds++ > 0;
	const state = stateOf(entry.binding.source);
	if (repeated || state.claimed) return "resolve";
	if (!state.heldFirstSendResolves) return "asBuilt";
	if (state.marks > state.keyMarks) return "resolve";
	return state.early ? "early" : "asBuilt";
}

/** Read the source's key again, and record it with the marks that came before the read began. */
async function resolveKey(source: SendCredentialSource, signal: AbortSignal | null | undefined): Promise<RoundKey> {
	const state = stateOf(source);
	const marks = state.marks;
	try {
		const { apiKey } = await state.reread(signal);
		if (marks >= state.keyMarks) {
			state.key = apiKey;
			state.keyMarks = marks;
			state.early = false;
		}
		return { key: apiKey, marks, resolved: true };
	} catch (error) {
		throw signal?.aborted ? error : markCredentialFailure(error, source);
	}
}

/**
 * Patch `draft` with `binding`'s build from the key `choose` gives. The
 * admitted key's patch, whose names a new build may no longer own, is built
 * first: it is the call's own build, so its failure is not marked.
 */
async function applyKey(
	binding: CredentialBinding,
	draft: RequestDraft,
	choose: () => RoundKey | Promise<RoundKey>,
): Promise<RoundKey> {
	binding.asBuilt ??= (async () => binding.build(binding.source.admitted))();
	const asBuilt = await binding.asBuilt;
	const chosen = await choose();
	try {
		draft.apply(await binding.build(chosen.key), asBuilt);
	} catch (error) {
		throw markCredentialFailure(error, binding.source);
	}
	return chosen;
}

/** A request as one round's entries patch it. */
class RequestDraft {
	/** A copy of the original init without the list, so nothing below runs it again. */
	readonly init: RequestInit;
	#input: string | URL | Request;
	#url: string | undefined;

	constructor(input: string | URL | Request, init: RequestInit) {
		this.#input = input;
		const copy: ListedInit = { ...init };
		delete copy[PREPARATION_LIST];
		this.init = copy;
	}

	/** Apply `patch` by name, removing the names the admitted key's patch owned and `patch` does not. */
	apply(patch: CredentialPatch, asBuilt: CredentialPatch): void {
		if (patch.input !== undefined) this.#url = rebaseUrl(this.#currentUrl(), asBuilt.input, patch.input);
		const removedQuery = ownedNoLonger(patch.query?.remove, asBuilt.query?.set, patch.query?.set, name => name);
		if (patch.query?.set || removedQuery.length > 0) {
			this.#url = patchQuery(this.#currentUrl(), patch.query?.set ?? {}, removedQuery);
		}
		const removedHeaders = ownedNoLonger(patch.headers?.remove, asBuilt.headers?.set, patch.headers?.set, name =>
			name.toLowerCase(),
		);
		if (patch.headers?.set || removedHeaders.length > 0) {
			const effective = this.init.headers ?? (this.#input instanceof Request ? this.#input.headers : undefined);
			this.init.headers = overlayHeaders(effective, patch.headers?.set, removedHeaders);
		}
		if (patch.body !== undefined) this.init.body = patch.body;
	}

	/** The prepared input: a string for a moved string or `URL`, and for a moved `Request` a copy at the new URL. */
	input(): string | URL | Request {
		if (this.#url === undefined) return this.#input;
		return this.#input instanceof Request ? new Request(this.#url, this.#input) : this.#url;
	}

	#currentUrl(): string {
		return this.#url ?? (this.#input instanceof Request ? this.#input.url : String(this.#input));
	}
}

function ownedNoLonger(
	remove: readonly string[] = [],
	owned: Record<string, string> = {},
	next: Record<string, string> = {},
	fold: (name: string) => string,
): string[] {
	const kept = new Set(Object.keys(next).map(fold));
	return [...remove, ...Object.keys(owned).filter(name => !kept.has(fold(name)))];
}

/**
 * Move `url` from the as-built origin and base path to `to`. With no as-built
 * input the base is the URL's origin; a URL outside the as-built base is not
 * the build's to move and stays.
 */
function rebaseUrl(url: string, from: string | URL | undefined, to: string | URL): string {
	const current = new URL(url);
	let path = current.pathname;
	if (from !== undefined) {
		const base = new URL(from);
		const basePath = base.pathname.replace(/\/+$/, "");
		if (base.origin !== current.origin || !(path === basePath || path.startsWith(`${basePath}/`))) return url;
		path = path.slice(basePath.length);
	}
	const target = new URL(to);
	return `${target.origin}${target.pathname.replace(/\/+$/, "")}${path}${current.search}${current.hash}`;
}

/** Edits the raw query, so every other parameter keeps its bytes; `URLSearchParams` would re-encode them. */
function patchQuery(url: string, set: Record<string, string>, remove: readonly string[]): string {
	const parsed = new URL(url);
	const pending = new Map(Object.entries(set));
	const dropped = new Set([...remove, ...pending.keys()]);
	const parts: string[] = [];
	for (const part of parsed.search.slice(1).split("&")) {
		if (part === "") continue;
		const name = queryName(part);
		const value = pending.get(name);
		if (value !== undefined) {
			parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
			pending.delete(name);
		} else if (!dropped.has(name)) {
			parts.push(part);
		}
	}
	for (const [name, value] of pending) parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
	parsed.search = parts.join("&");
	return parsed.href;
}

function queryName(part: string): string {
	const raw = part.split("=", 1)[0].replaceAll("+", " ");
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

let startRound: <T>(
	round: PreparedRound,
	start: (input: string | URL | Request, init: RequestInit) => T,
) => { readonly value: T } | undefined;

/**
 * One run of a request's list: the prepared request, and the key the round
 * chose for each source, with whether it came from a resolution.
 */
class PreparedRound {
	readonly input: string | URL | Request;
	/** The prepared init, without the list. */
	readonly init: RequestInit;
	#keys: RoundKeys;

	constructor(input: string | URL | Request, init: RequestInit, keys: RoundKeys) {
		this.input = input;
		this.init = init;
		this.#keys = keys;
	}

	/** The key this round's request carries for `source`: its resolution, or the admitted key when as built. */
	keyOf(source: SendCredentialSource): string | undefined {
		return this.#keys.get(source)?.key;
	}

	/**
	 * Whether another send of the call took the claim this round's as-built
	 * entries need: the round must not send, and the list runs again.
	 */
	get overtaken(): boolean {
		for (const [source, round] of this.#keys) if (!round.resolved && stateOf(source).claimed) return true;
		return false;
	}

	/**
	 * Take the claim of every source of the round and call `start` with
	 * `input` and `init`, the request a preparation after the list made of
	 * {@link PreparedRound.input} and {@link PreparedRound.init}. Call it in the
	 * synchronous step of the send, after the signal and every guard were read
	 * and {@link overtaken} read false, with nothing awaited since.
	 */
	start<T>(
		start: (input: string | URL | Request, init: RequestInit) => T,
		input: string | URL | Request,
		init: RequestInit,
	): T {
		for (const source of this.#keys.keys()) stateOf(source).claimed = true;
		return start(input, withoutRoundKeys(init));
	}

	/**
	 * `error`, thrown by a preparation after the list, marked as a credential
	 * failure when the round used a resolved key; an as-built round's failure
	 * is returned as it is.
	 */
	markFailure(error: unknown): unknown {
		for (const [source, round] of this.#keys) if (round.resolved) return markCredentialFailure(error, source);
		return error;
	}

	/**
	 * The send step, synchronous so that of two requests the one whose send
	 * starts first holds the claim: the caller awaits nothing between this and
	 * the base call it makes. It reads the request's signal first (an aborted
	 * request throws its abort and takes no claim), takes the claim of every
	 * source of the round, and calls `base` with the prepared request. A round
	 * with an as-built entry whose claim another send already took was
	 * overtaken: it sends nothing and returns `undefined`, and the caller runs
	 * the list again.
	 */
	send(base: (input: string | URL | Request, init: RequestInit) => Promise<Response>): Promise<Response> | undefined {
		return startRound(this, base)?.value;
	}

	static {
		startRound = (round, start) => {
			const signal =
				round.init.signal !== undefined
					? round.init.signal
					: round.input instanceof Request
						? round.input.signal
						: undefined;
			signal?.throwIfAborted();
			if (round.overtaken) return undefined;
			return { value: round.start(start, round.input, round.init) };
		};
	}
}

export type { PreparedRound, SendCredentialSource };

function withoutRoundKeys(init: RequestInit): RequestInit {
	const prepared: ListedInit = init;
	if (prepared[ROUND_KEYS] === undefined) return init;
	const copy: ListedInit = { ...prepared };
	delete copy[ROUND_KEYS];
	return copy;
}

/**
 * The key a derived step (a token exchange, a JWT) sends for the call's model
 * send; `undefined` without a source, so the caller keeps its own key. It runs
 * no age check of its own: it is the source's current key, the admitted key
 * until a round resolves, then the newest resolution's key. Under the S rule,
 * before the call's first physical send and after a delayed mark that
 * followed that key, it resolves the pending first send's key early, under
 * the source's signal, and that send's round uses this resolution unless
 * another mark follows it.
 */
export async function currentSendCredential(source: SendCredentialSource | undefined): Promise<string | undefined> {
	if (!source) return undefined;
	const state = stateOf(source);
	if (!state.heldFirstSendResolves || state.claimed || state.marks <= state.keyMarks) return state.key;
	state.resolving ??= (async () => {
		try {
			const { key } = await resolveKey(source, state.signal);
			if (state.key === key) state.early = true;
			return key;
		} finally {
			state.resolving = undefined;
		}
	})();
	return await state.resolving;
}

/**
 * The key `init`'s round chose, for a preparation after the list that derives
 * a credential from it (a token minted from the round's PAT) and waits at no
 * hold of its own: no resolution, whatever marks followed. `undefined` when
 * the init carries no round.
 */
export function roundKeyOf(init: RequestInit): string | undefined {
	return (init as ListedInit)[ROUND_KEYS]?.values().next().value?.key;
}

/**
 * For a preparation after the list that waits at a counted hold inside its
 * own work (Devin's chat authorizer around AssignModel): the key of `init`'s
 * round, resolved once more, under the request's signal, when the source
 * carries a mark newer than that key, and then recorded as the round's key so
 * what the preparation builds after it comes from that resolution. A failure
 * of the preparation after a resolution here is marked. `undefined` when the
 * init carries no round, so the preparation keeps its own key.
 */
export async function keyAfterCountedHolds(init: RequestInit): Promise<string | undefined> {
	const keys = (init as ListedInit)[ROUND_KEYS];
	const first = keys?.entries().next();
	if (!first || first.done) return undefined;
	const [source, round] = first.value;
	const state = stateOf(source);
	if (state.marks > round.marks) {
		const { key, marks } = await resolveKey(source, init.signal ?? state.signal);
		round.key = key;
		round.marks = marks;
		round.resolved = true;
	}
	return round.key;
}

const CREDENTIAL_FAILURE = "credentialPreparationFailure";

export interface CredentialFailureMark {
	/** Whether the source's first-send claim was taken: a physical send of the call already went out. */
	readonly sendWentOut: boolean;
}

/**
 * Mark `error` as a failure to prepare the call's credential, which no
 * provider-layer catch may resend, reopen, replay, replace with a fallback
 * send or swallow. The mark is a non-enumerable, string-keyed own property, so
 * the error keeps its class and message, and a thread hop, which restores
 * non-enumerable string keys and drops symbol keys, keeps it. An abort is
 * returned unmarked; a value that cannot hold a property is wrapped in an
 * `Error` whose cause it is. Returns the error to throw.
 */
export function markCredentialFailure(error: unknown, source: SendCredentialSource): unknown {
	if (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError") return error;
	const marked =
		typeof error === "object" && error !== null && Object.isExtensible(error)
			? error
			: new Error(String(error), { cause: error });
	if (!Object.hasOwn(marked, CREDENTIAL_FAILURE)) {
		const mark: CredentialFailureMark = { sendWentOut: stateOf(source).claimed };
		Object.defineProperty(marked, CREDENTIAL_FAILURE, {
			value: mark,
			enumerable: false,
			configurable: true,
			writable: true,
		});
	}
	return marked;
}

/** The mark on `error` or on a link of its `cause` chain. */
export function readCredentialFailure(error: unknown): CredentialFailureMark | undefined {
	const seen = new Set<object>();
	for (
		let link = error;
		typeof link === "object" && link !== null && !seen.has(link);
		link = Reflect.get(link, "cause")
	) {
		seen.add(link);
		const mark: unknown = Object.getOwnPropertyDescriptor(link, CREDENTIAL_FAILURE)?.value;
		if (typeof mark === "object" && mark !== null && "sendWentOut" in mark && typeof mark.sendWentOut === "boolean") {
			return { sendWentOut: mark.sendWentOut };
		}
	}
	return undefined;
}

/** Whether `error` or a link of its `cause` chain carries the credential preparation failure mark. */
export function isCredentialFailure(error: unknown): boolean {
	return readCredentialFailure(error) !== undefined;
}
