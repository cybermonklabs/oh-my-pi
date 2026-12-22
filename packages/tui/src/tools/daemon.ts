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
	/**
	 * `env` is the whole environment of the process: the broker adds nothing of its own but, for a
	 * PTY whose `env` names no TERM, `TERM=xterm-256color`, and starts `application` itself, not
	 * through a shell of its own. A `bash` service's spec, built from its session's shell
	 * environment, sets it, so the service runs with that session's environment and identity, not the
	 * broker's (the broker runs the services of every session in its project and was started by one
	 * of them). Absent, `env` is laid over the broker's own environment, as omp's own daemons need.
	 */
	wholeEnv?: boolean;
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
	restartCount: number;
	outputBytes: number;
	owner?: string;
	readyMatch?: string;
	/** Readiness conditions still unmet while `state` is `starting`; absent once ready or without a ready spec. */
	readyPending?: ("log" | "port")[];
	persist: boolean;
	detached: boolean;
}
