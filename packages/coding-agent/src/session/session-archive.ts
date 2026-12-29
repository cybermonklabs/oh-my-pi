/**
 * The cold archive `omp gc --archive` writes to, and the way back out of it.
 *
 * `gc --archive` gzips a transcript to
 * `<agentDir>/archive/sessions/<bucket>/<name>.jsonl.gz` and moves its
 * artifact tree beside it. Nothing else in the agent writes there. A session
 * stays resumable because every read path that misses in the live sessions
 * tree falls back to this module, and because a session is restored to its
 * original path before any component opens it for writing — a `.jsonl.gz` is
 * never handed to the session writer.
 *
 * The archive root is routinely a symlink onto another filesystem (it is one
 * on the machine this was written for), so every walk follows symlinks and
 * nothing here renames or hard-links across the two roots.
 *
 * A restore moves a session between the two trees in two steps (transcript,
 * then artifact tree), which is also what the archive phase does in reverse,
 * so both hold `<agentDir>/gc.lock` while they do it.
 */
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { getAgentDir, getSessionsDir, isEexist, isEnoent } from "@oh-my-pi/pi-utils";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { withGcLock } from "./gc-lock";
// The loader imports `isArchivedSessionPath` from here in turn; both uses are calls made long after the module
// graph is evaluated, so the cycle costs nothing and the program keeps one header search.
import { HEADER_INCOMPLETE, readSessionHeaderId, sessionHeaderIdFromPrefix } from "./session-loader";
import type { SpendFileIdentity } from "./session-spend";
import {
	carrySpendSidecar,
	FileSessionStorage,
	heldJournalSpend,
	SessionHeldElsewhereError,
	SESSION_HEADER_READ_LIMIT,
	sessionLeaseId,
	sessionStagingPath,
	type UnleasedResumeConsent,
	unleasedClaimError,
} from "./session-storage";
import { confirmWriterClaim, confirmWriterClaimNow, revokeLease, type WriterLease } from "./writer-lease";

/** Suffix `gc --archive` gives a transcript it has compressed. */
export const ARCHIVED_SESSION_SUFFIX = ".jsonl.gz";
const SESSION_SUFFIX = ".jsonl";
const ARCHIVED_SESSION_GLOB = new Bun.Glob(`*/*${ARCHIVED_SESSION_SUFFIX}`);

/** `<agentDir>/archive/sessions`, the root `gc --archive` moves transcripts into. */
export function getArchivedSessionsDir(agentDir?: string): string {
	return path.join(path.dirname(getSessionsDir(agentDir)), "archive", "sessions");
}

export function isArchivedSessionPath(file: string): boolean {
	return file.endsWith(ARCHIVED_SESSION_SUFFIX);
}

/**
 * Live path of an archived transcript, or undefined when the file is not
 * omp's own archive copy. A `.jsonl.gz` from somewhere else is somebody's own
 * backup: omp reads and writes only inside its archive, so a caller holding
 * one is told to inflate it rather than having omp move their file.
 */
export function liveSessionPathForArchive(archiveFile: string, agentDir?: string): string | undefined {
	if (!isArchivedSessionPath(archiveFile)) return undefined;
	const relative = path.relative(getArchivedSessionsDir(agentDir), archiveFile);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	return path.join(getSessionsDir(agentDir), relative.slice(0, -".gz".length));
}

/**
 * Every archived transcript, as absolute paths, newest session first. Buckets
 * and the archive root itself are commonly symlinks onto another filesystem,
 * which `Bun.Glob` walks only when asked. The file name starts with the
 * session's own timestamp, so sorting by name orders sessions by when they
 * ran — unlike mtime, which records when gc happened to archive them.
 */
export async function listArchivedSessionFiles(agentDir?: string): Promise<string[]> {
	const archiveRoot = getArchivedSessionsDir(agentDir);
	try {
		const files = await Array.fromAsync(
			ARCHIVED_SESSION_GLOB.scan({ cwd: archiveRoot, followSymlinks: true }),
			name => path.join(archiveRoot, name),
		);
		files.sort((left, right) => path.basename(right).localeCompare(path.basename(left)));
		return files;
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/**
 * Archived transcripts whose file name carries `sessionArg` as an id prefix,
 * newest session first. With `exact`, only the archive whose id is exactly
 * `sessionArg`. The name is `<timestamp>_<id>.jsonl.gz`, so this needs no
 * decompression and stays cheap with a large archive.
 */
export async function findArchivedSessionFiles(
	sessionArg: string,
	agentDir?: string,
	exact = false,
): Promise<string[]> {
	const needle = sessionArg.toLowerCase();
	if (!needle) return [];
	const matches: string[] = [];
	for (const file of await listArchivedSessionFiles(agentDir)) {
		const name = path.basename(file, ARCHIVED_SESSION_SUFFIX).toLowerCase();
		const separator = name.lastIndexOf("_");
		const id = separator < 0 ? name : name.slice(separator + 1);
		if (exact ? id === needle : name.startsWith(needle) || id.startsWith(needle)) matches.push(file);
	}
	return matches;
}

export interface RestoredSession {
	/** Live path the transcript now occupies. */
	sessionPath: string;
	archivePath: string;
	/** Bytes of the restored transcript. */
	bytes: number;
	/** The artifact tree (subagent transcripts, tool output) came back too. */
	artifactsRestored: boolean;
	/** What restoring could not bring back, in words a caller can print. */
	notRestored: string[];
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.stat(target);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/**
 * A name a restore or a rollback needs holds a file it did not make, so it kept both and changed neither: the file at
 * `livePath`, and the archived copy at `archivedPath` (or, for a file it had to take off a name and could not put
 * back, the name it stands at now). A person decides which of the two stays.
 */
export class ArchiveRecoveryNeededError extends Error {
	readonly code = "needs-recovery";
	readonly livePath: string;
	readonly archivedPath: string;

	constructor(livePath: string, archivedPath: string, detail: string, options?: ErrorOptions) {
		super(`needs-recovery: ${detail}`, options);
		this.name = "ArchiveRecoveryNeededError";
		this.livePath = livePath;
		this.archivedPath = archivedPath;
	}
}

/**
 * What names one file whichever path reaches it: its device and inode as `lstat` reports them (on Windows, the volume
 * serial number and file index Node reports in the same fields). Two reads that agree on both saw the same file.
 */
export interface FileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	/**
	 * With `mtimeNs`, the file as it was read: the same inode written since (another size or modification time) is not
	 * that file any more, and a removal that would drop it keeps it.
	 */
	readonly size?: bigint;
	readonly mtimeNs?: bigint;
}

function identityOf(stats: BigIntStats): FileIdentity {
	return { dev: stats.dev, ino: stats.ino };
}

function isSameFile(stats: BigIntStats | undefined, identity: FileIdentity): boolean {
	return (
		stats !== undefined &&
		stats.dev === identity.dev &&
		stats.ino === identity.ino &&
		(identity.size === undefined || stats.size === identity.size) &&
		(identity.mtimeNs === undefined || stats.mtimeNs === identity.mtimeNs)
	);
}

async function lstatIfPresent(target: string): Promise<BigIntStats | undefined> {
	try {
		return await fs.lstat(target, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Whether `target` names the file `identity` identifies, itself and not a link to it. */
export async function holdsFile(target: string, identity: FileIdentity): Promise<boolean> {
	return isSameFile(await lstatIfPresent(target), identity);
}

/** Whether `error` is a filesystem refusing hard links altogether, rather than this one link. */
function linksUnsupported(error: unknown): boolean {
	const code = error instanceof Error && "code" in error ? error.code : undefined;
	return code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS";
}

/** What {@link removeOwnFile} found at the name, and did. */
export type OwnFileRemoval =
	/** The name held the file, which is gone now. */
	| { readonly outcome: "removed" }
	/** Nothing was at the name. */
	| { readonly outcome: "absent" }
	/** The name holds another file, which stands there as it was. */
	| { readonly outcome: "foreign" }
	/**
	 * Another file took the name between the check and the move and was moved off it, and could not go back without
	 * replacing a file that took the name since: it stands at `aside`, and both need a person.
	 */
	| { readonly outcome: "kept"; readonly aside: string };

/**
 * Remove `target` only while it names the file `own` identifies (one this process made, or read and has since put
 * elsewhere), and never anything else.
 *
 * A check of the name followed by an unlink of the name is two steps, and a file another process renames over the
 * name between them is the one the unlink deletes: Node has no unlink by inode. So the name is never unlinked. One
 * rename takes whatever holds the name at that instant to a fresh name beside it that nobody else uses, the identity
 * is read there, and only this process's own file is unlinked, from that private name. Another process's file taken
 * in the window goes back to the name without replacing anything ({@link putBack}).
 *
 * `links: false` where the filesystem is known to refuse hard links (the exclusive copy runs only there), so the
 * put-back does not try one.
 */
export async function removeOwnFile(
	target: string,
	own: FileIdentity,
	options?: { links?: boolean },
): Promise<OwnFileRemoval> {
	const before = await lstatIfPresent(target);
	if (!before) return { outcome: "absent" };
	if (!isSameFile(before, own)) return { outcome: "foreign" };
	// A fresh name beside the target that no writer uses and no sweep reclaims (`.tmp` is the staging sweep's).
	const aside = path.join(path.dirname(target), `.${path.basename(target)}.${Snowflake.next()}.aside`);
	try {
		await fs.rename(target, aside);
	} catch (error) {
		if (isEnoent(error)) return { outcome: "absent" };
		throw error;
	}
	const taken = await lstatIfPresent(aside);
	if (!taken) return { outcome: "absent" };
	if (isSameFile(taken, own)) {
		await fs.unlink(aside);
		return { outcome: "removed" };
	}
	return await putBack(aside, target, options?.links ?? true);
}

/**
 * Put another process's file, taken off `target` to `aside`, back at `target` without replacing anything there: by a
 * hard link, which the kernel refuses over an existing name. Without hard links nothing moves a file onto a name only
 * while the name is free (Node has no `renameat2(RENAME_NOREPLACE)` or `renamex_np(RENAME_EXCL)`), so it is renamed
 * back only to a name found free just before. A file at the name, or a put-back that fails, leaves it at `aside`.
 */
async function putBack(aside: string, target: string, links: boolean): Promise<OwnFileRemoval> {
	if (links) {
		let linked = false;
		try {
			await fs.link(aside, target);
			linked = true;
		} catch (error) {
			if (!linksUnsupported(error)) return { outcome: "kept", aside };
		}
		if (linked) {
			// The file stands at its name again; this second name of it goes.
			await fs.unlink(aside).catch(() => undefined);
			return { outcome: "foreign" };
		}
	}
	try {
		if (await lstatIfPresent(target)) return { outcome: "kept", aside };
		await fs.rename(aside, target);
		return { outcome: "foreign" };
	} catch {
		return { outcome: "kept", aside };
	}
}

/**
 * A zlib failure on its own ("unexpected end of file") says nothing about
 * what the reader was holding. Name the archive and the command that reports
 * the same thing with a reason. A filesystem failure — the archive is gone,
 * or unreadable — is passed through untouched, `code` and all: it is not a
 * damaged archive and callers test it with `isEnoent`.
 */
function archiveReadError(file: string, cause: unknown): unknown {
	// zlib failures carry a `Z_`-prefixed code; an errno is the filesystem's.
	if (cause instanceof Error && "code" in cause && /^E[A-Z]+$/.test(String(cause.code))) return cause;
	const stem = path.basename(file, ARCHIVED_SESSION_SUFFIX);
	const id = stem.slice(stem.lastIndexOf("_") + 1) || stem;
	return new Error(
		`Cannot read the archived session "${file}": ${cause instanceof Error ? cause.message : String(cause)}. ` +
			`The archive is damaged; \`omp gc --restore ${id}\` reports the same without touching it.`,
		{ cause },
	);
}

/**
 * Bytes an archived transcript inflates to. Deliberately the same strict
 * inflate the restore and the archive verification use: a reader that
 * tolerates a truncated or appended archive would show a short transcript as
 * a whole one.
 */
export async function inflateArchivedBytes(file: string): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		await pipeline(Bun.file(file).stream(), createGunzip(), async (source: NodeJS.ReadableStream) => {
			for await (const chunk of source as AsyncIterable<Uint8Array>) {
				chunks.push(chunk);
				length += chunk.byteLength;
			}
		});
	} catch (error) {
		throw archiveReadError(file, error);
	}
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** An archive file held open: every read of it goes through `handle`, and `identity` is the file `handle` reads. */
interface OpenArchive {
	readonly handle: FileHandle;
	readonly identity: FileIdentity;
}

async function openArchive(file: string): Promise<OpenArchive> {
	const handle = await fs.open(file, "r");
	try {
		return { handle, identity: identityOf(await handle.stat({ bigint: true })) };
	} catch (error) {
		await handle.close().catch(() => undefined);
		throw error;
	}
}

/** What {@link inflateArchivedTranscript} published. */
export interface InflatedTranscript {
	/** Bytes of the published transcript. */
	bytes: number;
	/** The archive file the transcript came from, read through one handle: the only file a caller may remove for it. */
	archive: FileIdentity;
	/** The transcript file published at the destination, for the caller's check that it still stands there. */
	published: FileIdentity;
}

/**
 * Inflate `source` onto `destination` through a temp file in the destination's
 * own directory, and say what it published. A truncated archive or a full
 * disk then leaves the destination untouched instead of a zero-length
 * transcript — which is exactly what a hand-written `gunzip -c … > …`
 * produces. The temp file shares the destination's directory so the publish
 * is a link, which the archive and the sessions tree being on different
 * filesystems would otherwise rule out. The publish never replaces a file:
 * a transcript another process started at the path while this one inflated
 * (and holds the lease of) stays, and this rejects with `EEXIST`.
 *
 * `sessionId` is the session whose writer claim the caller holds while this publishes, and the inflated transcript's
 * own header must name it (`undefined`: name none, for a transcript without a session header, which no claim
 * covers). The claim was decided from what `source` held before this reads it again, so a `source` replaced in
 * between inflates to another session's transcript: that is not published, and this rejects with nothing at
 * `destination` and `source` left where it is.
 *
 * `source` is opened once and read through that handle alone, so the returned `archive` identity is the file whose
 * bytes were published: a caller removes `source` only while its name still holds that file ({@link removeOwnFile}).
 */
export async function inflateArchivedTranscript(
	source: string,
	destination: string,
	sessionId: string | undefined,
): Promise<InflatedTranscript> {
	const archive = await openArchive(source);
	try {
		return await inflateFromHandle(archive, source, destination, sessionId);
	} finally {
		await archive.handle.close().catch(() => undefined);
	}
}

async function inflateFromHandle(
	archive: OpenArchive,
	source: string,
	destination: string,
	sessionId: string | undefined,
): Promise<InflatedTranscript> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	const tempPath = sessionStagingPath(destination);
	let size: number;
	try {
		const handle = await fs.open(tempPath, "w");
		await pipeline(
			archive.handle.createReadStream({ autoClose: false, start: 0 }),
			createGunzip(),
			handle.createWriteStream(),
		);
		({ size } = await fs.stat(tempPath));
	} catch (error) {
		await fs.rm(tempPath, { force: true });
		throw archiveReadError(source, error);
	}
	try {
		// The header of the bytes about to be published, not of the archive read before: those are what lands.
		const inflatedId = await readSessionHeaderId(tempPath, new FileSessionStorage());
		if (inflatedId !== sessionId) {
			const found = inflatedId === undefined ? "no session" : `session ${inflatedId}`;
			const claimed = sessionId === undefined ? "no session" : `session ${sessionId}`;
			throw new Error(
				`Cannot restore "${source}": the transcript it inflates to names ${found}, but this restore holds the ` +
					`writer claim of ${claimed}. The archive changed after that claim was taken from it, so nothing ` +
					`was restored and the archive is kept.`,
			);
		}
		const published = identityOf(await publishWithoutReplacing(tempPath, destination));
		return { bytes: size, archive: archive.identity, published };
	} finally {
		await fs.rm(tempPath, { force: true });
	}
}

/**
 * Put `file` at `destination` unless something is there already, and return the identity (device, inode, size and
 * times) of the file this put there: a hard link, which the kernel refuses over an existing name, or, on a filesystem
 * without hard links, an exclusive copy ({@link copyExclusive}). Rejects with `EEXIST` when `destination` already
 * holds something, which is left alone.
 */
async function publishWithoutReplacing(file: string, destination: string): Promise<BigIntStats> {
	try {
		await fs.link(file, destination);
	} catch (error) {
		if (!linksUnsupported(error)) throw error;
		return await copyExclusive(file, destination);
	}
	// The link is `file` under a second name, so `file` has the published file's identity; `destination` may name
	// another process's file by now.
	return await fs.stat(file, { bigint: true });
}

/**
 * Copy `file` to `destination` as a new file this makes there (`wx`: never over an existing name), and return the
 * copy's identity. A copy that fails once it has made `destination` (a full disk) removes it, so no partial file is
 * left at the real path, but only the file it made, never by its name alone ({@link removeOwnFile}): another process
 * may have put its own file there since, and that one stays. A copy that fails before it made `destination` (`file`
 * cannot be opened, or the name is taken) made nothing, and removes nothing.
 */
async function copyExclusive(file: string, destination: string): Promise<BigIntStats> {
	const source = await fs.open(file, "r");
	try {
		const mode = (await source.stat()).mode & 0o7777;
		const target = await fs.open(destination, "wx", mode);
		let made: BigIntStats | undefined;
		try {
			made = await target.stat({ bigint: true });
			const chunk = Buffer.allocUnsafe(64 * 1024);
			for (;;) {
				const { bytesRead } = await source.read(chunk, 0, chunk.byteLength, null);
				if (bytesRead === 0) break;
				let written = 0;
				while (written < bytesRead) {
					written += (await target.write(chunk, written, bytesRead - written)).bytesWritten;
				}
			}
			// `open` applies the umask; the copy keeps the mode of what it copies, as `copyFile` does.
			await target.chmod(mode);
			const published = await target.stat({ bigint: true });
			await target.close();
			return published;
		} catch (error) {
			await target.close().catch(() => undefined);
			// This copy runs only where the filesystem refused a hard link, so the put-back tries none.
			const removal = made
				? await removeOwnFile(destination, identityOf(made), { links: false }).catch(() => undefined)
				: undefined;
			if (removal?.outcome === "kept") {
				throw new ArchiveRecoveryNeededError(
					destination,
					removal.aside,
					`copying to ${destination} failed (${error instanceof Error ? error.message : String(error)}), and ` +
						`its cleanup took another process's file off that name and could not put it back, because a ` +
						`third file took the name meanwhile. That file stands at ${removal.aside}; both are kept.`,
					{ cause: error },
				);
			}
			throw error;
		}
	} finally {
		await source.close();
	}
}

/**
 * The writer leases an artifact-tree restore takes for the transcripts in the tree (a subagent's, or any file with a
 * session header), one per session and held until the tree is done, and the transcripts it did not bring back because
 * it could not take their session's lease. The restored session's own lease is the caller's, and it covers a
 * transcript of that session in the tree too.
 */
class ArtifactClaims {
	readonly refused: string[] = [];
	readonly #lease: WriterLease;
	readonly #held = new Map<string, { lease: WriterLease; release: () => void }>();

	constructor(lease: WriterLease) {
		this.#lease = lease;
	}

	/**
	 * Take the writer lease of `sessionId` to publish its transcript at `destination`: a writer claim on the file
	 * store, confirmed ({@link confirmWriterClaimNow}). False, with the refusal recorded, when it cannot be taken.
	 */
	take(sessionId: string, destination: string): boolean {
		if (sessionId === this.#lease.sessionId) {
			this.#lease.assertConfirmed(this.#lease.sessionId, this.#lease.file);
			return true;
		}
		if (this.#held.has(sessionId)) return true;
		const storage = new FileSessionStorage();
		const release = storage.claimSession(sessionId, destination, { writer: true });
		const lease = confirmWriterClaimNow(storage, { sessionId, file: destination, release });
		if (release && lease) {
			this.#held.set(sessionId, { lease, release });
			return true;
		}
		const unleased = release ? unleasedClaimError(release) : undefined;
		release?.();
		this.refused.push(`${destination} (session ${sessionId}${unleased ? `: ${unleased.message}` : ""})`);
		return false;
	}

	release(): void {
		for (const { lease, release } of this.#held.values()) {
			revokeLease(lease, "released");
			release();
		}
		this.#held.clear();
	}
}

/**
 * An entry of the archived tree a restore may drop once the whole tree is home: the file, link or directory at `path`
 * in the archive, with the identity it had when the restore read it.
 */
interface ArchivedEntry {
	readonly path: string;
	readonly identity: FileIdentity;
	readonly directory: boolean;
}

/** What bringing one archived artifact tree home found ({@link copyEntryDereferenced}). */
class TreeRestore {
	readonly claims: ArtifactClaims;
	/**
	 * Archived entries whose content stands at their live name, checked there, children before their directory: the
	 * only entries of the archive the restore drops.
	 */
	readonly home: ArchivedEntry[] = [];
	/** Live names that hold another file than the archived one: each keeps both. */
	readonly taken: string[] = [];

	constructor(lease: WriterLease) {
		this.claims = new ArtifactClaims(lease);
	}

	/** Record the archived file `source` as home at `destination` when `home`, else its live name as taken. */
	settle(source: string, destination: string, home: boolean, archived: FileIdentity | undefined): void {
		if (!home) {
			this.taken.push(`${destination} holds another file than the archived ${source}`);
		} else if (archived) {
			this.home.push({ path: source, identity: archived, directory: false });
		}
	}
}

/**
 * Whether the live file `live` carries the bytes of the file `archived`: the same bytes, or, for a transcript (which
 * only grows at its end), those bytes as its start. A name that is not a regular file (a symlink) carries nothing.
 */
async function liveCarries(archived: string, live: string, transcript: boolean): Promise<boolean> {
	if (!(await fs.lstat(live).catch(() => undefined))?.isFile()) return false;
	const want = await fs.open(archived, "r");
	try {
		const have = await fs.open(live, "r");
		try {
			const length = (await want.stat()).size;
			const liveLength = (await have.stat()).size;
			if (transcript ? liveLength < length : liveLength !== length) return false;
			const left = Buffer.allocUnsafe(64 * 1024);
			const right = Buffer.allocUnsafe(64 * 1024);
			for (let offset = 0; offset < length;) {
				const span = Math.min(left.byteLength, length - offset);
				const a = await want.read(left, 0, span, offset);
				const b = await have.read(right, 0, span, offset);
				if (
					a.bytesRead !== span ||
					b.bytesRead !== span ||
					!left.subarray(0, span).equals(right.subarray(0, span))
				) {
					return false;
				}
				offset += span;
			}
			return true;
		} finally {
			await have.close();
		}
	} finally {
		await want.close();
	}
}

/**
 * Make the live directory `destination` for the archived directory `source`, exclusively: a name another process took
 * after the caller's check is judged as it stands then, so a directory there is used and anything else (a symlink to a
 * directory outside the tree) refuses before anything is written through it.
 */
async function makeDirectory(source: string, destination: string): Promise<void> {
	try {
		await fs.mkdir(destination);
		return;
	} catch (error) {
		if (!isEexist(error)) throw error;
	}
	if (!(await fs.lstat(destination)).isDirectory()) {
		throw new Error(`${destination} is not a directory, so ${source} cannot be restored into it`);
	}
}

/**
 * Copy one entry out of the archive, resolving symlinks into real files.
 *
 * Each file lands on a temp beside its destination and is published from
 * there the way the transcript is ({@link publishWithoutReplacing}), so a
 * killed restore never leaves a partial file at a real path — if it did, the
 * retry below would take that partial for a finished one, skip it, and then
 * drop the archive's complete copy — and a file another process puts at the
 * name after the check below stays.
 *
 * An archived file is home, and its archive copy may go, only once its live name is checked to hold it: the file this
 * published, still there, or — at a name already taken, which is never replaced — a file carrying the archived bytes
 * (the same bytes, or for a transcript those bytes as its start: a restore finishing an interrupted attempt, the live
 * side carried on since). A taken name holding anything else is recorded as taken, and both copies stay. A live entry
 * of a different kind (a directory where the archive holds a file) is not something a restore may resolve, so it is
 * reported instead.
 *
 * A transcript is published only under its session's writer claim
 * ({@link ArtifactClaims}): one whose session another process holds is that
 * process's to write, so it is left in the archive and recorded as refused.
 *
 * `viaLink`: the entry was reached through a symlink in the archive, so it is not the archive's own to drop; only the
 * link is.
 */
async function copyEntryDereferenced(
	source: string,
	destination: string,
	tree: TreeRestore,
	viaLink = false,
): Promise<void> {
	const entry = await lstatIfPresent(source);
	if (!entry) return;
	const archived = viaLink ? undefined : identityOf(entry);
	const stat = await fs.stat(source).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	// A link whose target is gone, a socket or a FIFO: nothing to carry, nothing to lose, so the entry is done.
	if (!stat || (!stat.isDirectory() && !stat.isFile())) {
		if (archived) tree.home.push({ path: source, identity: archived, directory: false });
		return;
	}
	const existing = await fs.lstat(destination).catch(() => undefined);
	if (stat.isDirectory()) {
		if (existing && !existing.isDirectory()) {
			throw new Error(`${destination} is not a directory, so ${source} cannot be restored into it`);
		}
		if (!existing) await makeDirectory(source, destination);
		// `mkdir` applies the umask, so a tree deliberately tightened below it
		// would otherwise come back readable to more than it was.
		await fs.chmod(destination, stat.mode & 0o7777);
		const throughLink = viaLink || entry.isSymbolicLink();
		for (const name of await fs.readdir(source)) {
			await copyEntryDereferenced(path.join(source, name), path.join(destination, name), tree, throughLink);
		}
		// A link to a directory is dropped as a link: what it points at is not the archive's.
		if (archived) tree.home.push({ path: source, identity: archived, directory: !entry.isSymbolicLink() });
		return;
	}
	if (existing?.isDirectory()) {
		throw new Error(`${destination} is a directory, so the archived file ${source} cannot be restored over it`);
	}
	if (existing) {
		const transcript = (await readSessionHeaderId(source, new FileSessionStorage())) !== undefined;
		tree.settle(source, destination, await liveCarries(source, destination, transcript), archived);
		return;
	}
	// Named so `omp gc` reclaims it: a killed copy leaves it behind, and the
	// staging sweep already clears a writer's abandoned temps.
	const tempPath = sessionStagingPath(destination);
	// Read the archived journal's summary before its bytes are copied: it may only be carried to those bytes.
	const held = heldJournalSpend(source);
	let written: SpendFileIdentity | undefined;
	let published: BigIntStats | undefined;
	try {
		await fs.copyFile(source, tempPath);
		// The session the staged bytes name, since those are the bytes published.
		const sessionId = await readSessionHeaderId(tempPath, new FileSessionStorage());
		if (sessionId !== undefined && !tree.claims.take(sessionId, destination)) return;
		try {
			// The spend summary is bound to the file published at the name: the linked temp, or the exclusive copy.
			published = await publishWithoutReplacing(tempPath, destination);
			if (destination.endsWith(SESSION_SUFFIX)) written = published;
		} catch (error) {
			// A file put at the name since the check above stays, and carries no summary of these bytes; a directory
			// there is reported, as above.
			if (!isEexist(error) || (await fs.lstat(destination)).isDirectory()) throw error;
		}
		const home = published
			? await holdsFile(destination, identityOf(published))
			: await liveCarries(tempPath, destination, sessionId !== undefined);
		tree.settle(source, destination, home, archived);
	} finally {
		await fs.rm(tempPath, { force: true });
	}
	// Only the file this restore published takes the archived summary: one another writer put at the name keeps its own.
	if (published) carrySpendSidecar(source, destination, held, written);
}

/**
 * Drop the archive's copy of each entry that came home, children before their directory: a file or a link only while
 * its name still holds the one the restore read ({@link removeOwnFile}), a directory only once it is empty. Returns
 * what stays, and why.
 */
async function dropArchivedEntries(entries: readonly ArchivedEntry[]): Promise<string[]> {
	const left: string[] = [];
	for (const entry of entries) {
		if (entry.directory) {
			try {
				await fs.rmdir(entry.path);
			} catch (error) {
				// A directory left holding a file named below is that file's report; one holding entries this restore
				// never saw is its own.
				if (!isEnoent(error) && left.length === 0) {
					left.push(`${entry.path} holds entries this restore did not bring home, so it stays`);
				}
			}
			continue;
		}
		const removal = await removeOwnFile(entry.path, entry.identity);
		if (removal.outcome === "foreign") {
			left.push(`${entry.path} holds another file than the one restored from it, so that file stays`);
		} else if (removal.outcome === "kept") {
			left.push(
				`another file took ${entry.path} while its archived copy was dropped, and could not go back without ` +
					`replacing a third; it stands at ${removal.aside}`,
			);
		}
	}
	return left;
}

/**
 * Bring an archived artifact tree home, then drop the archive's copy of what came home. `lease` is the restored
 * session's, which the caller holds; a transcript of any other session in the tree is published under a lease of its
 * own ({@link ArtifactClaims}). When one of those leases is refused, or a live name holds another file than the
 * archived one, the archive keeps the whole tree and this rejects naming each, both paths of a taken name: a restore
 * after that session is closed, or after a person settles the taken name, finishes the tree.
 */
async function copyTreeDereferenced(source: string, destination: string, lease: WriterLease): Promise<void> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	const tree = new TreeRestore(lease);
	try {
		await copyEntryDereferenced(source, destination, tree);
		const kept: string[] = [];
		if (tree.claims.refused.length > 0) {
			kept.push(
				`the transcripts of sessions another omp process holds stay in the archive, with the rest of the tree: ` +
					`${tree.claims.refused.join("; ")}. Close those sessions, then restore again.`,
			);
		}
		if (tree.taken.length > 0) {
			kept.push(
				`needs-recovery: ${tree.taken.join("; ")}. Both are kept, the archived copy with the rest of the tree; ` +
					`move the live file away (or the archived one, if it is not wanted), then restore again.`,
			);
		}
		if (kept.length > 0) throw new Error(kept.join(" "));
		const left = await dropArchivedEntries(tree.home);
		if (left.length > 0) {
			throw new Error(`needs-recovery: the tree came home, but its archive copy keeps: ${left.join("; ")}.`);
		}
	} finally {
		tree.claims.release();
	}
}

/**
 * Whether the live transcript starts with everything the archive holds — the
 * same session, possibly carried on since it was restored. A transcript only
 * ever grows at its end, so a prefix match is identity; it is what lets a
 * restore that was interrupted before its artifact tree arrived be finished
 * after the session has been resumed.
 *
 * Streamed on both sides: a transcript can be tens of megabytes, and this
 * runs with the gc lock held. The archive is read through its open handle, so the answer is about the file the
 * restore may then drop.
 */
async function archiveIsPrefixOfLive(archive: OpenArchive, sessionPath: string): Promise<boolean> {
	const live = await fs.open(sessionPath, "r");
	try {
		let offset = 0;
		let mismatch = false;
		const window = Buffer.allocUnsafe(64 * 1024);
		await pipeline(
			archive.handle.createReadStream({ autoClose: false, start: 0 }),
			createGunzip(),
			async (source: NodeJS.ReadableStream) => {
				for await (const chunk of source as AsyncIterable<Uint8Array>) {
					if (mismatch) continue;
					for (let at = 0; at < chunk.byteLength; at += window.byteLength) {
						const want = Math.min(window.byteLength, chunk.byteLength - at);
						const { bytesRead } = await live.read(window, 0, want, offset);
						if (bytesRead !== want || !window.subarray(0, want).equals(chunk.subarray(at, at + want))) {
							mismatch = true;
							break;
						}
						offset += want;
					}
				}
			},
		);
		return !mismatch;
	} catch {
		return false;
	} finally {
		await live.close();
	}
}

/** Whether `error` is the abort a destroyed stream source raises (`AbortError` / `ABORT_ERR`). */
function isAbortError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = "code" in error ? error.code : undefined;
	return error.name === "AbortError" || code === "ABORT_ERR" || code === "ERR_STREAM_PREMATURE_CLOSE";
}

/**
 * The session id the archived transcript's own header names, or `undefined` when its head holds no header this
 * program's readers would find. The header is what the restore publishes, so it is what the restore is about.
 */
async function archivedHeaderId(archiveFile: string): Promise<string | undefined> {
	// Inflate the head of the transcript and read it with the search a reader of a stored transcript runs, over
	// the same bound: a header can span inflate chunks and can be a pretty-printed record over several lines, so
	// the bytes are kept as bytes and the parse decides when they are whole. The head is kept outside the stream,
	// so breaking out of the loop (which destroys the source and makes `pipeline` reject with an abort once there
	// was more data) does not lose what was already read; a real read error leaves `head` empty, and empty bytes
	// hold no header.
	let head: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
	try {
		await pipeline(Bun.file(archiveFile).stream(), createGunzip(), async (source: NodeJS.ReadableStream) => {
			for await (const chunk of source as AsyncIterable<Uint8Array>) {
				head = head.byteLength === 0 ? chunk : Buffer.concat([head, chunk]);
				if (head.byteLength >= SESSION_HEADER_READ_LIMIT) break;
				if (sessionHeaderIdFromPrefix(head, false) !== HEADER_INCOMPLETE) break;
			}
		});
	} catch (error) {
		// An abort from breaking out of the stream is expected and leaves `head` intact; any other failure is read
		// as no readable head.
		if (!isAbortError(error)) head = new Uint8Array(0);
	}
	const id = sessionHeaderIdFromPrefix(head, true);
	return id === HEADER_INCOMPLETE ? undefined : id;
}

/**
 * The session a restore of `archiveFile` to `sessionPath` would publish, or the reason it cannot be decided.
 * One decision for both the restore and the dry run that reports what the restore would do, so neither can
 * promise what the other refuses.
 *
 * The id is the header's of the transcript the restore stands on, because that header is what is at
 * `sessionPath` when it is done: the archived transcript's, or — when an earlier restore already moved it and
 * this one only finishes the artifact tree — the live one's. A claim keyed to anything else guards a session the
 * restore is not publishing. An archive this program named carries an id in its name too; the two naming
 * different sessions leaves the identity ambiguous, and an ambiguous identity refuses with nothing published
 * rather than publishing one of them under the claim of the other.
 */
export async function restoreIdentity(archiveFile: string, sessionPath: string): Promise<string | Error> {
	const fromHeader = (await pathExists(archiveFile))
		? await archivedHeaderId(archiveFile)
		: await readSessionHeaderId(sessionPath, new FileSessionStorage());
	if (fromHeader === undefined) {
		return new Error(
			`Cannot restore "${archiveFile}": the head of its transcript names no session, so the session's writer ` +
				`claim cannot be taken and a live omp process may be writing ${sessionPath} now. Inflate it yourself ` +
				`with \`gunzip -c "${archiveFile}" > <file>.jsonl\` if you know no session is live there.`,
		);
	}
	const fromName = sessionLeaseId(sessionPath);
	if (fromName !== undefined && fromName !== fromHeader) {
		return new Error(
			`Cannot restore "${archiveFile}": its name says session ${fromName} and the header of its transcript ` +
				`says session ${fromHeader}, so which session it is cannot be decided. Nothing was restored. Inflate ` +
				`it yourself with \`gunzip -c "${archiveFile}" > <file>.jsonl\` and give it the name of the session ` +
				`its header holds.`,
		);
	}
	return fromHeader;
}

/** The live path a restore of `archiveFile` publishes to; refuses an archive outside this agent's. */
function restorePath(archiveFile: string, agentDir: string | undefined): string {
	const sessionPath = liveSessionPathForArchive(archiveFile, agentDir);
	if (!sessionPath) {
		throw new Error(
			`"${archiveFile}" is not in this agent's session archive (${getArchivedSessionsDir(agentDir)}). ` +
				`Inflate it yourself with \`gunzip -c "${archiveFile}" > <file>.jsonl\`; omp does not move files outside its own storage.`,
		);
	}
	return sessionPath;
}

/** A writer lease taken for a restore ({@link claimRestoreLease}), and the claim under it. */
export interface RestoreLease {
	readonly lease: WriterLease;
	/** Revoke the lease and give the claim back. */
	release(): void;
}

/**
 * The writer lease a restore of `archiveFile` publishes under, for a caller that holds no claim of that session yet
 * (`omp gc --restore`): the writer claim of the session the restore is about ({@link restoreIdentity}), taken at its
 * live path on the file store and confirmed ({@link confirmWriterClaim}). Nothing is touched when it refuses: another
 * live process holds the session ({@link SessionHeldElsewhereError}), since that process writes the live transcript
 * and its artifacts; the store counted the claim held without its ownership lease (the store's reason); or which
 * session the archive is cannot be decided. `options.allowUnleasedResume` is the caller's explicit opt-in to resume on
 * a store that takes no ownership lease: the lease carries it for the session the archive holds alone
 * ({@link WriterLease.consent}).
 */
export async function claimRestoreLease(
	archiveFile: string,
	agentDir?: string,
	options?: { allowUnleasedResume?: UnleasedResumeConsent },
): Promise<RestoreLease> {
	const sessionPath = restorePath(archiveFile, agentDir);
	const sessionId = await restoreIdentity(archiveFile, sessionPath);
	if (sessionId instanceof Error) throw sessionId;
	const storage = new FileSessionStorage();
	const release = storage.claimSession(sessionId, sessionPath, { writer: true });
	if (!release) {
		throw new SessionHeldElsewhereError(
			sessionId,
			`another omp process holds it, and that process writes ${sessionPath} and its artifact tree. Close that ` +
				`session, then open this one again.`,
		);
	}
	try {
		const lease = await confirmWriterClaim(
			storage,
			{ sessionId, file: sessionPath, release },
			{ allowUnleasedResume: options?.allowUnleasedResume },
		);
		return {
			lease,
			release: () => {
				revokeLease(lease, "released");
				release();
			},
		};
	} catch (error) {
		release();
		throw error;
	}
}

/**
 * Put an archived transcript back where it belongs, with its artifact tree,
 * and drop the archive copy so the session exists in exactly one place.
 *
 * The caller must hold the gc lock: between the transcript landing and the
 * artifact tree following it, the session exists in both trees, and an
 * archive phase running in that window would move the halves past each other.
 *
 * `lease` is the writer lease of the session the restore publishes, at the live path it publishes to: the session the
 * archive's own transcript names ({@link restoreIdentity}). Anything else, or a lease lost or given up, refuses before
 * anything moves, and a lease lost on the way stops the restore before its next step publishes or drops anything.
 *
 * Nothing of the archive goes before what it holds is checked in place in the sessions tree: the transcript this
 * published still standing at its path (or a live one the archive is a prefix of), and every artifact home
 * ({@link copyTreeDereferenced}). The archive is opened once and read through that handle alone, and dropped only
 * while its name still holds the file that handle reads ({@link removeOwnFile}): another file put at the name since
 * stays. A live transcript that is another session's refuses with {@link ArchiveRecoveryNeededError}, keeping both.
 */
export async function restoreArchivedSessionLocked(
	lease: WriterLease,
	archiveFile: string,
	agentDir?: string,
): Promise<RestoredSession> {
	const sessionPath = restorePath(archiveFile, agentDir);
	// The session published is the lease's, at the live path the lease is of: an archive swapped for another
	// session's since the lease was taken is caught by the inflate's own header check, under this same lease.
	const sessionId = lease.sessionId;
	lease.assertConfirmed(sessionId, sessionPath);
	const archiveArtifacts = archiveFile.slice(0, -ARCHIVED_SESSION_SUFFIX.length);
	const liveArtifacts = sessionPath.slice(0, -SESSION_SUFFIX.length);
	// An earlier restore that finished its transcript and tree removed the archive last: none to read or drop.
	const archive = await openArchive(archiveFile).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	try {
		let inflated: InflatedTranscript | undefined;
		if (archive && !(await pathExists(sessionPath))) {
			lease.assertConfirmed(sessionId, sessionPath);
			try {
				inflated = await inflateFromHandle(archive, archiveFile, sessionPath, sessionId);
			} catch (error) {
				// A transcript appeared at the path while this one inflated (another process started a session
				// there): it is judged below as one already live, and never replaced.
				if (!isEexist(error)) throw error;
			}
		}
		let bytes: number;
		if (inflated) {
			if (!(await holdsFile(sessionPath, inflated.published))) {
				throw new ArchiveRecoveryNeededError(
					sessionPath,
					archiveFile,
					`the transcript this restore published at ${sessionPath} was replaced there by another file ` +
						`before the archive could go, so the archive ${archiveFile} is kept beside it.`,
				);
			}
			bytes = inflated.bytes;
		} else {
			// The transcript is already live. Either another process restored it
			// while this one waited for the lock, or an earlier attempt moved the
			// transcript and failed on its artifact tree. Finishing that attempt is
			// the only way the tree comes home, so a retry resumes rather than
			// refusing — for this session, carried on or not, never another.
			// A live transcript can include later entries, but its archived prefix
			// must match before this restore can attach the archived artifact tree.
			if (archive && !(await archiveIsPrefixOfLive(archive, sessionPath))) {
				throw new ArchiveRecoveryNeededError(
					sessionPath,
					archiveFile,
					`Refusing to restore over a different session file: ${sessionPath} holds another transcript than ` +
						`the archive ${archiveFile}, so both are kept.`,
				);
			}
			bytes = (await fs.stat(sessionPath)).size;
		}

		const notRestored: string[] = [];
		const hasArtifacts = await pathExists(archiveArtifacts);
		let artifactsRestored = !hasArtifacts && (await pathExists(liveArtifacts));
		if (hasArtifacts) {
			try {
				lease.assertConfirmed(sessionId, sessionPath);
				await copyTreeDereferenced(archiveArtifacts, liveArtifacts, lease);
				artifactsRestored = true;
			} catch (error) {
				notRestored.push(
					`the artifact tree (subagent transcripts, tool output) at ${archiveArtifacts}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		// Keep the archive when its artifacts did not come with it, so the next
		// attempt still has both halves to work from.
		if (archive && (artifactsRestored || !hasArtifacts)) {
			lease.assertConfirmed(sessionId, sessionPath);
			const removal = await removeOwnFile(archiveFile, archive.identity);
			if (removal.outcome === "foreign" || removal.outcome === "kept") {
				const where = removal.outcome === "kept" ? removal.aside : archiveFile;
				notRestored.push(
					`the removal of the archive: needs-recovery: another file was put at ${archiveFile} after this ` +
						`restore read the archive there, so that file is kept at ${where}; the restored transcript is ` +
						`${sessionPath}.`,
				);
			}
		}
		return { sessionPath, archivePath: archiveFile, bytes, artifactsRestored, notRestored };
	} finally {
		await archive?.handle.close().catch(() => undefined);
	}
}

/**
 * {@link restoreArchivedSessionLocked}, taking the gc lock for the caller.
 * Queues behind a maintenance run rather than failing: the caller here is
 * someone opening a session, who never asked to compete with `omp gc`.
 */
export async function restoreArchivedSession(
	lease: WriterLease,
	archiveFile: string,
	agentDir?: string,
): Promise<RestoredSession> {
	const dir = agentDir ?? getAgentDir();
	return withRestoreGcLock(dir, archiveFile, () => restoreArchivedSessionLocked(lease, archiveFile, dir));
}

/**
 * {@link restoreArchivedSession} for a caller that holds no lease of the session yet and must judge the restore
 * before it moves anything (a switch on a store that takes no ownership lease): everything it decides on is read
 * inside the gc lock. Inside the lock it takes the restore's lease ({@link claimRestoreLease}, minted with the
 * caller's opt-in `allowUnleasedResume`), so the lease is of the session the archive holds then, not of one a read
 * before the lock saw; it hands that lease to `admit`, which judges it (and anything else it must read under the
 * lock) and throws to refuse; only then does it restore under the lease, and it gives the claim back however that
 * ends. A refusal leaves the archive and the sessions tree as they were.
 */
export async function restoreArchivedSessionAdmitted(
	archiveFile: string,
	admit: (lease: WriterLease) => Promise<void>,
	options?: { agentDir?: string; allowUnleasedResume?: UnleasedResumeConsent },
): Promise<RestoredSession> {
	const dir = options?.agentDir ?? getAgentDir();
	return withRestoreGcLock(dir, archiveFile, async () => {
		const held = await claimRestoreLease(archiveFile, dir, { allowUnleasedResume: options?.allowUnleasedResume });
		try {
			await admit(held.lease);
			return await restoreArchivedSessionLocked(held.lease, archiveFile, dir);
		} finally {
			held.release();
		}
	});
}

/** Run `restore` holding the gc lock of `dir`, waiting up to 30 s for a maintenance run that holds it. */
async function withRestoreGcLock(
	dir: string,
	archiveFile: string,
	restore: () => Promise<RestoredSession>,
): Promise<RestoredSession> {
	try {
		return await withGcLock(dir, restore, { waitMs: 30_000 });
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("GC already running")) {
			throw new Error(
				`Cannot open "${archiveFile}": an omp storage maintenance run is holding ${path.join(dir, "gc.lock")}, so the session cannot come out of the archive yet. Retry once it finishes.`,
			);
		}
		throw error;
	}
}
