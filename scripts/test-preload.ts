/**
 * Runs before test modules. Scrub the process environment, process.env, and Bun's default
 * spawn environment: native shells, Workers, node children, and Bun children must all see
 * the same isolated omp roots, tool configuration, and test-runtime marker.
 *
 * Keep explicit spawn environments unchanged: tests that model production or a separate
 * home supply their own values. Version-fixed downloads alone remain shared (test-env.ts).
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { createTestChildEnv } from "./test-env";

/** Update the C environment too; changing process.env alone does not reach native children. */
function setProcessEnvironment(name: string, value: string | undefined): void {
	if (process.platform === "win32") {
		const kernel32 = dlopen("kernel32.dll", {
			SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		});
		try {
			const wideName = Buffer.from(`${name}\0`, "utf16le");
			const wideValue = value === undefined ? null : ptr(Buffer.from(`${value}\0`, "utf16le"));
			if (kernel32.symbols.SetEnvironmentVariableW(ptr(wideName), wideValue) !== 0) return;
		} finally {
			kernel32.close();
		}
		throw new Error(`test preload: SetEnvironmentVariableW could not change ${name}`);
	}
	const candidates =
		process.platform === "darwin" ? ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
	for (const candidate of candidates) {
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
		throw new Error(`test preload: ${value === undefined ? "unsetenv" : "setenv"} could not change ${name}`);
	}
	throw new Error(`test preload: no C library to change ${name} in (tried ${candidates.join(", ")})`);
}

/** Load setenv/unsetenv without assuming glibc, musl, or macOS. */
function openLibc(library: string) {
	try {
		return dlopen(library, {
			setenv: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
			unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 },
		});
	} catch {
		return undefined;
	}
}

const testEnv = createTestChildEnv(process.env);
for (const name of Object.keys(process.env)) {
	if (name in testEnv) continue;
	setProcessEnvironment(name, undefined);
	delete process.env[name];
}
for (const [name, value] of Object.entries(testEnv)) {
	if (value === undefined || process.env[name] === value) continue;
	setProcessEnvironment(name, value);
	process.env[name] = value;
}
const defaultChildEnv: Record<string, string | undefined> = { ...process.env };

interface EnvOption {
	env?: Record<string, string | undefined>;
}

function withDefaultChildEnv<T extends EnvOption>(options: T): T {
	return options.env === undefined ? { ...options, env: defaultChildEnv } : options;
}

const spawn = Bun.spawn;
const spawnSync = Bun.spawnSync;
const which = Bun.which;
// Preserve Bun's overloads: only fill an omitted environment or PATH, forwarding everything else.
Object.assign(Bun, {
	spawn: ((command: string[] | (EnvOption & { cmd: string[] }), options?: EnvOption) =>
		Array.isArray(command)
			? spawn(command, withDefaultChildEnv(options ?? {}))
			: spawn(withDefaultChildEnv(command))) as unknown as typeof Bun.spawn,
	spawnSync: ((command: string[] | (EnvOption & { cmd: string[] }), options?: EnvOption) =>
		Array.isArray(command)
			? spawnSync(command, withDefaultChildEnv(options ?? {}))
			: spawnSync(withDefaultChildEnv(command))) as unknown as typeof Bun.spawnSync,
	which: ((command: string, options?: { PATH?: string; cwd?: string }) =>
		which(
			command,
			options?.PATH === undefined ? { ...options, PATH: defaultChildEnv.PATH } : options,
		)) as typeof Bun.which,
});
