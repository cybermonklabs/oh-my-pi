/**
 * Replace a file in one call and keep the file it replaced, for the auth-file write of ../oauth.ts.
 *
 * `fileSwap.swapInto(replacement, target, old)` puts the file at `replacement` at `target`, and the file `target`
 * named at that instant at `old`, whoever wrote it last, in the same call: the replaced file has no name but `target`
 * and then `old`, so a writer killed at any step leaves it at one of the two. Linux `renameat2(RENAME_EXCHANGE)` and
 * macOS `renamex_np(RENAME_SWAP)` exchange two names in one call, so the replacement is first renamed to `old` and then
 * exchanged with `target`: a writer killed between the two leaves its replacement at `old`. Windows `ReplaceFileW`
 * moves the replaced file to its backup name, `old`. It gives back:
 * - `swapped`: `target` holds the replacement, `old` the file it replaced;
 * - `missing`: `target` does not exist, and nothing changed;
 * - `unsupported`: the platform or the filesystem cannot swap (NFS, for one), and nothing changed.
 * Any other failure throws, the replacement at its own name again. The error code is read with a second call into the
 * same library right after the first: nothing in between makes a system call, but the runtime does not promise it.
 */
import * as fs from "node:fs/promises";
import { dlopen, FFIType, ptr, read } from "bun:ffi";

type Swapped = "swapped" | "missing" | "unsupported";

/** One platform's swap call: its outcome, or the system error code it failed with. */
type Swap = (replacement: string, target: string, old: string) => Swapped | number;

/** A NUL-terminated copy of `text` in the encoding the platform's path calls take. */
function cString(text: string, encoding: "utf8" | "utf16le"): Buffer {
	return Buffer.from(`${text}\0`, encoding);
}

/** Linux: `renameat2(AT_FDCWD, replacement, AT_FDCWD, target, RENAME_EXCHANGE)` (glibc 2.28 and later). */
function linuxSwap(): Swap {
	const AT_FDCWD = -100;
	const RENAME_EXCHANGE = 2;
	const [ENOENT, EINVAL, ENOSYS, EOPNOTSUPP] = [2, 22, 38, 95];
	const libc = dlopen("libc.so.6", {
		renameat2: {
			args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
			returns: FFIType.i32,
		},
		__errno_location: { args: [], returns: FFIType.ptr },
	});
	return (replacement, target) => {
		const from = cString(replacement, "utf8");
		const to = cString(target, "utf8");
		if (libc.symbols.renameat2(AT_FDCWD, ptr(from), AT_FDCWD, ptr(to), RENAME_EXCHANGE) === 0) return "swapped";
		const at = libc.symbols.__errno_location();
		const errno = at === null ? -1 : read.i32(at, 0);
		if (errno === ENOENT) return "missing";
		if (errno === EINVAL || errno === ENOSYS || errno === EOPNOTSUPP) return "unsupported";
		return errno;
	};
}

/** macOS: `renamex_np(replacement, target, RENAME_SWAP)`. */
function macosSwap(): Swap {
	const RENAME_SWAP = 0x2;
	const [ENOENT, EINVAL, ENOTSUP, ENOSYS] = [2, 22, 45, 78];
	const libSystem = dlopen("libSystem.B.dylib", {
		renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		__error: { args: [], returns: FFIType.ptr },
	});
	return (replacement, target) => {
		const from = cString(replacement, "utf8");
		const to = cString(target, "utf8");
		if (libSystem.symbols.renamex_np(ptr(from), ptr(to), RENAME_SWAP) === 0) return "swapped";
		const at = libSystem.symbols.__error();
		const errno = at === null ? -1 : read.i32(at, 0);
		if (errno === ENOENT) return "missing";
		if (errno === EINVAL || errno === ENOTSUP || errno === ENOSYS) return "unsupported";
		return errno;
	};
}

/** Windows: `ReplaceFileW(target, replacement, old, 0, NULL, NULL)`, which moves the replaced file to `old`. */
function windowsSwap(): Swap {
	const [ERROR_INVALID_FUNCTION, ERROR_FILE_NOT_FOUND, ERROR_NOT_SUPPORTED] = [1, 2, 50];
	const kernel32 = dlopen("kernel32.dll", {
		ReplaceFileW: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetLastError: { args: [], returns: FFIType.u32 },
	});
	return (replacement, target, old) => {
		const replaced = cString(target, "utf16le");
		const by = cString(replacement, "utf16le");
		const backup = cString(old, "utf16le");
		if (kernel32.symbols.ReplaceFileW(ptr(replaced), ptr(by), ptr(backup), 0, null, null) !== 0) return "swapped";
		const code = kernel32.symbols.GetLastError();
		if (code === ERROR_FILE_NOT_FOUND) return "missing";
		if (code === ERROR_INVALID_FUNCTION || code === ERROR_NOT_SUPPORTED) return "unsupported";
		return code;
	};
}

/**
 * `ReplaceFileW`'s error when it moved the replaced file to its backup name and then could not move the replacement
 * in: the replacement still has its own name, and `target` none until the rename that follows. A file a writer that
 * takes no lock puts at `target` in that moment is replaced unseen.
 */
const ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 = 1177;

/** This platform's swap; undefined on a platform without one, or when its library lacks the call. */
const platformSwap: Swap | undefined = (() => {
	try {
		if (process.platform === "linux") return linuxSwap();
		if (process.platform === "darwin") return macosSwap();
		if (process.platform === "win32") return windowsSwap();
	} catch {
		// No such library or call here: every swap is `unsupported`.
	}
	return undefined;
})();

async function swapInto(replacement: string, target: string, old: string): Promise<Swapped> {
	if (!platformSwap) return "unsupported";
	// An exchange leaves the replaced file at the name the replacement had: the replacement takes `old` first, so the
	// replaced file lands at `old` in the exchange itself, and no step after it moves the file. ReplaceFileW moves it to
	// `old` itself.
	const exchange = process.platform !== "win32";
	if (exchange) await fs.rename(replacement, old);
	// Until the call answers, nothing swapped: the replacement goes back to its own name if the call throws.
	let outcome: Swapped | number = "unsupported";
	try {
		outcome = platformSwap(exchange ? old : replacement, target, old);
	} finally {
		if (exchange && outcome !== "swapped") await fs.rename(old, replacement);
	}
	if (outcome === ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 && !exchange) {
		await fs.rename(replacement, target);
		return "swapped";
	}
	if (typeof outcome === "number") {
		throw new Error(`swapping ${replacement} into ${target} failed with system error ${outcome}`);
	}
	return outcome;
}

/** The swap, as an object a test can stand in for (`spyOn(fileSwap, "swapInto")`) to take the fallback path. */
export const fileSwap = { swapInto };
