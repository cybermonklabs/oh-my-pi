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
	 * After a write of the owner whose outcome is unknown (an ambiguous request, CHAIN9 section 8), the pin it held
	 * before: the pin itself then names no revision ({@link NO_JOURNAL_TAG}) until the request's settle answers. The
	 * pending request lives in the storage's path queue, not in the pin.
	 */
	readonly unknown?: JournalPin;
}

/**
 * The token of one pin slot (a path and an owner), also of a slot that holds no pin: a new object each time a change
 * from outside the owner's write path replaces the slot (`pinRevision`, `unpinRevision`, `pinSameBytes`). Compared by
 * identity only.
 */
export type PinToken = object;

/** What a request expects of a row it may replace: its revision, no row (`"absent"`), or anything (`"any"`). */
export type RequestExpectation = JournalRevision | "any";

/**
 * One logical journal write, formed before its first attempt and immutable until it is decided (CHAIN9 section 1):
 * `id`, 32 lower-case hex digits (128 random bits); `tokens`, the frozen token of each slot (path, the request's
 * owner) it may update; `expect`, the frozen expectation of each row it may replace, captured once (from the owner's
 * pin when the request is formed, else by the first attempt that reaches the row locks, {@link JournalWriteBase.onBase}).
 * Every attempt carries the same request; it commits one receipt.
 */
export interface SessionWriteRequest {
	readonly id: string;
	readonly tokens: ReadonlyMap<string, PinToken>;
	readonly expect: ReadonlyMap<string, RequestExpectation>;
}

/** The form of a request id: 32 lower-case hex digits. */
export const REQUEST_ID_RE = /^[0-9a-f]{32}$/;

/** A fresh request id: 128 random bits as 32 lower-case hex digits. */
export function newRequestId(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
}

/** One `{size, tag}` pair of a request's result; `size` -1 for a removed row, with no tag. */
export interface RequestRevision {
	readonly size: number;
	readonly tag?: JournalTag;
}

/**
 * A request's result, as its receipt records it (the 14.2 keys of r6 section 10): every kind the `{size, tag}` of the
 * path it left (`size` -1 removed); an append adds `at` (where its first byte landed) and `bytes`; a move adds `dst`;
 * a delete records `count` and `paths_sha256` ({@link deletePathsDigest}) in its receipt, and gives the caller
 * `paths`, every path it removed, from the request's frozen set (never stored).
 */
export interface RequestResult extends RequestRevision {
	readonly at?: number;
	readonly bytes?: number;
	readonly dst?: RequestRevision;
	readonly count?: number;
	readonly paths_sha256?: string;
	readonly paths?: readonly string[];
}

/**
 * A journal write's outcome: `written`, the commit proof of the attempt that ran the mutation; `replayed`, a receipt's
 * `done` (always historical: it installs no authority over the current row).
 */
export interface JournalOutcome {
	readonly outcome: "written" | "replayed";
	readonly result: RequestResult;
}

/**
 * The digest a delete's receipt stores of the paths it removed: the lower-case hex SHA-256 of the UTF-8 bytes of
 * `JSON.stringify(paths)`, the paths sorted by their UTF-8 bytes (`Buffer.compare`). JSON escapes every character a
 * path may hold, so the encoding is one-to-one (CHAIN9 section 3).
 */
export function deletePathsDigest(paths: readonly string[]): string {
	const sorted = [...paths].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
	return new Bun.CryptoHasher("sha256").update(Buffer.from(JSON.stringify(sorted), "utf8")).digest("hex");
}

/**
 * A settle's answer (CHAIN9 section 4): `void` (no receipt was there, so the settle inserted `void`, or one was
 * `void`); `done` with the result the receipt records; `unknown` with what kept the settle from deciding (it could not
 * run, lost its own reply, or met a store fault).
 */
export type RequestSettle =
	| { readonly state: "void" }
	| { readonly state: "done"; readonly result: RequestResult }
	| { readonly state: "unknown"; readonly cause: unknown };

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
 * A journal write's `admit()` (CHAIN9 section 7: its pin tokens, then its publish guard) answered false at the
 * `COMMIT` hand-off: the attempt rolled back before its `COMMIT` was handed over (`not sent`). The storage that gave
 * `admit` turns it into its pinned refusal, or, when the publish guard refused, answers the publish as cancelled. A
 * write that fails after such a refusal with an error of its own (a streamed write's staging cleanup the database
 * refused) rejects with that error instead.
 */
export class JournalAdmissionRefused extends Error {
	constructor() {
		super(
			"SqlSessionStorage: the write's admit() (its pin tokens or its publish guard) refused it before its COMMIT, so it rolled back",
		);
		this.name = "JournalAdmissionRefused";
	}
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
	 * The request this write's transaction carries (CHAIN9 section 1), one per transaction: a backend that takes
	 * receipts runs its receipt gate first, compares every frozen expectation of `request.expect` under the row lock,
	 * and writes the request's receipt last, in the same transaction.
	 */
	readonly request?: SessionWriteRequest;
	/**
	 * Called in one synchronous step with the `COMMIT` hand-off (CHAIN9 section 7): false rolls the attempt back as a
	 * pinned refusal, before its `COMMIT` is handed over.
	 */
	readonly admit?: () => boolean;
	/**
	 * Called by the first attempt that reaches the row locks, before the `COMMIT` hand-off, for each row the request may
	 * replace and has no frozen expectation of yet: the revision that row holds under the lock (`absent` for none). The
	 * storage freezes it into the request (CHAIN9 section 3); it describes the row the attempt locked, whether or not
	 * the attempt commits. A delete calls it for every row of its target set, then `onTargets` once.
	 */
	readonly onBase?: (path: string, revision: JournalRevision) => void;
	/** A delete's first attempt that read its target set under the lock: the set is complete (see `onBase`). */
	readonly onTargets?: () => void;
	/**
	 * A delete whose target set is frozen in `request.expect`: every attempt compares that set under the lock, and is
	 * refused if a member changed or is gone, or another row now matches its prefix (CHAIN9 section 3).
	 */
	readonly frozenTargets?: boolean;
}
