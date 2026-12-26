/**
 * The marks a cold entry carries (`COLD_ENTRY_MARKS` in `cold-message.ts`) are kept as an entry index
 * (`session-entry-indexes.ts`): they answer from memory until the session announces a change that may reach them. A
 * change that names an entry drops that entry's marks, and a change that names none drops the marks of every entry
 * the instance noted; the first read of a dropped mark records the entry's marks again from its fields. A new entry
 * list (an open, a reload, a splice of older history, a fork copy, a rollback) changes no entry's content, so the
 * marks stay. The session manager imports this module, so every manager has the index from its creation.
 */
import { dropChangedColdMarks } from "./cold-entries";
import type { SessionEntry } from "./session-entries";
import {
	registerSessionEntryIndex,
	type SessionEntryIndexHooks,
	type SessionEntryIndexKind,
} from "./session-entry-indexes";

export class ColdMarkChanges implements SessionEntryIndexHooks {
	/** The list this instance is over: it holds each entry noted at its position. */
	readonly #entries: readonly SessionEntry[];
	/**
	 * How many entries of `#entries`, from the first, were noted: once fresh instances over the same list replace this
	 * one, the entries appended to it are theirs.
	 */
	#notedCount = 0;

	constructor(entries: readonly SessionEntry[]) {
		this.#entries = entries;
	}

	note(_entry: SessionEntry, position: number): void {
		this.#notedCount = position + 1;
	}

	changed(entry: SessionEntry): void {
		dropChangedColdMarks(entry);
	}

	unknownChange(): void {
		for (let position = 0; position < this.#notedCount; position++) dropChangedColdMarks(this.#entries[position]!);
	}
}

export const coldMarkChanges: SessionEntryIndexKind<ColdMarkChanges> = {
	id: "core.cold-mark-changes",
	create: entries => new ColdMarkChanges(entries),
};

registerSessionEntryIndex(coldMarkChanges);
