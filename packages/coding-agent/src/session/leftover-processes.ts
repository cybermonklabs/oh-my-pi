import type { Agent } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { formatDuration, logger, prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { AsyncJobManagerApi } from "../async";
import { heldShellProcesses } from "../exec/bash-executor";
import { cfgBashReapBackground } from "../exec/settings";
import {
	killLeftoverProcesses,
	type LeftoverListing,
	listLeftoverProcesses,
	runsInFlight,
	sessionMintedAtRun,
	sessionRunEdgeCount,
} from "../exec/session-processes";
import { listServices } from "../launch/services";
import leftoverProcessesPrompt from "../prompts/system/leftover-processes.md" with { type: "text" };
import type { ToolSession } from "../tools";
import { cfgLaunchEnabled } from "../tools/settings";
import type { SessionManager } from "./session-manager";

/** How long a service listing may hold up a yield or a dispose. */
const SERVICE_LIST_TIMEOUT_MS = 5_000;

/** Capabilities the leftover-process tracker borrows from its owning session. */
export interface LeftoverProcessHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	agentKind(): "main" | "sub";
	asyncJobManager(): AsyncJobManagerApi | undefined;
	/** Tool session the bash tool runs under; undefined when the session has none (no services). */
	toolSession(): ToolSession | undefined;
}

/**
 * Processes the session's bash calls left running (`cmd &`, `(cmd &)`, `nohup cmd &`) that this
 * omp process owns: its own, and those of an omp that ran the session and is gone. A reminder
 * when the main agent yields, and the `&` ones killed at session end. Another live omp holding
 * the same session id (a render of a live session's copy, a second resume) never touches them.
 * Both gated on `bash.reapBackground` (forced off in non-interactive runs and `omp render`).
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
		if (this.#host.agentKind() !== "main" || !cfgBashReapBackground.get(this.#host.settings)) return false;
		const sessionId = this.#host.sessionManager.getSessionId();
		const runs = sessionRunEdgeCount();
		const busy = (): boolean =>
			runsInFlight() > 0 || (this.#host.asyncJobManager()?.getAllJobs() ?? []).some(job => job.status === "running");
		const busyBefore = busy();
		const quietSince = this.#quietAtRun.has(sessionId)
			? this.#quietAtRun.get(sessionId)
			: sessionMintedAtRun(sessionId);
		if (!busyBefore && quietSince === runs) return false;
		const listing = await this.#list();
		// The count is the one read before the listing, so a run that started while it read the process
		// table leaves the next yield listing, as does one that starts after it.
		const quiet = listing !== undefined && !listing.sawSessionProcess && !busyBefore;
		this.#quietAtRun.set(sessionId, quiet ? runs : undefined);
		if (!listing) return false;
		const fresh = listing.roots.filter(proc => !this.#reported.has(`${proc.pid}:${proc.startedAt}`));
		if (fresh.length === 0) return false;
		for (const proc of fresh) this.#reported.add(`${proc.pid}:${proc.startedAt}`);
		const now = Date.now();
		const text = prompt.render(leftoverProcessesPrompt, {
			count: fresh.length,
			plural: fresh.length !== 1,
			processes: fresh.map(proc => ({
				pid: proc.pid,
				kind: proc.kind,
				age: formatDuration(Math.max(0, now - proc.startedAt)),
				command: proc.command,
			})),
			hasAmpersand: fresh.some(proc => proc.kind === "&"),
			hasNohup: fresh.some(proc => proc.kind === "nohup"),
			servicesEnabled: cfgLaunchEnabled.get(this.#host.settings),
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
	 * Session end: SIGKILLs the `&` leftovers' families; `nohup`'d ones survive. Runs before
	 * `releaseShellSessions` hands the session's shells off, while their held pids still count.
	 */
	async reap(): Promise<void> {
		if (!cfgBashReapBackground.get(this.#host.settings)) return;
		const listing = await this.#list();
		if (!listing || listing.roots.length === 0) return;
		const killed = killLeftoverProcesses(listing.roots);
		if (killed > 0) logger.debug("Leftover processes: reaped at session end", { killed });
	}

	/** The listing; undefined when it cannot be taken (nothing is safe to act on). */
	async #list(): Promise<LeftoverListing | undefined> {
		try {
			return await this.#listRoots();
		} catch (error) {
			// Both callers run at run or session end: a throw would skip `session_stop` and the passes after it.
			logger.warn("Leftover processes: process listing failed; leaving processes alone", { error: String(error) });
			return undefined;
		}
	}

	/** The listing; undefined when the service registry cannot be read. */
	async #listRoots(): Promise<LeftoverListing | undefined> {
		const listing = this.#listOutsideJobs([]);
		if (listing.roots.length === 0) return listing;
		// Services started by the bash tool carry the tag too: only consult the daemon when
		// there is something to exclude them from.
		const toolSession = this.#host.toolSession();
		if (!toolSession) return listing;
		const servicePids: number[] = [];
		try {
			const units = await listServices(toolSession, AbortSignal.timeout(SERVICE_LIST_TIMEOUT_MS));
			for (const unit of units) servicePids.push(...unit.pids);
		} catch (error) {
			logger.warn("Leftover processes: service list failed; leaving processes alone", { error: String(error) });
			return undefined;
		}
		return { ...this.#listOutsideJobs(servicePids), sawSessionProcess: true };
	}

	/**
	 * Leftover roots outside `excludedPids` and the running jobs' processes. A running job keeps starting externals (a
	 * watcher loop's `sleep`), so its pids are read right before the scan and again once the process table is read,
	 * both before roots are chosen: one it started in between, or under a wrapper it started then, is left out too.
	 */
	#listOutsideJobs(excludedPids: readonly number[]): LeftoverListing {
		const sessionId = this.#host.sessionManager.getSessionId();
		return listLeftoverProcesses(
			sessionId,
			heldShellProcesses(sessionId),
			[...excludedPids, ...this.#runningJobPids()],
			() => this.#runningJobPids(),
		);
	}

	/** Live pids of the session's running async jobs (bash jobs, in their in-process shells). */
	#runningJobPids(): number[] {
		const pids: number[] = [];
		for (const job of this.#host.asyncJobManager()?.getAllJobs() ?? []) {
			if (job.status === "running" && job.process) pids.push(...job.process.pids());
		}
		return pids;
	}
}
