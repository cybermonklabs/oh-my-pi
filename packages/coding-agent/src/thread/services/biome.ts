/**
 * Biome bridge between the main thread and subagent workers.
 *
 * `lsp/clients/biome-scheduler.ts` runs one native Biome scan at a time with
 * module state, and each worker loads its own copy of that module. A worker
 * therefore runs every Biome lint through main's scheduler: one native scan
 * runs per process, and requests coalesce and supersede across threads. A
 * worker also runs every Biome format on main, because a worker thread's exit
 * kill does not run when another thread ends the process. Each format runs in
 * the worker's environment, which it carries; a lint runs in main's, as every
 * lint on main does. A worker that exits closes its link, which aborts the
 * signals main imported from it; its requests are then cancelled on main,
 * which reaps their native trees as for any cancelled request.
 *
 * Main owns each native run that goes, at its spawn, to a worker's request (the
 * earliest request still waiting on the scan) until its tree's exit is
 * confirmed, and {@link routedBiomeRuns} lists it until then. A run that goes to
 * a main-thread request stays that client's, which lists it, also when a
 * worker's request shares it; main lists it as a worker's run too from when the
 * worker's caller stops waiting. A routed request whose caller stops waiting
 * before the exit of the run it is on is confirmed, including a run that goes
 * on for other requests, answers at once with the run's report: the worker's
 * client lists the run, and its adapter keeps its lease, until main confirms
 * the exit.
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
import { cancellationReason } from "../../lsp/clients/biome-scheduler";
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

const LEFT = Symbol("left");

/**
 * `outcome` of a worker's request, whose client's runs `runs` owns, or the report of the native run the request is on
 * when its caller stops waiting (`signal`) before that run's exit is confirmed: the request's own run, or the run of
 * its scan that another client's request took at its spawn. The report goes as soon as the caller stops waiting, with
 * `cancelled` as the failure, so the worker lists the run from then; a request that fails later because its caller left
 * such a run reports it then. Main lists the run as routed too until its exit is confirmed.
 */
async function routed<T>(
	runs: BiomeRunOwner,
	signal: AbortSignal,
	cancelled: (signal: AbortSignal) => string,
	outcome: () => Promise<T>,
): Promise<T | BiomeRouteCleanup> {
	const request = outcome();
	const { promise: left, resolve: leave } = Promise.withResolvers<typeof LEFT>();
	const onAbort = () => leave(LEFT);
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	try {
		const first = await Promise.race([request, left]);
		if (first !== LEFT) return first;
		// The request's own run, else the run of its scan that another client's request took at its spawn.
		const [going] = [...runs.runs, ...runs.observed];
		if (!going) return await request;
		void request.catch(() => {});
		routedRuns.add(going);
		return { cleanup: going.report(), message: cancelled(signal) };
	} catch (error) {
		if (!(error instanceof BiomeCleanupError || error instanceof BiomeLeftRunError)) throw error;
		routedRuns.add(error.run);
		return { cleanup: error.run.report(), message: error.message };
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/** Runs each worker's Biome lints on main's process-wide scheduler, and its formats on main. */
export const biomeThreadService: ThreadService = {
	name: "biome",

	globals(): BiomeServiceGlobals {
		// The worker's signal carries its client's lifetime, so these clients need no disposal. Each request's client
		// has its own owner, which `routedRuns` takes each run from too; a format's runs take the worker's environment,
		// as they would have had it there.
		const request = <T>(
			{ command, args, cwd, limits, env }: BiomeRouteClient,
			signal: AbortSignal,
			cancelled: (signal: AbortSignal) => string,
			outcome: (client: BiomeClient) => Promise<T>,
		) => {
			const runs = new BiomeRunOwner(routedRuns);
			const client = new BiomeClient({ command, args }, cwd, limits, runs, env);
			return routed(runs, signal, cancelled, () => outcome(client));
		};
		return {
			lint: (worker, filePath, signal, budgetMs) =>
				request(
					worker,
					signal,
					signal => cancellationReason(signal).message,
					async client => ({
						diagnostics: await client.lint(filePath, signal, budgetMs),
					}),
				),
			format: (worker, filePath, content, signal, start) =>
				request(
					worker,
					signal,
					// As a cancelled format fails with the abort's reason.
					signal => (signal.reason instanceof Error ? signal.reason.message : String(signal.reason)),
					client => client.formatOutcome(filePath, content, signal, start),
				),
		};
	},

	boot(globals: unknown): void {
		if (!isBiomeGlobals(globals)) throw new Error("biome service: boot globals lack the Biome route");
		setBiomeRoute(globals);
	},
};
