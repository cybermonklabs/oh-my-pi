/**
 * Set the OS-visible process name (`/proc/self/comm`) so `omp` shows up as
 * `omp` — not `bun` — in `ps`, `pgrep`, `killall`, `top`, `htop`, and systemd.
 *
 * Bun's `process.title` setter only stores the value on the JS side; unlike
 * Node/libuv it never calls `prctl(PR_SET_NAME)`, so the kernel's `comm` stays
 * `bun` and process-name-based tooling can't target omp (and `pkill bun` becomes
 * a footgun that kills every Bun process on the machine). We keep the
 * `process.title` assignment (correct getter, future-proof if Bun ever fixes the
 * setter) and additionally drive `prctl` via `bun:ffi` on Linux, mirroring the
 * libc-FFI pattern in `ttyid.ts` / `stderr-guard.ts`.
 *
 * macOS has no clean userspace equivalent for the shebang-run path, so there
 * we only set `process.title`. Windows derives the name from the exec'd file,
 * and there Bun's `process.title` setter is libuv's `SetConsoleTitleW`: every
 * omp child attached to a pane's console (workers, `browser-relay`, servers)
 * would overwrite that pane's tab title, so Windows skips it entirely.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as os from "node:os";

/** `prctl(2)` option that sets the calling thread's `comm` name. */
const PR_SET_NAME = 15;

/**
 * The name this process gave itself with {@link setProcessName}, if it did. A
 * worker thread has its own copy of this module and of this value; on Linux its
 * calls name only the thread itself (`prctl` names the calling thread).
 */
let ownName: string | undefined;

/**
 * Set the JS `process.title` (except on Windows, see above) and — on Linux —
 * the kernel `comm` name.
 *
 * Never throws: `bun:ffi` unavailability or a failed syscall degrades silently
 * to the `process.title`-only behavior, so it is safe to call at startup.
 */
export function setProcessName(name: string): void {
	ownName = name;
	applyProcessName(name);
}

/**
 * {@link setProcessName}, unless this process already named itself with it.
 *
 * omp's worker dispatcher gives every helper the generic name this way while the
 * helper starts. A helper that serves more than one session names itself
 * (`omp lsp mux`, `omp daemon broker`), and the two writes race: when the generic
 * name came last, tools that walk the process tree up to the nearest `omp` took
 * the helper for one session's omp.
 */
export function setDefaultProcessName(name: string): void {
	if (ownName !== undefined) return;
	applyProcessName(name);
}

function applyProcessName(name: string): void {
	const platform = os.platform();
	if (platform === "win32") return;
	// `process.title` is the whole process's: a worker thread that set it would
	// replace the main thread's name (its own copy of `ownName` cannot know it).
	if (Bun.isMainThread) {
		try {
			process.title = name;
		} catch {}
	}

	if (platform !== "linux") return;

	// glibc first, then the generic soname for musl-style layouts (see stderr-guard.ts).
	for (const soname of ["libc.so.6", "libc.so"]) {
		try {
			const libc = dlopen(soname, {
				prctl: {
					args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.u64],
					returns: FFIType.i32,
				},
			});
			try {
				// TASK_COMM_LEN is 16 (name + NUL); the kernel truncates the rest.
				const buf = Buffer.from(`${name}\0`, "utf8");
				libc.symbols.prctl(PR_SET_NAME, ptr(buf), 0n, 0n, 0n);
			} finally {
				libc.close();
			}
			return;
		} catch {
			// bun:ffi unavailable or this soname missing; try the next candidate.
		}
	}
}
