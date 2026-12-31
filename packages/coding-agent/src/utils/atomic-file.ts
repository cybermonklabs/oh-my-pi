import * as fs from "node:fs";
import { hasFsCode, isEexist, isEnoent, logger, toError } from "@oh-my-pi/pi-utils";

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
 * Move a live file across devices without exposing a partial destination.
 * The source remains authoritative while the copy is staged and flushed, which
 * wait on the disk off the event loop. The last look at the source, the
 * publication and the source's removal are synchronous, so in-process writers
 * cannot land between them; a source that changed while the copy was staged or
 * flushed is copied again. Once the copy is linked in, it can be the only one:
 * it is removed again only where the source provably stays under its name
 * ({@link removeMovedSource}).
 */
export async function moveFileAcrossDevices(source: string, destination: string): Promise<void> {
	const staging = `${destination}.${process.pid}.${crypto.randomUUID()}.move`;
	try {
		for (;;) {
			const before = fs.statSync(source, { bigint: true });
			await fs.promises.copyFile(source, staging);
			// Flush the completed copy before making it discoverable. Neither the
			// temporary copy nor an existing destination is ever a live write target.
			await syncFileContents(staging);
			const after = fs.statSync(source, { bigint: true });
			if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) continue;
			fs.linkSync(staging, destination);
			removeMovedSource(source, destination, after);
			return;
		}
	} finally {
		await fs.promises.unlink(staging).catch(error => {
			if (!isEnoent(error))
				logger.warn("Failed to remove staged move copy", { staging, error: toError(error).message });
		});
	}
}

/**
 * Remove a moved file's `source` once its copy is linked in at `destination`. An unlink that fails is resolved against
 * the source's name: only the same file (device and inode of `moved`) still under that name is a source left in
 * place, and only then is the copy removed and the unlink's error thrown. A name already gone, a name that now holds
 * another file, and a name whose state cannot be read leave the move landed, and are logged: the destination can be
 * the only copy, and the other file is not the one moved.
 */
function removeMovedSource(source: string, destination: string, moved: fs.BigIntStats): void {
	try {
		fs.unlinkSync(source);
		return;
	} catch (error) {
		let now: fs.BigIntStats;
		try {
			now = fs.lstatSync(source, { bigint: true });
		} catch (stateError) {
			const gone = isEnoent(stateError);
			logger.warn(
				gone
					? "A moved file's source was already gone at its removal; the move landed"
					: "A moved file's source could not be read back after its removal failed; both copies are kept",
				{ source, destination, error: toError(error).message, state: toError(stateError).message },
			);
			return;
		}
		if (now.dev !== moved.dev || now.ino !== moved.ino) {
			logger.warn("A moved file's source name holds another file after its removal failed; the move landed", {
				source,
				destination,
				error: toError(error).message,
			});
			return;
		}
		// The source is provably still there: nothing moved, so the copy goes and the source stays.
		try {
			fs.unlinkSync(destination);
		} catch (removeError) {
			logger.warn("Failed to remove a move's copy after its source stayed", {
				source,
				destination,
				error: toError(removeError).message,
			});
		}
		throw error;
	}
}

/**
 * Move a finished file across devices, replacing a same-named destination. The copy is staged beside the destination
 * and published in one rename, so a failure before publication leaves the destination as it was. Once published, a
 * source that cannot be removed is logged rather than failing the move.
 */
export async function replaceFileAcrossDevices(source: string, destination: string): Promise<void> {
	const staging = `${destination}.${process.pid}.${crypto.randomUUID()}.move`;
	try {
		await fs.promises.copyFile(source, staging);
		await syncFileContents(staging);
		await replaceFileAtomically(staging, destination);
	} catch (error) {
		await fs.promises.rm(staging, { force: true });
		throw error;
	}
	await fs.promises.unlink(source).catch(error => {
		logger.warn("Failed to remove moved file's source", { source, error: toError(error).message });
	});
}
