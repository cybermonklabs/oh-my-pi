/**
 * The revision of a session row on SQL storage (SQLREV unit S): its `byte_len` and its tag, so a write can be
 * refused when the row is no longer the one this process read. The tag is PostgreSQL's `xmin` of the row, and on
 * MySQL, MariaDB and SQLite the `write_id` column every write of this build sets. File, memory and Redis storage
 * compare no tag ({@link SessionStorageBackend.comparesTags} unset) and ignore every option that carries one.
 */

/** A row's tag: `x:<xmin>` on PostgreSQL; `w:<write_id>` elsewhere, `w:-` for a row whose `write_id` is `NULL`. */
export type JournalTag = string;

/** A tag that matches no row: a pin whose write had an unknown outcome refuses every later write with it. */
export const NO_JOURNAL_TAG: JournalTag = "none";

/** No row at the path, or a row's size in bytes (`byte_len`) and its tag. */
export type JournalRevision = "absent" | { readonly size: number; readonly tag: JournalTag };

/** Whether `a` and `b` name the same revision. A revision tagged {@link NO_JOURNAL_TAG} equals none. */
export function sameRevision(a: JournalRevision | undefined, b: JournalRevision | undefined): boolean {
	if (a === undefined || b === undefined) return false;
	if (a === "absent" || b === "absent") return a === b;
	return a.size === b.size && a.tag === b.tag && a.tag !== NO_JOURNAL_TAG;
}

/** The tag of a PostgreSQL row whose `xmin` reads `xmin` as text. */
export function xminTag(xmin: string): JournalTag {
	return `x:${xmin}`;
}

/** The tag of a MySQL, MariaDB or SQLite row whose `write_id` is `writeId`. */
export function writeIdTag(writeId: string | null): JournalTag {
	return writeId === null ? "w:-" : `w:${writeId}`;
}

/** A fresh `write_id`: 16 random bytes in base64url, 22 characters. */
export function newWriteId(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
}

/**
 * The base a write is compared against. `expectedTag` beside `expectedSize`
 * compares both on the row the write locks; without it a write compares what it compared before unit S.
 */
export interface JournalWriteBase {
	/** The row's `byte_len` the write expects; for a write that takes its size elsewhere, unset. */
	readonly expectedSize?: number | null;
	readonly expectedTag?: JournalTag;
	/** Set by the storage when the base is its pin ({@link IndexedSessionStorage}'s `pinRevision`). */
	readonly pinned?: boolean;
}
