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
import { daemonProcessDomain, hasLiveDaemonProjectPresence, pruneDeadDaemonRuntimeDirs } from "./presence";
import {
	DAEMON_IDLE_GRACE_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_PTY_COLUMNS,
	DAEMON_PTY_ROWS,
	DAEMON_OPERATION_HISTORY,
	DAEMON_OPERATION_RETENTION_MS,
	DAEMON_REPLACE_STOP_GRACE_MS,
	DAEMON_RUNTIME_DIR_ENV,
	DAEMON_RESUME_LEASE_GRACE_MS,
	type DaemonLeasePolicy,
	type DaemonOpenRequest,
	type DaemonOpenResult,
	type DaemonCompletionNotification,
	type DaemonOperation,
	type DaemonRpcResult,
	type DaemonSignal,
	type DaemonOperationPhase,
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
 * How long the broker's own shutdown waits for a service it stops. Every other stop waits for the exit however long
 * it takes, because the name must stay reserved; a shutdown has no successor in this process to reserve it for.
 */
const SHUTDOWN_STOP_LIMIT_MS = 5_000;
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
	/** What the kills of the generation being retired have answered ({@link RetirementKills}). */
	retirement?: RetirementKills;
}

/**
 * What the kills of one retiring generation have answered, shared by every path that kills it: the stop that holds
 * the name, a kill made through a later pin ({@link PendingKill}), and recovery's own kill. They retire one tree, so
 * a result any of them got answers for all of them, and a name is handed on only for `treeEnded === true`.
 */
interface RetirementKills {
	/** The generation these kills retire; a later generation gets its own record. */
	generation: number;
	/** Kills made. With none, nothing has spoken for the tree and the generation's pin decides. */
	attempts: number;
	/** Kills that answered. */
	answers: number;
	/** `true` once a kill reported the whole tree gone, `false` once one reported it not gone, else `undefined`. */
	treeEnded?: boolean;
	/** Set once the warning for a gone root whose tree was never confirmed has been logged. */
	rootGoneLogged?: boolean;
	/**
	 * The generation's descendants, pinned while its root could still be pinned. A root that has gone cannot be
	 * walked from, so these handles are what is left to read: each one still running is a process the kill did not
	 * end, and each one gone is that much of the tree answered for.
	 */
	descendants?: Process[];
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

interface BrokerLease {
	path: string;
	/** Process-owned native lock; the OS drops it however this broker exits. */
	lock: FileLock;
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

/** The longest grace the native terminate takes: its binding is a 32-bit signed integer (`ps.rs`). */
const MAX_STOP_GRACE_MS = 2_147_483_647;

/**
 * `graceMs` as the native terminate takes it. A number past that range reaches it as something else entirely, so
 * every call this broker makes is clamped; a grace asked for from outside is refused where the request arrives.
 */
function nativeGraceMs(graceMs: number): number {
	return Math.max(-1, Math.min(Math.trunc(graceMs), MAX_STOP_GRACE_MS));
}

/**
 * Every process under `root`, pinned, up to a bound on both depth and count: a stop takes these while the root can
 * still be pinned, because once it is gone nothing can walk its tree, and a handle taken here still answers whether
 * that process is running. The bound keeps a deep or wide tree from making the walk the slow part of a stop.
 */
function pinDescendants(root: Process, limit = 256, depth = 8): Process[] {
	const found: Process[] = [];
	let generation = [root];
	for (let level = 0; level < depth && generation.length > 0 && found.length < limit; level++) {
		const next: Process[] = [];
		for (const parent of generation) {
			for (const child of parent.children()) {
				if (found.length >= limit) break;
				found.push(child);
				next.push(child);
			}
		}
		generation = next;
	}
	return found;
}

/** What the daemon process of a snapshot is now (see {@link pinDaemon}). */
type DaemonPin =
	/** The daemon, running and pinned: a kill through `process` reaches it alone. */
	| { kind: "pinned"; process: Process }
	/** Running (signal 0 reaches its pid), but not known to be the daemon now: kill nothing by its pid. */
	| { kind: "unpinned" }
	/** Exited, or its pid now names another process (a start mark not the daemon's). */
	| { kind: "gone" };

/**
 * Pins the daemon process `target.pid` whose start mark is `target.processStart` (a snapshot,
 * or the target of a pending kill). `Process.fromPid` gives `null` both for a process that is
 * gone and for one it cannot pin now (no descriptor left), so a failed pin proves nothing:
 * `kill(pid, 0)` asks the kernel (`EPERM` is another user's process holding the number, never
 * the daemon this broker started). A pinned process whose start mark is not the recorded one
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
	} catch {
		return { kind: "gone" };
	}
}

/**
 * `work`'s value if it settles by `deadline` (a `performance.now()` time), else `undefined`. Work still running then
 * goes on; nothing here ends it. Work that settles within the current turn counts even at a deadline already past:
 * the timer fires after it.
 */
async function byDeadline<T>(work: Promise<T>, deadline: number): Promise<{ value: T } | undefined> {
	const expired = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => expired.resolve(undefined), Math.max(0, deadline - performance.now()));
	try {
		return await Promise.race([work.then(value => ({ value })), expired.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * One piece of work the broker owns, admitted from one request and named by that request's id. A request gets this
 * operation's result or, while it runs, a `pending` answer naming it and its phase; `status` reads it afterwards
 * without repeating it. The operations that change a service's lifecycle hold its name
 * ({@link LIFECYCLE_OPERATIONS}), one at a time, so no second one can act on a generation the first is retiring.
 */
interface BrokerOperation {
	/** The id of the request that admitted it; `status` and `cancel` name it with this. */
	id: string;
	requested: DaemonOperation["op"];
	/** The service it holds, where it holds one. */
	name?: string;
	phase: DaemonOperationPhase;
	/** Never rejects: a failure is kept in {@link error} so a later `status` reports it as this operation's. */
	finished: Promise<void>;
	result?: DaemonRpcResult;
	error?: string;
	done: boolean;
	/** When it ended, on the monotonic clock ({@link DAEMON_OPERATION_RETENTION_MS}). */
	endedAt?: number;
	/** A `wait` or follow-`logs` its asker can cancel. */
	controller?: AbortController;
	/** The connection that asked for it; unset for an operation the broker started itself. */
	socket?: IpcConnection;
}

/**
 * Operations that own a service name while they run. A `wait`, `logs`, `describe`, `list` or `send` is left out: it
 * observes a service and must answer while one of these retires it, which is how a waiter hears `stopping`.
 */
const LIFECYCLE_OPERATIONS = new Set<DaemonOperation["op"]>(["start", "open", "stop", "restart", "mode"]);

/** The service `operation` acts on or observes, where it names one. */
function operationService(operation: DaemonOperation): string | undefined {
	switch (operation.op) {
		case "start":
		case "open":
			return operation.spec.name;
		case "logs":
		case "wait":
		case "send":
		case "stop":
		case "restart":
		case "mode":
		case "describe":
			return operation.name;
		default:
			return undefined;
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
 * Whether a live lease left by a broker that predates the native lock still
 * owns this scope. The recorded PID alone cannot answer it: PID reuse by an
 * unrelated process looks exactly like a live broker, while a real broker only
 * becomes observable when it binds the endpoint — milliseconds after writing
 * the lease. Probe, allow one startup grace, then probe again.
 */
async function holdsLiveForeignLease(pidPath: string, endpoint: string): Promise<boolean> {
	const pid = await readLeasePid(pidPath);
	if (pid === undefined || pid === process.pid) return false;
	try {
		process.kill(pid, 0);
	} catch {
		return false; // Dead PID: the lease outlived its broker.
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
 * human-readable metadata for `omp ps` and dead-scope pruning.
 *
 * A broker of an older build locks `broker.pid` itself, which this lock never
 * meets, and holds that lock before it writes its pid there. So the scope is
 * refused while anyone holds `broker.pid`'s lock: on Linux the open-file
 * description query plus the probe of the older build's abstract name, on
 * macOS `F_GETLK` (which sees the older `flock`), on Windows the mutex listing.
 * That is checked once, before this broker writes `broker.pid`, so an older
 * build that starts at the same moment can still take the scope: it can lock
 * `broker.pid` after the check and read it before this broker writes it.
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
		await fs.writeFile(pidPath, JSON.stringify({ pid: process.pid, domain: await daemonProcessDomain() }), {
			mode: 0o600,
		});
		return { path: pidPath, lock };
	} catch (error) {
		lock.release();
		throw error;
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
		if ((await readLeasePid(lease.path)) === process.pid) await fs.rm(lease.path, { force: true });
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

/** The PID a `broker.pid` records; undefined when it is missing or torn. */
async function readLeasePid(pidPath: string): Promise<number | undefined> {
	try {
		// `fs.readFile` (libuv) rather than `Bun.file().json()`: the CLI entry runs
		// as a floating promise, so an await that completes without an active
		// libuv handle lets Bun exit this worker before it ever listens — exactly
		// what happens on the cold-start path when broker.pid is absent.
		const raw: unknown = JSON.parse(await fs.readFile(pidPath, "utf8"));
		if (typeof raw === "object" && raw !== null && "pid" in raw && typeof raw.pid === "number") return raw.pid;
	} catch {
		// Missing or torn lease: no broker recorded.
	}
	return undefined;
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
	readonly #clients = new Set<IpcConnection>();
	readonly #leases = new Map<string, { record: ManagedDaemon; socket: IpcConnection }>();
	readonly #socketLeases = new Map<IpcConnection, Set<string>>();
	/** Pre-lease clients have no release operation: one implicit keeper per adopted record and live socket. */
	readonly #legacyLeases = new Map<IpcConnection, Set<ManagedDaemon>>();
	readonly #ownerSockets = new Map<string, { socket: IpcConnection; subscriptionId: string | undefined }>();
	readonly #completionSubscriptions = new Map<string, string | undefined>();
	readonly #pendingCompletions = new Map<string, Map<string, DaemonCompletionNotification>>();
	readonly #finished = Promise.withResolvers<void>();
	readonly #sockets = new Set<IpcConnection>();
	/**
	 * Every operation this broker owns, running and lately ended, by the id of the request that admitted it: `status`
	 * reads one and `cancel` ends an abortable one. An ended operation stays readable for
	 * {@link DAEMON_OPERATION_RETENTION_MS} so a client that was answered `pending` still learns the outcome.
	 */
	readonly #operations = new Map<string, BrokerOperation>();
	/** The lifecycle operation that holds each service name; the next one for that name starts once it ends. */
	readonly #nameOperations = new Map<string, BrokerOperation>();
	#server: IpcServer | undefined;
	/** Startup's record recovery, which shutdown() waits for so it can retire what recovery adopted. */
	#recovery: Promise<void> | undefined;
	#idleTimer: NodeJS.Timeout | undefined;
	#shuttingDown = false;

	constructor(
		projectDir: string,
		runtimeDir: string,
		token: string,
		idleGraceMs: number,
		restartBackoffBaseMs: number,
		endpointCheckMs: number,
		runtimeDirIdentity: Stats | undefined,
	) {
		this.#projectDir = projectDir;
		this.#runtimeDir = runtimeDir;
		this.#endpoint = daemonBrokerEndpoint(runtimeDir);
		this.#token = token;
		this.#idleGraceMs = idleGraceMs;
		this.#restartBackoffBaseMs = restartBackoffBaseMs;
		this.#endpointCheckMs = endpointCheckMs;
		this.#runtimeDirIdentity = runtimeDirIdentity;
	}

	async run(onListening?: () => void): Promise<void> {
		try {
			this.#recovery = this.#recoverRecords();
			await this.#recovery;
			await this.#listen(onListening);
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
	 * Bind the endpoint and start serving, unless a shutdown has been requested.
	 *
	 * shutdown() closes only the server it can see. One requested while the bind is pending (from
	 * a signal through the postmortem callback, or from a client the native listener accepted
	 * before the bind returned here) finds none and settles without it. So startup does not bind
	 * once a shutdown was requested, and closes a server whose bind returns after one instead of
	 * installing it. run() returns through the lease release only after this does, so the lease is
	 * never released while that server still listens.
	 */
	async #listen(onListening?: () => void): Promise<void> {
		if (this.#shuttingDown) return;
		const server = await IpcServer.listen(
			this.#endpoint,
			{ framing: "lines", maxFrameBytes: MAX_REQUEST_BYTES },
			socket => this.#accept(socket),
		);
		if (this.#shuttingDown) {
			await server.close();
			return;
		}
		this.#server = server;
		if (this.#runtimeDirIdentity) this.#watchEndpoint(this.#runtimeDirIdentity);
		this.#scheduleIdleShutdown();
		onListening?.();
	}

	async shutdown(): Promise<void> {
		if (this.#shuttingDown) return this.#finished.promise;
		this.#shuttingDown = true;
		// Recovery adopts no further record once this is set, but the one it is adopting lands in
		// `#records` after the loop below would have passed it: its readiness poller would keep
		// running and its reaped state would go unwritten. Waiting lets the loop retire it like the
		// rest. A pending bind needs no wait: the one server it can produce, #listen closes itself.
		// A recovery failure is run()'s to report.
		await this.#recovery?.catch(() => undefined);
		// A lifecycle operation admitted before the flag above may be between its own checks, and one that is still
		// preparing (reading the spec's directory, waiting for the name) has no record for the loop below to find.
		// Each is fenced at its last step and ends from there, so this wait leaves the loop the whole set of records
		// to retire. It is bounded by the one stop limit this broker has: nothing here may hold the shutdown open.
		const admitted = [...this.#operations.values()].filter(
			operation => !operation.done && LIFECYCLE_OPERATIONS.has(operation.requested),
		);
		if (admitted.length > 0) {
			await byDeadline(
				Promise.allSettled(admitted.map(operation => operation.finished)),
				performance.now() + SHUTDOWN_STOP_LIMIT_MS,
			);
		}
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		clearInterval(this.#endpointTimer);
		this.#endpointTimer = undefined;
		// Defence, not the repair of an observed failure: stopping a record does native process
		// and file work (terminating it, reading a detached daemon's log, closing its log) that
		// can reject. One record's failure must not leave the other records running, the server
		// bound, or `#finished` pending, which would strand run() and the lease release behind
		// it. The failure still rejects `#finished`, so run() and every caller here report it.
		const failures: unknown[] = [];
		for (const record of this.#records.values()) {
			const detached = record.spec.detached && !record.stopRequested && record.snapshot.pid !== undefined;
			try {
				// This broker is going: there is no successor here to keep the name reserved for, so its stop is the one
				// bounded stop in the broker. A generation still there is left `stopping` on disk for the next broker.
				if (!detached && !terminalState(record.snapshot.state)) {
					await this.#stopRecord(record, DAEMON_REPLACE_STOP_GRACE_MS, {
						until: performance.now() + SHUTDOWN_STOP_LIMIT_MS,
					});
				}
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
		if (this.#shuttingDown) {
			socket.destroy();
			return;
		}
		this.#sockets.add(socket);
		let authenticated = false;
		// Oversized requests (> MAX_REQUEST_BYTES) close the connection natively.
		socket.start(
			line => {
				void this.#handleLine(socket, line, () => {
					if (authenticated) return;
					authenticated = true;
					this.#clients.add(socket);
					clearTimeout(this.#idleTimer);
					this.#idleTimer = undefined;
				});
			},
			() => {
				this.#sockets.delete(socket);
				if (!authenticated) return;
				this.#clients.delete(socket);
				this.#dropSocketLeases(socket);
				this.#scheduleIdleShutdown();
				for (const [owner, registration] of this.#ownerSockets) {
					if (registration.socket === socket) this.#ownerSockets.delete(owner);
				}
				// Nobody can read these answers any more; stop polling for them. A lifecycle operation is the broker's
				// own and runs on: it holds a service name, and dropping it halfway would leave a generation retired by
				// nobody.
				for (const operation of this.#operations.values()) {
					if (operation.socket !== socket || operation.done) continue;
					operation.controller?.abort();
				}
			},
		);
	}

	async #handleLine(socket: IpcConnection, line: string, onAuthenticated: () => void): Promise<void> {
		let id = "unknown";
		try {
			const decoded: unknown = JSON.parse(line);
			// Correlate before validating: an operation this broker cannot parse (a newer omp
			// reaching a broker that predates it) must fail the caller's request, not strand it
			// until the client-side timeout.
			if (isRecord(decoded) && typeof decoded.id === "string") id = decoded.id;
			const request = parseDaemonWireRequest(decoded);
			if (request.token !== this.#token) throw new Error("Daemon broker authentication failed");
			onAuthenticated();
			const asked = request.operation;
			if (asked.op === "status" || asked.op === "cancel") {
				// A read of another operation, and the word that nobody reads it. Neither is an operation of its own,
				// so a client polling a slow operation adds nothing to this broker's history and hears about the
				// operation it asked after, never about its own poll.
				socket.send(JSON.stringify({ id, ok: true, result: await this.#readOrCancel(asked, socket) }));
				return;
			}
			const operation = this.#admit(id, request, socket);
			// The answer is due by the window the client gave, and nothing on this path waits for process work, file
			// work, or owner bookkeeping: those belong to the operation, which goes on without the request.
			const result = await this.#answer(operation, request.replyByMs);
			socket.send(JSON.stringify({ id, ok: true, result }));
			if (request.operation.op === "shutdown") {
				// run() rejects with the same failure; logging here keeps this trigger from
				// becoming an unhandled rejection.
				setTimeout(() => {
					this.shutdown().catch(error => {
						logger.warn("Daemon broker shutdown on request failed", {
							error: error instanceof Error ? error.message : String(error),
						});
					});
				}, 10);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			socket.send(JSON.stringify({ id, ok: false, error: message }));
		}
	}

	/**
	 * Takes `request` on as an operation of this broker's own, named by the request's id, and starts it. A lifecycle
	 * operation starts once the one holding its service name has ended, and holds that name until this one ends; a
	 * failure is kept on the operation rather than thrown, so a `status` read after the answer reports it.
	 */
	#admit(id: string, request: DaemonWireRequest, socket: IpcConnection): BrokerOperation {
		const asked = request.operation;
		const name = operationService(asked);
		const holdsName = name !== undefined && LIFECYCLE_OPERATIONS.has(asked.op);
		const previous = holdsName ? this.#nameOperations.get(name) : undefined;
		const abortable = asked.op === "wait" || asked.op === "logs";
		const operation: BrokerOperation = {
			id,
			requested: asked.op,
			name,
			phase: previous === undefined ? "working" : "queued",
			finished: Promise.resolve(),
			done: false,
			controller: abortable ? new AbortController() : undefined,
			socket,
		};
		this.#operations.set(id, operation);
		if (holdsName && name !== undefined) this.#nameOperations.set(name, operation);
		operation.finished = (async () => {
			try {
				if (previous) await previous.finished;
				if (operation.phase === "queued") operation.phase = "working";
				// A broker that is shutting down starts no further lifecycle work, whether this operation was admitted
				// before the shutdown or waited here for the name: its records are being retired, and work started now
				// would have no owner. The asker hears it rather than a silent no-op.
				if (holdsName && this.#shuttingDown) {
					throw new Error(
						`Daemon broker is shutting down; ${asked.op}${name === undefined ? "" : ` of ${name}`} was not started`,
					);
				}
				// Owner bookkeeping writes records, so it belongs here and not on the reply path.
				await this.#applyCompletionBookkeeping(request, socket);
				operation.result = await this.#dispatch(asked, socket, request.unitLeases === true, operation);
			} catch (error) {
				operation.error = error instanceof Error ? error.message : String(error);
			} finally {
				operation.done = true;
				operation.endedAt = performance.now();
				if (name !== undefined && this.#nameOperations.get(name) === operation) this.#nameOperations.delete(name);
				this.#evictOperations();
			}
		})();
		return operation;
	}

	/**
	 * `operation`'s result if it ends within `replyByMs`, else a `pending` answer naming it and the phase it has
	 * reached. A `replyByMs` of zero or less reads it as it stands, which is what a `status` request does: that read
	 * repeats no work and waits for none of the operation's own. A request that names no deadline comes from a
	 * client that predates `pending` and so cannot read one: it is owed the operation's own result, however long
	 * the operation takes.
	 */
	async #answer(operation: BrokerOperation, replyByMs: number | undefined): Promise<DaemonRpcResult> {
		if (replyByMs === undefined) await operation.finished;
		else if (!operation.done && replyByMs > 0) await byDeadline(operation.finished, performance.now() + replyByMs);
		if (!operation.done) {
			return {
				op: "pending",
				operationId: operation.id,
				requested: operation.requested,
				name: operation.name,
				phase: operation.phase,
			};
		}
		if (operation.error !== undefined) throw new Error(operation.error);
		if (operation.result === undefined) throw new Error(`Daemon ${operation.requested} operation gave no result`);
		return operation.result;
	}

	/** Drops ended operations nobody can still be reading. The running ones are kept however many there are. */
	#evictOperations(): void {
		const ended: BrokerOperation[] = [];
		for (const operation of this.#operations.values()) {
			if (!operation.done) continue;
			if (performance.now() - (operation.endedAt ?? 0) > DAEMON_OPERATION_RETENTION_MS) {
				this.#operations.delete(operation.id);
				continue;
			}
			ended.push(operation);
		}
		ended.sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0));
		for (const operation of ended.slice(0, Math.max(0, ended.length - DAEMON_OPERATION_HISTORY))) {
			this.#operations.delete(operation.id);
		}
	}

	/**
	 * Runs `body` as the service `name`'s lifecycle operation: it starts once the operation holding that name has
	 * ended, and holds the name itself until it does. The broker's own triggers (an idle lease's stop, an automatic
	 * restart) pass through here too, so none of them acts on a generation another operation is retiring.
	 */
	#operate(
		requested: DaemonOperation["op"],
		name: string,
		body: (operation: BrokerOperation) => Promise<void>,
	): BrokerOperation {
		const previous = this.#nameOperations.get(name);
		const operation: BrokerOperation = {
			id: crypto.randomUUID(),
			requested,
			name,
			phase: previous === undefined ? "working" : "queued",
			finished: Promise.resolve(),
			done: false,
		};
		this.#operations.set(operation.id, operation);
		this.#nameOperations.set(name, operation);
		operation.finished = (async () => {
			try {
				if (previous) await previous.finished;
				if (operation.phase === "queued") operation.phase = "working";
				await body(operation);
			} catch (error) {
				operation.error = error instanceof Error ? error.message : String(error);
				logger.warn(`Daemon ${requested} of ${name} failed`, { error: operation.error });
			} finally {
				operation.done = true;
				operation.endedAt = performance.now();
				if (this.#nameOperations.get(name) === operation) this.#nameOperations.delete(name);
				this.#evictOperations();
			}
		})();
		return operation;
	}

	async #applyCompletionBookkeeping(request: DaemonWireRequest, socket: IpcConnection): Promise<void> {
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
	}

	async #dispatch(
		operation: DaemonOperation,
		socket: IpcConnection,
		unitLeases: boolean,
		holder: BrokerOperation,
	): Promise<DaemonRpcResult> {
		const signal = holder.controller?.signal;
		switch (operation.op) {
			case "ping":
				// `boundedReplies` tells a client that this broker answers within the window the client names, with a
				// `pending` answer where the work is not done. A client that has not seen it waits as it did before.
				return { op: "ping", projectDir: this.#projectDir, boundedReplies: true };
			case "start":
				return this.#start(
					operation.spec,
					operation.owner,
					operation.replace,
					operation.awaitReady,
					undefined,
					holder,
				);
			case "open":
				return this.#open(operation, socket, holder);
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
			case "cancel":
			case "status":
				return this.#readOrCancel(operation, socket);
			case "send":
				return this.#send(operation);
			case "stop": {
				// The native terminate takes a 32-bit grace ({@link nativeGraceMs}). A larger one is refused here
				// rather than silently becoming another number: `omp ps stop --timeout=3000000` asked for
				// 3,000,000,000 ms and killed at once, and honouring it would hold the asker for 24 days.
				if (operation.timeoutMs > MAX_STOP_GRACE_MS) {
					throw new Error(
						`A stop grace of ${operation.timeoutMs} ms is more than the ${MAX_STOP_GRACE_MS} ms a stop can wait`,
					);
				}
				const record = this.#record(operation.name);
				if (
					(operation.id === undefined || operation.id === record.snapshot.id) &&
					(operation.startedAt === undefined || operation.startedAt === record.snapshot.startedAt) &&
					(operation.generation === undefined || operation.generation === record.generation)
				) {
					await this.#stopRecord(record, operation.timeoutMs, { generation: record.generation, holder });
				}
				return { op: "stop", daemon: { ...record.snapshot } };
			}
			case "restart":
				return this.#restart(operation.name, holder);
			case "mode":
				return this.#mode(operation, holder);
			case "describe": {
				const record = this.#record(operation.name);
				if (!unitLeases) this.#keepLegacyBrowser(record, socket);
				await this.#refreshDetached(record, "request");
				return { op: "describe", daemon: { ...record.snapshot }, spec: record.spec, generation: record.generation };
			}
			case "shutdown":
				return { op: "shutdown" };
		}
	}

	/**
	 * Reads an operation as it stands, or says that nobody reads it any more. Neither does work of its own, so
	 * neither becomes an operation of this broker: a poll of a slow operation never queues behind a service name,
	 * waits for no owner bookkeeping, and never answers `pending` for the poll itself.
	 */
	async #readOrCancel(
		operation: Extract<DaemonOperation, { op: "status" | "cancel" }>,
		socket: IpcConnection,
	): Promise<DaemonRpcResult> {
		if (operation.op === "cancel") {
			const target = this.#operations.get(operation.requestId);
			// A cancel of an operation that ended, or that another cancel already stopped, cancelled nothing.
			if (!target?.controller || target.socket !== socket || target.done || target.controller.signal.aborted) {
				return { op: "cancel", cancelled: false };
			}
			target.controller.abort();
			return { op: "cancel", cancelled: true };
		}
		const target = this.#operations.get(operation.operationId);
		if (!target) throw new Error(`Unknown daemon operation ${operation.operationId}`);
		// Read as it stands: this repeats none of that operation's work and joins none of its waits.
		return this.#answer(target, 0);
	}

	async #open(request: DaemonOpenRequest, socket: IpcConnection, holder?: BrokerOperation): Promise<DaemonOpenResult> {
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
					holder,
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
		// The lease is for this generation alone: the loop above left a record no stop holds, and this operation
		// holds the name until the lease is issued.
		const lease = request.lease === false ? undefined : this.#addLease(record, socket);
		const generation = record.generation;
		let readyTimedOut = false;
		if (holder) holder.phase = "awaiting ready";
		try {
			// `settledState`, not `terminalState`: a generation in its restart backoff has ended, and its restart
			// waits for this operation to let the name go, so reading on would wait the whole readiness window out
			// for a generation whose successor cannot start until that wait is over.
			if (request.awaitReady !== false && record.spec.ready && !settledState(record.snapshot.state)) {
				readyTimedOut = !(await this.#waitUntil(
					record,
					() =>
						record.generation !== generation ||
						record.snapshot.readyAt !== undefined ||
						settledState(record.snapshot.state),
					record.spec.ready.timeoutMs,
				));
			}
			if (holder) holder.phase = "persisting";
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
			// The same gate a requested stop passes, so an idle stop cannot retire a generation another operation
			// is already acting on. `#operate` logs a failure as this operation's.
			this.#operate("stop", record.spec.name, operation =>
				this.#stopRecord(record, DAEMON_REPLACE_STOP_GRACE_MS, { generation, idle: true, holder: operation }),
			);
		}, delay);
	}

	async #start(
		spec: DaemonSpec,
		owner?: string,
		replace = false,
		awaitReady = true,
		leasePolicy?: DaemonLeasePolicy,
		holder?: BrokerOperation,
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
		let record: ManagedDaemon;
		try {
			const existing = this.#records.get(spec.name);
			if (existing) await this.#refreshDetached(existing, "request");
			if (existing && !terminalState(existing.snapshot.state)) {
				if (!replace) throw new Error(`Daemon ${spec.name} is already ${existing.snapshot.state}`);
				// The replacement is launched only once this generation is confirmed gone and published.
				await this.#stopRecord(existing, DAEMON_REPLACE_STOP_GRACE_MS, { holder });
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
				// A replacement keeps counting from the generation it retired: a wait or a readiness fence that names
				// generation 1 of the old record must not match generation 1 of its replacement.
				generation: replace ? (existing?.generation ?? 0) : 0,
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
			this.#records.set(spec.name, record);
		} finally {
			this.#startingNames.delete(spec.name);
			reservation.resolve();
		}
		if (holder) holder.phase = "launching";
		await this.#launch(record);
		let readyTimedOut = false;
		if (holder) holder.phase = "awaiting ready";
		if (spec.ready && awaitReady && !settledState(record.snapshot.state)) {
			// Wake on the sticky readyAt marker or any settled state, not the live
			// state: a fast process flips starting→ready→exited within one poll
			// interval, so sampling `state === "ready"` never observes readiness even
			// though #markReady durably recorded readyAt. A pre-ready exit must also
			// wake the wait rather than block for the full timeout, and a generation
			// that exited into its restart backoff is as finished as one that stayed
			// dead: waiting on it holds the name, the relaunch behind it included.
			const ready = await this.#waitUntil(
				record,
				() => record.snapshot.readyAt !== undefined || settledState(record.snapshot.state),
				spec.ready.timeoutMs,
			);
			readyTimedOut = !ready;
		}
		if (holder) holder.phase = "persisting";
		await record.persistQueue;
		const launchedMsAgo = record.launchedAt === undefined ? undefined : performance.now() - record.launchedAt;
		// A copy: this result is kept for `status`, and the record's own snapshot goes on changing under a relaunch.
		return {
			op: "start",
			daemon: { ...record.snapshot },
			generation: record.generation,
			readyTimedOut,
			launchedMsAgo,
		};
	}

	async #launch(record: ManagedDaemon): Promise<void> {
		// The last gate before a process exists. An operation admitted before the shutdown may have spent its wait
		// elsewhere (the spec's directory, the name's previous operation), and a child spawned now would outlive the
		// broker that owns its record, with nothing left to stop it.
		if (this.#shuttingDown) {
			throw new Error(`Daemon broker is shutting down; ${record.spec.name} was not launched`);
		}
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
			// The log file was opened above, so the shutdown flag is read again here: this is the last step before a
			// process exists, and a detached child outlives the broker.
			if (this.#shuttingDown) {
				throw new Error(`Daemon broker is shutting down; ${record.spec.name} was not launched`);
			}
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
	 * each poll. It starts the pending kills but waits for none: a kill holds
	 * its grace and its hard wait, and no answer the broker owes may wait for
	 * process work. The operation that asked for the kill polls until the exit
	 * is confirmed ({@link #stopRecord}).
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
		if (record.pendingKills.length > 0 && this.#retryPendingKills(record)) return;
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
	 *
	 * It waits for no attempt: one in flight is joined by the next refresh, and
	 * this reports a kill still pending for the current generation meanwhile.
	 */
	#retryPendingKills(record: ManagedDaemon): boolean {
		for (const pending of record.pendingKills) {
			pending.attempt ??= this.#attemptPendingKill(record, pending)
				.catch(error => {
					logger.warn("Daemon pending kill failed; it stays pending", {
						name: record.snapshot.name,
						error: error instanceof Error ? error.message : String(error),
					});
					return true;
				})
				.finally(() => {
					pending.attempt = undefined;
				});
		}
		return record.pendingKills.some(pending => pending.generation === record.generation);
	}

	/**
	 * One retry of `pending` (see {@link #retryPendingKills}). A refused kill stays pending, logged: it
	 * runs from a refresh, which a poll can make, so the next refresh tries it again. What it answers for the tree
	 * goes into the generation's own record ({@link RetirementKills}), because a stop holding that name waits on the
	 * same answer: this is the only call that kills a generation it could not pin when it asked.
	 */
	async #attemptPendingKill(record: ManagedDaemon, pending: PendingKill): Promise<boolean> {
		const current = (): boolean => pending.generation === record.generation;
		// A recovered record that could not be pinned at recovery has no retirement yet; its kill starts one here.
		const retirement =
			record.retirement?.generation === pending.generation
				? record.retirement
				: pending.reap
					? (record.retirement = { generation: pending.generation, attempts: 0, answers: 0 })
					: undefined;
		const pin = pinDaemon(pending.target);
		if (pin.kind === "unpinned") return current();
		if (pin.kind === "pinned") {
			if (retirement) {
				// Read before this kill for the same reason the stop reads them before its own: once the root is
				// gone, nothing can walk the tree from it.
				retirement.descendants ??= pinDescendants(pin.process);
				retirement.attempts += 1;
				retirement.treeEnded = undefined;
			}
			let ended: boolean;
			try {
				ended = await pin.process.terminate({
					group: true,
					gracefulMs: nativeGraceMs(pending.gracefulMs),
					timeoutMs: pending.timeoutMs,
				});
			} catch (error) {
				if (retirement) {
					retirement.answers += 1;
					retirement.treeEnded = false;
				}
				logger.warn("Daemon kill refused; it stays pending", {
					name: record.snapshot.name,
					error: error instanceof Error ? error.message : String(error),
				});
				return current();
			}
			if (retirement) {
				retirement.answers += 1;
				retirement.treeEnded = ended;
			}
			if (!ended || pin.process.status() === "running") return current();
		}
		// The root is gone, or its kill answered for the tree. A descendant read before a kill that is still running
		// is a process that kill did not end: it is killed through its own pin, and the kill stays pending until it
		// has gone, because reaping now would free the name over it.
		const left = (retirement?.descendants ?? []).filter(each => each.status() === "running");
		if (left.length > 0) {
			for (const survivor of left) {
				void survivor.terminate({ group: true, gracefulMs: -1, timeoutMs: pending.timeoutMs }).catch(() => false);
			}
			return current();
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
				// The same gate a requested restart passes: the relaunch waits for any operation that holds this name,
				// and does nothing if that operation retired the service for good. The handle is dropped where the
				// relaunch runs, not where the timer expires: a stop that arrives while this work waits for the name
				// reads the record's own `restarting` state, which outlives the handle.
				this.#operate("restart", record.spec.name, async operation => {
					record.restartTimer = undefined;
					if (this.#records.get(record.spec.name) !== record) return;
					if (record.stopRequested || terminalState(record.snapshot.state)) return;
					// This timer belongs to the generation that exited into the backoff. A manual restart or a
					// replacing start ahead of it has already launched that generation's successor, and launching
					// again here would leave two processes of one service running.
					if (record.generation !== generation || record.snapshot.state !== "restarting") return;
					operation.phase = "launching";
					await this.#launch(record);
				});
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
		// A failed write leaves this record's disk copy stale; the stop that retires the name waits for it to land
		// ({@link #stopRecord}), while every other reader of this exit — a `wait`, a completion, the record's own
		// state — is answered now: what the exit was is known, whatever the disk has taken.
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
		// A `start` and the `wait` that follows it observe one launch: the asker names the generation it started.
		const boundGeneration = operation.generation ?? record.generation;
		// The record itself can be replaced: a `start` with `replace` makes a new one for the same name. The asker
		// that names the daemon it started is held to that daemon, not to a successor that counted its way here.
		const boundId = operation.id;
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
		// Retirement has begun for this generation: its readiness is stale, and no caller may chain work onto it.
		const retiring = (): boolean => record.snapshot.state === "stopping" || record.stopRequested;
		const readyObserved = (): boolean =>
			!retiring() &&
			(record.snapshot.readyAt !== undefined ||
				record.snapshot.state === "ready" ||
				(record.snapshot.state === "running" && !record.spec.ready));
		const generationEnded = (): boolean =>
			record.generation !== boundGeneration ||
			(boundId !== undefined && record.snapshot.id !== boundId) ||
			record.snapshot.state === "restarting";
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
			// Wake on observed readiness, a retirement, or any terminal state so the wait never blocks for the full
			// timeout; success is judged by readyObserved below.
			return readyObserved() || retiring() || terminalState(record.snapshot.state);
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
		return { op: "wait", daemon: { ...record.snapshot }, matched, timedOut };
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
					throw new Error(`Daemon ${operation.name} runs, but cannot be pinned to signal it now`);
				}
				if (pin.kind === "gone") throw new Error(`Daemon ${operation.name} process is unavailable`);
				pin.process.killTree(SIGNAL_NUMBER[operation.signal]);
			}
		}
		return { op: "send", daemon: { ...record.snapshot } };
	}

	/**
	 * Retires `record`'s current generation and holds its name until the generation is confirmed gone and its log,
	 * metadata, and completion are written. No clock bounds that: a kill that is still running, an exit nothing has
	 * confirmed, or a process that cannot be pinned keeps the operation `stopping`, which is what its asker is told,
	 * rather than letting a replacement launch over a process that is still there. `until` (a `performance.now()`
	 * time) is for the broker's own shutdown alone, which has no successor to keep the name for.
	 */
	async #stopRecord(
		record: ManagedDaemon,
		timeoutMs: number,
		options: { generation?: number; idle?: boolean; holder?: BrokerOperation; until?: number } = {},
	): Promise<void> {
		const { generation, idle = false, holder, until } = options;
		const phase = (next: DaemonOperationPhase): void => {
			if (holder) holder.phase = next;
		};
		phase("refreshing");
		await this.#refreshDetached(record, "request");
		if (generation !== undefined && record.generation !== generation) return;
		// Refresh yields: a new owner may have acquired a lease while this idle stop was waiting.
		if (idle && !this.#leaseIdleEligible(record)) return;
		if (terminalState(record.snapshot.state)) {
			phase("publishing");
			await record.terminalSettled;
			await this.#awaitPublished(record, until);
			return;
		}
		clearTimeout(record.leaseIdleTimer);
		record.leaseIdleTimer = undefined;
		record.stopRequested = true;
		if (record.restartTimer) {
			// The process of this generation is already gone; only its relaunch is pending. The state says so even
			// where the timer has expired and its relaunch waits behind this stop for the name, and that relaunch
			// reads this terminal state and does nothing.
			clearTimeout(record.restartTimer);
			record.restartTimer = undefined;
			record.snapshot.state = "exited";
			record.snapshot.exitedAt = Date.now();
			phase("publishing");
			record.terminalSettled = this.#publishTerminal(record);
			await record.terminalSettled;
			await this.#awaitPublished(record, until);
			return;
		}
		record.snapshot.state = "stopping";
		this.#persist(record);
		phase("stopping");
		const killWaitMs = Math.max(0, timeoutMs) + 1_000;
		const startedAt = performance.now();
		/**
		 * The generation this stop retires, kept here because the record's own pid is cleared when the root exits.
		 * A root's exit is not its tree's exit: the kill walks the tree, so only the kill answers for the tree.
		 */
		const retiring = { pid: record.snapshot.pid, processStart: record.snapshot.processStart };
		/** A native call that refused outright: no signal was sent, so the asker hears it rather than a phase. */
		let refused: unknown;
		/**
		 * What the kills of this generation have answered. It lives on the record because this stop is not the only
		 * path that kills the generation: a kill through a later pin ({@link #attemptPendingKill}) and recovery's own
		 * kill retire the same tree, and a result any of them got is the result for all of them.
		 */
		const retirement: RetirementKills = (record.retirement = {
			generation: record.generation,
			attempts: 0,
			answers: 0,
			treeEnded: undefined,
		});
		const terminateTree = (target: Process, gracefulMs: number): void => {
			retirement.attempts += 1;
			retirement.treeEnded = undefined;
			// The call walks the tree before each signal and can outlast its grace and its hard wait (`proctree.rs`), so
			// the loop below watches the record and this flag rather than awaiting the call. A negative grace still
			// sends the TERM; it skips only the wait for it. The rejection handler is attached where the call starts.
			void target
				.terminate({ group: true, gracefulMs: nativeGraceMs(gracefulMs), timeoutMs: killWaitMs })
				.then(ended => {
					retirement.answers += 1;
					retirement.treeEnded = ended;
				})
				.catch(error => {
					retirement.answers += 1;
					retirement.treeEnded = false;
					refused = error;
					logger.warn("Daemon terminate failed; the stop keeps the name until the process is gone", {
						name: record.snapshot.name,
						error: error instanceof Error ? error.message : String(error),
					});
				});
		};
		/** The descendants of this generation that are still running, of those pinned while its root was pinnable. */
		const survivors = (): Process[] => (retirement.descendants ?? []).filter(each => each.status() === "running");
		/**
		 * Whether the retiring generation's whole tree is confirmed gone. A kill that reported it gone says so for
		 * the whole tree, and until one answers, nothing else does: the root exits first and the record settles on
		 * that exit, so neither the record's state nor the root's absence speaks for a child that outlived them. A
		 * kill still running keeps the name. A kill that answered "not gone" keeps it until the root is gone *and*
		 * every descendant pinned while it could be pinned is gone too, which is the only reading left once nothing
		 * can walk the tree. Where nothing killed this generation at all (a pty, or a process this broker cannot pin
		 * yet), the pin decides, as it did before any of this.
		 */
		const treeConfirmedGone = (): boolean => {
			if (retirement.attempts === 0) return pinDaemon(retiring).kind === "gone";
			if (retirement.answers < retirement.attempts) return false;
			if (retirement.treeEnded !== true && pinDaemon(retiring).kind !== "gone") return false;
			return survivors().length === 0;
		};
		const pin = pinDaemon(record.snapshot);
		if (pin.kind === "pinned") {
			// Taken before the kill, because a root that has gone cannot be walked from: these are what is left to
			// read when a kill answers "not gone" and the root is no longer there to ask again through.
			retirement.descendants = pinDescendants(pin.process);
			terminateTree(pin.process, timeoutMs);
		} else if (record.pty) {
			record.pty.kill();
		} else if (
			pin.kind === "unpinned" &&
			record.snapshot.pid !== undefined &&
			!record.pendingKills.some(pending => pending.target.pid === record.snapshot.pid)
		) {
			// Running, but not pinnable now (no descriptor left): killed through a
			// pin at a later refresh (the wait below refreshes), never by its pid.
			record.pendingKills.push({
				target: { pid: record.snapshot.pid, processStart: record.snapshot.processStart },
				generation: record.generation,
				gracefulMs: timeoutMs,
				timeoutMs: killWaitMs,
			});
		}
		let ptyKilledAgain = false;
		while (!(terminalState(record.snapshot.state) && treeConfirmedGone())) {
			// A call that threw sent no signal, so nothing is pending for a phase to describe: the asker hears it.
			if (refused !== undefined) throw refused;
			if (until !== undefined ? performance.now() >= until : this.#shuttingDown) break;
			phase(
				record.pendingKills.some(pending => pending.generation === record.generation)
					? "kill pending"
					: retirement.treeEnded === false
						? "exit unconfirmed"
						: "stopping",
			);
			if (!ptyKilledAgain && record.pty && performance.now() - startedAt >= killWaitMs) {
				record.pty.kill();
				ptyKilledAgain = true;
			}
			if (retirement.treeEnded === false) {
				// A call that answered "not gone" leaves the name held, so another goes from a fresh pin while one can
				// be taken. The polite signal went already: the retry skips the grace. Once the root is gone, nothing
				// can walk the tree from it, and the kill goes to each descendant pinned while it could be: a process
				// that outlived its root is exactly what this answer reports, and the name stays until it has gone.
				const again = pinDaemon(retiring);
				if (again.kind === "pinned") terminateTree(again.process, -1);
				else if (again.kind === "gone") {
					for (const survivor of survivors()) terminateTree(survivor, -1);
					if (!retirement.rootGoneLogged) {
						retirement.rootGoneLogged = true;
						logger.warn("Daemon root is gone while its tree was never confirmed gone", {
							name: record.snapshot.name,
							pid: retiring.pid,
							survivors: survivors().length,
						});
					}
				}
			}
			await Bun.sleep(50);
			await this.#refreshDetached(record, "poll");
		}
		// The name is held through the retired generation's log, metadata, and completion writes.
		phase("publishing");
		await record.terminalSettled;
		await this.#awaitPublished(record, until);
	}

	/**
	 * Waits until `record`'s own metadata is on disk. A write that failed leaves the disk saying this generation
	 * still runs, and handing its name on against that record would let the next broker recover a service nobody
	 * is running: the write is made again until it lands, and the stop that waits here reports `publishing`
	 * meanwhile. `until` (this broker's own shutdown, which has no successor to keep the name for) ends the wait.
	 *
	 * The queue is awaited before the mark is read, because `#persist` sets `persistedMeta` when it queues a write,
	 * not when the write lands: reading the mark alone would hand the name on while the write was still in flight.
	 */
	async #awaitPublished(record: ManagedDaemon, until?: number): Promise<void> {
		for (;;) {
			await record.persistQueue;
			if (record.persistedMeta !== undefined) return;
			if (until === undefined ? this.#shuttingDown : performance.now() >= until) return;
			await Bun.sleep(Math.min(persistRetryDelay(record.persistFailure?.failures ?? 1), 1_000));
			this.#persist(record);
		}
	}

	async #restart(name: string, holder?: BrokerOperation): Promise<DaemonRpcResult> {
		const record = this.#record(name);
		await this.#stopRecord(record, DAEMON_REPLACE_STOP_GRACE_MS, { holder });
		if (!terminalState(record.snapshot.state)) throw new Error(`Daemon ${name} did not stop`);
		await this.#relaunch(record, holder);
		return { op: "restart", daemon: { ...record.snapshot } };
	}

	/**
	 * Opens a fresh log for `record` and launches it again. Its caller has already retired the generation before it
	 * ({@link #stopRecord}), so this launches over nothing.
	 */
	async #relaunch(record: ManagedDaemon, holder?: BrokerOperation): Promise<void> {
		await record.log?.close();
		record.log = await DaemonLog.open(record.dir);
		record.stopRequested = false;
		// Settled history does not need subscription writes, but a new generation
		// must persist the owner's current capability for crash recovery.
		const owner = record.snapshot.owner;
		record.completionCapable = owner !== undefined && this.#completionSubscriptions.has(owner);
		record.completionSubscriptionId = owner === undefined ? undefined : this.#completionSubscriptions.get(owner);
		if (holder) holder.phase = "launching";
		await this.#launch(record);
		if (holder) holder.phase = "persisting";
		await record.persistQueue;
		this.#evaluateLeaseIdle(record);
	}

	async #mode(
		operation: Extract<DaemonOperation, { op: "mode" }>,
		holder?: BrokerOperation,
	): Promise<DaemonRpcResult> {
		const record = this.#record(operation.name);
		await this.#refreshDetached(record, "request");
		if (terminalState(record.snapshot.state) || record.snapshot.state === "stopping") {
			throw new Error(`Daemon ${operation.name} is ${record.snapshot.state}`);
		}
		if (operation.mode === "detached") {
			if (!record.spec.detached) {
				// The detached spec is applied after the running generation is gone, so one launch follows one stop even
				// if the stop is held: the old spec never launches, and the new one never launches twice.
				await this.#stopRecord(record, DAEMON_REPLACE_STOP_GRACE_MS, { holder });
				if (!terminalState(record.snapshot.state)) throw new Error(`Daemon ${operation.name} did not stop`);
				record.spec = { ...record.spec, detached: true, pty: false, persist: true };
				await this.#relaunch(record, holder);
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
		if (holder) holder.phase = "persisting";
		await record.persistQueue;
		return { op: "mode", daemon: { ...record.snapshot } };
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
		for (const entry of entries) {
			// A broker that is shutting down takes over no more of the scope. Records not yet read stay
			// as the previous broker left them, for the next broker to recover; shutdown() waits for the
			// one in flight and retires it.
			if (this.#shuttingDown) return;
			if (!entry.isDirectory()) continue;
			const dir = path.join(root, entry.name);
			try {
				const stored = await readStoredDaemonRecord(dir);
				if (!stored) continue;
				const { meta: decoded, spec: storedSpec, legacyLayout } = stored;
				const snapshot = parseDaemonSnapshot(decoded.daemon);
				const spec = parseDaemonSpec(storedSpec);
				const live = terminalState(snapshot.state) ? ({ kind: "gone" } as const) : pinDaemon(snapshot);
				const recoverableExit = !terminalState(snapshot.state) && snapshot.state !== "stopping";
				const detached = spec.detached && recoverableExit && live.kind !== "gone";
				// A daemon recovery must kill (a non-detached one of the previous broker,
				// or one it was stopping) that runs but cannot be pinned: never killed by
				// its bare pid, which may be another process's by now. It stays, running,
				// until a refresh pins it and kills it through the pin (#retryPendingKills).
				// A kill that reports the tree not gone leaves the name reserved, whatever the root reads as: the
				// record is not reaped, and the kill is retried through a pin at each refresh, as it is for one that
				// could not be pinned at all. Reaping it here would let a start launch over a process that is running,
				// and a root that has gone says nothing about a child that outlived it.
				let survived = false;
				// Read before the kill, as a stop reads them, and kept with the record: a kill that answered "not gone"
				// is retried through a pin, and once the root is gone these are all that is left to read.
				let retirement: RetirementKills | undefined;
				if (!detached && live.kind === "pinned") {
					retirement = { generation: 0, attempts: 1, answers: 0, descendants: pinDescendants(live.process) };
					const ended = await live.process
						.terminate({ group: true, gracefulMs: 500, timeoutMs: 2_000 })
						.catch(() => false);
					retirement.answers = 1;
					retirement.treeEnded = ended;
					survived = !ended || retirement.descendants?.some(each => each.status() === "running") === true;
				}
				const killLater = !detached && (live.kind === "unpinned" || survived);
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
					retirement,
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
			} catch (error) {
				logger.warn("Failed to recover daemon record", {
					name: entry.name,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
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
				if (this.#clients.size === 0) await this.shutdown();
			})().catch(error => {
				logger.warn("Daemon broker idle shutdown failed", {
					error: error instanceof Error ? error.message : String(error),
				});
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
	/**
	 * Called once the broker accepts connections. An embedding host connects its
	 * clients after this; a client that connects earlier finds no endpoint and
	 * spawns a competing broker process.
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
		const token = (await Bun.file(path.join(runtimeDir, TOKEN_FILE)).text()).trim();
		if (!token) throw new Error("Daemon broker token is empty");
		const broker = new DaemonBroker(
			projectDir,
			runtimeDir,
			token,
			idleGraceMs,
			restartBackoffBaseMs,
			options.endpointCheckMs ?? ENDPOINT_CHECK_MS,
			runtimeDirIdentity,
		);
		const cancelCleanup = postmortem.register("daemon-broker", () => broker.shutdown());
		try {
			await broker.run(options.onListening);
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
