import type { SessionEntry } from "./session-entries";

/** How many changes back {@link EntryChanges.since} can name what changed. */
const REMEMBERED_CHANGES = 64;

/**
 * The changes made in place to a session's entries, all but prunes (`SessionManager.notifyPruned`). Managers that hold
 * the same entry objects share one: a clone (`cloneCurrentSession`) has the owner's, a restored state brings its own.
 * An edit through either manager changes what both read, while each keeps answers of its own.
 */
export class EntryChanges {
	/** Bumped by every change. */
	count = 0;
	/** Bumped by each change that can reach any field: all but a patch's, which sets only the fields of `EntryPatch`. */
	edits = 0;
	/** Bumped by each edit that changed what an entry counts toward the usage totals, and by one that names no entry. */
	usageEdits = 0;
	/** The newest changes, oldest first. Weak: a manager can outlive the session whose entries it changed. */
	#remembered: { count: number; entries: WeakRef<SessionEntry>[] }[] = [];
	/** {@link count} at the newest change whose entries are not known: it named none, or too many followed it. */
	#unknown = 0;

	/** Patches or a store's own upkeep changed `entries`. */
	notePatched(entries: Iterable<SessionEntry>): void {
		this.count++;
		this.#remembered.push({ count: this.count, entries: Array.from(entries, entry => new WeakRef(entry)) });
		if (this.#remembered.length > REMEMBERED_CHANGES) this.#unknown = this.#remembered.shift()!.count;
	}

	/** Any field of `entries` may have changed; of any entry when none is named. */
	noteEdited(entries?: Iterable<SessionEntry>): void {
		this.edits++;
		if (entries) {
			this.notePatched(entries);
			return;
		}
		this.count++;
		this.usageEdits++;
		this.#unknown = this.count;
		this.#remembered.length = 0;
	}

	/** The entries changed since {@link count} was `count`; undefined when that is not known. */
	since(count: number): SessionEntry[] | undefined {
		if (count < this.#unknown) return undefined;
		const changed: SessionEntry[] = [];
		for (let index = this.#remembered.length - 1; index >= 0; index--) {
			const change = this.#remembered[index]!;
			if (change.count <= count) break;
			for (const held of change.entries) {
				const entry = held.deref();
				if (entry) changed.push(entry);
			}
		}
		return changed;
	}
}
