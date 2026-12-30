/**
 * The environment a test process starts with, shared by `scripts/test-preload.ts` (every
 * `bun test` process), `scripts/ci-test-ts.ts` (the children it starts) and
 * `scripts/run-rs-task.ts` (cargo's tests, which no preload reaches).
 *
 * The product reads its configuration, the terminal it runs in and other tools' locations
 * from the environment. A developer's shell, terminal or omp launcher sets many of those
 * names (an omp config overlay, `CLAUDE_CONFIG_DIR`, `TMUX`, an SSH session, an auth broker
 * and its token), so a suite that passes in CI read the developer's machine and failed, or
 * called their services, when they ran it. A test process therefore starts without every
 * name the product reads, except those in {@link KEEP}, with omp directories and git and jj
 * configuration of its own ({@link createTestEnv}), and with this Bun as `bun` and the real `git`
 * and `jj` first on PATH ({@link createTestPath}). A test that needs one of these names sets its
 * own value; a runner that picks the Chrome the tests launch names it in
 * {@link TEST_CHROME_CONTROL}. A child a test runs as production starts without the machine's
 * names too, but with neither the marker nor the test's omp directories, and in a home of its own
 * ({@link createProductionChildEnv}).
 *
 * The names come from `scripts/test-env-census.ts` (`test-env-names.json`), plus
 * {@link MACHINE_ENV_PREFIXES} and {@link UNSEEN} for the reads the census cannot see.
 */
import { afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import censusByFile from "./test-env-names.json" with { type: "json" };

/** Every name the census found, from its file-by-file record. */
const CENSUS_NAMES: ReadonlySet<string> = new Set(Object.values(censusByFile).flat());

/**
 * Whole namespaces: omp's own settings (`PI_*`, `OMP_*`; the Python eval prelude and
 * names built at run time read some the census cannot see), mnemopi's settings, the
 * OpenTelemetry exporters that would send a test's spans to the developer's collector, and
 * git's and jj's settings (an omp session's `GIT_CONFIG_COUNT` include, `GIT_EDITOR`,
 * `JJ_CONFIG`), which {@link createTestEnv} replaces with configuration of its own.
 */
const MACHINE_ENV_PREFIXES = ["PI_", "OMP_", "MNEMOPI_", "OTEL_", "GIT_", "JJ_"];

/** Names the census cannot see, each with what reads it. */
const UNSEEN: Record<string, string> = {
	CONDA_DEFAULT_ENV: "an active conda environment, passed to the Python kernel by name (eval/py/runtime.ts)",
	EMAIL: "git's committer address when its configuration names none",
	COLUMNS: "the terminal's width for the shell and its column and ls (crates/shell, crates/builtins)",
	LINES: "the terminal's height for the shell and its column (crates/shell, crates/builtins)",
};

/** Names a test process keeps, each with why it needs the developer's own value. */
const KEEP: Record<string, string> = {
	HOME: "Bun reads it once at startup (os.homedir() ignores later changes); tests that need a home build one",
	PATH: "how a test finds the tools it runs",
	PWD: "the directory the run started in",
	SHELL: "the shell a test's child starts",
	LANG: "the locale every child runs in",
	LC_ALL: "the locale every child runs in",
	TEMP: "the temporary directory (Windows)",
	TMP: "the temporary directory (Windows)",
	APPDATA: "where Windows programs keep their data; a child cannot run without it",
	LOCALAPPDATA: "where Windows programs keep their data; a child cannot run without it",
	USERPROFILE: "the Windows home directory, as HOME",
	SYSTEMROOT: "the Windows directory; a child cannot run without it",
	COMSPEC: "the Windows command interpreter",
	PSMODULEPATH: "where PowerShell finds its modules",
	SCOOP: "where Scoop installs the tools on PATH (Windows)",
	GIT_INSTALL_ROOT: "where Git for Windows is installed",
	DEVELOPER_DIR: "the Xcode toolchain (macOS)",
	LD_LIBRARY_PATH: "where the dynamic linker finds native libraries",
	MISE_DATA_DIR: "where the version-manager shims on PATH find their tools",
	NODE_ENV: "the runtime's test signal",
	BUN_ENV: "the runtime's test signal",
	BUN_BE_BUN: "Bun's own re-exec marker",
	OMP_FORCE_RUST_TASKS: "the test runner's own control (scripts/run-rs-task.ts)",
	PI_PYTHON_INTEGRATION: "the opt-in of the integration tests that spawn a real Python (docs/python-repl.md)",
	OMP_APPLEFM_SWIFTC: "the Swift compiler pi-natives' build.rs builds the macOS bridge with; test:rs builds first",
	OMP_APPLEFM_MODULE_CACHE: "the Swift module cache pi-natives' build.rs builds the macOS bridge with",
	APPVEYOR: "the CI system the run is on",
	BUILDKITE: "the CI system the run is on",
	CIRCLECI: "the CI system the run is on",
	GITEA_ACTIONS: "the CI system the run is on",
	GITHUB_ACTIONS: "the CI system the run is on",
	GITLAB_CI: "the CI system the run is on",
	TRAVIS: "the CI system the run is on",
};

/** The test runner's own controls: the test-runtime marker and the knobs a test reads. */
const KEEP_PREFIXES = ["PI_TEST_", "OMP_TEST_"];

/** Whether a test process starts without `name`. */
export function isMachineEnvName(name: string): boolean {
	if (name in KEEP || KEEP_PREFIXES.some(prefix => name.startsWith(prefix))) return false;
	return CENSUS_NAMES.has(name) || name in UNSEEN || MACHINE_ENV_PREFIXES.some(prefix => name.startsWith(prefix));
}

/**
 * The runner's control for the Chrome a test launches. `PUPPETEER_EXECUTABLE_PATH`, which
 * launch.ts takes before any Chrome it finds, is a name the product reads, so a test process
 * starts without it: a value a runner exports under that name reaches no test. Without one, a
 * test on Linux launches the first system Chrome it finds (a CI runner's preinstalled
 * google-chrome), else the build under `~/.omp/puppeteer`, downloaded on first use. A runner that
 * installs the Chrome for Testing build the tree pins (`.github/sami-checks/chrome.ts`) names it
 * here instead, and each test process gets it as `PUPPETEER_EXECUTABLE_PATH`
 * ({@link testChromeEnv}).
 */
export const TEST_CHROME_CONTROL = "OMP_TEST_PUPPETEER_EXECUTABLE_PATH";

/**
 * The Chrome names a test process starts with: none when {@link TEST_CHROME_CONTROL} is unset or
 * blank in `base`, else the absolute path of the file it names, under that name and as
 * `PUPPETEER_EXECUTABLE_PATH`. A relative path is resolved here, against the directory the runner
 * started in, because `scripts/ci-test-ts.ts` starts each package's tests in that package's
 * directory, where the preload reads the control again. It throws when the path names no
 * executable file: the Chromium-gated cases skip when their Chrome cannot start
 * (`packages/coding-agent/test/tools/chromium-probe.ts`), so a wrong path would pass a run that
 * launched no browser. It checks the path only; a file there that cannot start Chrome still
 * leaves those cases to skip.
 */
export function testChromeEnv(base: Record<string, string | undefined>): Record<string, string> {
	const named = base[TEST_CHROME_CONTROL];
	if (named === undefined || named.trim() === "") return {};
	const file = path.resolve(named);
	let executable = false;
	try {
		fs.accessSync(file, fs.constants.X_OK);
		executable = fs.statSync(file).isFile();
	} catch {}
	if (!executable) throw new Error(`${TEST_CHROME_CONTROL} names ${named}, which is not an executable file`);
	return { [TEST_CHROME_CONTROL]: file, PUPPETEER_EXECUTABLE_PATH: file };
}

/** The names {@link createTestEnv} sets. */
export const TEST_ENV_NAMES = [
	"OMP_CONFIG_ROOT",
	"OMP_DOWNLOAD_ROOT",
	"PI_CODING_AGENT_DIR",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_NOSYSTEM",
	"JJ_CONFIG",
] as const;

/**
 * The omp directories and the git and jj configuration a test process starts with. omp roots
 * its state at the home directory (`~/.omp`, and mnemopi's `~/.hermes`), which a test cannot
 * move: Bun fixes `os.homedir()` when it starts, and a temporary HOME loses the
 * version-manager shims on PATH. So every process gets an empty config root of its own
 * (`OMP_CONFIG_ROOT`), removed when it exits, with the agent directory inside it; mnemopi puts
 * its data and blobs in the root's `mnemopi` directory itself (`stateDir` in
 * packages/mnemopi/src/config.ts). The one thing it shares is `~/.omp` as `OMP_DOWNLOAD_ROOT`:
 * the downloads whose bytes their version fixes (the Chromium build, the native addon and its
 * grammars, the embedding and tiny models), which cannot change what a test sees and cost minutes
 * to fetch again.
 *
 * git and jj read the home's configuration too: a developer's identity, commit signing with
 * their key, hooks and default branch, none of which CI has. In the root, git's global
 * configuration names no identity and only moves its global ignore and attributes files off
 * `~/.config/git` (`GIT_CONFIG_GLOBAL` moves the configuration files alone), the system file is
 * not read, and jj's user configuration is empty, so a test that commits names its own author,
 * as it must in CI. A test that sets its own `GIT_CONFIG_*` or `JJ_CONFIG` for a child keeps
 * it; one that gives a child a home whose git or jj configuration it wants read removes
 * `GIT_CONFIG_GLOBAL` or `JJ_CONFIG` from that child.
 */
export function createTestEnv(): Record<(typeof TEST_ENV_NAMES)[number], string> {
	sweepDeadOwnersTempDirs();
	const root = makeOwnedTempDir("root");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	// Git reads backslashes in a value as escapes; forward slashes name the same Windows path.
	const gitDir = path.join(root, "git").split(path.sep).join("/");
	const gitConfig = path.join(root, "gitconfig");
	fs.writeFileSync(gitConfig, `[core]\n\texcludesFile = ${gitDir}/ignore\n\tattributesFile = ${gitDir}/attributes\n`);
	const jjConfig = path.join(root, "jj-config.toml");
	fs.writeFileSync(jjConfig, "");
	return {
		OMP_CONFIG_ROOT: root,
		// `CONFIG_DIR_NAME` in @oh-my-pi/pi-utils/dirs, which this file cannot import: its module
		// state would be fixed from the developer's environment before the preload clears it.
		OMP_DOWNLOAD_ROOT: path.join(os.homedir(), ".omp"),
		PI_CODING_AGENT_DIR: agentDir,
		GIT_CONFIG_GLOBAL: gitConfig,
		GIT_CONFIG_NOSYSTEM: "1",
		JJ_CONFIG: jjConfig,
	};
}

/** The tools a test runs from PATH whose wrappers read the developer's machine. */
const WRAPPED_TOOLS = ["git", "jj"] as const;

/** The names Bun answers to, with the arguments that make Bun each one: `bunx` is `bun x`. */
const BUN_NAMES: Record<string, readonly string[]> = { bun: [], bunx: ["x"] };

/** The name `env` gives PATH: Windows names it `Path`, and a plain object's keys keep that case. */
function pathKey(env: Record<string, unknown>): string {
	return Object.keys(env).find(name => name.toUpperCase() === "PATH") ?? "PATH";
}

/**
 * The PATH a test process starts with: `searchPath` with one directory of its own first when it
 * needs one. That directory holds this Bun (`process.execPath`) as `bun` and `bunx` when the
 * first of each on `searchPath` is not this Bun, so a child that runs `bun` by name (an RPC
 * child's `bun <cli>`) runs this one, never a version manager's shim, which fails in a home of a
 * test's own ("No version is set for shim: bun"). It also holds the real one of each of `tools`
 * ({@link WRAPPED_TOOLS} unless given) whose first copy on `searchPath` is a wrapper
 * ({@link planTestPath}); on Windows Git for Windows' own `cmd` directory can go first instead.
 * Each is linked alone, and Bun's own directory is not put on PATH, so every other name resolves
 * as on `searchPath`: the tools beside Bun (Homebrew's, `/usr/local/bin`'s, the global binaries in
 * `~/.bun/bin`) keep their place. A PATH this returned comes back unchanged, since its first
 * `bun` is this Bun and its first tools are the real ones.
 */
export function createTestPath(searchPath: string, tools: readonly string[] = WRAPPED_TOOLS): string {
	const probe: PathProbe = {
		find: (directory, tool) => Bun.which(tool, { PATH: directory }),
		realpath: file => fs.realpathSync(file),
		list: directory => fs.readdirSync(directory),
		ask: (wrapper, tool) => askWrapper(wrapper, tool, searchPath),
	};
	const first: string[] = [];
	let links: string | undefined;
	const linksDirectory = (): string => {
		if (links === undefined) {
			links = makeOwnedTempDir("bin");
			first.unshift(links);
		}
		return links;
	};
	const thisBun = fs.realpathSync(process.execPath);
	for (const [name, args] of Object.entries(BUN_NAMES)) {
		const found = Bun.which(name, { PATH: searchPath });
		// A launcher this wrote for an earlier PATH is this Bun too (Windows).
		const isThisBun =
			found !== null &&
			(/\.cmd$/i.test(found)
				? fs.readFileSync(found, "utf8") === windowsLauncher(process.execPath, args)
				: fs.realpathSync(found) === thisBun);
		if (isThisBun) continue;
		if (process.platform === "win32") {
			fs.writeFileSync(path.join(linksDirectory(), `${name}.cmd`), windowsLauncher(process.execPath, args));
		} else {
			fs.symlinkSync(process.execPath, path.join(linksDirectory(), name));
		}
	}
	for (const tool of tools) {
		const plan = planTestPath(searchPath, process.platform, probe, tool);
		if (plan === undefined) continue;
		if (plan.kind === "directory") {
			first.push(plan.directory);
			continue;
		}
		if (plan.kind === "link") fs.symlinkSync(plan.file, path.join(linksDirectory(), tool));
		else fs.writeFileSync(path.join(linksDirectory(), `${tool}.cmd`), windowsLauncher(plan.file));
	}
	return [...first, searchPath].filter(Boolean).join(path.delimiter);
}

/** What {@link createTestPath} puts first on PATH for one tool. */
export type TestPathPlan =
	/** The real `git`'s own directory, which holds nothing but git's programs (Windows). */
	| { kind: "directory"; directory: string }
	/** A new directory holding a link named for the tool to its real file (POSIX). */
	| { kind: "link"; file: string }
	/** A new directory holding `<tool>.cmd`, which runs the real file with its arguments (Windows). */
	| { kind: "launcher"; file: string };

/** The file system as {@link planTestPath} reads it, so a test can decide for any platform. */
export interface PathProbe {
	/** The `tool` a lookup in `directory` alone finds (on Windows, by `PATHEXT`), or null. */
	find(directory: string, tool: string): string | null;
	/** `file` with every link resolved. */
	realpath(file: string): string;
	/** The names in `directory`. */
	list(directory: string): string[];
	/**
	 * The file the wrapper `wrapper` runs for `tool`, as the tool itself says when the wrapper runs
	 * with this process's environment, whose home the wrapper reads; null when the tool cannot say
	 * ({@link SELF_REPORT}) or the wrapper fails.
	 */
	ask(wrapper: string, tool: string): string | null;
}

/** How a tool says which file it runs from: node and Python print their own executable. */
const SELF_REPORT: Record<string, readonly string[]> = {
	node: ["-p", "process.execPath"],
	python3: ["-c", "import sys; print(sys.executable)"],
	python: ["-c", "import sys; print(sys.executable)"],
};

/** How long a wrapper has to say which file it runs. */
const ASK_TIMEOUT_MS = 3_000;

/** Each wrapper's answer, by wrapper, tool and PATH: a process asks each wrapper once. */
const wrapperAnswers = new Map<string, string | null>();

/**
 * {@link PathProbe.ask} on this system: runs `wrapper` with {@link SELF_REPORT}'s arguments for
 * `tool`, this process's environment and `searchPath` as PATH, and takes the file it prints when
 * that file exists. A wrapper that fails (a shim with no version selected) has no such tool to
 * give; one that does not answer within {@link ASK_TIMEOUT_MS} is no answer either, and is named
 * on stderr, since the child then runs that wrapper.
 */
function askWrapper(wrapper: string, tool: string, searchPath: string): string | null {
	const args = SELF_REPORT[tool];
	if (args === undefined) return null;
	const key = [wrapper, tool, searchPath].join("\0");
	if (wrapperAnswers.has(key)) return wrapperAnswers.get(key) ?? null;
	const env = { ...process.env, [pathKey(process.env)]: searchPath };
	const child = Bun.spawnSync([wrapper, ...args], { env, stdout: "pipe", stderr: "ignore", timeout: ASK_TIMEOUT_MS });
	if (child.exitCode === null) {
		process.stderr.write(
			`scripts/test-env.ts: ${wrapper} did not say which ${tool} it runs within ${ASK_TIMEOUT_MS / 1000} s\n`,
		);
	}
	const file = child.exitCode === 0 ? child.stdout.toString().trim() : "";
	const answer = file !== "" && fs.existsSync(file) ? file : null;
	wrapperAnswers.set(key, answer);
	return answer;
}

/** git's own programs, as Git for Windows installs them in its `cmd` directory. */
const WINDOWS_GIT_PROGRAM = /^(?:git|gitk|git-gui)(?:\.(?:exe|com|cmd|bat))?$/i;

/**
 * Decides what {@link createTestPath} puts first on `searchPath` for `tool` on `platform`. The
 * first `tool` on PATH is a wrapper when it is in a directory named `shims` or its real path is
 * in one: a dotfiles shim (one scans every git commit for terms it decrypts with the
 * developer's key; the jj one finds the real jj through the home), or mise's, asdf's or Scoop's,
 * which choose a version from the home's config. Each reads the developer's machine, and each
 * failed once a test gave the tool a home of its own (`HOME: dir`). The real one is the first
 * past the wrappers. When none follows them (a login PATH that holds mise's shims but not its
 * installs), a tool that can say which file it runs (node, Python) is asked through the first wrapper
 * ({@link PathProbe.ask}). On POSIX the real one goes first as a link. On Windows, where a link
 * needs a privilege, git's own directory goes first when that holds only git's programs (Git for
 * Windows' `cmd`), else a `<tool>.cmd` launcher. Undefined when the first `tool` is not a
 * wrapper, or when no real one follows the wrappers and none is found by asking.
 */
export function planTestPath(
	searchPath: string,
	platform: NodeJS.Platform,
	probe: PathProbe,
	tool = "git",
): TestPathPlan | undefined {
	const paths = platform === "win32" ? path.win32 : path.posix;
	const isShims = (directory: string) =>
		platform === "win32"
			? paths.basename(directory).toLowerCase() === "shims"
			: paths.basename(directory) === "shims";
	const isWrapper = (file: string) => isShims(paths.dirname(file)) || isShims(paths.dirname(probe.realpath(file)));
	const plan = (file: string): TestPathPlan => {
		if (platform !== "win32") return { kind: "link", file };
		const directory = paths.dirname(file);
		return tool === "git" && probe.list(directory).every(name => WINDOWS_GIT_PROGRAM.test(name))
			? { kind: "directory", directory }
			: { kind: "launcher", file };
	};
	let wrapper: string | undefined;
	for (const entry of searchPath.split(paths.delimiter)) {
		if (!entry) continue;
		const file = probe.find(entry, tool);
		if (file === null) continue;
		if (isWrapper(file)) {
			wrapper ??= file;
			continue;
		}
		return wrapper === undefined ? undefined : plan(file);
	}
	const answer = wrapper === undefined ? null : probe.ask(wrapper, tool);
	return answer === null || isWrapper(answer) ? undefined : plan(answer);
}

/**
 * A `<tool>.cmd` that runs `file` with `args` and then the arguments it was given, and exits with
 * its status. `cmd` passes the arguments on as `%*` writes them; a `%` in the path is doubled, as
 * a batch file reads `%%` as one, and a `file` that is itself a batch file is run with `call`,
 * which returns.
 */
export function windowsLauncher(file: string, args: readonly string[] = []): string {
	const quoted = `"${file.replaceAll("%", "%%")}"`;
	const run = /\.(?:cmd|bat)$/i.test(file) ? `call ${quoted}` : quoted;
	return `@${[run, ...args].join(" ")} %*\r\n@exit /b %ERRORLEVEL%\r\n`;
}

/**
 * The environment a child starts with that no preload sets up: cargo's tests under
 * `scripts/run-rs-task.ts test:rs`, and the `bun test` processes `scripts/ci-test-ts.ts` starts
 * (their preload applies the same again, and changes nothing more). `base` without the machine's
 * names, with this Bun as `bun` and the real `git` and `jj` first on PATH ({@link createTestPath}),
 * the omp directories and git and jj configuration of {@link createTestEnv}, the Chrome the runner
 * names ({@link testChromeEnv}), and the test-runtime marker.
 */
export function createTestChildEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {};
	for (const [name, value] of Object.entries(base)) {
		if (!isMachineEnvName(name)) env[name] = value;
	}
	const name = pathKey(env);
	return {
		...env,
		[name]: createTestPath(env[name] ?? ""),
		...createTestEnv(),
		...testChromeEnv(base),
		PI_TEST_RUNTIME: "1",
	};
}

/** The tools a production child runs from PATH: those a test process runs, node and Python. */
const PRODUCTION_CHILD_TOOLS = [...WRAPPED_TOOLS, "node", "python3", "python"] as const;

/**
 * The environment of a child a test starts as production, as a user would run it: an omp CLI,
 * fixture or `--eval` probe that must not count as a test child (`isBunTestRuntime`). It is
 * `base` (the test's own environment, unless a site passes less) without the machine's names
 * ({@link isMachineEnvName}), which takes the test process's own omp directories and git and jj
 * configuration too, and without the test-runtime marker `PI_TEST_RUNTIME`. A site that needs
 * one of those, or any other name, sets it on the result. It is the child's whole environment,
 * as `Bun.spawn` and `node:child_process` take `env`; a native `PtySession` or `Shell` lays `env`
 * over this process's own environment, which an overlay cannot take a name out of, so a site
 * that starts one sets `PI_TEST_RUNTIME: "0"` on the result.
 *
 * HOME (and USERPROFILE on Windows) is a new empty directory of the child's own, removed when the
 * scope that made it ends: the test, or the `describe` block ({@link removeWhenScopeEnds}).
 * Called from a `beforeAll` hook it is removed right after the hook, before the first test, so a
 * site makes it in the test or the `describe` body. As production, omp loads `~/.env`,
 * `~/.omp/.env` and `~/.omp/agent/.env` (`packages/utils/src/env.ts`), and writes its logs and
 * state under `~/.omp`: with the developer's HOME it would take their auth broker and token,
 * provider keys and collector, and leave its logs in their home, none of which a clean machine
 * has. A shell started with it reads no `~/.bash_profile` or `~/.bashrc` of theirs, and Python
 * none of their user site-packages. A test process keeps the developer's HOME
 * ({@link createTestEnv}) because it cannot change its own: Bun fixed `os.homedir()` when it
 * started, before the preload ran, and a marked test process reads none of those files. A child
 * reads HOME when it starts, so it can have its own.
 *
 * What the preload keeps HOME for, the version-manager shims on PATH that find their tool through
 * the home, this keeps through PATH, as a test process's own PATH does ({@link createTestPath}):
 * this Bun is `bun`, and the real `git`, `jj`, `node` and Python go before their wrappers. omp finds
 * node on PATH (`dap/config.ts` resolves it, and `mcp/transports/stdio.ts` runs it by name), so a
 * real node on the child's PATH covers those uses. Each is the first past the wrappers (where a
 * version manager's activation puts it: mise's installs directory after its shims), or, where none
 * follows them (a login PATH with mise's shims alone), the file the first wrapper says it runs
 * (`node -p process.execPath`, Python's `sys.executable`), asked with this process's environment,
 * whose home the wrapper reads. With no such tool on PATH at all, the child has none, as on a
 * machine without it.
 */
export function createProductionChildEnv(
	base: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(base)) {
		if (value !== undefined && name !== "PI_TEST_RUNTIME" && !isMachineEnvName(name)) env[name] = value;
	}
	const home = makeOwnedTempDir("home");
	env.HOME = home;
	if (process.platform === "win32") env.USERPROFILE = home;
	const name = pathKey(env);
	env[name] = createTestPath(env[name] ?? "", PRODUCTION_CHILD_TOOLS);
	return env;
}

/**
 * The kernel and pid namespace this process runs in, as 12 hex digits: a pid names one process only
 * within them. The kernel is its boot id, which it draws at random as it boots, so the digits differ
 * between machines that share a temp dir and between a machine's boots. Undefined where either
 * cannot be read, as on macOS and Windows. Short, because tests bind Unix sockets below these
 * directories, and the path of one holds 107 bytes.
 */
const OWNER_KERNEL = (() => {
	if (process.platform !== "linux") return undefined;
	try {
		const namespace = fs.readlinkSync("/proc/self/ns/pid");
		const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
		return new Bun.CryptoHasher("sha256").update(`${namespace} ${bootId}`).digest("hex").slice(0, 12);
	} catch {
		return undefined;
	}
})();

/** A name {@link makeOwnedTempDir} gives where {@link OWNER_KERNEL} is known: its pid, then its kernel. */
const OWNED_TEMP_DIR = /^omp-test-(?:root|bin|home)-(\d+)-([0-9a-f]{12})-[A-Za-z0-9]{6}$/;

/**
 * A new directory `omp-test-<kind>-<pid>-<kernel>-XXXXXX` in the temp dir (`omp-test-<kind>-XXXXXX`
 * without an {@link OWNER_KERNEL}), removed when the scope that made it ends
 * ({@link removeWhenScopeEnds}). Its name holds its owner from the moment it exists, so a later run
 * can tell what a dead process left from what a live one uses ({@link sweepDeadOwnersTempDirs}).
 */
function makeOwnedTempDir(kind: "root" | "bin" | "home"): string {
	const owner = OWNER_KERNEL === undefined ? "" : `${process.pid}-${OWNER_KERNEL}-`;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `omp-test-${kind}-${owner}`));
	removeWhenScopeEnds(dir);
	return dir;
}

/** Whether process `pid` exists. Only "no such process" counts as gone; any other answer, as alive. */
function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Those of the temp dir's entries `names` that a live process still uses: the environment or the
 * arguments it started with name the entry, or its working directory is in it. A child has them in
 * its environment, as HOME, the config root or the first entry of PATH, and can outlive the owner:
 * when `scripts/ci-test-ts.ts` is killed, the `bun test` it started runs on. A person's shell shows
 * in its working directory, and their pager or editor in its arguments.
 *
 * Linux shows every account a process's arguments, but refuses its environment and working directory
 * when the process is another account's or forbids inspection, as ssh-agent does. Such a process
 * keeps a directory only when its arguments name it, and is passed over otherwise, even if it uses
 * one: counted as a user of every directory, one ssh-agent would stop the sweep for as long as it runs.
 * Command lines are normally readable by all accounts (`hidepid=0`). `hidepid=1` can block reads;
 * `hidepid=2` can also hide `/proc/<pid>` directories from this account (proc(5)).
 * The sweep may remove a temp directory if it cannot see that a live process uses it.
 */
function namesInUse(names: readonly string[]): Set<string> {
	const used = new Set<string>();
	for (const pid of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(pid)) continue;
		// Each on its own: a refused one says nothing about the others.
		for (const read of [
			() => fs.readlinkSync(`/proc/${pid}/cwd`),
			() => fs.readFileSync(`/proc/${pid}/environ`, "utf8"),
			() => fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"),
		]) {
			let use: string;
			try {
				use = read();
			} catch {
				continue;
			}
			for (const name of names) if (use.includes(name)) used.add(name);
		}
	}
	return used;
}

/**
 * Removes the directories {@link makeOwnedTempDir} made for processes that ended before they could
 * remove them (SIGKILL, a crash, SIGTERM, Ctrl-C). One goes only when all of this holds: its name is
 * exactly such a name, of this kernel and pid namespace; its pid names no process now (one that a
 * new process has taken since keeps it until that one ends); no live process is seen to use it
 * ({@link namesInUse}); and it is a directory, not a link, of this account. A directory that cannot
 * be examined or removed stays, and never stops the run that is starting.
 *
 * The preload listens to no signal, which would remove the directories at once: a listener runs only
 * when the test yields, so a test in an endless loop would no longer end on SIGTERM or Ctrl-C.
 */
function sweepDeadOwnersTempDirs(): void {
	if (OWNER_KERNEL === undefined) return;
	try {
		const tmp = os.tmpdir();
		const dead = fs.readdirSync(tmp).filter(name => {
			const owner = OWNED_TEMP_DIR.exec(name);
			return owner !== null && owner[2] === OWNER_KERNEL && !isProcessAlive(Number(owner[1]));
		});
		if (dead.length === 0) return;
		const used = namesInUse(dead);
		for (const name of dead) {
			if (used.has(name)) continue;
			const dir = path.join(tmp, name);
			try {
				const stat = fs.lstatSync(dir);
				if (stat.isDirectory() && stat.uid === process.getuid?.()) fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// Another run removed it first, or something in it cannot be removed.
			}
		}
	} catch {
		// The temp dir or /proc cannot be listed, so nothing shows what is unused.
	}
}

/** The directories made in this module whose scope has not ended yet. */
const pendingDirs = new Set<string>();

function removePendingDirs(): void {
	for (const dir of pendingDirs) removeTempDir(dir);
}

/**
 * Removes `dir`. One that cannot be removed (a test left a directory in it that nobody may write)
 * stays, named on stderr: a run's result is its tests' alone.
 */
function removeTempDir(dir: string): void {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch (error) {
		process.stderr.write(`scripts/test-env.ts: could not remove ${dir}: ${error}\n`);
	}
}

/**
 * Removes `dir` when the scope that calls this ends. In the test runner that is the scope of the
 * `afterAll` it registers (Bun 1.4.4, measured): from inside a test, that test, so the directory
 * is gone at the next test; from a `describe` body, that block; from a preload or a test file's
 * top level, the whole run (with `--parallel`, the test file), whatever the file is named or
 * `NODE_ENV` says; from a `beforeAll` hook, the hook itself, so the directory is gone before the
 * first test. The hook has no time limit (0): a removal slower than Bun's 5 s would fail the run.
 *
 * The process's `exit` event removes what is left when the process ends first: `process.exit` in a
 * test emits it, and so does the end of a process outside the runner, as a `bun --preload … -e`
 * child, where `afterAll` refuses with "outside of the test runner" (any other error is thrown). A
 * run that ends normally emits none.
 */
function removeWhenScopeEnds(dir: string): void {
	pendingDirs.add(dir);
	if (!process.listeners("exit").includes(removePendingDirs)) process.on("exit", removePendingDirs);
	try {
		afterAll(() => {
			pendingDirs.delete(dir);
			if (pendingDirs.size === 0) process.off("exit", removePendingDirs);
			removeTempDir(dir);
		}, 0);
	} catch (error) {
		if (!(error instanceof Error && error.message.includes("outside of the test runner"))) throw error;
	}
}
