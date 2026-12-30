/** Launch-broker daemon types shared by services, `proc://`, and `omp ps`. */

/** Stable lifecycle states exposed by the launch broker. */
export type DaemonState = "starting" | "running" | "ready" | "restarting" | "stopping" | "exited" | "failed";

/** Restart behavior applied after an unexpected daemon exit. */
export type DaemonRestartPolicy = "no" | "on-failure" | "always";

/** Readiness conditions; every configured condition must pass. */
export interface DaemonReadySpec {
	log?: string;
	port?: number;
	host?: string;
	timeoutMs: number;
}

/** Immutable launch specification retained for restart and inspection. */
export interface DaemonSpec {
	name: string;
	application: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
	pty: boolean;
	ready?: DaemonReadySpec;
	restart: DaemonRestartPolicy;
	persist: boolean;
	detached: boolean;
}

/** Serializable daemon state visible to every client in one broker scope. */
export interface DaemonSnapshot {
	name: string;
	id: string;
	state: DaemonState;
	pid?: number;
	/**
	 * The kernel's start mark of the process `pid` names (`Process.startMark`), read when it was
	 * spawned: with `pid` it names that process alone, so a process that reused the pid is told
	 * from it whatever the wall clock did since. Absent when it could not be read at spawn (a
	 * later refresh reads it while the broker still holds the daemon as its child), and in a
	 * record from a broker before marks; a daemon with no mark is never signalled by its pid.
	 */
	processStart?: string;
	createdAt: number;
	startedAt: number;
	readyAt?: number;
	exitedAt?: number;
	exitCode?: number;
	exitReason?: string;
	/**
	 * Set where the daemon ended but its process group did not: a member of it ran on that the broker could not end
	 * (one the kernel refused its signals for). Says which group, so that an end is never read as a plain one.
	 * Cleared when the daemon is launched again.
	 */
	groupRuns?: string;
	restartCount: number;
	outputBytes: number;
	owner?: string;
	readyMatch?: string;
	/** Readiness conditions still unmet while `state` is `starting`; absent once ready or without a ready spec. */
	readyPending?: ("log" | "port")[];
	persist: boolean;
	detached: boolean;
}
