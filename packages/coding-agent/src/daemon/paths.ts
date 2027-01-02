/** Filesystem layout of the single per-user omp daemon. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import {
	getDaemonDir,
	hasFsCode,
	isBunTestRunner,
	isBunTestRuntime,
	isEacces,
	isEisdir,
	isEnoent,
	parseFlag,
} from "@oh-my-pi/pi-utils";
import { DAEMON_DIR_ENV, DAEMON_ENABLED_ENV, DAEMON_TCP_ENV } from "./protocol";
import { exportDaemonOff } from "./restart-env";

/** How the user turns the daemon off, named in every refusal. */
const DAEMON_OFF_HOW = `daemon.enabled is false or ${DAEMON_ENABLED_ENV}=off`;

/** `daemon.enabled` as this process first applied it; undefined until then. */
let appliedEnabled: boolean | undefined;
/** `daemon.enabled` of the settings this process loaded, read at the first daemon use. */
let recorded: { read: () => boolean; global: boolean } | undefined;

/**
 * Apply the `daemon.enabled` setting to this process, once: the first value applied holds until
 * the process exits, and later changes take effect at the next start of omp. Off sets
 * `OMP_DAEMON=off` unless the environment already names a value, so worker threads and child
 * processes (a nested `omp`, an `o2ctl` in a bash step) refuse the daemon too.
 */
export function setDaemonEnabled(enabled: boolean): void {
	if (appliedEnabled !== undefined) return;
	appliedEnabled = enabled;
	if (enabled || process.env[DAEMON_ENABLED_ENV]) return;
	exportDaemonOff();
}

/**
 * Record the `daemon.enabled` of settings this process loaded (`read` gives its value). The first
 * daemon use applies it ({@link setDaemonEnabled}). The global settings win over read-only loads;
 * among read-only loads the latest wins. Nothing changes once the setting is applied.
 */
export function recordDaemonSettings(read: () => boolean, global: boolean): void {
	if (appliedEnabled !== undefined || (recorded?.global && !global)) return;
	recorded = { read, global };
}

/** Whether this process applied `daemon.enabled` ({@link setDaemonEnabled}) or loaded settings that hold it. */
export function daemonSettingApplied(): boolean {
	return appliedEnabled !== undefined || recorded !== undefined;
}

/**
 * Whether the daemon is turned off for this process: a false `OMP_DAEMON` flag, set by the user or
 * by `daemon.enabled: false`. Without `OMP_DAEMON`, the first call applies `daemon.enabled` from the
 * settings this process loaded ({@link recordDaemonSettings}); with none loaded it answers on and
 * applies nothing. While it is off, no client starts, finds or connects to a daemon.
 */
export function daemonDisabled(): boolean {
	if (!process.env[DAEMON_ENABLED_ENV] && appliedEnabled === undefined && recorded) setDaemonEnabled(recorded.read());
	const raw = process.env[DAEMON_ENABLED_ENV];
	return !!raw && !parseFlag(raw);
}

/** One line for a user or tool result: `feature` is unavailable because the daemon is turned off. */
export function daemonOffMessage(feature: string): string {
	return `${feature}: unavailable, because the omp daemon is turned off (${DAEMON_OFF_HOW}).`;
}

/** A daemon use refused because the daemon is turned off; nothing was started or dialed. */
export class DaemonDisabledError extends Error {
	constructor(feature = "This feature") {
		super(daemonOffMessage(feature));
		this.name = "DaemonDisabledError";
	}
}

/** Runtime directory of the daemon: `OMP_DAEMON_DIR`, else the profile-independent `run/daemon`. */
export function daemonDir(): string {
	return process.env[DAEMON_DIR_ENV] || getDaemonDir();
}

/**
 * Whether this is a test process, in any thread of the test runner or a child marked
 * `PI_TEST_RUNTIME=1`, with no private daemon dir (`OMP_DAEMON_DIR`) that a test set. It must never
 * reach or spawn the user's daemon. A worker thread does not see a dir its test set after the
 * worker started; a test that needs the daemon there passes the dir to the worker.
 */
export function testRunnerWithoutDaemonDir(): boolean {
	return (isBunTestRunner() || isBunTestRuntime()) && !process.env[DAEMON_DIR_ENV]?.trim();
}

/** Unix socket or Windows named pipe the daemon listens on. */
export function daemonEndpoint(): string {
	return ipcEndpoint(daemonDir(), "daemon");
}

/** Local endpoint for the daemon's shared file-touch broker. */
export function daemonTouchEndpoint(): string {
	return ipcEndpoint(daemonDir(), "touch");
}

/** The daemon's sqlite store. */
export function daemonDbPath(): string {
	return path.join(daemonDir(), "daemon.db");
}

/** Shared secret required in every hello (mode 0600). */
export function daemonTokenPath(): string {
	return path.join(daemonDir(), "token");
}

/** Single-instance lock held for the daemon's whole lifetime. */
export function daemonLockPath(): string {
	return path.join(daemonDir(), "daemon.lock");
}

/**
 * Written by a daemon right before it releases the lock to re-exec itself:
 * `{ pid, startedAt }`. A daemon that wins the lock while that process is
 * still alive steps aside so the successor image can take the lock back.
 */
export function daemonHandoverPath(): string {
	return path.join(daemonDir(), "handover.json");
}

/**
 * Shared claim on launching the daemon (`launch.ts`): its mtime dates the
 * launch, its content names the launched daemon, which removes it once started.
 */
export function daemonLaunchClaimPath(): string {
	return path.join(daemonDir(), "launch.claim");
}

/** Last failed daemon start, read by clients to back off spawning (`start-failure.ts`). */
export function daemonStartFailurePath(): string {
	return path.join(daemonDir(), "start-failure.json");
}

/** Output logs of one unit. */
export function unitLogDir(id: string): string {
	return path.join(daemonDir(), "units", id);
}

/** Private state directory of one module kind. */
export function moduleStateDir(kind: string): string {
	return path.join(daemonDir(), "modules", kind);
}

/** Loopback TCP address from `OMP_DAEMON_TCP=host:port`; undefined when unset. Throws when malformed. */
export function daemonTcpAddress(): { host: string; port: number } | undefined {
	const raw = process.env[DAEMON_TCP_ENV]?.trim();
	if (!raw) return undefined;
	const colon = raw.lastIndexOf(":");
	if (colon <= 0) throw new Error(`${DAEMON_TCP_ENV} must be host:port, got ${raw}`);
	let host = raw.slice(0, colon);
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	const port = Number.parseInt(raw.slice(colon + 1), 10);
	if (!Number.isInteger(port) || port < 0 || port > 65_535) {
		throw new Error(`${DAEMON_TCP_ENV} has an invalid port: ${raw}`);
	}
	return { host, port };
}

/**
 * Canonicalize a project directory the same way every client does, so project
 * scopes agree across processes. Missing paths and permission-denied lookups
 * resolve without realpath instead of failing.
 */
export async function canonicalProjectDir(projectDir: string): Promise<string> {
	const resolved = path.resolve(projectDir);
	try {
		return await fs.realpath(resolved);
	} catch (error) {
		if (isEnoent(error) || isEisdir(error) || isEacces(error) || hasFsCode(error, "EPERM")) return resolved;
		throw error;
	}
}
