/**
 * The one writer capability of a session journal.
 *
 * A {@link WriterLease} proves that this process holds a CONFIRMED writer claim on one session journal. Only this
 * module can make one, and only {@link confirmWriterClaim} does: for a claim the store answered held, never for an
 * optimistic claim whose statement is still running, and never for a claim the store counted held without its
 * ownership lease ({@link unleasedClaimError}).
 *
 * Every journal write (the append writer, a whole or atomic rewrite, a synchronous rewrite, the title slot, a
 * journal's move or delete) goes through {@link journalWrite}, which takes the lease, checks that it is current
 * ({@link WriterLease.assertCurrent}) and only then makes the raw write. The raw writes live in
 * `journal-raw-writes.ts`, which only this module imports (`.oxlintrc.json`). `SessionManager` holds its store as a
 * {@link SessionStore}, whose journal write methods cannot be called, so a direct write does not compile.
 *
 * Every lifecycle transition of a session (the start of an agent loop on it, a switch's adoption of its target, a
 * resume, an archive restore) takes the lease as a typed parameter. A lease the store loses, or that its holder
 * releases, closes, seals, switches away from or moves off, is revoked ({@link WriterLease.revoke}), and every later
 * use of it refuses.
 *
 * A lease also carries the caller's explicit opt-in to resume its session on a store that takes no ownership lease
 * ({@link WriterLease.consent}), bound by the mint to the lease's own session. {@link journalWrite} hands the lease
 * to the store with each write, and such a store checks the write against that consent (Redis inside the script that
 * writes): the key must still hold the session the opt-in named. The consent a write is checked against is always
 * its own lease's, never a lookup over managers or stores.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	rawCopyArtifactsDirectory,
	rawCopyJournal,
	rawCopyTranscriptTree,
	rawDeleteSessionWithArtifacts,
	rawDeleteSessionWithArtifactsIf,
	rawMoveAcrossDevices,
	rawMoveTranscriptTree,
	rawOpenWriter,
	rawRelocateArtifactsDirectory,
	rawRename,
	rawRenameDirectory,
	rawRestoreTranscripts,
	rawUnlink,
	rawUpdateSessionTitle,
	rawWriteLinesAtomic,
	rawWriteLinesSync,
	rawWriteText,
	rawWriteTextAtomic,
	rawWriteTextSync,
} from "./journal-raw-writes";
import {
	FileSessionStorage,
	SESSION_HEADER_PREFIX_BYTES,
	SessionLeaseLostError,
	type SessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	SessionWriterUnprovenError,
	sessionHeaderIdInPrefix,
	sessionLeaseId,
	type UnleasedResumeConsent,
	unleasedClaimError,
	unleasedConsentCovers,
	type WriteTextAtomicOptions,
} from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";
import type { TranscriptPlacement } from "./session-transcript-tree";

/** The methods of {@link SessionStorage} that write, move or delete a session journal. */
export type JournalWriteMethod =
	| "writeTextSync"
	| "writeLinesSync"
	| "updateSessionTitle"
	| "writeText"
	| "writeTextAtomic"
	| "writeLinesAtomic"
	| "rename"
	| "renameNoReplace"
	| "unlink"
	| "deleteSessionWithArtifacts"
	| "deleteSessionWithArtifactsIf"
	| "openWriter";

/** A journal write method as a {@link SessionStore} shows it: nothing can call it. */
type JournalWriteWithheld = (lease: never, ...rest: never[]) => never;

/**
 * What a reader of a session store sees: every read, claim and listing of {@link SessionStorage}, and none of its
 * journal writes. A {@link SessionStorage} and a {@link SessionStore} are each one; code that only reads a store
 * (a transcript reader, a registry that remembers where a transcript lives) takes this.
 */
export type SessionStorageReads = Omit<SessionStorage, JournalWriteMethod>;

/**
 * A session store with its journal writes withheld: every read, claim and listing of {@link SessionStorage}, and
 * each journal write method typed so that no call to it compiles. A journal write goes through {@link journalWrite}
 * with a {@link WriterLease}. It is not a `SessionStorage`: the journal write members of `SessionStorage` are
 * property signatures, which compare their parameters strictly, so a helper typed `SessionStorage` cannot take it.
 * A reader takes it as {@link SessionStorageReads}; code that builds a session manager on it takes it as
 * {@link SessionStoreInput}, and the manager mints its leases on it through a {@link WriterLeaseSource}.
 */
export type SessionStore = SessionStorageReads & {
	readonly [K in keyof Pick<SessionStorage, JournalWriteMethod>]: JournalWriteWithheld;
};

/**
 * What a session manager is built on: a full {@link SessionStorage}, or another manager's {@link SessionStore} (a
 * subagent's, an advisor's or a fork's manager on its parent's store). No journal write compiles on it either (the
 * store's write members take nothing); the manager built on it writes through {@link journalWrite} under the leases
 * it mints through a {@link WriterLeaseSource}.
 */
export type SessionStoreInput = SessionStorage | SessionStore;

/** `storage` as a {@link SessionStore}: the same object, with its journal writes withheld from the type. */
export function withholdJournalWrites(storage: SessionStorage): SessionStore {
	return storage as unknown as SessionStore;
}

/** The full store behind each {@link WriterLeaseSource} and each {@link WriterLease}: only this module reads it. */
const fullStores = new WeakMap<object, SessionStorage>();

/** The full store of `source`: the storage itself, or the one a {@link WriterLeaseSource} keeps. */
function storageOf(source: WriterLeaseSource | SessionStorage): SessionStorage {
	return source instanceof WriterLeaseSource ? (fullStores.get(source) as SessionStorage) : source;
}

/**
 * The full store behind a {@link SessionStore}, kept where nothing but this module can reach it: a holder of a
 * store with its journal writes withheld mints leases on it ({@link confirmWriterClaim}) through this, and writes
 * the files beside its journals ({@link writeSideFile}).
 */
export class WriterLeaseSource {
	/** The store with its journal writes withheld. */
	readonly store: SessionStore;

	/**
	 * A source on `storage`. A {@link SessionStore} is the very storage object it withholds writes from (see
	 * {@link withholdJournalWrites}), so a manager built on another manager's store mints on the same storage.
	 */
	constructor(storage: SessionStoreInput) {
		const full = storage as SessionStorage;
		fullStores.set(this, full);
		this.store = withholdJournalWrites(full);
	}
}

/** Why a {@link WriterLease} was revoked by its holder, rather than lost to another holder. */
export type WriterLeaseRevocation = "released" | "closed" | "sealed" | "switched" | "moved" | "superseded";

/**
 * A {@link WriterLease} its holder gave up (released, closed, sealed, switched away from, moved off): a write or a
 * transition under it refuses with this, and nothing is written.
 */
export class WriterLeaseRevokedError extends Error {
	readonly sessionId: string;
	readonly file: string;
	readonly why: WriterLeaseRevocation;

	constructor(sessionId: string, file: string, why: WriterLeaseRevocation) {
		super(`The writer lease of session ${sessionId} (${file}) was ${why}, so nothing may write under it.`);
		this.name = "WriterLeaseRevokedError";
		this.sessionId = sessionId;
		this.file = file;
		this.why = why;
	}
}

/** The one key of the module that lets a {@link WriterLease} be made: only this module holds it. */
const MINT: unique symbol = Symbol("WriterLease.mint");

/** Each {@link WriterLease}'s journal key, which only {@link retarget} changes. */
const leaseFiles = new WeakMap<WriterLease, string>();

/**
 * Each {@link WriterLease}'s moves of its journal that have not settled ({@link beginLeaseMove}), each from the key
 * the lease had when it began to the key it moves to. Until a move settles the journal is at one key or the other,
 * and the lease covers both, and the transcript tree of each. Moves nest: a relocation's move holds both keys while
 * the journal's own rename, and any rollback, runs inside it.
 */
const leaseMoves = new WeakMap<WriterLease, Array<{ readonly from: string; readonly to: string }>>();

/** The one key of {@link SessionCreationAttempt}: only this module makes one. */
const ATTEMPT: unique symbol = Symbol("SessionCreationAttempt.begin");

/**
 * One attempt at creating a session: the session id this process minted for it. No other process can name that id,
 * so this attempt is the only ground on which a claim the store counted held without its ownership lease can still
 * say that this process is the session's one writer. Made only by {@link beginSessionCreation}, so a caller-supplied
 * id (a launcher's chosen id, a resume, a session read from the store) never has one, and a second process given
 * that same id gets no lease at all.
 */
export class SessionCreationAttempt {
	/** The session id this attempt minted. */
	readonly sessionId: string;

	private constructor(key: typeof ATTEMPT, sessionId: string) {
		if (key !== ATTEMPT) throw new TypeError("A SessionCreationAttempt is made only by beginSessionCreation");
		this.sessionId = sessionId;
	}

	/** This module's mint, reachable only with its key; see {@link beginSessionCreation}. */
	static [ATTEMPT](sessionId: string): SessionCreationAttempt {
		return new SessionCreationAttempt(ATTEMPT, sessionId);
	}
}

/** Begin creating a session: the fresh id this process mints for it, and the attempt that id belongs to. */
export function beginSessionCreation(): SessionCreationAttempt {
	return SessionCreationAttempt[ATTEMPT](Bun.randomUUIDv7());
}

/**
 * What a {@link WriterLease} rests on. `confirmed`: a claim the store answered held with its ownership lease.
 * `fresh-attempt`: a claim the store counted held without its ownership lease (`unleasedClaimError`), on a session
 * whose id this process minted for the very attempt that holds the lease ({@link SessionCreationAttempt}).
 *
 * A `fresh-attempt` lease is provisional, never a standing exception: every use asks the store to prove the claim
 * again ({@link SessionStorage.proveWriterClaim}), so it stops being a lease the moment the store can answer. It
 * becomes `confirmed` when this claim takes the session's ownership lease, and it refuses — naming what it could
 * not prove, and writing nothing more — when any other claim for that id holds it, when the claim was released, or
 * when the store cannot prove it at all. While it is provisional, every resume, switch adoption, restore and
 * archive refuses it ({@link WriterLease.assertConfirmed}).
 */
export type WriterLeaseBasis = "confirmed" | "fresh-attempt";

interface WriterLeaseInit {
	readonly storage: SessionStorage;
	readonly sessionId: string;
	readonly file: string;
	readonly consent: string | undefined;
	readonly basis: WriterLeaseBasis;
	/** Why the claim holds no ownership lease, for a provisional (`fresh-attempt`) lease. */
	readonly unleased: Error | undefined;
	/** The claim's release: what the store proves a provisional lease by (`proveWriterClaim`). */
	readonly release: (() => void) | null | undefined;
}

/** Same journal key: exactly, or the same absolute path. */
function sameKey(a: string, b: string): boolean {
	return a === b || path.resolve(a) === path.resolve(b);
}

/**
 * Proof that this process holds a CONFIRMED writer claim on one session journal. Made only by
 * {@link confirmWriterClaim}: the constructor is private and refuses any call without this module's key, so neither
 * `new` nor a cast makes one elsewhere.
 */
export class WriterLease {
	/** The store the journal is in, with its journal writes withheld: a write goes through {@link journalWrite}. */
	readonly storage: SessionStore;
	/** The session whose journal this lease writes (its header id). */
	readonly sessionId: string;
	/** The lease the store holds it under: the parent session's for a subagent transcript (see `sessionLeaseId`). */
	readonly leaseId: string;
	/**
	 * The session the caller's explicit opt-in to resume on a store that takes no ownership lease named
	 * (`allowUnleasedResume`) when this lease was minted: always this lease's own {@link sessionId}, or `undefined`
	 * when the opt-in did not cover it (or there was none). Set once, by the mint ({@link confirmWriterClaim}), from
	 * the opt-in and the claim's session, so a bare `true` binds to the session claimed and an id binds to that
	 * session alone. A store that takes no ownership lease checks each write under this lease against it
	 * ({@link journalWrite}); a lifecycle transition that needs the opt-in (a resume, a restore) reads it here.
	 */
	readonly consent: string | undefined;
	/** The claim's release, which the store proves a provisional lease by; see {@link #prove}. */
	readonly #release: (() => void) | null | undefined;
	#basis: WriterLeaseBasis;
	#unleased: Error | undefined;
	#revoked: Error | undefined;

	private constructor(key: typeof MINT, init: WriterLeaseInit) {
		if (key !== MINT) throw new TypeError("A WriterLease is made only by confirmWriterClaim");
		fullStores.set(this, init.storage);
		leaseFiles.set(this, init.file);
		this.storage = withholdJournalWrites(init.storage);
		this.sessionId = init.sessionId;
		this.leaseId = sessionLeaseId(init.file) ?? init.sessionId;
		this.consent = init.consent;
		this.#basis = init.basis;
		this.#unleased = init.unleased;
		this.#release = init.release;
	}

	/** What the lease rests on; see {@link WriterLeaseBasis}. A provisional lease that proved itself is confirmed. */
	get basis(): WriterLeaseBasis {
		return this.#basis;
	}

	/** This module's mint, reachable only with its key; see {@link confirmWriterClaim}. */
	static [MINT](init: WriterLeaseInit): WriterLease {
		return new WriterLease(MINT, init);
	}

	/** The journal's key in {@link storage}. A move points it at the new key ({@link retarget}). */
	get file(): string {
		return leaseFiles.get(this) as string;
	}

	/** Why this lease is revoked, or `undefined` while it is current. */
	get revoked(): Error | undefined {
		if (this.#revoked) return this.#revoked;
		// The store found another holder: the lease is lost even before its holder heard of it.
		if (fullStores.get(this)?.sessionClaimLost?.(this.leaseId)) {
			this.#revoked = new SessionLeaseLostError(this.file, this.sessionId);
		}
		return this.#revoked;
	}

	/** Revoke this lease: every later use refuses with `reason`. Idempotent; the first reason wins. */
	revoke(reason: Error): void {
		this.#revoked ??= reason;
	}

	/**
	 * Prove a provisional (`fresh-attempt`) lease again, which every use of it does: `undefined` while it stands —
	 * the store took the session's ownership lease for this very claim, so the lease is confirmed from now on, or
	 * the store still holds this session's id exclusively beside its journal (`"exclusive"`), or it cannot answer
	 * at all and the lease rests on the attempt that minted the id, as it did when it was granted. Otherwise the
	 * refusal, naming what could not be proved: another claim for the id holds the ownership lease, the claim was
	 * released, the journal is another session's now, the hold beside it is no longer this process's, or the store
	 * cannot prove such a claim at all. A confirmed lease proves nothing again; its holder is already the store's.
	 */
	#prove(): Error | undefined {
		if (this.#basis === "confirmed") return undefined;
		const proof = proveClaim(fullStores.get(this), this.sessionId, this.file, this.#release);
		if (proof === "unproven" || proof === "exclusive") return undefined;
		if (proof !== "confirmed") return proof;
		this.#basis = "confirmed";
		this.#unleased = undefined;
		return undefined;
	}

	/**
	 * Refuse unless this lease is current and is the lease of session `sessionId` at `file`: throws the revocation
	 * reason when it is revoked (lost to another holder, or given up by its holder), else
	 * {@link SessionLeaseLostError} when `sessionId` or `file` is not the lease's. While the journal moves
	 * ({@link beginLeaseMove}), `file` may be the key it moves to as well as its own. A provisional lease is proved
	 * again here ({@link #prove}), so the write under it never outlives the proof it rests on.
	 */
	assertCurrent(sessionId: string, file: string): void {
		const revoked = this.revoked;
		if (revoked) throw revoked;
		const unproven = this.#prove();
		if (unproven) {
			this.revoke(unproven);
			throw unproven;
		}
		const covered = coveredKeys(this).some(key => sameKey(file, key));
		if (sessionId !== this.sessionId || !covered) throw new SessionLeaseLostError(file, sessionId);
	}

	/**
	 * {@link assertCurrent} for a resume, a switch adoption, a restore or an archive of session `sessionId` at
	 * `file`: also refuses a lease that is still provisional (`fresh-attempt`) with the reason its claim holds no
	 * ownership lease (`SessionLeaseUnavailableError`).
	 */
	assertConfirmed(sessionId: string, file: string): void {
		this.assertCurrent(sessionId, file);
		if (this.#basis !== "confirmed") throw this.#unleased ?? new SessionLeaseLostError(file, sessionId);
	}
}

/** How {@link confirmWriterClaim} confirms a claim. */
export interface WriterClaimOptions {
	/**
	 * The caller's explicit opt-in to resume on a store that takes no ownership lease (`allowUnleasedResume`): the
	 * lease's {@link WriterLease.consent} is the claim's session when it covers it.
	 */
	readonly allowUnleasedResume?: UnleasedResumeConsent;
	/**
	 * The attempt that minted this session's id, for a session its holder is creating now: a claim the store counted
	 * held without its ownership lease then gives a provisional `fresh-attempt` lease ({@link WriterLeaseBasis})
	 * rather than none. Without it such a claim gives no lease at all.
	 */
	readonly attempt?: SessionCreationAttempt;
}

/** A writer claim a caller took on a store: what {@link confirmWriterClaim} confirms. */
export interface WriterClaim {
	readonly sessionId: string;
	/** The journal key the claim was taken at. */
	readonly file: string;
	/**
	 * The release the store gave for the claim; `null` or `undefined` when the store refused it (another writer holds
	 * the session). A store that claims nothing (no `claimSession`, no `acquireSessionClaim`) has none to give.
	 */
	readonly release: (() => void) | null | undefined;
}

/** Whether `storage` claims sessions at all. */
function claims(storage: SessionStorage): boolean {
	return storage.claimSession !== undefined || storage.acquireSessionClaim !== undefined;
}

/**
 * Why `claim` is not (yet) a confirmed claim of `storage`, or `undefined` when it is: the refusal when the store
 * refused it or lost it to another holder ({@link SessionLeaseLostError}), the reason when the store counted it held
 * without its ownership lease ({@link unleasedClaimError}), and `"pending"` while its claim statement still runs.
 */
function unconfirmed(storage: SessionStorage, claim: WriterClaim): Error | "pending" | undefined {
	if (!claims(storage)) return undefined;
	if (!claim.release) return new SessionLeaseLostError(claim.file, claim.sessionId);
	const unleased = unleasedClaimError(claim.release);
	if (unleased) return unleased;
	if (storage.sessionClaimLost?.(sessionLeaseId(claim.file) ?? claim.sessionId)) {
		return new SessionLeaseLostError(claim.file, claim.sessionId);
	}
	if (storage.sessionClaimAnswered?.(claim.sessionId, claim.file) === false) return "pending";
	return undefined;
}

/**
 * Ask `storage` to prove the writer claim of `sessionId` at `file`, whose release is `release`
 * ({@link SessionStorage.proveWriterClaim}); the refusal when the store cannot prove such a claim at all.
 */
function proveClaim(
	storage: SessionStorage | undefined,
	sessionId: string,
	file: string,
	release: (() => void) | null | undefined,
): "confirmed" | "exclusive" | "unproven" | Error {
	const prove = storage?.proveWriterClaim;
	if (!storage || !prove || !release) {
		return new SessionWriterUnprovenError(
			sessionId,
			file,
			"its store cannot prove that this process is the only writer of a session it created",
		);
	}
	return prove.call(storage, sessionId, file, release);
}

/**
 * Make the lease of `claim` and check it with {@link WriterLease.assertCurrent}, the one check every use of a lease
 * makes: a claim that is not confirmed (`refusal`) makes a lease revoked with that refusal, which the check throws,
 * so no caller ever gets it.
 *
 * A claim the store counted held without its ownership lease gives a provisional lease only where this process can
 * show it is the session's one writer, and only from a store that can show it again on every use
 * (`proveWriterClaim`), so the lease ends the moment the store can answer. Either showing grounds it: the store
 * holds this session's id exclusively beside the journal it is creating (`"exclusive"`), whoever chose the id; or
 * this process minted the id for the attempt asking ({@link SessionCreationAttempt}), so no other process can name
 * it. Without one, such a claim gives no lease: the first check throws the store's reason, and nothing is written.
 */
function mint(
	storage: SessionStorage,
	claim: WriterClaim,
	options: WriterClaimOptions,
	refused: Error | undefined,
): WriterLease {
	const unleased = claim.release ? unleasedClaimError(claim.release) : undefined;
	const proof =
		unleased !== undefined && refused === unleased && storage.proveWriterClaim !== undefined
			? proveClaim(storage, claim.sessionId, claim.file, claim.release)
			: undefined;
	const minted = options.attempt?.sessionId === claim.sessionId;
	const provisional = proof === "exclusive" || (proof === "unproven" && minted);
	// The store took the ownership lease for this very claim as it was asked: the lease is a confirmed one.
	const confirmed = proof === "confirmed";
	const refusal = provisional || confirmed ? undefined : refused;
	// The opt-in binds to the claim's own session: a bare `true` to it, an id only when it is that id.
	const consent = unleasedConsentCovers(options.allowUnleasedResume, claim.sessionId) ? claim.sessionId : undefined;
	const lease = WriterLease[MINT]({
		storage,
		sessionId: claim.sessionId,
		file: claim.file,
		consent,
		basis: provisional ? "fresh-attempt" : "confirmed",
		unleased: provisional ? unleased : undefined,
		release: claim.release,
	});
	if (refusal) lease.revoke(refusal);
	lease.assertCurrent(claim.sessionId, claim.file);
	return lease;
}

/**
 * The ONLY way to get a {@link WriterLease}: confirm the writer claim `claim` a caller took on `source` and return
 * the lease of it. A claim the store answered held, and that holds its ownership lease, is confirmed; an optimistic
 * claim whose statement still runs (SQL `claimSession` on PostgreSQL or MySQL) is confirmed by waiting for the
 * store's answer (`confirmSessionClaim`). A store that claims nothing (Redis, a store without claims) has nothing to
 * confirm. `options.allowUnleasedResume` is the caller's explicit opt-in to resume on a store that takes no ownership
 * lease: the lease's {@link WriterLease.consent} is the claim's session when the opt-in covers it.
 *
 * Rejects, with nothing written and the claim still the caller's to release: {@link SessionLeaseLostError} when the
 * store refused the claim or lost it to another holder; the store's reason
 * (`SessionLeaseUnavailableError`) when it counted the claim held without its ownership lease, a claim statement that
 * failed included.
 */
export async function confirmWriterClaim(
	source: WriterLeaseSource | SessionStorage,
	claim: WriterClaim,
	options: WriterClaimOptions = {},
): Promise<WriterLease> {
	const storage = storageOf(source);
	let refusal = unconfirmed(storage, claim);
	if (refusal === "pending") {
		try {
			if (claim.release && storage.confirmSessionClaim) {
				await storage.confirmSessionClaim(claim.sessionId, claim.file, claim.release);
			}
			refusal = unconfirmed(storage, claim);
		} catch (error) {
			refusal = error instanceof Error ? error : new Error(String(error));
		}
		if (refusal === "pending") refusal = new SessionLeaseLostError(claim.file, claim.sessionId);
	}
	return mint(storage, claim, options, refusal);
}

/**
 * {@link confirmWriterClaim} where the store's answer is already final (file and memory storage, whose
 * `claimSession` answers at once, a SQL claim whose statement has answered, a store that claims nothing): the lease,
 * or `undefined` while the claim is not confirmed (refused, lost, counted held without its ownership lease, or its
 * statement still running). A caller that can wait for a pending claim uses {@link confirmWriterClaim}.
 */
export function confirmWriterClaimNow(
	source: WriterLeaseSource | SessionStorage,
	claim: WriterClaim,
	options: WriterClaimOptions = {},
): WriterLease | undefined {
	const storage = storageOf(source);
	const refusal = unconfirmed(storage, claim);
	if (refusal === "pending") return undefined;
	try {
		return mint(storage, claim, options, refusal);
	} catch {
		return undefined;
	}
}

/** Point `lease` at the journal's new key after a move of the journal under it. */
export function retarget(lease: WriterLease, file: string): void {
	lease.assertCurrent(lease.sessionId, lease.file);
	leaseFiles.set(lease, file);
}

/**
 * Move `lease` with its journal, from its key to `to`. While the move runs the journal is at one key or the other
 * (the rename has landed or not), and the lease covers both: a write goes to the key the journal is at, under it.
 * The returned settle ends the move: once the journal landed at `to` (`true`) the lease is the journal's there, as
 * after {@link retarget}; otherwise it stays at its key. Refuses a lease that is not current.
 */
export function beginLeaseMove(lease: WriterLease, to: string): (landed: boolean) => void {
	lease.assertCurrent(lease.sessionId, lease.file);
	const move = { from: lease.file, to };
	const moves = leaseMoves.get(lease) ?? [];
	moves.push(move);
	leaseMoves.set(lease, moves);
	return landed => {
		const at = moves.indexOf(move);
		if (at !== -1) moves.splice(at, 1);
		if (landed) leaseFiles.set(lease, to);
	};
}

/** The journal keys `lease` covers: its own, and both ends of each of its moves that has not settled. */
function coveredKeys(lease: WriterLease): string[] {
	return [lease.file, ...(leaseMoves.get(lease) ?? []).flatMap(move => [move.from, move.to])];
}

/** The transcript tree (artifacts directory) of the journal key `file`, or `undefined` for a key that is no journal. */
function treeOf(file: string): string | undefined {
	return file.endsWith(".jsonl") ? file.slice(0, -".jsonl".length) : undefined;
}

/** Whether `dir` is the transcript tree of the journal key `file`. */
function isTreeOf(file: string, dir: string): boolean {
	const tree = treeOf(file);
	return tree !== undefined && sameKey(tree, dir);
}

/** Whether `key` lies inside the directory `dir`. */
function isInside(key: string, dir: string | undefined): boolean {
	return dir !== undefined && path.resolve(key).startsWith(`${path.resolve(dir)}${path.sep}`);
}

/** Refuse unless `dir` is the transcript tree of a journal key `lease` covers: a session's tree is its lease's. */
function assertOwnTree(lease: WriterLease, sessionId: string, dir: string): void {
	if (!coveredKeys(lease).some(key => isTreeOf(key, dir))) throw new SessionLeaseLostError(dir, sessionId);
}

/** Refuse unless `lease` is moving its journal from the key whose tree is `fromDir` to the one whose tree is `toDir`. */
function assertMovingTrees(lease: WriterLease, sessionId: string, fromDir: string, toDir: string): void {
	const moving = (leaseMoves.get(lease) ?? []).some(move => isTreeOf(move.from, fromDir) && isTreeOf(move.to, toDir));
	if (!moving) throw new SessionLeaseLostError(toDir, sessionId);
}

/** Refuse unless the transcript `placement` moved from the tree of one of `lease`'s moves to the tree it moves to. */
function assertMovedWithin(lease: WriterLease, sessionId: string, placement: TranscriptPlacement): void {
	const within = (leaseMoves.get(lease) ?? []).some(
		move => isInside(placement.from, treeOf(move.from)) && isInside(placement.to, treeOf(move.to)),
	);
	if (!within) throw new SessionLeaseLostError(placement.to, sessionId);
}

/**
 * Refuse unless `lease` is moving its journal to `to` ({@link beginLeaseMove}): a journal moves only with its lease,
 * to the key the lease moves to.
 */
function assertMovingTo(lease: WriterLease, sessionId: string, to: string): void {
	const moving = (leaseMoves.get(lease) ?? []).some(move => sameKey(move.to, to));
	if (!moving) throw new SessionLeaseLostError(to, sessionId);
}

/** Revoke `lease`, when there is one, as given up by its holder (`why`). */
export function revokeLease(lease: WriterLease | undefined, why: WriterLeaseRevocation): void {
	lease?.revoke(new WriterLeaseRevokedError(lease.sessionId, lease.file, why));
}

/** One journal write: what {@link journalWrite} makes under a lease. */
export type JournalWrite =
	| {
			/** Open the journal's append writer: each append it takes checks the lease again. */
			readonly kind: "open-writer";
			readonly options?: { flags?: "a" | "w"; onError?: (err: Error) => void };
	  }
	| {
			/** Replace the journal with `lines` synchronously. */
			readonly kind: "lines-sync";
			readonly lines: Iterable<string>;
			readonly options?: SessionStorageWriteOptions;
	  }
	| {
			/** Replace the journal with `content` synchronously. */
			readonly kind: "text-sync";
			readonly content: string;
			readonly options?: SessionStorageWriteOptions;
	  }
	| {
			/** Replace the journal with `lines` in one atomic publish. */
			readonly kind: "lines-atomic";
			readonly lines: Iterable<string>;
			readonly options?: WriteTextAtomicOptions;
	  }
	| {
			/** Replace the journal with `content` in one atomic publish. */
			readonly kind: "text-atomic";
			readonly content: string;
			readonly options?: WriteTextAtomicOptions;
	  }
	| {
			/** Write the whole journal (a new journal's first bytes). */
			readonly kind: "text";
			readonly content: string;
	  }
	| { /** Write the journal's title slot. */ readonly kind: "title"; readonly update: SessionTitleUpdate }
	| {
			/**
			 * Move the journal to `to` in one rename. Only inside the lease's move to `to` ({@link beginLeaseMove}),
			 * whose settle points the lease at `to` once the move landed.
			 */
			readonly kind: "rename";
			readonly to: string;
			readonly noReplace: boolean;
	  }
	| {
			/**
			 * Move the journal to `to` across devices (file storage, whose rename cannot): a staged copy published at
			 * `to`, then the source removed. Only inside the lease's move to `to` ({@link beginLeaseMove}); the lease
			 * is checked again before each copy and before the publish, so a lease revoked meanwhile publishes nothing.
			 */
			readonly kind: "move-across-devices";
			readonly to: string;
	  }
	| {
			/**
			 * Move the session's transcript tree (its subagent transcripts and, on a key-indexed store with pattern
			 * `*`, its draft) from the tree of the journal's key to the tree of the key it moves to. Only inside the
			 * lease's move between those keys ({@link beginLeaseMove}); the lease is checked again before each move.
			 */
			readonly kind: "tree-move";
			readonly fromDir: string;
			readonly toDir: string;
			readonly pattern: string;
	  }
	| {
			/** Move back what a `tree-move` moved, newest first; only inside the lease's move they were moved in. */
			readonly kind: "tree-restore";
			readonly moved: readonly TranscriptPlacement[];
	  }
	| {
			/**
			 * Copy the transcripts under `fromDir` (another session's tree, which is only read) into `toDir`, the tree of
			 * a journal key the lease covers, never replacing one already there; the lease is checked before each copy.
			 */
			readonly kind: "tree-copy";
			readonly fromDir: string;
			readonly toDir: string;
			readonly pattern: string;
	  }
	| {
			/**
			 * Move the artifacts directory on disk (tool artifacts and, on file storage, the transcripts in it) from the
			 * tree of the journal's key to the tree of the key it moves to, by one rename or a merge into a directory
			 * already there. Only inside the lease's move between those keys.
			 */
			readonly kind: "artifacts-relocate";
			readonly fromDir: string;
			readonly toDir: string;
	  }
	| {
			/** Rename back an artifacts directory an `artifacts-relocate` renamed; only inside the lease's same move. */
			readonly kind: "artifacts-rename";
			readonly fromDir: string;
			readonly toDir: string;
	  }
	| {
			/** Copy another session's artifacts directory on disk into `toDir`, the tree of a key the lease covers. */
			readonly kind: "artifacts-copy";
			readonly fromDir: string;
			readonly toDir: string;
	  }
	| { /** Delete the journal and its artifacts. */ readonly kind: "delete" }
	| {
			/** Delete the journal and its artifacts when `shouldDelete` accepts its content (`undefined`: the store cannot). */
			readonly kind: "delete-if";
			readonly shouldDelete: (content: string) => boolean;
	  };

type JournalWriteOf<K extends JournalWrite["kind"]> = Extract<JournalWrite, { kind: K }>;

/**
 * Whether `writer`, an append writer {@link journalWrite} opened, writes under a lease its holder has since given up
 * (released, closed, sealed, switched away from, moved off): it refuses every append, and a later write opens a
 * writer under the lease it goes under then. A lease another holder took over is not given up: its writer's refusal
 * is that loss, which its holder recovers from.
 */
export function writerLeaseGivenUp(writer: SessionStorageWriter): boolean {
	return writer instanceof LeasedWriter && writer.leaseGivenUp();
}

/** An append writer that checks its lease before each append. */
class LeasedWriter implements SessionStorageWriter {
	readonly #lease: WriterLease;
	readonly #sessionId: string;
	readonly #file: string;
	readonly #writer: SessionStorageWriter;
	readonly appendSync?: (line: string) => void;
	readonly flushSync?: () => void;

	constructor(lease: WriterLease, sessionId: string, file: string, writer: SessionStorageWriter) {
		this.#lease = lease;
		this.#sessionId = sessionId;
		this.#file = file;
		this.#writer = writer;
		if (writer.appendSync) {
			this.appendSync = (line: string): void => {
				this.#lease.assertCurrent(this.#sessionId, this.#file);
				writer.appendSync?.(line);
			};
		}
		if (writer.flushSync) this.flushSync = () => writer.flushSync?.();
	}

	/** Whether the lease this writer appends under was given up by its holder; see {@link writerLeaseGivenUp}. */
	leaseGivenUp(): boolean {
		return this.#lease.revoked instanceof WriterLeaseRevokedError;
	}

	append(line: string): Promise<void> {
		try {
			this.#lease.assertCurrent(this.#sessionId, this.#file);
		} catch (error) {
			return Promise.reject(error);
		}
		return this.#writer.append(line);
	}

	flush(): Promise<void> {
		return this.#writer.flush();
	}

	isOpen(): boolean {
		return this.#writer.isOpen();
	}

	close(): Promise<void> {
		return this.#writer.close();
	}

	getError(): Error | undefined {
		return this.#writer.getError();
	}
}

/**
 * The ONE journal write function: check that `lease` is current and is session `sessionId`'s at `file`
 * ({@link WriterLease.assertCurrent}), then make `write` on the lease's store, handing the store the lease with it. A
 * lease that is revoked or not this journal's refuses with nothing written (the check throws, before any raw write).
 * The append writer it opens checks the lease again before each append. A store that takes no ownership lease checks
 * each write against the lease's {@link WriterLease.consent}: there is no other way to give a write a guard.
 */
export function journalWrite(
	lease: WriterLease,
	sessionId: string,
	file: string,
	write: JournalWriteOf<"open-writer">,
): SessionStorageWriter;
export function journalWrite(
	lease: WriterLease,
	sessionId: string,
	file: string,
	write: JournalWriteOf<"lines-sync" | "text-sync">,
): void;
export function journalWrite(
	lease: WriterLease,
	sessionId: string,
	file: string,
	write: JournalWriteOf<"delete-if">,
): Promise<boolean> | undefined;
export function journalWrite(
	lease: WriterLease,
	sessionId: string,
	file: string,
	write: JournalWriteOf<
		| "lines-atomic"
		| "text-atomic"
		| "text"
		| "title"
		| "rename"
		| "move-across-devices"
		| "tree-restore"
		| "artifacts-rename"
		| "artifacts-copy"
		| "delete"
	>,
): Promise<void>;
export function journalWrite(
	lease: WriterLease,
	sessionId: string,
	file: string,
	write: JournalWriteOf<"tree-move" | "tree-copy">,
): Promise<TranscriptPlacement[]>;
export function journalWrite(
	lease: WriterLease,
	sessionId: string,
	file: string,
	write: JournalWriteOf<"artifacts-relocate">,
): Promise<"renamed" | "merged">;
export function journalWrite(
	lease: WriterLease,
	sessionId: string,
	file: string,
	write: JournalWrite,
):
	| SessionStorageWriter
	| Promise<void>
	| Promise<boolean>
	| Promise<TranscriptPlacement[]>
	| Promise<"renamed" | "merged">
	| undefined
	| void {
	const check = writeCheck(lease, sessionId, file, write);
	try {
		check();
	} catch (error) {
		// A synchronous write throws; an asynchronous one rejects, as its raw write would.
		if (write.kind === "open-writer" || write.kind === "lines-sync" || write.kind === "text-sync") throw error;
		return Promise.reject<void>(error);
	}
	const storage = fullStores.get(lease) as SessionStorage;
	switch (write.kind) {
		case "move-across-devices":
			return rawMoveAcrossDevices(file, write.to, check);
		case "tree-move":
			return rawMoveTranscriptTree(storage, write.fromDir, write.toDir, write.pattern, check);
		case "tree-restore":
			return rawRestoreTranscripts(storage, write.moved, check);
		case "tree-copy":
			return rawCopyTranscriptTree(storage, write.fromDir, write.toDir, write.pattern, check);
		case "artifacts-relocate":
			return rawRelocateArtifactsDirectory(write.fromDir, write.toDir, check);
		case "artifacts-rename":
			return rawRenameDirectory(write.fromDir, write.toDir, check);
		case "artifacts-copy":
			return rawCopyArtifactsDirectory(write.fromDir, write.toDir, check);
		case "open-writer":
			return new LeasedWriter(lease, sessionId, file, rawOpenWriter(storage, lease, file, write.options));
		case "lines-sync":
			return rawWriteLinesSync(storage, lease, file, write.lines, write.options);
		case "text-sync":
			return rawWriteTextSync(storage, lease, file, write.content, write.options);
		case "lines-atomic":
			return rawWriteLinesAtomic(storage, lease, file, write.lines, write.options);
		case "text-atomic":
			return rawWriteTextAtomic(storage, lease, file, write.content, write.options);
		case "text":
			return rawWriteText(storage, file, write.content, lease);
		case "title":
			return rawUpdateSessionTitle(storage, lease, file, write.update);
		case "rename":
			return rawRename(storage, lease, file, write.to, write.noReplace);
		case "delete":
			return rawDeleteSessionWithArtifacts(storage, lease, file);
		case "delete-if":
			return rawDeleteSessionWithArtifactsIf(storage, lease, file, write.shouldDelete);
	}
}

/**
 * The check of one journal write, which {@link journalWrite} runs before the write and a write of several steps (a
 * move across devices, a tree's copy or move) runs again before each step: the lease is current and is session
 * `sessionId`'s at `file`; a journal's move goes only inside the lease's move to its destination; a tree's move only
 * inside the lease's move between the two trees; a copy only into the tree of a key the lease covers.
 */
function writeCheck(lease: WriterLease, sessionId: string, file: string, write: JournalWrite): () => void {
	const current = () => lease.assertCurrent(sessionId, file);
	switch (write.kind) {
		case "rename":
		case "move-across-devices":
			return () => {
				current();
				assertMovingTo(lease, sessionId, write.to);
			};
		case "tree-move":
		case "artifacts-relocate":
			return () => {
				current();
				assertMovingTrees(lease, sessionId, write.fromDir, write.toDir);
			};
		case "artifacts-rename":
			return () => {
				current();
				assertMovingTrees(lease, sessionId, write.toDir, write.fromDir);
			};
		case "tree-restore":
			return () => {
				current();
				for (const placement of write.moved) assertMovedWithin(lease, sessionId, placement);
			};
		case "tree-copy":
		case "artifacts-copy":
			return () => {
				current();
				assertOwnTree(lease, sessionId, write.toDir);
			};
		default:
			return current;
	}
}

/** Whether `file` names a session journal (a side file never does). */
function isJournalKey(file: string): boolean {
	return /\.jsonl(\.gz)?$/i.test(file);
}

/**
 * Write a file beside a session journal that is not a journal itself (a prompt draft, a draft-only marker): no
 * lease, since no journal changes. A journal key is refused: a journal is written under a lease
 * ({@link journalWrite}).
 */
export function writeSideFile(
	source: WriterLeaseSource | SessionStorage,
	file: string,
	content: string,
): Promise<void> {
	if (isJournalKey(file))
		return Promise.reject(new Error(`${file} is a session journal: it is written under a lease`));
	return rawWriteText(storageOf(source), file, content);
}

/** Remove a file beside a session journal that is not a journal itself; see {@link writeSideFile}. */
export function removeSideFile(source: WriterLeaseSource | SessionStorage, file: string): Promise<void> {
	if (isJournalKey(file))
		return Promise.reject(new Error(`${file} is a session journal: it is deleted under a lease`));
	return rawUnlink(storageOf(source), file);
}

/**
 * Promote `backup`, the orphaned backup of the session journal `primary`, back to `primary`. File storage's EPERM
 * rewrite moves the journal aside to a backup before it moves the new content into place; a crash between the two
 * leaves only the backup. The rename is a journal write: it runs under the lease of session `sessionId` (the backup's
 * header), claimed at `primary` and confirmed, which follows the journal to its backup and moves with it to `primary`.
 * So the backup of a rewrite another live process holds the session for stays where it is. Rejects, renaming
 * nothing, when the store refuses the claim or counts it held without its ownership lease.
 */
export async function recoverJournalBackup(
	source: WriterLeaseSource | SessionStorage,
	sessionId: string,
	backup: string,
	primary: string,
): Promise<void> {
	const storage = storageOf(source);
	// A writer claim: a journal this process writes meanwhile keeps its backup, as one another process holds does.
	const release = storage.acquireSessionClaim
		? await storage.acquireSessionClaim(sessionId, primary)
		: storage.claimSession?.(sessionId, primary, { writer: true });
	if (release === null) throw new SessionLeaseLostError(primary, sessionId);
	try {
		const lease = await confirmWriterClaim(storage, { sessionId, file: primary, release });
		// The journal is at its backup: the lease follows it there, then moves with it back to `primary`.
		retarget(lease, backup);
		const settle = beginLeaseMove(lease, primary);
		let landed = false;
		try {
			await journalWrite(lease, sessionId, backup, { kind: "rename", to: primary, noReplace: false });
			landed = true;
		} finally {
			settle(landed);
		}
	} finally {
		release?.();
	}
}

/** A copy of a session journal for inspection, made by {@link copyJournalForInspection}. */
export interface InspectionCopy {
	/** The copy's journal key, inside {@link dir}. */
	readonly file: string;
	/** The private directory the copy is in: one {@link copyJournalForInspection} made itself. */
	readonly dir: string;
	/** Remove the copy (on a store that keeps journals as rows, its rows), and the directory when this copy made it. */
	remove(): Promise<void>;
}

/** The private directories {@link copyJournalForInspection} made and has not removed: the only places a copy lands. */
const inspectionDirs = new Set<string>();

/**
 * Copy the session journal `from` of `storage` for inspection (`omp render` reads a session that may be live in
 * another process from such a copy), under no lease of the session it copies: inspection never claims that session,
 * and the copy is written only where no session's journal can be. It lands in a private directory this function
 * made itself (`mkdtemp`, mode 0700): at `to` when `to` is directly inside one it made and has not removed, else at
 * `from`'s name inside a new one. Any other `to` is refused and nothing is written. On a store that keeps journals
 * as rows, the copy is a row under the directory's key; on one whose writes are fenced by key, it is the one writer
 * of that key, so it declares a lease of its own there before it writes anything
 * ({@link SessionStorage.declareInspectionLease}), and its every write and its removal go under that lease, which
 * ends once the copy is removed. `undefined` when `from` is gone.
 */
export async function copyJournalForInspection(
	storage: SessionStorage,
	from: string,
	to?: string,
): Promise<InspectionCopy | undefined> {
	let dir: string;
	let made = false;
	if (to === undefined) {
		dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-inspect-"));
		inspectionDirs.add(dir);
		made = true;
		to = path.join(dir, path.basename(from));
	} else {
		dir = path.dirname(path.resolve(to));
		if (!inspectionDirs.has(dir)) {
			throw new Error(
				`Cannot copy ${from} for inspection to ${to}: a copy for inspection lands only in a private directory it made itself. Nothing was written.`,
			);
		}
	}
	const file = to;
	let releaseLease: (() => void) | undefined;
	const removeDir = async (): Promise<void> => {
		releaseLease?.();
		releaseLease = undefined;
		if (!made) return;
		inspectionDirs.delete(dir);
		await fs.promises.rm(dir, { recursive: true, force: true });
	};
	let copied: boolean;
	try {
		if (storage.declareInspectionLease) {
			// The copy's header names the session it copies: the lease expects it at the copy's key.
			const head = (await storage.readStoredHeads?.([from], SESSION_HEADER_PREFIX_BYTES))?.get(from);
			const declared = await storage.declareInspectionLease(sessionHeaderIdInPrefix(head ?? ""), file);
			if (!declared) {
				throw new Error(
					`Cannot copy ${from} for inspection to ${file}: the store refused the copy a lease of its own. Nothing was written.`,
				);
			}
			releaseLease = declared;
		}
		copied = await rawCopyJournal(storage, from, file);
	} catch (err) {
		await removeDir();
		throw err;
	}
	if (!copied) {
		await removeDir();
		return undefined;
	}
	return {
		file,
		dir,
		async remove() {
			// A file copy goes with its directory. A copy the store holds as rows is deleted from the store first, its
			// key as well where the store's session delete keeps it (memory storage deletes no session), under the
			// copy's own lease, which ends after that.
			try {
				if (!(storage instanceof FileSessionStorage)) {
					await rawDeleteSessionWithArtifacts(storage, undefined, file);
					if (await storage.exists(file)) await rawUnlink(storage, file);
				}
			} finally {
				await removeDir();
			}
		},
	};
}
