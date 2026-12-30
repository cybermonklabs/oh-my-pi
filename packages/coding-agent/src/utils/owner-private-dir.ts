import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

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

	constructor(fd: number) {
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
 * Open a new file, mode 0600, in {@link privateTempDir}, made 0700 when
 * missing and used only when it is a directory (not a link to one) that
 * account `uid` owns with mode 0700, and unlink it once open: its disk is
 * freed when the descriptor closes, and a killed process leaves nothing.
 * Throws when the directory or the file cannot be made or opened
 * (`os.tmpdir()` read-only, under a regular file, full, out of descriptors)
 * or the directory is refused; a file it opened and could not unlink is
 * closed and removed.
 *
 * @param label Human-readable directory role prefixed to a refusal's message.
 */
export function openPrivateTempFile(prefix: string, uid: number, label: string): PrivateTempFile {
	const dir = privateTempDir(prefix, uid);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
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
	return new PrivateTempFile(fd);
}

/** {@link openPrivateTempFile} through asynchronous opens and writes, leaving the event loop free. */
export async function openPrivateTempFileAsync(prefix: string, uid: number, label: string): Promise<PrivateTempFile> {
	const dir = privateTempDir(prefix, uid);
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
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
	return new PrivateTempFile(fd);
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
