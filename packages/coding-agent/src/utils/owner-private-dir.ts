import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger, toError } from "@oh-my-pi/pi-utils";

export interface OwnerPrivateDirStat {
	isSymlink: boolean;
	isDir: boolean;
	uid: number;
	mode: number;
}

/**
 * Reject reasons for an owner-private directory reused from a shared temp base:
 * it must be a real directory (not a symlink an attacker planted), owned by us,
 * with no group/other access. Returns `null` when the directory is safe to use.
 * Pure so the rejection matrix is testable without root.
 */
export function ownerPrivateDirError(stat: OwnerPrivateDirStat, expectedUid: number | undefined): string | null {
	if (stat.isSymlink) return "is a symlink";
	if (!stat.isDir) return "is not a directory";
	if (expectedUid !== undefined && stat.uid !== expectedUid) {
		return `is owned by uid ${stat.uid}, not ${expectedUid}`;
	}
	if ((stat.mode & 0o777) !== 0o700) return `must be mode 0700, got ${(stat.mode & 0o777).toString(8)}`;
	return null;
}

/**
 * The directory under `os.tmpdir()` for account `uid`'s private temporary
 * files of kind `prefix`: one per account, as the temporary directory is
 * shared between accounts and a directory another account made first would
 * refuse this one's files.
 */
export function privateTempDir(prefix: string, uid: number): string {
	return path.join(os.tmpdir(), `omp-${prefix}-${uid}`);
}

/**
 * A file {@link openPrivateTempFile} opened, read and written through its
 * descriptor until {@link close}. After the close the process can give the
 * number to another file, whose bytes a read would take for this file's, so
 * {@link fd} throws from then on and only the first close closes it. Only
 * {@link openPrivateTempFile} makes one, so the class is exported as a type:
 * no other module can wrap a descriptor of its own as a private file.
 */
class PrivateTempFile {
	readonly #fd: number;
	#closed = false;

	/**
	 * @param filesystemDir A directory on the filesystem that holds the file, where its free space is read: the
	 *   directory the file was opened in, or, for a fresh directory, which is removed once the file is unlinked, the
	 *   directory that held that one.
	 */
	constructor(
		fd: number,
		readonly filesystemDir: string,
		readonly fallbackReason?: string,
	) {
		this.#fd = fd;
	}

	/** The descriptor; throws once the file is closed. */
	get fd(): number {
		if (this.#closed) throw new Error("A private temporary file was used after it was closed");
		return this.#fd;
	}

	/** Whether {@link close} ran, so a holder can refuse a read in its own words before taking {@link fd}. */
	get closed(): boolean {
		return this.#closed;
	}

	/** Close the descriptor; a later call does nothing. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Already closed.
		}
	}
}

export type { PrivateTempFile };

/**
 * Open a file in the usual owner-private directory, or in a fresh private
 * sibling if the usual directory or its file cannot be used. Unlink the file
 * once open so its bytes are freed when the descriptor closes. Remove the
 * fresh directory as soon as the file is unlinked. A relative `os.tmpdir()`
 * is resolved once, here, so the directory the file records for its free
 * space stays the one that holds it when the working directory changes.
 *
 * @param label Human-readable directory role prefixed to a refusal's message.
 */
export function openPrivateTempFile(prefix: string, uid: number, label: string): PrivateTempFile {
	const dir = path.resolve(privateTempDir(prefix, uid));
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		return openInPrivateDir(dir, uid, label);
	} catch (error) {
		const reason = toError(error).message;
		try {
			return openFreshPrivateTempFile(prefix, uid, label, reason);
		} catch (freshError) {
			throw fallbackError(reason, freshError);
		}
	}
}

/** Open a file in a fresh directory, bypassing the usual directory. */
export function openFreshPrivateTempFile(prefix: string, uid: number, label: string, reason: string): PrivateTempFile {
	let dir: string | undefined;
	let file: PrivateTempFile | undefined;
	try {
		dir = fs.mkdtempSync(`${path.resolve(privateTempDir(prefix, uid))}-`);
		file = openInPrivateDir(dir, uid, label, path.dirname(dir), reason);
		fs.rmdirSync(dir);
		return file;
	} catch (error) {
		file?.close();
		if (dir !== undefined) removeFreshDirAfterFailure(dir);
		throw error;
	}
}

/** Retry cleanup after a failed open or removal without replacing the original error. */
function removeFreshDirAfterFailure(dir: string): void {
	try {
		fs.rmdirSync(dir);
	} catch (error) {
		logger.debug("Could not remove fresh private temporary directory", { dir, error: toError(error).message });
	}
}

function fallbackError(reason: string, error: unknown): Error {
	return new Error(`${reason}. Opening a file in a fresh private directory also failed: ${toError(error).message}`, {
		cause: error,
	});
}

function openInPrivateDir(
	dir: string,
	uid: number,
	label: string,
	filesystemDir = dir,
	fallbackReason?: string,
): PrivateTempFile {
	assertOwnerPrivateDir(dir, label, { uid, repairMode: false });
	const file = path.join(dir, `${process.pid}-${crypto.randomUUID()}`);
	const fd = fs.openSync(file, "wx+", 0o600);
	try {
		fs.unlinkSync(file);
	} catch (error) {
		fs.closeSync(fd);
		fs.rmSync(file, { force: true });
		throw error;
	}
	return new PrivateTempFile(fd, filesystemDir, fallbackReason);
}

/** Open the usual file asynchronously. Create and unlink a fallback without yielding. */
export async function openPrivateTempFileAsync(prefix: string, uid: number, label: string): Promise<PrivateTempFile> {
	const dir = path.resolve(privateTempDir(prefix, uid));
	try {
		await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
		return await openInPrivateDirAsync(dir, uid, label);
	} catch (error) {
		const reason = toError(error).message;
		try {
			return openFreshPrivateTempFile(prefix, uid, label, reason);
		} catch (freshError) {
			throw fallbackError(reason, freshError);
		}
	}
}

async function openInPrivateDirAsync(dir: string, uid: number, label: string): Promise<PrivateTempFile> {
	assertOwnerPrivateDir(dir, label, { uid, repairMode: false });
	const file = path.join(dir, `${process.pid}-${crypto.randomUUID()}`);
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	fs.open(file, "wx+", 0o600, (err, fd) => {
		if (err) reject(err);
		else resolve(fd);
	});
	const fd = await promise;
	try {
		await fs.promises.unlink(file);
	} catch (error) {
		fs.closeSync(fd);
		await fs.promises.rm(file, { force: true });
		throw error;
	}
	return new PrivateTempFile(fd, dir);
}

/** How {@link assertOwnerPrivateDir} checks a directory. */
export interface OwnerPrivateDirOptions {
	/** The required owner; by default this process's account, none on platforms without account ids. */
	uid?: number;
	/** Make an owned directory 0700 by default; false refuses its mode without changing it. */
	repairMode?: boolean;
}

/**
 * Harden a directory pulled from a shared temp base, where another local user
 * may have created the path first.
 *
 * Opens the final path component with `O_NOFOLLOW | O_DIRECTORY` so a symlink or
 * non-directory is refused at open time, then inspects that one pinned inode
 * through the fd (`fstat`). Unless `repairMode` is false, it normalizes an owned
 * directory's permissions through `fchmod`. This closes the swap window
 * where another local user could replace the entry with a symlink between two
 * `stat`s and slip a victim-owned 0700 target past the checks (#9070). Rejects a
 * symlink, a non-directory, a foreign owner, or lingering group/other access via
 * {@link ownerPrivateDirError}.
 *
 * The open alone does not prove the name is no symlink everywhere: gVisor
 * releases before 20261109.0 (GKE Sandbox among them) follow a symlinked final
 * component when `O_DIRECTORY` and `O_NOFOLLOW` are both set, and open its
 * target (google/gvisor#14786). So the name must also still be the very
 * directory the fd holds: an `lstat` of it that shows a symlink, or another
 * device and inode, is refused. That lookup only refuses; it never admits what
 * the fd's own checks would not.
 *
 * Callers go on to use the name, not the fd, after this returns. So the result
 * holds only while no other user can rename entries in the parent directory:
 * a sticky directory such as `/tmp`, or one only this user can write.
 * POSIX only: Windows lacks `O_NOFOLLOW`/`O_DIRECTORY`.
 *
 * @param label Human-readable directory role prefixed to the thrown message.
 */
export function assertOwnerPrivateDir(dir: string, label: string, options: OwnerPrivateDirOptions = {}): void {
	const { uid = process.getuid?.(), repairMode = true } = options;
	let fd: number;
	try {
		fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		// O_NOFOLLOW rejects a symlinked final component; kernels report it as
		// either ELOOP or (with O_DIRECTORY) ENOTDIR. Either way the entry is
		// already refused — we only lstat here to label the failure precisely, so
		// a swap after this point cannot weaken the (already-final) rejection.
		if (code === "ELOOP" || code === "ENOTDIR") {
			let isSymlink = false;
			try {
				isSymlink = fs.lstatSync(dir).isSymbolicLink();
			} catch {}
			throw new Error(`${label} ${dir} ${isSymlink ? "is a symlink" : "is not a directory"}`);
		}
		throw err;
	}
	try {
		const pinned = fs.fstatSync(fd, { bigint: true });
		const named = fs.lstatSync(dir, { bigint: true });
		if (named.isSymbolicLink()) {
			throw new Error(`${label} ${dir} is a symlink`);
		}
		if (named.dev !== pinned.dev || named.ino !== pinned.ino) {
			throw new Error(`${label} ${dir} was replaced while it was checked`);
		}
		let mode = Number(pinned.mode);
		const owner = Number(pinned.uid);
		// Normalize perms on the pinned inode only when it is ours; never fchmod a
		// directory another user owns.
		if (repairMode && (uid === undefined || owner === uid) && (mode & 0o777) !== 0o700) {
			try {
				fs.fchmodSync(fd, 0o700);
				mode = fs.fstatSync(fd).mode;
			} catch (err) {
				logger.debug("Owner-private dir chmod failed", { path: dir, error: String(err) });
			}
		}
		const reason = ownerPrivateDirError({ isSymlink: false, isDir: pinned.isDirectory(), uid: owner, mode }, uid);
		if (reason) {
			throw new Error(`${label} ${dir} ${reason}`);
		}
	} finally {
		fs.closeSync(fd);
	}
}
