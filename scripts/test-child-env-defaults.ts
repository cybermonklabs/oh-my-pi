/**
 * The environment a child of a test gets when the call that starts it names none. Installed in
 * the test's realm by `scripts/test-preload.ts`, and in each Worker's realm by
 * `scripts/test-worker-preload.ts`, which every Worker a test starts preloads.
 *
 * `Bun.spawn` and `Bun.spawnSync` without `env` pass the environment Bun started with, and
 * `Bun.which` without `PATH` searches its PATH. Nothing changes that environment: it still holds
 * every name the preload removed. So these calls in this realm take `defaultChildEnv` instead.
 *
 * A Worker is a realm of its own. Bun starts a `Worker` whose call passes no options at all from
 * that same environment, passing on an assignment to `process.env` but never a deletion: each
 * name the preload removed would be back in the Worker's `process.env` and `Bun.env`, and in every
 * child the Worker spawns. Given any options, Bun starts it from this realm's `process.env` as it
 * is then, as Node does for `node:worker_threads`. So every Worker, from `Worker` or from
 * `node:worker_threads`, is started with options, which preload `scripts/test-worker-preload.ts`:
 * that installs these defaults in the Worker's realm too, for its own children and Workers.
 */
import { createRequire } from "node:module";
import * as path from "node:path";
// Types only. The module's exports object, whose `Worker` is replaced below, comes from `require`.
import type * as WorkerThreads from "node:worker_threads";

interface EnvOption {
	env?: Record<string, string | undefined>;
}

const WORKER_PRELOAD = path.join(import.meta.dir, "test-worker-preload.ts");

/**
 * `options`, or options where the call passed none, with the Worker preload first. `preload` is
 * Bun's; Node's `WorkerOptions` type has none, so it is read through a cast.
 */
function withWorkerPreload<T extends object>(options: T | undefined): T {
	const given = (options as { preload?: string | string[] } | undefined)?.preload;
	const preload = given === undefined ? [] : [given].flat();
	return { ...options, preload: [WORKER_PRELOAD, ...preload] } as T;
}

export function installChildEnvDefaults(defaultChildEnv: Record<string, string | undefined>): void {
	const withDefaultChildEnv = <T extends EnvOption>(options: T): T =>
		options.env === undefined ? { ...options, env: defaultChildEnv } : options;
	const spawn = Bun.spawn;
	const spawnSync = Bun.spawnSync;
	const which = Bun.which;
	// One implementation cannot restate Bun's overloads, so each wrapper is cast to the type of
	// the function it forwards to: it fills in an omitted `env` (or `PATH`) and passes everything
	// else as is.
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

	const BunWorker = globalThis.Worker;
	globalThis.Worker = class Worker extends BunWorker {
		constructor(url: string | URL, options?: WorkerOptions) {
			super(url, withWorkerPreload(options));
		}
	};
	// A test file's `import { Worker } from "node:worker_threads"` runs after this and reads the
	// module's exports then, so it gets this class.
	const threads: typeof WorkerThreads = createRequire(import.meta.url)("node:worker_threads");
	const NodeWorker = threads.Worker;
	threads.Worker = class Worker extends NodeWorker {
		constructor(filename: string | URL, options?: WorkerThreads.WorkerOptions) {
			super(filename, withWorkerPreload(options));
		}
	};
}
