/**
 * Helpers that share one cheap, structural identity for messages — both during
 * incremental persistence and for the mid-run-compaction ordering check.
 *
 * Previously `AgentSession` carried two near-duplicate routines
 * (`#sessionMessagesReferToSameTurn` + `#messageValueSignature`) that
 * reconstructed the branch path on every check (O(n²) `unshift`) and
 * `JSON.stringify`-compared the full message content on every pairwise hit.
 * Long-running sessions with many subagents fired this thousands of times per
 * minute and froze the TUI loop (see issue #3629). The persistence key already
 * encodes a stable logical identity — timestamp + role-specific discriminators
 * — so the structural compare is now the rare collision tiebreaker (e.g. two
 * provider responses at the same millisecond with `undefined` responseId),
 * not the load-bearing check.
 *
 * The helpers here keep that identity in one place and expose the planner so
 * the persistence-ordering logic is unit-testable without standing up an
 * `AgentSession`.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { isReplyOutsideRuns } from "./messages";
import type { SessionEntry } from "./session-entries";
import { pastReducerBound, type SessionReducer } from "./session-reducers";

/**
 * Stable identity for messages that pass through {@link AgentSession}'s
 * incremental persistence path.
 *
 * The discriminators chosen per role are precisely the fields that uniquely
 * identify a single logical message instance:
 *
 * - `assistant` — timestamp + provider + model + responseId + stopReason
 *   (responseId is the canonical provider-side id when available; the rest
 *   disambiguate when it is not, e.g. local/dev models).
 * - `toolResult` — timestamp + toolCallId + toolName (toolCallId is unique
 *   per execution; toolName guards against synthetic reuse).
 * - `user` / `developer` — timestamp + attribution (attribution distinguishes
 *   user-typed vs hook-injected at the same wall-clock millisecond).
 * - `fileMention` — timestamp.
 *
 * Returns `undefined` for message roles that are not persisted through this
 * path (e.g. `hookMessage`, `custom`, `bashExecution`) — those follow other
 * append paths in `SessionManager`.
 */
export function sessionMessagePersistenceKey(message: AgentMessage): string | undefined {
	switch (message.role) {
		case "assistant":
			return [
				"assistant",
				message.timestamp,
				message.provider,
				message.model,
				message.responseId ?? "",
				message.stopReason,
			].join(":");
		case "toolResult":
			return `toolResult:${message.timestamp}:${message.toolCallId}:${message.toolName}`;
		case "user":
		case "developer":
			return `${message.role}:${message.timestamp}:${message.attribution ?? ""}`;
		case "fileMention":
			return `fileMention:${message.timestamp}`;
		default:
			return undefined;
	}
}

/**
 * `key`, the {@link sessionMessagePersistenceKey} of `message`, marked when `message` is a reply from outside the agent's
 * runs ({@link isReplyOutsideRuns}). Such a reply and a run's reply can have one key, and they are two replies: a check by
 * the key alone finds the run's reply written when only the outside reply is, and the run's reply is never written. A
 * check by this value finds an entry only when its stamp is the message's too.
 */
export function stampedPersistenceKey(key: string, message: AgentMessage): string {
	return isReplyOutsideRuns(message) ? `${key}\0outside` : key;
}

/**
 * Whether two assistant messages are the same reply: the same object, or the same {@link sessionMessagePersistenceKey},
 * read from fields stamped on the reply when it was made and stored with it, which every copy of it keeps. The session
 * hands a stored reply back as a copy often: every model-context rebuild (a tree navigation's, a reload's, a dropped
 * turn's) copies a failed or cut-off reply and carries the message before a dropped turn as a copy, a context read back
 * from the session file (a reload, a resume) holds new objects throughout, and a dropped turn's branch copies every
 * later row under a new entry id. Object identity survives none of them and the entry id not the last; a reply read
 * back from the file knows no entry id at all unless it failed or was cut off (`kPersistedSessionEntryId`). The content
 * is not compared: a rebuilt context unmasks the secrets the live reply carries masked. A message with no timestamp has
 * no key to tell it by, so only the object says it is the same. Two replies the key cannot tell apart (one model, one
 * millisecond, no response id, one stop reason) read as one.
 */
export function isSameReply(left: AssistantMessage, right: AssistantMessage): boolean {
	if (left === right) return true;
	if (typeof left.timestamp !== "number" || typeof right.timestamp !== "number") return false;
	return sessionMessagePersistenceKey(left) === sessionMessagePersistenceKey(right);
}

/**
 * Slow-path content equality check used when two messages collide on
 * {@link sessionMessagePersistenceKey}. Only the role's content fields are
 * compared (no timestamps, no metadata) because the key already pinned all of
 * those down.
 *
 * Most calls into the persistence path never reach this — keys are unique
 * enough in production that the snapshot lookup short-circuits at the key
 * level. Restoring the structural compare here preserves the pre-#3629
 * contract that two messages with the same metadata BUT different content are
 * distinct (e.g. two assistant turns with `undefined` responseId emitted in
 * the same wall-clock millisecond, which is exactly how the in-memory test
 * harness crafts streamed responses).
 */
export function sameMessageContent(left: AgentMessage, right: AgentMessage): boolean {
	if (left === right) return true;
	// `hookMessage` is the legacy spelling of `custom` (renamed in the v2→v3
	// session migration): a live hook message and its persisted custom entry,
	// rebuilt as `custom`, are the same logical message.
	const bothCustom =
		(left.role === "custom" || left.role === "hookMessage") &&
		(right.role === "custom" || right.role === "hookMessage");
	if (left.role !== right.role && !bothCustom) return false;
	// `JSON.stringify` is the slow-path serializer here on purpose: nothing on
	// the hot persistence-check path reaches it (key lookup short-circuits
	// first), so a stable lexicographic compare beats hand-rolling structural
	// equality for content arrays that mix text / tool blocks / file refs.
	const leftRaw = left.role === "fileMention" ? left.files : "content" in left ? left.content : undefined;
	const rightRaw = right.role === "fileMention" ? right.files : "content" in right ? right.content : undefined;
	if (leftRaw === undefined || rightRaw === undefined) return false;
	return (JSON.stringify(leftRaw) ?? "undefined") === (JSON.stringify(rightRaw) ?? "undefined");
}

interface PersistenceState {
	/** Bloom filters have no false negatives; a possible older match requires complete history. */
	keys: string;
	contents: string;
	pending: SessionEntry[];
	bounded: boolean;
	beforeCut: number | null;
}

/** Two packed 4 KiB filters leave room for entry ids and other reducers; saturation only causes history fences. */
const PERSISTENCE_FILTER_BYTES = 4 * 1024;
const EMPTY_PERSISTENCE_FILTER = Buffer.alloc(PERSISTENCE_FILTER_BYTES).toString("base64");

/**
 * Most bytes a bounded state of {@link turnPersistenceReducer} takes in a record, whatever its filters hold: its JSON
 * text is the two filters' base64 text, of fixed length, and at most 128 bytes of other fields (no pending entry, the
 * flag and the newest earlier message time); zstd stores no input in more than its bound (the input, 1/256 of it, and
 * a 2,048th of what the input falls short of 128 KiB), and the record's base64 adds a third. The filters' text
 * compresses less as they fill, so the state grows toward this as a session does: one fixed allowance for a record.
 */
export const TURN_PERSISTENCE_STORED_MAX_BYTES = (() => {
	const raw = 2 * EMPTY_PERSISTENCE_FILTER.length + 128;
	const compressed = raw + (raw >> 8) + ((128 * 1024 - raw) >> 11);
	return 4 * Math.ceil(compressed / 3);
})();

function isPersistenceFilter(value: unknown): value is string {
	if (typeof value !== "string" || value.length !== EMPTY_PERSISTENCE_FILTER.length) return false;
	const bytes = Buffer.from(value, "base64");
	return bytes.length === PERSISTENCE_FILTER_BYTES && bytes.toString("base64") === value;
}

function persistenceFilter(filter: Uint8Array, value: string, write: boolean): boolean {
	const h1 = Bun.hash.murmur32v3(value, 0);
	const h2 = Bun.hash.murmur32v3(value, 1);
	for (let n = 0; n < 7; n++) {
		const bit = (h1 + n * h2) % (PERSISTENCE_FILTER_BYTES * 8);
		const byte = bit >>> 3;
		const mask = 1 << (bit & 7);
		if (write) filter[byte] = filter[byte]! | mask;
		else if ((filter[byte]! & mask) === 0) return false;
	}
	return true;
}

function persistenceContent(message: AgentMessage): string | undefined {
	const raw = message.role === "fileMention" ? message.files : "content" in message ? message.content : undefined;
	if (raw === undefined) return undefined;
	const key = sessionMessagePersistenceKey(message);
	if (key === undefined) return undefined;
	return `${key}\0${JSON.stringify(raw)}\0${message.role === "assistant" ? (message.errorMessage ?? "") : ""}`;
}

/** A query of {@link turnPersistenceReducer} by key: is an entry with `key` on the branch, with the stamp asked about? */
export interface PersistenceKeyQuery {
	readonly key: string;
	/**
	 * The stamp of the message asked about ({@link isReplyOutsideRuns}): an entry with the key counts only when its stamp
	 * is the same. Absent reads as not stamped, as a reply stored without the stamp does.
	 */
	readonly outsideRuns?: boolean;
}

/**
 * The persistence reader's loaded branch and filters of earlier keys. Bodies are read only by bound (at compaction)
 * or by the same rare content comparison as the original reader, never by a forward step over cold messages.
 */
export const turnPersistenceReducer: SessionReducer<
	PersistenceState,
	{ present: boolean; beforeCut: number | null },
	PersistenceKeyQuery | { readonly message: AgentMessage } | { readonly cutEntryId: string | null }
> = {
	id: "core.turn-persistence",
	version: 2,
	scope: "path",
	retains: "the loaded tail and two packed 4 KiB filters of pre-cut keys and contents; possible matches fence",
	init: () => ({
		keys: EMPTY_PERSISTENCE_FILTER,
		contents: EMPTY_PERSISTENCE_FILTER,
		pending: [],
		bounded: false,
		beforeCut: null,
	}),
	step(state, entry) {
		state.pending.push(entry);
	},
	bound(state) {
		const keys = Buffer.from(state.keys, "base64");
		const contents = Buffer.from(state.contents, "base64");
		for (const entry of state.pending) {
			if (entry.type !== "message") continue;
			const time = entry.message.timestamp;
			if (Number.isFinite(time)) state.beforeCut = Math.max(state.beforeCut ?? time, time);
			const key = sessionMessagePersistenceKey(entry.message);
			if (key !== undefined) persistenceFilter(keys, key, true);
			const content = persistenceContent(entry.message);
			if (content !== undefined) persistenceFilter(contents, content, true);
		}
		return {
			keys: keys.toString("base64"),
			contents: contents.toString("base64"),
			pending: [],
			bounded: true,
			beforeCut: state.beforeCut,
		};
	},
	read(state, _now, query) {
		if ("cutEntryId" in query) {
			if (query.cutEntryId === null) return { present: false, beforeCut: null };
			const cut = state.pending.findIndex(entry => entry.id === query.cutEntryId);
			if (cut === -1) throw pastReducerBound(turnPersistenceReducer, "the persistence window starts before the cut");
			let beforeCut = state.beforeCut;
			for (let index = 0; index < cut; index++) {
				const entry = state.pending[index]!;
				if (entry.type === "message" && Number.isFinite(entry.message.timestamp)) {
					beforeCut = Math.max(beforeCut ?? entry.message.timestamp, entry.message.timestamp);
				}
			}
			return { present: false, beforeCut };
		}
		const key = "key" in query ? query.key : sessionMessagePersistenceKey(query.message);
		if (key === undefined) return { present: false, beforeCut: null };
		for (let index = state.pending.length - 1; index >= 0; index--) {
			const entry = state.pending[index]!;
			if (entry.type !== "message" || sessionMessagePersistenceKey(entry.message) !== key) continue;
			// A reply from outside the agent's runs and a run's reply are two replies even when the key, the content and
			// the error text agree: the stamp stored with each says whose it is ({@link isReplyOutsideRuns}). Read as one,
			// the run's reply is never written, and every context read back from the journal holds only the stamped one.
			// A query by key alone asks for the stamp it names.
			if (
				"key" in query
					? isReplyOutsideRuns(entry.message) === (query.outsideRuns === true)
					: sameMessageContent(entry.message, query.message) &&
						(entry.message.role !== "assistant" ||
							query.message.role !== "assistant" ||
							(entry.message.errorMessage === query.message.errorMessage &&
								isReplyOutsideRuns(entry.message) === isReplyOutsideRuns(query.message)))
			)
				return { present: true, beforeCut: null };
		}
		if (!state.bounded) return { present: false, beforeCut: null };
		const content = "message" in query ? persistenceContent(query.message) : undefined;
		// An exact pre-cut duplicate set both its key bits and its content bits at the bound, so the content query may
		// answer absent when either filter excludes it; only a match in both can be an older duplicate.
		const keys = Buffer.from(state.keys, "base64");
		const possiblyOlder =
			"key" in query
				? persistenceFilter(keys, key, false)
				: content !== undefined &&
					persistenceFilter(keys, key, false) &&
					persistenceFilter(Buffer.from(state.contents, "base64"), content, false);
		if (possiblyOlder)
			throw pastReducerBound(turnPersistenceReducer, "an older message may match this persistence query");
		return { present: false, beforeCut: null };
	},
	validate: (state): state is PersistenceState =>
		isRecord(state) &&
		typeof state.bounded === "boolean" &&
		(state.beforeCut === null || (typeof state.beforeCut === "number" && Number.isFinite(state.beforeCut))) &&
		Array.isArray(state.pending) &&
		state.pending.every(
			entry =>
				isRecord(entry) &&
				typeof entry.id === "string" &&
				typeof entry.type === "string" &&
				(entry.type !== "message" || (isRecord(entry.message) && typeof entry.message.role === "string")),
		) &&
		isPersistenceFilter(state.keys) &&
		isPersistenceFilter(state.contents),
};

/**
 * The last message of a branch, tool results aside: its entry id and, for an assistant reply, its
 * {@link sessionMessagePersistenceKey}. A rebuilt context keeps a continue reminder only right after the turn it
 * continues, so this message decides whether the reminder is recorded (`TurnRecovery`).
 */
export interface LastMessage {
	entryId: string;
	assistantKey?: string;
}

/** The {@link LastMessage} `entry` makes when it ends a branch, `undefined` for an entry that does not count. */
export function lastMessageOf(entry: SessionEntry): LastMessage | undefined {
	if (entry.type === "custom_message") return { entryId: entry.id };
	if (entry.type !== "message" || entry.message.role === "toolResult") return undefined;
	if (entry.message.role !== "assistant") return { entryId: entry.id };
	return { entryId: entry.id, assistantKey: sessionMessagePersistenceKey(entry.message) };
}

/**
 * {@link LastMessage} as a fold over the branch, so a session read from its newest compaction on reads it from the
 * compaction's resume record and the entries after the cut, without a walk past the cut.
 */
export const lastMessageReducer: SessionReducer<{ last?: LastMessage }, LastMessage | undefined> = {
	id: "core.last-message",
	version: 1,
	scope: "path",
	retains: "the entry id of the branch's last message, tool results aside, and an assistant reply's persistence key",
	init: () => ({}),
	step(state, entry) {
		const last = lastMessageOf(entry);
		if (last) state.last = last;
	},
	read: state => state.last,
	validate: (state): state is { last?: LastMessage } =>
		isRecord(state) &&
		(state.last === undefined ||
			(isRecord(state.last) &&
				typeof state.last.entryId === "string" &&
				(state.last.assistantKey === undefined || typeof state.last.assistantKey === "string"))),
};

/**
 * Outcome of {@link planTurnPersistence}.
 *
 * `ok` lists the turn-message indices that still need to be appended (in
 * order). `out-of-order` reports the first message whose later sibling is
 * already persisted — the caller bails so it does not silently splice a
 * stale message between newer entries on the live branch.
 */
export type TurnPersistencePlan =
	| { kind: "ok"; toPersist: readonly number[] }
	| { kind: "out-of-order"; messageIndex: number };

/**
 * Decide what to do with a turn's messages relative to what's already on the
 * branch, in a single pass over the pre-computed keys.
 *
 * @param turnKeys persistence keys for each turn message, in the order the
 *   agent loop emitted them. `undefined` slots represent messages with no
 *   persistence key (skipped silently).
 * @param persistedKeys the snapshot of persistence keys currently on the
 *   branch (built once per call from {@link sessionMessagePersistenceKey} for
 *   each persisted message entry).
 *
 * The check is O(n²) over turn messages — but `n` here is the size of one
 * turn (a handful of tool results), not the size of the branch. That's the
 * point of this refactor: the expensive O(branch) work happens exactly once,
 * inside the caller's snapshot loop, not per-comparison.
 */
export function planTurnPersistence(
	turnKeys: readonly (string | undefined)[],
	persistedKeys: ReadonlySet<string>,
): TurnPersistencePlan {
	const toPersist: number[] = [];
	for (let index = 0; index < turnKeys.length; index++) {
		const key = turnKeys[index];
		// Slots without a persistence key (non-persistent roles like `custom` /
		// `hookMessage`) take other branches in `SessionManager` — they are not
		// our responsibility to append, and they cannot violate ordering because
		// they have no identity on the branch.
		if (key === undefined) continue;
		if (persistedKeys.has(key)) continue;
		for (let later = index + 1; later < turnKeys.length; later++) {
			const laterKey = turnKeys[later];
			if (laterKey !== undefined && persistedKeys.has(laterKey)) {
				return { kind: "out-of-order", messageIndex: index };
			}
		}
		toPersist.push(index);
	}
	return { kind: "ok", toPersist };
}
