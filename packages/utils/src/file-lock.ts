/**
 * Cross-process advisory lock for packages that serialize access to an
 * on-disk resource. The native handle is process-owned and automatically
 * released on exit: Windows uses named mutexes, Linux an open-file-description
 * lock on `${filePath}.lock`, and other Unix platforms `flock(2)` on it. The
 * lock file stays after a release unless the lease was taken with
 * `removeOnRelease`.
 */
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { FileLock as NativeFileLock } from "@oh-my-pi/pi-natives";

/** Controls bounded waiting when an advisory file lock is contended. */
export interface FileLockOptions {
	/** Maximum acquisition attempts, including the initial attempt. */
	retries?: number;
	/** Delay between acquisition attempts. */
	retryDelayMs?: number;
	/** Cancel acquisition while waiting for another process to release the resource. */
	signal?: AbortSignal;
}

/** An exclusive OS-backed lease. Releasing an already released handle is safe. */
export interface FileLockHandle {
	/**
	 * Let go of the lease. A lease taken with {@link TryAcquireFileLockOptions.removeOnRelease} whose lock file could
	 * not be removed is let go of still, and then throws an error naming the file and the errno.
	 */
	release(): void;
}

/** How a lease taken by {@link tryAcquireFileLock} ends, and which lease {@link isFileLockHeld} looks for. */
export interface TryAcquireFileLockOptions {
	/**
	 * Remove `${filePath}.lock` as the lease is released, while it is still held, so a released lease leaves no
	 * file (Unix; a Windows lease has no file). A release that cannot remove the file lets go of the lease still,
	 * leaves the file, which reads as not held, and then throws an error naming the file and the errno. A lease that
	 * ends with its process leaves the file, and the next holder removes it. On Unix an
	 * attempt with this option keeps a lock only on the file the path still names, so a process that opened the file
	 * just before its removal does not hold the lock of a removed file. A Windows lease with it also takes the name of the path's canonical form folded to one case,
	 * so every spelling of one file names one lease. Use it only for a path that no older build locks: an older
	 * build does not make that check. Every holder and every {@link isFileLockHeld} probe of such a path passes it.
	 * Without it, a lease is the one older builds take.
	 */
	removeOnRelease?: boolean;
}

const DEFAULT_OPTIONS = {
	retries: 50,
	retryDelayMs: 100,
};

function getLockPath(filePath: string): string {
	return `${path.resolve(filePath)}.lock`;
}

function tryAcquireLock(lockPath: string, removeOnRelease = false): NativeFileLock | null {
	const lock = removeOnRelease
		? NativeFileLock.tryAcquire(lockPath, { removeOnRelease: true })
		: NativeFileLock.tryAcquire(lockPath);
	if (lock.acquired) return lock;
	lock.release();
	return null;
}

/** Acquire an exclusive lease without waiting; `null` while another holder owns it. */
export function tryAcquireFileLock(filePath: string, options: TryAcquireFileLockOptions = {}): FileLockHandle | null {
	return tryAcquireLock(getLockPath(filePath), options.removeOnRelease === true);
}

/**
 * Whether any holder, including this process, owns the lease, observed without
 * taking it, so a concurrent `tryAcquireFileLock` never meets the probe.
 * Throws when the lock cannot be probed. Pass the options the lease is taken
 * with.
 */
export function isFileLockHeld(filePath: string, options: TryAcquireFileLockOptions = {}): boolean {
	const lockPath = getLockPath(filePath);
	return options.removeOnRelease === true
		? NativeFileLock.isHeld(lockPath, { removeOnRelease: true })
		: NativeFileLock.isHeld(lockPath);
}

/** Acquire an exclusive lease; callers must release it when their operation ends. */
export async function acquireFileLock(filePath: string, options: FileLockOptions = {}): Promise<FileLockHandle> {
	const opts = { ...DEFAULT_OPTIONS, ...options };
	const lockPath = getLockPath(filePath);

	for (let attempt = 0; attempt < opts.retries; attempt++) {
		opts.signal?.throwIfAborted();
		const lock = tryAcquireLock(lockPath);
		if (lock) return lock;
		if (attempt + 1 < opts.retries) await scheduler.wait(opts.retryDelayMs, { signal: opts.signal });
	}

	throw new Error(`Failed to acquire lock for ${filePath} after ${opts.retries} attempts`);
}

/** Acquire an exclusive lease, sleeping the thread between attempts; throws once `retries` attempts fail. */
export function acquireFileLockSync(filePath: string, options: FileLockOptions = {}): FileLockHandle {
	const opts = { ...DEFAULT_OPTIONS, ...options };
	const lockPath = getLockPath(filePath);

	for (let attempt = 0; attempt < opts.retries; attempt++) {
		opts.signal?.throwIfAborted();
		const lock = tryAcquireLock(lockPath);
		if (lock) return lock;
		if (attempt + 1 < opts.retries && opts.retryDelayMs > 0) Bun.sleepSync(opts.retryDelayMs);
	}

	throw new Error(`Failed to acquire lock for ${filePath} after ${opts.retries} attempts`);
}

/** Run `fn` while holding an OS-backed exclusive lock for `filePath`. */
export async function withFileLock<T>(
	filePath: string,
	fn: () => Promise<T>,
	options: FileLockOptions = {},
): Promise<T> {
	const lock = await acquireFileLock(filePath, options);
	try {
		return await fn();
	} finally {
		lock.release();
	}
}

/** Run synchronous `fn` while holding an OS-backed exclusive lock for `filePath`. */
export function withFileLockSync<T>(filePath: string, fn: () => T, options: FileLockOptions = {}): T {
	const lock = acquireFileLockSync(filePath, options);
	try {
		return fn();
	} finally {
		lock.release();
	}
}

/**
 * Test-only acquisition handle for forcing ownership handoffs. This is not
 * part of the supported package API.
 */
export const __internalsForTesting = {
	tryAcquireLock,
	getLockPath,
};
