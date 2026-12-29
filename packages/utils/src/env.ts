import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseEnv } from "node:util";
import type * as BunFfi from "bun:ffi";
import {
	getNativesDir,
	NATIVES_DIR_HANDOFF_ENV_KEY,
	startedWithNativesDirHandoff,
} from "@oh-my-pi/pi-natives/natives-dir";
import { getAgentDir, getConfigRootDir, getProjectDir, refreshDirsFromEnv } from "./dirs";
import { isBunTestRuntime } from "./test-runtime";

export * from "./test-runtime";
export * from "./worker-host";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Strict shell-identifier shape. Used for dotenv keys we accept into
 * `Bun.env` — those should be referenceable as `$NAME` from POSIX shells,
 * so we reject anything outside `[A-Za-z_][A-Za-z0-9_]*`.
 */
export function isValidEnvName(name: string): boolean {
	return ENV_NAME_RE.test(name);
}

/**
 * The only names that are genuinely unsafe to forward to a native `execve`
 * spawn: empty, containing `=` (would corrupt the `KEY=VALUE` framing) or
 * NUL (terminates the C string mid-entry). Windows ships standard variables
 * whose names contain parentheses (e.g. `ProgramFiles(x86)`, `CommonProgramFiles(x86)`)
 * — those MUST survive the scrub so downstream resolvers (Git Bash discovery
 * in `procmgr.ts`, etc.) can still read them.
 */
export function isSafeEnvName(name: string): boolean {
	return name.length > 0 && !name.includes("=") && !name.includes("\0");
}

export function isSafeEnvValue(value: string): boolean {
	return !value.includes("\0");
}

export function isMacosMallocStackLoggingEnvName(name: string): boolean {
	return name === "MallocStackLogging" || name === "MallocStackLoggingNoCompact";
}

/**
 * True when running inside a WSL (Windows Subsystem for Linux) distribution.
 *
 * WSL reports `linux` for `process.platform`, so the only reliable signal is
 * the `WSL_DISTRO_NAME`/`WSL_INTEROP` variables the interop layer injects.
 * Callers use this to translate Windows drive paths to their `/mnt/<drive>`
 * mounts and to route clipboard access through `powershell.exe`.
 */
export function isWsl(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
	return platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

export function filterProcessEnv(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key in env) {
		const value = env[key];
		if (
			!isSafeEnvName(key) ||
			isMacosMallocStackLoggingEnvName(key) ||
			value === undefined ||
			!isSafeEnvValue(value)
		) {
			continue;
		}
		result[key] = value;
	}
	return result;
}
/**
 * Git variables that pin a repository location. They describe the checkout the
 * agent process itself was launched from (git hooks, `git --git-dir` wrappers),
 * so forwarding them to a child shell makes `git` ignore the command's `cwd`
 * and mutate the wrong worktree or index. Stripped from child shell envs so git
 * rediscovers the repository from the working directory. Mirrors the
 * `env_remove` list in `crates/pi-vcs/src/git/cli.rs`.
 */
const GIT_REPO_LOCATION_ENV_NAMES = [
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

/**
 * Removes {@link GIT_REPO_LOCATION_ENV_NAMES} from a copied child env in place.
 *
 * Windows environment lookups are case-insensitive, so a block that spells a
 * variable `git_dir` is just as binding there; match case-insensitively on
 * win32 and exactly elsewhere (POSIX env names are case-sensitive).
 */
export function stripGitRepoLocationEnv(
	env: Record<string, string>,
	platform: NodeJS.Platform = process.platform,
): void {
	if (platform !== "win32") {
		for (const name of GIT_REPO_LOCATION_ENV_NAMES) {
			delete env[name];
		}
		return;
	}
	const folded = new Set<string>(GIT_REPO_LOCATION_ENV_NAMES.map(name => name.toLowerCase()));
	for (const key of Object.keys(env)) {
		if (folded.has(key.toLowerCase())) {
			delete env[key];
		}
	}
}

// Bun autoloads the project's dotenv files into `process.env` before user code
// runs — including inside `bun build --compile` binaries — so a snapshot of
// `Bun.env` is only pre-dotenv when autoloading was explicitly disabled. Linux
// keeps the original exec environment in procfs, which is authoritative.
function readLaunchEnv(): ReadonlyMap<string, string> | undefined {
	if (process.platform === "linux") {
		try {
			const values = new Map<string, string>();
			for (const entry of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
				const separator = entry.indexOf("=");
				if (separator > 0) values.set(entry.slice(0, separator), entry.slice(separator + 1));
			}
			return values;
		} catch {}
	}
	if (!process.execArgv.includes("--no-env-file")) return undefined;
	const values = new Map<string, string>();
	for (const key in Bun.env) {
		const value = Bun.env[key];
		if (value !== undefined) values.set(key, value);
	}
	return values;
}

const launchEnvValues = readLaunchEnv();
const projectEnvNamesLoadedByOmp = new Set<string>();

/**
 * What a `Bun.spawn` or `Bun.spawnSync` call without `env` gives its child: Bun's copy of the
 * environment the thread started with, the project `.env` that Bun autoloads included. Nothing in
 * the process changes that copy (Bun 1.4.5, measured: after a name was deleted from `process.env`
 * and `unsetenv` removed it, such a child still got it; a name added to `process.env` did not reach
 * the child; a Worker started later got the same copy). Taken as this module loads, before omp's own
 * `.env` merge, it holds the same names (measured), so {@link fillSpawnDefaultEnv} can pass it in
 * that copy's place.
 */
const spawnDefaultEnv: Record<string, string | undefined> = { ...process.env };

/**
 * Whether the test preload (`scripts/test-preload.ts`) ran in this process. It puts
 * `PI_TEST_RUNTIME=1` in the process's environment, which each thread's copy holds, and the
 * environment the process was started with lacks it. That holds in every thread of a direct
 * `bun test`, whatever its entry or `NODE_ENV`. A child a test starts was started with the mark,
 * so it reads its launch environment as any process does.
 */
const testPreloadRanHere = Bun.env.PI_TEST_RUNTIME === "1" && launchEnvValues?.get("PI_TEST_RUNTIME") !== "1";

/**
 * `PI_NATIVES_DIR` as omp was started with it, before omp applied its own `.env` files
 * (undefined when it was not set; where the platform keeps no copy of the launch environment
 * and Bun loaded none of its own, the value when this module loads). The commands the agent
 * runs get this value, never the directory omp resolved, so a command, and an omp it starts with
 * its own `HOME`, resolves the natives directory for itself. omp's children that are omp take
 * the resolved directory from a handoff instead (`NATIVES_DIR_HANDOFF_ENV_KEY`), which commands
 * never get.
 *
 * Where the test preload ran ({@link testPreloadRanHere}), the value it left, which is the one
 * this module sees as it loads: the preload removes the developer's value from the process, and
 * `/proc/self/environ` still lists it.
 */
const nativesDirAtLaunch =
	launchEnvValues && !testPreloadRanHere ? launchEnvValues.get("PI_NATIVES_DIR") : Bun.env.PI_NATIVES_DIR;

/**
 * Puts `PI_NATIVES_DIR` in `env` as omp was started with it, or takes it out when omp was
 * started without it: what a command the agent runs, and an omp worker's own programs, get.
 */
export function setLaunchNativesDir(env: Record<string, string | undefined>): void {
	if (nativesDirAtLaunch === undefined) delete env.PI_NATIVES_DIR;
	else env.PI_NATIVES_DIR = nativesDirAtLaunch;
}

/**
 * Whether `name` is `PI_NATIVES_DIR` or the natives module's handoff
 * (`__PI_NATIVES_DIR_HANDOFF`), which omp's own `.env` loading never applies: the natives
 * directory is fixed before `.env` files are read, so such a value could only mislead the
 * programs omp starts, and a handoff from a `.env` file would replace the empty one commands
 * get. (Bun's own loading, in a non-compiled omp, runs before this module, and the workers and
 * the broker omp starts run with it off.)
 */
function isNativesDirEnvName(name: string): boolean {
	const upper = process.platform === "win32" ? name.toUpperCase() : name;
	return upper === "PI_NATIVES_DIR" || upper === NATIVES_DIR_HANDOFF_ENV_KEY;
}

function expandDotenvValues(values: Record<string, string>, env: Record<string, string>): Record<string, string> {
	const expanded: Record<string, string> = {};
	for (const key in values) {
		expanded[key] = values[key].replace(
			/(\\)?\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
			(match, escaped: string | undefined, braced: string | undefined, bare: string | undefined) => {
				if (escaped) return match.slice(1);
				const name = braced ?? bare;
				if (!name) return match;
				return env[name] ?? expanded[name] ?? "";
			},
		);
	}
	return expanded;
}

function filterChildShellEnvInternal(
	env: Record<string, string | undefined>,
	cwd: string,
	onDotenvValue?: (value: string) => void,
): Record<string, string> {
	const runtimeLaunchEnvValues = env === Bun.env || env === process.env ? launchEnvValues : undefined;
	const result = filterProcessEnv(env);
	// Before the dotenv merge below, which still removes a value the project's `.env` set.
	if (env === Bun.env || env === process.env) setLaunchNativesDir(result);
	// omp's own handoff to a child that is omp; a command is no such child. In a process started
	// with one (a worker, the broker, a daemon), empty, not absent: the native shell starts from
	// the process's own C environment, where it remains, and this value replaces it there (an
	// empty handoff is none). Elsewhere a command gets none, as before handoffs existed.
	if (startedWithNativesDirHandoff()) result[NATIVES_DIR_HANDOFF_ENV_KEY] = "";
	else delete result[NATIVES_DIR_HANDOFF_ENV_KEY];
	const projectEnv = parseEnvFile(path.join(cwd, ".env"));
	const launchNodeEnv = runtimeLaunchEnvValues ? runtimeLaunchEnvValues.get("NODE_ENV") : env.NODE_ENV;
	const nodeEnvName = `.env.${launchNodeEnv || "development"}`;
	const modeEnv = parseEnvFile(path.join(cwd, nodeEnvName));
	const localEnv = parseEnvFile(path.join(cwd, ".env.local"));
	const modeLocalEnv = parseEnvFile(path.join(cwd, `${nodeEnvName}.local`));
	const launchEnv = { ...projectEnv, ...modeEnv, ...localEnv, ...modeLocalEnv };
	const expandedLaunchEnv = {
		...expandDotenvValues(projectEnv, result),
		...expandDotenvValues(modeEnv, result),
		...expandDotenvValues(localEnv, result),
		...expandDotenvValues(modeLocalEnv, result),
	};
	let fallbackLaunchEnv: Record<string, string> | undefined;
	let expandedFallbackLaunchEnv: Record<string, string> | undefined;
	if (!runtimeLaunchEnvValues && nodeEnvName !== ".env.development") {
		const fallbackModeEnv = parseEnvFile(path.join(cwd, ".env.development"));
		const fallbackModeLocalEnv = parseEnvFile(path.join(cwd, ".env.development.local"));
		const candidate = { ...projectEnv, ...fallbackModeEnv, ...localEnv, ...fallbackModeLocalEnv };
		const expandedCandidate = {
			...expandDotenvValues(projectEnv, result),
			...expandDotenvValues(fallbackModeEnv, result),
			...expandDotenvValues(localEnv, result),
			...expandDotenvValues(fallbackModeLocalEnv, result),
		};
		if (candidate.NODE_ENV === env.NODE_ENV || expandedCandidate.NODE_ENV === env.NODE_ENV) {
			// Without a launch snapshot, NODE_ENV may itself have come from dotenv.
			// Bun chose the default mode before loading it, so retain both candidates.
			fallbackLaunchEnv = candidate;
			expandedFallbackLaunchEnv = expandedCandidate;
		}
	}
	const allLaunchEnv = fallbackLaunchEnv ? { ...launchEnv, ...fallbackLaunchEnv } : launchEnv;
	if (onDotenvValue) {
		// Every value the project's dotenv files define is dotenv-sourced, whether
		// or not this process loaded it (a `--cwd` launch never did).
		for (const key in allLaunchEnv) onDotenvValue(allLaunchEnv[key]!);
		for (const key in expandedLaunchEnv) onDotenvValue(expandedLaunchEnv[key]!);
	}
	for (const key in allLaunchEnv) {
		const launchValue = runtimeLaunchEnvValues?.get(key);
		if (launchValue !== undefined) {
			// Launcher-owned name: it keeps the launcher's own value. Bun overwrites
			// an empty launcher value with the dotenv one, so restore the launcher
			// value whenever what survived is exactly what the dotenv file defines.
			if (
				result[key] !== launchValue &&
				(result[key] === launchEnv[key] ||
					result[key] === expandedLaunchEnv[key] ||
					result[key] === fallbackLaunchEnv?.[key] ||
					result[key] === expandedFallbackLaunchEnv?.[key])
			) {
				result[key] = launchValue;
			}
			continue;
		}
		if (runtimeLaunchEnvValues || projectEnvNamesLoadedByOmp.has(key)) {
			// Strong provenance: the launch environment is known and this name is
			// absent from it, or OMP itself injected the value — either way it came
			// from a project dotenv file, not the parent shell.
			const value = result[key];
			if (value !== undefined) onDotenvValue?.(value);
			delete result[key];
		} else if (
			result[key] === launchEnv[key] ||
			result[key] === expandedLaunchEnv[key] ||
			result[key] === fallbackLaunchEnv?.[key] ||
			result[key] === expandedFallbackLaunchEnv?.[key]
		) {
			// No launch-env snapshot (dotenv autoloaded without procfs): best-effort
			// value match against the Bun-parsed dotenv.
			const value = result[key];
			if (value !== undefined) onDotenvValue?.(value);
			delete result[key];
		}
	}
	// Last, after dotenv merging: no source (inherited, launcher, or dotenv) may
	// pin the child shell to the agent's own repository.
	stripGitRepoLocationEnv(result);
	// The file names the credential in `env`, though a project `.env` set it and the merge above
	// took it out of the child's environment.
	if (namesAuthBrokerCredentialFile(env)) {
		for (const name of AUTH_BROKER_BEARER_ENV_NAMES) delete result[name];
	}
	return result;
}

/** The variables that hold an auth-broker bearer. */
const AUTH_BROKER_BEARER_ENV_NAMES = ["OMP_AUTH_BROKER_TOKEN", "PI_AUTH_BROKER_TOKEN", "SAMI_OMP_AUTH_BROKER_TOKEN"];

/** `Bun.spawn` or `Bun.spawnSync`, as far as {@link fillSpawnDefaultEnv} calls them. */
type SpawnCall = (command: unknown, options?: unknown) => unknown;

/**
 * Makes `Bun.spawn` and `Bun.spawnSync` of this thread give `env` to a child when the call gives no
 * `env` (none, or `undefined`), in the array form and in the object form (`{ cmd }`). A call with
 * its own `env` is passed on unchanged. The pattern of `scripts/test-preload.ts`. A Worker has its
 * own `Bun`, so each thread that loads this module decides for itself.
 */
function fillSpawnDefaultEnv(env: Readonly<Record<string, string | undefined>>): void {
	const withEnv = (options: unknown): unknown => {
		if (options === undefined || options === null) return { env };
		const given = options as { env?: unknown };
		return given.env === undefined ? { ...given, env } : options;
	};
	const wrap =
		(original: SpawnCall): SpawnCall =>
		(command, options) =>
			Array.isArray(command) ? original(command, withEnv(options)) : original(withEnv(command));
	// One implementation cannot restate Bun's overloads, so each wrapper is cast to the type of the
	// function it forwards to.
	Object.assign(Bun, {
		spawn: wrap(Bun.spawn as unknown as SpawnCall) as unknown as typeof Bun.spawn,
		spawnSync: wrap(Bun.spawnSync as unknown as SpawnCall) as unknown as typeof Bun.spawnSync,
	});
}

/**
 * Whether omp reads its auth-broker credential from a file under `env`: the test the broker resolver
 * makes (`resolveAuthBrokerConfig` in `@oh-my-pi/pi-ai/auth-broker/discover`), which reads
 * `OMP_AUTH_BROKER_TOKEN_FILE` only, set even to an empty value, and never its `PI_` alias. Then omp
 * reads no bearer variable, so no child needs one: the file is the credential. With only
 * `PI_AUTH_BROKER_TOKEN_FILE` set, omp uses `OMP_AUTH_BROKER_TOKEN`, and a child omp does too.
 */
function namesAuthBrokerCredentialFile(env: Record<string, string | undefined>): boolean {
	return env.OMP_AUTH_BROKER_TOKEN_FILE !== undefined;
}

/**
 * Removes `names` from the environment of the process itself (`environ`), which `process.env` and
 * `Bun.env` do not reach: native code builds a child's environment from it (the shell `Shell.run`
 * uses and the terminal `PtySession` opens copy it when they start), and the overlay omp gives such a
 * child cannot remove a name from it. Bun 1.4.5, measured: deleting a name from `process.env` left
 * it in both children. Best effort, like `setProcessName`: where `bun:ffi` or the C library is
 * missing, the environment stays as it is.
 *
 * Other threads may read the environment meanwhile. glibc's `unsetenv` (2.39) takes the
 * environment lock, frees nothing and reallocates nothing: it moves the later entries of the array
 * back over a removed one. So a `getenv` in another thread reads no freed memory; while the entries
 * move it can miss one. Where the name is absent it writes nothing, so a thread that loads this
 * module after another removed the names changes nothing.
 */
function unsetProcessEnvironment(names: readonly string[]): void {
	try {
		const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof BunFfi;
		if (process.platform === "win32") {
			const kernel32 = dlopen("kernel32.dll", {
				SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
			});
			try {
				// A null value deletes the variable.
				for (const name of names)
					kernel32.symbols.SetEnvironmentVariableW(ptr(Buffer.from(`${name}\0`, "utf16le")), null);
			} finally {
				kernel32.close();
			}
			return;
		}
		// Darwin: dyld resolves libSystem from the shared cache. Linux: glibc first, then the generic soname.
		const candidates =
			process.platform === "darwin" ? ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
		for (const candidate of candidates) {
			try {
				const libc = dlopen(candidate, { unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 } });
				try {
					for (const name of names) libc.symbols.unsetenv(ptr(Buffer.from(`${name}\0`, "utf8")));
				} finally {
					libc.close();
				}
				return;
			} catch {
				// This soname is not on this system; try the next.
			}
		}
	} catch {
		// No `bun:ffi` or no kernel32: the environment stays as it is.
	}
}

/** Filters process env for child shells without launch-cwd dotenv values. */
export function filterChildShellEnv(
	env: Record<string, string | undefined>,
	cwd: string = getProjectDir(),
): Record<string, string> {
	return filterChildShellEnvInternal(env, cwd);
}

/** Return every value defined by `cwd`'s dotenv files, plus environment values that came from them. */
export function getDotenvEnvValues(
	cwd: string = getProjectDir(),
	env: Record<string, string | undefined> = process.env,
): string[] {
	const values = new Set<string>();
	filterChildShellEnvInternal(env, cwd, value => values.add(value));
	return [...values];
}

/**
 * Parses a complete .env file with the runtime's dotenv grammar, then retains
 * only shell-identifier names and spawn-safe values before mirroring valid
 * `OMP_` variables to their `PI_` aliases.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
	const result: Record<string, string> = {};
	try {
		const parsed = parseEnv(fs.readFileSync(filePath, "utf-8"));
		for (const key in parsed) {
			const value = parsed[key];
			if (value !== undefined && isValidEnvName(key) && isSafeEnvValue(value)) result[key] = value;
		}
	} catch {
		// File doesn't exist or can't be read - return empty result
	}

	// OMP_ overrides PI_
	for (const k in result) {
		if (k.startsWith("OMP_")) {
			result[`PI_${k.slice(4)}`] = result[k];
		}
	}

	return result;
}

// Eagerly parse the user's $HOME/.env, the config root's .env, the agent dir's .env and the
// current project's .env (from cwd). A test process reads neither of the first two: they are
// the developer's own (an auth broker and its token, provider keys, a telemetry collector) and
// would refill every name the test preload removed. Its agent dir and project are its own.
const readsHomeDotenv = !isBunTestRuntime();
const homeEnv = readsHomeDotenv ? parseEnvFile(path.join(os.homedir(), ".env")) : {};
const piEnv = readsHomeDotenv ? parseEnvFile(path.join(getConfigRootDir(), ".env")) : {};
const agentEnv = parseEnvFile(path.join(getAgentDir(), ".env"));
const projectEnv = parseEnvFile(path.join(getProjectDir(), ".env"));

for (const key of Object.keys(Bun.env)) {
	const value = Bun.env[key];
	if (!isSafeEnvName(key) || isMacosMallocStackLoggingEnvName(key) || value === undefined || !isSafeEnvValue(value)) {
		delete Bun.env[key];
	}
}

/**
 * `OTEL_*` values from OMP's own (non-project) dotenv files: the agent dir,
 * config root, and home `.env`. Those files configure OMP's exporter (endpoint,
 * auth headers, GenAI content capture), so the values are kept here instead of
 * in `Bun.env`/`process.env`: no child process or in-process extension
 * inherits them. Read through {@link $otelEnv}; {@link withOmpOtelEnv} exposes
 * them to the OpenTelemetry SDK for the synchronous span of its construction.
 *
 * Keys are folded with {@link foldOtelEnvName}.
 */
const ompOtelEnvFileValues = new Map<string, string>();

/**
 * Environment names compare case-insensitively on Windows, so a file that spells
 * `otel_exporter_otlp_headers` configures the same variable as the upper-case
 * name; match and key them folded there, exactly on POSIX (names are
 * case-sensitive).
 */
function foldOtelEnvName(name: string, platform: NodeJS.Platform): string {
	return platform === "win32" ? name.toUpperCase() : name;
}

/**
 * @internal Loader seam, exported for tests only. Claims an `OTEL_*` entry from one of OMP's own dotenv files: the value is
 * kept in a private map, never in the process environment. Returns `false` for
 * any other name, which the caller handles as usual.
 *
 * Precedence matches the process-environment loader: a non-empty live value
 * (shell export, project `.env`) wins, and an earlier non-empty file value wins
 * over a later file.
 *
 * @param platform - Name-folding semantics; injectable for tests.
 */
export function claimOmpOtelEnvFileEntry(
	name: string,
	value: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const key = foldOtelEnvName(name, platform);
	if (!key.startsWith("OTEL_")) return false;
	if (!Bun.env[name] && !ompOtelEnvFileValues.get(key)) ompOtelEnvFileValues.set(key, value);
	return true;
}

/**
 * `OTEL_*` lookup for OMP's own telemetry: the live environment wins (a shell
 * export or project `.env`), then OMP's own `.env` files. Use this instead of
 * `process.env` for any `OTEL_*` setting OMP reads itself.
 */
export function $otelEnv(name: string): string | undefined {
	const live = Bun.env[name];
	if (live) return live;
	return ompOtelEnvFileValues.get(foldOtelEnvName(name, process.platform)) ?? live;
}

/**
 * Runs `fn` with OMP's `.env`-sourced `OTEL_*` values temporarily present in
 * `process.env` (only for names with no live value), then removes them again in
 * a `finally`. For code that reads the environment itself, such as the
 * OpenTelemetry SDK constructors.
 *
 * Synchronous only: awaiting inside would let other code, including child
 * process spawns, run while the values are set.
 */
export function withOmpOtelEnv<T>(fn: () => T): T {
	const previous = new Map<string, string | undefined>();
	for (const [name, value] of ompOtelEnvFileValues) {
		if (process.env[name]) continue;
		previous.set(name, process.env[name]);
		process.env[name] = value;
	}
	try {
		return fn();
	} finally {
		for (const [name, prior] of previous) {
			if (prior === undefined) delete process.env[name];
			else process.env[name] = prior;
		}
	}
}

// The natives directory is one answer per process, from the environment omp was started
// with (or the handoff its parent gave it): fix it before the `.env` files below can change a
// variable the rule reads, in every omp process, whichever module loads first.
getNativesDir();

for (const file of [projectEnv, agentEnv, piEnv, homeEnv]) {
	for (const key in file) {
		if (isMacosMallocStackLoggingEnvName(key) || isNativesDirEnvName(key)) continue;
		if (file !== projectEnv && claimOmpOtelEnvFileEntry(key, file[key])) continue;
		if (!Bun.env[key]) {
			Bun.env[key] = file[key];
			if (file === projectEnv) projectEnvNamesLoadedByOmp.add(key);
		}
	}
}

// After the merge, which may have named the file or set a bearer: while omp reads its auth-broker
// credential from a file, no bearer variable stays in its environment, whatever set it (the caller,
// or a dotenv file that filled a variable the caller cleared). omp then reads none, and every child
// starts without one: the children of `Bun.$`, `node:child_process` and an `env` built from
// `process.env`; the native shell and terminal, which copy the C environment; and a `Bun.spawn` or
// `Bun.spawnSync` call without `env`, which would pass Bun's copy of the environment the thread
// started with ({@link spawnDefaultEnv}), and now passes that copy without the bearers. Each name
// leaves the C environment too, though `process.env` lacks it: something may have deleted it there
// before. Where the copy holds no bearer, the spawn functions stay as Bun made them.
if (namesAuthBrokerCredentialFile(Bun.env)) {
	for (const name of AUTH_BROKER_BEARER_ENV_NAMES) {
		delete Bun.env[name];
		delete process.env[name];
	}
	unsetProcessEnvironment(AUTH_BROKER_BEARER_ENV_NAMES);
	if (AUTH_BROKER_BEARER_ENV_NAMES.some(name => spawnDefaultEnv[name] !== undefined)) {
		const env = { ...spawnDefaultEnv };
		for (const name of AUTH_BROKER_BEARER_ENV_NAMES) delete env[name];
		fillSpawnDefaultEnv(Object.freeze(env));
	}
}

// Directory-affecting keys (XDG_*_HOME, and in default mode PI_CODING_AGENT_DIR)
// may have just arrived from the profile/agent `.env` applied above. The dirs
// resolver cached its paths at module load — before this file ran — so rebuild
// it now from the updated env. `getAgentDir()` already located the `.env` from
// the profile name + home, so this re-reads only the directory vars.
refreshDirsFromEnv();

/**
 * Intentional re-export of Bun.env.
 *
 * All users should import this env module (import { $env } from "@oh-my-pi/pi-utils")
 * before using environment variables. This ensures that .env files have been loaded and
 * overrides (project, home) have been applied, so $env always reflects the correct values.
 */
export const $env: Record<string, string> = Bun.env as Record<string, string>;

/**
 * Resolve the first environment variable value from the given keys.
 * @param keys - The keys to resolve.
 * @returns The first environment variable value, or undefined if no value is found.
 */
export function $pickenv(...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = Bun.env[key]?.trim();
		if (value) {
			return value;
		}
	}
	return undefined;
}

/**
 * Read an environment variable by its EXACT, case-sensitive name.
 *
 * `process.env` / `Bun.env` lookups are case-insensitive on Windows (Node backs
 * them with `uv_os_getenv`, Bun with a `CaseInsensitiveASCIIStringArrayHashMap`),
 * so a lowercase literal like `public` silently resolves to a differently-cased
 * system variable — Windows ships `PUBLIC=C:\Users\Public`. Enumerated keys are
 * the only signal that preserves the real casing, so this trusts the lookup only
 * when a key with identical casing is actually present. On POSIX (case-sensitive
 * env) it is equivalent to a direct lookup.
 *
 * Use this instead of `process.env[name] ?? literal` wherever `name` may be a
 * user-supplied literal (e.g. a stored API key) rather than a genuine env-var
 * reference — otherwise the literal gets hijacked by a same-named system var.
 *
 * @param name - Environment variable name to look up.
 * @param env - Environment source; defaults to `process.env`.
 */
export function $envExact(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
	const value = env[name];
	if (value === undefined) return undefined;
	// Enumeration preserves real key casing on Windows, unlike the getter; the
	// value is trusted only when an exact-case entry actually exists.
	for (const key in env) {
		if (key === name) return value;
	}
	return undefined;
}

/**
 * Parses a positive decimal integer from `$env[name]`.
 * Empty, invalid, NaN, zero, or negative values return `defaultValue`.
 */
export function $envpos(name: string, defaultValue: number): number {
	const raw = $env[name];
	if (!raw) return defaultValue;
	const parsed = Number.parseInt(raw, 10);
	if (Number.isNaN(parsed) || parsed <= 0) return defaultValue;
	return parsed;
}

let terminalHeadless = isBunTestRuntime();

/**
 * True when real-terminal side effects must be suppressed: stdout escape/frame
 * writes, stdin raw-mode + resume, CSI/OSC capability probes, SIGWINCH, window
 * title changes, and emergency restore. Defaults to {@link isBunTestRuntime} so
 * `bun test` launched inside a real TTY never paints the TUI, leaks probe
 * queries, or hijacks the developer's stdin; production runtimes stay
 * interactive.
 *
 * Terminal-contract tests that must exercise the real I/O path opt out with
 * `setTerminalHeadless(false)` and restore it afterwards.
 */
export function isTerminalHeadless(): boolean {
	return terminalHeadless;
}

/**
 * Override the {@link isTerminalHeadless} default and return the previous value
 * so callers can restore exact prior state (`const prev = setTerminalHeadless(false); … setTerminalHeadless(prev);`).
 */
export function setTerminalHeadless(headless: boolean): boolean {
	const previous = terminalHeadless;
	terminalHeadless = headless;
	return previous;
}

let interactiveHost = false;

/**
 * True when this process runs an interactive coding-agent host — the only
 * context where the operator can browse the Agent Hub and focus a live
 * subagent's session (`SessionFocusController`), so a subagent's session title
 * can become operator-visible. Off by default (print/RPC/ACP/eval/SDK/`bun
 * test` never render a focusable session tree); the interactive entrypoint
 * flips it on with {@link setInteractiveHost}.
 */
export function isInteractiveHost(): boolean {
	return interactiveHost;
}

/**
 * Set the interactive-host flag and return the previous value so callers can
 * restore exact prior state. See {@link isInteractiveHost}.
 */
export function setInteractiveHost(interactive: boolean): boolean {
	const previous = interactiveHost;
	interactiveHost = interactive;
	return previous;
}

/**
 * SQLite `busy_timeout` for the session-critical databases (agent.db,
 * history.db, stats.db).
 *
 * Interactive hosts tolerate a longer synchronous wait on lock contention
 * (SQLITE_BUSY during WAL recovery/checkpoint — see oh-my-pi#2421): the
 * operator sees a brief freeze and the statement eventually completes.
 * Headless hosts (print/RPC/ACP/eval/SDK) run a protocol on the same thread —
 * a multi-second synchronous busy-wait freezes their event loop and stalls
 * every in-flight frame with no liveness signal, so they use a short timeout
 * and rely on the existing asynchronous open/retry paths to recover from
 * contention instead of blocking.
 */
export function getDbBusyTimeoutMs(): number {
	return isInteractiveHost() ? 5000 : 1000;
}

/**
 * True when this code is running inside a `bun build --compile` standalone
 * binary. Detects via the embedded virtual-filesystem path markers
 * (`$bunfs`, `~BUN`, or its URL-encoded form `%7EBUN`) in `import.meta.url`,
 * which Bun rewrites for every module bundled into the executable. The
 * `PI_COMPILED` env var (set by the build script's `--define`) is checked
 * first for cheap fast-path detection.
 */
export function isCompiledBinary(): boolean {
	if (process.env.PI_COMPILED || Bun.env.PI_COMPILED) return true;
	const url = import.meta.url;
	return url.includes("$bunfs") || url.includes("~BUN") || url.includes("%7EBUN");
}

const TRUTHY: Dict<boolean> = {
	"1": true,
	Y: true,
	y: true,
	TRUE: true,
	true: true,
	YES: true,
	yes: true,
	ON: true,
	on: true,
};
/** Parse a boolean-ish env value ("1", "yes", "on", …); `def` when unset/empty. */
export function parseFlag(value: string | undefined, def = false): boolean {
	if (!value) return def;
	return TRUTHY[value] === true;
}

export function $flag(name: string, def: boolean = false): boolean {
	return parseFlag($env[name], def);
}
