import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, renameNoReplace } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getTerminalId } from "@oh-my-pi/pi-tui/ttyid";
import {
	getCustomSessionFilesDir,
	getSessionsDir,
	getTerminalSessionsDir,
	getWorktreesDir,
	hashPath,
	pathIsWithin,
	resolveEquivalentPath,
} from "@oh-my-pi/pi-utils/dirs";
import { isEexist, isEnoent, isEnotdir, isEnotempty } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { SessionTitleSlotEntry } from "./session-entries";
import { HEADER_UNREAD, isFullyQualifiedPath, readSessionHeaderSync } from "./session-loader";
import {
	defaultSessionStorage,
	heldJournalSpend,
	isSessionStoreWriteRefusal,
	rebindMovedSpendSidecar,
	recoverMovedSpendSidecar,
	type SessionStorage,
	tryAcquireSessionLease,
} from "./session-storage";
import { parseTitleSlotLine, serializeTitleSlot } from "./session-title-slot";

const migratedSessionRoots = new Set<string>();

/** Forget which sessions roots this process swept, as a new process would: tests start omp again in one process. */
export function resetSessionMigrationStateForTests(): void {
	migratedSessionRoots.clear();
}

/** Version of the legacy migration's rules. Each record the migration writes names the version that wrote it. */
const LEGACY_MIGRATION_VERSION = "3";
/** File in a bucket: for each rule that read its headers, the journals that rule kept there. */
const LEGACY_MIGRATION_MARKER = ".legacy-migration";
/** File in the sessions root: the version whose sweep of every bucket ran, and the buckets a later start visits again. */
const LEGACY_MIGRATION_DONE = ".legacy-migration-done";
/** File in a bucket: the sessions a migration moves out of it, which a start finishes before anything else there. */
const LEGACY_MIGRATION_INTENT = ".legacy-migration-intent";
/**
 * File in the sessions root: each bucket a start writes an intent record in, named there before that record is
 * written, so every later start finishes the record's moves first, whatever its cwd and whatever the done record says.
 */
const LEGACY_MIGRATION_INTENTS = ".legacy-migration-intents";
/** Lock in the sessions root: one process migrates at a time, and a start that cannot take it skips migration. */
const LEGACY_MIGRATION_LOCK = ".legacy-migration.lock";
/** Name a record has while it is written, beside the record: a write a crash cut short leaves only this name. */
const STAGED_SUFFIX = ".tmp";
/** Name beside a spend summary under which a move writes the summary it binds to the journal's new name. */
const SPEND_STAGED_SUFFIX = ".legacy-migration-spend";
/** Name beside a journal's new name under which a move keeps the file it replaces there until it is checked. */
const REPLACED_SUFFIX = ".legacy-migration-replaced";
/** Start of the name of the empty file a move makes in a bucket to learn whether another bucket name reaches it. */
const PROBE_PREFIX = ".legacy-migration-probe-";

/** A journal's spend summary, beside it. */
const SPEND_SIDECAR_RE = /^(.+\.jsonl)\.spend$/;
/**
 * The names a journal owns beside it, each derived from the journal's name as the session files name them: its
 * archived copy, its rewrite backups, its publish lock and gate, its staged writes, and the mark of a copy that did
 * not get it. A directory named for the journal's stem is its artifact directory.
 */
const JOURNAL_COMPANION_RES = [
	/^(.+\.jsonl)\.gz$/,
	/^(.+\.jsonl)\.(?:unpack-)?[0-9a-f]+\.bak$/,
	/^\.(.+\.jsonl)\.lock$/,
	/^\.(.+\.jsonl)\.lock\.os$/,
	/^\.(.+\.jsonl)\.[0-9a-f]{16}\.tmp$/,
	/^(.+\.jsonl)\.uncopied$/,
];

/** `name` as this platform compares paths: without case on macOS and Windows, whose volumes ignore it by default. */
function comparableName(name: string): string {
	return process.platform === "darwin" || process.platform === "win32" ? name.toLowerCase() : name;
}

/** Home as `HOME` spells it and as its physical path: an older omp named buckets from either. */
function homeSpellings(): string[] {
	const home = os.homedir();
	return [...new Set([home, resolveEquivalentPath(home)])];
}

/** The prefix an older omp gave the bucket of each directory in home, for each spelling of home, as compared. */
function legacyHomePrefixes(): string[] {
	return homeSpellings().map(home => comparableName(`--${home.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}-`));
}

/** `cwd`'s path from the physical home, compared by this platform's case rule, or `undefined` outside home. */
function homeRelativePath(cwd: string): string | undefined {
	const relative = path.relative(
		comparableName(resolveEquivalentPath(os.homedir())),
		comparableName(resolveEquivalentPath(cwd, { throughMissing: true })),
	);
	return isRelativeWithin(relative) ? relative : undefined;
}

/** Every name an older omp gave `cwd`'s bucket, as compared: from its spelling, its physical path and each home. */
function legacyNamesOf(cwd: string): Set<string> {
	const names = [cwd, resolveEquivalentPath(cwd, { throughMissing: true })].map(encodeLegacyAbsoluteSessionDirName);
	const relative = homeRelativePath(cwd);
	if (relative !== undefined) {
		for (const home of homeSpellings()) names.push(encodeLegacyAbsoluteSessionDirName(path.join(home, relative)));
	}
	return new Set(names.map(comparableName));
}

/**
 * The migration lock's path: in the sessions root as the volume names it (its realpath), so the starts of every
 * spelling of one home take one lock. Windows names the lock's mutex from this text and its volumes ignore case, so
 * there it is also lowercased; elsewhere the lock is held on the file, which every spelling reaches.
 */
function migrationLockPath(sessionsRoot: string): string {
	let root: string;
	try {
		root = fs.realpathSync(sessionsRoot);
	} catch {
		root = path.resolve(sessionsRoot);
	}
	const lock = path.join(root, LEGACY_MIGRATION_LOCK);
	return process.platform === "win32" ? lock.toLowerCase() : lock;
}

/**
 * Run `migrate` holding the sessions root's migration lock, taken without waiting: one process migrates at a time,
 * and a start that finds another migrating skips migration, which a later start does.
 */
function withMigrationLock(sessionsRoot: string, migrate: () => void): void {
	let lock: FileLock;
	try {
		lock = FileLock.tryAcquire(migrationLockPath(sessionsRoot));
	} catch (error) {
		logger.debug("Legacy session migration skipped: its lock could not be opened", {
			sessionsRoot,
			error: String(error),
		});
		return;
	}
	try {
		if (lock.acquired) migrate();
	} catch (error) {
		logger.warn("Legacy session migration failed", { sessionsRoot, error: String(error) });
	} finally {
		lock.release();
	}
}

/** `file`'s own entry (a link is not followed), with 64-bit ids; `undefined` when nothing is there. */
function entryAt(file: string): fs.BigIntStats | undefined {
	return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

/** Whether two entries are one file: the same device and inode. */
function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

/** Whether `a` and `b` reach one directory, through links too: one bucket under two names (a link, a mount, a case). */
function sameDirectory(a: string, b: string): boolean {
	const one = fs.statSync(a, { bigint: true, throwIfNoEntry: false });
	if (!one?.isDirectory()) return false;
	const two = fs.statSync(b, { bigint: true, throwIfNoEntry: false });
	return two !== undefined && sameFile(one, two);
}

/**
 * Whether the buckets `from` and `to` are proven two directories, so that removing a name in `from` leaves every name
 * in `to`: an empty file of the migration's own made in `from` is not found in `to`. Ids alone prove nothing here: a
 * volume can give one directory, and each file in it, other ids under another name (sshfs without `use_ino`, cifs with
 * `noserverino`), and then the two names of one journal look like two files. `false` when the file is found there (one
 * directory under two names); `undefined` when no such file can be made in `from`. A `to` that is not there yet holds
 * nothing to lose. Once per pair of buckets per start.
 */
function twoDirectories(from: string, to: string): boolean | undefined {
	if (!entryAt(to)) return true;
	const key = `${from}\0${to}`;
	if (provenApart.has(key)) return provenApart.get(key);
	const name = `${PROBE_PREFIX}${currentStart}`;
	let apart: boolean | undefined;
	try {
		fs.writeFileSync(path.join(from, name), "", { flag: "wx" });
		try {
			apart = entryAt(path.join(to, name)) === undefined;
		} finally {
			fs.rmSync(path.join(from, name), { force: true });
		}
	} catch (error) {
		logger.debug("Legacy session buckets not compared: no file could be made in the old one", {
			from,
			to,
			error: String(error),
		});
		apart = undefined;
	}
	provenApart.set(key, apart);
	return apart;
}

/** Whether the files `a` and `b` hold the same bytes. */
function sameBytes(a: string, b: string): boolean {
	const one = fs.openSync(a, "r");
	try {
		const two = fs.openSync(b, "r");
		try {
			const size = fs.fstatSync(one).size;
			if (fs.fstatSync(two).size !== size) return false;
			const left = Buffer.allocUnsafe(Math.min(size, 1 << 20));
			const right = Buffer.allocUnsafe(left.length);
			for (let offset = 0; offset < size; offset += left.length) {
				const want = Math.min(left.length, size - offset);
				if (fs.readSync(one, left, 0, want, offset) !== want || fs.readSync(two, right, 0, want, offset) !== want)
					return false;
				if (!left.subarray(0, want).equals(right.subarray(0, want))) return false;
			}
			return true;
		} finally {
			fs.closeSync(two);
		}
	} finally {
		fs.closeSync(one);
	}
}

/**
 * Write `text` whole at the staged name `staged`: a write cut short goes on from where it stopped until every byte is
 * down, then the file is flushed and read back. Throws when it does not hold `text`.
 */
function writeWhole(staged: string, text: string): void {
	const bytes = Buffer.from(text, "utf8");
	const fd = fs.openSync(staged, "w");
	try {
		let written = fs.writeSync(fd, text);
		while (written < bytes.length) {
			const more = fs.writeSync(fd, bytes, written, bytes.length - written);
			if (more <= 0) throw new Error(`Short write of ${staged}`);
			written += more;
		}
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	if (!fs.readFileSync(staged).equals(bytes)) throw new Error(`${staged} does not hold the record written to it`);
}

/** Write `text` to `file` whole ({@link writeWhole}) beside it, then rename it over `file` (a record of the migration's own). */
function writeRecord(file: string, text: string): void {
	const staged = `${file}${STAGED_SUFFIX}`;
	writeWhole(staged, text);
	fs.renameSync(staged, file);
}

/** Flush the file `file` to its volume. */
function flushFile(file: string): void {
	const fd = fs.openSync(file, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Flush the entries of the directory `dir`, where the platform can (Windows opens no directory as a file). */
function flushDirectory(dir: string): void {
	try {
		flushFile(dir);
	} catch (error) {
		logger.debug("Session directory not flushed", { dir, error: String(error) });
	}
}

/**
 * Errors of `link(2)` that mean no hard link can be made here: none on the volume (FAT), another device, a full
 * link count, or a link the kernel refuses to this user.
 */
const NO_HARD_LINK = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"]);

/**
 * Rename `from` to the name `to` only while nothing is there, an empty directory included: in one step where the
 * platform can ({@link renameNoReplace}), else by a check and a rename that the migration lock keeps every other
 * migrator out of. Whether it renamed.
 */
function renameWithoutReplacing(from: string, to: string): boolean {
	let outcome = "unsupported";
	// An addon built before this export has none: rename as on a platform without the flag.
	if (typeof renameNoReplace === "function") {
		try {
			outcome = renameNoReplace(from, to);
		} catch (error) {
			if (!(error instanceof Error && error.message.startsWith("@oh-my-pi/pi-natives"))) throw error;
		}
	}
	if (outcome === "renamed") return true;
	if (outcome === "exists" || entryAt(to)) return false;
	fs.renameSync(from, to);
	return true;
}

/**
 * Give the file `staged` (the migration's own, beside `to`) the free name `to`, never replacing anything there and
 * never by a check followed by a write: by the platform's rename that refuses a taken name ({@link renameNoReplace});
 * where it has none, by a hard link, which takes only a free name; where the volume makes no hard link either, by a
 * file only a free name can get (an exclusive create: `O_EXCL`, Windows' `CREATE_NEW`), filled from `staged`, flushed
 * and compared. Whether it took the name; `staged` is gone when it did. A start that dies while it fills that file
 * leaves at `to` a part of `staged`'s bytes, which only a move of copies (whose source holds them all) accepts as its own.
 */
function publishWithoutReplacing(staged: string, to: string): boolean {
	let outcome = "unsupported";
	// An addon built before this export has none: publish as on a platform without the flag.
	if (typeof renameNoReplace === "function") {
		try {
			outcome = renameNoReplace(staged, to);
		} catch (error) {
			if (!(error instanceof Error && error.message.startsWith("@oh-my-pi/pi-natives"))) throw error;
		}
	}
	if (outcome === "renamed") return true;
	if (outcome === "exists") return false;
	try {
		fs.linkSync(staged, to);
		fs.rmSync(staged, { force: true });
		return true;
	} catch (error) {
		if (isEexist(error)) return false;
		if (!NO_HARD_LINK.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
	}
	let fd: number;
	try {
		fd = fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
	} catch (error) {
		if (isEexist(error)) return false;
		throw error;
	}
	try {
		const bytes = fs.readFileSync(staged);
		let written = 0;
		while (written < bytes.length) {
			const more = fs.writeSync(fd, bytes, written, bytes.length - written);
			if (more <= 0) throw new Error(`Short write of ${to}`);
			written += more;
		}
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	const state = fs.statSync(staged);
	fs.utimesSync(to, state.atime, state.mtime);
	if (!sameBytes(staged, to)) throw new Error(`${to} does not hold ${staged}`);
	fs.rmSync(staged, { force: true });
	return true;
}

/**
 * Put a copy of the file `from` at the free name `to`, where the volume makes no hard link: copied to a name of the
 * migration's own beside `to`, flushed, compared byte for byte, then published at `to` without replacing anything
 * ({@link publishWithoutReplacing}). Whether it took the name.
 */
function copyWithoutReplacing(from: string, to: string): boolean {
	const staged = path.join(path.dirname(to), `.${path.basename(to)}.legacy-migration-copy`);
	fs.rmSync(staged, { force: true });
	fs.copyFileSync(from, staged, fs.constants.COPYFILE_EXCL);
	try {
		const fd = fs.openSync(staged, "r+");
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		const source = fs.statSync(from);
		fs.utimesSync(staged, source.atime, source.mtime);
		if (!sameBytes(from, staged)) throw new Error(`The copy of ${from} differs from it`);
		if (publishWithoutReplacing(staged, to)) return true;
	} catch (error) {
		fs.rmSync(staged, { force: true });
		throw error;
	}
	fs.rmSync(staged, { force: true });
	return false;
}

/**
 * One session's move out of a bucket, as its intent record lists it: the bucket it goes to, by name in the sessions
 * root, and its entries, companions first, then its spend summary, then its journal.
 */
interface SessionMove {
	to: string;
	names: string[];
	/** The journal among `names`; absent for an entry with no journal (a stray a hashed bucket's merge moves). */
	journal?: string;
	/** The session id in the journal's header, read when the move was planned; a move without it reads the header. */
	id?: string;
	/** The volume made no hard link, so the move places copies, which a later start must accept as placed. */
	copy?: boolean;
	/**
	 * What a start saw of each old name of the session that is a file (inode, size and modification time), and that
	 * start: an old name goes only at a later start that finds every one as it was then (one start of quiet).
	 */
	seen?: Record<string, string>;
	seenBy?: string;
	/** The journal's header could not be read when a start tried it: only a pass over its own bucket tries it again. */
	unread?: boolean;
	/**
	 * The size and content digest of the journal at its old name ({@link contentDigest}) when a start last found its new
	 * name holding it, so the new name held every byte of it then. An old name still as placed holds nothing the new name
	 * lacks, whatever was written at the new name since.
	 */
	placed?: string;
}

/**
 * The start migrating now. A start that saw a session's old names never removes them itself: the next start does,
 * when it finds them as this one saw them.
 */
let currentStart = "";
/** The moves this start ran, by bucket and journal: a later pass over the bucket in the same start leaves them. */
const ranThisStart = new Set<string>();
/** For this start, whether each pair of buckets was proven two directories ({@link twoDirectories}), by `from\0to`. */
const provenApart = new Map<string, boolean | undefined>();

/** What a start sees of the old names `names` in the bucket `from` that are files, as {@link SessionMove.seen} keeps it. */
function observe(from: string, names: readonly string[]): Record<string, string> {
	const seen: Record<string, string> = {};
	for (const name of names) {
		const entry = entryAt(path.join(from, name));
		if (entry && !entry.isDirectory()) seen[name] = `${entry.ino}:${entry.size}:${entry.mtimeNs}`;
	}
	return seen;
}

/** Whether `a` and `b` record the same names in the same states. */
function sameObservation(a: Record<string, string>, b: Record<string, string>): boolean {
	const names = Object.keys(a);
	return names.length === Object.keys(b).length && names.every(name => a[name] === b[name]);
}

/**
 * Whether the old names of `move` were quiet for one start: an earlier start saw them ({@link SessionMove.seen}), and
 * each one still there is as it saw it: no write, no other file at the name, no name added. A name gone is no write
 * (a start that removed it died before the rest). A move this start planned is not quiet yet.
 */
function isQuiet(from: string, move: SessionMove): boolean {
	const seen = move.seen;
	if (seen === undefined || move.seenBy === undefined || move.seenBy === currentStart) return false;
	return Object.entries(observe(from, move.names)).every(([name, state]) => seen[name] === state);
}

/** How two files compare by bytes: the same, the first's bytes a start of the second's, the reverse, or neither. */
type Extension = "same" | "first-shorter" | "second-shorter" | "neither";

function compareBytes(a: string, b: string): Extension {
	const one = fs.openSync(a, "r");
	try {
		const two = fs.openSync(b, "r");
		try {
			const sizes = [fs.fstatSync(one).size, fs.fstatSync(two).size] as const;
			const size = Math.min(...sizes);
			const left = Buffer.allocUnsafe(Math.max(1, Math.min(size, 1 << 20)));
			const right = Buffer.allocUnsafe(left.length);
			for (let offset = 0; offset < size; offset += left.length) {
				const want = Math.min(left.length, size - offset);
				if (fs.readSync(one, left, 0, want, offset) !== want || fs.readSync(two, right, 0, want, offset) !== want)
					return "neither";
				if (!left.subarray(0, want).equals(right.subarray(0, want))) return "neither";
			}
			return sizes[0] === sizes[1] ? "same" : sizes[0] < sizes[1] ? "first-shorter" : "second-shorter";
		} finally {
			fs.closeSync(two);
		}
	} finally {
		fs.closeSync(one);
	}
}

/** `value` as text with each object's keys in order, so two records that parse equal read equal. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/**
 * The lines of a journal's text as the session loader reads them: its title slot when the first line is one (every
 * journal omp writes whole since the slot exists starts with it), then its header (the first line after that which is
 * not blank), then its entries (each later line that is not blank).
 */
function journalLines(text: string): { slot?: SessionTitleSlotEntry; header?: string; entries: string[] } {
	const lines = text.split("\n");
	const slot = lines.length > 1 ? parseTitleSlotLine(lines[0]!) : undefined;
	let at = slot ? 1 : 0;
	while (at < lines.length && lines[at]!.trim() === "") at++;
	return {
		slot,
		header: at < lines.length ? lines[at] : undefined,
		entries: lines.slice(at + 1).filter(line => line.trim() !== ""),
	};
}

/**
 * The entries of the journal `file` after its title slot and header, each as the record it parses to (a line that
 * does not parse, as it is).
 */
function journalEntries(file: string): string[] {
	return journalLines(fs.readFileSync(file, "utf8")).entries.map(line => {
		try {
			return canonicalJson(JSON.parse(line));
		} catch {
			return line;
		}
	});
}

/**
 * How two journals of one session stand: their entries the same, the first's entries the start of the second's (the
 * second extends it), the reverse, or each holding entries the other lacks. Bytes compare first (`bytes`, when the
 * caller compared them); then the entries after each one's title slot and header compare as the records they parse
 * to, so a journal a writer wrote again whole, with or without a slot, still extends the one it started from.
 */
function compareJournals(a: string, b: string, bytes = compareBytes(a, b)): Extension {
	if (bytes !== "neither") return bytes;
	const left = journalEntries(a);
	const right = journalEntries(b);
	for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return "neither";
	return left.length === right.length ? "same" : left.length < right.length ? "first-shorter" : "second-shorter";
}

/** Whether every entry of the journal `a` is among the entries of the journal `b`, as the records they parse to. */
function entriesWithin(a: string, b: string): boolean {
	const held = new Set(journalEntries(b));
	return journalEntries(a).every(entry => held.has(entry));
}

/** The size and SHA-256 digest of the bytes of `file`, as {@link SessionMove.placed} keeps them. */
function contentDigest(file: string): string {
	const bytes = fs.readFileSync(file);
	return `${bytes.length}:${Bun.SHA256.hash(bytes, "hex")}`;
}

/** One name of a session: where it is and where it goes. */
interface MovePair {
	src: string;
	dst: string;
}

/** Thrown when a name of a session is taken at the destination: the session stays. */
class DestinationTaken extends Error {
	constructor(readonly pair: MovePair) {
		super(`${pair.dst} is taken`);
	}
}

/**
 * Whether the name `pair.dst` holds the entry at `pair.src`, as a move places it, so the old name may go: a regular
 * file with the source's device and inode (64-bit ids, so no two large ids collide) and at least two links, so the
 * two names are two entries; a symbolic link to the same target; or, for a move that copies, a regular file of the
 * same bytes. The caller has checked that the two buckets are two directories.
 */
function holdsSource(pair: MovePair, src: fs.BigIntStats, dst: fs.BigIntStats, copy: boolean): boolean {
	if (src.isSymbolicLink()) return dst.isSymbolicLink() && fs.readlinkSync(pair.src) === fs.readlinkSync(pair.dst);
	if (!src.isFile() || !dst.isFile()) return false;
	if (sameFile(src, dst)) return dst.nlink >= 2n;
	return copy && sameBytes(pair.src, pair.dst);
}

/**
 * Give `pair.dst` the entry at `pair.src` without replacing anything there: a file by a hard link (a copy where the
 * volume makes none), a symbolic link by a new link to the same target, a directory by one rename. Throws
 * {@link DestinationTaken} when the name is taken.
 */
function place(pair: MovePair, move: SessionMove, onCopy: () => void): void {
	const entry = fs.lstatSync(pair.src);
	let placed: boolean;
	if (entry.isSymbolicLink()) {
		try {
			fs.symlinkSync(fs.readlinkSync(pair.src), pair.dst);
			placed = true;
		} catch (error) {
			if (!isEexist(error)) throw error;
			placed = false;
		}
	} else if (entry.isDirectory()) {
		placed = renameWithoutReplacing(pair.src, pair.dst);
	} else {
		try {
			fs.linkSync(pair.src, pair.dst);
			placed = true;
		} catch (error) {
			if (isEexist(error)) throw new DestinationTaken(pair);
			if (!NO_HARD_LINK.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
			if (!move.copy) {
				move.copy = true;
				onCopy();
			}
			placed = copyWithoutReplacing(pair.src, pair.dst);
		}
	}
	if (!placed) throw new DestinationTaken(pair);
}

/**
 * Undo what a refused move placed: each name at the destination that holds its source still there goes, and each
 * directory a move renamed goes back. Names the move did not place stay.
 */
function undoPlacement(pairs: readonly MovePair[], renamed: ReadonlySet<MovePair>, copy: boolean): void {
	for (const pair of [...pairs].reverse()) {
		try {
			if (renamed.has(pair)) {
				if (!entryAt(pair.src) && entryAt(pair.dst)) renameWithoutReplacing(pair.dst, pair.src);
				continue;
			}
			const src = entryAt(pair.src);
			const dst = entryAt(pair.dst);
			if (src && dst && !src.isDirectory() && holdsSource(pair, src, dst, copy)) fs.unlinkSync(pair.dst);
		} catch (error) {
			logger.warn("Legacy session move not undone", { src: pair.src, dst: pair.dst, error: String(error) });
		}
	}
}

/**
 * What one session's move came to: moved whole; refused, all of it where it was, because a name it needs at the
 * destination holds another session's file (for good: this version does not try it again); held, all of it where it
 * was, because a running process holds the session or its lease cannot be taken now; unread, all of it where it was,
 * because its journal's header cannot be read now; placed, every name at the destination and the old names kept until
 * they are quiet for one start; or failed (a later start finishes it). A held, unread, placed or failed move stays in
 * its bucket's intent record.
 */
type MoveOutcome = "moved" | "refused" | "held" | "unread" | "placed" | "failed";

/**
 * Take, without waiting, the ownership lease of the session `id`, or of the session whose journal is the first of
 * `journals` that is there, as every process that writes a session holds it while it does: a handle to release,
 * `null` when there is no session to lease (no journal, or a header with no id), `"held"` while another process
 * holds it or the lease cannot be taken now, or `"unread"` when the journal's header cannot be read now.
 */
function leaseSession(id: string | undefined, ...journals: string[]): { release(): void } | null | "held" | "unread" {
	if (id === undefined) {
		const at = journals.find(file => entryAt(file) !== undefined);
		if (at === undefined) return null;
		let header: unknown;
		try {
			header = readSessionHeaderSync(at);
		} catch (error) {
			logger.debug("Legacy session header not read", { journal: at, error: String(error) });
			return "unread";
		}
		if (header === HEADER_UNREAD) return "unread";
		const found = (header as { id?: unknown } | undefined)?.id;
		if (typeof found !== "string") return null;
		id = found;
	}
	try {
		return tryAcquireSessionLease(id) ?? "held";
	} catch (error) {
		logger.debug("Legacy session lease not taken", { id, journals, error: String(error) });
		return "held";
	}
}

/** The name beside the spend summary `sidecar` under which a move writes the summary it binds. */
function stagedSpendPath(sidecar: string): string {
	return path.join(path.dirname(sidecar), `.${path.basename(sidecar)}${SPEND_STAGED_SUFFIX}`);
}

/**
 * Give the spend summary `text` the name `sidecar`: written whole beside it under a name of the migration's own,
 * flushed and read back, and only then does the file at `sidecar` give up that name, which the new file takes without
 * replacing anything. The summary at `sidecar` is never written in place, so it is never part written: a write cut
 * short throws and leaves it as it was. A move keeps the summary's old name until this returns.
 */
function publishSpendSummary(sidecar: string, text: string): void {
	const staged = stagedSpendPath(sidecar);
	const bytes = Buffer.from(text, "latin1");
	fs.rmSync(staged, { force: true });
	try {
		const fd = fs.openSync(staged, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
		try {
			if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error(`Short write of ${staged}`);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		if (!fs.readFileSync(staged).equals(bytes)) throw new Error(`${staged} does not hold the summary written to it`);
	} catch (error) {
		fs.rmSync(staged, { force: true });
		throw error;
	}
	try {
		fs.unlinkSync(sidecar);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	if (!publishWithoutReplacing(staged, sidecar)) throw new Error(`${sidecar} was taken while its summary was written`);
}

/**
 * Bind the spend summary of the journal a move gave the name `journal` (a link, or a copy of `copiedFrom`) to the
 * journal as it is now ({@link rebindMovedSpendSidecar}), published by {@link publishSpendSummary}. A summary a start
 * that died left whole under the staged name, with nothing at the summary's name, takes that name first.
 */
function bindMovedSpend(journal: string, copiedFrom?: string): void {
	const sidecar = `${journal}.spend`;
	const staged = stagedSpendPath(sidecar);
	if (!entryAt(sidecar) && entryAt(staged)) publishWithoutReplacing(staged, sidecar);
	rebindMovedSpendSidecar(journal, publishSpendSummary, copiedFrom);
}

/**
 * {@link recoverMovedSpendSidecar} of the summary that `journal`'s sidecar holds for the journal a move cut short put
 * at `movedTo`, published by {@link publishSpendSummary} and holding that session's lease as a move does: throws while
 * a running process holds it, so a later start tries again. Whether a summary binds `movedTo` now.
 */
function recoverOrphanSpend(journal: string, movedTo: string): boolean {
	if (!entryAt(movedTo)) return false;
	const lease = leaseSession(undefined, movedTo);
	if (typeof lease === "string")
		throw new Error(`The session at ${movedTo} is held by a running process or cannot be read`);
	try {
		return recoverMovedSpendSidecar(journal, movedTo, publishSpendSummary);
	} finally {
		lease?.release();
	}
}

/** The session id in the header of the journal `file`; `undefined` for none, or a header that cannot be read now. */
function headerId(file: string): string | undefined {
	const header = readSessionHeaderSync(file);
	return header !== HEADER_UNREAD && typeof header?.id === "string" ? header.id : undefined;
}

/**
 * Reconcile the two files at the old and new names of the journal of `move`, which carry one session id: a crash, or
 * a write by an omp that held no lease (an older build during an upgrade), left the session at two names. Neither is
 * refused, rolled back or hidden; the session goes forward to its new name:
 * - the new name's bytes are a start of the old one's (a copy a start cut short, or a journal the old one extends), or
 *   the old one's entries extend the new one's: the old one takes the new name ({@link publishOver}), so the two names
 *   are one file again, which a move finishes as it finishes any (`undefined`);
 * - the old name is as a start last found it placed ({@link SessionMove.placed}), or every entry of it is at the new
 *   name: the new name's journal is the session's journal, and the old name goes once it is quiet (`"dst"`);
 * - each holds entries the other lacks: both stay visible, and once the old name is quiet its copy is published beside
 *   the new name as a sibling session ({@link publishSibling}) before the old name goes (`"fork"`).
 * Entries are compared after each journal's title slot and header. Throws {@link DestinationTaken} when the journal at
 * the new name is another session's.
 */
function reconcileJournal(journal: MovePair, move: SessionMove, onCopy: () => void): "dst" | "fork" | undefined {
	const ours = move.id ?? headerId(journal.src);
	if (ours === undefined) throw new DestinationTaken(journal);
	const there = readSessionHeaderSync(journal.dst);
	if (there === HEADER_UNREAD) {
		// A header cut short: a copy a start cut short (its bytes a start of the old journal's) goes on; anything else is
		// read again at a later start.
		if (compareBytes(journal.src, journal.dst) !== "second-shorter") {
			throw new Error(`The header of ${journal.dst} cannot be read now`);
		}
		publishOver(journal, move, onCopy);
		return undefined;
	}
	if (there?.id !== ours) throw new DestinationTaken(journal);
	const bytes = compareBytes(journal.src, journal.dst);
	if (bytes === "second-shorter") {
		publishOver(journal, move, onCopy);
		return undefined;
	}
	if (bytes === "neither" && move.placed !== undefined && contentDigest(journal.src) === move.placed) return "dst";
	const order = compareJournals(journal.src, journal.dst, bytes);
	if (order === "first-shorter" || order === "same") return "dst";
	if (order === "second-shorter") {
		publishOver(journal, move, onCopy);
		return undefined;
	}
	return entriesWithin(journal.src, journal.dst) ? "dst" : "fork";
}

/** The name beside the journal name `file` under which {@link publishOver} keeps the file it replaces there. */
function replacedPath(file: string): string {
	return path.join(path.dirname(file), `.${path.basename(file)}${REPLACED_SUFFIX}`);
}

/**
 * Give the new name of `journal` the file at its old name, whose entries extend those of the journal there (the
 * caller holds the session's lease and compared them): a hard link to it (a verified copy where the volume makes none)
 * is made beside the new name and flushed, then it takes the new name. The file there keeps a name of the migration's
 * own ({@link replacedPath}: a second hard link, or where the volume makes none, the file renamed there first), so a
 * write at the new name after the caller compared it lands in that file, which {@link settleReplaced} then checks. A
 * spend summary at the new name that bound the replaced file binds nothing now, and goes, so the old name's summary
 * can follow its journal.
 */
function publishOver(journal: MovePair, move: SessionMove, onCopy: () => void): void {
	const staged = path.join(path.dirname(journal.dst), `.${path.basename(journal.dst)}.legacy-migration-reconcile`);
	const aside = replacedPath(journal.dst);
	fs.rmSync(staged, { force: true });
	try {
		try {
			fs.linkSync(journal.src, staged);
		} catch (error) {
			if (!NO_HARD_LINK.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
			if (!move.copy) {
				move.copy = true;
				onCopy();
			}
			fs.copyFileSync(journal.src, staged, fs.constants.COPYFILE_EXCL);
			const source = fs.statSync(journal.src);
			fs.utimesSync(staged, source.atime, source.mtime);
			if (!sameBytes(journal.src, staged)) throw new Error(`The copy of ${journal.src} differs from it`);
		}
		flushFile(staged);
		let linked = true;
		try {
			fs.linkSync(journal.dst, aside);
		} catch (error) {
			if (!NO_HARD_LINK.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
			linked = false;
		}
		if (linked) {
			fs.renameSync(staged, journal.dst);
		} else if (!renameWithoutReplacing(journal.dst, aside)) {
			throw new Error(`${aside} is taken`);
		} else if (!publishWithoutReplacing(staged, journal.dst)) {
			throw new Error(`${journal.dst} was taken while the journal there was replaced`);
		}
	} catch (error) {
		fs.rmSync(staged, { force: true });
		throw error;
	}
	flushDirectory(path.dirname(journal.dst));
	logger.warn("Legacy session journal at its old name extends the one at its new name: it takes the new name", {
		src: journal.src,
		dst: journal.dst,
	});
	if (heldJournalSpend(journal.dst) === undefined) fs.rmSync(`${journal.dst}.spend`, { force: true });
	settleReplaced(journal);
}

/**
 * Settle the file {@link publishOver} kept beside the new name of `journal` ({@link replacedPath}), after it replaced
 * the journal there or left by a start that died in it: back at the new name when nothing is there; gone when the
 * journal at the new name, or the one at the old name that goes there, holds every entry of it; otherwise (a write at
 * the new name landed in it while it was replaced) published as a sibling session first, then gone.
 */
function settleReplaced(journal: MovePair): void {
	const aside = replacedPath(journal.dst);
	if (!entryAt(aside)) return;
	if (!entryAt(journal.dst) && renameWithoutReplacing(aside, journal.dst)) return;
	const holdsAll = (file: string): boolean => {
		if (entryAt(file)?.isFile() !== true) return false;
		const order = compareJournals(aside, file);
		return order === "first-shorter" || order === "same" || entriesWithin(aside, file);
	};
	if (!holdsAll(journal.dst) && !holdsAll(journal.src)) publishSibling(aside, journal, "replaced");
	fs.unlinkSync(aside);
}

/** The custom message type of the notice in a sibling session the migration published. */
export const LEGACY_MIGRATION_FORK_NOTICE = "legacy-migration-fork";

/**
 * Publish the journal at `from`, which holds entries the session's journal at the new name of `journal` lacks, as a
 * sibling session beside that name: a fresh title slot (the title of `from`'s slot, if any), then a new header (the
 * header's fields with a new session id, and `parentSession` naming the session), every entry of `from`, and a notice
 * that says why. `from` is the journal's old name (`"old"`: both names got entries the other lacks), or the file
 * {@link publishOver} kept when a write landed at the new name while it was replaced (`"replaced"`). The sibling's id,
 * file name and bytes all come from `from`'s state, so a start that does it again writes the same file. It is
 * written whole and flushed beside its name, then published without replacing anything; a file found at its name
 * counts as published only when it starts with those bytes, or carries its id and every entry of `from`. A start of
 * those bytes there is a publication a start cut short, and is written again. The path of the sibling.
 */
function publishSibling(from: string, journal: MovePair, source: "old" | "replaced"): string {
	const { slot, header: headerLine, entries: lines } = journalLines(fs.readFileSync(from, "utf8"));
	const head = JSON.parse(headerLine ?? "") as Record<string, unknown>;
	const state = fs.lstatSync(from, { bigint: true });
	const digest = Bun.SHA256.hash(`${String(head.id)}\n${state.ino}:${state.size}:${state.mtimeNs}`, "hex");
	// The canonical 8-4-4-4-12 form of a session id.
	const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
	const timestamp = new Date(Number(state.mtimeMs)).toISOString();
	const sibling = path.join(path.dirname(journal.dst), `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	const taken = new Set<string>();
	let leaf: string | null = null;
	for (const line of lines) {
		try {
			const entry = JSON.parse(line) as { id?: unknown };
			if (typeof entry?.id === "string") {
				taken.add(entry.id);
				leaf = entry.id;
			}
		} catch {
			// A line that does not parse is kept as it is; it names no entry.
		}
	}
	let noticeId = digest.slice(32, 40);
	for (let at = 40; taken.has(noticeId) && at < digest.length; at += 8) noticeId = digest.slice(at, at + 8);
	const content =
		source === "old"
			? `This session is a copy of session ${String(head.id)} as its old file ${journal.src} held it. ` +
				`After an upgrade moved that session to ${journal.dst}, both files got entries the other lacks, so the ` +
				"migration kept both: the session at the new name holds its own, and this copy holds the old file's."
			: `This session is a copy of session ${String(head.id)} as its file ${journal.dst} held it when the ` +
				`migration gave that name the session's longer journal from its old file ${journal.src}. A write at ` +
				"the new name landed while it was replaced, so each file got entries the other lacks, and the migration " +
				"kept both: the session holds the old file's entries, and this copy holds what the new name held.";
	const notice = {
		type: "custom_message",
		customType: LEGACY_MIGRATION_FORK_NOTICE,
		content,
		display: true,
		details: { session: head.id, from: source === "old" ? journal.src : journal.dst, to: journal.dst },
		id: noticeId,
		parentId: leaf,
		timestamp,
	};
	const header = { ...head, id, timestamp, parentSession: head.id };
	const titleSlot = serializeTitleSlot({ title: slot?.title ?? "", source: slot?.source, updatedAt: timestamp });
	const bytes = Buffer.from(
		`${titleSlot}${[JSON.stringify(header), ...lines, JSON.stringify(notice)].join("\n")}\n`,
		"utf8",
	);
	const found = entryAt(sibling);
	if (found) {
		const held = found.isFile() ? fs.readFileSync(sibling) : Buffer.alloc(0);
		if (held.length >= bytes.length && held.subarray(0, bytes.length).equals(bytes)) return sibling;
		if (found.isFile() && held.length < bytes.length && bytes.subarray(0, held.length).equals(held)) {
			// The bytes a start that died while it published the sibling left at its name.
			fs.unlinkSync(sibling);
		} else if (found.isFile() && headerId(sibling) === id && entriesWithin(from, sibling)) {
			// Published whole, then written again by a session that resumed it.
			return sibling;
		} else {
			throw new Error(`${sibling} holds another file`);
		}
	}
	const staged = path.join(path.dirname(sibling), `.${path.basename(sibling)}.legacy-migration-fork`);
	fs.rmSync(staged, { force: true });
	try {
		writeWhole(staged, bytes.toString("utf8"));
		if (!publishWithoutReplacing(staged, sibling)) throw new Error(`${sibling} was taken while it was published`);
	} finally {
		fs.rmSync(staged, { force: true });
	}
	flushDirectory(path.dirname(sibling));
	logger.warn(
		source === "old"
			? "Legacy session at its old name and at its new name diverged: the old copy is a sibling session"
			: "Legacy session journal written at its new name while it was replaced: that copy is a sibling session",
		{ src: journal.src, dst: journal.dst, sibling },
	);
	return sibling;
}

/**
 * Move each entry of the directory `from` into the directory `to` where `to` has none of that name (into a directory
 * both hold, the same way), never replacing anything: an entry `to` holds stays in `from`, and so does `from`.
 */
function mergeDirectory(from: string, to: string): void {
	for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
		const src = path.join(from, entry.name);
		const dst = path.join(to, entry.name);
		const there = entryAt(dst);
		if (entry.isDirectory()) {
			if (!there) renameWithoutReplacing(src, dst);
			else if (there.isDirectory()) mergeDirectory(src, dst);
			continue;
		}
		if (there) {
			if (entry.isFile() && there.isFile() && compareBytes(src, dst) === "same") fs.unlinkSync(src);
			continue;
		}
		try {
			fs.linkSync(src, dst);
		} catch (error) {
			if (isEexist(error)) continue;
			if (!NO_HARD_LINK.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
			if (!copyWithoutReplacing(src, dst)) continue;
		}
		fs.unlinkSync(src);
	}
	try {
		fs.rmdirSync(from);
	} catch (error) {
		if (!isEnotempty(error) && !isEexist(error)) throw error;
	}
}

/**
 * Move one session from the bucket `from` to the bucket `to`, or go on with a move an earlier start began; running it
 * again changes nothing. The session's lease is taken first and held to the end: while a running process holds it,
 * nothing of the session moves. Every name is then given its destination without replacing anything there
 * ({@link place}). A name taken at the destination by another session's file refuses the session, and what was placed
 * is taken back; one taken by this session's own newer file (its journal there carries the session's id) keeps that
 * file, and the old one stays where it is (a journal at two names is reconciled forward: {@link reconcileJournal}).
 * The old names go only at a later start than the one that saw them, when each is as that start saw it and the lease
 * is free ({@link isQuiet}), and each only while its new name holds the same file ({@link holdsSource}) and the same
 * bytes (for the journal, also when the new name's journal holds every entry of the old one): the journal (once the
 * one at its new name is flushed), then its companions; its spend summary is bound to the journal at its new name by
 * a new file from the start the journal is placed, and again after the journal's old name goes, before the summary's
 * old name goes. Nothing moves into a bucket that is `from` under another name, by ids or by a file made in `from`
 * that `to` shows ({@link twoDirectories}); a move that cannot prove the two buckets two directories waits.
 */
function moveSession(from: string, to: string, move: SessionMove, onCopy: () => void): MoveOutcome {
	if (sameDirectory(from, to)) {
		logger.warn("Legacy session not moved: its destination bucket is its bucket under another name", { from, to });
		return "refused";
	}
	const pairs = move.names.map(name => ({ name, src: path.join(from, name), dst: path.join(to, name) }));
	const journal = move.journal === undefined ? undefined : pairs.find(pair => pair.name === move.journal);
	const spend = move.journal === undefined ? undefined : pairs.find(pair => pair.name === `${move.journal}.spend`);
	const lease = journal === undefined ? null : leaseSession(move.id, journal.src, journal.dst);
	if (lease === "held" || lease === "unread") {
		logger.warn(
			lease === "held"
				? "Legacy session not moved now: a running process holds it, or its lease could not be taken"
				: "Legacy session not moved now: its journal's header cannot be read",
			{ from, to, journal: move.journal },
		);
		return lease;
	}
	// Read before this start changes anything of the session.
	const quiet = isQuiet(from, move);
	// Whether the new name of `pair` holds its entry. A summary the move bound to the journal at its new name is a new
	// file (for a copy, of other bytes), so the summary's new name holds it when it binds the journal there.
	const holds = (pair: MovePair, src: fs.BigIntStats, dst: fs.BigIntStats): boolean =>
		holdsSource(pair, src, dst, move.copy === true) ||
		(pair === spend && journal !== undefined && dst.isFile() && heldJournalSpend(journal.dst) !== undefined);
	const renamed = new Set<MovePair>();
	// Names whose new name holds another version of this session's own file: the old one stays where it is.
	const apart = new Set<MovePair>();
	let reconciled: "dst" | "fork" | undefined;
	/** Whether the journal at the new name is this session's, so a name taken there is the session's own. */
	const sessionThere = (): boolean => {
		if (journal === undefined) return false;
		if (reconciled !== undefined) return true;
		const src = entryAt(journal.src);
		const dst = entryAt(journal.dst);
		if (!dst) return false;
		if (src) return !src.isDirectory() && holds(journal, src, dst);
		const there = headerId(journal.dst);
		return there !== undefined && there === move.id;
	};
	try {
		if (journal) {
			const src = entryAt(journal.src);
			const dst = entryAt(journal.dst);
			if (src?.isFile() && dst?.isFile() && !holds(journal, src, dst) && sameFile(src, dst)) {
				// One file with one link at both names: one entry, so the destination is this bucket under another name,
				// which a volume that gives the bucket other ids there hides from the check above. Its old name is the
				// journal itself, and a later start would remove it.
				logger.warn("Legacy session not moved: its journal's new name is its old name under another name", {
					from,
					to,
					journal: move.journal,
				});
				return "refused";
			}
		}
		// A volume can also give each file of the bucket other ids under its other name, so that its two names look like
		// two files: only a file made in one bucket and not found in the other proves the two are two directories.
		const distinct = twoDirectories(from, to);
		if (distinct !== true) {
			logger.warn(
				distinct === false
					? "Legacy session not moved: a file made in its bucket is found in its destination bucket, so the two are one directory under two names"
					: "Legacy session not moved now: its bucket and its destination bucket cannot be proven two directories",
				{ from, to, journal: move.journal },
			);
			return distinct === false ? "refused" : "failed";
		}
		if (journal) {
			settleReplaced(journal);
			const src = entryAt(journal.src);
			const dst = entryAt(journal.dst);
			if (src?.isFile() && dst?.isFile() && !holds(journal, src, dst)) {
				reconciled = reconcileJournal(journal, move, onCopy);
			}
		}
		for (const pair of pairs) {
			if (pair === journal && reconciled !== undefined) continue;
			const src = entryAt(pair.src);
			const dst = entryAt(pair.dst);
			if (!src) {
				// A directory is moved by its rename, so an earlier start may have moved it before a crash.
				if (dst?.isDirectory()) renamed.add(pair);
				continue;
			}
			if (dst) {
				if (!src.isDirectory() && holds(pair, src, dst)) continue;
				if (
					move.copy === true &&
					src.isFile() &&
					dst.isFile() &&
					compareBytes(pair.dst, pair.src) === "first-shorter"
				) {
					// A copy whose publication a start cut short (its bytes a start of the source's): this move's own.
					fs.unlinkSync(pair.dst);
					place(pair, move, onCopy);
					continue;
				}
				if (!sessionThere()) throw new DestinationTaken(pair);
				// The session's own summary at the new name, bound to the journal there before its change time moved (an
				// unlink a start died after): bound again below, then its old name goes as any.
				if (pair === spend && dst.isFile()) continue;
				if (quiet && src.isDirectory() && dst.isDirectory()) mergeDirectory(pair.src, pair.dst);
				if (entryAt(pair.src)) {
					apart.add(pair);
					logger.warn("Legacy session file kept at its old name: its new name holds another version of it", {
						src: pair.src,
						dst: pair.dst,
					});
				}
				continue;
			}
			fs.mkdirSync(to, { recursive: true });
			place(pair, move, onCopy);
			if (src.isDirectory()) renamed.add(pair);
		}
		for (const pair of pairs) {
			if ((pair === journal && reconciled !== undefined) || pair === spend || apart.has(pair)) continue;
			const src = entryAt(pair.src);
			const dst = entryAt(pair.dst);
			if (src && !src.isDirectory() && !(dst && holds(pair, src, dst))) {
				throw new Error(`${pair.dst} does not hold ${pair.src} after it was placed`);
			}
		}
		if (sameDirectory(from, to)) throw new Error(`${to} became ${from} under another name`);
		const unlinkSource = (pair: MovePair | undefined) => {
			const src = pair && entryAt(pair.src);
			if (!pair || !src || src.isDirectory() || apart.has(pair)) return;
			const dst = entryAt(pair.dst);
			if (!dst || !holds(pair, src, dst))
				throw new Error(`${pair.dst} does not hold ${pair.src}; its old name stays`);
			// By content too, not by ids alone. A summary bound at the new name is a new file of other bytes.
			if (pair !== spend && src.isFile() && !sameBytes(pair.src, pair.dst))
				throw new Error(`${pair.dst} does not hold the bytes of ${pair.src}; its old name stays`);
			fs.unlinkSync(pair.src);
		};
		// A copied journal is another file: its summary is bound to it while the file it was copied from still names it.
		const copied = journal !== undefined && reconciled === undefined && isCopy(journal);
		const bound = journal !== undefined && spend !== undefined && !apart.has(spend) ? journal : undefined;
		if (bound) bindMovedSpend(bound.dst, copied ? bound.src : undefined);
		if (!quiet) {
			// What the journal's new name holds of it now: a later start that finds the old name still so knows that.
			if (journal && reconciled === undefined && !apart.has(journal) && entryAt(journal.src)?.isFile()) {
				move.placed = contentDigest(journal.src);
			}
			return "placed";
		}
		if (journal && reconciled === "fork" && entryAt(journal.src)) publishSibling(journal.src, journal, "old");
		if (journal && reconciled !== undefined) {
			flushFile(journal.dst);
			if (entryAt(journal.src)) fs.unlinkSync(journal.src);
		} else {
			unlinkSource(journal);
		}
		for (const pair of pairs) if (pair !== journal && pair !== spend) unlinkSource(pair);
		// A link and an unlink move the journal's change time, which its summary binds: bind it again now the journal's
		// names are done, while the summary's old name still holds it as it was.
		if (bound && !copied) bindMovedSpend(bound.dst);
		unlinkSource(spend);
		return "moved";
	} catch (error) {
		if (!(error instanceof DestinationTaken)) {
			logger.warn("Failed to move legacy session", { from, to, names: move.names, error: String(error) });
			return "failed";
		}
		logger.warn("Legacy session not moved: its destination already holds this name", {
			src: error.pair.src,
			dst: error.pair.dst,
		});
		if (pairs.some(pair => !renamed.has(pair) && !entryAt(pair.src) && entryAt(pair.dst))) {
			// An earlier start removed old names, so the session is only whole at the destination: a later start finishes it.
			return "failed";
		}
		if (!sameDirectory(from, to)) undoPlacement(pairs, renamed, move.copy === true);
		return "refused";
	} finally {
		lease?.release();
	}
}

/** Whether the journal of `pair` sits at its destination as a copy: another file than the one at its old name. */
function isCopy(pair: MovePair): boolean {
	const src = entryAt(pair.src);
	const dst = entryAt(pair.dst);
	return src !== undefined && dst !== undefined && src.isFile() && dst.isFile() && !sameFile(src, dst);
}

/** Whether `name` is a single entry's name in a bucket, as a record may hold one. */
function isEntryName(name: unknown): name is string {
	return typeof name === "string" && name !== "" && name !== "." && name !== ".." && !/[\\/]/.test(name);
}

/** The moves the intent record of the bucket `dir` lists; `undefined` for none, `null` for a record it cannot read. */
function readIntent(dir: string): SessionMove[] | undefined | null {
	let record: unknown;
	try {
		record = JSON.parse(fs.readFileSync(path.join(dir, LEGACY_MIGRATION_INTENT), "utf8"));
	} catch (error) {
		return isEnoent(error) ? undefined : null;
	}
	const sessions = (record as { sessions?: unknown } | null)?.sessions;
	if (!Array.isArray(sessions)) return null;
	const moves: SessionMove[] = [];
	for (const session of sessions as Array<Partial<SessionMove> | null>) {
		if (!session || !isEntryName(session.to) || !Array.isArray(session.names)) return null;
		const names: unknown[] = session.names;
		if (!names.every(isEntryName)) return null;
		const journal = session.journal;
		if (journal !== undefined && !(typeof journal === "string" && names.includes(journal))) return null;
		const id = typeof session.id === "string" ? session.id : undefined;
		const seen =
			session.seen !== null &&
			typeof session.seen === "object" &&
			Object.values(session.seen).every(state => typeof state === "string")
				? session.seen
				: undefined;
		moves.push({
			to: session.to,
			names: names as string[],
			journal,
			id,
			copy: session.copy === true,
			seen,
			seenBy: typeof session.seenBy === "string" ? session.seenBy : undefined,
			unread: session.unread === true ? true : undefined,
			placed: typeof session.placed === "string" ? session.placed : undefined,
		});
	}
	return moves;
}

/**
 * Write the intent record of the bucket `dir`: whole beside it ({@link writeWhole}), then published where no record is
 * ({@link publishWithoutReplacing}), or renamed over the record this start read (`replacing`). A record that appears
 * where this start found none throws, so no start writes over moves it did not read.
 */
function writeIntent(dir: string, moves: readonly SessionMove[], replacing: boolean): void {
	const file = path.join(dir, LEGACY_MIGRATION_INTENT);
	const staged = `${file}${STAGED_SUFFIX}`;
	const sessions = moves.map(({ to, names, journal, id, copy, seen, seenBy, unread, placed }) => ({
		to,
		names,
		journal,
		id,
		copy,
		seen,
		seenBy,
		unread,
		placed,
	}));
	writeWhole(staged, `${JSON.stringify({ version: LEGACY_MIGRATION_VERSION, sessions })}\n`);
	if (replacing) {
		fs.renameSync(staged, file);
	} else if (!publishWithoutReplacing(staged, file)) {
		fs.rmSync(staged, { force: true });
		throw new Error(`${file} appeared while this start planned its moves`);
	}
}

/** The intents record of the sessions root: the buckets with an intent record, and where a merge moves each one. */
interface IntentIndex {
	buckets: string[];
	/** For a bucket a merge moves whole into another, that bucket's name. */
	into: Record<string, string>;
}

/** The intents record of the sessions root; `null` for a record it cannot read. */
function readIntentIndex(sessionsRoot: string): IntentIndex | null {
	let record: unknown;
	try {
		record = JSON.parse(fs.readFileSync(path.join(sessionsRoot, LEGACY_MIGRATION_INTENTS), "utf8"));
	} catch (error) {
		return isEnoent(error) ? { buckets: [], into: {} } : null;
	}
	const { buckets, into } = (record ?? {}) as { buckets?: unknown; into?: unknown };
	if (!Array.isArray(buckets)) return null;
	const names = buckets.filter(isEntryName);
	const merges: Record<string, string> = {};
	if (into !== null && typeof into === "object") {
		for (const [bucket, to] of Object.entries(into))
			if (names.includes(bucket) && isEntryName(to)) merges[bucket] = to;
	}
	return { buckets: names, into: merges };
}

function writeIntentIndex(sessionsRoot: string, index: IntentIndex): void {
	const names = [...new Set(index.buckets)].sort();
	const file = path.join(sessionsRoot, LEGACY_MIGRATION_INTENTS);
	if (names.length === 0) {
		fs.rmSync(file, { force: true });
		return;
	}
	const into = Object.fromEntries(names.flatMap(name => (index.into[name] ? [[name, index.into[name]]] : [])));
	const record = { version: LEGACY_MIGRATION_VERSION, buckets: names, ...(Object.keys(into).length ? { into } : {}) };
	writeRecord(file, `${JSON.stringify(record)}\n`);
}

/**
 * Name the bucket `name` in the intents record of the sessions root (`add`, with `into` for a merge), or take it out.
 * Adding throws when the record cannot be read or written, so no intent record is written that a later start would
 * not find.
 */
function recordIntentBucket(sessionsRoot: string, name: string, add: boolean, into?: string): void {
	const index = readIntentIndex(sessionsRoot);
	if (index === null) {
		if (add) throw new Error(`${path.join(sessionsRoot, LEGACY_MIGRATION_INTENTS)} cannot be read`);
		return;
	}
	if (add) {
		if (index.buckets.includes(name) && (into === undefined || index.into[name] === into)) return;
		const merges = into === undefined ? index.into : { ...index.into, [name]: into };
		writeIntentIndex(sessionsRoot, { buckets: [...index.buckets, name], into: merges });
	} else if (index.buckets.includes(name)) {
		writeIntentIndex(sessionsRoot, { buckets: index.buckets.filter(bucket => bucket !== name), into: index.into });
	}
}

/** How {@link runMoves} writes a bucket's intent record. */
interface MoveRun {
	/** The bucket has the record this start read, which a write replaces. */
	recorded: boolean;
	/** The moves differ from what that record lists. */
	changed: boolean;
	/** Leave a move whose journal's header could not be read as it is: only its bucket's own pass tries it. */
	skipUnread?: boolean;
	/** The bucket a merge moves everything into. */
	into?: string;
}

/**
 * Run the moves `moves` out of the bucket `dir` under its intent record. The bucket is named in the sessions root's
 * intents record first (with the bucket a merge moves it into, so a start that cannot read the bucket's record can
 * plan the merge again), then the record is written whole and published before the first link whenever this start
 * planned a move or the record changed. A listed move this start already ran stays as it is. Each move that did not
 * end (held, unread, placed with its old names kept, or failed) stays in the record, with what this start saw of its
 * old names when that differs from what the record holds; the record goes once none is left, and then the bucket's
 * name. Whether none is left, the moves that moved, and the moves refused for good.
 */
function runMoves(
	dir: string,
	sessionsRoot: string,
	moves: SessionMove[],
	run: MoveRun,
): { finished: boolean; moved: SessionMove[]; refused: SessionMove[] } {
	const bucket = path.basename(dir);
	recordIntentBucket(sessionsRoot, bucket, true, run.into);
	const key = (move: SessionMove) => `${dir}\0${move.journal ?? move.names[0]}`;
	let changed = run.changed || !run.recorded;
	for (const move of moves) {
		if (move.seenBy !== undefined) continue;
		move.seen = observe(dir, move.names);
		move.seenBy = currentStart;
		changed = true;
	}
	if (changed) writeIntent(dir, moves, run.recorded);
	const moved: SessionMove[] = [];
	const refused: SessionMove[] = [];
	const left: SessionMove[] = [];
	let rewrite = false;
	for (const move of moves) {
		if (ranThisStart.has(key(move)) || (run.skipUnread && move.unread)) {
			left.push(move);
			continue;
		}
		ranThisStart.add(key(move));
		const placed = move.placed;
		const outcome = moveSession(dir, path.join(sessionsRoot, move.to), move, () => writeIntent(dir, moves, true));
		if (outcome === "moved" || outcome === "refused") {
			(outcome === "moved" ? moved : refused).push(move);
			rewrite = true;
			continue;
		}
		left.push(move);
		if (move.placed !== placed) rewrite = true;
		const unread = outcome === "unread" ? true : undefined;
		if (unread !== move.unread) {
			move.unread = unread;
			rewrite = true;
		}
		const now = observe(dir, move.names);
		if (move.seen === undefined || !sameObservation(move.seen, now)) {
			move.seen = now;
			move.seenBy = currentStart;
			rewrite = true;
		}
	}
	if (left.length === 0) {
		fs.rmSync(path.join(dir, LEGACY_MIGRATION_INTENT), { force: true });
		try {
			recordIntentBucket(sessionsRoot, bucket, false);
		} catch (error) {
			// The next start finds no intent record there, and takes the name out.
			logger.debug("Legacy session migration intents record not updated", { sessionsRoot, error: String(error) });
		}
	} else if (rewrite) {
		writeIntent(dir, left, true);
	}
	return { finished: left.length === 0, moved, refused };
}

/** The marker of the bucket `dir`: for each rule that read its headers in this version, the journals it kept. */
function readMarker(dir: string): Record<string, string[]> {
	try {
		const record = JSON.parse(fs.readFileSync(path.join(dir, LEGACY_MIGRATION_MARKER), "utf8")) as {
			version?: unknown;
			kept?: Record<string, unknown>;
		};
		if (record?.version !== LEGACY_MIGRATION_VERSION || typeof record.kept !== "object" || !record.kept) return {};
		const kept: Record<string, string[]> = {};
		for (const [rule, names] of Object.entries(record.kept)) {
			if (Array.isArray(names)) kept[rule] = names.filter(isEntryName);
		}
		return kept;
	} catch {
		return {};
	}
}

function markBucket(dir: string, marker: Record<string, string[]>): void {
	try {
		writeRecord(
			path.join(dir, LEGACY_MIGRATION_MARKER),
			`${JSON.stringify({ version: LEGACY_MIGRATION_VERSION, kept: marker })}\n`,
		);
	} catch (error) {
		logger.debug("Legacy session migration marker not written", { dir, error: String(error) });
	}
}

/** Remove the bucket `dir` and its marker when nothing else is in it; whether it is gone. */
function removeEmptyBucket(dir: string): boolean {
	try {
		if (fs.lstatSync(dir).isSymbolicLink()) return false;
		fs.rmSync(path.join(dir, LEGACY_MIGRATION_MARKER), { force: true });
		fs.rmdirSync(dir);
		return true;
	} catch (error) {
		if (isEnotempty(error) || isEexist(error) || isEnoent(error) || isEnotdir(error)) return false;
		throw error;
	}
}

/** Whether the journal at `src`, if a relative symbolic link, names the same file from the directory `to`. */
function linkResolvesAt(src: string, to: string): boolean {
	if (!fs.lstatSync(src).isSymbolicLink()) return true;
	const target = fs.readlinkSync(src);
	if (path.isAbsolute(target)) return true;
	try {
		return (
			fs.realpathSync(path.resolve(resolveEquivalentPath(to, { throughMissing: true }), target)) ===
			fs.realpathSync(src)
		);
	} catch {
		return false;
	}
}

/** How one pass migrates a bucket. */
interface BucketPass {
	/** The bucket the session whose journal's header names `cwd` goes to, by name; `undefined` keeps it. */
	destinationOf?: (cwd: string) => string | undefined;
	/** Every entry goes to this bucket whatever its header says, journal or not: an older bucket of one cwd. */
	everything?: string;
	/** The rule a marker records this pass under: its journals kept are not read again. None writes no marker. */
	marker?: string;
	/** Remove the bucket once nothing is left in it. */
	removeWhenEmpty: boolean;
	/** Buckets where a move cut short may have left a journal whose spend summary stayed in this one. */
	orphanTargets: readonly string[];
	/** Only go on with the moves the bucket's intent record lists, leaving any whose header could not be read. */
	intentOnly?: boolean;
	/** For a pass that only goes on with recorded moves: the pass that plans them again when the record cannot be read. */
	repair?: BucketPass;
	/** The bucket a merge moves everything into, named with the bucket in the sessions root's intents record. */
	into?: string;
	/** Called before the first move out of the bucket. */
	beforeMove?: () => void;
}

/** The entries of the bucket `dir`, listed once; `undefined` when there is no bucket. */
function listBucket(dir: string): fs.Dirent[] | undefined {
	try {
		return fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return undefined;
		throw error;
	}
}

/**
 * Migrate the bucket `dir` by `pass`: the moves its intent record lists go on first, each with any name its session got
 * at its old location since, then each other session moves to the bucket {@link BucketPass} names for it
 * ({@link moveSession}), under one intent record. A record that cannot be read (a write cut short) names no move a start
 * can trust: the names at the old location stay authoritative, the record goes, and the bucket's pass plans its moves
 * again from what is there. A journal whose header names no fully qualified cwd stays, and so does every file with no
 * journal beside it (except in a merge of `everything`). A journal whose header could not be read yet is not recorded
 * as checked. A session refused because its destination holds another session's file is recorded as kept, so this
 * version does not read or try it again. A destination that is this bucket under another name (a link, a mount, a
 * spelling the volume treats as one) is never moved into. The bucket is listed once, and only journals' headers are
 * read. Whether nothing is left for a later start: no unread header, and no held, placed or failed move.
 */
function migrateBucket(dir: string, sessionsRoot: string, pass: BucketPass): boolean {
	try {
		const entries = listBucket(dir);
		if (!entries) return true;
		let prior: SessionMove[] = [];
		let recorded = false;
		if (entries.some(entry => entry.name === LEGACY_MIGRATION_INTENT)) {
			const read = readIntent(dir);
			if (read === null) {
				logger.warn("Legacy session migration record not read: its moves are planned again", { dir });
				fs.rmSync(path.join(dir, LEGACY_MIGRATION_INTENT), { force: true });
				if (pass.intentOnly) return pass.repair === undefined || migrateBucket(dir, sessionsRoot, pass.repair);
			} else if (read !== undefined) {
				prior = read;
				recorded = true;
			}
		}
		if (pass.intentOnly && !recorded) return true;
		const marker = pass.marker === undefined ? {} : readMarker(dir);
		const checked = new Set(pass.marker === undefined ? [] : (marker[pass.marker] ?? []));
		const sessions = new Map<string, string[]>();
		const sidecars = new Set<string>();
		const owned: Array<readonly [string, string]> = [];
		const strays: string[] = [];
		let listed = 0;
		for (const entry of entries) {
			const name = entry.name;
			if (name === LEGACY_MIGRATION_MARKER || name === LEGACY_MIGRATION_INTENT) continue;
			if (
				name === `${LEGACY_MIGRATION_INTENT}${STAGED_SUFFIX}` ||
				name === `${LEGACY_MIGRATION_MARKER}${STAGED_SUFFIX}` ||
				name.startsWith(PROBE_PREFIX)
			) {
				fs.rmSync(path.join(dir, name), { force: true });
				continue;
			}
			listed++;
			if (name.endsWith(".jsonl") && (entry.isFile() || entry.isSymbolicLink())) {
				if (!sessions.has(name)) sessions.set(name, []);
				continue;
			}
			const sidecar = SPEND_SIDECAR_RE.exec(name)?.[1];
			if (sidecar !== undefined) {
				sidecars.add(sidecar);
				continue;
			}
			const owner =
				JOURNAL_COMPANION_RES.map(pattern => pattern.exec(name)?.[1]).find(match => match !== undefined) ??
				(entry.isDirectory() ? `${name}.jsonl` : undefined);
			if (owner !== undefined) owned.push([owner, name]);
			else strays.push(name);
		}
		// A name the session of a recorded move got at its old location since the record was written (a backup, an
		// artifact, a spend summary a writer made there after the journal was placed) goes with it, whatever pass goes on
		// with the move, and also once the journal's old name is gone.
		const planned = new Set(prior.flatMap(move => move.names));
		let changed = false;
		for (const move of prior) {
			if (move.journal === undefined) continue;
			const spend = `${move.journal}.spend`;
			const more = [
				...owned.filter(([owner]) => owner === move.journal).map(([, name]) => name),
				...(sidecars.has(move.journal) ? [spend] : []),
			].filter(name => !planned.has(name));
			if (more.length === 0) continue;
			for (const name of more) planned.add(name);
			move.names = [...more, ...move.names];
			changed = true;
		}
		if (pass.intentOnly) {
			return runMoves(dir, sessionsRoot, prior, { recorded, changed, skipUnread: true, into: pass.into }).finished;
		}
		for (const [owner, name] of owned) {
			if (planned.has(name)) continue;
			const companions = sessions.get(owner);
			if (companions) companions.push(name);
			else strays.push(name);
		}
		const here = comparableName(path.basename(dir));
		const aliases = new Map<string, boolean>();
		const kept: string[] = [];
		const moves: SessionMove[] = [];
		let clean = true;
		for (const [journal, companions] of sessions) {
			if (planned.has(journal)) continue;
			if (checked.has(journal)) {
				kept.push(journal);
				continue;
			}
			let destination = pass.everything;
			let id: string | undefined;
			if (destination === undefined) {
				const header = readSessionHeaderSync(path.join(dir, journal));
				// A header still being written is read again at a later start.
				if (header === HEADER_UNREAD) {
					clean = false;
					continue;
				}
				const cwd = header?.cwd;
				if (typeof header?.id === "string") id = header.id;
				destination = typeof cwd === "string" && isFullyQualifiedPath(cwd) ? pass.destinationOf?.(cwd) : undefined;
			}
			if (destination === undefined || comparableName(destination) === here) {
				kept.push(journal);
				continue;
			}
			let alias = aliases.get(destination);
			if (alias === undefined) {
				alias = sameDirectory(dir, path.join(sessionsRoot, destination));
				aliases.set(destination, alias);
				if (alias) {
					logger.warn("Legacy sessions not moved: their bucket is the destination bucket under another name", {
						bucket: dir,
						destination: path.join(sessionsRoot, destination),
					});
				}
			}
			if (alias) continue;
			if (!linkResolvesAt(path.join(dir, journal), path.join(sessionsRoot, destination))) {
				logger.warn("Legacy session not moved: its relative journal link would not resolve at the destination", {
					src: path.join(dir, journal),
					dst: path.join(sessionsRoot, destination, journal),
				});
				kept.push(journal);
				continue;
			}
			const spend = sidecars.has(journal) ? [`${journal}.spend`] : [];
			moves.push({ to: destination, names: [...companions, ...spend, journal], journal, id });
		}
		const orphans = [...sidecars].filter(journal => !sessions.has(journal) && !planned.has(`${journal}.spend`));
		let moved = 0;
		for (const journal of orphans) {
			try {
				const old = path.join(dir, journal);
				if (pass.orphanTargets.some(target => recoverOrphanSpend(old, path.join(sessionsRoot, target, journal))))
					moved++;
				else if (pass.everything !== undefined) strays.push(`${journal}.spend`);
			} catch (error) {
				clean = false;
				logger.warn("Spend summary of a moved legacy session not recovered", {
					dir,
					journal,
					error: String(error),
				});
			}
		}
		if (pass.everything !== undefined) {
			for (const name of strays) {
				if (planned.has(name)) continue;
				if (checked.has(name)) kept.push(name);
				else moves.push({ to: pass.everything, names: [name] });
			}
		}
		if (prior.length + moves.length > 0) {
			pass.beforeMove?.();
			const all = [...prior, ...moves];
			const run = runMoves(dir, sessionsRoot, all, { recorded, changed, into: pass.into });
			for (const move of run.moved) moved += move.names.length;
			// A session refused because its destination holds another session's file stays for this version: recorded as
			// kept, it is not read or tried again. A held, unread, placed or failed move stays in the intent record.
			for (const move of run.refused) kept.push(move.journal ?? move.names[0]!);
			if (run.moved.length + run.refused.length < all.length) clean = false;
		}
		if (pass.removeWhenEmpty && moved === listed && removeEmptyBucket(dir)) return clean;
		if (pass.marker !== undefined && ![...aliases.values()].some(Boolean) && kept.some(name => !checked.has(name))) {
			markBucket(dir, { ...marker, [pass.marker]: kept });
		}
		return clean;
	} catch (error) {
		logger.warn("Failed to migrate legacy session directory", { dir, error: String(error) });
		return false;
	}
}

/** The done marker of the sessions root: the version whose sweep ran, and the buckets left for a later start. */
function readDoneMarker(sessionsRoot: string): { version: string; pending: string[] } | undefined {
	try {
		const record = JSON.parse(fs.readFileSync(path.join(sessionsRoot, LEGACY_MIGRATION_DONE), "utf8")) as {
			version?: unknown;
			pending?: unknown;
		};
		if (typeof record?.version !== "string") return undefined;
		const pending = Array.isArray(record.pending) ? record.pending.filter(isEntryName) : [];
		return { version: record.version, pending };
	} catch {
		return undefined;
	}
}

function writeDoneMarker(sessionsRoot: string, pending: Iterable<string>): void {
	try {
		writeRecord(
			path.join(sessionsRoot, LEGACY_MIGRATION_DONE),
			`${JSON.stringify({ version: LEGACY_MIGRATION_VERSION, pending: [...pending].sort() })}\n`,
		);
	} catch (error) {
		logger.debug("Legacy session migration done marker not written", { sessionsRoot, error: String(error) });
	}
}

/**
 * Add the bucket `name` to the done marker's buckets for a later start (`add`), or take it out, so a start that dies
 * while it moves sessions out of a bucket is found by the next start, whatever its cwd. Whether the marker lists it
 * after the call; false when there is no done marker of this version (the next start then sweeps every bucket).
 */
function recordPending(sessionsRoot: string, name: string, add: boolean): boolean {
	const done = readDoneMarker(sessionsRoot);
	if (done?.version !== LEGACY_MIGRATION_VERSION) return false;
	const pending = new Set(done.pending);
	if (pending.has(name) !== add) {
		if (add) pending.add(name);
		else pending.delete(name);
		writeDoneMarker(sessionsRoot, pending);
	}
	return add;
}

/** Migrate the bucket `name` by `pass`, listed in the done marker while any move out of it is in flight. */
function migrateRecordedBucket(sessionsRoot: string, name: string, pass: BucketPass): void {
	let recorded = false;
	const clean = migrateBucket(path.join(sessionsRoot, name), sessionsRoot, {
		...pass,
		beforeMove: () => {
			recorded = recordPending(sessionsRoot, name, true);
		},
	});
	if (recorded && clean) recordPending(sessionsRoot, name, false);
}

/**
 * The pass of the legacy home sweep over the bucket `entry`, when its name is `--<home-encoded>-<rest>--` for a
 * spelling of home. The prefix has no path boundary (`--home-u-x--` is also the live name of `/home/u-x`), so a
 * session moves only when its header cwd lies in home and this bucket is a name an older omp gave that cwd.
 */
function homeSweepPass(entry: string): BucketPass | undefined {
	const name = comparableName(entry);
	const prefix = legacyHomePrefixes().find(candidate => name.startsWith(candidate) && name.endsWith("--"));
	if (prefix === undefined) return undefined;
	const rest = entry.slice(prefix.length, -2);
	return {
		destinationOf: cwd =>
			homeRelativePath(cwd) !== undefined && legacyNamesOf(cwd).has(name)
				? getDefaultSessionDirName(cwd).encodedDirName
				: undefined,
		marker: "legacy",
		removeWhenEmpty: true,
		orphanTargets: homeBucketsOf(rest),
	};
}

/**
 * The buckets a session of the legacy home bucket `--<home-encoded>-<rest>--` can have moved to: `-<rest>`, and
 * `-tmp-<rest after the temp root>` when the temp root lies in home.
 */
function homeBucketsOf(rest: string): string[] {
	const buckets = [rest ? `-${rest}` : "-"];
	const temp = homeRelativePath(os.tmpdir());
	if (temp) {
		const encoded = temp.replace(/[/\\:]/g, "-");
		if (rest === encoded) buckets.push("-tmp");
		else if (rest.startsWith(`${encoded}-`)) buckets.push(`-tmp-${rest.slice(encoded.length + 1)}`);
	}
	return buckets;
}

/**
 * The pass that puts back what the unbounded legacy home sweep moved, over the home-relative bucket `entry`
 * (`-<rest>`): a session whose header cwd lies outside home, and whose own bucket is `--<home-encoded>-<rest>--`,
 * returns to its own bucket. A spend summary such a move left behind goes to its journal there.
 */
function repairPass(entry: string): BucketPass | undefined {
	if (!entry.startsWith("-") || entry.startsWith("--")) return undefined;
	const name = comparableName(entry);
	const prefixes = legacyHomePrefixes();
	return {
		destinationOf: cwd => {
			if (homeRelativePath(cwd) !== undefined) return undefined;
			const own = getDefaultSessionDirName(cwd).encodedDirName;
			const ownName = comparableName(own);
			const prefix = prefixes.find(candidate => ownName.startsWith(candidate) && ownName.endsWith("--"));
			if (prefix === undefined) return undefined;
			const rest = ownName.slice(prefix.length, -2);
			return (rest ? `-${rest}` : "-") === name ? own : undefined;
		},
		marker: "repair",
		removeWhenEmpty: false,
		orphanTargets: homeSpellings().map(home =>
			encodeLegacyAbsoluteSessionDirName(path.join(home, entry === "-" ? "" : entry.slice(1))),
		),
	};
}

/** The pass that only goes on with the moves a bucket's intent record lists. */
const INTENT_ONLY: BucketPass = { removeWhenEmpty: false, orphanTargets: [], intentOnly: true };

/** The pass that merges a bucket of one cwd, every entry whatever its header says, into `destination`. */
function mergePass(destination: string): BucketPass {
	return {
		everything: destination,
		marker: "merge",
		removeWhenEmpty: true,
		orphanTargets: [destination],
		into: destination,
	};
}

/**
 * The pass a start that finds the bucket `entry` in the done marker runs over it again, or that plans the moves of a
 * bucket again when its intent record cannot be read: with `into`, the merge the intents record names for it.
 */
function retryPass(entry: string, into?: string): BucketPass {
	return homeSweepPass(entry) ?? repairPass(entry) ?? (into === undefined ? INTENT_ONLY : mergePass(into));
}

/**
 * The legacy buckets a start's legacy rule read: each name as this platform compares it, with the directories that
 * name reached (device and inode; empty when nothing was there). On a volume that ignores case, two spellings of a
 * name reach one directory, which is read once; on a macOS or Windows volume that keeps case they are two buckets.
 */
type VisitedBuckets = Map<string, Set<string>>;

/**
 * Record a read of the legacy bucket `entry` by the legacy rule; false when this start read it already: a name it
 * read with nothing there now, or the same directory under a name that compares equal.
 */
function firstLegacyVisit(visited: VisitedBuckets, sessionsRoot: string, entry: string): boolean {
	const name = comparableName(entry);
	let identity = "";
	try {
		const found = entryAt(path.join(sessionsRoot, entry));
		if (found) identity = `${found.dev}:${found.ino}`;
	} catch {
		// An entry that cannot be read counts as absent: its pass reports it.
	}
	const seen = visited.get(name);
	if (seen === undefined) {
		visited.set(name, new Set([identity]));
		return true;
	}
	if (identity === "" || seen.has(identity)) return false;
	seen.add(identity);
	return true;
}

/**
 * Migrate the bucket `entry` by `pass`; whether nothing is left in it for a later start. The legacy rule reads a
 * bucket once per start (`visited`): the start's own legacy pass skips a legacy bucket the sweep read by that rule.
 */
function visitBucket(sessionsRoot: string, entry: string, pass: BucketPass, visited: VisitedBuckets): boolean {
	if (pass.marker === "legacy" && !firstLegacyVisit(visited, sessionsRoot, entry)) return true;
	return migrateBucket(path.join(sessionsRoot, entry), sessionsRoot, pass);
}

/**
 * The sweep of every legacy bucket, once per migration version: each legacy home bucket ({@link homeSweepPass}) and
 * each home-relative bucket ({@link repairPass}), each bucket an intent record names moves to finish in, and any
 * bucket an older version's done marker left for later. Returns the buckets a later start visits again.
 */
function sweepLegacyBuckets(sessionsRoot: string, earlier: readonly string[], visited: VisitedBuckets): Set<string> {
	const pending = new Set<string>();
	const run = (entry: string, pass: BucketPass) => {
		if (!visitBucket(sessionsRoot, entry, pass, visited)) pending.add(entry);
	};
	for (const entry of earlier) run(entry, retryPass(entry));
	const entries = fs.readdirSync(sessionsRoot);
	for (const entry of entries) {
		const pass = homeSweepPass(entry);
		if (pass) run(entry, pass);
	}
	for (const entry of entries) {
		const pass = repairPass(entry);
		if (pass) run(entry, pass);
	}
	for (const entry of entries) {
		if (!homeSweepPass(entry) && !repairPass(entry) && mayHoldIntent(path.join(sessionsRoot, entry))) {
			run(entry, INTENT_ONLY);
		}
	}
	return pending;
}

/**
 * Whether the entry `dir` of the sessions root may hold an intent record: false for one that is not a directory (the
 * migration's own lock and done records sit beside the buckets) or holds none. A bucket that cannot be read counts,
 * so its pass reports it and a later start tries it again.
 */
function mayHoldIntent(dir: string): boolean {
	try {
		return entryAt(path.join(dir, LEGACY_MIGRATION_INTENT)) !== undefined;
	} catch (error) {
		return !(isEnotdir(error) || isEnoent(error));
	}
}

/**
 * Go on with the moves of every intent record a start left, before anything else a start does: in each bucket the
 * sessions root's intents record names, whatever cwd wrote it and whatever the done record says. A move whose
 * journal's header could not be read waits for a pass over its own bucket. A bucket whose moves are not all done stays
 * named for the next start; a record that cannot be read is planned again by the bucket's own pass. An intents record
 * that cannot be read is rebuilt from the buckets that hold an intent record.
 */
function replayIntents(sessionsRoot: string): void {
	try {
		let index = readIntentIndex(sessionsRoot);
		if (index === null) {
			logger.warn("Legacy session migration intents record not read; every bucket is checked for an intent", {
				sessionsRoot,
			});
			const buckets = fs.readdirSync(sessionsRoot).filter(entry => mayHoldIntent(path.join(sessionsRoot, entry)));
			index = { buckets, into: {} };
			writeIntentIndex(sessionsRoot, index);
		}
		const { buckets, into } = index;
		const left = buckets.filter(name => {
			try {
				const repair = retryPass(name, into[name]);
				return !migrateBucket(path.join(sessionsRoot, name), sessionsRoot, {
					...INTENT_ONLY,
					into: into[name],
					repair,
				});
			} catch (error) {
				logger.warn("Legacy session migration record not finished", { bucket: name, error: String(error) });
				return true;
			}
		});
		if (left.length !== buckets.length) writeIntentIndex(sessionsRoot, { buckets: left, into });
	} catch (error) {
		logger.warn("Legacy session migration intents not replayed", { sessionsRoot, error: String(error) });
	}
}

/**
 * The sweep a start runs before its own cwd's buckets, after it finishes every intent record left
 * ({@link replayIntents}): every bucket once per migration version (recorded in the done marker in the sessions root),
 * then, at each later start, only the buckets the marker names for a later start. A repeat start with nothing left
 * reads those two files.
 */
function sweepOnce(sessionsRoot: string, visited: VisitedBuckets): void {
	if (migratedSessionRoots.has(sessionsRoot)) return;
	migratedSessionRoots.add(sessionsRoot);
	replayIntents(sessionsRoot);
	const done = readDoneMarker(sessionsRoot);
	if (done?.version !== LEGACY_MIGRATION_VERSION) {
		writeDoneMarker(sessionsRoot, sweepLegacyBuckets(sessionsRoot, done?.pending ?? [], visited));
		return;
	}
	if (done.pending.length === 0) return;
	const left = done.pending.filter(entry => !visitBucket(sessionsRoot, entry, retryPass(entry), visited));
	if (left.length !== done.pending.length) writeDoneMarker(sessionsRoot, left);
}

function encodeLegacyAbsoluteSessionDirName(cwd: string): string {
	const resolvedCwd = path.resolve(cwd);
	return `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function encodeRelativeSessionDirName(prefix: string, relative: string): string {
	const encoded = relative.replace(/[/\\:]/g, "-");
	return encoded ? (prefix.endsWith("-") ? `${prefix}${encoded}` : `${prefix}-${encoded}`) : prefix;
}

/**
 * Reconstruct the short-lived hashed session dir name used by 17.2.5-17.2.8
 * (reverted PR #7397): `<scope>-<readable>-<sha256hex>` keyed by the canonical
 * cwd. Kept only so {@link mergeOlderBucket} can recover sessions
 * stranded when 17.2.9 restored the legacy names without a reverse migration.
 */
function encodeHashedSessionDirName(canonicalCwd: string, scope: "home" | "tmp" | "abs"): string {
	const normalized = canonicalCwd.replaceAll("\\", "/");
	const readable = path
		.basename(canonicalCwd)
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(-80);
	const digest = Bun.SHA256.hash(normalized, "hex");
	return `${scope}-${readable || "project"}-${digest}`;
}

/** Whether `relative` (from `path.relative(root, target)`) stays at or inside `root`. */
function isRelativeWithin(relative: string): boolean {
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

interface DefaultSessionDirName {
	encodedDirName: string;
	hashedDirName: string;
	/** Home-relative name a temp-root cwd got while home was checked first; migrated forward. */
	shadowedHomeDirName?: string;
	/** Hashed home-scoped name from before temp-root precedence. */
	shadowedHomeHashedDirName?: string;
	resolvedCwd: string;
	/** The physical path of the cwd, which classifies it. */
	canonicalCwd: string;
}

function getDefaultSessionDirName(cwd: string): DefaultSessionDirName {
	const resolvedCwd = path.resolve(cwd);
	const canonicalCwd = resolveEquivalentPath(resolvedCwd);
	const home = os.homedir();
	const canonicalHome = resolveEquivalentPath(home);
	const tempRoot = os.tmpdir();
	const canonicalTempRoot = resolveEquivalentPath(tempRoot);
	const homeRelative = path.relative(canonicalHome, canonicalCwd);
	const tempRelative = path.relative(canonicalTempRoot, canonicalCwd);
	const inHome = isRelativeWithin(homeRelative);
	let encodedDirName: string;
	let shadowedHomeDirName: string | undefined;
	let shadowedHomeHashedDirName: string | undefined;
	let scope: "home" | "tmp" | "abs";
	// The temp root is checked first: it is the more specific root wherever it
	// nests inside home (Windows' `%USERPROFILE%\AppData\Local\Temp`).
	if (isRelativeWithin(tempRelative)) {
		encodedDirName = encodeRelativeSessionDirName("-tmp", tempRelative);
		if (inHome) {
			shadowedHomeDirName = encodeRelativeSessionDirName("-", homeRelative);
			shadowedHomeHashedDirName = encodeHashedSessionDirName(canonicalCwd, "home");
		}
		scope = "tmp";
	} else if (inHome) {
		encodedDirName = encodeRelativeSessionDirName("-", homeRelative);
		scope = "home";
	} else {
		encodedDirName = encodeLegacyAbsoluteSessionDirName(canonicalCwd);
		scope = "abs";
	}
	return {
		encodedDirName,
		hashedDirName: encodeHashedSessionDirName(canonicalCwd, scope),
		shadowedHomeDirName,
		shadowedHomeHashedDirName,
		resolvedCwd,
		canonicalCwd,
	};
}

/**
 * A filter for the sessions listed from the bucket `dir` for `cwd`: false for a session whose header records another
 * directory whose bucket is `cwd`'s own. The bucket name encodes `/` and `-` alike, so `~/foo/bar` and `~/foo-bar`
 * share `-foo-bar`. False too for a session of a directory in home whose old (legacy) bucket name is `cwd`'s own
 * (`~/x` and `/home/u-x` share `--home-u-x--`): the migration keeps that old name beside the session's new one until
 * it is quiet for one start, and the session is listed once, at its new name. True for a session with no recorded
 * cwd, and for every session when `dir` is not `cwd`'s own bucket. It resolves `cwd` once and each other recorded cwd
 * once, so a listing resolves no path per session.
 */
export function ownSessionFilter(cwd: string, dir: string): (sessionCwd: string | undefined) => boolean {
	const here = getDefaultSessionDirName(cwd);
	const bucket = comparableName(here.encodedDirName);
	if (comparableName(path.basename(dir)) !== bucket) return () => true;
	const canonical = comparableName(here.canonicalCwd);
	const own = new Set([comparableName(here.resolvedCwd), canonical]);
	const verdicts = new Map<string, boolean>();
	return sessionCwd => {
		if (!sessionCwd || !isFullyQualifiedPath(sessionCwd)) return true;
		const key = comparableName(sessionCwd);
		if (own.has(key)) return true;
		let verdict = verdicts.get(key);
		if (verdict === undefined) {
			const there = getDefaultSessionDirName(sessionCwd);
			verdict =
				comparableName(there.encodedDirName) !== bucket
					? !(homeRelativePath(sessionCwd) !== undefined && legacyNamesOf(sessionCwd).has(bucket))
					: comparableName(there.canonicalCwd) === canonical;
			verdicts.set(key, verdict);
		}
		return verdict;
	};
}

/**
 * Whether the session file `file` is an old name the legacy migration keeps until it is quiet: its bucket's intent
 * record still lists moves. A listing that finds a session at two names shows the other one.
 */
export function isLegacyMigrationOldName(file: string): boolean {
	return fs.existsSync(path.join(path.dirname(file), LEGACY_MIGRATION_INTENT));
}

/**
 * Merge the older bucket `oldName` of this cwd (a hashed name of 17.2.5-17.2.8, or the hashed home name of a temp-root
 * cwd) into `sessionDir`: each session by the per-session move under its lease ({@link moveSession}), every session
 * whatever its header says, never the whole bucket by one rename, which would take a session a running process holds.
 * Nothing moves when `sessionDir` is something other than a directory, or is the older bucket under another name.
 * Best effort.
 */
function mergeOlderBucket(oldName: string, sessionDir: string, sessionsRoot: string): void {
	const oldDir = path.join(sessionsRoot, oldName);
	if (oldDir === sessionDir) return;
	try {
		if (!entryAt(oldDir)) return;
		if (sameDirectory(oldDir, sessionDir)) {
			logger.warn("Older session bucket not merged: it is the destination bucket under another name", {
				oldPath: oldDir,
				newPath: sessionDir,
			});
			return;
		}
		const there = fs.statSync(sessionDir, { throwIfNoEntry: false });
		if (there !== undefined && !there.isDirectory()) {
			logger.warn("Older session bucket not merged: its destination is not a directory", {
				oldPath: oldDir,
				newPath: sessionDir,
			});
			return;
		}
	} catch (error) {
		logger.warn("Failed to migrate older session directory", {
			oldPath: oldDir,
			newPath: sessionDir,
			error: String(error),
		});
		return;
	}
	migrateRecordedBucket(sessionsRoot, oldName, mergePass(path.basename(sessionDir)));
}

/**
 * Every legacy migration of a start, under the migration lock: the sweep of every legacy bucket once per migration
 * version ({@link sweepOnce}), then the older names of this cwd's own bucket.
 */
function migrateLegacySessions(sessionsRoot: string, names: DefaultSessionDirName, sessionDir: string): void {
	currentStart = crypto.randomUUID();
	ranThisStart.clear();
	provenApart.clear();
	const visited: VisitedBuckets = new Map();
	try {
		sweepOnce(sessionsRoot, visited);
	} catch (error) {
		// It wrote no done record, so the next start sweeps again; this cwd's own older buckets still migrate now.
		logger.warn("Legacy session sweep failed", { sessionsRoot, error: String(error) });
	}
	const here = comparableName(names.encodedDirName);
	const toHere = (headerCwd: string) =>
		comparableName(getDefaultSessionDirName(headerCwd).encodedDirName) === here ? names.encodedDirName : undefined;
	/** Move the sessions of the older name `name` whose header cwd gets this cwd's bucket, unless it is that bucket. */
	const migrateOlderName = (name: string, marker: string) => {
		if (sameDirectory(path.join(sessionsRoot, name), sessionDir)) {
			logger.warn("Legacy sessions not moved: their bucket is the destination bucket under another name", {
				bucket: path.join(sessionsRoot, name),
				destination: sessionDir,
			});
			return;
		}
		migrateRecordedBucket(sessionsRoot, name, {
			destinationOf: toHere,
			marker,
			removeWhenEmpty: true,
			orphanTargets: [names.encodedDirName],
		});
	};
	// The legacy absolute name from the cwd's spelling and from its physical path. Either can be another directory's
	// live name (`~/x` and `/home/u-x` share `--home-u-x--`), so only the sessions whose header cwd gets this cwd's
	// bucket move. The sweep read a legacy home bucket by the same rule.
	for (const legacyName of new Set([names.resolvedCwd, names.canonicalCwd].map(encodeLegacyAbsoluteSessionDirName))) {
		if (legacyName === names.encodedDirName || !firstLegacyVisit(visited, sessionsRoot, legacyName)) continue;
		migrateOlderName(legacyName, "legacy");
	}
	// The home-relative name a temp-root cwd once got is also the live name of a directory in home (`~/cache/x` and
	// `~/cache-x` share `-cache-x` when the temp root is `~/cache`), so the same per-file rule applies.
	const shadow = names.shadowedHomeDirName;
	if (shadow && shadow !== names.encodedDirName) migrateOlderName(shadow, "shadow");
	if (names.shadowedHomeHashedDirName) mergeOlderBucket(names.shadowedHomeHashedDirName, sessionDir, sessionsRoot);
	mergeOlderBucket(names.hashedDirName, sessionDir, sessionsRoot);
}

export function resolveManagedSessionRoot(sessionDir: string, cwd: string): string | undefined {
	const currentDirName = path.basename(sessionDir);
	const { encodedDirName } = getDefaultSessionDirName(cwd);
	if (currentDirName !== encodedDirName && currentDirName !== encodeLegacyAbsoluteSessionDirName(cwd)) {
		return undefined;
	}
	return path.dirname(sessionDir);
}

/**
 * Default session directory for `cwd` under `sessionsRoot`, without the legacy
 * migrations or directory creation {@link computeDefaultSessionDir} performs.
 * Read-only lookups (the `archive` eval prelude) use it so querying a project
 * never creates or moves a session bucket.
 */
export function sessionDirForCwd(cwd: string, sessionsRoot: string = getSessionsDir()): string {
	return path.join(sessionsRoot, getDefaultSessionDirName(cwd).encodedDirName);
}

/**
 * Session directories for `cwd`'s folder in the other worktrees of its git
 * repository, under the sessions root holding `sessionDir`: every worktree git
 * lists, plus agent-managed ones (`/wt`, PR checkouts) found by name, so a
 * worktree removed since still counts. `/wt` moves a session into a linked
 * worktree's directory; the session picker lists these so it stays resumable
 * from the checkout it left, and vice versa.
 *
 * Empty outside git, when `cwd` sits outside its checkout, when `sessionDir`
 * is not cwd-derived (a custom `--session-dir`), or when git metadata is
 * unreadable.
 */
export async function worktreeSessionDirs(
	cwd: string,
	sessionDir: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string[]> {
	const sessionsRoot = resolveManagedSessionRoot(sessionDir, cwd);
	if (!sessionsRoot) return [];
	try {
		const repo = vcs.git(cwd);
		const prefix = repo?.prefixOf(cwd);
		if (!repo || prefix == null) return [];
		await storage.refresh?.();
		const dirs = new Set(managedWorktreeSessionDirs(repo.primaryRoot(), prefix, sessionsRoot, storage));
		for (const worktree of await repo.worktrees()) {
			dirs.add(sessionDirForCwd(path.resolve(worktree.path, prefix), sessionsRoot));
		}
		dirs.delete(path.resolve(sessionDir));
		return [...dirs];
	} catch (error) {
		logger.debug("Worktree session directory lookup failed", { cwd, error: String(error) });
		return [];
	}
}

/** Stand-in worktree name: encoding a path through it yields the name around any managed worktree's. */
const WORKTREE_NAME_PROBE = "{worktree}";

/**
 * Session directories for the `prefix` folder of agent-managed worktrees of
 * the repository at `primaryRoot`, matched by directory name. Those worktrees
 * live at `<worktree base>/<slug>-<hashPath(primaryRoot)>[-<n>]` (see
 * `createSessionWorktree` and `resolveAvailableWorktreePath`), so the match
 * needs no git metadata and survives the worktree's removal. The bucket names
 * come from `storage`: a key-indexed one (`session.storage: sql`) keeps a
 * bucket as a key prefix with no directory on disk.
 */
function managedWorktreeSessionDirs(
	primaryRoot: string,
	prefix: string,
	sessionsRoot: string,
	storage: SessionStorage,
): string[] {
	// Encode against the canonical base: a live worktree's directory was named
	// from its realpath, and the probe path does not exist to be resolved.
	const probe = path.join(resolveEquivalentPath(getWorktreesDir()), WORKTREE_NAME_PROBE, prefix);
	const [head, tail] = path.basename(sessionDirForCwd(probe, sessionsRoot)).split(WORKTREE_NAME_PROBE);
	if (tail === undefined) return [];
	// The name hashes the root as spelled when the worktree was made; a symlinked
	// spelling (macOS `/tmp` vs `/private/tmp`) hashes differently, so accept both.
	const hashes = new Set([hashPath(primaryRoot), hashPath(resolveEquivalentPath(primaryRoot))]);
	const name = new RegExp(`^[\\w.-]+-(?:${[...hashes].join("|")})(?:-\\d+)?$`);
	let entries: string[];
	try {
		entries = storage.listDirsSync(sessionsRoot);
	} catch {
		return [];
	}
	const dirs: string[] = [];
	for (const entry of entries) {
		if (entry.length <= head.length + tail.length || !entry.startsWith(head) || !entry.endsWith(tail)) continue;
		if (name.test(entry.slice(head.length, entry.length - tail.length))) dirs.push(path.join(sessionsRoot, entry));
	}
	return dirs;
}

/**
 * Compute the default session directory for a cwd.
 * Classifies cwd by canonical location so symlink/alias paths resolve to the
 * same home-relative or temp-root directory names as their real targets.
 */
export function computeDefaultSessionDir(
	cwd: string,
	storage: SessionStorage,
	sessionsRoot: string = getSessionsDir(),
): string {
	const names = getDefaultSessionDirName(cwd);
	const sessionDir = path.join(sessionsRoot, names.encodedDirName);
	if (fs.existsSync(sessionsRoot)) {
		withMigrationLock(sessionsRoot, () => migrateLegacySessions(sessionsRoot, names, sessionDir));
	}
	try {
		storage.ensureDirSync(sessionDir);
	} catch (error) {
		// A store that refuses the directory refuses the session's writes too;
		// the first one makes it, and its refusal is reported and retried as any
		// refused write is. Any other error stops the caller, as before.
		if (!isSessionStoreWriteRefusal(error)) throw error;
	}
	return sessionDir;
}

// =============================================================================
// Terminal breadcrumbs: maps terminal (TTY) -> last session file for --continue
// =============================================================================

/** Prefix for the optional cwd device+inode line in a terminal breadcrumb. */
const CWDSTAT_PREFIX = "cwdstat ";

export interface CwdIdentity {
	dev: string;
	ino: string;
}

/**
 * Snapshot the directory identity of `cwd` for later move detection.
 * A later path with the same device+inode is the same directory after rename.
 */
export function readCwdIdentity(cwd: string): CwdIdentity | undefined {
	try {
		const st = fs.statSync(path.resolve(cwd), { bigint: true });
		if (!st.isDirectory()) return undefined;
		return { dev: st.dev.toString(), ino: st.ino.toString() };
	} catch {
		return undefined;
	}
}

/**
 * True when `targetCwd` is the same directory that `cwdIdentity` was recorded
 * from — i.e. the project was renamed or moved, not merely deleted/unmounted.
 * Missing identity (legacy breadcrumb, or cwd absent at write time) is not evidence.
 *
 * Same-filesystem `mv` and `git worktree move` preserve `dev`+`ino` and qualify.
 * A cross-filesystem `mv` is copy+unlink (new inode, possibly new `dev`) and
 * therefore returns false — that is intentional. Absence is not a move; we
 * would rather leave the session in the original bucket than steal it into an
 * unrelated continue cwd (#11565).
 */
export function hasPositiveMovedProjectEvidence(cwdIdentity: CwdIdentity | undefined, targetCwd: string): boolean {
	if (!cwdIdentity) return false;
	const target = readCwdIdentity(targetCwd);
	return target !== undefined && target.dev === cwdIdentity.dev && target.ino === cwdIdentity.ino;
}

function parseBreadcrumbExtras(lines: string[]): {
	fresh: boolean;
	cwdIdentity: CwdIdentity | undefined;
} {
	let fresh = false;
	let cwdIdentity: CwdIdentity | undefined;
	for (const extra of lines.slice(2)) {
		if (extra === "fresh") {
			fresh = true;
			continue;
		}
		if (extra.startsWith(CWDSTAT_PREFIX)) {
			const [dev, ino] = extra.slice(CWDSTAT_PREFIX.length).split(" ");
			if (dev && ino) cwdIdentity = { dev, ino };
		}
	}
	return { fresh, cwdIdentity };
}

/** A terminal breadcrumb's recorded fields, before any check against the filesystem. */
export interface ParsedTerminalBreadcrumb {
	cwd: string;
	/** As recorded; a relative path resolves against `cwd`. */
	sessionFile: string;
	fresh: boolean;
	cwdIdentity: CwdIdentity | undefined;
}

/** Parse breadcrumb file content; null when it lacks the cwd and session lines. */
export function parseTerminalBreadcrumb(content: string): ParsedTerminalBreadcrumb | null {
	const lines = content.trim().split("\n");
	if (lines.length < 2) return null;
	return { cwd: lines[0], sessionFile: lines[1], ...parseBreadcrumbExtras(lines) };
}

/**
 * Storage facts about the writing session manager that decide whether the
 * custom-files registry can usefully record its transcript.
 *
 * A transcript under another agent dir's managed root still needs its marker:
 * the manager writes blobs to the current agent dir's store, and only that
 * agent dir's gc decides their reachability, which never scans the other root.
 */
export interface CustomSessionFileScope {
	/**
	 * The session lives in a non-filesystem storage backend. A marker names a
	 * local path gc reads from disk, so it would only ever dangle.
	 */
	remoteStorage?: boolean;
}

/**
 * Overwrite `file` with `content` unless it already holds exactly that, so
 * re-recording an unchanged pointer costs a read instead of a disk write.
 */
function writeIfChangedSync(file: string, content: string): void {
	try {
		if (fs.readFileSync(file, "utf8") === content) return;
	} catch {
		// Missing or unreadable: write it below.
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

/**
 * Record a session's exact file in the persistent custom-files registry when
 * the managed-root glob scan cannot fully account for it. Idempotent: the
 * marker is keyed by a hash of the resolved file, and its content is the
 * absolute path. Best-effort — a failure here must never break session
 * creation.
 *
 * `sessionFile` may be relative (e.g. `--session .omp-sessions/work`); it is
 * resolved against the recorded `cwd`, matching how the breadcrumb stores it.
 */
function recordCustomSessionFile(cwd: string, sessionFile: string, scope: CustomSessionFileScope | undefined): void {
	if (scope?.remoteStorage) return;
	try {
		const resolvedSessionFile = path.resolve(cwd, sessionFile);
		if (resolvedSessionFile.endsWith(".jsonl") && pathIsWithin(getSessionsDir(), resolvedSessionFile)) return;
		writeIfChangedSync(path.join(getCustomSessionFilesDir(), hashPath(resolvedSessionFile)), resolvedSessionFile);
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Custom session file record failed", { err });
	}
}

/**
 * Write a breadcrumb linking the current terminal to a session file.
 * The breadcrumb contains the cwd and session path so --continue can
 * find "this terminal's last session" even when running concurrent instances.
 *
 * `fresh` marks a freshly minted, lazy session whose JSONL is not yet
 * materialized. A fresh breadcrumb is honored by
 * {@link readTerminalBreadcrumbEntry} even when its target file is still absent,
 * so a same-terminal relaunch does not fall back to an older transcript. Explicit
 * `SessionManager.newSession()` boundaries are materialized and therefore also
 * survive relaunches whose terminal identity changed. Once any lazy session
 * materializes, the caller rewrites the breadcrumb with `fresh:false` so a later
 * external delete is still treated as a genuinely stale crumb.
 *
 * When `cwd` exists, the breadcrumb also records its device+inode so
 * `--continue` can tell a rename/move from a deleted or unmounted path.
 *
 * `scope` describes the writing manager's storage so the custom-files registry
 * skips transcripts a marker cannot help gc read (see {@link CustomSessionFileScope}).
 */
export function writeTerminalBreadcrumb(
	cwd: string,
	sessionFile: string,
	fresh = false,
	scope?: CustomSessionFileScope,
): void {
	// Persist session files the managed-root glob scan cannot fully account for,
	// regardless of terminal identity. Storage GC needs the exact path after the
	// per-terminal breadcrumb is overwritten by a later session.
	recordCustomSessionFile(cwd, sessionFile, scope);

	const terminalId = getTerminalId();
	if (!terminalId) return;

	const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId);
	const extras: string[] = [];
	if (fresh) extras.push("fresh");
	const identity = readCwdIdentity(cwd);
	if (identity) extras.push(`${CWDSTAT_PREFIX}${identity.dev} ${identity.ino}`);
	const extraBlock = extras.length > 0 ? `${extras.join("\n")}\n` : "";
	const content = `${cwd}\n${sessionFile}\n${extraBlock}`;
	// Synchronous + best-effort. Infrequent (session create/switch/reset, never
	// per-append), and writing in order matters: a lazy fresh-session crumb is
	// re-stamped non-fresh the instant the session materializes, so an async
	// fire-and-forget could land the two writes out of order and leave a
	// materialized session marked fresh. Re-recording the same session (resume,
	// cwd re-adoption) leaves an identical crumb alone instead of rewriting it.
	try {
		writeIfChangedSync(breadcrumbFile, content);
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Terminal breadcrumb write failed", { err });
	}
}

/**
 * Clear `fresh` only if this terminal still records the exact cwd and session
 * file. A delayed sealed or held publication must not replace a later session's
 * pointer or recreate a missing/unreadable breadcrumb. The synchronous check
 * and write prevent in-process interleaving, not cross-process filesystem races.
 */
export function materializeTerminalBreadcrumb(cwd: string, sessionFile: string, scope?: CustomSessionFileScope): void {
	const terminalId = getTerminalId();
	if (!terminalId) return;

	try {
		const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId);
		const current = parseTerminalBreadcrumb(fs.readFileSync(breadcrumbFile, "utf8"));
		if (!current?.fresh || current.cwd !== cwd || current.sessionFile !== sessionFile) return;
		writeTerminalBreadcrumb(cwd, sessionFile, false, scope);
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Terminal breadcrumb materialization failed", { err });
	}
}

export interface TerminalBreadcrumb {
	cwd: string;
	sessionFile: string;
	/** The recorded session file exists on disk right now. */
	exists: boolean;
	/** Recorded as a `/new` fresh-session boundary whose JSONL may not exist yet. */
	fresh: boolean;
	/** Device+inode of `cwd` when the breadcrumb was written, if that path existed. */
	cwdIdentity?: CwdIdentity;
}

/**
 * Read the raw terminal breadcrumb for the current terminal.
 * Returns the recorded cwd + session file regardless of whether the recorded
 * cwd still matches the current one. Callers decide how to interpret a cwd
 * mismatch (e.g. a moved/renamed worktree).
 *
 * A missing target file yields `null` UNLESS the breadcrumb is a `fresh`
 * boundary — a lazy session whose JSONL was never written — in which case the
 * entry is returned with `exists:false` so the caller can distinguish it from a
 * genuinely stale/deleted breadcrumb.
 */
export async function readTerminalBreadcrumbEntry(): Promise<TerminalBreadcrumb | null> {
	const terminalId = getTerminalId();
	if (!terminalId) return null;

	try {
		const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId);
		const parsed = parseTerminalBreadcrumb(await Bun.file(breadcrumbFile).text());
		if (!parsed) return null;
		const { cwd: breadcrumbCwd, sessionFile, fresh, cwdIdentity } = parsed;

		// Through the configured storage: under `session.storage: sql` the
		// target is a row, and a filesystem check would drop every breadcrumb.
		// Asynchronously: a key-indexed store reads the row by its key when it has not loaded it.
		const exists = await defaultSessionStorage().exists(sessionFile);
		// A materialized target resumes normally; a missing target is honored only
		// for a never-written lazy fresh-session boundary.
		if (exists || fresh) return { cwd: breadcrumbCwd, sessionFile, exists, fresh, cwdIdentity };
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Terminal breadcrumb read failed", { err });
		// Breadcrumb doesn't exist or is corrupt — fall through
	}
	return null;
}
