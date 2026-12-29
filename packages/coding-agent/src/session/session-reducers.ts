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
import { SessionHistoryNotLoadedError } from "./session-history-error";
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

/** A memory or stored-prompt operation's immutable id/range plan, captured before its first asynchronous read. */
export interface SessionReducerWindowPlan {
	readonly entries: readonly {
		readonly id: string;
		readonly line?: StoredSessionLine;
		readonly customType?: string;
		readonly targets?: readonly string[];
	}[];
	readonly coalesceGap: number;
	readonly byteLimit: number;
}

/** Bodies live only for one reducer-window operation; a held retry must not retain this cache. */
export class SessionReducerWindowCache {
	readonly entries = new Map<string, SessionEntry>();
	fullPrefix: SessionEntry[] | undefined;
	#source: object | undefined;
	#revision = -1;
	#digest = "";

	prepare(source: object, revision: number, digest: string): void {
		if (source !== this.#source || revision !== this.#revision || digest !== this.#digest) {
			this.entries.clear();
			this.fullPrefix = undefined;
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
	/**
	 * Folds `entry` into `state`, changing `state` only. Never change `entry`: a compaction's resume record carries the
	 * same copy of the entry that its build folds, and its writer counts that copy's size before the fold.
	 */
	step(state: State, entry: SessionEntry, context: { readonly onPath: boolean }): void;
	/**
	 * The state a record stores, built at `builtAt` (Unix ms): only what later reads can name inside {@link retains}.
	 * It must give its own output back unchanged. Without it the state is stored as it is. A fold from `init()` is not
	 * bounded, so it answers every read.
	 */
	bound?(state: State, builtAt: number): State;
	/**
	 * The reader's answer; throws {@link SessionHistoryNotLoadedError} for a read past what a bounded state retains.
	 * `history` reads the entries the caller holds by id: a state that keeps an entry by its id alone reads its body
	 * there, and throws the same error where the caller gives no reader or its reader does not hold the entry.
	 */
	read(state: State, now: number, query: Query, history?: SessionEntryReader): Answer;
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
	 * Entry kinds that can change the state; a resume record's fold steps the reducer over these alone. Omit to step
	 * every entry; an empty list steps none. A kind is an entry type, optionally followed by ":" and its customType or
	 * message role. Every kind left out must leave the state unchanged, so the list is not part of the digest.
	 */
	readonly reads?: readonly string[];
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
	readonly reads: readonly string[] | undefined;
}

const registry = new Map<string, RegisteredReducer>();
/** Registrations of older reducer objects remain valid only for a rebind of the same owner and declaration. */
const registrations = new WeakMap<object, RegisteredReducer>();
/** Bumped by every registration, the one change to the registry's identities other than a settings function's value. */
let registryGeneration = 0;
/** The last digest taken, with the generation and the canonical text of each settings function's value it read. */
let lastDigest:
	| { readonly generation: number; readonly settings: readonly string[]; readonly digest: string }
	| undefined;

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
	const registration: RegisteredReducer = {
		reducer: reducer as unknown as AnySessionReducer,
		owner: options.owner,
		moduleHash: options.moduleHash,
		settings: options.settings,
		reads: options.reads,
	};
	registry.set(reducer.id, registration);
	registrations.set(reducer, registration);
	registryGeneration++;
}

/** A registered reducer's identity: what a record's digest is taken over ({@link sessionReducerIdentities}). */
export interface SessionReducerIdentity {
	id: string;
	owner: string | undefined;
	version: number;
	scope: "path" | "file";
	retains: string;
	moduleHash: string | undefined;
	settings: unknown;
}

/** `reducers`' identities in id order, each with the settings `settingsOf` gives for its registration. */
function identitiesOf(
	reducers: ReadonlyMap<string, RegisteredReducer>,
	settingsOf: (id: string, settings: unknown) => unknown,
): SessionReducerIdentity[] {
	return [...reducers.keys()].sort().map(id => {
		const { reducer, owner, moduleHash, settings } = reducers.get(id)!;
		return {
			id,
			version: reducer.version,
			owner,
			scope: reducer.scope,
			retains: reducer.retains,
			moduleHash,
			settings: settingsOf(id, settings),
		};
	});
}

/**
 * Each registered reducer's identity, in id order: its id, owner, version, scope, retention, module hash and settings
 * (a settings function is read now). The digest a record stores is taken over these.
 */
export function sessionReducerIdentities(): SessionReducerIdentity[] {
	return identitiesOf(registered(), (_id, settings) => (typeof settings === "function" ? settings() : settings));
}

/**
 * A digest of every registered reducer's identity ({@link sessionReducerIdentities}): a record stores the digest it
 * was built under, and its states are read, and built on, only under the same. Each settings function is read on every
 * call; the hash is taken again only when a registration or the canonical text of a settings value (a function's
 * value, or a value given at registration, which can change in place) changed since the last call.
 */
export function sessionReducersDigest(): string {
	const reducers = registered();
	const values = new Map<string, unknown>();
	const settings: string[] = [];
	for (const [id, registration] of reducers) {
		if (registration.settings === undefined) continue;
		const value: unknown =
			typeof registration.settings === "function" ? registration.settings() : registration.settings;
		values.set(id, value);
		settings.push(canonical(value));
	}
	const last = lastDigest;
	if (
		last?.generation === registryGeneration &&
		last.settings.length === settings.length &&
		last.settings.every((text, at) => text === settings[at])
	) {
		return last.digest;
	}
	const identities = identitiesOf(reducers, id => values.get(id));
	const digest = new Bun.CryptoHasher("sha256").update(canonical(identities)).digest("hex");
	lastDigest = { generation: registryGeneration, settings, digest };
	return digest;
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
 * Whether `value` is a snapshot of the registered reducers under the current digest (`digest`, when the caller took it
 * for this read already); with `validateStates`, also whether every state decodes and its reducer takes it.
 */
export function validReducerSnapshot(
	value: unknown,
	validateStates = false,
	digest = sessionReducersDigest(),
): value is SessionReducerSnapshot {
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

/**
 * The two contexts `step` is handed, shared by every step: a context made for each step would be garbage that grows
 * with the steps a fold takes. Frozen, since every reducer reads the same object.
 */
const ON_PATH: { readonly onPath: boolean } = Object.freeze({ onPath: true });
const OFF_PATH: { readonly onPath: boolean } = Object.freeze({ onPath: false });

function stepContext(onPath: boolean): { readonly onPath: boolean } {
	return onPath ? ON_PATH : OFF_PATH;
}

function startState(reducer: AnySessionReducer, base: SessionReducerSnapshot | undefined): unknown {
	const state = base ? decodeReducerState(base, reducer.id) : reducer.init();
	if (!reducer.validate(state)) throw new Error(`Invalid state of session reducer ${reducer.id}`);
	return state;
}

/** The indexes of a fold's entries of one `type`: all of them, and by custom type or message role. */
interface EntryTypeIndex {
	readonly all: number[];
	readonly bySubkind: Map<string, number[]>;
}

/** A fold's entry indexes by `type` ({@link SessionReducerOptions.reads}), each list in file order. */
export type EntryKindIndex = Map<string, EntryTypeIndex>;

/**
 * The indexes of `entries` by kind. Every entry of a type is also in its type's one list, so a read of the whole type
 * merges one list however many custom types or roles the session holds.
 */
export function entryKindIndex(entries: readonly SessionEntry[]): EntryKindIndex {
	const byType: EntryKindIndex = new Map();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		let type = byType.get(entry.type);
		if (!type) {
			type = { all: [], bySubkind: new Map() };
			byType.set(entry.type, type);
		}
		type.all.push(index);
		const subkind =
			entry.type === "message"
				? entry.message.role
				: entry.type === "custom" || entry.type === "custom_message"
					? entry.customType
					: undefined;
		if (subkind === undefined) continue;
		const list = type.bySubkind.get(subkind);
		if (list) list.push(index);
		else type.bySubkind.set(subkind, [index]);
	}
	return byType;
}

/**
 * The lists of `index` that hold the entries of the kinds `reads` names, no index in two: a custom type or role of a
 * type `reads` also names whole is in that type's list already.
 */
export function readLists(index: EntryKindIndex, reads: readonly string[]): number[][] {
	const lists = new Set<number[]>();
	for (const kind of reads) {
		const colon = kind.indexOf(":");
		const name = colon === -1 ? kind : kind.slice(0, colon);
		const type = index.get(name);
		if (!type) continue;
		if (colon === -1) {
			lists.add(type.all);
			continue;
		}
		if (reads.includes(name)) continue;
		const list = type.bySubkind.get(kind.slice(colon + 1));
		if (list) lists.add(list);
	}
	return [...lists];
}

function stepAt(
	reducer: AnySessionReducer,
	state: unknown,
	entries: readonly SessionEntry[],
	onPathAt: Uint8Array,
	index: number,
): void {
	const entryOnPath = onPathAt[index] === 1;
	if (reducer.scope === "file" || entryOnPath) reducer.step(state, entries[index]!, stepContext(entryOnPath));
}

/**
 * Step `reducer` over the entries at the indexes `lists` hold, each list ascending and no index in two: the lowest
 * index left in any list next, so the reducer meets its entries in the order a walk of every entry does.
 */
function stepInFileOrder(
	reducer: AnySessionReducer,
	state: unknown,
	entries: readonly SessionEntry[],
	onPathAt: Uint8Array,
	lists: readonly (readonly number[])[],
): void {
	const next = new Int32Array(lists.length);
	for (;;) {
		let from = -1;
		let index = entries.length;
		for (let at = 0; at < lists.length; at++) {
			const list = lists[at]!;
			const position = next[at]!;
			if (position < list.length && list[position]! < index) {
				index = list[position]!;
				from = at;
			}
		}
		if (from === -1) return;
		next[from]!++;
		stepAt(reducer, state, entries, onPathAt, index);
	}
}

/**
 * Every registered reducer's state after `entries` (file order; `onPath` holds the ids on the branch), started from
 * `base` (a previous record's states) or from `init()`, each bounded as a record built at `builtAt` stores it. A
 * reducer with `reads` is stepped over the entries of those kinds alone. Each state is encoded before the next
 * reducer starts, so the fold holds one reducer's state at a time.
 */
export function foldSessionReducers(
	entries: readonly SessionEntry[],
	onPath: ReadonlySet<string>,
	builtAt: number,
	base?: SessionReducerSnapshot,
): SessionReducerSnapshot {
	const digest = sessionReducersDigest();
	const states: Record<string, string> = Object.create(null);
	const onPathAt = new Uint8Array(entries.length);
	for (let index = 0; index < entries.length; index++) if (onPath.has(entries[index]!.id)) onPathAt[index] = 1;
	let kinds: EntryKindIndex | undefined;
	for (const [id, { reducer, reads }] of registered()) {
		let state = startState(reducer, base);
		if (reads === undefined) {
			for (let index = 0; index < entries.length; index++) stepAt(reducer, state, entries, onPathAt, index);
		} else {
			stepInFileOrder(reducer, state, entries, onPathAt, readLists((kinds ??= entryKindIndex(entries)), reads));
		}
		if (reducer.bound) state = reducer.bound(state, builtAt);
		states[id] = encodeReducerState(state);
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
 * `only`, the record of the compaction of that id alone. `digest` is the current digest when the caller took it for
 * this read already: each record admitted is checked against it.
 */
export function reducerResumeBase(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	now: number,
	sessionId: string,
	only?: string,
	digest?: string,
): ReducerResumeBase | undefined {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index]!;
		// A cold compaction holds its fields behind accessors that read its record back from the store: one written
		// without a resume record has no `resume` key, and is passed over without that read.
		if (entry.type !== "compaction" || !Object.hasOwn(entry, "resume")) continue;
		if (only !== undefined && entry.id !== only) continue;
		const record = validatedResumeRecord(entry.resume, sessionId, digest === undefined ? undefined : { digest });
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
		for (let index = Math.max(from, 0); index < path.length; index++) reducer.step(state, path[index]!, ON_PATH);
		return state;
	}
	const ids = new Set(path.map(entry => entry.id));
	for (let index = base?.start ?? 0; index < entries.length; index++) {
		const entry = entries[index]!;
		reducer.step(state, entry, stepContext(ids.has(entry.id)));
	}
	return state;
}

/**
 * {@link foldSessionReducer} of `reducer` and of each of `others`, all from `base`: one walk over the path steps the
 * path-scope reducers and one walk over the entries the file-scope ones, each as {@link foldSessionReducer} would. One
 * of `others` whose start or step throws is left out of `others` in the result; a throw of `reducer`'s propagates.
 */
function foldSessionReducersTogether(
	reducer: AnySessionReducer,
	others: readonly AnySessionReducer[],
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	base: ReducerResumeBase | undefined,
): { state: unknown; others: Map<AnySessionReducer, unknown> } {
	const all = [reducer, ...others];
	const states: unknown[] = [];
	const live: boolean[] = [];
	for (let at = 0; at < all.length; at++) {
		try {
			states.push(startState(all[at]!, base?.record.reducers));
			live.push(true);
		} catch (error) {
			if (at === 0) throw error;
			states.push(undefined);
			live.push(false);
		}
	}
	const step = (scope: "path" | "file", entry: SessionEntry, onPath: boolean): void => {
		const context = stepContext(onPath);
		for (let at = 0; at < all.length; at++) {
			const folding = all[at]!;
			if (!live[at] || folding.scope !== scope) continue;
			try {
				folding.step(states[at], entry, context);
			} catch (error) {
				if (at === 0) throw error;
				live[at] = false;
				states[at] = undefined;
			}
		}
	};
	if (all.some(folding => folding.scope === "path")) {
		const from = base ? path.findIndex(entry => entry.id === base.record.cutEntryId) : 0;
		for (let index = Math.max(from, 0); index < path.length; index++) step("path", path[index]!, true);
	}
	if (all.some(folding => folding.scope === "file")) {
		const ids = new Set(path.map(entry => entry.id));
		for (let index = base?.start ?? 0; index < entries.length; index++) {
			const entry = entries[index]!;
			step("file", entry, ids.has(entry.id));
		}
	}
	const folded = new Map<AnySessionReducer, unknown>();
	for (let at = 1; at < all.length; at++) if (live[at]) folded.set(all[at]!, states[at]);
	return { state: states[0], others: folded };
}

/**
 * `reducer`'s answer from a validated record of `sessionId` plus its tail. Without a usable record, or when the
 * requested answer exceeds retained state, throws {@link SessionHistoryNotLoadedError}. A caller holding complete
 * history can then use {@link fullReadSessionReducer}; this function never folds a partial tail from init. `history`
 * reads the entries before the tail that the stored state names by id ({@link SessionReducer.read}).
 */
export function readSessionReducer<State, Answer, Query>(
	reducer: SessionReducer<State, Answer, Query>,
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	now: number,
	query: Query,
	sessionId: string,
	history?: SessionEntryReader,
): Answer {
	return reducer.read(captureSessionReducer(reducer, entries, path, now, sessionId), now, query, history);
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
	const base = reducerResumeBase(entries, path, now, sessionId, only, sessionReducersDigest());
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
	/** The branch view the state was folded along, held weakly (see {@link SessionReducerReads}). */
	readonly path: WeakRef<readonly SessionEntry[]>;
	readonly revision: string;
	readonly digest: string;
	entriesLength: number;
	pathLength: number;
	/** The build time of the record the state started from; undefined for a fold from `init()`. */
	readonly builtAt: number | undefined;
	/** The index in the entry list of that record's cut entry; undefined for a fold from `init()`. */
	readonly start: number | undefined;
	readonly state: unknown;
}

/**
 * Whether a patch or prune record among `entries` from `from` on changes an entry before `start` (or one `entries`
 * does not hold), as {@link changesBeforeCut} asks of every record from `start` on. `lastIndex` gives each id's last
 * index in `entries`: an id held at or after `start` is in the suffix that check builds.
 */
function changesBeforeCutFrom(
	entries: readonly SessionEntry[],
	start: number,
	from: number,
	lastIndex: ReadonlyMap<string, number>,
): boolean {
	for (let at = from; at < entries.length; at++) {
		for (const id of changedEntryIds(entries[at]!)) {
			const index = lastIndex.get(id);
			if (index === undefined || index < start) return true;
		}
	}
	return false;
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
 * no record this process wrote. `history` reads the entries before a record's cut that its states name by id
 * ({@link SessionReducer.read}). The states are kept by the entry list they were folded from, weakly: a state can hold
 * entries, and it goes with the list when the session manager replaces it (a new or branched session, a reload, the
 * release at dispose), not at the next read. A state holds the branch view it was folded along weakly: a leaf move
 * hands out another view, and the replaced one leaves memory without waiting for the reducer's next read.
 */
export class SessionReducerReads {
	readonly #reads = new WeakMap<readonly SessionEntry[], Map<object, CachedRead>>();
	/**
	 * Each id's last index in an entry list a state started from a record was folded from: built with that fold,
	 * extended as the list grows, so the check of a later patch or prune record's targets reads only them.
	 */
	readonly #lastIndices = new WeakMap<
		readonly SessionEntry[],
		{ readonly byId: Map<string, number>; length: number }
	>();
	#together: readonly AnySessionReducer[];

	/**
	 * `together`: the reducers that the first fold of any one of them folds too, in the same walks, where they hold no
	 * state for the same entries, branch, revision and digest, so the first read of each after the first extends over
	 * the entries appended since instead of folding the session again. Those states stay cached whether or not their
	 * reducers are ever read, which is why the session manager passes the core reducers (`coreSessionReducers`) without
	 * the memory transcript. After the first shared fold, a cache miss folds only the requested reducer, so branch moves
	 * and compaction writes do not rebuild unused states.
	 */
	constructor(together: readonly AnySessionReducer[] = []) {
		this.#together = together;
	}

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
	): Answer {
		const digest = sessionReducersDigest();
		let cached = this.#reads.get(entries)?.get(reducer);
		// `#extend` folds nothing where a state started from a record cannot carry on: a patch or prune record changed an
		// entry before the record's cut, which the record's states folded as it was, so a fresh read refuses the record.
		if (
			!cached ||
			cached.path.deref() !== path ||
			cached.revision !== revision ||
			entries.length < cached.entriesLength ||
			cached.digest !== digest ||
			path.length < cached.pathLength ||
			(cached.builtAt !== undefined && now < cached.builtAt) ||
			!this.#extend(reducer, entries, path, cached)
		) {
			const records = useRecords();
			const found =
				records === false
					? undefined
					: reducerResumeBase(entries, path, now, sessionId, records === true ? undefined : records, digest);
			const base = found && servesReducer(found, reducer) ? found : undefined;
			if (!base && !holdsEveryEntry) throw pastReducerBound(reducer, "no usable resume record");
			let others: readonly AnySessionReducer[] = [];
			if (this.#together.includes(reducer as unknown as AnySessionReducer)) {
				others = this.#together.filter(
					other =>
						other !== (reducer as unknown) &&
						!this.#holds(other, entries, path, revision, digest, now) &&
						(base === undefined || servesReducer(base, other)),
				);
				this.#together = [];
			}
			try {
				cached = this.#fold(reducer, entries, path, revision, digest, base, others);
			} catch (error) {
				if (!base) throw error;
				if (!holdsEveryEntry) throw pastReducerBound(reducer, "the stored state cannot be folded");
				cached = this.#fold(reducer, entries, path, revision, digest, undefined, []);
			}
		}
		try {
			return reducer.read(cached.state as State, now, query, history);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError) || !holdsEveryEntry || cached.builtAt === undefined) {
				throw error;
			}
			const full = this.#fold(reducer, entries, path, revision, digest, undefined, []);
			return reducer.read(full.state as State, now, query);
		}
	}

	/** Whether `reducer` holds a state over `entries` that a read with these inputs extends rather than folds again. */
	#holds(
		reducer: object,
		entries: readonly SessionEntry[],
		path: readonly SessionEntry[],
		revision: string,
		digest: string,
		now: number,
	): boolean {
		const cached = this.#reads.get(entries)?.get(reducer);
		return (
			cached !== undefined &&
			cached.path.deref() === path &&
			cached.revision === revision &&
			entries.length >= cached.entriesLength &&
			cached.digest === digest &&
			path.length >= cached.pathLength &&
			(cached.builtAt === undefined || now >= cached.builtAt)
		);
	}

	/** Fold `reducer`, and each of `others` in the same walks ({@link #together}), from `base`, keeping every state. */
	#fold<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		entries: readonly SessionEntry[],
		path: readonly SessionEntry[],
		revision: string,
		digest: string,
		base: ReducerResumeBase | undefined,
		others: readonly AnySessionReducer[],
	): CachedRead {
		const folded =
			others.length === 0
				? { state: foldSessionReducer(reducer, entries, path, base) as unknown, others: new Map<object, unknown>() }
				: foldSessionReducersTogether(reducer as unknown as AnySessionReducer, others, entries, path, base);
		const byReducer = this.#reads.get(entries) ?? new Map<object, CachedRead>();
		this.#reads.set(entries, byReducer);
		const keep = (state: unknown): CachedRead => ({
			path: new WeakRef(path),
			revision,
			entriesLength: entries.length,
			pathLength: path.length,
			builtAt: base?.record.builtAt,
			start: base?.start,
			state,
			digest,
		});
		for (const [other, state] of folded.others) byReducer.set(other, keep(state));
		const cached = keep(folded.state);
		byReducer.set(reducer, cached);
		if (base) this.#lastIndexOf(entries);
		return cached;
	}

	/** {@link #lastIndices} of `entries`, brought up to its length. */
	#lastIndexOf(entries: readonly SessionEntry[]): ReadonlyMap<string, number> {
		let known = this.#lastIndices.get(entries);
		if (!known || known.length > entries.length) {
			known = { byId: new Map(), length: 0 };
			this.#lastIndices.set(entries, known);
		}
		for (; known.length < entries.length; known.length++) known.byId.set(entries[known.length]!.id, known.length);
		return known.byId;
	}

	/** Fold `cached` over the entries appended since it was folded; false, folding nothing, where it cannot carry on. */
	#extend<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		entries: readonly SessionEntry[],
		path: readonly SessionEntry[],
		cached: CachedRead,
	): boolean {
		if (
			cached.start !== undefined &&
			changesBeforeCutFrom(entries, cached.start, cached.entriesLength, this.#lastIndexOf(entries))
		)
			return false;
		const { state } = cached;
		const added = path.slice(cached.pathLength);
		if (reducer.scope === "path") {
			for (const entry of added) reducer.step(state as State, entry, ON_PATH);
		} else {
			const onPath = new Set(added.map(entry => entry.id));
			for (let index = cached.entriesLength; index < entries.length; index++) {
				const entry = entries[index]!;
				reducer.step(state as State, entry, stepContext(onPath.has(entry.id)));
			}
		}
		cached.entriesLength = entries.length;
		cached.pathLength = path.length;
		return true;
	}
}
