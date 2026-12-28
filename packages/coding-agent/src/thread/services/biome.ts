/**
 * Biome bridge between the main thread and subagent workers.
 *
 * `lsp/clients/biome-scheduler.ts` runs one native Biome scan at a time with
 * module state, and each worker loads its own copy of that module. A worker
 * therefore runs every Biome lint through main's scheduler: one native scan
 * runs per process, and requests coalesce and supersede across threads. A
 * worker also runs every Biome format on main, because a worker thread's exit
 * kill does not run when another thread ends the process. A worker that exits
 * closes its link, which aborts the signals main imported from it; its
 * requests are then cancelled on main, which reaps their native trees as for
 * any cancelled request.
 *
 * Main owns each native run that goes, at its spawn, to a worker's request (the
 * earliest request still waiting on the scan) until its tree's exit is
 * confirmed, and {@link routedBiomeRuns} lists it until then. A run that goes to
 * a main-thread request stays that client's, which lists it, also when a
 * worker's request shares it; main lists it as a worker's run too from when the
 * worker's caller stops waiting. A routed request whose
 * caller stopped waiting before the run's exit was confirmed, including one
 * that left a run that went on for other requests, answers with the run's
 * report: the worker's client lists the run, and its adapter keeps its lease,
 * until main confirms the exit.
 */
import {
	BiomeClient,
	type BiomeRoute,
	type BiomeRouteCleanup,
	type BiomeRouteClient,
	setBiomeRoute,
} from "../../lsp/clients/biome-client";
import {
	BiomeCleanupError,
	BiomeLeftRunError,
	BiomeRunOwner,
	type BiomeRunState,
} from "../../lsp/clients/biome-process";
import type { ThreadService } from "../services";

/** Boot globals of {@link biomeThreadService}: main's route for the worker's Biome clients. */
export type BiomeServiceGlobals = BiomeRoute;

function isBiomeGlobals(value: unknown): value is BiomeServiceGlobals {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "lint") === "function" &&
		typeof Reflect.get(value, "format") === "function"
	);
}

/**
 * Owns, on main, every native run that goes to a worker's request at its spawn until its tree's exit is confirmed, and
 * lists a run that went to a main-thread request from when a worker's caller leaves it.
 */
const routedRuns = new BiomeRunOwner();

/**
 * The native runs main holds for workers' requests whose trees' exit is not confirmed, with where each stands: each run
 * that went to a worker's request at its spawn, and each run a worker's caller stopped waiting for before its exit was
 * confirmed.
 */
export function routedBiomeRuns(): { pid: number; state: BiomeRunState }[] {
	return routedRuns.runs.map(run => ({ pid: run.pid, state: run.state }));
}

/**
 * `outcome` of a worker's request, or, when its caller stopped waiting before the exit of the native run it was on
 * was confirmed, that run's report. The run may be one that went to another client's request at its spawn, which that
 * client owns; main lists it as routed too until its exit is confirmed.
 */
async function routed<T>(outcome: () => Promise<T>): Promise<T | BiomeRouteCleanup> {
	try {
		return await outcome();
	} catch (error) {
		if (!(error instanceof BiomeCleanupError || error instanceof BiomeLeftRunError)) throw error;
		routedRuns.add(error.run);
		return { cleanup: error.run.report(), message: error.message };
	}
}

/** Runs each worker's Biome lints on main's process-wide scheduler, and its formats on main. */
export const biomeThreadService: ThreadService = {
	name: "biome",

	globals(): BiomeServiceGlobals {
		// The worker's signal carries its client's lifetime, so these clients need no disposal; `routedRuns` owns
		// their native runs.
		const client = ({ command, args, cwd, limits }: BiomeRouteClient) =>
			new BiomeClient({ command, args }, cwd, limits, routedRuns);
		return {
			lint: (worker, filePath, signal, budgetMs) =>
				routed(async () => ({ diagnostics: await client(worker).lint(filePath, signal, budgetMs) })),
			format: (worker, filePath, content, signal) =>
				routed(async () => ({ content: await client(worker).format(filePath, content, signal) })),
		};
	},

	boot(globals: unknown): void {
		if (!isBiomeGlobals(globals)) throw new Error("biome service: boot globals lack the Biome route");
		setBiomeRoute(globals);
	},
};
