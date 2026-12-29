/**
 * The environment of the process itself (`environ` on Unix, the process environment block on
 * Windows), which `process.env` does not reach once Bun has started. A Bun program or a serial
 * `bun test` loads `.env` files into `process.env` alone and leaves this environment as the process
 * was started; a `bun test --parallel` coordinator starts its workers with what it loaded in this
 * environment. Native code (a shell, a terminal) builds a child's environment from it.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

/** Where the C library is: Darwin's libSystem from the shared cache; Linux's glibc, then the generic soname (as in pi-utils' stderr-guard.ts). */
const LIBC_CANDIDATES =
	process.platform === "darwin" ? ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];

/** The C library's `setenv`, `unsetenv` and `getenv`, or nothing when `library` is not on this system. */
function openLibc(library: string) {
	try {
		return dlopen(library, {
			setenv: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
			unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 },
			getenv: { args: [FFIType.ptr], returns: FFIType.ptr },
		});
	} catch {
		return undefined;
	}
}

/**
 * Sets a variable in the environment of the process, or removes it when `value` is undefined. It
 * throws rather than return with the environment unchanged.
 */
export function setProcessEnvironment(name: string, value: string | undefined): void {
	if (process.platform === "win32") {
		const kernel32 = dlopen("kernel32.dll", {
			SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		});
		try {
			const wideName = Buffer.from(`${name}\0`, "utf16le");
			// A null value deletes the variable.
			const wideValue = value === undefined ? null : ptr(Buffer.from(`${value}\0`, "utf16le"));
			if (kernel32.symbols.SetEnvironmentVariableW(ptr(wideName), wideValue) !== 0) return;
		} finally {
			kernel32.close();
		}
		throw new Error(`SetEnvironmentVariableW could not change ${name}`);
	}
	for (const candidate of LIBC_CANDIDATES) {
		const libc = openLibc(candidate);
		if (libc === undefined) continue;
		try {
			const cName = Buffer.from(`${name}\0`, "utf8");
			const status =
				value === undefined
					? libc.symbols.unsetenv(ptr(cName))
					: libc.symbols.setenv(ptr(cName), ptr(Buffer.from(`${value}\0`, "utf8")), 1);
			if (status === 0) return;
		} finally {
			libc.close();
		}
		throw new Error(`${value === undefined ? "unsetenv" : "setenv"} could not change ${name}`);
	}
	throw new Error(`no C library to change ${name} in (tried ${LIBC_CANDIDATES.join(", ")})`);
}

/**
 * The names of `env` that the environment of the process lacks. In a process Bun started without
 * `--no-env-file`, those are the names Bun loaded from the `.env` files of its directory, plus
 * `NODE_ENV` under `bun test`, which sets it to `test` in `process.env` alone (Bun 1.4.5, measured,
 * also when a `.env` sets it).
 */
export function namesOutsideProcessEnvironment(env: Record<string, string | undefined>): string[] {
	const names = Object.keys(env);
	if (process.platform === "win32") {
		const kernel32 = dlopen("kernel32.dll", {
			GetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
		});
		try {
			// With no buffer it returns the size the value needs, and 0 when there is no such variable.
			return names.filter(
				name => kernel32.symbols.GetEnvironmentVariableW(ptr(Buffer.from(`${name}\0`, "utf16le")), null, 0) === 0,
			);
		} finally {
			kernel32.close();
		}
	}
	for (const candidate of LIBC_CANDIDATES) {
		const libc = openLibc(candidate);
		if (libc === undefined) continue;
		try {
			return names.filter(name => libc.symbols.getenv(ptr(Buffer.from(`${name}\0`, "utf8"))) === null);
		} finally {
			libc.close();
		}
	}
	throw new Error(`no C library to read the environment from (tried ${LIBC_CANDIDATES.join(", ")})`);
}

/**
 * Whether this process was started with a `.env` file named on purpose: `--env-file`, on the command
 * line or in `BUN_OPTIONS`, both of which Bun lists in `process.execArgv` (Bun 1.4.5, measured).
 */
export function namedEnvFile(): boolean {
	return process.execArgv.some(arg => arg === "--env-file" || arg.startsWith("--env-file="));
}

/**
 * Removes from `process.env` the names Bun loaded into it by itself from the `.env` files of the
 * directory this process started in (those the environment of the process lacks), and returns them.
 * It removes none when the launch named a file with `--env-file`: that file loads as asked. A runner
 * that is no `bun test` (`scripts/ci-test-ts.ts`, `scripts/run-rs-task.ts`) calls it before it reads
 * its environment. In this repository Bun loads no `.env` by itself (`[env] file = false` in every
 * bunfig.toml), but a runner started from another directory loads that directory's, which would
 * then decide what it does and reach every child it starts.
 */
export function dropLoadedDotenv(): string[] {
	if (namedEnvFile()) return [];
	const dropped = namesOutsideProcessEnvironment(process.env);
	for (const name of dropped) delete process.env[name];
	return dropped;
}
