/**
 * Preloaded by every `bun test` in this repository, in the test's realm and in every Worker of it.
 * Each directory a test run starts in names it in its own bunfig.toml, because Bun reads only the
 * bunfig.toml of that directory; each Worker gets it from the `Worker` constructors this file
 * replaces.
 *
 * It marks every process a test spawns as a test child (`PI_TEST_RUNTIME=1`, which
 * `isBunTestRuntime()` in @oh-my-pi/pi-utils reads). A test file's own process is recognised
 * by its entrypoint, but a child such as an omp CLI has a production entrypoint. Unmarked, it
 * uses the auth broker and the telemetry collector that the developer's shell names, with the
 * developer's token. ci-test-ts.ts starts `bun test` with the marker already set, so every
 * child inherits it; a direct `bun test` has no such launcher, so this sets it instead.
 *
 * It also starts the process without the developer's machine: every environment name the
 * product reads that a developer's shell, terminal or omp launcher sets is removed, and omp's
 * config root (`OMP_CONFIG_ROOT`), with the agent directory and mnemopi's state in it, is an
 * empty directory of this process's own; only the version-fixed downloads stay in the
 * developer's `~/.omp` (`OMP_DOWNLOAD_ROOT`). git and jj read configuration of the root's own
 * instead of the home's (no identity, no signing). A directory of the process's own goes first
 * on PATH when it needs one, holding the Bun the process runs on as `bun` when the first `bun` on
 * PATH is another (a version manager's shim, which fails in a home of a test's own), and the real
 * `git` when the first `git` on PATH is a wrapper (a dotfiles or version-manager shim). Every
 * other tool resolves as before. `scripts/test-env.ts` says which names, which wrappers and why.
 * A marked process does not read the home `.env` or `~/.omp/.env` either
 * (`packages/utils/src/env.ts`), which would put those names back. A test that needs one of
 * them sets its own value; a test that gives a child a home of its own and wants omp to use
 * that home's `.omp` removes `OMP_CONFIG_ROOT` and `OMP_DOWNLOAD_ROOT` from the child.
 *
 * Nor does the test process hold the `.env` files of the directory `bun test` starts in, which at
 * the repository's root is the developer's own. Every bunfig.toml in this repository says
 * `[env] file = false`, so Bun loads no `.env`, `.env.local` or `.env.<mode>` of its own in any
 * command started in that directory, the coordinating process of a `--parallel` run included: the
 * values never enter a test process, a worker process's environment at launch, or any child.
 * The repository's own launches of a test or a runner pass `--no-env-file` as well. A file a
 * developer names with `--env-file` is loaded, as asked, and stays. omp reads no project `.env` in
 * this process or in a thread of it, no `.env` of the developer's home or config root in either,
 * and the agent directory's only where the test environment named that directory
 * (`packages/utils/src/env.ts`). A child a test starts in a directory of its own
 * (`createTestChildDir`) reads none either; docs/environment-variables.md has the rule.
 *
 * A child takes its environment from one of three places, all filled from the environment
 * the process was started with, so the removal, the omp directories and the marker go into
 * each:
 * - The environment of the process itself (`environ`). Native code builds a child's from it:
 *   the shell `Shell.run` uses and the terminal `PtySession` opens copy it when they start.
 *   Writing `process.env` leaves it untouched, so this calls the C library
 *   (`scripts/process-environment.ts`). It belongs to the process, so a Worker's native children
 *   get it too.
 * - `process.env`, which reaches the children of `node:child_process` and `Bun.$`, any call
 *   that passes `env: { ...process.env }`, and a `node:worker_threads` Worker's own `process.env`.
 * - The environment Bun started with, which a `Bun.spawn` or `Bun.spawnSync` call without
 *   `env` passes, whose PATH a `Bun.which` call without `PATH` searches, and which a `Worker`
 *   with no options at all starts with; nothing can change it, and a Worker's realm uses it too,
 *   whatever environment the Worker was given. For those calls the default becomes the environment
 *   this file leaves, in the test's realm and in each Worker's, where this file runs again and
 *   reads that environment from the worker environment data the test's realm set. A Worker without
 *   `env` gets `process.env` as it is when it is made, a name the test set included, and this file
 *   runs in its realm before any preload the maker named, so that preload finds the realm's
 *   defaults already in place.
 * A call that builds its `env` from nothing, or that removes the marker to run a child as
 * production, still decides for itself, and must keep the developer's broker variables,
 * `OTEL_*` collector and home directory from that child: `createProductionChildEnv` in
 * `scripts/test-env.ts` builds that environment.
 */
import type * as WorkerThreads from "node:worker_threads";
import { BUN_TEST_RUNNER_DATA_KEY, isBunTestRunner } from "@oh-my-pi/pi-utils/test-runtime";
import { setProcessEnvironment } from "./process-environment";

// `require`, not an `import`: Bun binds a named ESM import of a built-in module to the module's
// export when the first module that imports it loads, and every later import shares that binding.
// An `import` here would bind it before the replacement below, so a test's
// `import { Worker } from "node:worker_threads"` would get the original. Measured on Bun 1.4.5: with
// this `require`, a named import, a namespace import and the default export all get the
// replacement, in the test's realm and in a Worker's.
const workerThreads = require("node:worker_threads") as typeof WorkerThreads;

/** Where this file is, for the Worker option that runs it in a Worker's realm. */
const PRELOAD_URL = import.meta.url;

/** Whether a Worker's `preload` entry names this file, as a URL or as a path. */
function isThisFile(entry: string): boolean {
	if (entry === PRELOAD_URL || entry === import.meta.path) return true;
	return entry.startsWith("file:") && Bun.fileURLToPath(entry) === import.meta.path;
}

/** The worker environment data that holds the environment a child of a test process starts with. */
const CHILD_ENV_KEY = "@oh-my-pi/test-child-env";

interface ChildOptions {
	env?: Record<string, string | undefined>;
}

/** The options of either `Worker`: Bun's and `node:worker_threads`'s take `SHARE_ENV` as an `env` too. */
interface WorkerRealmOptions {
	env?: Record<string, string | undefined> | typeof WorkerThreads.SHARE_ENV;
	preload?: string | string[];
}

/**
 * Gives the calls of this realm that start a child, and the Workers it makes, the environment of a
 * test process (`childEnv`) in place of the environment Bun started with, and runs this file in
 * each Worker's realm, which gives that realm the same.
 */
function installTestRealm(childEnv: Record<string, string | undefined>): void {
	const withChildEnv = <T extends ChildOptions>(options: T): T =>
		options.env === undefined ? { ...options, env: childEnv } : options;
	const spawn = Bun.spawn;
	const spawnSync = Bun.spawnSync;
	const which = Bun.which;
	// One implementation cannot restate Bun's overloads, so each wrapper is cast to the type of
	// the function it forwards to: it fills in an omitted `env` (or `PATH`) and passes everything
	// else as is.
	Object.assign(Bun, {
		spawn: ((command: string[] | (ChildOptions & { cmd: string[] }), options?: ChildOptions) =>
			Array.isArray(command)
				? spawn(command, withChildEnv(options ?? {}))
				: spawn(withChildEnv(command))) as unknown as typeof Bun.spawn,
		spawnSync: ((command: string[] | (ChildOptions & { cmd: string[] }), options?: ChildOptions) =>
			Array.isArray(command)
				? spawnSync(command, withChildEnv(options ?? {}))
				: spawnSync(withChildEnv(command))) as unknown as typeof Bun.spawnSync,
		which: ((command: string, options?: { PATH?: string; cwd?: string }) =>
			which(
				command,
				options?.PATH === undefined ? { ...options, PATH: childEnv.PATH } : options,
			)) as typeof Bun.which,
	});

	// A Worker made with no options at all starts with the environment Bun started with, as a
	// `Bun.spawn` without `env` does: the developer's names and the `.env` values this file removed
	// are back in it. A Worker made with options and no `env` gets `process.env` as it is then, as a
	// `node:worker_threads` Worker does. Each now gets `process.env` as it is then, names a test set
	// included, and runs this file before any preload its maker names, so that a caller's preload
	// already finds this realm's defaults and its own children and Workers get them in turn. A
	// caller that names an `env` still decides what the Worker's `process.env` holds.
	const withTestRealm = <T extends WorkerRealmOptions>(options: T): T => {
		const named = options.preload === undefined ? [] : [options.preload].flat();
		return {
			...options,
			env: options.env ?? { ...process.env },
			preload: [PRELOAD_URL, ...named.filter(entry => !isThisFile(String(entry)))],
		} as T;
	};
	const BunWorker = globalThis.Worker;
	globalThis.Worker = class TestWorker extends BunWorker {
		constructor(specifier: string | URL, options?: WorkerOptions) {
			super(specifier, withTestRealm({ ...options }));
		}
	};
	const NodeWorker = workerThreads.Worker;
	type NodeWorkerOptions = ConstructorParameters<typeof NodeWorker>[1] & WorkerRealmOptions;
	Object.assign(workerThreads, {
		Worker: class TestNodeWorker extends NodeWorker {
			constructor(specifier: string | URL, options?: NodeWorkerOptions) {
				super(specifier, withTestRealm({ ...options }));
			}
		},
	});
}

if (workerThreads.isMainThread) {
	// `require`, so that a Worker's realm, which runs this file too, loads none of it.
	const { createTestChildEnv } = require("./test-env") as typeof import("./test-env");

	// The environment every test process starts with (scripts/test-env.ts): the machine's names
	// removed, omp directories and git and jj configuration of its own, this Bun as `bun` and the
	// real git first on PATH, and the test-runtime marker. Each change goes into the C environment
	// and `process.env`.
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

	// The process Bun's test runner runs, for the threads of it (`isBunTestRunnerThread()`); a Bun
	// program that names this file as its own preload is none.
	if (isBunTestRunner()) workerThreads.setEnvironmentData(BUN_TEST_RUNNER_DATA_KEY, true);
	// Taken before any test runs: the environment Bun started with, as this file left it.
	const defaultChildEnv: Record<string, string | undefined> = { ...process.env };
	workerThreads.setEnvironmentData(CHILD_ENV_KEY, defaultChildEnv);
	installTestRealm(defaultChildEnv);
} else {
	// A Worker's realm. The environment of the process and the worker environment data are the test
	// process's already; `process.env` is what the Worker's maker gave it.
	const childEnv = workerThreads.getEnvironmentData(CHILD_ENV_KEY) as Record<string, string | undefined> | undefined;
	installTestRealm(childEnv ?? { ...process.env });
}
