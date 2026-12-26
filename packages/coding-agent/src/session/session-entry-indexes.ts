/**
 * Indexes over a session's entries that the session manager keeps current as its entries change, so a reader answers
 * from the index instead of walking every entry. Each registered kind gets one instance per manager, which goes with
 * the manager; this module keeps only the registry of kinds.
 *
 * The manager feeds each instance from passes and events it has anyway:
 * - when it replaces its entry list (an open, a reload, the older entries of a partial open, a fork copy, a captured
 *   state restored), it creates fresh instances over the new list, notes each entry of the new list in file order in
 *   the pass that builds that list, and swaps them in once the list is adopted;
 * - it notes each appended entry, at the leaf or off it;
 * - it tells `changed` about each entry a change names as its target, at the change: `patchEntries`,
 *   `updateEntryBody`, a collab guest's replicated patch record, the results a prune names, a runtime sanitize, the
 *   targets of the patch and prune records a load, the history join or a splice replays, and what a write's
 *   publication changes (a patch record emptied, a compaction's resume record set);
 * - it tells `changed` about an entry a direct write made whole out of the cold store not at the write but at the next
 *   re-cool or the next stale cut applied, when it takes the entries the store names;
 * - after a change that names no target (`rewriteEntries`, `notifyBodyMutated`, a splice of another writer's lines),
 *   it calls `unknownChange` on the current instances, then creates fresh instances and notes every entry again. A
 *   replacement of the list that changes no entry's content (an open, a reload, the older entries of a partial open,
 *   a fork copy, a rollback) creates fresh instances without that call.
 *
 * A caller that writes a field of an entry it reached through `getEntries` in place follows the write with
 * `patchEntries`, `updateEntryBody` or a change notice that names no target (`rewriteEntries`, `notifyBodyMutated`), as
 * the manager's reducer reads also require; an index never sees a write to a whole entry that is not announced.
 *
 * An instance reads the array its note positions address, in file order. The manager changes such an array only by
 * the appends it notes, and puts a new array in its place for any other change of the list. An instance that fresh
 * ones replaced still reads its array, which can grow past the entries it noted when the fresh ones address the same
 * array.
 */
import type { SessionEntry } from "./session-entries";

/** What the session manager calls on an index it keeps. */
export interface SessionEntryIndexHooks {
	/**
	 * `entry` sits at `position`, its index in file order in the list the instance was created over. Called in file
	 * order: for each entry of a new list, on a fresh instance, then once per append.
	 */
	note(entry: SessionEntry, position: number): void;
	/** `entry`, noted before, changed in place, and the change named it as its target. */
	changed?(entry: SessionEntry): void;
	/**
	 * Entries this instance noted may have changed in place, and the change named none of them. Called once, before
	 * fresh instances replace this one and note every entry again.
	 */
	unknownChange?(): void;
}

/** A kind of index: each session manager creates one instance of it. */
export interface SessionEntryIndexKind<T extends SessionEntryIndexHooks> {
	readonly id: string;
	/** A fresh instance over `entries`, the list in file order whose positions its notes name. */
	create(entries: readonly SessionEntry[]): T;
}

const kinds = new Map<string, SessionEntryIndexKind<SessionEntryIndexHooks>>();

/** Register `kind` for every session manager created from now on; a kind's module registers it as it loads. */
export function registerSessionEntryIndex<T extends SessionEntryIndexHooks>(kind: SessionEntryIndexKind<T>): void {
	if (kinds.has(kind.id) && kinds.get(kind.id) !== kind) {
		throw new Error(`A session entry index "${kind.id}" is registered already`);
	}
	kinds.set(kind.id, kind);
}

/** The registered kinds, in registration order. */
export function sessionEntryIndexKinds(): readonly SessionEntryIndexKind<SessionEntryIndexHooks>[] {
	return [...kinds.values()];
}
