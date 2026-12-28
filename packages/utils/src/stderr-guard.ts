/**
 * Terminal stderr guard: keeps unmanaged fd-2 writes off the terminal while a
 * TUI owns the viewport.
 *
 * Native runtimes and libraries can write directly to file descriptor 2 at
 * arbitrary times. Examples include macOS libmalloc diagnostics and Bun HTTP
 * decompression diagnostics on Linux. Those bytes bypass the renderer and
 * paint straight into the viewport.
 *
 * While the TUI owns the terminal, dup fd 2 aside and dup2 a redirect target
 * over it; restore the saved fd whenever terminal ownership is released
 * (external editor, Ctrl+Z suspend, shutdown, crash restore). This mirrors
 * openai/codex#24459, but redirects to the omp log file instead of /dev/null
 * so diagnostics stay greppable and Bun native-crash reports (which abort
 * before any JS cleanup can restore fd 2) are preserved.
 *
 * Only dup2 goes through bun:ffi. The saved copy of fd 2 comes from opening
 * `/dev/fd/2` instead of `dup(2)`, because Bun opens files close-on-exec: a
 * plain dup would leak the terminal into every child spawned without explicit
 * fd handling (Rust `Command`, gitoxide filter drivers), which could then read
 * the user's keystrokes and terminal replies. fcntl is deliberately avoided:
 * it is variadic, and the arm64-darwin ABI passes variadic arguments on the
 * stack, so a fixed-arity FFI signature would read garbage for the third
 * argument.
 */
import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
import * as path from "node:path";
import { getLogPath } from "./dirs";

const STDOUT_FILENO = 1;
const STDERR_FILENO = 2;

/**
 * `O_NONBLOCK` where the platform has it, and nothing where it does not (Windows defines no such
 * flag). On a regular file it has no effect on Linux, so the descriptor the check below accepts
 * is the one fd 2 is pointed at.
 */
// `@types/node` declares every POSIX flag unconditionally; Windows's `fs.constants` has no
// `O_NONBLOCK` at runtime, so it is read through a type that lets it be absent.
const platformFlags: { O_NONBLOCK?: number } = fs.constants;
const O_NONBLOCK: number = platformFlags.O_NONBLOCK ?? 0;

/**
 * Open `logPath` for appending, for a descriptor fd 2 will be pointed at, and give back nothing
 * unless it is a REGULAR FILE.
 *
 * Both call sites open the log by NAME, and any local process with write or search permission on
 * the log directory can put a FIFO under that name — the hazard the rotating sink is written
 * around. A blocking append open of a FIFO nothing reads never returns, and this one runs inside
 * the sink's own rotation callback (`logger.ts` passes {@link setStderrRedirectTarget} as the
 * sink's `onRotate`), so the process would stop inside a log call. With something reading the
 * FIFO the open succeeds instead, and fd 2 — this process's raw diagnostics and those of every
 * child that inherits it — would be redirected into a sibling's pipe.
 *
 * The check must be of the descriptor just opened: a `stat` of the name before the open answers
 * about whatever the name held then. AN `fstat` THAT COULD NOT BE TAKEN GIVES BACK NOTHING TOO:
 * "I could not read what this is" is not "it is a file", and keeping the descriptor on that
 * reading points fd 2 at a thing nothing checked. Giving back nothing is what both callers
 * already do with an open they could not make, and what this file's own contract says — "if the
 * new file cannot be opened, fd 2 keeps its current target".
 */
function openRegularForAppend(logPath: string): number | undefined {
	const fd = fs.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | O_NONBLOCK);
	let opened: fs.Stats;
	try {
		opened = fs.fstatSync(fd);
	} catch {
		closeBestEffort(fd);
		return undefined;
	}
	if (!opened.isFile()) {
		closeBestEffort(fd);
		return undefined;
	}
	return fd;
}

/** Drop a descriptor this module opened and nothing else holds; a failed close decides nothing. */
function closeBestEffort(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		// This module's own descriptor, and it is being given up either way.
	}
}

interface LibcFdOps {
	dup2(oldFd: number, newFd: number): number;
}

let libcFdOpsCache: LibcFdOps | null | undefined;

function libcFdOps(): LibcFdOps | null {
	if (libcFdOpsCache !== undefined) return libcFdOpsCache;
	libcFdOpsCache = null;
	if (process.platform === "win32") return null;
	// Darwin: dyld resolves libSystem from the shared cache. Linux: glibc
	// first, then the generic soname for musl-style layouts.
	const candidates =
		process.platform === "darwin" ? ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
	for (const candidate of candidates) {
		try {
			const libc = dlopen(candidate, {
				dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			});
			libcFdOpsCache = libc.symbols;
			return libcFdOpsCache;
		} catch {
			// Try the next candidate; the guard stays inert if none load.
		}
	}
	return libcFdOpsCache;
}

/**
 * True when fd 2 writes would land on the same terminal the TUI paints to:
 * both stdout and stderr are ttys backed by the same device file. A stderr
 * the user already redirected (`2>file`, `2>/dev/null`, a different tty) must
 * keep flowing untouched.
 */
export function stderrSharesStdoutTerminal(): boolean {
	if (!process.stdout.isTTY || !process.stderr.isTTY) return false;
	try {
		const stdoutStat = fs.fstatSync(STDOUT_FILENO);
		const stderrStat = fs.fstatSync(STDERR_FILENO);
		return stdoutStat.dev === stderrStat.dev && stdoutStat.ino === stderrStat.ino;
	} catch {
		return false;
	}
}

/** Saved dup of the real stderr while suppression is active, else null. */
let savedStderrFd: number | null = null;

/** Newest log file the guard knows about; see {@link setStderrRedirectTarget}. */
let redirectTarget: string | null = null;

export interface SuppressTerminalStderrOptions {
	/**
	 * Redirect target path; defaults to the log file the rotating sink last
	 * reported (see {@link setStderrRedirectTarget}), then today's omp log
	 * file, then /dev/null.
	 */
	redirectPath?: string;
	/** Bypass the same-terminal gate. Tests only. */
	force?: boolean;
}

/**
 * Redirect fd 2 away from the terminal while the TUI owns the viewport.
 * Returns true when suppression is (already) active. No-op — returning
 * false — when stderr does not target the stdout terminal or when libc fd
 * operations are unavailable.
 */
export function suppressTerminalStderr(options?: SuppressTerminalStderrOptions): boolean {
	if (savedStderrFd !== null) return true;
	if (!options?.force && !stderrSharesStdoutTerminal()) return false;
	const libc = libcFdOps();
	if (!libc) return false;

	// First, so a fd 2 that cannot be reopened (a socket: Linux refuses
	// `/dev/fd/N` for those) leaves the guard inert with no redirect file made.
	//
	// `/dev/fd/N` is a SYMLINK TO THE OBJECT, not a dup of the descriptor, so this is a fresh
	// `O_WRONLY` open and it BLOCKS when fd 2 is a FIFO nothing reads. It is left as it is: the
	// one production caller (`packages/tui/src/terminal.ts`) passes no options, so the TTY gate
	// above returns before this line unless `force` is set, which is marked tests only. Neither
	// `O_NONBLOCK` nor a type check belongs here — `saved` only restores fd 2 to what it already
	// was, so a FIFO is the right value for it, and the flag would hand back a nonblocking
	// stderr the process never had. A true duplication is what this wants, and it needs an FFI
	// symbol this file does not have (`fcntl` is avoided here for the arm64-darwin variadic ABI,
	// and `dup3` is Linux-only).
	let saved: number;
	try {
		saved = fs.openSync(`/dev/fd/${STDERR_FILENO}`, fs.constants.O_WRONLY);
	} catch {
		return false;
	}

	let redirectFd: number;
	try {
		const redirectPath = options?.redirectPath ?? redirectTarget ?? getLogPath();
		// getLogsDir() only computes the path; the logger creates it lazily, so
		// on a fresh profile ~/.omp/logs may not exist yet. Create it here so
		// diagnostics land in the log instead of falling through to /dev/null.
		fs.mkdirSync(path.dirname(redirectPath), { recursive: true });
		// Only the LOG-PATH open is held to being a regular file. The `/dev/null` fallback below
		// must not be: it is a character device, and a check applied to it would turn this guard
		// off in the course of hardening it.
		const opened = openRegularForAppend(redirectPath);
		if (opened === undefined) throw new Error(`${redirectPath} is not a regular file`);
		redirectFd = opened;
		redirectTarget = redirectPath;
	} catch {
		try {
			redirectFd = fs.openSync("/dev/null", "w");
		} catch {
			fs.closeSync(saved);
			return false;
		}
	}

	if (libc.dup2(redirectFd, STDERR_FILENO) === -1) {
		fs.closeSync(redirectFd);
		fs.closeSync(saved);
		return false;
	}
	fs.closeSync(redirectFd);
	savedStderrFd = saved;
	return true;
}

/**
 * Point fd 2 at `logPath`, the log file the rotating sink is currently
 * writing.
 *
 * The logger calls this on every sink rotation. Without it fd 2 keeps the
 * descriptor opened at TUI start, so after local midnight raw stderr — this
 * process's and every child that inherited fd 2 — keeps landing in the
 * previous day's file, which the sink eventually prunes out from under it.
 *
 * The path is recorded even while suppression is inactive, so a later
 * {@link suppressTerminalStderr} redirects to the live file instead of
 * re-deriving a dated name. Best-effort: if the new file cannot be opened,
 * fd 2 keeps its current target.
 */
export function setStderrRedirectTarget(logPath: string): void {
	redirectTarget = logPath;
	if (savedStderrFd === null) return;
	const libc = libcFdOps();
	if (!libc) return;
	let redirectFd: number | undefined;
	try {
		redirectFd = openRegularForAppend(logPath);
	} catch {
		return;
	}
	// A pathname that is not a regular file is one more reason the open did not succeed, and the
	// answer to that is the one this function already gives: fd 2 keeps its current target.
	if (redirectFd === undefined) return;
	libc.dup2(redirectFd, STDERR_FILENO);
	fs.closeSync(redirectFd);
}

/**
 * Re-point fd 2 at the saved terminal stderr. Safe to call unconditionally:
 * no-op when suppression is not active. Called at every terminal-ownership
 * release and by the postmortem fatal handlers before they print, so crash
 * reports reach the real terminal.
 */
export function restoreTerminalStderr(): void {
	if (savedStderrFd === null) return;
	const saved = savedStderrFd;
	savedStderrFd = null;
	libcFdOps()?.dup2(saved, STDERR_FILENO);
	try {
		fs.closeSync(saved);
	} catch {
		// The dup'ed fd is process-owned; a close failure leaves nothing to recover.
	}
}

/** Whether fd 2 is currently redirected away from the terminal. */
export function isTerminalStderrSuppressed(): boolean {
	return savedStderrFd !== null;
}
