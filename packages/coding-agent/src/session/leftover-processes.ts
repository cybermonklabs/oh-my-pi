import type { Agent } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { formatDuration, logger, prompt } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../async";
import { heldShellProcesses } from "../exec/bash-executor";
import { shellJobController } from "../exec/shell-job-controller";
import { killLeftoverProcesses, type LeftoverProcess, listLeftoverProcesses } from "../exec/session-processes";
import { reapsBackground } from "../exec/settings";
import { listRegisteredServicePids } from "../launch/services";
import leftoverProcessesPrompt from "../prompts/system/leftover-processes.md" with { type: "text" };
import type { ToolSession } from "../tools";
import { canManageServices } from "../o2ctl/services";
import type { SessionManager } from "./session-manager";

/** How long a service listing may hold up a yield or a dispose. */
const SERVICE_LIST_TIMEOUT_MS = 5_000;

/** Only a host that reaps what bash calls leave running scans for it: see {@link reapsBackground}. */
function scansLeftovers(toolSession: ToolSession | undefined): toolSession is ToolSession {
	return toolSession !== undefined && reapsBackground(toolSession.backgroundLifecycle, toolSession.settings);
}

/** Capabilities the leftover-process tracker borrows from its owning session. */
export interface LeftoverProcessHost {
	agent: Agent;
	sessionManager: SessionManager;
	agentKind(): "main" | "sub";
	asyncJobManager(): AsyncJobManagerApi | undefined;
	ownerId(): string | undefined;
	/** Tool session the bash tool runs under; undefined when the session has none (no services). */
	toolSession(): ToolSession | undefined;
	/** True once the session began to dispose. */
	disposed(): boolean;
}

/**
 * Processes the session's bash calls left running (`cmd &`, `(cmd &)`, `nohup cmd &`) that this
 * omp process owns: its own, and those of an omp that ran the session and is gone. A reminder
 * when the main agent yields, and cleanup at session end. Only interactive hosts scan, unless
 * `bash.reapBackground` is off; another live omp holding the same session id never touches the
 * first host's processes.
 */
export class LeftoverProcessTracker {
	readonly #host: LeftoverProcessHost;
	/** `pid:startedAt` of leftovers a reminder already listed. */
	readonly #reported = new Set<string>();

	constructor(host: LeftoverProcessHost) {
		this.#host = host;
	}

	/**
	 * Appends a reminder listing leftovers not reported before. Main agent only.
	 * Returns whether one was appended (the caller schedules the continuation).
	 * `overtaken` reports whether the caller's turn lost its place while the listing ran.
	 */
	async remind(overtaken: () => boolean = () => false): Promise<boolean> {
		const toolSession = this.#host.toolSession();
		if (!scansLeftovers(toolSession) || this.#host.agentKind() !== "main") return false;
		const leftovers = await this.#list(this.#host.sessionManager.getSessionId());
		if (!leftovers) return false;
		// The listing runs off the JS thread and can take seconds. A session that began to dispose, or a turn that an
		// abort, a session change or a new loop overtook meanwhile, gets no reminder: the session-end reap handles
		// the leftovers, and a later yield reports them.
		if (this.#host.disposed() || overtaken()) return false;
		// A running job's daemons can escape its tree (Chrome's double-forked crashpad handler is
		// reparented to init), so whatever started since the oldest running job began waits until
		// the jobs end: still alive then, it is reported on a later yield.
		const settledBefore = Math.min(...this.#runningJobs().map(job => job.startTime));
		const fresh = leftovers.filter(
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
		if (!scansLeftovers(this.#host.toolSession())) return;
		this.#reported.clear();
		const manager = this.#host.asyncJobManager();
		if (manager && sessionId === this.#host.sessionManager.getSessionId()) {
			// What the shell jobs leave past the wait is killed below as a leftover.
			if (!(await shellJobController(manager).terminate({ ownerId: this.#host.ownerId() })))
				logger.debug("Leftover processes: shell jobs still running after their cancel");
		}
		const leftovers = await this.#list(sessionId);
		if (!leftovers?.length) return;
		try {
			const killed = await killLeftoverProcesses(leftovers);
			if (killed > 0) logger.debug("Leftover processes: reaped at session end", { killed });
		} catch (error) {
			logger.warn("Leftover processes: session-end reap failed", { error: String(error) });
		}
	}

	/** Leftover roots; undefined when they cannot be listed (nothing is safe to act on). */
	async #list(sessionId: string): Promise<LeftoverProcess[] | undefined> {
		try {
			return await this.#listRoots(sessionId);
		} catch (error) {
			// Both callers run at run or session end: a throw would skip `session_stop` and the passes after it.
			logger.warn("Leftover processes: process listing failed; leaving processes alone", { error: String(error) });
			return undefined;
		}
	}

	/** Leftover roots; undefined when the service registry cannot be read. */
	async #listRoots(sessionId: string): Promise<LeftoverProcess[] | undefined> {
		const leftovers = await this.#listOutsideJobs(sessionId, []);
		if (leftovers.length === 0) return leftovers;
		// A job the bash tool started and then registered as a service still carries the tag: only
		// consult the daemon when there is something to exclude it from.
		let servicePids: number[];
		try {
			servicePids = await listRegisteredServicePids(AbortSignal.timeout(SERVICE_LIST_TIMEOUT_MS));
		} catch (error) {
			logger.warn("Leftover processes: service list failed; leaving processes alone", { error: String(error) });
			return undefined;
		}
		return await this.#listOutsideJobs(sessionId, servicePids);
	}

	/**
	 * Leftover roots outside `excludedPids` and the running jobs' processes. A running job keeps starting externals (a
	 * watcher loop's `sleep`), so its pids are read right before the scan and again once the process table is read,
	 * both before roots are chosen: one it started in between, or under a wrapper it started then, is left out too.
	 */
	#listOutsideJobs(sessionId: string, excludedPids: readonly number[]): Promise<LeftoverProcess[]> {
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
