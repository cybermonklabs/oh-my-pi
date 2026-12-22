/**
 * Session reducers: each reader that runs when a session opens, as a fold over the session's entries. A compaction's
 * resume record (`resume-record.ts`) stores each registered reducer's state at the compaction's cut; a resumed read
 * starts each reducer from that state and folds the entries from the cut on, and a full read folds every entry from
 * `init()`. Both run the same `step`, so both give the same answer while a read stays inside what the stored state
 * retains. A read past that bound throws {@link SessionHistoryNotLoadedError}, and the caller reads the older
 * entries; no reducer answers from a shorter history in silence.
 */
import { isRecord, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { ENTRY_PATCH_CUSTOM_TYPE } from "@oh-my-pi/pi-utils/entry-patches";
import { BLOCK_ZSTD_LEVEL } from "./block-zstd-level";
import { validatedResumeRecord } from "./resume-record-validation";
import type { ResumeRecord, SessionEntry } from "./session-entries";
import type { StoredSessionLine } from "./session-entry-ranges";
import { answerHistoryFence, SessionHistoryNotLoadedError } from "./session-history-error";
import { loadSessionReducers } from "./session-reducer-loaders";

import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "./tool-result-prunes";

/** An entry's position without a body that the reader does not use. */
export function positionOf(entry: SessionEntry): SessionEntry {
	return {
		type: "custom",
		customType: "resume-position",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
	};
}

/**
 * Reads entries of a session by id, in the order asked, each as the caller holds it; undefined for an id it does not
 * hold. A stored state that keeps an entry by its id alone reads the entry's body through it when a read needs it.
 */
export type SessionEntryReader = (ids: readonly string[]) => readonly (SessionEntry | undefined)[];

/**
 * The entries a stored state names by where they start, not by id: every entry from the one at `firstId` (file order
 * `order`, stored at `line`) to the record's cut, `count` in all, in file order, every branch's. `endId` is the cut's
 * entry, where the state holds it. `keep` is what the read keeps of each entry, given as a full read holds it (its
 * prunes and patches applied, sanitized) with its file order. `proof` is the record's proof of the stored lines from
 * `line` to the stored byte `end` where the cut's line starts: the sum of their terms (`storedLineTerm`); a read of
 * stored lines whose terms sum otherwise read lines the record did not capture.
 */
export interface SessionReducerStream {
	readonly firstId: string;
	readonly order: number;
	readonly line?: StoredSessionLine;
	readonly proof?: { readonly sum: number; readonly end: number };
	readonly count: number;
	readonly endId?: string;
	readonly keep: (entry: SessionEntry, order: number) => SessionEntry;
	/**
	 * What `keep` keeps of each entry, equal for two streams only where their `keep`s give equal entries for equal
	 * input. While the reader holds the session's writer lease, a reducer-window operation gives a stream with a key
	 * the entries it read for an earlier stream of the same descriptor and key ({@link SessionReducerWindowCache.stream});
	 * a stream without one is always read.
	 */
	readonly key?: string;
}

/**
 * Reads the entries of a {@link SessionReducerStream}, each through its `keep`; throws
 * {@link SessionHistoryNotLoadedError} where it does not hold them as the stream names them.
 */
export type SessionEntryStreamReader = (stream: SessionReducerStream) => readonly SessionEntry[];

/** A {@link SessionEntryStreamReader} of `entries`, a session's entries in file order from any one on. */
export function entriesStreamReader(entries: readonly SessionEntry[]): SessionEntryStreamReader {
	return stream => {
		const start = entries.findIndex(entry => entry.id === stream.firstId);
		const end = start + stream.count;
		if (start === -1 || end > entries.length || (stream.endId !== undefined && entries[end]?.id !== stream.endId)) {
			throw new SessionHistoryNotLoadedError(`read the entries from ${stream.firstId} to the cut`);
		}
		return entries.slice(start, end).map((entry, index) => stream.keep(entry, stream.order + index));
	};
}

/** A memory or stored-prompt operation's immutable id/range plan, captured before its first asynchronous read. */
export interface SessionReducerWindowPlan {
	readonly entries: readonly {
		readonly id: string;
		readonly line?: StoredSessionLine;
		readonly customType?: string;
		readonly targets?: readonly string[];
	}[];
	readonly coalesceGap: number;
	/** The most bytes of the entries read by id together, and of each stored window a stream reads. */
	readonly byteLimit: number;
	/** The entries the read takes by stream ({@link SessionReducerStream}). */
	readonly stream?: SessionReducerStream;
}

/** Bodies live only for one reducer-window operation; a held retry must not retain this cache. */
export class SessionReducerWindowCache {
	readonly entries = new Map<string, SessionEntry>();
	fullPrefix: SessionEntry[] | undefined;
	/**
	 * The entries the operation's newest keyed stream ({@link SessionReducerStream.key}) took from storage, through its
	 * `keep`, as the read proved them: `journal` is the reader's journal they were read from, `lease` the reader's
	 * writer lease on the session, held from before the read to after it, and `identity` names the stream, its key,
	 * the records applied to it and the stored lines' snapshot.
	 */
	stream:
		| {
				readonly journal: object;
				readonly lease: object;
				readonly identity: string;
				readonly entries: readonly SessionEntry[];
		  }
		| undefined;
	#source: object | undefined;
	#revision = -1;
	#digest = "";

	prepare(source: object, revision: number, digest: string): void {
		if (source !== this.#source || revision !== this.#revision || digest !== this.#digest) {
			this.entries.clear();
			this.fullPrefix = undefined;
			this.stream = undefined;
			this.#source = source;
			this.#revision = revision;
			this.#digest = digest;
		}
	}
}

/**
 * A deterministic fold of a session's entries. `step` reads neither the clock nor settings; settings a reducer
 * depends on are given at registration ({@link SessionReducerOptions.settings}) and are part of the digest.
 */
export interface SessionReducer<State, Answer, Query = void> {
	readonly id: string;
	readonly version: number;
	/** `path`: `step` sees the entries on the branch only; `file`: every entry, told whether it lies on the branch. */
	readonly scope: "path" | "file";
	/**
	 * What a stored state keeps ({@link bound}): a read that needs more throws {@link SessionHistoryNotLoadedError}.
	 * Part of the digest, so a record stored under another retention is not read.
	 */
	readonly retains: string;
	init(): State;
	step(state: State, entry: SessionEntry, context: { readonly onPath: boolean }): void;
	/**
	 * The state a record stores, built at `builtAt` (Unix ms): only what later reads can name inside {@link retains}.
	 * It must give its own output back unchanged. Without it the state is stored as it is. A fold from `init()` is not
	 * bounded, so it answers every read.
	 */
	bound?(state: State, builtAt: number): State;
	/**
	 * False for a state folded on from a bounded state that is not the state a fold from every entry gives: a later
	 * entry needed a fact the bound dropped. A record is then built from every entry instead of on the previous record.
	 * Without it, every state folded on from a bounded one is taken as exact.
	 */
	exact?(state: State): boolean;
	/**
	 * The reader's answer; throws {@link SessionHistoryNotLoadedError} for a read past what a bounded state retains.
	 * `history` reads the entries the caller holds by id: a state that keeps an entry by its id alone reads its body
	 * there, and throws the same error where the caller gives no reader or its reader does not hold the entry.
	 * `stream` reads the entries a state names by where they start ({@link SessionReducerStream}), the same way.
	 */
	read(
		state: State,
		now: number,
		query: Query,
		history?: SessionEntryReader,
		stream?: SessionEntryStreamReader,
	): Answer;
	validate(state: unknown): state is State;
}

/** A reducer of any state, answer and query, as the registry holds it. */
export type AnySessionReducer = SessionReducer<unknown, unknown, never>;

export interface SessionReducerOptions {
	/** The owning extension's module path, or the process-local identity of an inline factory. */
	readonly owner?: string;
	/** Hash of the module bytes of the extension that registered it. */
	readonly moduleHash?: string;
	/** The settings `bound` and `read` depend on: a value, or a function read each time the digest is taken. */
	readonly settings?: unknown;
	/**
	 * The reducer core folds in its own passes, made from the registered one (an extension's, with its functions bound
	 * at the extension boundary). A read with the registered reducer still serves the states the bound one stored.
	 */
	readonly bind?: (reducer: AnySessionReducer) => AnySessionReducer;
}

/** States are compressed independently; strict record admission validates every one before consumption. */
export interface SessionReducerSnapshot {
	digest: string;
	states: Record<string, string>;
}

interface RegisteredReducer {
	readonly reducer: AnySessionReducer;
	readonly owner: string | undefined;
	readonly moduleHash: string | undefined;
	readonly settings: unknown;
}

const registry = new Map<string, RegisteredReducer>();
/** Registrations of older reducer objects remain valid only for a rebind of the same owner and declaration. */
const registrations = new WeakMap<object, RegisteredReducer>();

interface ValidatedReducerState {
	readonly encoded: string;
	readonly digest: string;
	readonly registration: RegisteredReducer;
	readonly validate: AnySessionReducer["validate"];
}

/** Encoded states are immutable strings; keep only the latest validation of each state in a live snapshot. */
const validatedStates = new WeakMap<object, Map<string, ValidatedReducerState>>();

function registered(): Map<string, RegisteredReducer> {
	loadSessionReducers();
	return registry;
}

function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item) =>
		isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item,
	);
}

/**
 * The error a read past what `reducer`'s stored state retains throws: `what` names what the read needed. It carries
 * {@link SessionHistoryNotLoadedError.pastBound}: the bound left that history out by design.
 */
export function pastReducerBound(reducer: { readonly id: string }, what: string): SessionHistoryNotLoadedError {
	return new SessionHistoryNotLoadedError(`read ${reducer.id} (${what})`, true);
}

/**
 * The error a read throws where the caller's reader does not give a body `reducer`'s stored state names as the state
 * names it (`what`): no reader, no entry or another kind of entry under its id, or a body whose digest disagrees. The
 * state kept what the read needs, so it is not a read past its bound ({@link pastReducerBound}); where the reader holds
 * every body the read's plan named, as a memory operation's window reader does, it is a record/transcript disagreement.
 */
export function unmatchedReducerBody(reducer: { readonly id: string }, what: string): SessionHistoryNotLoadedError {
	return new SessionHistoryNotLoadedError(`read ${reducer.id} (${what})`);
}

/** Register `reducer`; only its owning extension may rebind the same id. */
export function registerSessionReducer<State, Answer, Query>(
	reducer: SessionReducer<State, Answer, Query>,
	options: SessionReducerOptions = {},
): void {
	if (!reducer.id || !Number.isSafeInteger(reducer.version) || reducer.version < 1) {
		throw new Error("A session reducer needs a nonempty id and a positive integer version");
	}
	if (typeof reducer.retains !== "string" || reducer.retains === "") {
		throw new Error(`Session reducer ${reducer.id} must declare what its stored state retains`);
	}
	const previous = registry.get(reducer.id);
	if (previous && previous.owner !== options.owner) {
		throw new Error(
			`Session reducer "${reducer.id}" belongs to "${previous.owner ?? "host"}"; ` +
				`"${options.owner ?? "host"}" cannot register it`,
		);
	}
	const declared = reducer as unknown as AnySessionReducer;
	const registration: RegisteredReducer = {
		reducer: options.bind ? options.bind(declared) : declared,
		owner: options.owner,
		moduleHash: options.moduleHash,
		settings: options.settings,
	};
	registry.set(reducer.id, registration);
	registrations.set(reducer, registration);
	registrations.set(registration.reducer, registration);
}

/**
 * Each registered reducer's identity, in id order: its id, owner, version, scope, retention, module hash and settings
 * (a settings function is read now). The digest a record stores is taken over these.
 */
export function sessionReducerIdentities(): {
	id: string;
	owner: string | undefined;
	version: number;
	scope: "path" | "file";
	retains: string;
	moduleHash: string | undefined;
	settings: unknown;
}[] {
	const reducers = registered();
	return [...reducers.keys()].sort().map(id => {
		const { reducer, owner, moduleHash, settings } = reducers.get(id)!;
		return {
			id,
			version: reducer.version,
			owner,
			scope: reducer.scope,
			retains: reducer.retains,
			moduleHash,
			settings: typeof settings === "function" ? settings() : settings,
		};
	});
}

/**
 * A digest of every registered reducer's identity ({@link sessionReducerIdentities}): a record stores the digest it
 * was built under, and its states are read, and built on, only under the same.
 */
export function sessionReducersDigest(): string {
	return new Bun.CryptoHasher("sha256").update(canonical(sessionReducerIdentities())).digest("hex");
}

export function encodeReducerState(state: unknown): string {
	return Buffer.from(
		Bun.zstdCompressSync(Buffer.from(stringifyDeepJson(state) ?? "null"), { level: BLOCK_ZSTD_LEVEL }),
	).toString("base64");
}

/** Parse raw JSON stored as base64-encoded zstd UTF-8, without normalizing or discarding fields. */
export function decodeEncodedJson(encoded: string): unknown {
	const bytes = Buffer.from(encoded, "base64");
	return JSON.parse(Buffer.from(Bun.zstdDecompressSync(bytes)).toString("utf8"));
}

/** The state of reducer `id` that `snapshot` stores. */
export function decodeReducerState(snapshot: SessionReducerSnapshot, id: string): unknown {
	return decodeEncodedJson(snapshot.states[id]!);
}

/**
 * Whether `value` is a snapshot of the registered reducers under the current digest; with `validateStates`, also
 * whether every state decodes and its reducer takes it.
 */
export function validReducerSnapshot(value: unknown, validateStates = false): value is SessionReducerSnapshot {
	const digest = sessionReducersDigest();
	if (!isRecord(value) || value.digest !== digest || !isRecord(value.states)) return false;
	const reducers = registered();
	if (Object.keys(value.states).length !== reducers.size) return false;
	for (const id of reducers.keys()) if (typeof value.states[id] !== "string") return false;
	if (!validateStates) return true;
	try {
		let states = validatedStates.get(value.states);
		for (const [id, registration] of reducers) {
			const { reducer } = registration;
			const encoded = value.states[id] as string;
			const previous = states?.get(id);
			if (
				previous?.encoded === encoded &&
				previous.digest === digest &&
				previous.registration === registration &&
				previous.validate === reducer.validate
			)
				continue;
			if (!reducer.validate(decodeReducerState(value as unknown as SessionReducerSnapshot, id))) return false;
			if (!states) {
				states = new Map();
				validatedStates.set(value.states, states);
			}
			states.set(id, { encoded, digest, registration, validate: reducer.validate });
		}
	} catch {
		return false;
	}
	return true;
}

function startState(reducer: AnySessionReducer, base: SessionReducerSnapshot | undefined): unknown {
	const state = base ? decodeReducerState(base, reducer.id) : reducer.init();
	if (!reducer.validate(state)) throw new Error(`Invalid state of session reducer ${reducer.id}`);
	return state;
}

/** Thrown by {@link foldSessionReducers} once the states it encoded pass its `maxBytes`: the bytes of each, so far. */
export class SessionReducerStatesPastBudget extends Error {
	constructor(readonly bytes: Readonly<Record<string, number>>) {
		super("the encoded reducer states pass their byte budget");
	}
}

/** Thrown by {@link foldSessionReducers} for a state folded on from `base` that its reducer's `exact` refuses. */
export class SessionReducerStateInexact extends Error {
	constructor(readonly reducerId: string) {
		super(`the state of session reducer ${reducerId} folded on from a bounded state is not exact`);
	}
}

/**
 * Every registered reducer's state after `entries` (file order; `onPath` holds the ids on the branch), started from
 * `base` (a previous record's states) or from `init()`, each bounded as a record built at `builtAt` stores it. With
 * `maxBytes`, it throws {@link SessionReducerStatesPastBudget} once the encoded states pass it, and folds no further
 * reducer. With `base`, it throws {@link SessionReducerStateInexact} for a state its reducer's `exact` refuses.
 */
export function foldSessionReducers(
	entries: readonly SessionEntry[],
	onPath: ReadonlySet<string>,
	builtAt: number,
	base?: SessionReducerSnapshot,
	maxBytes?: number,
): SessionReducerSnapshot {
	const digest = sessionReducersDigest();
	const states: Record<string, string> = Object.create(null);
	let bytes = 0;
	for (const [id, { reducer }] of registered()) {
		let state = startState(reducer, base);
		for (const entry of entries) {
			const entryOnPath = onPath.has(entry.id);
			if (reducer.scope === "file" || entryOnPath) reducer.step(state, entry, { onPath: entryOnPath });
		}
		if (base && reducer.exact && !reducer.exact(state)) throw new SessionReducerStateInexact(id);
		if (reducer.bound) state = reducer.bound(state, builtAt);
		const encoded = encodeReducerState(state);
		states[id] = encoded;
		bytes += encoded.length;
		if (maxBytes !== undefined && bytes > maxBytes) {
			throw new SessionReducerStatesPastBudget(
				Object.fromEntries(Object.entries(states).map(([key, value]) => [key, value.length])),
			);
		}
	}
	return { digest, states };
}

/** The ids a patch or prune record names, whose entries it changes in place; empty for any other entry. */
function changedEntryIds(entry: SessionEntry): string[] {
	if (entry.type !== "custom" || !isRecord(entry.data)) return [];
	const list =
		entry.customType === ENTRY_PATCH_CUSTOM_TYPE
			? entry.data.patches
			: entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE
				? entry.data.results
				: undefined;
	if (!Array.isArray(list)) return [];
	return list.flatMap(item => (isRecord(item) && typeof item.entryId === "string" ? [item.entryId] : []));
}

/**
 * Whether a patch or prune record among `entries` from `start` on changes an entry before `start` (or one `entries`
 * does not hold): a state folded from the entries before `start` folded that entry as it was.
 */
export function changesBeforeCut(entries: readonly SessionEntry[], start: number): boolean {
	let tail: Set<string> | undefined;
	for (let at = start; at < entries.length; at++) {
		const changed = changedEntryIds(entries[at]!);
		if (changed.length === 0) continue;
		if (!tail) {
			tail = new Set<string>();
			for (let index = start; index < entries.length; index++) tail.add(entries[index]!.id);
		}
		if (changed.some(id => !tail!.has(id))) return true;
	}
	return false;
}

/** A record's stored states to start from, with the index in `entries` of its cut entry. */
export interface ReducerResumeBase {
	readonly record: ResumeRecord;
	readonly start: number;
}

/**
 * The newest record on `path` whose states a read at `now` can start from, with the index in `entries` of its cut
 * entry: one built under the current digest, no later than `now`, whose cut entry `entries` holds, and after whose cut
 * no patch or prune record changes an entry before the cut (its states were folded from that entry as it was). With
 * `only`, the record of the compaction of that id alone.
 */
export function reducerResumeBase(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	now: number,
	sessionId: string,
	only?: string,
): ReducerResumeBase | undefined {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index]!;
		// A cold compaction holds its fields behind accessors that read its record back from the store: one written
		// without a resume record has no `resume` key, and is passed over without that read.
		if (entry.type !== "compaction" || !Object.hasOwn(entry, "resume")) continue;
		if (only !== undefined && entry.id !== only) continue;
		const record = validatedResumeRecord(entry.resume, sessionId);
		if (!record || !(now >= record.builtAt)) continue;
		const start = entries.findIndex(candidate => candidate.id === record.cutEntryId);
		if (start !== -1 && !changesBeforeCut(entries, start)) return { record, start };
	}
	return undefined;
}

/**
 * `reducer`'s state after the entries of a session: from `base`'s stored state over `entries` from `base.start` on,
 * or from `init()` over every entry. `path` is the branch, root first.
 */
export function foldSessionReducer<State, Answer, Query>(
	reducer: SessionReducer<State, Answer, Query>,
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	base: ReducerResumeBase | undefined,
): State {
	const state = startState(reducer, base?.record.reducers) as State;
	if (reducer.scope === "path") {
		const from = base ? path.findIndex(entry => entry.id === base.record.cutEntryId) : 0;
		for (let index = Math.max(from, 0); index < path.length; index++)
			reducer.step(state, path[index]!, { onPath: true });
		return state;
	}
	const ids = new Set(path.map(entry => entry.id));
	for (let index = base?.start ?? 0; index < entries.length; index++) {
		const entry = entries[index]!;
		reducer.step(state, entry, { onPath: ids.has(entry.id) });
	}
	return state;
}

/**
 * `reducer`'s answer from a validated record of `sessionId` plus its tail. Without a usable record, or when the
 * requested answer exceeds retained state, throws {@link SessionHistoryNotLoadedError}. A caller holding complete
 * history can then use {@link fullReadSessionReducer}; this function never folds a partial tail from init. `history`
 * and `stream` read the entries before the tail that the stored state names ({@link SessionReducer.read}).
 */
export function readSessionReducer<State, Answer, Query>(
	reducer: SessionReducer<State, Answer, Query>,
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	now: number,
	query: Query,
	sessionId: string,
	history?: SessionEntryReader,
	stream?: SessionEntryStreamReader,
): Answer {
	return reducer.read(captureSessionReducer(reducer, entries, path, now, sessionId), now, query, history, stream);
}

/**
 * An operation-local fold from a record and its captured tail, before any asynchronous body read starts; with `only`,
 * from the record of the compaction of that id alone ({@link reducerResumeBase}).
 */
export function captureSessionReducer<State, Answer, Query>(
	reducer: SessionReducer<State, Answer, Query>,
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	now: number,
	sessionId: string,
	only?: string,
): State {
	const base = reducerResumeBase(entries, path, now, sessionId, only);
	if (!base || !servesReducer(base, reducer)) throw pastReducerBound(reducer, "no usable resume record");
	return foldSessionReducer(reducer, entries, path, base);
}

/** `reducer`'s answer folded from `init()` over every one of `entries`: a full read, which no bound limits. */
export function fullReadSessionReducer<State, Answer, Query>(
	reducer: SessionReducer<State, Answer, Query>,
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	now: number,
	query: Query,
): Answer {
	return reducer.read(foldSessionReducer(reducer, entries, path, undefined), now, query);
}

/** Extension states require their registered owner; unowned host readers may recreate the same declaration. */
function servesReducer(
	base: ReducerResumeBase,
	reducer: Pick<AnySessionReducer, "id" | "version" | "scope" | "retains">,
): boolean {
	const current = registered().get(reducer.id);
	if (!current || !Object.hasOwn(base.record.reducers.states, reducer.id)) return false;
	if (current.reducer === reducer) return true;
	if (
		reducer.version !== current.reducer.version ||
		reducer.scope !== current.reducer.scope ||
		reducer.retains !== current.reducer.retains
	) {
		return false;
	}
	const supplied = registrations.get(reducer);
	if (!supplied) return current.owner === undefined;
	return (
		supplied.owner === current.owner &&
		supplied.moduleHash === current.moduleHash &&
		canonical(typeof supplied.settings === "function" ? supplied.settings() : supplied.settings) ===
			canonical(typeof current.settings === "function" ? current.settings() : current.settings)
	);
}

interface CachedRead {
	readonly path: readonly SessionEntry[];
	readonly revision: string;
	readonly digest: string;
	entriesLength: number;
	pathLength: number;
	/** The build time of the record the state started from; undefined for a fold from `init()`. */
	readonly builtAt: number | undefined;
	readonly state: unknown;
}

/**
 * Reducer reads over one session that fold each entry once while the session only grows: a read folds the entries
 * appended since the last read of the same reducer, as long as the entry list and the branch view are the arrays the
 * last read folded (the session manager extends both in place on append), `revision` (the manager's count of in-place
 * changes and reloads) and the current declaration/settings digest are the same. A read past a record's bound throws
 * {@link SessionHistoryNotLoadedError},
 * unless the caller holds every entry of the session (`holdsEveryEntry`): the read then folds every entry from
 * `init()` and keeps that state. `useRecords` says which record's states may start a fold: any (`true`), none
 * (`false`), or only the record of the compaction whose id it gives. A record's states are folded from the entries as
 * their stored lines hold them, which equal the entries in memory only for entries read from the store: under store
 * masking, an entry appended in this process keeps its values in memory, so the session manager starts such a fold at
 * no record this process wrote. `history` and `stream` read the entries before a record's cut that its states name
 * ({@link SessionReducer.read}). The states are kept by the entry list they were folded from, weakly: a state can hold
 * entries, and it goes with the list when the session manager replaces it (a new or branched session, a reload, the
 * release at dispose), not at the next read.
 */
export class SessionReducerReads {
	readonly #reads = new WeakMap<readonly SessionEntry[], Map<object, CachedRead>>();

	read<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		entries: readonly SessionEntry[],
		path: readonly SessionEntry[],
		revision: string,
		now: number,
		query: Query,
		holdsEveryEntry: boolean,
		useRecords: () => boolean | string,
		sessionId: string,
		history?: SessionEntryReader,
		stream?: SessionEntryStreamReader,
	): Answer {
		const digest = sessionReducersDigest();
		let cached = this.#reads.get(entries)?.get(reducer);
		if (
			!cached ||
			cached.path !== path ||
			cached.revision !== revision ||
			entries.length < cached.entriesLength ||
			cached.digest !== digest ||
			path.length < cached.pathLength ||
			(cached.builtAt !== undefined && now < cached.builtAt)
		) {
			const records = useRecords();
			const found =
				records === false
					? undefined
					: reducerResumeBase(entries, path, now, sessionId, records === true ? undefined : records);
			const base = found && servesReducer(found, reducer) ? found : undefined;
			if (!base && !holdsEveryEntry) throw pastReducerBound(reducer, "no usable resume record");
			try {
				cached = this.#fold(reducer, entries, path, revision, digest, base);
			} catch (error) {
				if (!base) throw error;
				if (!holdsEveryEntry) throw pastReducerBound(reducer, "the stored state cannot be folded");
				cached = this.#fold(reducer, entries, path, revision, digest, undefined);
			}
		} else {
			this.#extend(reducer, entries, cached);
		}
		try {
			return reducer.read(cached.state as State, now, query, history, stream);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError) || !holdsEveryEntry || cached.builtAt === undefined) {
				throw error;
			}
			return answerHistoryFence(error, () => {
				const full = this.#fold(reducer, entries, path, revision, digest, undefined);
				return reducer.read(full.state as State, now, query);
			});
		}
	}

	#fold<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		entries: readonly SessionEntry[],
		path: readonly SessionEntry[],
		revision: string,
		digest: string,
		base: ReducerResumeBase | undefined,
	): CachedRead {
		const cached: CachedRead = {
			path,
			revision,
			entriesLength: entries.length,
			pathLength: path.length,
			builtAt: base?.record.builtAt,
			state: foldSessionReducer(reducer, entries, path, base),
			digest,
		};
		let byReducer = this.#reads.get(entries);
		if (!byReducer) {
			byReducer = new Map();
			this.#reads.set(entries, byReducer);
		}
		byReducer.set(reducer, cached);
		return cached;
	}

	#extend<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		entries: readonly SessionEntry[],
		cached: CachedRead,
	): void {
		const { path, state } = cached;
		const added = path.slice(cached.pathLength);
		if (reducer.scope === "path") {
			for (const entry of added) reducer.step(state as State, entry, { onPath: true });
		} else {
			const onPath = new Set(added.map(entry => entry.id));
			for (let index = cached.entriesLength; index < entries.length; index++) {
				const entry = entries[index]!;
				reducer.step(state as State, entry, { onPath: onPath.has(entry.id) });
			}
		}
		cached.entriesLength = entries.length;
		cached.pathLength = path.length;
	}
}
