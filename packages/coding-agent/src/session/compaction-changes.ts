/**
 * How many times the session manager announced each compaction changed in place, kept as an entry index
 * (`session-entry-indexes.ts`): what a reader derived from a compaction holds while the manager's instance of this
 * index and the entry's count are those it was derived under. A new entry list, or a change that names no entry,
 * brings a new instance. The session manager imports this module, so every manager has the index from its creation.
 */
import type { SessionEntry } from "./session-entries";
import {
	registerSessionEntryIndex,
	type SessionEntryIndexHooks,
	type SessionEntryIndexKind,
} from "./session-entry-indexes";

export class CompactionChanges implements SessionEntryIndexHooks {
	readonly #changes = new WeakMap<SessionEntry, number>();

	note(entry: SessionEntry): void {
		if (entry.type === "compaction") this.#changes.set(entry, 0);
	}

	changed(entry: SessionEntry): void {
		if (entry.type === "compaction") this.#changes.set(entry, (this.#changes.get(entry) ?? 0) + 1);
	}

	/** The changes this instance was told of for `entry`. */
	of(entry: SessionEntry): number {
		return this.#changes.get(entry) ?? 0;
	}
}

export const compactionChanges: SessionEntryIndexKind<CompactionChanges> = {
	id: "core.compaction-changes",
	create: () => new CompactionChanges(),
};

registerSessionEntryIndex(compactionChanges);
