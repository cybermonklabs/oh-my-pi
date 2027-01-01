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
import type { SessionEntry, SessionMessageEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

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
			// Two inputs of one millisecond can have the same words, and the caller's ID tells them apart.
			return `user:${message.timestamp}:${message.attribution ?? ""}${message.tag === undefined ? "" : `:${message.tag}`}`;
		case "developer":
			return `${message.role}:${message.timestamp}:${message.attribution ?? ""}`;
		case "fileMention":
			return `fileMention:${message.timestamp}`;
		default:
			return undefined;
	}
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

/** One branch view as far as {@link TurnPersistenceIndex} read it. */
interface PersistenceScan {
	/** {@link SessionManager.changeCount} at the last sync. */
	changes: number;
	/**
	 * `byKey` holds the message entries from here to `scanned`, and a lookup walks the older ones. It is the context's
	 * cut when `byKey` was begun; the split gives the same answers wherever it lies, so a cut that moves later is not
	 * followed.
	 */
	cut: number;
	scanned: number;
	byKey: Map<string, SessionMessageEntry[]>;
	/** The key each entry from `cut` to `scanned` was filed under; undefined for one that has none. */
	keys: (string | undefined)[];
	/** `byKey` was let go: the next sync begins it again at the cut of that time. */
	released: boolean;
	/** No message before `stamped`, which never lies before `cut`, is newer than this. */
	newestStamp: number;
	stamped: number;
}

/** Which messages the branch holds. A lookup answers for the branch as {@link sync} last read it. */
export class TurnPersistenceIndex {
	/** Kept with the branch view, so the index holds neither a branch the session left nor its entries. */
	readonly #scans = new WeakMap<readonly SessionEntry[], PersistenceScan>();
	#branch: WeakRef<readonly SessionEntry[]> | undefined;

	/** Reads `session`'s branch up to its end, on from where the last call stopped or an entry changed since. */
	sync(
		session: Pick<SessionManager, "getBranchView" | "getBranchFromCut" | "changeCount" | "firstChangedSince">,
	): void {
		const branch = session.getBranchView();
		const { changeCount } = session;
		if (this.#branch?.deref() !== branch) this.#branch = new WeakRef(branch);
		let scan = this.#scans.get(branch);
		if (!scan) {
			scan = {
				changes: changeCount,
				cut: 0,
				scanned: 0,
				byKey: new Map(),
				keys: [],
				released: true,
				newestStamp: Number.NEGATIVE_INFINITY,
				stamped: 0,
			};
			this.#scans.set(branch, scan);
		}
		if (scan.changes !== changeCount) {
			const first = session.firstChangedSince(scan.changes);
			scan.changes = changeCount;
			// A changed entry's old time stays in the newest: too late a time costs a walk and changes no answer.
			scan.stamped = Math.min(scan.stamped, first);
			while (scan.scanned > Math.max(first, scan.cut)) {
				scan.scanned--;
				const key = scan.keys.pop();
				if (key === undefined) continue;
				// The entries of a key are filed in branch order, so this one is its last.
				const entries = scan.byKey.get(key)!;
				entries.pop();
				if (entries.length === 0) scan.byKey.delete(key);
			}
		}
		if (scan.released) {
			scan.released = false;
			// An empty branch has no part to ask for: its first entry makes another view.
			scan.cut = branch.length === 0 ? 0 : branch.length - session.getBranchFromCut().length;
			scan.scanned = scan.cut;
		}
		for (; scan.stamped < scan.cut; scan.stamped++) {
			const entry = branch[scan.stamped]!;
			if (entry.type !== "message" || !Number.isFinite(entry.message.timestamp)) continue;
			scan.newestStamp = Math.max(scan.newestStamp, entry.message.timestamp);
		}
		for (; scan.scanned < branch.length; scan.scanned++) {
			const entry = branch[scan.scanned]!;
			const key = entry.type === "message" ? sessionMessagePersistenceKey(entry.message) : undefined;
			scan.keys.push(key);
			if (key === undefined || entry.type !== "message") continue;
			const entries = scan.byKey.get(key);
			if (entries) entries.push(entry);
			else scan.byKey.set(key, [entry]);
		}
	}

	/** Lets go of the keyed entries, some of which a compaction moved before its cut. The next lookup needs a sync. */
	releaseKeys(): void {
		const scan = this.#synced()?.scan;
		if (!scan) return;
		scan.released = true;
		scan.scanned = scan.cut;
		scan.byKey = new Map();
		scan.keys = [];
	}

	#synced(): { branch: readonly SessionEntry[]; scan: PersistenceScan } | undefined {
		const branch = this.#branch?.deref();
		const scan = branch && this.#scans.get(branch);
		return branch && scan ? { branch, scan } : undefined;
	}

	hasKey(message: AgentMessage): boolean {
		const key = sessionMessagePersistenceKey(message);
		const synced = this.#synced();
		if (key === undefined || !synced) return false;
		const { branch, scan } = synced;
		if (scan.byKey.has(key)) return true;
		if (Number.isFinite(message.timestamp) && message.timestamp > scan.newestStamp) return false;
		for (let index = 0; index < scan.cut; index++) {
			const entry = branch[index]!;
			if (entry.type === "message" && sessionMessagePersistenceKey(entry.message) === key) return true;
		}
		return false;
	}

	hasMessage(message: AgentMessage): boolean {
		const key = sessionMessagePersistenceKey(message);
		const synced = this.#synced();
		if (key === undefined || !synced) return false;
		const { branch, scan } = synced;
		const matches = (entry: SessionMessageEntry): boolean =>
			sameMessageContent(entry.message, message) &&
			(entry.message.role !== "assistant" ||
				message.role !== "assistant" ||
				entry.message.errorMessage === message.errorMessage);
		if (scan.byKey.get(key)?.some(matches)) return true;
		if (Number.isFinite(message.timestamp) && message.timestamp > scan.newestStamp) return false;
		for (let index = scan.cut - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type === "message" && sessionMessagePersistenceKey(entry.message) === key && matches(entry)) {
				return true;
			}
		}
		return false;
	}
}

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
