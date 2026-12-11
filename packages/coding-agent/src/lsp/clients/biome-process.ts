import { Process } from "@oh-my-pi/pi-natives";
import { ptree } from "@oh-my-pi/pi-utils";

/** The slot remains occupied until `exited`, even if a caller's budget ended. */
export class BiomeCleanupError extends Error {
	constructor(readonly exited: Promise<void>) {
		super("Biome diagnostics incomplete: native process tree cleanup is still pending");
	}
}

/** Run the CLI and join native descendants, not merely the npm wrapper. */
export async function runBiome(
	args: string[],
	cwd: string,
	command: string,
	signal?: AbortSignal,
): Promise<ptree.ExecResult> {
	signal?.throwIfAborted();
	const controller = new AbortController();
	using child = ptree.spawn([command, ...args], { cwd, detached: true, subreaper: true, signal: controller.signal });
	let initialRoot: Process | null = null;
	try {
		initialRoot = Process.fromPid(child.pid);
	} catch {
		// Re-checked on abort if process tree exit needs explicit observation.
	}
	let finished = false;
	let timer: NodeJS.Timeout | undefined;
	const { promise: overdue, resolve: markOverdue } = Promise.withResolvers<"overdue">();
	const observed: Process[] = [];
	let observationFailed = false;
	const abort = () => {
		if (finished) return;
		// Take stable handles before signalling: a wrapper can exit immediately
		// and leave its native child behind. Linux's supervisor also retains
		// children that detach/reparent during the termination sweep.
		try {
			const root = initialRoot ?? Process.fromPid(child.pid);
			if (root) {
				const seen = new Set<number>();
				const push = (handle: Process) => {
					if (seen.has(handle.pid)) return;
					seen.add(handle.pid);
					observed.push(handle);
				};
				push(root);
				for (let i = 0; i < observed.length; i++) {
					for (const descendant of observed[i]!.children()) push(descendant);
				}
			} else if (child.exitCode === null) {
				observationFailed = true;
			}
		} catch {
			observationFailed = true;
		}
		controller.abort(signal?.reason);
		// Diagnostic cancellation does not need the default polite grace.
		// Reuse ptree's escalation (and adopted-child sweep), rather than
		// implementing a second process-tree killer here.
		child.kill(undefined, -1);
		timer = setTimeout(() => markOverdue("overdue"), 4_500);
	};
	signal?.addEventListener("abort", abort, { once: true });
	const result = child.wait({ allowNonZero: true, allowAbort: true });
	const exited = result.then(async () => {
		const exits = await Promise.all(observed.map(handle => handle.waitForExit()));
		if (observationFailed || exits.some(done => !done)) {
			throw new Error("Biome native process tree exit could not be observed");
		}
	});
	// This promise is also handed to the scheduler on the exceptional cleanup
	// path. Observe its rejection even when the caller's deadline wins first.
	exited.catch(() => {});
	try {
		const outcome = await Promise.race([exited.then(() => "exited" as const), overdue]);
		if (outcome === "overdue") throw new BiomeCleanupError(exited);
		const report = await result;
		if (report.exitError?.aborted || signal?.aborted) {
			throw signal?.reason ?? report.exitError;
		}
		return report;
	} catch (error) {
		if (observationFailed) throw new BiomeCleanupError(exited);
		throw error;
	} finally {
		finished = true;
		signal?.removeEventListener("abort", abort);
		clearTimeout(timer);
	}
}
