import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
// node:net only serves the TCP readiness probe for user daemons (`connectPort`).
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, IpcConnection, IpcServer, Process, type PtyRunResult, PtySession } from "@oh-my-pi/pi-natives";
import { isEnoent, isRecord, logger, postmortem, procmgr, sanitizeText, setProcessName } from "@oh-my-pi/pi-utils";
import { TerminalQueryResponder } from "@oh-my-pi/pi-utils/vterm";
import { hostHasInheritableConsole } from "../eval/py/spawn-options";
import { replaceFileWithRetry } from "../utils/atomic-file";
import {
	truncateHead,
	truncateHeadBytes,
	truncateTail,
	truncateTailBytes,
} from "@oh-my-pi/pi-tui/tools/streaming-output";
import { managedDaemonEnv } from "../subprocess/worker-client";
import {
	DAEMON_META_FILE,
	DAEMON_SPEC_FILE,
	daemonBrokerEndpoint,
	probeBrokerEndpoint,
	readStoredDaemonRecord,
	writeDaemonScopeMeta,
} from "./paths";
import type { DaemonReadySpec, DaemonSnapshot, DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";
import { daemonProcessDomain, hasLiveDaemonProjectPresence, isProcessId, pruneDeadDaemonRuntimeDirs } from "./presence";
import {
	DAEMON_IDLE_GRACE_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_PTY_COLUMNS,
	DAEMON_PTY_ROWS,
	DAEMON_RUNTIME_DIR_ENV,
	DAEMON_RESUME_LEASE_GRACE_MS,
	type DaemonLeasePolicy,
	type DaemonOpenRequest,
	type DaemonOpenResult,
	type DaemonCompletionNotification,
	type DaemonOperation,
	type DaemonRpcResult,
	type DaemonSignal,
	type DaemonWireRequest,
	parseDaemonSnapshot,
	parseDaemonSpec,
	parseDaemonWireMessage,
	parseDaemonWireRequest,
} from "./protocol";
import { resolveDaemonSpawnOptions } from "./spawn-options";
import { renderTerminalOutput } from "./terminal-output";
import { quotePosixArgv } from "../utils/shell-quote";

const DEFAULT_IDLE_GRACE_MS = 3_000;
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 25 * 1024 * 1024;
const LOG_READ_BYTES = 2 * 1024 * 1024;
const READINESS_BUFFER_CHARS = 64 * 1024;
const RESTART_MAX_DELAY_MS = 30_000;
const RESTART_BACKOFF_BASE_MS = 1_000;
/**
 * How often a broker checks that its Unix socket still exists. Something that
 * deletes the runtime dir leaves the broker holding the scope lease (its lock
 * sits beside the dir: {@link daemonBrokerLockPath}) while no client can reach
 * it, so the broker gives the scope up instead.
 */
const ENDPOINT_CHECK_MS = 5_000;
/**
 * Cap on terminal (exited/failed) daemons surfaced by `list`. Active daemons
 * are always shown in full; older history is truncated so the response stays
 * bounded over a long-lived project (issue #6517).
 */
const MAX_TERMINAL_DAEMONS_LISTED = 10;
const TOKEN_FILE = "broker.token";
const PID_FILE = "broker.pid";
/**
 * How long a live lease left by a broker without the native lock is given to
 * bind its endpoint before the lease is treated as stale (issue #11080).
 */
const LEASE_HANDOFF_GRACE_MS = 500;
/**
 * How long a broker that agreed to retire waits for the client that asked to
 * close its connection before it shuts down anyway. It shuts down at that close,
 * after the client has its answer; this bounds a client that never closes, which
 * would otherwise leave a broker that admits no client holding the scope.
 */
const RETIRE_CLOSE_WAIT_MS = 1_000;
/**
 * How long requests wait for startup to finish once the endpoint is bound: taking the scope over
 * (writing `broker.pid`, which a stalled file system can hold) and recovering the records a
 * previous broker left. Recovery reads each record and terminates its daemon where it must (up to
 * 2.5 s each), so a scope with many records can hold it long too. The bound starts at the bind,
 * when a client can first connect. Once startup has run this long, each request that waits for
 * it, and each request made while it still runs, is answered with an error that names this bound.
 * 10 s is less than the shortest default client deadline (15 s, a `start` that gives no readiness
 * timeout), so such a client reads why instead of its own timeout.
 */
const RECOVERY_WAIT_MS = 10_000;
/** How many requests may wait for recovery at once. One more is refused at once, by name. */
const MAX_WAITING_REQUESTS = 64;
/**
 * How long shutdown() waits for the starts and restarts in flight as it begins, so that a launch begun before
 * it lands in the record list it stops; one that reaches its launch after is refused, named in a warning.
 */
const SHUTDOWN_LAUNCH_WAIT_MS = 5_000;
const LOG_FILE = "output.log";
const PREVIOUS_LOG_FILE = "output.previous.log";
const DAEMON_SPAWN_OPTIONS = resolveDaemonSpawnOptions({
	platform: process.platform,
	hostHasInheritableConsole: hostHasInheritableConsole(),
});

const SIGNAL_NUMBER: Record<DaemonSignal, number> = {
	SIGINT: os.constants.signals.SIGINT,
	SIGTERM: os.constants.signals.SIGTERM,
	SIGHUP: os.constants.signals.SIGHUP,
	SIGQUIT: os.constants.signals.SIGQUIT,
	SIGKILL: os.constants.signals.SIGKILL,
};

interface ManagedProcess {
	pid: number;
	exited: Promise<number>;
	/** `null` until the child has exited. */
	readonly exitCode: number | null;
	/** `null` until the child has exited, or when it exited on its own. */
	readonly signalCode: string | null;
	unref(): void;
}

interface ManagedDaemon {
	spec: DaemonSpec;
	snapshot: DaemonSnapshot;
	dir: string;
	log?: DaemonLog;
	process?: ManagedProcess;
	input?: Bun.FileSink;
	pty?: PtySession;
	generation: number;
	stopRequested: boolean;
	logReady: boolean;
	portReady: boolean;
	readinessBuffer: string;
	outputOffset: number;
	readyPattern?: RegExp;
	restartTimer?: NodeJS.Timeout;
	consecutiveFailures: number;
	/**
	 * When this broker launched the current generation, on the monotonic clock
	 * (`performance.now()`), for its uptime at exit; unset for a generation
	 * another broker launched, whose uptime only the recorded wall-clock
	 * `startedAt` can give.
	 */
	launchedAt?: number;
	completionCapable: boolean;
	pendingCompletions: DaemonCompletionNotification[];
	completionSubscriptionId?: string;
	persistQueue: Promise<void>;
	/** Serialized spec last written (or recovered); a write is skipped while unchanged. */
	persistedSpec?: string;
	/** Serialized metadata last written (or recovered); a write is skipped while unchanged. */
	persistedMeta?: string;
	/**
	 * While this record's writes keep failing (a full or read-only disk): how
	 * many failed in a row, and when a polling refresh may try again
	 * ({@link persistRetryDelay}), on the monotonic clock (`performance.now()`)
	 * so that no step of the wall clock delays or hastens it. Unset once a
	 * write succeeds.
	 */
	persistFailure?: { failures: number; retryAt: number };
	/** Completes after a terminal generation's log, metadata, and completion notification are published. */
	terminalSettled?: Promise<void>;
	/**
	 * Kills this broker must make through a pin, while their daemon runs but
	 * cannot be pinned ({@link pinDaemon}): retried at each refresh.
	 */
	pendingKills: PendingKill[];
	/** Absent for legacy start-created records; adoption never adds an idle policy. */
	leasePolicy?: DaemonLeasePolicy;
	leases: Set<string>;
	leaseIdleTimer?: NodeJS.Timeout;
	/** Monotonic disconnect-grace deadline, retained across intervening consumer leases. */
	leaseIdleNotBefore?: number;
}

/**
 * A kill of a daemon process that could not be pinned when it was asked (no
 * descriptor left): never made by the bare pid, which may name another
 * process by the time it is retried. With `reap`, a recovered record is reaped
 * once the daemon is gone (publishing its completion when `completion`);
 * otherwise (a stop) the record settles as any exited daemon does.
 */
interface PendingKill {
	/** The daemon process to kill, as recorded when the kill was asked. */
	target: { pid: number; processStart?: string };
	/** The generation whose record settles once the daemon is gone. */
	generation: number;
	gracefulMs: number;
	timeoutMs: number;
	reap?: { completion: boolean };
	/** The retry in flight. */
	attempt?: Promise<boolean>;
}

/**
 * When the caller of a request stops waiting for its answer (`expiresAt`, on the monotonic clock: see
 * {@link DaemonBroker.#expiry}), and the wait it sent (`timeoutMs`; absent from an older client).
 */
interface CallerWait {
	expiresAt: number;
	timeoutMs: number | undefined;
}

interface BrokerLease {
	path: string;
	/** Process-owned native lock; the OS drops it however this broker exits. */
	lock: FileLock;
	/** Whether this broker wrote `broker.pid`: only after it bound the endpoint, so the scope was its own. */
	written: boolean;
}

interface DaemonLogRead {
	text: string;
	terminalOutput: string;
	cursor: number;
}

function terminalState(state: DaemonSnapshot["state"]): boolean {
	return state === "exited" || state === "failed";
}

function settledState(state: DaemonSnapshot["state"]): boolean {
	return terminalState(state) || state === "restarting";
}

/** What the daemon process of a snapshot is now (see {@link pinDaemon}). */
type DaemonPin =
	/** The daemon, running and pinned: a kill through `process` reaches it alone. */
	| { kind: "pinned"; process: Process }
	/**
	 * Running (signal 0 reaches its pid, or is refused, which a process at the pid also gives), but
	 * not known to be the daemon now: kill nothing by its pid. `denied` names the refusal (`EPERM`).
	 */
	| { kind: "unpinned"; denied?: string }
	/** Exited, or its pid now names another process (a start mark not the daemon's). */
	| { kind: "gone" };

/**
 * Pins the daemon process `target.pid` whose start mark is `target.processStart` (a snapshot,
 * or the target of a pending kill). `Process.fromPid` gives `null` both for a process that is
 * gone and for one it cannot pin now (no descriptor left), so a failed pin proves nothing:
 * `kill(pid, 0)` asks the kernel. Only `ESRCH` says no process holds the pid. Any other refusal
 * (`EPERM`: a process this broker may not signal) says one does, which can be the daemon (one
 * that changed its user), so it is unpinned: kept, supervised and tried again, never taken for
 * gone. A pinned process whose start mark is not the recorded one
 * reused the pid: the daemon is gone. The mark is the kernel's own (`Process.startMark`), so no
 * clock is compared and a step of the wall clock changes nothing. A process that runs while no
 * mark can be compared is unpinned, never trusted and never taken for gone: a record with no
 * mark (from a broker before marks, or whose mark could not be read at spawn), or a mark that
 * cannot be read now (the boot id unreadable); a later refresh tries again.
 */
function pinDaemon(target: { pid?: number; processStart?: string }): DaemonPin {
	const pid = target.pid;
	if (pid === undefined) return { kind: "gone" };
	const processRef = Process.fromPid(pid);
	if (processRef) {
		if (processRef.status() !== "running") return { kind: "gone" };
		const mark = processRef.startMark;
		if (target.processStart === undefined || mark === null) return { kind: "unpinned" };
		if (mark !== target.processStart) return { kind: "gone" };
		return { kind: "pinned", process: processRef };
	}
	try {
		process.kill(pid, 0);
		return { kind: "unpinned" };
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		if (code === "ESRCH") return { kind: "gone" };
		return { kind: "unpinned", denied: typeof code === "string" ? code : String(error) };
	}
}

/**
 * Why the kernel would refuse a signal from this broker to `pid`, asked with signal 0, which sends
 * nothing: the error code (`EPERM`: a process this broker may not signal; `ESRCH`: no process holds
 * the pid), or `undefined` where a signal reaches it.
 */
function signalRefusal(pid: number): string | undefined {
	try {
		process.kill(pid, 0);
		return undefined;
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		return typeof code === "string" ? code : String(error);
	}
}

/** The start mark of the process `pid` this broker just spawned, or `undefined` when it cannot be read. */
function startMarkOf(pid: number | undefined): string | undefined {
	return pid === undefined ? undefined : (Process.fromPid(pid)?.startMark ?? undefined);
}

/**
 * Reads the start mark of `record`'s daemon if its record has none (the read failed at spawn),
 * while this broker still holds the daemon as its own child that has not exited: an unreaped
 * child keeps its pid, so the process at that pid, whose parent is this broker, is the daemon.
 * Once the child exited, or for a daemon this broker did not spawn, no mark is read: one read
 * then could be another process's.
 */
function markOwnChild(record: { snapshot: DaemonSnapshot; process?: ManagedProcess }): boolean {
	const { snapshot, process: child } = record;
	if (snapshot.processStart !== undefined || snapshot.pid === undefined || !child) return false;
	if (child.pid !== snapshot.pid || child.exitCode !== null || child.signalCode !== null) return false;
	const processRef = Process.fromPid(snapshot.pid);
	if (!processRef || processRef.ppid !== process.pid || processRef.status() !== "running") return false;
	const mark = processRef.startMark;
	if (mark === null) return false;
	snapshot.processStart = mark;
	return true;
}

/**
 * A terminate through a pin that gave false where the daemon process it pinned has ended: the process group
 * `processGroup` it led did not end. A member of it runs on, one the kernel refuses this broker's signals for
 * (as one started through `sudo`). One that holds none of the daemon's pipes lets the daemon settle as ended:
 * this names it in a warning, and gives the note its record keeps ({@link DaemonSnapshot.groupRuns}), so that
 * neither `list` nor `omp ps` reads a plain end.
 */
function groupOutlived(name: string, pid: number, processGroup: number): string {
	logger.warn("Daemon broker ended a daemon, but not its process group: a member of it still runs", {
		name,
		pid,
		processGroup,
	});
	return `process group ${processGroup} of pid ${pid} did not end: a member of it still runs, which the broker could not end`;
}

function publishesCompletionOwners(request: DaemonWireRequest): boolean {
	return request.completionEvents === true && (request.completionAcks?.length ?? 0) === 0;
}

/**
 * Order daemons for the `list` response: non-terminal (active) daemons first,
 * oldest to newest, so the process the user is acting on is immediately visible
 * instead of buried behind exited history; then the most recently exited/failed
 * ones, capped at {@link MAX_TERMINAL_DAEMONS_LISTED} to keep the response from
 * growing without bound. Truncated terminal records stay addressable by name
 * via `describe`/`logs`/`restart`.
 */
function orderDaemonsForListing(snapshots: DaemonSnapshot[]): DaemonSnapshot[] {
	const active: DaemonSnapshot[] = [];
	const terminal: DaemonSnapshot[] = [];
	for (const snapshot of snapshots) {
		(terminalState(snapshot.state) ? terminal : active).push(snapshot);
	}
	active.sort((left, right) => left.createdAt - right.createdAt);
	terminal.sort((left, right) => (right.exitedAt ?? right.createdAt) - (left.exitedAt ?? left.createdAt));
	return [...active, ...terminal.slice(0, MAX_TERMINAL_DAEMONS_LISTED)];
}

/**
 * Reap a recovered non-detached daemon snapshot in place. Already-terminal
 * records are left untouched so `list` keeps their real {@link DaemonSnapshot.exitedAt}
 * for recency ranking; records that were still alive when the previous broker
 * exited are marked `exited` at `now`, since their process died with that broker
 * (issue #6517). Returns whether the record was reaped.
 */
function reapRecoveredSnapshot(snapshot: DaemonSnapshot, now: number): boolean {
	if (terminalState(snapshot.state)) return false;
	snapshot.pid = undefined;
	snapshot.processStart = undefined;
	snapshot.state = "exited";
	snapshot.exitedAt = now;
	snapshot.exitReason = "previous broker exited";
	return true;
}

/** Mirror per-condition readiness progress into the snapshot so clients can see which condition is unmet. */
function syncReadyPending(record: ManagedDaemon): void {
	if (record.snapshot.state !== "starting") {
		record.snapshot.readyPending = undefined;
		return;
	}
	const pending: ("log" | "port")[] = [];
	if (!record.logReady) pending.push("log");
	if (!record.portReady) pending.push("port");
	record.snapshot.readyPending = pending.length > 0 ? pending : undefined;
}

/** How often the broker refreshes a recovered detached daemon it does not hold, until it settles. */
const RECOVERED_REFRESH_MS = 100;

/** The longest wait of a polling refresh between two tries of a record's write that keeps failing. */
const PERSIST_RETRY_MAX_MS = 5_000;

/**
 * How long a polling refresh waits, after the `failures`-th failed write in a row of a record,
 * before it tries the write again: one refresh interval, doubled at each failure, capped at
 * {@link PERSIST_RETRY_MAX_MS}. A request (`list`, `stop`, `send`, …) tries again at once.
 */
function persistRetryDelay(failures: number): number {
	return Math.min(PERSIST_RETRY_MAX_MS, RECOVERED_REFRESH_MS * 2 ** Math.max(0, failures - 1));
}

/** Replace via a pid-scoped temp file; Windows may briefly deny replacement while a reader holds the target. */
async function writeFileAtomic(filePath: string, content: string): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.tmp`;
	await Bun.write(tempPath, content);
	await replaceFileWithRetry(tempPath, filePath);
}

async function fileTextSlice(filePath: string, head: boolean): Promise<string> {
	try {
		const stat = await fs.stat(filePath);
		const file = Bun.file(filePath);
		if (stat.size <= LOG_READ_BYTES) return await file.text();
		return head
			? await file.slice(0, LOG_READ_BYTES).text()
			: await file.slice(Math.max(0, stat.size - LOG_READ_BYTES)).text();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

class DaemonLog {
	readonly #path: string;
	readonly #previousPath: string;
	readonly #file: Bun.BunFile;
	#writer: Bun.FileSink;
	#currentBytes = 0;
	#queue: Promise<void> = Promise.resolve();
	#closed = false;
	#closing: Promise<void> | undefined;

	constructor(logPath: string, previousPath: string, file: Bun.BunFile, writer: Bun.FileSink) {
		this.#path = logPath;
		this.#previousPath = previousPath;
		this.#file = file;
		this.#writer = writer;
	}

	/** Opens an empty log for a newly started daemon, discarding output from any earlier daemon of the same name. */
	static async create(dir: string): Promise<DaemonLog> {
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		const logPath = path.join(dir, LOG_FILE);
		const previousPath = path.join(dir, PREVIOUS_LOG_FILE);
		await Promise.all([fs.rm(previousPath, { force: true }), fs.rm(logPath, { force: true })]);
		const file = Bun.file(logPath);
		return new DaemonLog(logPath, previousPath, file, file.writer());
	}

	/** Opens a log for a relaunch of the same daemon, keeping the prior generation's output as the previous log. */
	static async open(dir: string): Promise<DaemonLog> {
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		const logPath = path.join(dir, LOG_FILE);
		const previousPath = path.join(dir, PREVIOUS_LOG_FILE);
		await fs.rm(previousPath, { force: true });
		try {
			await fs.rename(logPath, previousPath);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		const file = Bun.file(logPath);
		return new DaemonLog(logPath, previousPath, file, file.writer());
	}

	append(text: string): string {
		if (text.length === 0 || this.#closed) return text;
		const bytes = Buffer.byteLength(text, "utf8");
		this.#queue = this.#queue.then(async () => {
			if (this.#currentBytes > 0 && this.#currentBytes + bytes > MAX_LOG_BYTES) await this.#rotate();
			this.#writer.write(text);
			this.#currentBytes += bytes;
			await this.#writer.flush();
		});
		return text;
	}

	read(head: boolean, lines: number, cursor: number, grep?: string): Promise<DaemonLogRead> {
		const snapshot = this.#queue.then(async () => {
			await this.#writer.flush();
			return DaemonLog.readFiles(this.#path, this.#previousPath, head, lines, cursor, grep);
		});
		// Appends that arrive after this call queue behind the file snapshot, so its
		// cursor can never include bytes that its terminal replay did not read. A read
		// failure still rejects the caller but must not poison the append queue.
		this.#queue = snapshot.then(
			() => undefined,
			() => undefined,
		);
		return snapshot;
	}

	close(): Promise<void> {
		this.#closed = true;
		this.#closing ??= this.#queue.then(async () => {
			await this.#writer.end();
		});
		return this.#closing;
	}

	static async readFiles(
		logPath: string,
		previousPath: string,
		head: boolean,
		lines: number,
		cursor: number,
		grep?: string,
	): Promise<DaemonLogRead> {
		const [previous, current] = await Promise.all([fileTextSlice(previousPath, head), fileTextSlice(logPath, head)]);
		const combined = `${previous}${previous && current && !previous.endsWith("\n") ? "\n" : ""}${current}`;
		const terminalOutput = head
			? truncateHeadBytes(combined, LOG_READ_BYTES).text
			: truncateTailBytes(combined, LOG_READ_BYTES).text;
		let text = sanitizeText(terminalOutput);
		if (grep) {
			let pattern: RegExp;
			try {
				pattern = new RegExp(grep, "u");
			} catch (error) {
				throw new Error(`Invalid log regex: ${error instanceof Error ? error.message : String(error)}`);
			}
			text = text
				.split("\n")
				.filter(line => pattern.test(line))
				.join("\n");
		}
		const options = { maxLines: lines, maxBytes: 256 * 1024 };
		return {
			text: head ? truncateHead(text, options).content : truncateTail(text, options).content,
			terminalOutput,
			cursor,
		};
	}

	async #rotate(): Promise<void> {
		await this.#writer.end();
		await fs.rm(this.#previousPath, { force: true });
		await fs.rename(this.#path, this.#previousPath);
		this.#writer = this.#file.writer();
		this.#currentBytes = 0;
	}
}

/**
 * Whether a broker that predates the native lock may own this scope. A lease
 * naming a live process other than this one may be that broker, or an
 * unrelated process that reused a crashed broker's pid. A lease that cannot be
 * read or decoded names no process at all: an older broker may be writing it
 * this moment. Either way only the endpoint can tell, and a real broker binds
 * it milliseconds after writing the lease: probe, allow one startup grace,
 * then probe again. Only an absent lease, this process's own, and one naming a
 * process that has ended skip the probe; the bind still refuses an endpoint a
 * live server answers (see {@link DaemonBroker.run}).
 */
async function holdsLiveForeignLease(pidPath: string, endpoint: string): Promise<boolean> {
	const lease = await readLeaseFile(pidPath);
	if (lease.kind === "absent") return false;
	if (lease.kind === "record") {
		if (lease.pid === process.pid) return false;
		try {
			process.kill(lease.pid, 0);
		} catch {
			return false; // Dead PID: the lease outlived its broker.
		}
	}
	if ((await probeBrokerEndpoint(endpoint)) === "live") return true;
	await Bun.sleep(LEASE_HANDOFF_GRACE_MS);
	return (await probeBrokerEndpoint(endpoint)) === "live";
}

/**
 * Claim the one-broker-per-scope lease. The native lock is process-owned, so
 * the OS releases it however the broker dies — a crashed broker can never wedge
 * the scope behind a stale lease again (issue #11080). It locks a sidecar
 * beside the runtime dir ({@link daemonBrokerLockPath}), so deleting the dir
 * does not free the scope while this broker runs. `broker.pid` stays as
 * human-readable metadata for `omp ps` and dead-scope pruning; it records this
 * process's start mark beside its pid, so a process that later reuses the pid
 * is not read as this broker. This writes nothing: {@link recordBrokerLease}
 * writes `broker.pid` once the broker has bound the endpoint.
 *
 * A broker of an older build locks `broker.pid` itself, which this lock never
 * meets, and holds that lock before it writes its pid there. So the scope is
 * refused while anyone holds `broker.pid`'s lock: on Linux the open-file
 * description query plus the probe of the older build's abstract name, on
 * macOS `F_GETLK` (which sees the older `flock`), on Windows the mutex listing.
 * That is checked once, before the bind, so an older build that starts at the
 * same moment can still take the scope: it can lock `broker.pid` after the
 * check, and then the first of the two to bind the endpoint serves.
 */
async function acquireBrokerLease(runtimeDir: string, endpoint: string): Promise<BrokerLease | null> {
	const pidPath = path.join(runtimeDir, PID_FILE);
	const lock = FileLock.tryAcquire(daemonBrokerLockPath(runtimeDir));
	if (!lock.acquired) return null;
	try {
		// A broker of an older build holds broker.pid's lock (see above).
		if (FileLock.isHeld(pidPath)) {
			lock.release();
			return null;
		}
		// A broker from a build without the native lock cannot be seen through it;
		// adopt the scope instead of starting a duplicate supervisor.
		if (await holdsLiveForeignLease(pidPath, endpoint)) {
			lock.release();
			return null;
		}
		return { path: pidPath, lock, written: false };
	} catch (error) {
		lock.release();
		throw error;
	}
}

/**
 * Write `broker.pid` for this broker, which has bound the endpoint: before the
 * bind the scope may still be a broker's of an older build, whose lease this
 * must leave as it is. A runtime dir lost meanwhile is scope loss, on which the
 * endpoint watcher ends this broker; nothing is written then.
 */
async function recordBrokerLease(lease: BrokerLease): Promise<void> {
	const record = { pid: process.pid, domain: await daemonProcessDomain(), start: startMarkOf(process.pid) };
	try {
		await fs.writeFile(lease.path, JSON.stringify(record), { mode: 0o600 });
		lease.written = true;
	} catch (error) {
		if (!isEnoent(error)) throw error;
		logger.warn("Daemon broker wrote no broker.pid: its runtime dir is gone", { path: lease.path });
	}
}

/**
 * Give the scope up. `broker.pid` is removed only while it still records this
 * broker: once a successor has written its own (the lock's sidecar was deleted
 * with the directory that holds it, and another broker started), removing it
 * would make `readLiveDaemonBrokerPid` report no broker for a live scope, which
 * the pruner then deletes. The sidecar stays, as the session-owner sidecars do:
 * unlinking a lock file can split one lease between a holder of the old inode
 * and a creator of a new one.
 */
async function releaseBrokerLease(lease: BrokerLease): Promise<void> {
	try {
		if (!lease.written) return;
		const file = await readLeaseFile(lease.path);
		if (file.kind === "record" && file.pid === process.pid) await fs.rm(lease.path, { force: true });
	} finally {
		lease.lock.release();
	}
}

/**
 * The scope lock's sidecar, `<runtimeDir>.broker.lock`: beside the runtime dir,
 * not in it. A lock file inside the dir goes with the dir when a sweep or a
 * cleaner deletes it, and a broker started after that takes the scope while
 * this one still runs. On Linux the lock used to be an abstract socket keyed on
 * the path, which no deletion freed; the sidecar outlives the dir in the same
 * way (on macOS too, where the lock used to be `broker.pid` itself), short of a
 * deletion of the directory that holds it.
 *
 * Nothing removes a sidecar: there is one empty file for each scope ever
 * started, in the daemons root beside the scope dirs, and the pruner passes
 * over anything that is not a directory (`pruneDeadDaemonRuntimeDirs`).
 * Unlinking it is not safe even for a pruner that holds the lock and checks
 * the inode first: a broker that opened the old file before the unlink can
 * take its lock after the pruner lets go, while another broker creates and
 * locks a new file at the path, and both serve. Removal would need every
 * acquirer to recheck the path's inode after locking, which `FileLock` does
 * not do.
 */
export function daemonBrokerLockPath(runtimeDir: string): string {
	return `${path.resolve(runtimeDir)}.broker.lock`;
}

/** `broker.pid` as one read gives it; `unreadable` when it cannot be read or decoded, or names no process id. */
type LeaseFile = { kind: "absent" } | { kind: "unreadable"; why: string } | { kind: "record"; pid: number };

async function readLeaseFile(pidPath: string): Promise<LeaseFile> {
	let text: string;
	try {
		// `fs.readFile` (libuv) rather than `Bun.file().json()`: the CLI entry runs
		// as a floating promise, so an await that completes without an active
		// libuv handle lets Bun exit this worker before it ever listens — exactly
		// what happens on the cold-start path when broker.pid is absent.
		text = await fs.readFile(pidPath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return { kind: "absent" };
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		return { kind: "unreadable", why: typeof code === "string" ? code : String(error) };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { kind: "unreadable", why: "not JSON" };
	}
	const pid = isRecord(raw) ? raw.pid : undefined;
	if (isProcessId(pid)) return { kind: "record", pid };
	return { kind: "unreadable", why: typeof pid === "number" ? `its pid ${pid} is no process id` : "no pid in it" };
}

function connectPort(host: string, port: number): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = net.createConnection({ host, port });
	let settled = false;
	const finish = (connected: boolean): void => {
		if (settled) return;
		settled = true;
		socket.destroy();
		resolve(connected);
	};
	socket.once("connect", () => finish(true));
	socket.once("error", () => finish(false));
	socket.setTimeout(250, () => finish(false));
	return promise;
}

class DaemonBroker {
	readonly #projectDir: string;
	readonly #runtimeDir: string;
	readonly #endpoint: string;
	readonly #token: string;
	readonly #idleGraceMs: number;
	readonly #restartBackoffBaseMs: number;
	readonly #endpointCheckMs: number;
	/** The runtime dir as it was before startup acquired anything in it; unset where no endpoint file is watched. */
	readonly #runtimeDirIdentity: Stats | undefined;
	#endpointTimer: NodeJS.Timeout | undefined;
	readonly #records = new Map<string, ManagedDaemon>();
	/**
	 * Names reserved by an in-flight `start` before its record lands in
	 * `#records`. Requests dispatch concurrently, and `#start` awaits (cwd stat,
	 * log open) between the duplicate check and the record insert; without a
	 * synchronous reservation two clients can both pass the check and spawn
	 * duplicate processes — one exits on a held resource (e.g. a Chromium
	 * profile lock) or keeps running untracked.
	 */
	readonly #startingNames = new Map<string, Promise<void>>();
	/**
	 * Launches in flight: each start and restart from its entry to the end of its launch, and each relaunch the
	 * restart timer makes. shutdown() waits for them ({@link SHUTDOWN_LAUNCH_WAIT_MS}) before it takes its record
	 * list; one that reaches its launch after shutdown began is refused ({@link #refuseLaunchWhileShuttingDown}).
	 */
	readonly #launches = new Set<Promise<void>>();
	readonly #clients = new Set<IpcConnection>();
	/** This broker's own `Process.startMark`, which `ping` gives with its pid; `undefined` when it cannot be read. */
	readonly #processStart = startMarkOf(process.pid);
	readonly #leases = new Map<string, { record: ManagedDaemon; socket: IpcConnection }>();
	readonly #socketLeases = new Map<IpcConnection, Set<string>>();
	/** Pre-lease clients have no release operation: one implicit keeper per adopted record and live socket. */
	readonly #legacyLeases = new Map<IpcConnection, Set<ManagedDaemon>>();
	readonly #ownerSockets = new Map<string, { socket: IpcConnection; subscriptionId: string | undefined }>();
	readonly #completionSubscriptions = new Map<string, string | undefined>();
	readonly #pendingCompletions = new Map<string, Map<string, DaemonCompletionNotification>>();
	readonly #finished = Promise.withResolvers<void>();
	readonly #sockets = new Set<IpcConnection>();
	/** Abortable `wait`/follow-`logs` requests, keyed by wire request id, so a client can cancel its own poll. */
	readonly #inFlight = new Map<string, { socket: IpcConnection; controller: AbortController }>();
	#server: IpcServer | undefined;
	/** Startup's record recovery, which shutdown() waits for so it can retire what recovery adopted. */
	#recovery: Promise<void> | undefined;
	/**
	 * Settles once this broker serves requests (it bound the endpoint and recovered its records) or
	 * shuts down. A client can connect as soon as the bind returns; its requests wait for this.
	 */
	readonly #serving = Promise.withResolvers<void>();
	/** Set by {@link #serve}: requests run at once from then on. */
	#served = false;
	/** Requests waiting in {@link #awaitServing}, at most {@link MAX_WAITING_REQUESTS}. */
	#waitingRequests = 0;
	readonly #recoveryWaitMs: number;
	/** Settles once recovery has run {@link #recoveryWaitMs}; requests are refused by name until it ends. */
	readonly #recoveryOverdue = Promise.withResolvers<void>();
	#idleTimer: NodeJS.Timeout | undefined;
	#shuttingDown = false;
	/**
	 * Set when this broker agreed to retire (`retire`): it counted its clients and served no other, and from
	 * then on it admits none. It shuts down once the client that asked closes, or after
	 * {@link RETIRE_CLOSE_WAIT_MS}.
	 */
	#retiring = false;
	#retireTimer: NodeJS.Timeout | undefined;
	/**
	 * The largest lead of the wall clock over the monotonic clock this broker has read: when it was made,
	 * and as it timed each request (see {@link #expiry}). Added to `performance.now()` it gives the wall
	 * clock as it read before any step back of it since. A step forward raises it, as does a suspend of the
	 * host, during which the monotonic clock stops.
	 */
	#wallLead = Date.now() - performance.now();

	constructor(
		projectDir: string,
		runtimeDir: string,
		token: string,
		idleGraceMs: number,
		restartBackoffBaseMs: number,
		endpointCheckMs: number,
		recoveryWaitMs: number,
		runtimeDirIdentity: Stats | undefined,
	) {
		this.#projectDir = projectDir;
		this.#runtimeDir = runtimeDir;
		this.#endpoint = daemonBrokerEndpoint(runtimeDir);
		this.#token = token;
		this.#idleGraceMs = idleGraceMs;
		this.#restartBackoffBaseMs = restartBackoffBaseMs;
		this.#endpointCheckMs = endpointCheckMs;
		this.#recoveryWaitMs = recoveryWaitMs;
		this.#runtimeDirIdentity = runtimeDirIdentity;
	}

	/**
	 * Bind the endpoint, then take the scope over and serve. `onBound` runs once the bind
	 * returned (the caller writes `broker.pid` there), then the records a previous broker left are
	 * recovered, which can signal their processes, and only then are requests served. The bind
	 * comes first because it is the one check a broker of an older build, which holds no native
	 * lock, cannot slip past: the native bind refuses an endpoint a live server answers
	 * (EADDRINUSE). On that refusal this broker has touched nothing of the scope: it reports why it
	 * did not start and returns. From the bind on a client can connect, so the bound on how long its
	 * requests wait ({@link RECOVERY_WAIT_MS}) starts there, before `onBound`.
	 */
	async run(onBound: () => Promise<void>, onListening?: () => void): Promise<void> {
		try {
			const bound = await this.#bind();
			if (bound === "in use") return;
			if (bound === "bound") {
				const overdue = setTimeout(() => {
					if (this.#shuttingDown) return;
					logger.warn("Daemon broker recovery runs long: requests are refused until it ends", {
						runtimeDir: this.#runtimeDir,
						waitedMs: this.#recoveryWaitMs,
					});
					this.#recoveryOverdue.resolve();
				}, this.#recoveryWaitMs);
				try {
					await onBound();
					if (!this.#shuttingDown) {
						this.#recovery = this.#recoverRecords();
						await this.#recovery;
					}
				} finally {
					clearTimeout(overdue);
				}
				this.#serve(onListening);
			}
		} catch (error) {
			// The caller releases the scope lease once this rejects, so whatever startup opened
			// closes first: a bound server would go on accepting clients for a broker that no
			// longer owns the scope, and recovered detached daemons would go on being polled.
			try {
				await this.shutdown();
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Daemon broker startup failed, and so did its cleanup");
			}
			throw error;
		}
		await this.#finished.promise;
	}

	/**
	 * Bind the endpoint, unless a shutdown has been requested. `in use` where a live server
	 * answers there: another broker serves the scope, and this one leaves it as it found it.
	 *
	 * shutdown() closes only the server it can see. One requested while the bind is pending (from
	 * a signal through the postmortem callback, or from a client the native listener accepted
	 * before the bind returned here) finds none and settles without it. So startup does not bind
	 * once a shutdown was requested, and closes a server whose bind returns after one instead of
	 * installing it. run() returns through the lease release only after this does, so the lease is
	 * never released while that server still listens.
	 */
	async #bind(): Promise<"bound" | "in use" | "shut down"> {
		if (this.#shuttingDown) return "shut down";
		let server: IpcServer;
		try {
			server = await IpcServer.listen(
				this.#endpoint,
				{ framing: "lines", maxFrameBytes: MAX_REQUEST_BYTES },
				socket => this.#accept(socket),
				// The native accept closes a peer it cannot show runs as this user (its credentials could not
				// be read, or name another uid): never in silence.
				reason =>
					logger.warn("Daemon broker refused a connection: its peer is not shown to run as this user", {
						endpoint: this.#endpoint,
						reason,
					}),
			);
		} catch (error) {
			const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
			if (code !== "EADDRINUSE") throw error;
			logger.warn("Daemon broker did not start: another process serves its endpoint", {
				endpoint: this.#endpoint,
				error: error instanceof Error ? error.message : String(error),
			});
			return "in use";
		}
		if (this.#shuttingDown) {
			await server.close();
			return "shut down";
		}
		this.#server = server;
		return "bound";
	}

	/** Serve requests on the bound endpoint, unless a shutdown has been requested meanwhile. */
	#serve(onListening?: () => void): void {
		if (this.#shuttingDown) return;
		this.#served = true;
		this.#serving.resolve();
		if (this.#runtimeDirIdentity) this.#watchEndpoint(this.#runtimeDirIdentity);
		this.#scheduleIdleShutdown();
		onListening?.();
	}

	async shutdown(): Promise<void> {
		if (this.#shuttingDown) return this.#finished.promise;
		this.#shuttingDown = true;
		// Requests that waited for the broker to serve go unanswered: their sockets close below.
		this.#serving.resolve();
		// Recovery adopts no further record once this is set, but the one it is adopting lands in
		// `#records` after the loop below would have passed it: its readiness poller would keep
		// running and its reaped state would go unwritten. Waiting lets the loop retire it like the
		// rest. A pending bind needs no wait: the one server it can produce, #bind closes itself.
		// A recovery failure is run()'s to report.
		await this.#recovery?.catch(() => undefined);
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		clearTimeout(this.#retireTimer);
		this.#retireTimer = undefined;
		clearInterval(this.#endpointTimer);
		this.#endpointTimer = undefined;
		// A start or restart in flight would launch after the list below is taken: a daemon no broker then stops
		// or names. From here each launch is refused (#refuseLaunchWhileShuttingDown); the wait lets one begun
		// before land in the list, and a refused one answer its caller before the sockets close below.
		if (this.#launches.size > 0) {
			const bound = Promise.withResolvers<void>();
			const waited = setTimeout(() => bound.resolve(), SHUTDOWN_LAUNCH_WAIT_MS);
			await Promise.race([Promise.allSettled([...this.#launches]), bound.promise]);
			clearTimeout(waited);
			// A refusal's answer is written as its handler's microtasks run, all of them before this.
			const drained = Promise.withResolvers<void>();
			setImmediate(() => drained.resolve());
			await drained.promise;
		}
		// Defence, not the repair of an observed failure: stopping a record does native process
		// and file work (terminating it, reading a detached daemon's log, closing its log) that
		// can reject. One record's failure must not leave the other records running, the server
		// bound, or `#finished` pending, which would strand run() and the lease release behind
		// it. The failure still rejects `#finished`, so run() and every caller here report it.
		const failures: unknown[] = [];
		// The records stop concurrently, each under the same grace: stopped one at a time, children
		// that ignore SIGTERM add a grace each, and the broker's exit grows with their number (five
		// such children took 13.6 s).
		await Promise.all(
			[...this.#records.values()].map(async record => {
				const detached = record.spec.detached && !record.stopRequested && record.snapshot.pid !== undefined;
				try {
					if (!detached && !terminalState(record.snapshot.state)) await this.#stopRecord(record, 2_000);
				} catch (error) {
					failures.push(error);
				}
				// The detached daemon outlives this broker and the next one recovers it from
				// metadata. Retire this broker's generation so a late exit or readiness
				// callback cannot settle the stale record over the new owner's metadata.
				if (detached) record.generation++;
				clearTimeout(record.restartTimer);
				clearTimeout(record.leaseIdleTimer);
				try {
					await record.log?.close();
				} catch (error) {
					failures.push(error);
				}
				await record.persistQueue;
			}),
		);
		// A stop that could not confirm its daemon ended (the kernel refused its signals, or it could not be
		// pinned) leaves the record not terminal, and its process may run on with no broker: each is named.
		// The record stays as it is, for the next broker's recovery to stop, and `omp ps` reads its process.
		const unconfirmed = [...this.#records.values()].filter(
			record => !terminalState(record.snapshot.state) && (!record.spec.detached || record.stopRequested),
		);
		if (unconfirmed.length > 0) {
			logger.warn("Daemon broker exits, but cannot confirm that these daemons ended", {
				daemons: unconfirmed.map(record => ({
					name: record.snapshot.name,
					pid: record.snapshot.pid,
					state: record.snapshot.state,
				})),
			});
		}
		this.#ownerSockets.clear();
		this.#leases.clear();
		this.#socketLeases.clear();
		this.#legacyLeases.clear();
		for (const socket of this.#sockets) socket.destroy();
		this.#sockets.clear();
		this.#clients.clear();
		try {
			await this.#server?.close();
		} catch (error) {
			failures.push(error);
		}
		if (failures.length === 0) this.#finished.resolve();
		else if (failures.length === 1) this.#finished.reject(failures[0]);
		else this.#finished.reject(new AggregateError(failures, "Daemon broker shutdown failed"));
		return this.#finished.promise;
	}

	#accept(socket: IpcConnection): void {
		// A broker that is shutting down serves no new client. shutdown() destroys the connections
		// it holds and then closes the server, and closing leaves accepted connections open. One
		// accepted after that point, while the close is pending or before a bind that was pending
		// at shutdown returns, would stay open and be served after the scope lease is released.
		// A retiring broker admits none either.
		if (this.#shuttingDown || this.#retiring) {
			socket.destroy();
			return;
		}
		this.#sockets.add(socket);
		let authenticated = false;
		let closed = false;
		// Oversized requests (> MAX_REQUEST_BYTES) close the connection natively.
		socket.start(
			line => {
				void this.#handleLine(
					socket,
					line,
					() => closed || socket.closed,
					() => {
						if (authenticated) return;
						// A broker that agreed to retire counted its clients when it agreed: a connection it
						// accepted before then and that authenticates now is refused, not served and then cut off.
						if (this.#retiring) throw new Error("Daemon broker is shutting down");
						authenticated = true;
						this.#clients.add(socket);
						clearTimeout(this.#idleTimer);
						this.#idleTimer = undefined;
					},
				);
			},
			() => {
				closed = true;
				this.#sockets.delete(socket);
				if (!authenticated) return;
				this.#clients.delete(socket);
				this.#dropSocketLeases(socket);
				// A retiring broker served no client but the one that asked it, which has now gone.
				if (this.#retiring) this.#shutdownOnRequest();
				else this.#scheduleIdleShutdown();
				for (const [owner, registration] of this.#ownerSockets) {
					if (registration.socket === socket) this.#ownerSockets.delete(owner);
				}
				// Nobody can read these answers any more; stop polling for them.
				for (const [requestId, inFlight] of this.#inFlight) {
					if (inFlight.socket !== socket) continue;
					this.#inFlight.delete(requestId);
					inFlight.controller.abort();
				}
			},
		);
	}

	/**
	 * Waits until this broker serves requests (see {@link run}): `false` when it shuts down instead.
	 * Throws an error that names why, sent as the request's answer, when recovery runs past
	 * {@link #recoveryWaitMs} or {@link MAX_WAITING_REQUESTS} requests already wait.
	 */
	async #awaitServing(): Promise<boolean> {
		if (!this.#served && !this.#shuttingDown) {
			if (this.#waitingRequests >= MAX_WAITING_REQUESTS) {
				throw new Error(
					`Daemon broker refused the request: ${MAX_WAITING_REQUESTS} requests already wait for its recovery`,
				);
			}
			this.#waitingRequests++;
			try {
				await Promise.race([this.#serving.promise, this.#recoveryOverdue.promise]);
			} finally {
				this.#waitingRequests--;
			}
		}
		if (this.#shuttingDown) return false;
		if (!this.#served) throw new Error(this.#overdueMessage());
		return true;
	}

	#overdueMessage(): string {
		return `Daemon recovery did not finish in ${this.#recoveryWaitMs / 1000} s`;
	}

	/**
	 * When `request`'s caller stops waiting for its answer, on this broker's monotonic clock
	 * (`performance.now()`), set once as its handler starts at `received`: from then on no step of the
	 * wall clock moves it. The time left is the caller's whole wait (`timeoutMs`), as if the request had
	 * been sent just now, and no more than its `deadline` less the wall clock now: a step forward since
	 * the send shortens it.
	 *
	 * A deadline further ahead than the whole wait shows that the wall clock stepped back after the send
	 * (between the send and a handler that read the frame late, say): the deadline is on the wall clock as
	 * it read before that step, so it is read against that one ({@link #wallLead}), and the time the frame
	 * waited unread counts. Both ends read the wall clock in whole ms (`Date.now()`), so a step back shows
	 * as a whole ms or more: the deadline is the sum of the sender's reading and a wait that can be
	 * fractional (what is left of a service's ready timeout, say), and that sum rounds, so with no step at
	 * all it can lie a fraction of a ms further ahead than the whole wait. A request sent after a step back
	 * carries a deadline on the new reading, and is timed by it.
	 *
	 * Limit: after a step back no larger than the time a request waited unread, its deadline lies within
	 * its whole wait, as one sent after the step: it is given up to the size of the step past its caller's
	 * deadline. And a request sent before a step back is read against the wall clock before every step back
	 * this broker has seen: after an earlier step back, it can be answered with the error though its caller
	 * still waits. `Infinity` where the request carries neither field (an older client).
	 */
	#expiry(request: DaemonWireRequest, received: number): number {
		const wall = Date.now();
		this.#wallLead = Math.max(this.#wallLead, wall - performance.now());
		const whole = request.timeoutMs ?? Infinity;
		if (request.deadline === undefined) return received + whole;
		const ahead = request.deadline - wall;
		// A whole ms or more: less is the rounding of the sender's sum.
		const left = ahead - whole >= 0.5 ? request.deadline - (this.#wallLead + received) : ahead;
		return received + Math.min(whole, Math.max(0, left));
	}

	/**
	 * Whether `request`'s caller has stopped waiting for it, logged when so.
	 *
	 * Its caller's deadline, `expiresAt` on the monotonic clock ({@link #expiry}), passed on a connection
	 * still open: this throws, which answers the request with an error.
	 *
	 * `closed`, which the handler passes only for a request that waited for startup: `true`, the
	 * request is dropped unanswered, since nothing can read an answer, and its connection is never
	 * counted as a client (its close was handled while it was none, so counted now it would stay
	 * counted).
	 */
	#callerLeft(request: DaemonWireRequest, id: string, received: number, expiresAt: number, closed: boolean): boolean {
		const now = performance.now();
		const why = closed
			? "its connection closed"
			: now >= expiresAt
				? request.timeoutMs === undefined
					? "its caller's deadline passed"
					: `its caller's ${request.timeoutMs} ms deadline passed`
				: undefined;
		if (why === undefined) return false;
		logger.warn(`Daemon broker dropped a request whose caller no longer waits: ${why}`, {
			id,
			op: request.operation.op,
			waitedMs: Math.round(now - received),
		});
		if (closed) return true;
		throw new Error(`Daemon ${request.operation.op} request expired before the broker acted on it`);
	}

	async #handleLine(
		socket: IpcConnection,
		line: string,
		isClosed: () => boolean,
		onAuthenticated: () => void,
	): Promise<void> {
		const received = performance.now();
		let id = "unknown";
		try {
			const decoded: unknown = JSON.parse(line);
			// Correlate before validating: an operation this broker cannot parse (a newer omp
			// reaching a broker that predates it) must fail the caller's request, not strand it
			// until the client-side timeout.
			if (isRecord(decoded) && typeof decoded.id === "string") id = decoded.id;
			const request = parseDaemonWireRequest(decoded);
			if (request.token !== this.#token) throw new Error("Daemon broker authentication failed");
			// A request whose caller no longer waits for its answer is refused before it acts or its connection
			// is counted as a client: each is held to its caller's deadline as the handler starts, and one that
			// waits for startup is checked again after the wait, for its deadline and its connection. One that did
			// not wait runs even where its sender has already closed its end (it half-closed, or wrote and exited).
			// A request admitted in time is not checked again: a start or restart held up before its launch can
			// still launch after its caller's deadline, and that launch is named (#warnLateLaunch).
			const expiresAt = this.#expiry(request, received);
			this.#callerLeft(request, id, received, expiresAt, false);
			const waits = !this.#served;
			// The endpoint is bound before recovery (see run()): a request waits for the records it adopts.
			if (!(await this.#awaitServing())) return;
			if (waits && this.#callerLeft(request, id, received, expiresAt, isClosed())) return;
			onAuthenticated();
			for (const owner of request.completionUnsubscribes ?? []) {
				const subscriptionId = this.#completionSubscriptions.get(owner);
				if (
					!this.#completionSubscriptions.has(owner) ||
					(subscriptionId !== undefined && subscriptionId !== request.completionSubscriptionId)
				) {
					continue;
				}
				this.#ownerSockets.delete(owner);
				this.#completionSubscriptions.delete(owner);
				await this.#setRecordCompletionCapability(owner, false);
				this.#pendingCompletions.delete(owner);
			}
			for (const completionId of request.completionAcks ?? []) {
				for (const [owner, pending] of this.#pendingCompletions) {
					const registration = this.#ownerSockets.get(owner);
					if (
						!registration ||
						registration.socket !== socket ||
						registration.subscriptionId !== request.completionSubscriptionId
					) {
						continue;
					}
					const completion = pending.get(completionId);
					if (!completion) continue;
					pending.delete(completionId);
					if (pending.size === 0) this.#pendingCompletions.delete(owner);
					const record = this.#records.get(completion.daemon.name);
					const index = record?.pendingCompletions.findIndex(item => item.completionId === completionId) ?? -1;
					if (record && index >= 0) {
						record.pendingCompletions.splice(index, 1);
						this.#persist(record);
						await record.persistQueue;
					}
				}
			}
			if (publishesCompletionOwners(request)) {
				const replayOwners = new Set(request.completionReplays ?? []);
				const activeOwners = new Set(request.owners ?? []);
				const detachedOwners = new Set(request.detachedOwners ?? []);
				const advertisedOwners = new Set([...activeOwners, ...detachedOwners]);
				for (const [owner, subscriptionId] of this.#completionSubscriptions) {
					if (subscriptionId !== request.completionSubscriptionId || advertisedOwners.has(owner)) continue;
					this.#ownerSockets.delete(owner);
					this.#completionSubscriptions.delete(owner);
					await this.#setRecordCompletionCapability(owner, false);
					this.#pendingCompletions.delete(owner);
				}
				for (const owner of activeOwners) {
					this.#completionSubscriptions.set(owner, request.completionSubscriptionId);
					await this.#setRecordCompletionCapability(owner, true);
					const previous = this.#ownerSockets.get(owner);
					this.#ownerSockets.set(owner, {
						socket,
						subscriptionId: request.completionSubscriptionId,
					});
					if (previous?.socket === socket && !replayOwners.has(owner)) continue;
					for (const completion of this.#pendingCompletions.get(owner)?.values() ?? []) {
						socket.send(JSON.stringify(completion));
					}
				}
				for (const owner of detachedOwners) {
					const subscriptionId = this.#completionSubscriptions.get(owner);
					if (this.#completionSubscriptions.has(owner) && subscriptionId !== request.completionSubscriptionId) {
						continue;
					}
					this.#completionSubscriptions.set(owner, request.completionSubscriptionId);
					await this.#setRecordCompletionCapability(owner, true);
					const registration = this.#ownerSockets.get(owner);
					if (registration?.subscriptionId === request.completionSubscriptionId) this.#ownerSockets.delete(owner);
				}
			}
			const abortable = request.operation.op === "wait" || request.operation.op === "logs";
			const controller = abortable ? new AbortController() : undefined;
			if (controller) this.#inFlight.set(id, { socket, controller });
			let result: DaemonRpcResult;
			try {
				result = await this.#dispatch(request.operation, socket, request.unitLeases === true, controller?.signal, {
					expiresAt,
					timeoutMs: request.timeoutMs,
				});
			} finally {
				if (controller && this.#inFlight.get(id)?.controller === controller) this.#inFlight.delete(id);
			}
			socket.send(JSON.stringify({ id, ok: true, result }));
			if (request.operation.op === "shutdown") setTimeout(() => this.#shutdownOnRequest(), 10);
			// A broker that agreed to retire shuts down once the asker has read this answer and closed (#accept).
			if (result.op === "retire" && result.retired) {
				this.#retireTimer = setTimeout(() => this.#shutdownOnRequest(), RETIRE_CLOSE_WAIT_MS);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!isClosed()) socket.send(JSON.stringify({ id, ok: false, error: message }));
		}
	}

	/** {@link shutdown} at a client's request. run() rejects with any failure; logging here keeps it handled. */
	#shutdownOnRequest(): void {
		this.shutdown().catch(error => {
			logger.warn("Daemon broker shutdown on request failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	async #dispatch(
		operation: DaemonOperation,
		socket: IpcConnection,
		unitLeases: boolean,
		signal?: AbortSignal,
		caller?: CallerWait,
	): Promise<DaemonRpcResult> {
		switch (operation.op) {
			case "ping":
				return {
					op: "ping",
					projectDir: this.#projectDir,
					pid: process.pid,
					processStart: this.#processStart,
					clients: this.#clients.size,
				};
			case "start":
				return this.#start(
					operation.spec,
					operation.owner,
					operation.replace,
					operation.awaitReady,
					undefined,
					caller,
				);
			case "open":
				return this.#open(operation, socket, caller);
			case "release": {
				const lease = this.#leases.get(operation.lease);
				if (lease?.socket === socket) this.#dropLease(operation.lease);
				return { op: "release" };
			}
			case "list": {
				await Promise.all([...this.#records.values()].map(record => this.#refreshDetached(record, "request")));
				if (!unitLeases) {
					// A rejected describe may race a creation: old clients can adopt from its list fallback.
					for (const record of this.#records.values()) this.#keepLegacyBrowser(record, socket);
				}
				return {
					op: "list",
					daemons: orderDaemonsForListing([...this.#records.values()].map(record => record.snapshot)),
				};
			}
			case "logs":
				return this.#logs(operation, signal);
			case "wait":
				if (!unitLeases) this.#keepLegacyBrowser(this.#record(operation.name), socket);
				return this.#wait(operation, signal);
			case "cancel": {
				const inFlight = this.#inFlight.get(operation.requestId);
				if (!inFlight || inFlight.socket !== socket) return { op: "cancel", cancelled: false };
				this.#inFlight.delete(operation.requestId);
				inFlight.controller.abort();
				return { op: "cancel", cancelled: true };
			}
			case "send":
				return this.#send(operation);
			case "stop": {
				const record = this.#record(operation.name);
				if (
					(operation.id === undefined || operation.id === record.snapshot.id) &&
					(operation.startedAt === undefined || operation.startedAt === record.snapshot.startedAt) &&
					(operation.generation === undefined || operation.generation === record.generation)
				) {
					await this.#stopRecord(record, operation.timeoutMs, record.generation);
				}
				return { op: "stop", daemon: record.snapshot };
			}
			case "restart":
				return this.#restart(operation.name, caller);
			case "mode":
				return this.#mode(operation, caller);
			case "describe": {
				const record = this.#record(operation.name);
				if (!unitLeases) this.#keepLegacyBrowser(record, socket);
				await this.#refreshDetached(record, "request");
				return { op: "describe", daemon: record.snapshot, spec: record.spec, generation: record.generation };
			}
			case "shutdown":
				return { op: "shutdown" };
			case "retire": {
				// The count and the decision are one step, with no await between them: a client counted here
				// is served on, and one that authenticates after it is refused (#accept). `clients` holds the
				// asker. Another process than the one the asker names (a broker that replaced it) stays.
				const clients = this.#clients.size;
				const named = operation.pid === process.pid && operation.processStart === this.#processStart;
				const retired = named && clients <= 1;
				if (retired) this.#retiring = true;
				return { op: "retire", retired, pid: process.pid, processStart: this.#processStart, clients };
			}
		}
	}

	async #open(request: DaemonOpenRequest, socket: IpcConnection, caller?: CallerWait): Promise<DaemonOpenResult> {
		const name = request.spec.name;
		let record: ManagedDaemon;
		let created = false;
		for (;;) {
			const starting = this.#startingNames.get(name);
			if (starting) {
				await starting;
				continue;
			}
			const existing = this.#records.get(name);
			if (existing) await this.#refreshDetached(existing, "request");
			// A start may have reserved or replaced the name while refresh yielded.
			if (this.#startingNames.has(name) || this.#records.get(name) !== existing) continue;
			if (request.id !== undefined || request.startedAt !== undefined || request.generation !== undefined) {
				if (
					!existing ||
					terminalState(existing.snapshot.state) ||
					existing.snapshot.state === "stopping" ||
					(request.id !== undefined && existing.snapshot.id !== request.id) ||
					(request.startedAt !== undefined && existing.snapshot.startedAt !== request.startedAt) ||
					(request.generation !== undefined && existing.generation !== request.generation)
				) {
					throw new Error(`Daemon ${name} no longer has the requested browser generation`);
				}
			}
			if (
				existing &&
				!terminalState(existing.snapshot.state) &&
				existing.snapshot.state !== "stopping" &&
				!request.replace
			) {
				record = existing;
			} else {
				const started = await this.#start(
					request.spec,
					request.owner,
					request.replace || existing?.snapshot.state === "stopping",
					false,
					request.policy,
					caller,
				);
				if (started.op !== "start") throw new Error(`Unexpected broker response ${started.op}`);
				const current = this.#records.get(name);
				if (!current || current.snapshot.id !== started.daemon.id) {
					throw new Error(`Daemon ${name} was replaced while opening`);
				}
				record = current;
				created = true;
			}
			break;
		}
		if (socket.closed) {
			this.#evaluateLeaseIdle(record);
			throw new Error("Browser lease connection closed while opening");
		}
		const lease = request.lease === false ? undefined : this.#addLease(record, socket);
		const generation = record.generation;
		let readyTimedOut = false;
		try {
			if (request.awaitReady !== false && record.spec.ready && !terminalState(record.snapshot.state)) {
				readyTimedOut = !(await this.#waitUntil(
					record,
					() =>
						record.generation !== generation ||
						record.snapshot.readyAt !== undefined ||
						terminalState(record.snapshot.state),
					record.spec.ready.timeoutMs,
				));
			}
			await record.persistQueue;
			if (record.generation !== generation) throw new Error(`Daemon ${name} was restarted while opening`);
			return { op: "open", daemon: { ...record.snapshot }, generation, lease, created, readyTimedOut };
		} catch (error) {
			if (lease !== undefined) this.#dropLease(lease);
			throw error;
		} finally {
			this.#evaluateLeaseIdle(record);
		}
	}

	/** Old clients cannot release an adoption; it lasts only while their socket does, plus reconnect grace. */
	#keepLegacyBrowser(record: ManagedDaemon, socket: IpcConnection): void {
		if (!record.leasePolicy || terminalState(record.snapshot.state) || socket.closed) return;
		let keepers = this.#legacyLeases.get(socket);
		if (keepers?.has(record)) return;
		if (!keepers) {
			keepers = new Set();
			this.#legacyLeases.set(socket, keepers);
		}
		keepers.add(record);
		this.#addLease(record, socket);
	}

	#addLease(record: ManagedDaemon, socket: IpcConnection): string {
		const id = crypto.randomUUID();
		this.#leases.set(id, { record, socket });
		record.leases.add(id);
		let leases = this.#socketLeases.get(socket);
		if (!leases) {
			leases = new Set();
			this.#socketLeases.set(socket, leases);
		}
		leases.add(id);
		this.#evaluateLeaseIdle(record);
		return id;
	}

	#dropLease(id: string): void {
		const lease = this.#leases.get(id);
		if (!lease) return;
		this.#leases.delete(id);
		const leases = this.#socketLeases.get(lease.socket);
		leases?.delete(id);
		if (leases?.size === 0) this.#socketLeases.delete(lease.socket);
		lease.record.leases.delete(id);
		this.#evaluateLeaseIdle(lease.record);
	}

	#dropSocketLeases(socket: IpcConnection): void {
		const graceUntil = performance.now() + DAEMON_RESUME_LEASE_GRACE_MS;
		for (const id of this.#socketLeases.get(socket) ?? []) {
			const record = this.#leases.get(id)?.record;
			if (record) record.leaseIdleNotBefore = Math.max(record.leaseIdleNotBefore ?? 0, graceUntil);
			this.#dropLease(id);
		}
		this.#socketLeases.delete(socket);
		this.#legacyLeases.delete(socket);
	}

	#leaseIdleEligible(record: ManagedDaemon): boolean {
		return (
			!this.#shuttingDown &&
			this.#records.get(record.spec.name) === record &&
			record.leasePolicy !== undefined &&
			!record.spec.persist &&
			!record.spec.detached &&
			record.leases.size === 0 &&
			!settledState(record.snapshot.state) &&
			record.snapshot.state !== "stopping"
		);
	}

	#evaluateLeaseIdle(record: ManagedDaemon): void {
		if (!this.#leaseIdleEligible(record)) {
			clearTimeout(record.leaseIdleTimer);
			record.leaseIdleTimer = undefined;
			return;
		}
		if (record.leaseIdleTimer !== undefined) return;
		const generation = record.generation;
		const delay = Math.max(record.leasePolicy!.idleMs, (record.leaseIdleNotBefore ?? 0) - performance.now());
		record.leaseIdleTimer = setTimeout(() => {
			record.leaseIdleTimer = undefined;
			if (!this.#leaseIdleEligible(record) || record.generation !== generation) return;
			record.leaseIdleNotBefore = undefined;
			void this.#stopRecord(record, 2_000, generation, true).catch(error =>
				logger.warn("Browser lease idle stop failed", {
					name: record.spec.name,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		}, delay);
	}

	async #start(
		spec: DaemonSpec,
		owner?: string,
		replace = false,
		awaitReady = true,
		leasePolicy?: DaemonLeasePolicy,
		caller?: CallerWait,
	): Promise<DaemonRpcResult> {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(spec.name)) {
			throw new Error("Daemon name must be 1-48 letters, numbers, dots, underscores, or hyphens");
		}
		if (spec.detached && spec.pty) {
			throw new Error("A detached daemon cannot allocate a PTY");
		}
		if (
			spec.pty &&
			process.platform === "win32" &&
			[".bat", ".cmd"].includes(path.extname(spec.application).toLowerCase())
		) {
			throw new Error('Windows batch files require application "cmd.exe" with the batch path after "/c"');
		}
		if (this.#startingNames.has(spec.name)) {
			throw new Error(`Daemon ${spec.name} is already starting`);
		}
		const reservation = Promise.withResolvers<void>();
		this.#startingNames.set(spec.name, reservation.promise);
		const launched = this.#launchBegins();
		let record: ManagedDaemon;
		try {
			const existing = this.#records.get(spec.name);
			if (existing) await this.#refreshDetached(existing, "request");
			if (existing && !terminalState(existing.snapshot.state)) {
				if (!replace) throw new Error(`Daemon ${spec.name} is already ${existing.snapshot.state}`);
				await this.#stopRecord(existing, 2_000);
				if (!terminalState(existing.snapshot.state)) throw new Error(`Daemon ${spec.name} did not stop`);
			}
			if (existing && existing.pendingCompletions.length > 0 && !replace) {
				throw new Error(`Daemon ${spec.name} has unacknowledged completion notifications`);
			}
			// The replaced generation's log writer must finish before its files are discarded.
			await existing?.log?.close();
			if (spec.ready?.log) {
				try {
					new RegExp(spec.ready.log, "u");
				} catch (error) {
					throw new Error(`Invalid readiness regex: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			const stat = await fs.stat(spec.cwd);
			if (!stat.isDirectory()) throw new Error(`Daemon cwd is not a directory: ${spec.cwd}`);
			const dir = path.join(this.#runtimeDir, "daemons", spec.name);
			const now = Date.now();
			record = {
				spec,
				snapshot: {
					name: spec.name,
					id: crypto.randomUUID(),
					state: "starting",
					createdAt: now,
					startedAt: now,
					restartCount: 0,
					outputBytes: 0,
					owner,
					persist: spec.persist,
					detached: spec.detached,
				},
				dir,
				log: await DaemonLog.create(dir),
				generation: 0,
				stopRequested: false,
				logReady: !spec.ready?.log,
				portReady: spec.ready?.port === undefined,
				readinessBuffer: "",
				outputOffset: 0,
				readyPattern: spec.ready?.log ? new RegExp(spec.ready.log, "u") : undefined,
				consecutiveFailures: 0,
				persistQueue: Promise.resolve(),
				completionCapable: owner !== undefined && this.#completionSubscriptions.has(owner),
				completionSubscriptionId: owner === undefined ? undefined : this.#completionSubscriptions.get(owner),
				pendingCompletions: replace ? (existing?.pendingCompletions ?? []) : [],
				pendingKills: [],
				leasePolicy,
				leases: new Set(),
			};
			syncReadyPending(record);
			// Past this start's last await: a shutdown from here waits for its launch, and its list then holds it.
			if (this.#shuttingDown) {
				// The log is new, and holds nothing.
				await record.log?.close();
				this.#refuseLaunchWhileShuttingDown(spec.name);
			}
			this.#records.set(spec.name, record);
		} catch (error) {
			launched();
			throw error;
		} finally {
			this.#startingNames.delete(spec.name);
			reservation.resolve();
		}
		try {
			await this.#launch(record);
		} finally {
			launched();
		}
		this.#warnLateLaunch(record, caller);
		let readyTimedOut = false;
		if (spec.ready && awaitReady && !terminalState(record.snapshot.state)) {
			// Wake on the sticky readyAt marker or any terminal state, not the live
			// state: a fast process flips starting→ready→exited within one poll
			// interval, so sampling `state === "ready"` never observes readiness even
			// though #markReady durably recorded readyAt. A pre-ready exit must also
			// wake the wait rather than block for the full timeout.
			const ready = await this.#waitUntil(
				record,
				() => record.snapshot.readyAt !== undefined || terminalState(record.snapshot.state),
				spec.ready.timeoutMs,
			);
			readyTimedOut = !ready;
		}
		await record.persistQueue;
		const launchedMsAgo = record.launchedAt === undefined ? undefined : performance.now() - record.launchedAt;
		return { op: "start", daemon: record.snapshot, readyTimedOut, launchedMsAgo };
	}

	/** Registers a launch in flight in {@link #launches}; the call it gives ends it. */
	#launchBegins(): () => void {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#launches.add(promise);
		return () => {
			this.#launches.delete(promise);
			resolve();
		};
	}

	/**
	 * Throws once this broker is shutting down, naming `name` in a warning and in the error, which the caller of a
	 * start or restart reads while its connection is open: shutdown() takes its record list once, so a daemon
	 * launched after that would run on with no broker to stop or name it.
	 */
	#refuseLaunchWhileShuttingDown(name: string): void {
		if (!this.#shuttingDown) return;
		const message = `Daemon broker is shutting down: ${name} was not launched`;
		logger.warn(message, { name });
		throw new Error(message);
	}

	/**
	 * Names `record`'s daemon, just launched, where its caller's deadline had passed by then: a request admitted in
	 * time (#handleLine) can be held up before its launch (by the stop of the daemon it replaces, the cwd check, or
	 * the log's creation). Its caller no longer waits for the answer, and the daemon runs, kept and listed as any.
	 */
	#warnLateLaunch(record: ManagedDaemon, caller: CallerWait | undefined): void {
		if (caller === undefined || performance.now() < caller.expiresAt || terminalState(record.snapshot.state)) return;
		const deadline =
			caller.timeoutMs === undefined ? "its caller's deadline" : `its caller's ${caller.timeoutMs} ms deadline`;
		logger.warn(`Daemon broker launched a daemon after ${deadline} passed: its caller no longer waits, and it runs`, {
			name: record.snapshot.name,
			pid: record.snapshot.pid,
			timeoutMs: caller.timeoutMs,
		});
	}

	async #launch(record: ManagedDaemon): Promise<void> {
		this.#refuseLaunchWhileShuttingDown(record.snapshot.name);
		record.generation++;
		const generation = record.generation;
		record.stopRequested = false;
		record.terminalSettled = undefined;
		record.snapshot.state = record.spec.ready ? "starting" : "running";
		record.snapshot.persist = record.spec.persist;
		record.snapshot.detached = record.spec.detached;
		record.snapshot.startedAt = Date.now();
		record.launchedAt = performance.now();
		record.snapshot.readyAt = undefined;
		record.snapshot.exitedAt = undefined;
		record.snapshot.exitCode = undefined;
		record.snapshot.exitReason = undefined;
		record.snapshot.groupRuns = undefined;
		record.snapshot.pid = undefined;
		record.snapshot.processStart = undefined;
		record.snapshot.readyMatch = undefined;
		record.logReady = !record.spec.ready?.log;
		record.portReady = record.spec.ready?.port === undefined;
		syncReadyPending(record);
		record.readinessBuffer = "";
		record.outputOffset = 0;
		this.#persist(record);
		try {
			if (record.spec.detached) await this.#launchDetached(record, generation);
			else if (record.spec.pty) await this.#launchPty(record, generation);
			else this.#launchPipe(record, generation);
			if (record.spec.ready?.port !== undefined) void this.#pollPort(record, generation, record.spec.ready);
			this.#markReady(record);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			record.log?.append(`Daemon launch failed: ${message}\n`);
			await this.#settle(record, generation, undefined, message);
		}
	}

	async #launchPty(record: ManagedDaemon, generation: number): Promise<void> {
		const session = new PtySession();
		record.pty = session;
		const options = {
			cwd: record.spec.cwd,
			env: managedDaemonEnv({ TERM: "xterm-256color", ...record.spec.env }),
			cols: DAEMON_PTY_COLUMNS,
			rows: DAEMON_PTY_ROWS,
		};
		// Nothing plays terminal for a supervised PTY, so a program probing for
		// cursor position or device attributes would block on the reply. Answer
		// the queries from the output stream and write the replies to its stdin.
		//
		// On Windows ConPTY sits in between and forwards a program's probes
		// rather than answering them (current conhost leaves replies to the
		// terminal; older builds answer from the console buffer and never put
		// the probe on this stream). ConPTY also sends queries of its own and
		// consumes their replies: device attributes at session start and cursor
		// resyncs later, all answered here. The one exception is its
		// INHERIT_CURSOR handshake, the first `CSI 6 n` on the stream, which the
		// PTY layer answers before the child owns stdin
		// (crates/pi-natives/src/pty.rs). ConPTY consumes one report for it;
		// replying again would put a second report on the program's stdin,
		// where the console decodes it as a keypress.
		const responder = new TerminalQueryResponder({ hostCursorHandshake: process.platform === "win32" });
		const onChunk = (error: Error | null, chunk: string): void => {
			if (generation !== record.generation) return;
			if (error) record.log?.append(`PTY output error: ${error.message}\n`);
			if (!chunk) return;
			const reply = responder.feed(chunk);
			if (reply) {
				try {
					session.write(reply);
				} catch {
					// The PTY may exit between emitting its final output and receiving the reply.
				}
			}
			this.#onOutput(record, generation, chunk);
		};
		const started = Promise.withResolvers<number | undefined>();
		const onStart = (error: Error | null, pid: number): void => {
			if (error) {
				record.log?.append(`PTY startup callback failed: ${error.message}\n`);
				started.resolve(undefined);
				return;
			}
			started.resolve(Number.isSafeInteger(pid) && pid > 0 ? pid : undefined);
		};
		let run: Promise<PtyRunResult>;
		if (process.platform === "win32") {
			run = session.startArgv(
				{
					application: record.spec.application,
					args: record.spec.args,
					...options,
				},
				onChunk,
				onStart,
			);
		} else {
			const argv = [record.spec.application, ...record.spec.args];
			const command = `exec ${quotePosixArgv(argv)}`;
			const shell = procmgr.getShellConfig().shell;
			run = session.start({ command, shell, ...options }, onChunk, onStart);
		}
		void run.then(
			async result => {
				await this.#onPtyExit(record, generation, result);
				started.resolve(undefined);
			},
			async error => {
				await this.#settle(record, generation, undefined, error instanceof Error ? error.message : String(error));
				started.resolve(undefined);
			},
		);

		const pid = await started.promise;
		if (pid !== undefined && generation === record.generation) {
			record.snapshot.pid = pid;
			record.snapshot.processStart = startMarkOf(pid);
			this.#persist(record);
		}
	}

	#launchPipe(record: ManagedDaemon, generation: number): void {
		const process = Bun.spawn([record.spec.application, ...record.spec.args], {
			cwd: record.spec.cwd,
			env: managedDaemonEnv(record.spec.env),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			...DAEMON_SPAWN_OPTIONS,
		});
		record.process = process;
		record.input = process.stdin;
		record.snapshot.pid = process.pid;
		record.snapshot.processStart = startMarkOf(process.pid);
		this.#persist(record);
		const stdout = this.#drain(record, generation, process.stdout);
		const stderr = this.#drain(record, generation, process.stderr);
		void Promise.all([stdout, stderr, process.exited])
			.then(([, , exitCode]) => this.#settle(record, generation, exitCode))
			.catch(error =>
				this.#settle(record, generation, undefined, error instanceof Error ? error.message : String(error)),
			);
	}

	async #launchDetached(record: ManagedDaemon, generation: number): Promise<void> {
		const logPath = path.join(record.dir, LOG_FILE);
		const output = await fs.open(logPath, "a", 0o600);
		try {
			const process = Bun.spawn([record.spec.application, ...record.spec.args], {
				cwd: record.spec.cwd,
				env: managedDaemonEnv(record.spec.env),
				stdio: ["ignore", output.fd, output.fd],
				...DAEMON_SPAWN_OPTIONS,
			});
			record.process = process;
			record.snapshot.pid = process.pid;
			record.snapshot.processStart = startMarkOf(process.pid);
			this.#persist(record);
			process.unref();
			void process.exited
				.then(exitCode => this.#settle(record, generation, exitCode))
				.catch(error =>
					this.#settle(record, generation, undefined, error instanceof Error ? error.message : String(error)),
				);
		} finally {
			await output.close();
		}
	}

	async #drain(record: ManagedDaemon, generation: number, stream: ReadableStream<Uint8Array>): Promise<void> {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (generation === record.generation)
					this.#onOutput(record, generation, decoder.decode(value, { stream: true }));
			}
			const tail = decoder.decode();
			if (tail && generation === record.generation) this.#onOutput(record, generation, tail);
		} finally {
			reader.releaseLock();
		}
	}

	#onOutput(record: ManagedDaemon, generation: number, raw: string): void {
		if (generation !== record.generation) return;
		const output = raw.toWellFormed();
		const text = record.log?.append(output) ?? output;
		record.snapshot.outputBytes += Buffer.byteLength(text, "utf8");
		this.#trackOutput(record, generation, sanitizeText(text));
	}

	async #readDetachedOutput(record: ManagedDaemon, generation: number): Promise<void> {
		if (!record.spec.detached || generation !== record.generation) return;
		const logPath = path.join(record.dir, LOG_FILE);
		let size: number;
		try {
			size = (await fs.stat(logPath)).size;
		} catch (error) {
			if (isEnoent(error)) return;
			throw error;
		}
		if (size < record.outputOffset) record.outputOffset = 0;
		if (size === record.outputOffset) return;
		const file = Bun.file(logPath);
		const raw = await file.slice(record.outputOffset, size).text();
		if (generation !== record.generation) return;
		record.outputOffset = size;
		record.snapshot.outputBytes = size;
		this.#trackOutput(record, generation, sanitizeText(raw));
	}

	#trackOutput(record: ManagedDaemon, generation: number, text: string): void {
		if (generation !== record.generation) return;
		record.readinessBuffer = (record.readinessBuffer + text).slice(-READINESS_BUFFER_CHARS);
		if (!record.logReady && record.readyPattern) {
			const match = record.readyPattern.exec(record.readinessBuffer);
			if (match) {
				record.logReady = true;
				record.snapshot.readyMatch = match[0].slice(0, 500);
				syncReadyPending(record);
			}
		}
		this.#markReady(record);
	}

	/**
	 * Brings `record` up to date with its process: writes the record again if
	 * its last write failed (a settled record too: the write of its exit), then,
	 * unless it settled, reads a start mark it could not read at spawn
	 * ({@link #refreshMark}), retries the kills it could not pin the daemon for
	 * ({@link ManagedDaemon.pendingKills}), and, for a detached daemon this
	 * broker does not hold, reads its output and settles it once it is gone.
	 *
	 * `retry` is who asks: a `"request"` (`list`, `stop`, `send`, …) tries a
	 * failed write again at once; a `"poll"` (the recovered-detached monitor,
	 * a request's wait loop) only once {@link persistRetryDelay} has passed
	 * since the last failure, so a disk that stays full is not written to at
	 * each poll.
	 */
	async #refreshDetached(record: ManagedDaemon, retry: "request" | "poll"): Promise<void> {
		// A failed write (a full or read-only disk) left `persistedMeta` unset:
		// what only memory holds, a mark read at refresh or the exit a record
		// settled with among it, is written again until a write succeeds.
		const retryAt = record.persistFailure?.retryAt ?? 0;
		if (record.persistedMeta === undefined && (retry === "request" || performance.now() >= retryAt)) {
			this.#persist(record);
			await record.persistQueue;
		}
		if (settledState(record.snapshot.state)) return;
		await this.#refreshMark(record);
		if (record.pendingKills.length > 0 && (await this.#retryPendingKills(record))) return;
		if (!record.spec.detached) return;
		const generation = record.generation;
		await this.#readDetachedOutput(record, generation);
		if (generation !== record.generation || record.process) return;
		if (pinDaemon(record.snapshot).kind !== "gone") return;
		await this.#settle(record, generation);
	}

	/**
	 * {@link markOwnChild}: a mark read for the broker's own child is given to
	 * the pending kills of the same daemon, which then pin it, and persisted
	 * before this returns: a request that refreshed the record (`list`, `stop`,
	 * `send`) replies once the write is done or has failed (logged once), so a
	 * broker that dies right after a write that succeeded cannot lose the mark
	 * again (its successor could not read it: the daemon is no longer that
	 * broker's child). A write that failed is made again at the next request,
	 * or at a poll once {@link persistRetryDelay} has passed.
	 */
	async #refreshMark(record: ManagedDaemon): Promise<void> {
		if (!markOwnChild(record)) return;
		for (const pending of record.pendingKills) {
			if (pending.generation === record.generation && pending.target.pid === record.snapshot.pid) {
				pending.target.processStart ??= record.snapshot.processStart;
			}
		}
		this.#persist(record);
		await record.persistQueue;
	}

	/**
	 * Retries every pending kill of `record`, each one retry at a time; `true`
	 * while one for the current generation is still pending (its daemon runs
	 * unpinned, or survived the kill) or once that generation's recovered
	 * record was reaped, `false` when the current generation is the caller's
	 * to refresh as usual (a stopped daemon gone settles as any).
	 */
	async #retryPendingKills(record: ManagedDaemon): Promise<boolean> {
		const results = await Promise.all(
			record.pendingKills.map(pending => {
				pending.attempt ??= this.#attemptPendingKill(record, pending).finally(() => {
					pending.attempt = undefined;
				});
				return pending.attempt;
			}),
		);
		return results.some(Boolean);
	}

	/**
	 * One retry of `pending` (see {@link #retryPendingKills}). A refused kill stays pending, logged: it
	 * runs from a refresh, which a poll can make, so the next refresh tries it again. A daemon the kernel
	 * refuses this broker's signals for (signal 0 gives `EPERM`, as for a process of another user, which
	 * Linux pins all the same) stays pending at once: its terminate would only wait out its whole grace
	 * and hold each refresh (`list`, a stop's wait) that long.
	 */
	async #attemptPendingKill(record: ManagedDaemon, pending: PendingKill): Promise<boolean> {
		const current = (): boolean => pending.generation === record.generation;
		const pin = pinDaemon(pending.target);
		if (pin.kind === "unpinned") return current();
		if (pin.kind === "pinned") {
			const refusal = signalRefusal(pending.target.pid);
			if (refusal !== undefined && refusal !== "ESRCH") return current();
			// The group it leads, read while it runs.
			const processGroup = pin.process.groupId() ?? pin.process.pid;
			let ended: boolean;
			try {
				ended = await pin.process.terminate({
					group: true,
					gracefulMs: pending.gracefulMs,
					timeoutMs: pending.timeoutMs,
				});
			} catch (error) {
				logger.warn("Daemon kill refused; it stays pending", {
					name: record.snapshot.name,
					error: error instanceof Error ? error.message : String(error),
				});
				return current();
			}
			if (pin.process.status() === "running") {
				logger.warn("Daemon broker could not end a daemon whose kill is pending, which runs: it stays pending", {
					name: record.snapshot.name,
					pid: pin.process.pid,
					processGroup,
				});
				return current();
			}
			if (!ended) {
				const note = groupOutlived(record.snapshot.name, pin.process.pid, processGroup);
				if (current()) {
					record.snapshot.groupRuns = note;
					this.#persist(record);
				}
			}
		}
		const at = record.pendingKills.indexOf(pending);
		if (at < 0) return current();
		record.pendingKills.splice(at, 1);
		if (!current() || !pending.reap) return false;
		this.#reapRecovered(record, pending.reap.completion);
		return true;
	}

	/**
	 * Reaps a recovered record whose daemon was killed or is gone, as recovery
	 * reaps one that died with the previous broker ({@link reapRecoveredSnapshot}),
	 * publishing its completion when `completion` (a daemon that was running,
	 * not stopping) and no earlier one is pending.
	 */
	#reapRecovered(record: ManagedDaemon, completion: boolean): void {
		const { snapshot } = record;
		if (!reapRecoveredSnapshot(snapshot, Date.now())) return;
		if (completion && record.completionCapable && snapshot.owner && record.pendingCompletions.length === 0) {
			const notification: DaemonCompletionNotification = {
				event: "daemon-completed",
				completionId: crypto.randomUUID(),
				owner: snapshot.owner,
				daemon: { ...snapshot },
			};
			record.pendingCompletions.push(notification);
			this.#notifyCompletion(notification);
		}
		this.#persist(record);
		// The reaped record may have been the last live persistent daemon.
		this.#scheduleIdleShutdown();
	}

	async #monitorRecoveredDetached(record: ManagedDaemon, generation: number): Promise<void> {
		while (!this.#shuttingDown && generation === record.generation && !settledState(record.snapshot.state)) {
			await Bun.sleep(RECOVERED_REFRESH_MS);
			if (this.#shuttingDown || generation !== record.generation) return;
			await this.#refreshDetached(record, "poll");
		}
	}

	async #pollPort(record: ManagedDaemon, generation: number, ready: DaemonReadySpec): Promise<void> {
		const host = ready.host ?? "127.0.0.1";
		const port = ready.port;
		if (port === undefined) return;
		while (generation === record.generation && !terminalState(record.snapshot.state)) {
			if (await connectPort(host, port)) {
				record.portReady = true;
				syncReadyPending(record);
				this.#markReady(record);
				return;
			}
			await Bun.sleep(100);
		}
	}

	#markReady(record: ManagedDaemon): void {
		if (!record.spec.ready || record.snapshot.state !== "starting") return;
		if (!record.logReady || !record.portReady) return;
		record.snapshot.state = "ready";
		record.snapshot.readyAt = Date.now();
		this.#persist(record);
	}

	async #onPtyExit(record: ManagedDaemon, generation: number, result: PtyRunResult): Promise<void> {
		return this.#settle(record, generation, result.exitCode, result.timedOut ? "timed out" : undefined);
	}

	#notifyCompletion(completion: DaemonCompletionNotification): void {
		const pending = this.#pendingCompletions.get(completion.owner) ?? new Map<string, DaemonCompletionNotification>();
		pending.set(completion.completionId, completion);
		this.#pendingCompletions.set(completion.owner, pending);
		const registration = this.#ownerSockets.get(completion.owner);
		if (!registration || registration.socket.closed) return;
		registration.socket.send(JSON.stringify(completion));
	}

	async #settle(record: ManagedDaemon, generation: number, exitCode?: number, error?: string): Promise<void> {
		// `restarting` is a settled state (child exited, relaunch timer armed). Any op that
		// runs #refreshDetached on such a record must not re-settle it: re-entry double-counts
		// restartCount and overwrites record.restartTimer, orphaning the armed timer so it fires
		// after stop() and resurrects the daemon (issue #6852).
		if (generation !== record.generation || settledState(record.snapshot.state)) return;
		await this.#readDetachedOutput(record, generation);
		// The output read yields, so a concurrent refresh may settle this generation first.
		if (generation !== record.generation || settledState(record.snapshot.state)) return;
		clearTimeout(record.leaseIdleTimer);
		record.leaseIdleTimer = undefined;
		record.process = undefined;
		record.input = undefined;
		record.pty = undefined;
		record.snapshot.pid = undefined;
		record.snapshot.processStart = undefined;
		record.snapshot.exitedAt = Date.now();
		record.snapshot.exitCode = exitCode;
		record.snapshot.exitReason = error;
		record.snapshot.readyPending = undefined;
		const failed = error !== undefined || (exitCode !== undefined && exitCode !== 0);
		const shouldRestart =
			!record.stopRequested &&
			(record.spec.restart === "always" || (record.spec.restart === "on-failure" && failed));
		if (shouldRestart && !this.#shuttingDown) {
			// The monotonic clock, so that a step of the wall clock during the run
			// neither counts a long run as a crash nor a crash as a long run.
			const uptime =
				record.launchedAt === undefined
					? Date.now() - record.snapshot.startedAt
					: performance.now() - record.launchedAt;
			record.consecutiveFailures = uptime >= 30_000 ? 0 : record.consecutiveFailures + 1;
			record.snapshot.restartCount++;
			// Readiness belongs to the exited generation; clear it before the backoff
			// so start / for:"ready" waits don't treat a dead service as ready during
			// the restart window (readyAt is re-set by #launch once the child is up).
			record.snapshot.readyAt = undefined;
			record.snapshot.readyMatch = undefined;
			record.snapshot.state = "restarting";
			const delay = Math.min(
				this.#restartBackoffBaseMs * 2 ** Math.min(record.consecutiveFailures, 5),
				RESTART_MAX_DELAY_MS,
			);
			record.log?.append(
				`\n[daemon exited${exitCode === undefined ? "" : ` with code ${exitCode}`}; restarting in ${delay}ms]\n`,
			);
			this.#persist(record);
			record.restartTimer = setTimeout(() => {
				record.restartTimer = undefined;
				const launched = this.#launchBegins();
				void this.#launch(record)
					.catch(async () => {
						// Refused, named in its warning: the broker shuts down. The record ends as one stopped in its backoff.
						record.stopRequested = true;
						record.snapshot.state = "exited";
						record.snapshot.exitedAt = Date.now();
						record.terminalSettled = this.#publishTerminal(record);
						await record.terminalSettled;
					})
					.catch(error => {
						logger.warn("Daemon broker could not record a relaunch it refused", {
							name: record.snapshot.name,
							error: error instanceof Error ? error.message : String(error),
						});
					})
					.finally(launched);
			}, delay);
			return;
		}
		record.snapshot.state = failed && !record.stopRequested ? "failed" : "exited";
		record.terminalSettled = this.#publishTerminal(record);
		await record.terminalSettled;
	}

	async #publishTerminal(record: ManagedDaemon): Promise<void> {
		const completion =
			record.snapshot.owner !== undefined &&
			!record.stopRequested &&
			this.#completionSubscriptions.has(record.snapshot.owner)
				? ({
						event: "daemon-completed",
						completionId: crypto.randomUUID(),
						owner: record.snapshot.owner,
						daemon: { ...record.snapshot },
					} satisfies DaemonCompletionNotification)
				: undefined;
		if (completion) record.pendingCompletions.push(completion);
		this.#persist(record);
		await record.log?.close();
		record.log = undefined;
		await record.persistQueue;
		if (
			completion &&
			this.#completionSubscriptions.has(completion.owner) &&
			record.pendingCompletions.some(pending => pending.completionId === completion.completionId)
		) {
			this.#notifyCompletion(completion);
		}
		// Terminal settlement can free the last live persistent daemon. The idle
		// timer that fired while that daemon was alive returned without rearming
		// (see #scheduleIdleShutdown), so rearm here or the broker, its endpoint,
		// timers, and record maps stay alive forever after the daemon exits. The
		// timer re-checks clients, remaining live persistent records, and detached
		// project presence before it shuts anything down.
		this.#scheduleIdleShutdown();
	}

	async #logs(operation: Extract<DaemonOperation, { op: "logs" }>, signal?: AbortSignal): Promise<DaemonRpcResult> {
		const record = this.#record(operation.name);
		await this.#refreshDetached(record, "request");
		const cursor = operation.cursor ?? record.snapshot.outputBytes;
		let timedOut = false;
		if (operation.follow && record.snapshot.outputBytes <= cursor && !terminalState(record.snapshot.state)) {
			const changed = await this.#waitUntil(
				record,
				() => record.snapshot.outputBytes > cursor || terminalState(record.snapshot.state),
				operation.timeoutMs,
				signal,
			);
			if (signal?.aborted) throw new Error(`Daemon ${operation.name} logs request cancelled`);
			timedOut = !changed;
		}
		const lines = Math.max(1, Math.min(1_000, Math.floor(operation.lines)));
		const output = record.log
			? await record.log.read(operation.head, lines, record.snapshot.outputBytes, operation.grep)
			: await DaemonLog.readFiles(
					path.join(record.dir, LOG_FILE),
					path.join(record.dir, PREVIOUS_LOG_FILE),
					operation.head,
					lines,
					record.snapshot.outputBytes,
					operation.grep,
				);
		const terminalOutput = record.spec.pty && operation.grep === undefined ? output.terminalOutput : undefined;
		const terminalRows =
			terminalOutput !== undefined && operation.renderTerminalRows === true
				? await renderTerminalOutput(terminalOutput, { head: operation.head, maxRows: lines })
				: undefined;
		return {
			op: "logs",
			name: record.snapshot.name,
			text: output.text,
			terminalRows,
			terminalText:
				terminalOutput !== undefined && (operation.renderTerminalRows !== true || terminalRows === undefined)
					? terminalOutput
					: undefined,
			cursor: output.cursor,
			timedOut,
			state: record.snapshot.state,
		};
	}

	async #wait(operation: Extract<DaemonOperation, { op: "wait" }>, signal?: AbortSignal): Promise<DaemonRpcResult> {
		const record = this.#record(operation.name);
		// A wait observes exactly one launch generation. Automatic or explicit
		// relaunches reuse the managed record, so polling the record without this
		// binding can hang past an exit or consume the replacement's output.
		const boundGeneration = record.generation;
		await this.#refreshDetached(record, "request");
		let matched: string | undefined;
		let pattern: RegExp | undefined;
		if (operation.pattern) {
			try {
				pattern = new RegExp(operation.pattern, "u");
			} catch (error) {
				throw new Error(`Invalid wait regex: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		// Readiness was actually observed: the sticky readyAt survives a fast
		// ready→exit, a live "ready" state, or a "running" daemon with no ready spec.
		const readyObserved = (): boolean =>
			record.snapshot.readyAt !== undefined ||
			record.snapshot.state === "ready" ||
			(record.snapshot.state === "running" && !record.spec.ready);
		const generationEnded = (): boolean =>
			record.generation !== boundGeneration || record.snapshot.state === "restarting";
		const condition = (): boolean => {
			if (generationEnded()) return true;
			if (pattern) {
				const match = pattern.exec(record.readinessBuffer);
				if (match) {
					matched = match[0].slice(0, 500);
					return true;
				}
				// No further output can arrive once the process is gone; blocking
				// for the full window would hide the exit behind a bogus timeout.
				return terminalState(record.snapshot.state);
			}
			if (operation.for === "exit") return terminalState(record.snapshot.state);
			// Wake on observed readiness or any terminal state so the wait never
			// blocks for the full timeout; success is judged by readyObserved below.
			return readyObserved() || terminalState(record.snapshot.state);
		};
		const woke = condition() || (await this.#waitUntil(record, condition, operation.timeoutMs, signal));
		if (signal?.aborted) throw new Error(`Daemon ${operation.name} wait cancelled`);
		if (generationEnded()) {
			const exit = record.snapshot.exitCode === undefined ? "" : ` with exit code ${record.snapshot.exitCode}`;
			throw new Error(
				`Daemon ${operation.name} generation ${boundGeneration} exited${exit}; ` +
					"the wait was rejected instead of continuing against a replacement generation",
			);
		}
		// A for:"ready" wait that woke on a terminal exit without ever observing
		// readiness is still "not ready" — surface it as timed out so callers and the
		// renderer don't chain work against a dead process.
		const timedOut = operation.for === "ready" && !pattern ? !readyObserved() : !woke;
		// The terminal state is visible before its log, metadata, and owner completion are published.
		if (terminalState(record.snapshot.state)) await record.terminalSettled;
		return { op: "wait", daemon: record.snapshot, matched, timedOut };
	}

	async #send(operation: Extract<DaemonOperation, { op: "send" }>): Promise<DaemonRpcResult> {
		const record = this.#record(operation.name);
		await this.#refreshDetached(record, "request");
		if (terminalState(record.snapshot.state) || record.snapshot.state === "stopping") {
			throw new Error(`Daemon ${operation.name} is ${record.snapshot.state}`);
		}
		if (operation.data === undefined && operation.signal === undefined) {
			throw new Error("send requires data or signal");
		}
		if (operation.data !== undefined) {
			if (record.pty) record.pty.write(operation.data);
			else if (record.input) {
				// PTYs interpret Enter as CR; pipe-backed shells require LF to end a line.
				record.input.write(operation.data.endsWith("\r") ? `${operation.data.slice(0, -1)}\n` : operation.data);
				await record.input.flush();
			} else throw new Error(`Daemon ${operation.name} stdin is unavailable`);
		}
		if (operation.signal) {
			if (process.platform === "win32" && record.pty) {
				if (operation.signal === "SIGINT") record.pty.write("\u0003");
				else record.pty.kill();
			} else {
				await this.#refreshMark(record);
				const pin = pinDaemon(record.snapshot);
				if (pin.kind === "unpinned") {
					throw new Error(
						pin.denied === undefined
							? `Daemon ${operation.name} runs, but cannot be pinned to signal it now`
							: `Daemon ${operation.name} runs, but this broker may not signal it (${pin.denied})`,
					);
				}
				if (pin.kind === "gone") throw new Error(`Daemon ${operation.name} process is unavailable`);
				// No process took the signal. Linux pins a process of another user (`pidfd_open` asks no
				// permission) and then refuses each signal to it: the caller is told, never answered as sent.
				if (pin.process.killTree(SIGNAL_NUMBER[operation.signal]) === 0) {
					const refusal = signalRefusal(pin.process.pid);
					const why =
						refusal === undefined
							? "no process of it took the signal"
							: refusal === "ESRCH"
								? "its process has ended"
								: `the kernel refused it (${refusal})`;
					throw new Error(`Daemon ${operation.name} did not receive ${operation.signal}: ${why}`);
				}
			}
		}
		return { op: "send", daemon: record.snapshot };
	}

	async #stopRecord(record: ManagedDaemon, timeoutMs: number, generation?: number, idle = false): Promise<void> {
		await this.#refreshDetached(record, "request");
		if (generation !== undefined && record.generation !== generation) return;
		// Refresh yields: a new owner may have acquired a lease while this idle stop was waiting.
		if (idle && !this.#leaseIdleEligible(record)) return;
		if (terminalState(record.snapshot.state)) return;
		clearTimeout(record.leaseIdleTimer);
		record.leaseIdleTimer = undefined;
		record.stopRequested = true;
		if (record.restartTimer) {
			clearTimeout(record.restartTimer);
			record.restartTimer = undefined;
			record.snapshot.state = "exited";
			record.snapshot.exitedAt = Date.now();
			record.terminalSettled = this.#publishTerminal(record);
			await record.terminalSettled;
			return;
		}
		record.snapshot.state = "stopping";
		this.#persist(record);
		const pin = pinDaemon(record.snapshot);
		// A process that may run on after this keeps a pending kill (see #attemptPendingKill), made through
		// a pin at a later refresh (the wait below refreshes), never by its pid: one not pinnable now (no
		// descriptor left), or one that outlived its terminate. That one the kernel refused the signals of (a
		// process of another user: Linux pins one, since `pidfd_open` asks no permission, and refuses each
		// signal to it), or it did not end in time: either way it runs, and is never taken for gone.
		let runsOn = pin.kind === "unpinned" && record.pty === undefined;
		if (pin.kind === "pinned") {
			// The group it leads (a daemon starts in a group of its own), read while it runs.
			const processGroup = pin.process.groupId() ?? pin.process.pid;
			const killed = record.generation;
			const ended = await pin.process.terminate({
				group: true,
				gracefulMs: timeoutMs,
				timeoutMs: timeoutMs + 1_000,
			});
			runsOn = !ended && pin.process.status() === "running";
			if (runsOn) {
				logger.warn("Daemon broker could not end a daemon it stopped, which runs: its kill stays pending", {
					name: record.snapshot.name,
					pid: pin.process.pid,
					processGroup,
					refusal: signalRefusal(pin.process.pid),
				});
			} else if (!ended) {
				const note = groupOutlived(record.snapshot.name, pin.process.pid, processGroup);
				if (record.generation === killed) {
					record.snapshot.groupRuns = note;
					this.#persist(record);
				}
			}
		} else if (record.pty) {
			record.pty.kill();
		}
		if (
			runsOn &&
			record.snapshot.pid !== undefined &&
			!record.pendingKills.some(pending => pending.target.pid === record.snapshot.pid)
		) {
			record.pendingKills.push({
				target: { pid: record.snapshot.pid, processStart: record.snapshot.processStart },
				generation: record.generation,
				gracefulMs: timeoutMs,
				timeoutMs: timeoutMs + 1_000,
			});
		}
		const settled = await this.#waitUntil(record, () => terminalState(record.snapshot.state), timeoutMs + 1_000);
		if (!settled && record.pty) record.pty.kill();
	}

	async #restart(name: string, caller?: CallerWait): Promise<DaemonRpcResult> {
		const record = this.#record(name);
		const launched = this.#launchBegins();
		try {
			await this.#stopRecord(record, 2_000);
			// One that runs on (its kill pending) is not launched again beside itself.
			if (!terminalState(record.snapshot.state)) throw new Error(`Daemon ${name} did not stop`);
			await record.log?.close();
			record.log = await DaemonLog.open(record.dir);
			record.stopRequested = false;
			// Settled history does not need subscription writes, but a new generation
			// must persist the owner's current capability for crash recovery.
			const owner = record.snapshot.owner;
			record.completionCapable = owner !== undefined && this.#completionSubscriptions.has(owner);
			record.completionSubscriptionId = owner === undefined ? undefined : this.#completionSubscriptions.get(owner);
			await this.#launch(record);
		} finally {
			launched();
		}
		this.#warnLateLaunch(record, caller);
		await record.persistQueue;
		this.#evaluateLeaseIdle(record);
		return { op: "restart", daemon: record.snapshot };
	}

	async #mode(operation: Extract<DaemonOperation, { op: "mode" }>, caller?: CallerWait): Promise<DaemonRpcResult> {
		const record = this.#record(operation.name);
		await this.#refreshDetached(record, "request");
		if (terminalState(record.snapshot.state) || record.snapshot.state === "stopping") {
			throw new Error(`Daemon ${operation.name} is ${record.snapshot.state}`);
		}
		if (operation.mode === "detached") {
			if (!record.spec.detached) {
				record.spec = { ...record.spec, detached: true, pty: false, persist: true };
				await this.#restart(operation.name, caller);
			}
		} else {
			if (record.spec.detached && operation.mode === "session") {
				throw new Error(`Detached daemon ${operation.name} must remain persistent`);
			}
			record.spec = { ...record.spec, persist: operation.mode === "persist" };
			record.snapshot.persist = record.spec.persist;
			this.#persist(record);
		}
		this.#evaluateLeaseIdle(record);
		await record.persistQueue;
		return { op: "mode", daemon: record.snapshot };
	}

	async #waitUntil(
		record: ManagedDaemon,
		condition: () => boolean,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<boolean> {
		// The monotonic clock: a step of the wall clock neither holds a wait past its
		// timeout nor ends it early.
		const deadline = performance.now() + Math.max(0, timeoutMs);
		while (performance.now() < deadline) {
			if (signal?.aborted) return condition();
			await this.#refreshDetached(record, "poll");
			if (condition()) return true;
			if (this.#shuttingDown && terminalState(record.snapshot.state)) return condition();
			await Bun.sleep(50);
		}
		await this.#refreshDetached(record, "poll");
		return condition();
	}

	#record(name: string): ManagedDaemon {
		const record = this.#records.get(name);
		if (record) return record;
		const names = [...this.#records.keys()];
		throw new Error(`Unknown daemon ${name}${names.length ? `. Available: ${names.join(", ")}` : ""}`);
	}

	#serializeMetadata(record: ManagedDaemon): string {
		return JSON.stringify({
			daemon: { ...record.snapshot },
			completionEvents: record.completionCapable,
			completionSubscriptionId: record.completionSubscriptionId,
			completionPending: record.pendingCompletions.length > 0,
			pendingCompletion: record.pendingCompletions.at(-1)?.daemon,
			pendingCompletions: record.pendingCompletions.map(completion => ({
				...completion,
				daemon: { ...completion.daemon },
			})),
		});
	}

	#persist(record: ManagedDaemon): void {
		const spec = JSON.stringify(record.spec);
		const metadata = this.#serializeMetadata(record);
		const writeSpec = spec !== record.persistedSpec;
		const writeMeta = metadata !== record.persistedMeta;
		if (!writeSpec && !writeMeta) return;
		record.persistedSpec = spec;
		record.persistedMeta = metadata;
		record.persistQueue = record.persistQueue
			.then(async () => {
				// Spec first: recovery must never find metadata whose spec is not on disk.
				if (writeSpec) await writeFileAtomic(path.join(record.dir, DAEMON_SPEC_FILE), spec);
				if (writeMeta) await writeFileAtomic(path.join(record.dir, DAEMON_META_FILE), metadata);
				// Both files are on disk as recorded, unless a failed write queued before this
				// one has since made that unknown (the retry then writes both again).
				const failed = record.persistFailure;
				if (failed && record.persistedSpec !== undefined && record.persistedMeta !== undefined) {
					record.persistFailure = undefined;
					logger.warn("Persisted daemon metadata again", {
						name: record.snapshot.name,
						failedWrites: failed.failures,
					});
				}
			})
			.catch(error => {
				// Unknown on-disk state: force the next persist to write both files.
				record.persistedSpec = undefined;
				record.persistedMeta = undefined;
				// Warned once, at the first failure in a row: a disk that stays full would
				// otherwise log each retry ({@link persistRetryDelay}), and the recovery is
				// warned once too, above.
				const failures = (record.persistFailure?.failures ?? 0) + 1;
				record.persistFailure = { failures, retryAt: performance.now() + persistRetryDelay(failures) };
				if (failures > 1) return;
				logger.warn("Failed to persist daemon metadata", {
					name: record.snapshot.name,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	async #setRecordCompletionCapability(owner: string, capable: boolean): Promise<void> {
		const subscriptionId = capable ? this.#completionSubscriptions.get(owner) : undefined;
		const persistence: Promise<void>[] = [];
		for (const record of this.#records.values()) {
			// A settled record has no future completion to deliver once its pending
			// events are acknowledged. Rebinding the owner must not rewrite its history.
			if (terminalState(record.snapshot.state) && record.pendingCompletions.length === 0) continue;
			const clearPendingCompletions = !capable && record.pendingCompletions.length > 0;
			if (
				record.snapshot.owner !== owner ||
				(record.completionCapable === capable &&
					record.completionSubscriptionId === subscriptionId &&
					!clearPendingCompletions)
			) {
				continue;
			}
			record.completionCapable = capable;
			record.completionSubscriptionId = subscriptionId;
			if (!capable) record.pendingCompletions = [];
			this.#persist(record);
			persistence.push(record.persistQueue);
		}
		await Promise.all(persistence);
	}

	async #recoverRecords(): Promise<void> {
		const root = path.join(this.#runtimeDir, "daemons");
		const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => {
			if (isEnoent(error)) return [];
			throw error;
		});
		// The writes recovery queues are part of it: a request served once it ends, and a reader of the records on
		// disk, find the same record. Each write's queue settles (a failed write is warned and retried later).
		const writes: Promise<void>[] = [];
		for (const entry of entries) {
			// A broker that is shutting down takes over no more of the scope. Records not yet read stay
			// as the previous broker left them, for the next broker to recover; shutdown() waits for the
			// one in flight and retires it.
			if (this.#shuttingDown) break;
			if (!entry.isDirectory()) continue;
			const dir = path.join(root, entry.name);
			try {
				const stored = await readStoredDaemonRecord(dir);
				if (!stored) continue;
				const { meta: decoded, spec: storedSpec, legacyLayout } = stored;
				const snapshot = parseDaemonSnapshot(decoded.daemon);
				const spec = parseDaemonSpec(storedSpec);
				const live = terminalState(snapshot.state) ? ({ kind: "gone" } as const) : pinDaemon(snapshot);
				if (live.kind === "unpinned" && live.denied !== undefined) {
					logger.warn("Daemon broker may not signal a recovered daemon, which runs: it keeps supervising it", {
						name: snapshot.name,
						pid: snapshot.pid,
						error: live.denied,
					});
				}
				const recoverableExit = !terminalState(snapshot.state) && snapshot.state !== "stopping";
				const detached = spec.detached && recoverableExit && live.kind !== "gone";
				// A daemon recovery must kill (a non-detached one of the previous broker, or one it was
				// stopping) that runs but cannot be pinned, or that outlives its terminate through the pin, is
				// never taken for gone. The kernel can refuse each signal to a pinned process: Linux pins one
				// of another user, since `pidfd_open` asks no permission. Never killed by its bare pid either,
				// which may be another process's by now, it stays, running, until a refresh pins it and kills
				// it through the pin (#retryPendingKills). A record is reaped only once its process is shown
				// gone: its pin reads it exited, or signal 0 finds no process at its pid (ESRCH).
				let killLater = !detached && live.kind === "unpinned";
				if (!detached && live.kind === "pinned") {
					// The group it leads, read while it runs.
					const processGroup = live.process.groupId() ?? live.process.pid;
					const ended = await live.process.terminate({ group: true, gracefulMs: 500, timeoutMs: 2_000 });
					if (!ended && live.process.status() === "running") {
						killLater = true;
						logger.warn("Daemon broker could not end a recovered daemon, which runs: it keeps supervising it", {
							name: snapshot.name,
							pid: snapshot.pid,
							processGroup,
							refusal: signalRefusal(live.process.pid),
						});
					} else if (!ended) {
						snapshot.groupRuns = groupOutlived(snapshot.name, live.process.pid, processGroup);
					}
				}
				const recoveredDead = recoverableExit && !detached && !killLater;
				if (!detached && !killLater) {
					// Reap only records that were still alive when the previous broker
					// exited; already-terminal records keep their real exit time so
					// `list` ranks exited history by true recency (issue #6517).
					reapRecoveredSnapshot(snapshot, Date.now());
				} else if (detached && snapshot.state === "restarting") {
					snapshot.state = spec.ready ? "starting" : "running";
				}
				snapshot.persist = spec.persist;
				snapshot.detached = spec.detached;
				const record: ManagedDaemon = {
					spec,
					snapshot,
					dir,
					generation: 0,
					stopRequested: !detached || snapshot.state === "stopping",
					logReady: detached && (!spec.ready?.log || snapshot.state === "ready"),
					portReady: detached && (spec.ready?.port === undefined || snapshot.state === "ready"),
					readinessBuffer: "",
					outputOffset: detached ? snapshot.outputBytes : 0,
					readyPattern: spec.ready?.log ? new RegExp(spec.ready.log, "u") : undefined,
					consecutiveFailures: 0,
					persistQueue: Promise.resolve(),
					leases: new Set(),
					// Legacy files are rewritten once into the split layout.
					persistedSpec: legacyLayout ? undefined : JSON.stringify(storedSpec),
					persistedMeta: legacyLayout ? undefined : JSON.stringify(decoded),
					completionCapable: "completionEvents" in decoded && decoded.completionEvents === true,
					completionSubscriptionId:
						"completionSubscriptionId" in decoded && typeof decoded.completionSubscriptionId === "string"
							? decoded.completionSubscriptionId
							: undefined,
					pendingCompletions: (() => {
						if ("pendingCompletions" in decoded && Array.isArray(decoded.pendingCompletions)) {
							return decoded.pendingCompletions.map(value => {
								const message = parseDaemonWireMessage(value);
								if (!("event" in message)) throw new Error("Pending daemon completion is not an event");
								return message;
							});
						}
						const pendingSnapshot =
							"pendingCompletion" in decoded
								? parseDaemonSnapshot(decoded.pendingCompletion)
								: "completionPending" in decoded && decoded.completionPending === true
									? { ...snapshot }
									: undefined;
						return pendingSnapshot
							? [
									{
										event: "daemon-completed",
										completionId: crypto.randomUUID(),
										owner: pendingSnapshot.owner ?? snapshot.owner ?? "",
										daemon: pendingSnapshot,
									},
								]
							: [];
					})(),
					pendingKills:
						killLater && snapshot.pid !== undefined
							? [
									{
										target: { pid: snapshot.pid, processStart: snapshot.processStart },
										generation: 0,
										gracefulMs: 500,
										timeoutMs: 2_000,
										reap: { completion: recoverableExit },
									},
								]
							: [],
				};
				if (recoveredDead && record.completionCapable && snapshot.owner && record.pendingCompletions.length === 0) {
					record.pendingCompletions.push({
						event: "daemon-completed",
						completionId: crypto.randomUUID(),
						owner: snapshot.owner,
						daemon: { ...snapshot },
					});
				}
				syncReadyPending(record);
				this.#records.set(snapshot.name, record);
				if (
					snapshot.owner &&
					record.completionCapable &&
					(detached || killLater || record.pendingCompletions.length > 0)
				) {
					this.#completionSubscriptions.set(snapshot.owner, record.completionSubscriptionId);
				}
				if (record.completionCapable) {
					for (const completion of record.pendingCompletions) this.#notifyCompletion(completion);
				}
				if (detached && spec.ready?.port !== undefined && snapshot.state !== "ready") {
					void this.#pollPort(record, record.generation, spec.ready);
				}
				if (detached || killLater) {
					// A detached daemon settles, and one recovery must kill is killed
					// and reaped, when a refresh finds it gone or can pin it.
					void this.#monitorRecoveredDetached(record, record.generation).catch(error => {
						logger.warn("Failed to monitor recovered detached daemon", {
							name: record.snapshot.name,
							error: error instanceof Error ? error.message : String(error),
						});
					});
				}
				// Recovery may only change a subset of records; #persist writes only
				// the files whose serialized form differs from what was read.
				this.#persist(record);
				writes.push(record.persistQueue);
			} catch (error) {
				logger.warn("Failed to recover daemon record", {
					name: entry.name,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		await Promise.all(writes);
	}

	#scheduleIdleShutdown(): void {
		if (this.#shuttingDown || this.#clients.size > 0) return;
		clearTimeout(this.#idleTimer);
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			void (async () => {
				const livePersistent = [...this.#records.values()].some(
					record =>
						(record.spec.persist || record.leasePolicy !== undefined) && !terminalState(record.snapshot.state),
				);
				if (this.#clients.size > 0 || livePersistent) return;
				if (await hasLiveDaemonProjectPresence(this.#runtimeDir)) {
					this.#scheduleIdleShutdown();
					return;
				}
				if (this.#clients.size > 0) return;
				// Shutdown stops each record and gives up the scope however the stop went. Where a
				// record's process runs but cannot be pinned (signal 0 reaches it, or is refused), or
				// already outlived a kill (one is pending: its signals were refused, or it had no pin),
				// the stop can only leave a kill pending, and the process would run on with no broker.
				// So none ends this way while such a record is not settled: the broker stays and
				// supervises it, and its settlement schedules this check again. A PTY this broker holds
				// ends when it is killed. A stop this check did not foresee (the kernel refuses the
				// signals of a process it pins) is named as the broker exits (shutdown()).
				const unconfirmed = [...this.#records.values()].filter(
					record =>
						!terminalState(record.snapshot.state) &&
						record.pty === undefined &&
						(record.pendingKills.length > 0 || pinDaemon(record.snapshot).kind === "unpinned"),
				);
				if (unconfirmed.length > 0) {
					logger.warn("Daemon broker stays up with no client: it cannot confirm that these daemons ended", {
						daemons: unconfirmed.map(record => ({
							name: record.snapshot.name,
							pid: record.snapshot.pid,
							state: record.snapshot.state,
						})),
					});
					return;
				}
				await this.shutdown();
			})().catch(error => {
				logger.warn("Daemon broker idle shutdown failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				// A check that failed (the presence scan could not list or remove an entry) proved
				// nothing: check again after the grace. Not set again, nothing ends the broker until a
				// client comes and goes. A failed shutdown set #shuttingDown, which stops this.
				this.#scheduleIdleShutdown();
			});
		}, this.#idleGraceMs);
	}

	/**
	 * Give up the scope once the socket file is gone. The native lease outlives a
	 * deleted runtime dir, so a broker that kept running would hold the scope
	 * while every new broker exits on the held lease and every new client fails
	 * with `connect ENOENT`. Shutting down releases the lease, and the next client
	 * spawns a broker that rebuilds the scope.
	 *
	 * The runtime dir is checked too. A socket path too long for `sun_path` is
	 * bound under `/tmp/omp-<euid>/` instead, so deleting the dir leaves that
	 * socket in place; and a client recreates the dir, so its identity is compared
	 * with the one this broker started in rather than its mere existence.
	 */
	#watchEndpoint(runtimeDir: Stats): void {
		this.#endpointTimer = setInterval(() => {
			void this.#scopeLoss(runtimeDir)
				.then(loss => {
					if (!loss || this.#shuttingDown) return;
					logger.warn(`Daemon broker ${loss}; releasing the scope`, {
						endpoint: this.#endpoint,
						runtimeDir: this.#runtimeDir,
					});
					return this.shutdown();
				})
				.catch(error => {
					logger.warn("Daemon broker shutdown after socket loss failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
		}, this.#endpointCheckMs);
		this.#endpointTimer.unref();
	}

	/** Why this broker no longer owns a reachable scope, or `undefined` while it does. */
	async #scopeLoss(runtimeDir: Stats): Promise<string | undefined> {
		try {
			await fs.stat(this.#endpoint);
		} catch (error) {
			if (isEnoent(error)) return "socket was deleted";
			throw error;
		}
		try {
			const current = await fs.stat(this.#runtimeDir);
			return current.dev === runtimeDir.dev && current.ino === runtimeDir.ino
				? undefined
				: "runtime dir was replaced";
		} catch (error) {
			if (isEnoent(error)) return "runtime dir was deleted";
			throw error;
		}
	}
}

export interface DaemonBrokerStartOptions {
	/** Base of the exponential child-restart backoff. */
	restartBackoffBaseMs?: number;
	/** How often the broker checks that its socket file and runtime dir are still the ones it started with. */
	endpointCheckMs?: number;
	/** How long requests wait for record recovery before each is answered with an error that names it. */
	recoveryWaitMs?: number;
	/**
	 * Called once the broker serves requests: it bound the endpoint and recovered the records a
	 * previous broker left. A client that connects after the bind and before this is answered
	 * once the broker serves.
	 */
	onListening?: () => void;
}

/** Start the detached project or global daemon broker selected by the CLI worker host. */
export async function startDaemonBrokerFromEnvironment(options: DaemonBrokerStartOptions = {}): Promise<void> {
	const projectDir = process.env[DAEMON_PROJECT_DIR_ENV];
	const runtimeDir = process.env[DAEMON_RUNTIME_DIR_ENV];
	if (!projectDir || !runtimeDir) throw new Error("Daemon broker environment is incomplete");
	delete process.env[DAEMON_PROJECT_DIR_ENV];
	delete process.env[DAEMON_RUNTIME_DIR_ENV];
	const rawGrace = process.env[DAEMON_IDLE_GRACE_ENV];
	delete process.env[DAEMON_IDLE_GRACE_ENV];
	const parsedGrace = rawGrace === undefined ? DEFAULT_IDLE_GRACE_MS : Number.parseInt(rawGrace, 10);
	const idleGraceMs = Number.isFinite(parsedGrace) && parsedGrace >= 0 ? parsedGrace : DEFAULT_IDLE_GRACE_MS;
	const requestedRestartBackoffBaseMs = options.restartBackoffBaseMs ?? RESTART_BACKOFF_BASE_MS;
	const restartBackoffBaseMs =
		Number.isFinite(requestedRestartBackoffBaseMs) && requestedRestartBackoffBaseMs >= 0
			? requestedRestartBackoffBaseMs
			: RESTART_BACKOFF_BASE_MS;
	await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	// Take the dir's identity before acquiring anything in it, so losing the dir here needs no
	// cleanup. Taken after the lease, a dir replaced in between would be recorded as this
	// broker's own while its lease sat in the deleted one; taken first, any replacement from
	// here on reads as scope loss to the endpoint watcher, which then gives the scope up.
	const runtimeDirIdentity = process.platform === "win32" ? undefined : await fs.stat(runtimeDir);
	const endpoint = daemonBrokerEndpoint(runtimeDir);
	// Hold the lease for the whole broker lifetime: it is a native lock the OS
	// releases on exit, so keeping `lease` referenced keeps the scope owned.
	const lease = await acquireBrokerLease(runtimeDir, endpoint);
	if (!lease) return;
	try {
		setProcessName("omp daemon broker");
		const token = (await Bun.file(path.join(runtimeDir, TOKEN_FILE)).text()).trim();
		if (!token) throw new Error("Daemon broker token is empty");
		const broker = new DaemonBroker(
			projectDir,
			runtimeDir,
			token,
			idleGraceMs,
			restartBackoffBaseMs,
			options.endpointCheckMs ?? ENDPOINT_CHECK_MS,
			options.recoveryWaitMs ?? RECOVERY_WAIT_MS,
			runtimeDirIdentity,
		);
		// Nothing of the scope is written until the endpoint is this broker's (see DaemonBroker.run).
		const takeScope = async (): Promise<void> => {
			await recordBrokerLease(lease);
			// Record the scope's project dir so `omp ps` can map this hash-keyed runtime
			// dir back to its project offline.
			void writeDaemonScopeMeta(runtimeDir, projectDir).catch(error => {
				logger.warn("Failed to record daemon scope metadata", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
			// Reclaim sibling daemon scopes left behind by dead brokers (issue #8674).
			// Detached and non-throwing so it never delays clients connecting to us.
			void pruneDeadDaemonRuntimeDirs(runtimeDir).catch(error => {
				logger.warn("Daemon runtime prune failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		};
		const cancelCleanup = postmortem.register("daemon-broker", () => broker.shutdown());
		try {
			await broker.run(takeScope, options.onListening);
		} finally {
			cancelCleanup();
		}
	} finally {
		// A failed startup releases the scope too, or every later broker for it exits on the
		// held lease. run() settles only once the broker has closed what it opened, so no
		// successor can take the lease while this one still answers on the endpoint.
		await releaseBrokerLease(lease);
	}
}
