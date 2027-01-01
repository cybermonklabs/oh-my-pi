/**
 * The revision of a session row on SQL storage: its `byte_len` and its tag, so a write can be
 * refused when the row is no longer the one this process read. The tag is PostgreSQL's `xmin` of the row, and on
 * MySQL, MariaDB and SQLite the `write_id` column every write of this build sets. File, memory and Redis storage
 * compare no tag ({@link SessionStorageBackend.comparesTags} unset) and ignore every option that carries one.
 */

import type { SessionTitleUpdate } from "./session-title-slot";

/** A row's tag: `x:<xmin>` on PostgreSQL; `w:<write_id>` elsewhere, `w:-` for a row whose `write_id` is `NULL`. */
export type JournalTag = string;

/**
 * A tag that matches no row: a pin that holds it refuses every later write that sends it. An owner's pin takes it
 * when a write changed the row and told no revision, when a read found the row is another writer's, and, until a
 * read settles it, after a write whose outcome is unknown.
 */
export const NO_JOURNAL_TAG: JournalTag = "none";

/** No row at the path, or a row's size in bytes (`byte_len`) and its tag. */
export type JournalRevision = "absent" | { readonly size: number; readonly tag: JournalTag };

/** Whether `a` and `b` name the same revision. A revision tagged {@link NO_JOURNAL_TAG} equals none. */
export function sameRevision(a: JournalRevision | undefined, b: JournalRevision | undefined): boolean {
	if (a === undefined || b === undefined) return false;
	if (a === "absent" || b === "absent") return a === b;
	return a.size === b.size && a.tag === b.tag && a.tag !== NO_JOURNAL_TAG;
}

/**
 * The title metadata a row holds beside its bytes, as a read of it found it or a write left it: `title` unset when
 * the row records none (its title columns empty, as on a row from an older build, which keeps its title in its
 * bytes). The title as a read returns it ({@link SessionStorageReadTitle}), so the two compare as they are.
 */
export interface JournalTitle {
	readonly title: SessionTitleUpdate | undefined;
}

/**
 * A revision an owner's pin holds ({@link SessionStorage.pinRevision}), with `stored` when the owner knows the bytes
 * the row holds at it: a SHA-256 hasher fed exactly those bytes, from the owner's own writes or the read it adopted.
 * It is never fed again: a later write's bytes go to a copy ({@link Bun.CryptoHasher.copy}). With `title` when the
 * owner knows the title metadata the row holds at it ({@link JournalTitle}). The pin is the owner's whole proof of
 * the row it left: a revision, its bytes and its title go in and out together.
 */
export interface JournalPin {
	readonly size: number;
	readonly tag: JournalTag;
	readonly stored?: Bun.CryptoHasher;
	readonly title?: JournalTitle;
	/**
	 * After a write of the owner whose outcome is unknown, the pin it held before: the pin itself then names no
	 * revision, and a read that finds this one proves the row is still the one the owner left.
	 */
	readonly unknown?: JournalPin;
	/**
	 * With `unknown`, the revisions appends of unknown outcome told they leave, read in their own transactions before
	 * their commits (a `write_id`, or on PostgreSQL the transaction's `xmin`), oldest first, each with the text its
	 * append sent ({@link LandedRevision}). A read that finds one proves that append committed and nothing changed the
	 * row since. A resend whose outcome is unknown adds the one it told, and keeps the others: whether it committed is
	 * not known.
	 */
	readonly landed?: readonly LandedRevision[];
	/**
	 * On the base a resend took from `landed`, for that write alone, never in the owner's pin: the text it sends
	 * again, which the row holds already. The bytes the write leaves are those past it.
	 */
	readonly resent?: string;
	/**
	 * `false` on a pin a read back took without proving that the row still begins with the bytes, and holds the
	 * title, of the pin before it: another writer may have changed what the owner held, so the owner holds the row's
	 * revision but not its contents. An append may use it, since it adds after whatever the row holds; a write that
	 * replaces the row's bytes or title may not, and is refused as a pinned refusal. An append keeps the mark on the
	 * pin it leaves. Unset: the owner holds what the row holds.
	 */
	readonly proved?: false;
}

/**
 * A revision an append of unknown outcome told it leaves ({@link JournalPin.landed}), and `text`, what it sent (a
 * batch's lines, joined). Only an append whose text starts with `text`, the owner's resend of those lines, takes it as
 * its base: an owner that took the lines back (a rolled-back batch, a restored snapshot) never sends them again, so a
 * row that holds them is no base of its later writes.
 */
export interface LandedRevision {
	readonly pin: JournalPin;
	readonly text: string;
}

/** The SHA-256 (hex) of the bytes `stored` holds, leaving `stored` as it is. */
export function storedDigest(stored: Bun.CryptoHasher): string {
	return stored.copy().digest("hex");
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
 * compares both on the row the write locks; without it a write compares the size alone, as before.
 */
export interface JournalWriteBase {
	/** The row's `byte_len` the write expects; for a write that takes its size elsewhere, unset. */
	readonly expectedSize?: number | null;
	readonly expectedTag?: JournalTag;
	/** Set by the storage when the base is its pin ({@link IndexedSessionStorage}'s `pinRevision`). */
	readonly pinned?: boolean;
	/**
	 * Set by the storage for a write a pin's owner makes ({@link IndexedSessionStorage}'s `pinRevision`). A backend
	 * that compares tags calls it in the write's own transaction, before its commit, for each path whose row the write
	 * changes, with the revision the row holds once the write commits: `absent` for a row it removes; for a move, the
	 * source and then the destination. Read under the row lock, so it is this write's own (its `write_id`, or on
	 * PostgreSQL its transaction's `xmin`). A write that committed left exactly the revisions it told, which become
	 * the owner's next base. A write whose outcome is unknown left them or nothing; one that changes nothing tells none.
	 * A write that sets the row's title metadata (a whole write, a title update) tells it as `title`; one that leaves
	 * it as it was (an append, a move) tells none.
	 */
	readonly onLeaves?: (path: string, revision: JournalRevision, title?: JournalTitle) => void;
	/**
	 * Set by the storage on a resend's base ({@link JournalPin.resent}): the text the write starts with, which the row
	 * the base names holds already. A backend that compares the base's tag under the row lock takes each of its lines
	 * as held whatever else it recorded of earlier attempts, finds where the row holds it, and sends only the rest.
	 */
	readonly resent?: string;
}
