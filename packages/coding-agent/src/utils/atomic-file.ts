import * as fs from "node:fs";
import * as fsAsync from "node:fs/promises";
import { hasFsCode, isEexist, isEnoent, logger, toError } from "@oh-my-pi/pi-utils";

const RENAME_RETRY_BUDGET_MS = 2_000;
const RENAME_RETRY_INITIAL_MS = 5;
const RENAME_RETRY_MAX_MS = 100;

/**
 * Publish a staged sibling without moving the old destination aside, so readers
 * never observe a missing file while transient Windows replacement denials clear.
 */
export async function replaceFileWithRetry(tempPath: string, targetPath: string): Promise<void> {
	const deadline = Date.now() + RENAME_RETRY_BUDGET_MS;
	for (let failures = 0; ; failures++) {
		try {
			await fsAsync.rename(tempPath, targetPath);
			return;
		} catch (error) {
			if (
				process.platform !== "win32" ||
				(!hasFsCode(error, "EPERM") && !hasFsCode(error, "EACCES") && !isEexist(error))
			) {
				throw error;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw error;
			await Bun.sleep(Math.min(remaining, RENAME_RETRY_MAX_MS, RENAME_RETRY_INITIAL_MS * 2 ** failures));
		}
	}
}

/**
 * Publish a staged sibling file atomically, preserving an existing destination
 * across Windows `EPERM`/`EEXIST` replacement failures.
 */
export async function replaceFileAtomically(tempPath: string, targetPath: string): Promise<void> {
	try {
		await fs.promises.rename(tempPath, targetPath);
		return;
	} catch (error) {
		if (!hasFsCode(error, "EPERM") && !isEexist(error)) throw error;
		await replaceAfterWindowsRenameFailure(tempPath, targetPath, error);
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

/**
 * Flush a staged file's bytes to disk without holding the event loop. An
 * `fs.fsyncSync` of a freshly written large file blocks the loop for as long
 * as the flush takes — hundreds of milliseconds for a 50 MB session journal,
 * seconds on a slow disk — which stalls every other turn in the process. The
 * descriptor's own `sync()` does the same work on the thread pool.
 */
export async function syncFileContents(filePath: string): Promise<void> {
	const handle = await fs.promises.open(filePath, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** What {@link moveFileAcrossDevices} reports about a move that landed. */
export interface CrossDeviceMove {
	/**
	 * The first error the move met after it landed (the copy linked in at the destination and the source's name gone,
	 * or the name's state unknown): an unlink of the source that failed although its name is gone (already gone, or
	 * gone despite the error), a name that could not be read back ({@link CrossDeviceSourceStateUnknownError}: both
	 * copies stay), carrying bytes appended to the source, removing the staged copy, or closing the move's handle on
	 * the source. Each is logged; the move stands and the destination is the moved file.
	 */
	laterError?: Error;
	/** Bytes appended to the source after it was copied and carried to the destination before the move settled. */
	carriedBytes?: number;
}

export interface CrossDeviceMoveOptions {
	/**
	 * Called with `true` just before the move checks that the source is still the file it copied, and with `false`
	 * when it goes back to copy again or fails while the source's name is still there. In between, the move links the
	 * copy in and removes the source, each awaited, so other code runs meanwhile: a writer in this process must not
	 * open the source by name then, since once the name is gone such an open makes a new file the move never sees.
	 * Once the move landed it is not called again.
	 */
	publishing?: (active: boolean) => void;
}

/**
 * Move a live file across devices without exposing a partial destination and without holding the event loop on the
 * disk. The source remains authoritative while its copy is staged and flushed; a source that changed meanwhile (its
 * identity, length or modification time) is copied again. Then the flushed copy is linked in at the destination,
 * which fails if a file is there, and the source is removed. Bytes appended to the source after the copy are read
 * through a handle this move holds on it — before and after its name goes away — and carried to the destination, so
 * an append acknowledged before the source's name went away is in the file the move leaves behind.
 *
 * Once the source's name is gone the move has happened, and the destination is the only copy: no later step removes
 * it. A later error is logged and reported in the result, never thrown. An unlink that fails is resolved against the
 * source's name: only a source that is provably still there is rolled back to. Every step is awaited; the
 * {@link CrossDeviceMoveOptions.publishing} window keeps writers in this process off the source while the last check,
 * the link and the removal run.
 */
export async function moveFileAcrossDevices(
	source: string,
	destination: string,
	options: CrossDeviceMoveOptions = {},
): Promise<CrossDeviceMove> {
	const staging = `${destination}.${process.pid}.${crypto.randomUUID()}.move`;
	let laterError: Error | undefined;
	let carriedBytes = 0;
	let stagingRemoved = false;
	const later = (error: unknown, what: string): void => {
		laterError ??= toError(error);
		logger.warn("Error after a cross-device move landed", {
			what,
			source,
			destination,
			error: toError(error).message,
		});
	};
	try {
		for (;;) {
			const before = await fs.promises.stat(source, { bigint: true });
			await fs.promises.copyFile(source, staging);
			// Flush the completed copy before making it discoverable. Neither the temporary copy nor an existing
			// destination is ever a live write target.
			await syncFileContents(staging);
			let landed = false;
			options.publishing?.(true);
			try {
				// A handle of our own on the source, checked against what was copied: it keeps the file reachable once
				// its name is gone, so whatever a writer appends from here on is read from it and carried below.
				const held = await fs.promises.open(source, "r");
				try {
					const after = await held.stat({ bigint: true });
					if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) continue;
					await fs.promises.link(staging, destination);
					const removal = await removeMovedSource(source, destination, after);
					if (removal.outcome === "left") {
						// The source is provably still there: nothing moved, so the copy goes and the source stays.
						try {
							await fs.promises.unlink(destination);
						} catch (error) {
							logger.warn("Failed to remove a move's copy after its source stayed", {
								source,
								destination,
								error: toError(error).message,
							});
						}
						throw removal.error;
					}
					// The source's name is gone, or its state cannot be read: the destination may be the only copy
					// left, and from here on nothing removes it.
					landed = true;
					if (removal.error) later(removal.error, removal.outcome === "gone" ? "source removal" : "source state");
					// The staged name goes before the last look below, so no await of the move follows that look but
					// the close of its own handle.
					stagingRemoved = true;
					try {
						await fs.promises.unlink(staging);
					} catch (error) {
						if (!isEnoent(error)) later(error, "removing the staged copy");
					}
					try {
						carriedBytes = await carryAppendedTail(held, destination, after.size);
					} catch (error) {
						later(error, "carrying bytes appended to the source");
					}
				} finally {
					try {
						await held.close();
					} catch (error) {
						if (landed) later(error, "closing the handle on the source");
					}
				}
			} finally {
				if (!landed) options.publishing?.(false);
			}
			break;
		}
	} finally {
		if (!stagingRemoved) {
			try {
				await fs.promises.unlink(staging);
			} catch (error) {
				if (!isEnoent(error))
					logger.warn("Failed to remove staged move copy", { staging, error: toError(error).message });
			}
		}
	}
	const result: CrossDeviceMove = {};
	if (laterError) result.laterError = laterError;
	if (carriedBytes > 0) result.carriedBytes = carriedBytes;
	return result;
}

/** Thrown when a move cannot tell whether its source's name is still there; both copies are kept. */
export class CrossDeviceSourceStateUnknownError extends Error {
	constructor(
		readonly source: string,
		readonly destination: string,
		readonly unlinkError: Error,
		readonly readBackError: Error,
	) {
		super(
			`The source of a cross-device move may still exist: its removal failed (${unlinkError.message}) and it ` +
				`could not be read back (${readBackError.message}). Both "${source}" and "${destination}" are kept; ` +
				`the destination is the moved file.`,
		);
		this.name = "CrossDeviceSourceStateUnknownError";
	}
}

/**
 * Remove a moved file's source and say what became of its name. An unlink that reports a failure may still have
 * removed the name (a filesystem can report an I/O error after the directory entry is gone), and the copy at the
 * destination is then the only one left, so the name is read back: only the same file, still under that name, is a
 * source left in place. A name that now holds another file no longer reaches the moved one. A name that cannot be
 * read back is no proof either way: the result says so, and both copies stay.
 */
async function removeMovedSource(
	source: string,
	destination: string,
	moved: fs.BigIntStats,
): Promise<{ outcome: "gone" | "left" | "unknown"; error?: Error }> {
	try {
		await fs.promises.unlink(source);
		return { outcome: "gone" };
	} catch (unlinkError) {
		if (isEnoent(unlinkError)) return { outcome: "gone", error: toError(unlinkError) };
		let named: fs.BigIntStats;
		try {
			named = await fs.promises.lstat(source, { bigint: true });
		} catch (readBack) {
			if (isEnoent(readBack)) return { outcome: "gone", error: toError(unlinkError) };
			return {
				outcome: "unknown",
				error: new CrossDeviceSourceStateUnknownError(source, destination, toError(unlinkError), toError(readBack)),
			};
		}
		if (named.dev === moved.dev && named.ino === moved.ino) return { outcome: "left", error: toError(unlinkError) };
		return { outcome: "gone", error: toError(unlinkError) };
	}
}

/**
 * Append to `destination` whatever `held` holds past its first `copied` bytes, flushed, again and again until a look
 * finds nothing new. A writer that still holds a descriptor on the source after the last look writes to a file no
 * name reaches: no move can see that, short of a lock across processes.
 */
async function carryAppendedTail(held: fs.promises.FileHandle, destination: string, copied: bigint): Promise<number> {
	let carried = 0;
	let at = copied;
	for (let look = 0; look < CARRY_LOOKS; look++) {
		const state = await held.stat({ bigint: true });
		if (state.size <= at) break;
		const length = Number(state.size - at);
		const buffer = Buffer.allocUnsafe(length);
		const { bytesRead } = await held.read(buffer, 0, length, Number(at));
		if (bytesRead === 0) break;
		const sink = await fs.promises.open(destination, "a");
		try {
			await sink.write(buffer.subarray(0, bytesRead));
			await sink.sync();
		} finally {
			await sink.close();
		}
		at += BigInt(bytesRead);
		carried += bytesRead;
	}
	return carried;
}

/** How many times {@link carryAppendedTail} looks for more: a writer that never stops cannot hold a move forever. */
const CARRY_LOOKS = 64;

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
