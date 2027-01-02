import * as fs from "node:fs";
import { renameNoReplaceSync } from "@oh-my-pi/pi-natives";
import { hasFsCode, isEexist, isEnoent, logger, toError } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";

const RENAME_RETRY_BUDGET_MS = 2_000;
const RENAME_RETRY_INITIAL_MS = 5;
const RENAME_RETRY_MAX_MS = 100;

/**
 * Publish a staged sibling file atomically, preserving an existing destination
 * across Windows `EPERM`/`EEXIST` replacement failures and retrying Windows
 * `EBUSY` share locks within the rename budget.
 */
export async function replaceFileAtomically(tempPath: string, targetPath: string): Promise<void> {
	const deadline = Date.now() + RENAME_RETRY_BUDGET_MS;
	for (let failures = 0; ; failures++) {
		try {
			await fs.promises.rename(tempPath, targetPath);
			return;
		} catch (error) {
			// A rename over a file held open without share-delete reports EBUSY
			// until the last holder closes, and moving the held destination aside
			// cannot succeed either, so retry in place like other transient
			// Windows denials.
			if (process.platform !== "win32" || !hasFsCode(error, "EBUSY")) {
				if (!hasFsCode(error, "EPERM") && !isEexist(error)) throw error;
				await replaceAfterWindowsRenameFailure(tempPath, targetPath, error);
				return;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw error;
			await Bun.sleep(Math.min(remaining, RENAME_RETRY_MAX_MS, RENAME_RETRY_INITIAL_MS * 2 ** failures));
		}
	}
}

async function replaceAfterWindowsRenameFailure(
	tempPath: string,
	targetPath: string,
	renameError: unknown,
): Promise<void> {
	const backupPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.bak`;
	try {
		await fs.promises.rename(targetPath, backupPath);
	} catch (error) {
		if (isEnoent(error)) {
			await fs.promises.rename(tempPath, targetPath);
			return;
		}
		throw renameError;
	}

	try {
		await fs.promises.rename(tempPath, targetPath);
	} catch (replaceError) {
		try {
			await fs.promises.rename(backupPath, targetPath);
		} catch (rollbackError) {
			throw new Error(
				`Failed to replace file after ${toError(renameError).message} (retry: ${
					toError(replaceError).message
				}; rollback: ${toError(rollbackError).message})`,
				{ cause: toError(renameError) },
			);
		}
		throw replaceError;
	}

	try {
		await fs.promises.rm(backupPath);
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to remove atomic replacement backup", {
				path: targetPath,
				backupPath,
				error: toError(error).message,
			});
		}
	}
}

/**
 * Write a file through a private temp sibling and publish it with a single
 * rename, so a reader never observes a half-written file and a failed write
 * leaves the destination untouched.
 *
 * The staged file is created with `mode` (0600 by default) and published with
 * that mode, so the destination stays readable only by its owner even when it
 * carries a secret.
 */
export async function writeFileAtomically(filePath: string, content: string, mode: number = 0o600): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	let removeTemp = false;
	try {
		const handle = await fs.promises.open(tempPath, "wx", mode);
		removeTemp = true;
		try {
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		// The umask narrows the mode passed to open(); restore it explicitly.
		await fs.promises.chmod(tempPath, mode);
		await replaceFileAtomically(tempPath, filePath);
		removeTemp = false;
	} finally {
		if (removeTemp) {
			await fs.promises.rm(tempPath, { force: true }).catch(() => {});
		}
	}
}

/**
 * Synchronous sibling of {@link writeFileAtomically} for callers that cannot
 * await, such as the boot-time config migration.
 */
export function writeFileAtomicallySync(filePath: string, content: string, mode: number = 0o600): void {
	const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(tempPath, "wx", mode);
		fs.writeFileSync(fd, content, "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		// The umask narrows the mode passed to open(); restore it explicitly.
		fs.chmodSync(tempPath, mode);
		fs.renameSync(tempPath, filePath);
	} catch (error) {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// The descriptor is already gone.
			}
		}
		fs.rmSync(tempPath, { force: true });
		throw error;
	}
}

/** Flush the contents of the file at `filePath` to the disk through a handle of its own, on the thread pool. */
export async function syncFileContents(filePath: string): Promise<void> {
	const handle = await fs.promises.open(filePath, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * A move across devices left its source where it was and published nothing: the file under the source's name was not
 * the one it copied (another file replaced it), or it kept changing while the move took the name.
 */
export class MoveSourceChangedError extends Error {
	readonly source: string;

	constructor(source: string, reason: "replaced" | "changing") {
		super(
			reason === "replaced"
				? `Another file replaced ${source} while it was moved across devices; it stays where it is`
				: `${source} kept changing while it was moved across devices; it stays where it is`,
		);
		this.name = "MoveSourceChangedError";
		this.source = source;
	}
}

/** Options of {@link moveFileAcrossDevices}. */
export interface MoveAcrossDevicesOptions {
	/**
	 * Whether the file that replaced the source while its copy was staged is the caller's own write, by its identity
	 * (`"<dev>:<ino>"`). Yes: the move copies that file instead. No, or no answer: the source stays where it is and the
	 * move throws {@link MoveSourceChangedError}.
	 */
	isOwnReplacement?(identity: string): boolean;
}

/** Synchronous copies a move makes of a source that changed after its last look, before it gives the move up. */
const MOVE_RECOPY_LIMIT = 3;

/**
 * Move a live file across devices without exposing a partial destination, and without removing a byte the published
 * copy lacks.
 *
 * The copy is staged and flushed off the event loop while the source stays authoritative. A source that changed
 * meanwhile is copied again; one that another file replaced stays where it is, unless the caller owns the replacement
 * ({@link MoveAcrossDevicesOptions.isOwnReplacement}). Then, synchronously, so that no write of this process lands in
 * between: the source's name is taken off the file by a rename to a private sibling name, the file taken is checked
 * against the copy (copied again if it grew, put back if it is another file), the copy is linked in at the
 * destination, and the private name is removed. A writer that opens the source's name after the rename makes a file
 * of its own there, as after a rename on one device. Nothing removes the destination once it is linked in. Where the
 * source's name went before the move took it, the flushed copy is the only one left, and it is published.
 *
 * Limit: a writer that already holds the file open and writes after the last check (between that check and the
 * removal of the private name) writes to a file the move no longer carries. A copy across devices cannot take an
 * open file with it.
 */
export async function moveFileAcrossDevices(
	source: string,
	destination: string,
	options: MoveAcrossDevicesOptions = {},
): Promise<void> {
	const staging = `${destination}.${process.pid}.${crypto.randomUUID()}.move`;
	// Set while the staged copy can be the only copy left: then nothing removes it.
	let onlyCopy = false;
	try {
		let copied = fs.statSync(source, { bigint: true });
		for (;;) {
			await fs.promises.copyFile(source, staging);
			// Flush the completed copy before making it discoverable. Neither the
			// temporary copy nor an existing destination is ever a live write target.
			await syncFileContents(staging);
			const seen = statOrNull(source);
			if (!seen) {
				onlyCopy = true;
				publishOnlyCopy(source, staging, destination);
				onlyCopy = false;
				return;
			}
			if (!sameFile(seen, copied)) {
				if (!options.isOwnReplacement?.(`${seen.dev}:${seen.ino}`))
					throw new MoveSourceChangedError(source, "replaced");
				copied = seen;
				continue;
			}
			if (!sameContent(seen, copied)) {
				copied = seen;
				continue;
			}
			const aside = `${source}.${process.pid}.${crypto.randomUUID()}.moving`;
			if (!takeName(source, aside)) {
				// The name went after the last look, which vouched for the flushed copy: it is the only one left.
				onlyCopy = true;
				publishOnlyCopy(source, staging, destination);
				onlyCopy = false;
				return;
			}
			try {
				let last = seen;
				// `statSync` follows a symlink, as the looks above do: the copy holds the file the link points at.
				let held = fs.statSync(aside, { bigint: true });
				if (!sameFile(held, last)) throw new MoveSourceChangedError(source, "replaced");
				for (let recopies = 0; !sameContent(held, last); recopies++) {
					if (recopies === MOVE_RECOPY_LIMIT) throw new MoveSourceChangedError(source, "changing");
					// Bytes landed between the last look and the rename. Copy again without yielding: while the
					// source's name is free, a write of this process would make a file of its own there.
					copyFlushedSync(aside, staging);
					last = held;
					held = fs.statSync(aside, { bigint: true });
				}
				fs.linkSync(staging, destination);
			} catch (error) {
				putBack(aside, source);
				throw error;
			}
			try {
				fs.unlinkSync(aside);
			} catch (error) {
				logger.warn("A moved file's source could not be removed under its private name; both copies are kept", {
					source,
					kept: aside,
					destination,
					error: toError(error).message,
				});
			}
			return;
		}
	} finally {
		if (!onlyCopy) {
			await fs.promises.unlink(staging).catch(error => {
				if (!isEnoent(error))
					logger.warn("Failed to remove staged move copy", { staging, error: toError(error).message });
			});
		}
	}
}

/** Whether two looks saw one file: the same inode on the same device. */
function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

/** Whether one file's two looks saw the same bytes, as far as its size and modification time tell. */
function sameContent(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
	return a.size === b.size && a.mtimeNs === b.mtimeNs;
}

/** `fs.statSync`, or null where nothing is under the name. */
function statOrNull(file: string): fs.BigIntStats | null {
	try {
		return fs.statSync(file, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/** `fs.lstatSync`, or null where nothing is under the name. */
function lstatOrNull(file: string): fs.BigIntStats | null {
	try {
		return fs.lstatSync(file, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/**
 * Rename `source` to `aside`, its private sibling name. True when the name moved, also where the rename reported an
 * error after it moved the name; false when the source's name was already gone. Any other failure is thrown, and
 * then nothing moved.
 */
function takeName(source: string, aside: string): boolean {
	try {
		fs.renameSync(source, aside);
		return true;
	} catch (error) {
		if (lstatOrNull(aside)) return true;
		if (!lstatOrNull(source)) return false;
		throw error;
	}
}

/**
 * Put a file a move took off `source`'s name back under it, never over a file another hand put there since. Where that
 * fails, the file stays under its private name `aside`, which the warning names: it is never removed.
 */
function putBack(aside: string, source: string): void {
	try {
		fs.linkSync(aside, source);
	} catch (error) {
		// A file system without hard links: a rename that never replaces puts the file back while the name is free.
		if (isEexist(error) || !renameIfFree(aside, source)) {
			logger.warn("A file a move took off its name could not go back under it; it is kept under another name", {
				source,
				kept: aside,
				error: toError(error).message,
			});
		}
		return;
	}
	try {
		fs.unlinkSync(aside);
	} catch (error) {
		logger.warn("A file a move put back under its name keeps a second name", {
			source,
			aside,
			error: toError(error).message,
		});
	}
}

/**
 * A rename of `from` to `to` that never replaces a file under `to`: whether it moved the file, or null where the
 * platform or the file system refuses such a rename.
 */
export type NoReplaceRename = (from: string, to: string) => boolean | null;

// The addon's export, which a test may wrap or stand in for. A current addon without it has none; a stale addon, which
// a workspace tree or a PR run loads on purpose, has a stand-in that throws before it touches a file.
let addonNoReplaceRename: NoReplaceRename | undefined = renameNoReplaceSync;

/**
 * Put `wrap(real)` in place of the addon's `renameNoReplaceSync`, so that a test reaches the moment just before it,
 * refuses it, or stands in for an addon without it; returns the function that puts the real one back.
 */
export function setNoReplaceRenameForTests(wrap: (real: NoReplaceRename) => NoReplaceRename | undefined): () => void {
	addonNoReplaceRename = wrap(renameNoReplaceSync);
	return () => {
		addonNoReplaceRename = renameNoReplaceSync;
	};
}

/**
 * How a stale addon's stand-in for the export begins its error (`missingNativeExportMessage` in pi-natives' loader).
 * The call's own failures begin "Failed to rename", so a path that holds these words never reads as a stand-in.
 */
const MISSING_EXPORT = "@oh-my-pi/pi-natives export `renameNoReplaceSync` is missing";

/**
 * The addon's rename that never replaces: whether it moved the file, or null where it is refused. An addon without the
 * export, or with a stale addon's stand-in for it, reads as a refusal too.
 */
function noReplaceRename(from: string, to: string): boolean | null {
	const rename = addonNoReplaceRename;
	if (typeof rename !== "function") return null;
	try {
		return rename(from, to);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith(MISSING_EXPORT)) return null;
		throw error;
	}
}

/**
 * Rename `from` to `to` where `to` names nothing; whether it did. The kernel looks at `to` and renames in one step
 * (`renameNoReplaceSync`), so a file another hand puts under `to` meanwhile stays where it is.
 *
 * Limit: where the platform or the file system refuses that rename, or the addon lacks it, `to` is looked at first and
 * renamed onto after, and a file another process puts under `to` between the look and the rename is replaced.
 */
function renameIfFree(from: string, to: string): boolean {
	try {
		const moved = noReplaceRename(from, to);
		if (moved !== null) return moved;
		if (lstatOrNull(to)) return false;
		fs.renameSync(from, to);
		return true;
	} catch {
		return false;
	}
}

/**
 * Publish the flushed copy of a source whose name went before the move took it: the copy is then the only one. A
 * copy that cannot be published stays where it was staged, which the warning names.
 */
function publishOnlyCopy(source: string, staging: string, destination: string): void {
	try {
		fs.linkSync(staging, destination);
	} catch (error) {
		logger.warn("A moved file's source was gone and its copy could not be published; the copy is kept", {
			source,
			kept: staging,
			destination,
			error: toError(error).message,
		});
		throw error;
	}
	logger.warn("A moved file's source was gone before its move took the name; the flushed copy landed", {
		source,
		destination,
	});
}

/** Copy `from` over `to` and flush it, without yielding to the event loop. */
function copyFlushedSync(from: string, to: string): void {
	fs.copyFileSync(from, to);
	const fd = fs.openSync(to, "r+");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Move a finished file across devices, replacing a same-named destination. The copy is staged beside the destination
 * and published in one rename, so a failure before publication leaves the destination as it was. Once published, a
 * source that cannot be removed is logged rather than failing the move. A held destination is not replaced.
 */
export async function replaceFileAcrossDevices(source: string, destination: string): Promise<void> {
	const staging = `${destination}.${process.pid}.${crypto.randomUUID()}.move`;
	try {
		await fs.promises.copyFile(source, staging);
		await syncFileContents(staging);
		assertNotHeldOpen(destination);
		await replaceFileAtomically(staging, destination);
	} catch (error) {
		await fs.promises.rm(staging, { force: true });
		throw error;
	}
	await fs.promises.unlink(source).catch(error => {
		logger.warn("Failed to remove moved file's source", { source, error: toError(error).message });
	});
}
