import type { Agent } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { formatDuration, logger, prompt } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../async";
import { heldShellProcesses } from "../exec/bash-executor";
import { shellJobController } from "../exec/shell-job-controller";
import {
	killLeftoverProcesses,
	type LeftoverListing,
	listLeftoverProcesses,
	runsInFlight,
	sessionMintedAtRun,
	sessionRunEdgeCount,
} from "../exec/session-processes";
import { listRegisteredServicePids } from "../launch/services";
import leftoverProcessesPrompt from "../prompts/system/leftover-processes.md" with { type: "text" };
import type { ToolSession } from "../tools";
import { canManageServices } from "../o2ctl/services";
import type { SessionManager } from "./session-manager";

/** How long a service listing may hold up a yield or a dispose. */
const SERVICE_LIST_TIMEOUT_MS = 5_000;

/** Capabilities the leftover-process tracker borrows from its owning session. */
export interface LeftoverProcessHost {
	agent: Agent;
	sessionManager: SessionManager;
	agentKind(): "main" | "sub";
	asyncJobManager(): AsyncJobManagerApi | undefined;
	ownerId(): string | undefined;
	/** Tool session the bash tool runs under; undefined when the session has none (no services). */
	toolSession(): ToolSession | undefined;
}

/**
 * Processes the session's bash calls left running (`cmd &`, `(cmd &)`, `nohup cmd &`) that this
 * omp process owns: its own, and those of an omp that ran the session and is gone. A reminder
 * when the main agent yields, and cleanup at session end. Only interactive hosts scan; another
 * live omp holding the same session id never touches the first host's processes.
 */
export class LeftoverProcessTracker {
	readonly #host: LeftoverProcessHost;
	/** `pid:startedAt` of leftovers a reminder already listed. */
	readonly #reported = new Set<string>();
	/**
	 * Per session id, the run-edge count ({@link sessionRunEdgeCount}) at which a listing read as
	 * "nothing of this session can exist": it saw no process of the session at all (none tagged with
	 * its id, by any omp, none held by its shells), no job ran, and no session run was in flight at
	 * its start or its end, with no run started or ended across it. Undefined after any other
	 * listing, or a failed one.
	 */
	readonly #quietAtRun = new Map<string, number | undefined>();

	constructor(host: LeftoverProcessHost) {
		this.#host = host;
	}

	/**
	 * Appends a reminder listing leftovers not reported before. Main agent only.
	 * Returns whether one was appended (the caller schedules the continuation).
	 *
	 * The listing reads every process's environment, a second or more on a host with tens of
	 * thousands of processes. A yield skips it while no job runs, no session run is in flight, and
	 * no run has started or ended since a point at which nothing of the session existed: a listing
	 * of the same session that read as quiet, or this process minting the session id. A listing
	 * reads as quiet only if no run was in flight as it started, and it is stored against the run
	 * count read before it, so a run that starts while it reads the process table leaves the next
	 * yield listing. A process excluded from a listing (a running job's child, the child of another
	 * omp that still holds the session) still counts as seen, so the next yield lists again and
	 * finds it once it is a leftover.
	 */
	async remind(): Promise<boolean> {
		const toolSession = this.#host.toolSession();
		if (toolSession?.backgroundLifecycle !== "interactive" || this.#host.agentKind() !== "main") return false;
		const sessionId = this.#host.sessionManager.getSessionId();
		const runs = sessionRunEdgeCount();
		const busy = (): boolean =>
			runsInFlight() > 0 || (this.#host.asyncJobManager()?.getAllJobs() ?? []).some(job => job.status === "running");
		const busyBefore = busy();
		const quietSince = this.#quietAtRun.has(sessionId)
			? this.#quietAtRun.get(sessionId)
			: sessionMintedAtRun(sessionId);
		if (!busyBefore && quietSince === runs) return false;
		const listing = await this.#list(sessionId);
		// The count is the one read before the listing, so a run that started while it read the process
		// table leaves the next yield listing, as does one that starts after it.
		const quiet = listing !== undefined && !listing.sawSessionProcess && !busyBefore;
		this.#quietAtRun.set(sessionId, quiet ? runs : undefined);
		if (!listing) return false;
		// A running job's daemons can escape its tree (Chrome's double-forked crashpad handler is
		// reparented to init), so whatever started since the oldest running job began waits until
		// the jobs end: still alive then, it is reported on a later yield.
		const settledBefore = Math.min(...this.#runningJobs().map(job => job.startTime));
		const fresh = listing.roots.filter(
			proc => proc.startedAt <= settledBefore && !this.#reported.has(`${proc.pid}:${proc.startedAt}`),
		);
		if (fresh.length === 0) return false;
		for (const proc of fresh) this.#reported.add(`${proc.pid}:${proc.startedAt}`);
		const jobIds = new Map<number, string>();
		for (const job of this.#host.asyncJobManager()?.getAllJobs() ?? []) {
			for (const pid of job.process?.pids() ?? []) jobIds.set(pid, job.id);
		}
		const now = Date.now();
		const text = prompt.render(leftoverProcessesPrompt, {
			count: fresh.length,
			plural: fresh.length !== 1,
			processes: fresh.map(proc => ({
				pid: proc.pid,
				jobId: jobIds.get(proc.pid),
				kind: proc.kind,
				age: formatDuration(Math.max(0, now - proc.startedAt)),
				command: proc.command,
			})),
			servicesEnabled: canManageServices(toolSession),
		});
		logger.debug("Leftover processes: sending reminder", { pids: fresh.map(proc => proc.pid) });
		const message: Message = {
			role: "developer",
			content: [{ type: "text", text }],
			attribution: "agent",
			timestamp: now,
		};
		this.#host.agent.appendMessage(message);
		this.#host.sessionManager.appendMessage(message);
		return true;
	}

	/**
	 * Session end: SIGKILLs the remaining unmanaged families, including `nohup`. Runs before
	 * `releaseShellSessions` hands the session's shells off, while their held pids still count.
	 */
	async reap(sessionId = this.#host.sessionManager.getSessionId()): Promise<void> {
		if (this.#host.toolSession()?.backgroundLifecycle !== "interactive") return;
		this.#reported.clear();
		const manager = this.#host.asyncJobManager();
		if (manager && sessionId === this.#host.sessionManager.getSessionId()) {
			await shellJobController(manager).terminate({ ownerId: this.#host.ownerId() });
		}
		const listing = await this.#list(sessionId);
		if (!listing?.roots.length) return;
		try {
			const killed = killLeftoverProcesses(listing.roots);
			if (killed > 0) logger.debug("Leftover processes: reaped at session end", { killed });
		} catch (error) {
			logger.warn("Leftover processes: session-end reap failed", { error: String(error) });
		}
	}

	/** The listing; undefined when it cannot be taken (nothing is safe to act on). */
	async #list(sessionId: string): Promise<LeftoverListing | undefined> {
		try {
			return await this.#listRoots(sessionId);
		} catch (error) {
			// Both callers run at run or session end: a throw would skip `session_stop` and the passes after it.
			logger.warn("Leftover processes: process listing failed; leaving processes alone", { error: String(error) });
			return undefined;
		}
	}

	/** The listing; undefined when the service registry cannot be read. */
	async #listRoots(sessionId: string): Promise<LeftoverListing | undefined> {
		const listing = this.#listOutsideJobs(sessionId, []);
		if (listing.roots.length === 0) return listing;
		// A job the bash tool started and then registered as a service still carries the tag: only
		// consult the daemon when there is something to exclude it from.
		let servicePids: number[];
		try {
			servicePids = await listRegisteredServicePids(AbortSignal.timeout(SERVICE_LIST_TIMEOUT_MS));
		} catch (error) {
			logger.warn("Leftover processes: service list failed; leaving processes alone", { error: String(error) });
			return undefined;
		}
		return { ...this.#listOutsideJobs(sessionId, servicePids), sawSessionProcess: true };
	}

	/**
	 * Leftover roots outside `excludedPids` and the running jobs' processes. A running job keeps starting externals (a
	 * watcher loop's `sleep`), so its pids are read right before the scan and again once the process table is read,
	 * both before roots are chosen: one it started in between, or under a wrapper it started then, is left out too.
	 */
	#listOutsideJobs(sessionId: string, excludedPids: readonly number[]): LeftoverListing {
		return listLeftoverProcesses(
			sessionId,
			heldShellProcesses(sessionId),
			[...excludedPids, ...this.#runningJobPids()],
			() => this.#runningJobPids(),
		);
	}

	/** Live pids of the session's running async jobs (bash jobs, in their in-process shells). */
	#runningJobPids(): number[] {
		return this.#runningJobs().flatMap(job => job.process?.pids() ?? []);
	}

	/** The session's async jobs with a process still running, a cancelled one not yet settled included. */
	#runningJobs(): AsyncJob[] {
		return (this.#host.asyncJobManager()?.getAllJobs() ?? []).filter(
			job =>
				job.process !== undefined &&
				(job.status === "running" || (job.status === "cancelled" && job.endTime === undefined)),
		);
	}
}
