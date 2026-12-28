/**
 * The daemon's unit table: identity, find-or-start, connection-bound leases,
 * idle timers, caps, supervision of `proc` units, module unit wrapping, the
 * board, completion/notify delivery, and persistence of all of it.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
// node:net only serves the TCP readiness probe of supervised services.
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { killProcessFamily, Process, type PtyRunResult, PtySession, processOutputFiles } from "@oh-my-pi/pi-natives";
import { truncateHead, truncateHeadBytes, truncateTail, truncateTailBytes } from "../tools/streaming-output";
import type { DaemonReadySpec } from "./daemon-types";
import { errorMessage, isEnoent, isRecord, logger, withTimeout } from "@oh-my-pi/pi-utils";
import { TerminalQueryResponder } from "@oh-my-pi/pi-utils/vterm";
import { compileNotifyPattern, type NotifyBatch, OutputNotifier } from "../async/notify";
import { hostHasInheritableConsole } from "../eval/py/spawn-options";
import { TextTap } from "../job-widgets/text-tap";
import { resolveDaemonSpawnOptions } from "../launch/spawn-options";
import { TerminalLines } from "../launch/terminal-lines";
import { TerminalReplay, type TerminalReplayRead } from "../launch/terminal-output";
import {
	adoptChild,
	isRecordedPipe,
	isSameProcess,
	killHeldGroup,
	type LaunchedChild,
	managedProcessLiveness,
	processStartTime,
	reapInheritedPipe,
	type RecoveredPipeTarget,
	spawnManagedChild,
	UnpinnedSpawnError,
} from "./children";
import type { DaemonModule, ManagedChild, ModuleClient, ModuleContext, ModuleTunnel, ModuleUnit } from "./module";
import { moduleStateDir, unitLogDir } from "./paths";
import {
	DAEMON_OUTPUT_PATTERN_FLAGS,
	DAEMON_PTY_COLUMNS,
	DAEMON_PTY_ROWS,
	type DaemonCompletionEvent,
	type DaemonEvent,
	type DaemonLogs,
	type DaemonOp,
	type DaemonResults,
	type DaemonSignal,
	type OpenRequest,
	type OpenResult,
	type ProcSpec,
	scopeKey,
	type UnitPolicy,
	type UnitRef,
	type UnitScope,
	type UnitSnapshot,
} from "./protocol";
import type { DaemonStore, StoredChildFds, StoredCompletionState, StoredUnit } from "./store";

const MAX_LOG_BYTES = 25 * 1024 * 1024;
const LOG_READ_BYTES = 2 * 1024 * 1024;
const READINESS_BUFFER_CHARS = 64 * 1024;
/** Bytes of text one log read returns at most. */
const LOG_TEXT_BYTES = 256 * 1024;
/** Lines (and styled rows) a log view keeps: the most a tail read returns. */
const LOG_VIEW_LINES = 1_000;
/** Unparsed output a log view holds before it replays it without a read asking. */
const LOG_VIEW_PENDING_CHARS = LOG_READ_BYTES / 4;
const DETACHED_READ_BYTES = 32 * 1024;
const DETACHED_TAIL_BYTES = READINESS_BUFFER_CHARS * 4;
const DETACHED_TUNNEL_DRAIN_MS = 2_000;
const RESTART_MAX_DELAY_MS = 30_000;
const RESTART_BACKOFF_BASE_MS = 1_000;
/** Uptime after which a crash no longer counts toward the restart backoff. */
const RESTART_STABLE_MS = 30_000;
/** Terminal `proc` units kept per scope for `logs`/`describe`; older history is deleted. */
const MAX_TERMINAL_UNITS_PER_SCOPE = 10;
/** Refresh cadence for detached units, deferred stops and outstanding wait maintenance. */
const DETACHED_POLL_MS = 250;
/** Maximum delay between retries of a unit record whose store write failed. */
const PERSIST_RETRY_MAX_MS = 5_000;
/** How often an unleased unit that reports in-flight work is re-checked for idleness. */
const BUSY_RECHECK_MS = 1_000;
/** Store meta key: fds the previous image kept across its re-exec, claimed by restored units or closed. */
const INHERITED_FDS_META = "inherited_fds";
const INHERITED_PIPE_STARTS_META = "inherited_pipe_starts";
const LOG_FILE = "output.log";
const PREVIOUS_LOG_FILE = "output.previous.log";
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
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

const EXTERNAL_POLICY: UnitPolicy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };

/** One control connection, as the unit table sees it. */
export interface UnitConnection {
	readonly client: ModuleClient;
	readonly closed: boolean;
	send(event: DaemonEvent): void;
}

export interface UnitTableOptions {
	store: DaemonStore;
	modules: readonly DaemonModule[];
	/** Started from a re-exec: restore `survive: "exec"` units and hold idle timers for the grace period. */
	resumed: boolean;
	/** How long dropped and restored leases are waited for before idle timers resume (`DAEMON_RESUME_LEASE_GRACE_MS` by default). */
	leaseGraceMs: number;
	/** Base delay (ms) for restart exponential backoff (`RESTART_BACKOFF_BASE_MS` by default). */
	restartBackoffBaseMs?: number;
	/** Any unit became live or terminal; the server re-evaluates its own idle exit. */
	onLivenessChange(): void;
}

type Op<O extends DaemonOp["op"]> = Extract<DaemonOp, { op: O }>;

/** The process a launch started, as its spawn path names it. */
interface LaunchLeader {
	pid: number;
	/** A pipe launch's child, its leader held unreaped until the launch is recorded. */
	child?: LaunchedChild;
	/** Stop the leader through its spawn path's own handle. */
	kill(): void;
}

interface ProcRuntime {
	/** Bumped on every launch; callbacks of an older launch are ignored. */
	launch: number;
	log?: UnitLog;
	child?: LaunchedChild;
	pty?: PtySession;
	/** Detached launch of this daemon image; absent for a re-adopted one. */
	detached?: { exited: boolean; child: Bun.Subprocess };
	stopRequested: boolean;
	/** Why the pending stop was requested; becomes `exitReason` when the process exits without its own error. */
	stopReason?: string;
	pidPublicationFailure?: { reason: string; terminated: Promise<boolean> };
	logReady: boolean;
	portReady: boolean;
	/** This launch's output so far, line by line as a terminal leaves each one. */
	lines: TerminalLines;
	/** The latest lines `lines` ended; readiness and `wait` patterns match them with the line in progress. */
	readinessBuffer: string;
	readyPattern?: RegExp;
	notify?: { tap: TextTap; notifier: OutputNotifier };
	restartTimer?: NodeJS.Timeout;
	consecutiveFailures: number;
	/** This generation's launch on the monotonic clock; absent after recovery. */
	launchedAt?: number;
	/** A stop whose identity or group cleanup still needs verification. */
	pendingKill?: PendingKill;
	terminalSettled?: Promise<void>;
	/** Serializes detached log reads so no byte is tracked twice. */
	detachedRead?: Promise<void>;
	monitoring: boolean;
}

interface PendingKill {
	target: RecoveredPipeTarget;
	launch: number;
	gracefulMs: number;
	timeoutMs: number;
	group?: { child: LaunchedChild; release: () => void };
	/** A previous daemon's non-surviving generation must be reaped, not restarted. */
	reap?: { completion: boolean; pipe: boolean };
	attempt?: Promise<boolean>;
}

interface InheritedPipeStart {
	pid: number;
	generation: string;
	startTick: string;
}

interface ModuleRuntime {
	module: DaemonModule;
	unit?: ModuleUnit;
	params: unknown;
	/** Last module snapshot (persisted for `survive: "detached"` modules). */
	state?: unknown;
	calls: number;
}

interface UnitEntry {
	snapshot: UnitSnapshot;
	proc?: ProcSpec;
	procRuntime?: ProcRuntime;
	moduleRuntime?: ModuleRuntime;
	/** Connection that registered an `external` unit. */
	externalConnection?: string;
	/** A `detach` removed this adopted process while requests may still hold the entry. */
	removedByDetach?: true;
	leases: Set<string>;
	lastUsed: number;
	idleTimer?: NodeJS.Timeout;
	/** Monotonic reconnect-grace deadline, retained across intervening leases and idle timer arms. */
	idleNotBefore?: number;
	pidStartedAt?: number;
	outputOffset: number;
	completion: StoredCompletionState;
	pendingCompletions: DaemonCompletionEvent[];
	/** Re-checked on every state change or output. */
	waiters: Set<() => void>;
	tunnels: Set<ModuleTunnel>;
	/** Resolves when the unit is ready (or failed to be). */
	ready: Promise<void>;
	childFds?: StoredChildFds;
	/** Failed writes are retried even after the unit settles, until the store accepts them. */
	persistFailure?: { failures: number; timer: NodeJS.Timeout };
}

function isTerminal(state: UnitSnapshot["state"]): boolean {
	return state === "exited" || state === "failed";
}

function isSettled(state: UnitSnapshot["state"]): boolean {
	return isTerminal(state) || state === "restarting";
}

function identity(kind: string, scope: UnitScope, key: string): string {
	return `${kind}\u0000${scopeKey(scope)}\u0000${key}`;
}

function copySnapshot(snapshot: UnitSnapshot): UnitSnapshot {
	return { ...snapshot, pids: [...snapshot.pids], readyPending: snapshot.readyPending && [...snapshot.readyPending] };
}

async function fileTextSlice(filePath: string, head: boolean): Promise<string> {
	try {
		const { size } = await fsp.stat(filePath);
		if (size === 0) return "";
		const start = head ? 0 : Math.max(0, size - LOG_READ_BYTES);
		return await Bun.file(filePath)
			.slice(start, Math.min(start + LOG_READ_BYTES, size))
			.text();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

/** The first or last {@link LOG_READ_BYTES} a unit wrote, across its previous and current log files. */
async function readLogFiles(dir: string, head: boolean): Promise<string> {
	const [previous, current] = await Promise.all([
		fileTextSlice(path.join(dir, PREVIOUS_LOG_FILE), head),
		fileTextSlice(path.join(dir, LOG_FILE), head),
	]);
	const combined = `${previous}${previous && current && !previous.endsWith("\n") ? "\n" : ""}${current}`;
	return head ? truncateHeadBytes(combined, LOG_READ_BYTES).text : truncateTailBytes(combined, LOG_READ_BYTES).text;
}

/** The first (`head`) or last `count` of `lines` as text, each line ended, at most {@link LOG_TEXT_BYTES}. */
function logText(lines: string[], head: boolean, count: number): string {
	const text = (head ? lines.slice(0, count) : lines.slice(-count)).join("\n");
	const options = { maxLines: count, maxBytes: LOG_TEXT_BYTES };
	const kept = head ? truncateHead(text, options).content : truncateTail(text, options).content;
	return kept ? `${kept}\n` : "";
}

/** Feed output to `runtime`'s line view; the lines it ends join the readiness window and are returned. */
function takeLines(runtime: ProcRuntime, output: string): string {
	const ended = runtime.lines.write(output);
	if (ended) runtime.readinessBuffer = (runtime.readinessBuffer + ended).slice(-READINESS_BUFFER_CHARS);
	return ended;
}

/**
 * A unit log's tail kept replayed in memory for tail reads, in two slices: the
 * replay (parsed) and the output appended since (unparsed). A read replays the
 * unparsed slice first, and so does an append that grows it past
 * {@link LOG_VIEW_PENDING_CHARS}: a read costs the output since the last one,
 * not the whole read window.
 */
class LogView {
	readonly #replay: TerminalReplay;
	readonly #seeded: Promise<void>;
	#pending = "";
	#ready = false;

	/** `seed` resolves to the log's tail on disk as of the view's creation; later output arrives through {@link append}. */
	constructor(pty: boolean, seed: Promise<string>) {
		this.#replay = new TerminalReplay({ pty, lines: LOG_VIEW_LINES, rows: pty ? LOG_VIEW_LINES : 0 });
		this.#seeded = seed.then(output => {
			this.#replay.write(output);
			this.#ready = true;
		});
	}

	append(text: string): void {
		this.#pending += text;
		if (this.#ready && this.#pending.length >= LOG_VIEW_PENDING_CHARS) this.#consume();
	}

	async read(): Promise<TerminalReplayRead> {
		await this.#seeded;
		this.#consume();
		return this.#replay.read();
	}

	#consume(): void {
		this.#replay.write(this.#pending);
		this.#pending = "";
	}
}

/**
 * Rotating output log of one unit (`output.log` + one `output.previous.log`).
 * Opened in append mode so a re-exec'd daemon continues the file in place.
 */
class UnitLog {
	readonly #dir: string;
	readonly #path: string;
	#handle: fsp.FileHandle;
	#currentBytes: number;
	#queue: Promise<void> = Promise.resolve();
	#closed = false;
	#closing: Promise<void> | undefined;
	/** Set by {@link release}: the handle is closed and appends go straight to the file, holding no fd. */
	#released = false;
	/** In-memory replay of this log's tail, made by the first {@link tail} read. */
	#view: LogView | undefined;

	private constructor(dir: string, handle: fsp.FileHandle, currentBytes: number) {
		this.#dir = dir;
		this.#path = path.join(dir, LOG_FILE);
		this.#handle = handle;
		this.#currentBytes = currentBytes;
	}

	static async #append(dir: string): Promise<UnitLog> {
		const handle = await fsp.open(path.join(dir, LOG_FILE), "a", 0o600);
		try {
			return new UnitLog(dir, handle, (await handle.stat()).size);
		} catch (error) {
			await handle.close();
			throw error;
		}
	}

	/** `fresh`: discard earlier output; otherwise keep the last generation's log as the previous one. */
	static async open(dir: string, fresh: boolean): Promise<UnitLog> {
		await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
		const logPath = path.join(dir, LOG_FILE);
		const previousPath = path.join(dir, PREVIOUS_LOG_FILE);
		await fsp.rm(previousPath, { force: true });
		if (fresh) await fsp.rm(logPath, { force: true });
		else {
			try {
				await fsp.rename(logPath, previousPath);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
		return UnitLog.#append(dir);
	}

	/** Continue an existing log in place after a re-exec. */
	static async resume(dir: string): Promise<UnitLog> {
		await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
		return UnitLog.#append(dir);
	}

	append(text: string): void {
		if (text.length === 0 || this.#closed) return;
		this.#view?.append(text);
		const data = Buffer.from(text, "utf8");
		if (this.#released) {
			this.#writeSync(data);
			return;
		}
		this.#queue = this.#queue
			.then(async () => {
				// Queued while `release` closed the handle.
				if (this.#released) return this.#writeSync(data);
				if (this.#currentBytes > 0 && this.#currentBytes + data.byteLength > MAX_LOG_BYTES) await this.#rotate();
				await this.#handle.write(data);
				this.#currentBytes += data.byteLength;
			})
			.catch(error => logger.warn("Unit log write failed", { dir: this.#dir, error: errorMessage(error) }));
	}

	/**
	 * Close the handle ahead of a re-exec but keep the output: once this resolves
	 * every append so far is on disk and later ones are written synchronously
	 * (open, write, close), so output delivered up to the exec lands in the log
	 * and no log fd crosses it. {@link reacquire} undoes it.
	 */
	async release(): Promise<void> {
		if (this.#released || this.#closed) return;
		this.#queue = this.#queue.then(async () => {
			try {
				await this.#handle.close();
			} catch (error) {
				logger.warn("Unit log close failed", { dir: this.#dir, error: errorMessage(error) });
			}
			this.#released = true;
		});
		// Appends queued behind the close write synchronously once it is done; wait for those too.
		let queue: Promise<void>;
		do {
			queue = this.#queue;
			await queue;
		} while (queue !== this.#queue);
	}

	/** The re-exec failed: reopen the file and go back to queued appends. */
	async reacquire(): Promise<void> {
		if (!this.#released || this.#closed) return;
		const handle = await fsp.open(this.#path, "a", 0o600);
		try {
			this.#currentBytes = (await handle.stat()).size;
		} catch (error) {
			await handle.close();
			throw error;
		}
		this.#handle = handle;
		this.#released = false;
	}

	#writeSync(data: Buffer): void {
		try {
			fs.appendFileSync(this.#path, data, { mode: 0o600 });
			this.#currentBytes += data.byteLength;
		} catch (error) {
			logger.warn("Unit log write failed", { dir: this.#dir, error: errorMessage(error) });
		}
	}

	/** Resolves once every queued append is on disk. */
	flush(): Promise<void> {
		return this.#queue;
	}

	/**
	 * The log's last lines (and styled rows of PTY output) as a terminal shows them. The first call
	 * replays the tail on disk; later ones replay only what was appended since.
	 */
	async tail(pty: boolean): Promise<TerminalReplayRead> {
		const view = (this.#view ??= new LogView(pty, this.read(false)));
		try {
			return await view.read();
		} catch (error) {
			// A failed seed must not fail every later read with it.
			if (this.#view === view) this.#view = undefined;
			throw error;
		}
	}

	read(head: boolean): Promise<string> {
		const snapshot = this.#queue.then(() => readLogFiles(this.#dir, head));
		// Later appends queue behind the file snapshot; a failed read must not poison the queue.
		this.#queue = snapshot.then(
			() => undefined,
			() => undefined,
		);
		return snapshot;
	}

	close(): Promise<void> {
		this.#closed = true;
		this.#closing ??= this.#queue.then(() => (this.#released ? undefined : this.#handle.close()));
		return this.#closing;
	}

	async #rotate(): Promise<void> {
		await this.#handle.close();
		const previousPath = path.join(this.#dir, PREVIOUS_LOG_FILE);
		await fsp.rm(previousPath, { force: true });
		await fsp.rename(this.#path, previousPath);
		this.#handle = await fsp.open(this.#path, "a", 0o600);
		this.#currentBytes = 0;
	}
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

/** Hosts the port probe tries: the configured one, else both loopbacks (`localhost` servers may bind only `::1`). */
function readinessHosts(ready: DaemonReadySpec): readonly string[] {
	return ready.host === undefined ? ["127.0.0.1", "::1"] : [ready.host];
}

async function listeningHost(hosts: readonly string[], port: number): Promise<string | undefined> {
	const connected = await Promise.all(hosts.map(host => connectPort(host, port)));
	return hosts[connected.indexOf(true)];
}

function syncReadyPending(entry: UnitEntry): void {
	const runtime = entry.procRuntime;
	if (!runtime || entry.snapshot.state !== "starting") {
		entry.snapshot.readyPending = undefined;
		return;
	}
	const pending: ("log" | "port")[] = [];
	if (!runtime.logReady) pending.push("log");
	if (!runtime.portReady) pending.push("port");
	entry.snapshot.readyPending = pending.length > 0 ? pending : undefined;
}

type DaemonPin = { kind: "pinned"; process: Process } | { kind: "unpinned" } | { kind: "gone" };

/**
 * A failed pin is not evidence of exit: descriptor exhaustion can prevent it.
 * Only a matching kernel start mark authorizes a signal. Legacy records with
 * no mark remain live but unpinned until their pid is no longer present.
 */
function pinDaemon(target: { pid?: number; processStart?: string }): DaemonPin {
	if (target.pid === undefined) return { kind: "gone" };
	const ref = Process.fromPid(target.pid);
	if (ref) {
		if (ref.status() !== "running") return { kind: "gone" };
		const mark = ref.startMark;
		if (target.processStart === undefined || mark === null) return { kind: "unpinned" };
		if (mark !== target.processStart) return { kind: "gone" };
		return { kind: "pinned", process: ref };
	}
	try {
		process.kill(target.pid, 0);
		return { kind: "unpinned" };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// ESRCH proves exit; EPERM cannot be a child of this daemon's user.
		return { kind: code === "ESRCH" || code === "EPERM" ? "gone" : "unpinned" };
	}
}

/** Kill a PTY session's process; a session whose run has ended refuses, and has nothing left to kill. */
function killPty(session: PtySession): void {
	try {
		session.kill();
	} catch (error) {
		logger.debug("PTY session already ended", { error: errorMessage(error) });
	}
}

/** A refusal, or a termination that reports the root still running, fails the stop. */
async function terminateDaemonTree(
	target: Process,
	gracefulMs: number,
	timeoutMs: number,
	name: string,
	group = true,
): Promise<void> {
	const exited = await target.terminate({ group, gracefulMs, timeoutMs });
	if (!exited || target.status() === "running") throw new Error(`Unit ${name} did not stop`);
}

/**
 * Stop a process the daemon adopted rather than launched: TERM its tree, then SIGKILL its whole
 * family. Its process group is never signalled as such: unlike a launched unit's process it need
 * not lead one, and the group it is in may be its launcher's. A refused signal or family kill fails
 * the stop, and so does a family kill after which the pinned process still runs at `timeoutMs`.
 */
async function terminateAdopted(target: Process, timeoutMs: number, name: string): Promise<void> {
	target.killTree(os.constants.signals.SIGTERM);
	if (await target.waitForExit({ timeoutMs })) return;
	killProcessFamily([target.pid]);
	if (!(await target.waitForExit({ timeoutMs }))) throw new Error(`Unit ${name} did not stop`);
}

function defaultProcPolicy(proc: ProcSpec, hold: UnitPolicy["hold"] | undefined): UnitPolicy {
	const detached = hold === "detached";
	return {
		hold: hold ?? "leases",
		idleMs: 0,
		onIdle: "stop",
		restart: "no",
		survive: detached ? "detached" : proc.pty || process.platform !== "win32" ? "exec" : "none",
	};
}

/** The unit table of one daemon process. */
export class UnitTable {
	readonly #store: DaemonStore;
	readonly #modules = new Map<string, DaemonModule>();
	readonly #contexts = new Map<string, ModuleContext>();
	readonly #resumed: boolean;
	readonly #leaseGraceMs: number;
	readonly #restartBackoffBaseMs: number;
	readonly #onLivenessChange: () => void;
	readonly #units = new Map<string, UnitEntry>();
	readonly #byIdentity = new Map<string, UnitEntry>();
	/** In-flight creations, so concurrent opens of one identity converge. */
	readonly #starting = new Map<string, Promise<UnitEntry>>();
	readonly #leases = new Map<string, { entry: UnitEntry; connection: UnitConnection }>();
	readonly #connectionLeases = new Map<string, Set<string>>();
	readonly #watchers = new Set<UnitConnection>();
	/** Owner -> subscription id of the client that receives its completions. */
	readonly #subscriptions = new Map<string, string | undefined>();
	/** Owner -> connection currently reading its events. */
	readonly #ownerConnections = new Map<string, { connection: UnitConnection; subscriptionId: string }>();
	/** Live children module units spawned or adopted; their fds are kept across a re-exec. */
	readonly #moduleChildren = new Set<ManagedChild>();
	/** Fds the previous image kept across the re-exec that no unit has claimed yet. */
	readonly #inheritedFds = new Set<number>();
	readonly #recoveringPipes = new Set<number>();
	#restoring = true;
	#holdIdleUntil = 0;
	#shuttingDown = false;

	constructor(options: UnitTableOptions) {
		this.#store = options.store;
		this.#resumed = options.resumed;
		this.#leaseGraceMs = options.leaseGraceMs;
		this.#restartBackoffBaseMs = options.restartBackoffBaseMs ?? RESTART_BACKOFF_BASE_MS;
		this.#onLivenessChange = options.onLivenessChange;
		for (const module of options.modules) this.#modules.set(module.kind, module);
	}

	/** Module kind -> protocol version, for the welcome. */
	caps(): Record<string, number> {
		const caps: Record<string, number> = {};
		for (const [kind, module] of this.#modules) caps[kind] = module.version;
		return caps;
	}

	/** Initialize every module; a module whose init throws is logged and left serving without it. */
	async #initModules(signal?: AbortSignal): Promise<void> {
		for (const module of this.#modules.values()) {
			if (signal?.aborted) return;
			try {
				await module.init?.(this.#context(module));
			} catch (error) {
				logger.error("Daemon module init failed", { kind: module.kind, error: errorMessage(error) });
			}
		}
	}

	/** Initialize modules, then rebuild the table from the store. */
	async start(signal?: AbortSignal): Promise<void> {
		await this.#initModules(signal);
		if (signal?.aborted) return;
		if (this.#resumed) {
			this.#holdIdleUntil = performance.now() + this.#leaseGraceMs;
			// The daemon's own idle exit is held too; look again once the grace ends.
			setTimeout(() => this.#onLivenessChange(), this.#leaseGraceMs + 50);
			for (const fd of this.#readInheritedFds()) this.#inheritedFds.add(fd);
		}
		const pipeStarts = this.#resumed ? this.#readInheritedPipeStarts() : new Map<string, InheritedPipeStart>();
		this.#store.setMeta(INHERITED_FDS_META, "[]");
		this.#store.setMeta(INHERITED_PIPE_STARTS_META, "[]");
		for (const stored of this.#store.loadUnits()) {
			if (signal?.aborted) break;
			try {
				await this.#restore(stored, pipeStarts.get(stored.id));
			} catch (error) {
				logger.warn("Failed to restore daemon unit", { id: stored.id, error: errorMessage(error) });
				this.#store.deleteUnit(stored.id);
			}
		}
		this.#closeUnclaimedFds();
		this.#restoring = false;
		for (const entry of this.#units.values()) this.#evaluateIdle(entry);
	}

	#readInheritedFds(): number[] {
		try {
			const value: unknown = JSON.parse(this.#store.getMeta(INHERITED_FDS_META) ?? "[]");
			return Array.isArray(value) ? value.filter((fd): fd is number => Number.isSafeInteger(fd) && fd > 2) : [];
		} catch {
			return [];
		}
	}

	#readInheritedPipeStarts(): Map<string, InheritedPipeStart> {
		const starts = new Map<string, InheritedPipeStart>();
		try {
			const value: unknown = JSON.parse(this.#store.getMeta(INHERITED_PIPE_STARTS_META) ?? "[]");
			if (!Array.isArray(value)) return starts;
			for (const entry of value) {
				if (!Array.isArray(entry)) continue;
				const [id, start] = entry;
				if (
					typeof id === "string" &&
					isRecord(start) &&
					typeof start.pid === "number" &&
					Number.isSafeInteger(start.pid) &&
					start.pid > 1 &&
					typeof start.generation === "string" &&
					typeof start.startTick === "string" &&
					/^\d+$/.test(start.startTick)
				) {
					starts.set(id, { pid: start.pid, generation: start.generation, startTick: start.startTick });
				}
			}
		} catch {
			// An unreadable handoff cannot identify a live process.
		}
		return starts;
	}

	/** Close fds the previous image kept for units that did not come back. */
	#closeUnclaimedFds(): void {
		for (const fd of this.#inheritedFds) {
			try {
				fs.closeSync(fd);
			} catch {
				// Already closed.
			}
		}
		this.#inheritedFds.clear();
	}

	/** Whether a unit other than a `hold: "detached"` one is live, or restored units still wait for their clients. */
	keepsDaemonAlive(): boolean {
		if (performance.now() < this.#holdIdleUntil) return true;
		for (const entry of this.#units.values()) {
			if (entry.externalConnection !== undefined) continue;
			if (!isTerminal(entry.snapshot.state) && entry.snapshot.policy.hold !== "detached") return true;
		}
		return this.#starting.size > 0;
	}

	// ── ops ────────────────────────────────────────────────────────────────

	/** Refresh before serving a list; `list` itself also serves synchronous board readers. */
	async refresh(): Promise<void> {
		await Promise.all([...this.#units.values()].map(entry => this.#refreshDetached(entry)));
	}

	list(operation: Op<"list">): DaemonResults["list"] {
		const active: UnitSnapshot[] = [];
		const terminal: UnitSnapshot[] = [];
		for (const entry of this.#units.values()) {
			const snapshot = entry.snapshot;
			if (operation.kind !== undefined && snapshot.kind !== operation.kind) continue;
			if (operation.scope !== undefined && scopeKey(snapshot.scope) !== scopeKey(operation.scope)) continue;
			(isTerminal(snapshot.state) ? terminal : active).push(copySnapshot(snapshot));
		}
		active.sort((left, right) => left.createdAt - right.createdAt);
		terminal.sort((left, right) => (right.exitedAt ?? right.createdAt) - (left.exitedAt ?? left.createdAt));
		return { units: [...active, ...terminal] };
	}

	async describe(operation: Op<"describe">): Promise<DaemonResults["describe"]> {
		const entry = this.#resolve(operation.unit);
		await this.#refreshDetached(entry);
		this.#assertNotDetached(entry);
		return { unit: copySnapshot(entry.snapshot), proc: entry.proc };
	}

	watch(connection: UnitConnection): DaemonResults["watch"] {
		this.#watchers.add(connection);
		return {};
	}

	async open(connection: UnitConnection, request: OpenRequest): Promise<OpenResult> {
		const id = identity(request.kind, request.scope, request.key);
		for (;;) {
			const inFlight = this.#starting.get(id);
			if (!inFlight) break;
			await inFlight.catch(() => undefined);
		}
		let entry = this.#byIdentity.get(id);
		let created = false;
		if (request.unitId !== undefined || request.startedAt !== undefined || request.generation !== undefined) {
			if (
				!entry ||
				isTerminal(entry.snapshot.state) ||
				entry.snapshot.state === "stopping" ||
				request.replace ||
				(request.unitId !== undefined && entry.snapshot.id !== request.unitId) ||
				(request.startedAt !== undefined && entry.snapshot.startedAt !== request.startedAt) ||
				(request.generation !== undefined && entry.snapshot.generation !== request.generation)
			) {
				throw new Error(`Unit ${request.key} no longer has the requested browser generation`);
			}
		}
		if (request.adopt !== undefined && entry && !isTerminal(entry.snapshot.state)) {
			throw new Error(`Service ${request.key} already exists`);
		}
		if (entry && !isTerminal(entry.snapshot.state) && entry.snapshot.state !== "stopping" && !request.replace) {
			// Adopt the live unit.
		} else {
			const creation = this.#create(connection, request, entry);
			this.#starting.set(id, creation);
			try {
				entry = await creation;
			} finally {
				if (this.#starting.get(id) === creation) this.#starting.delete(id);
			}
			created = true;
		}
		this.#assertNotDetached(entry);
		entry.lastUsed = Date.now();
		let lease: string | undefined;
		if (request.lease !== false) lease = this.#addLease(entry, connection);
		// The connection closed while this open waited for the unit, so `disconnected` already ran without this lease.
		if (lease !== undefined && connection.closed) {
			this.#dropConnectionLeases(connection.client.connectionId);
			lease = undefined;
		}
		const generation = entry.snapshot.generation;
		if (request.awaitReady !== false) {
			try {
				if (entry.procRuntime && entry.proc?.ready) {
					const target = entry;
					await this.#waitFor(
						target,
						() =>
							target.snapshot.generation !== generation ||
							target.snapshot.readyAt !== undefined ||
							isTerminal(target.snapshot.state),
						entry.proc.ready.timeoutMs,
					);
				} else {
					await entry.ready;
				}
				if (entry.snapshot.generation !== generation) {
					throw new Error(`Unit ${request.key} was restarted while opening`);
				}
			} catch (error) {
				if (lease !== undefined) this.#dropLease(lease);
				throw error;
			}
		}
		this.#assertNotDetached(entry);
		const launchedAt = entry.procRuntime?.launchedAt;
		return {
			unit: copySnapshot(entry.snapshot),
			lease,
			created,
			launchedMsAgo: launchedAt === undefined ? undefined : performance.now() - launchedAt,
		};
	}

	release(connection: UnitConnection, leaseId: string): DaemonResults["release"] {
		const lease = this.#leases.get(leaseId);
		if (!lease || lease.connection.client.connectionId !== connection.client.connectionId) return {};
		this.#dropLease(leaseId);
		return {};
	}

	async stop(operation: Op<"stop">): Promise<DaemonResults["stop"]> {
		const entry = this.#resolve(operation.unit);
		if (operation.generation === undefined || operation.generation === entry.snapshot.generation) {
			await this.#stopEntry(entry, operation.timeoutMs, "stopped", false, operation.generation);
			this.#assertNotDetached(entry);
		}
		return { unit: copySnapshot(entry.snapshot) };
	}

	detach(operation: Op<"detach">): DaemonResults["detach"] {
		const entry = this.#resolve(operation.unit);
		if (!entry.snapshot.adopted) throw new Error(`Unit ${entry.snapshot.key} is not an adopted process`);
		// A stop that already sent TERM may still escalate; do not claim the process was left alone.
		if (entry.snapshot.state === "stopping") throw new Error(`Unit ${entry.snapshot.key} is already stopping`);
		this.#removeEntry(entry, "detach");
		this.#onLivenessChange();
		return { unit: copySnapshot(entry.snapshot) };
	}

	async restart(operation: Op<"restart">): Promise<DaemonResults["restart"]> {
		const entry = this.#resolve(operation.unit);
		await this.#restartEntry(entry);
		return { unit: copySnapshot(entry.snapshot) };
	}

	async mode(operation: Op<"mode">): Promise<DaemonResults["mode"]> {
		const entry = this.#resolve(operation.unit);
		const proc = entry.proc;
		if (!entry.procRuntime) throw new Error(`Unit ${entry.snapshot.key} is not a supervised process`);
		await this.#refreshDetached(entry);
		this.#assertLive(entry);
		const policy = entry.snapshot.policy;
		if (operation.mode === "detached") {
			if (policy.survive === "detached") {
				// Already launched in its own session: only the hold changes.
				entry.snapshot.policy = { ...policy, hold: "detached" };
				this.#transition(entry);
				this.#evaluateIdle(entry);
			} else if (!proc) {
				throw new Error(`Unit ${entry.snapshot.key} has no launch command to relaunch detached`);
			} else {
				await this.#restartEntry(entry, true);
			}
		} else {
			if (policy.hold === "detached" && operation.mode === "session") {
				throw new Error(`Detached unit ${entry.snapshot.key} must remain persistent`);
			}
			entry.snapshot.policy = { ...policy, hold: operation.mode === "persist" ? "persist" : "leases" };
			this.#transition(entry);
			this.#evaluateIdle(entry);
		}
		return { unit: copySnapshot(entry.snapshot) };
	}

	async logs(operation: Op<"logs">, signal?: AbortSignal): Promise<DaemonLogs> {
		const entry = this.#resolve(operation.unit);
		await this.#refreshDetached(entry);
		this.#assertNotDetached(entry);
		const cursor = operation.cursor ?? entry.snapshot.outputBytes;
		if (operation.follow && entry.snapshot.outputBytes <= cursor && !isTerminal(entry.snapshot.state)) {
			await this.#waitFor(
				entry,
				() => entry.snapshot.outputBytes > cursor || isTerminal(entry.snapshot.state),
				operation.timeoutMs,
				signal,
			);
			if (signal?.aborted) throw new Error(`Unit ${entry.snapshot.key} logs request cancelled`);
			this.#assertNotDetached(entry);
		}
		const lines = Math.max(1, Math.min(1_000, Math.floor(operation.lines)));
		let grep: RegExp | undefined;
		if (operation.grep) {
			try {
				grep = new RegExp(operation.grep, "u");
			} catch (error) {
				throw new Error(`Invalid log regex: ${errorMessage(error)}`);
			}
		}
		const log = entry.procRuntime?.log;
		const pty = entry.proc?.pty === true;
		const rows = pty && !grep ? lines : 0;
		let replayed: TerminalReplayRead;
		let written: number;
		if (log && !operation.head && !grep) {
			replayed = await log.tail(pty);
			// The view replays every append so far, those that arrived during the read included.
			written = entry.snapshot.outputBytes;
		} else {
			// The bytes the read sees: appends queued before it land first.
			written = entry.snapshot.outputBytes;
			const output = log
				? await log.read(operation.head)
				: await readLogFiles(unitLogDir(entry.snapshot.id), operation.head);
			const replay = new TerminalReplay({ pty, head: operation.head, lines: grep ? Infinity : lines, rows });
			replay.write(output);
			replayed = replay.read();
		}
		const matched = grep ? replayed.lines.filter(line => grep.test(line)) : replayed.lines;
		return {
			text: logText(matched, operation.head, lines),
			// `slice(-0)` keeps everything: a zero limit keeps nothing.
			terminalOutput: rows === 0 ? "" : replayed.rows.slice(-rows).join("\n"),
			cursor: written,
			unit: copySnapshot(entry.snapshot),
		};
	}

	async wait(operation: Op<"wait">, signal?: AbortSignal): Promise<DaemonResults["wait"]> {
		const entry = this.#resolve(operation.unit);
		await this.#refreshDetached(entry);
		this.#assertNotDetached(entry);
		const boundGeneration = entry.snapshot.generation;
		let pattern: RegExp | undefined;
		if (operation.pattern) {
			try {
				pattern = new RegExp(operation.pattern, DAEMON_OUTPUT_PATTERN_FLAGS);
			} catch (error) {
				throw new Error(`Invalid wait regex: ${errorMessage(error)}`);
			}
		}
		let match: string | undefined;
		const readyObserved = (): boolean =>
			entry.snapshot.readyAt !== undefined ||
			entry.snapshot.state === "ready" ||
			(entry.snapshot.state === "running" && !entry.proc?.ready);
		const generationEnded = (): boolean =>
			entry.snapshot.generation !== boundGeneration || entry.snapshot.state === "restarting";
		const condition = (): boolean => {
			if (generationEnded()) return true;
			if (pattern) {
				const runtime = entry.procRuntime;
				const found = pattern.exec(runtime ? runtime.readinessBuffer + runtime.lines.current : "");
				if (found) {
					match = found[0].slice(0, 500);
					return true;
				}
				return isTerminal(entry.snapshot.state);
			}
			if (operation.for === "exit") return isTerminal(entry.snapshot.state);
			return readyObserved() || isTerminal(entry.snapshot.state);
		};
		const woke = await this.#waitFor(entry, condition, operation.timeoutMs, signal);
		if (signal?.aborted) throw new Error(`Unit ${entry.snapshot.key} wait cancelled`);
		this.#assertNotDetached(entry);
		if (generationEnded()) {
			const exit = entry.snapshot.exitCode === undefined ? "" : ` with exit code ${entry.snapshot.exitCode}`;
			throw new Error(
				`Unit ${entry.snapshot.key} generation ${boundGeneration} exited${exit}; ` +
					"the wait was rejected instead of continuing against a replacement generation",
			);
		}
		const matched = pattern ? match !== undefined : operation.for === "ready" ? readyObserved() : woke;
		if (isTerminal(entry.snapshot.state)) await entry.procRuntime?.terminalSettled;
		return { unit: copySnapshot(entry.snapshot), matched, match };
	}

	async send(operation: Op<"send">): Promise<DaemonResults["send"]> {
		const entry = this.#resolve(operation.unit);
		const runtime = entry.procRuntime;
		if (!runtime) throw new Error(`Unit ${entry.snapshot.key} accepts no input`);
		await this.#refreshDetached(entry);
		this.#assertLive(entry);
		if (operation.data === undefined && operation.signal === undefined) {
			throw new Error("send requires data or signal");
		}
		if (operation.data !== undefined) {
			if (entry.snapshot.policy.survive === "detached") {
				throw new Error(`Unit ${entry.snapshot.key} runs detached and has no stdin; only signals can be sent`);
			}
			if (runtime.pty) runtime.pty.write(operation.data);
			else if (runtime.child) {
				// PTYs interpret Enter as CR; pipe-backed programs need LF to end a line.
				const data = operation.data.endsWith("\r") ? `${operation.data.slice(0, -1)}\n` : operation.data;
				if (!runtime.child.write(data)) await runtime.child.drained();
			} else throw new Error(`Unit ${entry.snapshot.key} stdin is unavailable`);
		}
		if (operation.signal) {
			if (process.platform === "win32" && runtime.pty) {
				if (operation.signal === "SIGINT") runtime.pty.write("\u0003");
				else runtime.pty.kill();
			} else {
				this.#refreshMark(entry);
				const pin = pinDaemon({ pid: entry.snapshot.pids[0], processStart: entry.snapshot.processStart });
				if (pin.kind === "unpinned") {
					throw new Error(`Unit ${entry.snapshot.key} runs, but cannot be pinned to signal it now`);
				}
				if (pin.kind === "gone") throw new Error(`Unit ${entry.snapshot.key} process is unavailable`);
				pin.process.killTree(SIGNAL_NUMBER[operation.signal]);
			}
		}
		return { unit: copySnapshot(entry.snapshot) };
	}

	async call(connection: UnitConnection, operation: Op<"call">): Promise<DaemonResults["call"]> {
		const module = this.#modules.get(operation.module);
		if (!module?.call) throw new Error(`Daemon module ${operation.module} has no calls`);
		let target: { snapshot: UnitSnapshot; unit: ModuleUnit } | undefined;
		let entry: UnitEntry | undefined;
		if (operation.unit !== undefined) {
			entry = this.#resolve(operation.unit);
			await entry.ready;
			const unit = entry.moduleRuntime?.unit;
			if (entry.snapshot.kind !== module.kind || !unit) {
				throw new Error(`Unit ${entry.snapshot.id} is not a ${module.kind} unit`);
			}
			target = { snapshot: copySnapshot(entry.snapshot), unit };
			entry.lastUsed = Date.now();
			entry.moduleRuntime!.calls++;
			this.#evaluateIdle(entry);
		}
		try {
			return {
				result: await module.call(
					this.#context(module),
					operation.method,
					operation.params,
					connection.client,
					target,
				),
			};
		} finally {
			if (entry?.moduleRuntime) {
				entry.moduleRuntime.calls--;
				entry.lastUsed = Date.now();
				this.#evaluateIdle(entry);
			}
		}
	}

	/** Check that `ref` accepts a tunnel, before the connection leaves control mode. */
	async attachable(ref: UnitRef): Promise<UnitSnapshot> {
		const entry = this.#resolve(ref);
		await entry.ready;
		this.#assertNotDetached(entry);
		if (entry.moduleRuntime?.unit) return copySnapshot(entry.snapshot);
		if (entry.procRuntime && !isTerminal(entry.snapshot.state)) return copySnapshot(entry.snapshot);
		throw new Error(`Unit ${entry.snapshot.key} does not accept tunnels`);
	}

	/** Hand an attached tunnel to the unit. */
	async attach(ref: UnitRef, channel: string | undefined, tunnel: ModuleTunnel): Promise<void> {
		const entry = this.#resolve(ref);
		entry.lastUsed = Date.now();
		const unit = entry.moduleRuntime?.unit;
		if (unit) {
			await unit.attach(tunnel, channel);
			return;
		}
		const runtime = entry.procRuntime;
		if (!runtime) throw new Error(`Unit ${entry.snapshot.key} does not accept tunnels`);
		entry.tunnels.add(tunnel);
		tunnel.start(
			chunk => {
				if (runtime.pty) runtime.pty.write(new TextDecoder().decode(chunk));
				else runtime.child?.write(chunk);
			},
			() => {
				entry.tunnels.delete(tunnel);
			},
		);
	}

	register(connection: UnitConnection, operation: Op<"register">): DaemonResults["register"] {
		const now = Date.now();
		const id = crypto.randomUUID();
		const entry = this.#newEntry({
			id,
			kind: operation.kind,
			scope: operation.scope,
			key: operation.key,
			label: operation.label,
			policy: EXTERNAL_POLICY,
			now,
			supervised: false,
		});
		entry.snapshot.state = "running";
		entry.snapshot.pids = [operation.pid];
		entry.externalConnection = connection.client.connectionId;
		this.#units.set(id, entry);
		this.#emit(entry);
		return { unit: copySnapshot(entry.snapshot) };
	}

	/** Remove a unit `connection` registered; unknown units resolve quietly, anything else is refused. */
	unregister(connection: UnitConnection, operation: Op<"unregister">): DaemonResults["unregister"] {
		const ref = operation.unit;
		let entry: UnitEntry | undefined;
		if (typeof ref === "string") {
			entry = this.#units.get(ref);
		} else {
			// External units stay out of the identity index: match the triple among registrations.
			const wanted = identity(ref.kind, ref.scope, ref.key);
			for (const candidate of this.#units.values()) {
				if (candidate.externalConnection !== connection.client.connectionId) continue;
				const { kind, scope, key } = candidate.snapshot;
				if (identity(kind, scope, key) === wanted) {
					entry = candidate;
					break;
				}
			}
		}
		if (!entry) return { removed: false };
		if (entry.externalConnection !== connection.client.connectionId) {
			throw new Error(`Unit ${entry.snapshot.key} was not registered by this connection`);
		}
		this.#removeEntry(entry);
		return { removed: true };
	}

	subscribe(connection: UnitConnection, operation: Op<"subscribe">): DaemonResults["subscribe"] {
		const subscriptionId = operation.subscriptionId;
		for (const owner of operation.unsubscribes ?? []) {
			const current = this.#subscriptions.get(owner);
			if (!this.#subscriptions.has(owner) || (current !== undefined && current !== subscriptionId)) continue;
			this.#ownerConnections.delete(owner);
			this.#subscriptions.delete(owner);
			this.#setCompletionCapability(owner, false);
		}
		const acks = operation.acks ?? [];
		for (const completionId of acks) {
			for (const entry of this.#units.values()) {
				const index = entry.pendingCompletions.findIndex(item => item.completionId === completionId);
				if (index < 0) continue;
				const registration = this.#ownerConnections.get(entry.pendingCompletions[index].owner);
				if (
					!registration ||
					registration.connection.client.connectionId !== connection.client.connectionId ||
					registration.subscriptionId !== subscriptionId
				) {
					continue;
				}
				entry.pendingCompletions.splice(index, 1);
				this.#persist(entry);
			}
		}
		if (acks.length > 0) return {};
		const replays = new Set(operation.replays ?? []);
		const active = new Set(operation.owners);
		const detached = new Set(operation.detachedOwners ?? []);
		for (const [owner, current] of this.#subscriptions) {
			if (current !== subscriptionId || active.has(owner) || detached.has(owner)) continue;
			this.#ownerConnections.delete(owner);
			this.#subscriptions.delete(owner);
			this.#setCompletionCapability(owner, false);
		}
		for (const owner of active) {
			this.#subscriptions.set(owner, subscriptionId);
			this.#setCompletionCapability(owner, true);
			const previous = this.#ownerConnections.get(owner);
			const sameConnection = previous?.connection.client.connectionId === connection.client.connectionId;
			// A returning owner does not get notify reports of output printed while it was away.
			if (!sameConnection) this.#skipUnwatchedOutput(owner);
			this.#ownerConnections.set(owner, { connection, subscriptionId });
			if (sameConnection && !replays.has(owner)) continue;
			for (const entry of this.#units.values()) {
				for (const completion of entry.pendingCompletions) {
					if (completion.owner === owner) connection.send(completion);
				}
			}
		}
		for (const owner of detached) {
			const current = this.#subscriptions.get(owner);
			if (this.#subscriptions.has(owner) && current !== subscriptionId) continue;
			this.#subscriptions.set(owner, subscriptionId);
			this.#setCompletionCapability(owner, true);
			if (this.#ownerConnections.get(owner)?.subscriptionId === subscriptionId) this.#ownerConnections.delete(owner);
		}
		return {};
	}

	/** A connection closed: drop its leases, registrations, watches, and owner bindings. */
	disconnected(connection: UnitConnection): void {
		const connectionId = connection.client.connectionId;
		this.#watchers.delete(connection);
		this.#dropConnectionLeases(connectionId);
		for (const [owner, registration] of this.#ownerConnections) {
			if (registration.connection.client.connectionId === connectionId) this.#ownerConnections.delete(owner);
		}
		// Deleting the current Map entry while iterating is safe.
		for (const entry of this.#units.values()) {
			if (entry.externalConnection === connectionId) this.#removeEntry(entry);
		}
		for (const module of this.#modules.values()) {
			try {
				module.disconnected?.(connection.client);
			} catch (error) {
				logger.warn("Daemon module disconnect hook failed", { kind: module.kind, error: errorMessage(error) });
			}
		}
	}

	/**
	 * First step of an in-place re-exec: flush every module unit, snapshot the
	 * surviving ones, and stop the rest along with `survive: "none"` processes.
	 * Surviving processes keep logging until {@link pauseOutput}, then
	 * {@link releaseLogs} is the last awaited step; {@link reexecFds} runs
	 * synchronously right before the exec,
	 * and {@link abortReexec} undoes all of it when the exec fails.
	 */
	async prepareReexec(): Promise<void> {
		this.#shuttingDown = true;
		const failures: unknown[] = [];
		// Deleting the current Map entry while iterating is safe.
		for (const entry of this.#units.values()) {
			clearTimeout(entry.persistFailure?.timer);
			try {
				if (this.#releaseForExit(entry)) continue;
				if (isTerminal(entry.snapshot.state)) continue;
				const survive = entry.snapshot.policy.survive;
				if (entry.moduleRuntime) {
					if (!(await this.#flushModule(entry, survive !== "none"))) {
						await this.#stopEntry(entry, 2_000, "daemon replaced");
					}
					continue;
				}
				const runtime = entry.procRuntime;
				if (!runtime) continue;
				if (survive === "none") await this.#stopEntry(entry, 2_000, "daemon replaced");
				else if (runtime.restartTimer) {
					// A relaunch racing the exec opens fds this image never records; the successor (or abortReexec) relaunches.
					clearTimeout(runtime.restartTimer);
					runtime.restartTimer = undefined;
				}
			} catch (error) {
				failures.push(error);
			}
		}
		await this.#disposeModules();
		if (failures.length > 0) {
			throw new AggregateError(
				failures,
				`Daemon re-exec preparation failed: ${failures.map(errorMessage).join("; ")}`,
			);
		}
	}

	/**
	 * Re-exec step after {@link prepareReexec}: stop reading the output of every
	 * process and module child. Resolves once each has delivered what it already
	 * read; what it has not read stays in the pipe or pty for the successor, so
	 * no byte is lost or logged twice across the exec.
	 */
	async pauseOutput(): Promise<void> {
		const paused: Promise<void>[] = [];
		for (const entry of this.#units.values()) {
			const runtime = entry.procRuntime;
			if (runtime?.child) paused.push(runtime.child.pauseOutput());
			// The pty pause is Unix-only in the natives; Windows never re-execs.
			else if (typeof runtime?.pty?.pauseOutput === "function") paused.push(runtime.pty.pauseOutput());
		}
		for (const child of this.#moduleChildren) paused.push(child.pauseOutput());
		const results = await Promise.allSettled(paused);
		for (const result of results) {
			if (result.status === "rejected") {
				logger.warn("Failed to pause child output before re-exec", { error: errorMessage(result.reason) });
			}
		}
	}

	/**
	 * Last awaited step of a re-exec, after {@link pauseOutput}: take every unit
	 * log off its fd. The successor continues the files in place, and no log fd
	 * crosses the exec whatever its close-on-exec flag.
	 */
	async releaseLogs(): Promise<void> {
		await Promise.all(Array.from(this.#units.values(), entry => entry.procRuntime?.log?.release()));
	}

	/**
	 * Second half of a re-exec, run synchronously right before it: record the
	 * fds of every surviving process and module child, persist them, and return
	 * them as the exec's keep list.
	 */
	reexecFds(): number[] {
		const keep = new Set<number>();
		const pipeStarts = new Map<string, InheritedPipeStart>();
		for (const entry of this.#units.values()) {
			const runtime = entry.procRuntime;
			if (!runtime || isTerminal(entry.snapshot.state) || entry.snapshot.policy.survive !== "exec") continue;
			const inherited = runtime.pendingKill?.target;
			const pid = runtime.child?.pid ?? inherited?.pid;
			const startTick = runtime.child ? runtime.child.inheritedStartTick() : inherited?.startTick;
			if (pid !== undefined && startTick !== undefined) {
				pipeStarts.set(entry.snapshot.id, { pid, generation: entry.snapshot.generation, startTick });
			}
			if (runtime.child) {
				const state = runtime.child.state();
				entry.childFds = { kind: "pipe", stdin: state.stdin, stdout: state.stdout, stderr: state.stderr };
				keep.add(state.stdin).add(state.stdout).add(state.stderr);
			} else if (runtime.pty) {
				const master = runtime.pty.masterFd();
				if (master !== null) {
					entry.childFds = { kind: "pty", master };
					keep.add(master);
				}
			}
			this.#persist(entry);
		}
		for (const child of this.#moduleChildren) {
			const state = child.state();
			keep.add(state.stdin).add(state.stdout).add(state.stderr);
		}
		const fds = Array.from(keep);
		this.#store.setMeta(INHERITED_FDS_META, JSON.stringify(fds));
		// A refused unit write must not remove the successor's proof of which pipe it inherited.
		this.#store.setMeta(INHERITED_PIPE_STARTS_META, JSON.stringify([...pipeStarts]));
		return fds;
	}

	/** The exec failed: undo {@link prepareReexec} for what survived it and keep serving. */
	async abortReexec(): Promise<void> {
		this.#store.setMeta(INHERITED_FDS_META, "[]");
		this.#store.setMeta(INHERITED_PIPE_STARTS_META, "[]");
		this.#shuttingDown = false;
		await this.#initModules();
		for (const entry of this.#units.values()) {
			entry.childFds = undefined;
			const runtime = entry.procRuntime;
			if (runtime?.log) {
				try {
					await runtime.log.reacquire();
				} catch (error) {
					// The log keeps appending synchronously.
					logger.warn("Failed to reopen unit log", { id: entry.snapshot.id, error: errorMessage(error) });
				}
			}
			if (runtime && !isTerminal(entry.snapshot.state) && entry.snapshot.policy.survive === "detached") {
				this.#monitorProc(entry, runtime.launch);
			}
			if (runtime?.child) runtime.child.resumeOutput();
			else if (typeof runtime?.pty?.resumeOutput === "function") runtime.pty.resumeOutput();
			if (runtime && entry.snapshot.state === "restarting" && !runtime.restartTimer) {
				void this.#relaunch(entry).catch(error =>
					logger.warn("Service restart failed", { id: entry.snapshot.id, error: errorMessage(error) }),
				);
			}
			this.#persist(entry);
			this.#evaluateIdle(entry);
		}
		for (const child of this.#moduleChildren) child.resumeOutput();
	}

	/** Stop everything except units that outlive the daemon; used by `shutdown`, the Windows `upgrade`, and daemon exit. */
	async shutdown(): Promise<void> {
		this.#shuttingDown = true;
		const failures: unknown[] = [];
		// Deleting the current Map entry while iterating is safe.
		for (const entry of this.#units.values()) {
			clearTimeout(entry.persistFailure?.timer);
			try {
				if (this.#releaseForExit(entry)) continue;
			} catch (error) {
				failures.push(error);
				continue;
			}
			const runtime = entry.procRuntime;
			try {
				if (entry.moduleRuntime) {
					if (isTerminal(entry.snapshot.state)) continue;
					// Detached module units are re-adopted by the next daemon.
					if (!(await this.#flushModule(entry, entry.snapshot.policy.survive === "detached"))) {
						await this.#stopEntry(entry, 2_000, "daemon exited");
					}
					continue;
				}
				const detached =
					entry.snapshot.policy.survive === "detached" &&
					!runtime?.stopRequested &&
					!isTerminal(entry.snapshot.state);
				if (detached) {
					// Outlives this daemon; the next one re-adopts it. Retire this launch's callbacks.
					if (runtime) {
						runtime.launch++;
						runtime.notify?.notifier.stop();
					}
					this.#persist(entry);
					continue;
				}
				if (!isTerminal(entry.snapshot.state)) await this.#stopEntry(entry, 2_000, "daemon exited");
			} catch (error) {
				failures.push(error);
			} finally {
				// A refused stop still closes its log; a later close error must not hide the refusal.
				clearTimeout(runtime?.restartTimer);
				try {
					await runtime?.log?.close();
				} catch (error) {
					failures.push(error);
				}
			}
		}
		await this.#disposeModules();
		for (const entry of this.#units.values()) clearTimeout(entry.persistFailure?.timer);
		if (failures.length > 0) {
			throw new AggregateError(failures, `Daemon shutdown failed: ${failures.map(errorMessage).join("; ")}`);
		}
	}

	/**
	 * Flush a live module unit and, with `capture`, persist its snapshot. True
	 * when the unit keeps running (captured); false when it must be stopped.
	 */
	async #flushModule(entry: UnitEntry, capture: boolean): Promise<boolean> {
		const runtime = entry.moduleRuntime!;
		const unit = runtime.unit;
		if (!unit) return true;
		try {
			await unit.flush?.();
		} catch (error) {
			logger.warn("Module unit flush failed", { id: entry.snapshot.id, error: errorMessage(error) });
		}
		if (!capture) return false;
		try {
			runtime.state = unit.snapshot?.();
		} catch (error) {
			runtime.state = undefined;
			logger.warn("Module unit could not be snapshotted", { id: entry.snapshot.id, error: errorMessage(error) });
		}
		if (runtime.state === undefined) return false;
		this.#persist(entry);
		return true;
	}

	async #disposeModules(): Promise<void> {
		for (const module of this.#modules.values()) {
			try {
				await module.dispose?.();
			} catch (error) {
				logger.warn("Daemon module dispose failed", { kind: module.kind, error: errorMessage(error) });
			}
		}
	}

	// ── creation ───────────────────────────────────────────────────────────

	/** Throw unless the refreshed unit is attached and neither stopping nor terminal. */
	#assertLive(entry: UnitEntry): void {
		this.#assertNotDetached(entry);
		if (isTerminal(entry.snapshot.state) || entry.snapshot.state === "stopping") {
			throw new Error(`Unit ${entry.snapshot.key} is ${entry.snapshot.state}`);
		}
	}

	/** Cancel `entry`'s idle countdown as the daemon exits, dropping it when it is an external connection; true when dropped. */
	#releaseForExit(entry: UnitEntry): boolean {
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
		entry.snapshot.idleAt = undefined;
		if (entry.externalConnection === undefined) return false;
		this.#removeEntry(entry);
		return true;
	}

	/** Completion delivery for a unit owned by `owner`: capable while that owner holds a subscription. */
	#completionFor(owner: string | undefined): UnitEntry["completion"] {
		return {
			capable: owner !== undefined && this.#subscriptions.has(owner),
			subscriptionId: owner === undefined ? undefined : this.#subscriptions.get(owner),
		};
	}

	/**
	 * A new `proc` unit entry after the scope's cap admits it: supervised when it runs `proc`, unsupervised when it
	 * adopts a running process (no `proc`).
	 */
	async #newProcEntry(request: OpenRequest, policy: UnitPolicy, proc: ProcSpec | undefined): Promise<UnitEntry> {
		await this.#enforceCap("proc", request.scope, policy.cap);
		return this.#newEntry({
			id: crypto.randomUUID(),
			kind: "proc",
			scope: request.scope,
			key: request.key,
			label: request.label ?? request.key,
			policy,
			now: Date.now(),
			owner: request.owner,
			supervised: proc !== undefined,
			proc,
		});
	}

	/**
	 * Retire `existing` in favor of the new proc `entry` (closing its log, handing over its undelivered completions
	 * when `inheritCompletions`), then arm `entry`'s completion delivery for its owner.
	 */
	async #supersedeProc(entry: UnitEntry, existing: UnitEntry | undefined, inheritCompletions: boolean): Promise<void> {
		if (existing) {
			await existing.procRuntime?.log?.close();
			if (inheritCompletions) entry.pendingCompletions = existing.pendingCompletions;
			existing.pendingCompletions = [];
			this.#removeEntry(existing);
		}
		entry.completion = this.#completionFor(entry.snapshot.owner);
	}

	#newEntry(init: {
		id: string;
		kind: string;
		scope: UnitScope;
		key: string;
		label: string;
		policy: UnitPolicy;
		now: number;
		owner?: string;
		supervised: boolean;
		proc?: ProcSpec;
	}): UnitEntry {
		return {
			snapshot: {
				id: init.id,
				kind: init.kind,
				scope: init.scope,
				key: init.key,
				label: init.label,
				generation: crypto.randomUUID(),
				state: "starting",
				pids: [],
				createdAt: init.now,
				startedAt: init.now,
				restartCount: 0,
				outputBytes: 0,
				owner: init.owner,
				leases: 0,
				policy: init.policy,
				command: init.proc ? [init.proc.application, ...init.proc.args].join(" ") : undefined,
				cwd: init.proc?.cwd,
				supervised: init.supervised,
			},
			proc: init.proc,
			leases: new Set(),
			lastUsed: init.now,
			outputOffset: 0,
			completion: { capable: false },
			pendingCompletions: [],
			waiters: new Set(),
			tunnels: new Set(),
			ready: Promise.resolve(),
		};
	}

	async #create(
		connection: UnitConnection,
		request: OpenRequest,
		existing: UnitEntry | undefined,
	): Promise<UnitEntry> {
		if (request.kind === "proc") {
			return request.adopt === undefined
				? this.#createProc(request, existing)
				: this.#adoptProc(request, request.adopt, existing);
		}
		const module = this.#modules.get(request.kind);
		if (!module) throw new Error(`Unknown daemon unit kind ${request.kind}`);
		if (existing && !isTerminal(existing.snapshot.state)) await this.#stopEntry(existing, 2_000, "replaced");
		if (existing) this.#removeEntry(existing);
		const policy: UnitPolicy = { ...module.policy(request.params), ...request.policy };
		await this.#enforceCap(request.kind, request.scope, policy.cap);
		const now = Date.now();
		const entry = this.#newEntry({
			id: crypto.randomUUID(),
			kind: request.kind,
			scope: request.scope,
			key: request.key,
			label: request.label ?? `${request.kind} ${request.key}`,
			policy,
			now,
			owner: request.owner,
			supervised: true,
			proc: request.proc,
		});
		const moduleRuntime: ModuleRuntime = { module, params: request.params, calls: 0 };
		entry.moduleRuntime = moduleRuntime;
		this.#insert(entry);
		try {
			const unit = await module.open(this.#context(module), {
				unitId: entry.snapshot.id,
				scope: request.scope,
				key: request.key,
				params: request.params,
				proc: request.proc,
				client: connection.client,
			});
			this.#bindModuleUnit(entry, unit);
		} catch (error) {
			this.#removeEntry(entry);
			throw error;
		}
		return entry;
	}

	/** Wire a live module unit into its entry. */
	#bindModuleUnit(entry: UnitEntry, unit: ModuleUnit): void {
		const runtime = entry.moduleRuntime!;
		runtime.unit = unit;
		entry.snapshot.label = unit.label;
		entry.snapshot.pids = unit.pids();
		entry.snapshot.state = "running";
		entry.snapshot.startedAt = Date.now();
		if (entry.snapshot.policy.survive !== "none") runtime.state = unit.snapshot?.();
		this.#trackPidStart(entry);
		this.#transition(entry);
		entry.ready = unit.ready.then(
			() => {
				if (isTerminal(entry.snapshot.state)) return;
				entry.snapshot.state = "ready";
				entry.snapshot.readyAt = Date.now();
				this.#transition(entry);
				this.#evaluateIdle(entry);
			},
			error => {
				logger.warn("Daemon module unit failed to become ready", {
					id: entry.snapshot.id,
					error: errorMessage(error),
				});
				const reason = `not ready: ${errorMessage(error)}`;
				void unit.stop(reason).catch(() => undefined);
				// Leave the board now so the next `open` starts a fresh unit instead of adopting this one.
				this.#settleModule(entry, unit, 1, reason);
				throw error;
			},
		);
		// Readiness failures surface through `open`/`attach`; unobserved ones must not crash the daemon.
		entry.ready.catch(() => undefined);
		void unit.exited.then(
			exit => this.#settleModule(entry, unit, exit.exitCode, exit.reason),
			error => this.#settleModule(entry, unit, undefined, errorMessage(error)),
		);
		this.#evaluateIdle(entry);
	}

	#settleModule(entry: UnitEntry, unit: ModuleUnit, exitCode: number | undefined, reason: string | undefined): void {
		if (entry.moduleRuntime?.unit !== unit || isTerminal(entry.snapshot.state)) return;
		entry.moduleRuntime.unit = undefined;
		entry.snapshot.state = exitCode !== undefined && exitCode !== 0 ? "failed" : "exited";
		entry.snapshot.exitCode = exitCode;
		entry.snapshot.exitReason = reason;
		entry.snapshot.exitedAt = Date.now();
		entry.snapshot.pids = [];
		entry.snapshot.idleAt = undefined;
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
		for (const tunnel of entry.tunnels) tunnel.close();
		this.#wake(entry);
		this.#removeEntry(entry);
		this.#onLivenessChange();
	}

	async #createProc(request: OpenRequest, existing: UnitEntry | undefined): Promise<UnitEntry> {
		const proc = request.proc;
		if (!proc) throw new Error("A proc unit needs a proc spec");
		if (!SERVICE_NAME.test(request.key)) {
			throw new Error("Service name must be 1-48 letters, numbers, dots, underscores, or hyphens");
		}
		const policy: UnitPolicy = { ...defaultProcPolicy(proc, request.policy?.hold), ...request.policy };
		if (policy.hold === "detached") policy.survive = "detached";
		if (policy.survive === "detached" && proc.pty) throw new Error("A detached service cannot allocate a PTY");
		if (
			proc.pty &&
			process.platform === "win32" &&
			[".bat", ".cmd"].includes(path.extname(proc.application).toLowerCase())
		) {
			throw new Error('Windows batch files require application "cmd.exe" with the batch path after "/c"');
		}
		if (existing) {
			await this.#refreshDetached(existing);
			if (!isTerminal(existing.snapshot.state)) {
				await this.#stopEntry(existing, 2_000, "replaced");
				if (!existing.removedByDetach && !isTerminal(existing.snapshot.state)) {
					throw new Error(`Service ${request.key} did not stop`);
				}
			}
			if (existing.pendingCompletions.length > 0 && !request.replace) {
				throw new Error(`Service ${request.key} has unacknowledged completion notifications`);
			}
		}
		if (proc.ready?.log) {
			try {
				new RegExp(proc.ready.log, DAEMON_OUTPUT_PATTERN_FLAGS);
			} catch (error) {
				throw new Error(`Invalid readiness regex: ${errorMessage(error)}`);
			}
		}
		if (proc.notify) compileNotifyPattern(proc.notify);
		const stat = await fsp.stat(proc.cwd);
		if (!stat.isDirectory()) throw new Error(`Service cwd is not a directory: ${proc.cwd}`);
		// A listener already on the port would satisfy the probe before this service binds it.
		if (proc.ready?.port !== undefined) {
			const busy = await listeningHost(readinessHosts(proc.ready), proc.ready.port);
			if (busy !== undefined) {
				throw new Error(
					`Port ${proc.ready.port} already accepts connections on ${busy} before ${request.key} started; another process holds it, so ready.port cannot tell when ${request.key} is ready. Stop that process or use another port.`,
				);
			}
		}
		const entry = await this.#newProcEntry(request, policy, proc);
		await this.#supersedeProc(entry, existing, Boolean(request.replace));
		entry.procRuntime = {
			launch: 0,
			log: await UnitLog.open(unitLogDir(entry.snapshot.id), true),
			stopRequested: false,
			logReady: !proc.ready?.log,
			portReady: proc.ready?.port === undefined,
			lines: new TerminalLines(),
			readinessBuffer: "",
			readyPattern: proc.ready?.log ? new RegExp(proc.ready.log, DAEMON_OUTPUT_PATTERN_FLAGS) : undefined,
			consecutiveFailures: 0,
			monitoring: false,
		};
		this.#insert(entry);
		await this.#launch(entry);
		return entry;
	}

	/**
	 * A `proc` unit over the running process `pid` (`o2ctl services add`), watched like a re-adopted
	 * detached unit: by pid liveness, its output read from the file its stdout (else stderr)
	 * writes, linked in as the unit log. It is stopped through its process family and never
	 * relaunched.
	 */
	async #adoptProc(request: OpenRequest, pid: number, existing: UnitEntry | undefined): Promise<UnitEntry> {
		if (!SERVICE_NAME.test(request.key)) {
			throw new Error("Service name must be 1-48 letters, numbers, dots, underscores, or hyphens");
		}
		if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid pid ${pid}`);
		if (pid === process.pid) throw new Error("The daemon cannot adopt itself");
		try {
			process.kill(pid, 0);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ESRCH") throw new Error(`No process with pid ${pid}`);
			if (code === "EPERM") throw new Error(`Process ${pid} belongs to another user`);
			throw error;
		}
		const target = Process.fromPid(pid);
		if (!target || target.status() !== "running") throw new Error(`No process with pid ${pid}`);
		for (const other of this.#units.values()) {
			if (!isTerminal(other.snapshot.state) && other.snapshot.pids.includes(pid)) {
				throw new Error(`Process ${pid} already belongs to ${other.snapshot.kind} unit ${other.snapshot.key}`);
			}
		}
		const policy: UnitPolicy = {
			hold: "leases",
			idleMs: 0,
			onIdle: "stop",
			...request.policy,
			restart: "no",
			survive: "detached",
		};
		const entry = await this.#newProcEntry(request, policy, undefined);
		const snapshot = entry.snapshot;
		snapshot.adopted = true;
		snapshot.command = target.args().join(" ") || undefined;
		snapshot.state = "running";
		snapshot.pids = [pid];
		snapshot.processStart = target.startMark ?? undefined;
		entry.pidStartedAt = target.startTime() ?? undefined;
		snapshot.startedAt = entry.pidStartedAt ?? snapshot.createdAt;
		const files = processOutputFiles(pid);
		const output = files.stdout ?? files.stderr;
		const dir = unitLogDir(snapshot.id);
		await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
		if (output !== undefined) {
			try {
				const logPath = path.join(dir, LOG_FILE);
				await fsp.symlink(output, logPath);
				// What it wrote before the adoption is in the log but not new output.
				entry.outputOffset = (await fsp.stat(logPath)).size;
				snapshot.outputBytes = entry.outputOffset;
			} catch (error) {
				await fsp.rm(dir, { recursive: true, force: true });
				throw error;
			}
		}
		await this.#supersedeProc(entry, existing, true);
		entry.procRuntime = {
			launch: 1,
			stopRequested: false,
			logReady: true,
			portReady: true,
			lines: new TerminalLines(),
			readinessBuffer: "",
			consecutiveFailures: 0,
			monitoring: false,
		};
		this.#insert(entry);
		this.#monitorProc(entry, entry.procRuntime.launch);
		this.#evaluateIdle(entry);
		return entry;
	}

	#insert(entry: UnitEntry): void {
		this.#units.set(entry.snapshot.id, entry);
		this.#byIdentity.set(identity(entry.snapshot.kind, entry.snapshot.scope, entry.snapshot.key), entry);
		this.#transition(entry);
		this.#onLivenessChange();
	}

	#removeEntry(entry: UnitEntry, reason?: "detach"): void {
		const id = entry.snapshot.id;
		if (this.#units.get(id) !== entry) return;
		if (entry.externalConnection === undefined) this.#store.deleteUnit(id);
		clearTimeout(entry.persistFailure?.timer);
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
		entry.snapshot.idleAt = undefined;
		const runtime = entry.procRuntime;
		clearTimeout(runtime?.restartTimer);
		this.#units.delete(id);
		const key = identity(entry.snapshot.kind, entry.snapshot.scope, entry.snapshot.key);
		if (this.#byIdentity.get(key) === entry) this.#byIdentity.delete(key);
		for (const leaseId of entry.leases) this.#unlinkLease(leaseId);
		entry.leases.clear();
		entry.snapshot.leases = 0;
		if (reason === "detach") {
			entry.removedByDetach = true;
			entry.pendingCompletions = [];
			// Retire the polling loop and any log read in flight without settling the process.
			runtime!.launch++;
			for (const tunnel of entry.tunnels) tunnel.close();
			this.#wake(entry);
		}
		if (runtime) {
			void (async () => {
				await runtime.log?.close();
				await fsp.rm(unitLogDir(id), { recursive: true, force: true });
			})().catch(error => logger.debug("Failed to delete unit logs", { id, error: errorMessage(error) }));
		}
		this.#broadcast({ ev: "unit", unit: copySnapshot(entry.snapshot), removed: true });
	}

	/** Evict least recently used unleased, idle units of `(kind, scope)` until one more fits under `cap`. */
	async #enforceCap(kind: string, scope: UnitScope, cap: number | undefined): Promise<void> {
		if (cap === undefined || cap <= 0) return;
		const scopeText = scopeKey(scope);
		const live = (): UnitEntry[] =>
			[...this.#units.values()].filter(
				entry =>
					entry.snapshot.kind === kind &&
					scopeKey(entry.snapshot.scope) === scopeText &&
					!isTerminal(entry.snapshot.state) &&
					entry.snapshot.state !== "stopping",
			);
		for (let units = live(); units.length >= cap; units = live()) {
			const victim = units
				.filter(entry => entry.leases.size === 0 && !this.#busy(entry))
				.sort((left, right) => left.lastUsed - right.lastUsed)[0];
			if (!victim) return;
			await this.#stopEntry(victim, 2_000, "evicted", true);
		}
	}

	// ── leases & idle ──────────────────────────────────────────────────────

	#addLease(entry: UnitEntry, connection: UnitConnection): string {
		const leaseId = crypto.randomUUID();
		this.#leases.set(leaseId, { entry, connection });
		entry.leases.add(leaseId);
		const connectionId = connection.client.connectionId;
		let leases = this.#connectionLeases.get(connectionId);
		if (!leases) {
			leases = new Set();
			this.#connectionLeases.set(connectionId, leases);
		}
		leases.add(leaseId);
		entry.snapshot.leases = entry.leases.size;
		this.#evaluateIdle(entry);
		this.#emit(entry);
		return leaseId;
	}

	/** Drop a lost connection's leases. Not a release: each unit waits out the reconnect grace before idling. */
	#dropConnectionLeases(connectionId: string): void {
		const graceUntil = performance.now() + this.#leaseGraceMs;
		for (const leaseId of this.#connectionLeases.get(connectionId) ?? []) {
			const entry = this.#leases.get(leaseId)?.entry;
			if (entry) entry.idleNotBefore = Math.max(entry.idleNotBefore ?? 0, graceUntil);
			this.#dropLease(leaseId);
		}
		this.#connectionLeases.delete(connectionId);
	}

	#unlinkLease(leaseId: string) {
		const lease = this.#leases.get(leaseId);
		if (lease) {
			this.#leases.delete(leaseId);
			const connectionId = lease.connection.client.connectionId;
			const leases = this.#connectionLeases.get(connectionId);
			if (leases?.delete(leaseId) && leases.size === 0) this.#connectionLeases.delete(connectionId);
		}
		return lease;
	}

	#dropLease(leaseId: string): void {
		const lease = this.#unlinkLease(leaseId);
		if (!lease) return;
		const entry = lease.entry;
		entry.leases.delete(leaseId);
		entry.snapshot.leases = entry.leases.size;
		entry.lastUsed = Date.now();
		const unit = entry.moduleRuntime?.unit;
		if (unit?.released) {
			try {
				unit.released(lease.connection.client);
			} catch (error) {
				logger.warn("Module unit release hook failed", { id: entry.snapshot.id, error: errorMessage(error) });
			}
		}
		this.#evaluateIdle(entry);
		this.#emit(entry);
	}

	#busy(entry: UnitEntry): boolean {
		const runtime = entry.moduleRuntime;
		if (!runtime) return false;
		if (runtime.calls > 0) return true;
		try {
			return runtime.unit?.busy() ?? false;
		} catch {
			return false;
		}
	}

	#idleEligible(entry: UnitEntry): boolean {
		return (
			!this.#shuttingDown &&
			this.#units.get(entry.snapshot.id) === entry &&
			entry.snapshot.policy.hold === "leases" &&
			entry.leases.size === 0 &&
			entry.externalConnection === undefined &&
			!isSettled(entry.snapshot.state) &&
			entry.snapshot.state !== "stopping" &&
			entry.snapshot.state !== "starting"
		);
	}

	/** Arm or clear the idle timer from the unit's policy, leases, and in-flight work. */
	#evaluateIdle(entry: UnitEntry): void {
		const policy = entry.snapshot.policy;
		if (!this.#idleEligible(entry)) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = undefined;
			entry.snapshot.idleAt = undefined;
			return;
		}
		if (this.#busy(entry)) {
			// Work can end without a notification; look again shortly.
			clearTimeout(entry.idleTimer);
			entry.snapshot.idleAt = undefined;
			entry.idleTimer = setTimeout(() => {
				entry.idleTimer = undefined;
				this.#evaluateIdle(entry);
			}, BUSY_RECHECK_MS);
			return;
		}
		if (entry.snapshot.idleAt !== undefined && entry.idleTimer) return;
		clearTimeout(entry.idleTimer);
		const now = performance.now();
		const delay = Math.max(policy.idleMs, this.#holdIdleUntil - now, (entry.idleNotBefore ?? 0) - now);
		const generation = entry.snapshot.generation;
		entry.snapshot.idleAt = Math.ceil(Date.now() + delay);
		entry.idleTimer = setTimeout(() => {
			entry.idleTimer = undefined;
			entry.snapshot.idleAt = undefined;
			if (!this.#idleEligible(entry) || entry.snapshot.generation !== generation) return;
			if (this.#busy(entry)) {
				this.#evaluateIdle(entry);
				return;
			}
			void this.#stopEntry(entry, 2_000, "idle", policy.onIdle === "flush-stop", generation).catch(error =>
				logger.warn("Idle stop failed", { id: entry.snapshot.id, error: errorMessage(error) }),
			);
		}, delay);
	}

	// ── proc supervision ───────────────────────────────────────────────────

	async #launch(entry: UnitEntry): Promise<void> {
		const runtime = entry.procRuntime!;
		const proc = entry.proc!;
		runtime.launch++;
		const launch = runtime.launch;
		runtime.stopRequested = false;
		runtime.stopReason = undefined;
		runtime.pidPublicationFailure = undefined;
		runtime.terminalSettled = undefined;
		const snapshot = entry.snapshot;
		snapshot.generation = crypto.randomUUID();
		snapshot.state = proc.ready ? "starting" : "running";
		snapshot.startedAt = Date.now();
		runtime.launchedAt = performance.now();
		snapshot.readyAt = undefined;
		snapshot.exitedAt = undefined;
		snapshot.exitCode = undefined;
		snapshot.exitReason = undefined;
		snapshot.pids = [];
		snapshot.processStart = undefined;
		snapshot.readyMatch = undefined;
		snapshot.outputBytes = 0;
		snapshot.supervised = true;
		runtime.logReady = !proc.ready?.log;
		runtime.portReady = proc.ready?.port === undefined;
		runtime.lines = new TerminalLines();
		runtime.readinessBuffer = "";
		entry.outputOffset = 0;
		entry.childFds = undefined;
		entry.pidStartedAt = undefined;
		syncReadyPending(entry);
		runtime.notify?.notifier.stop();
		runtime.notify = this.#armNotify(entry);
		// A daemon crash after spawn but before recording the PID can leave an unidentified child.
		try {
			this.#transition(entry, "required");
		} catch (error) {
			const message = `Cannot record launch of unit ${snapshot.key}: ${errorMessage(error)}`;
			await this.#settleProc(entry, launch, undefined, message, "no-restart");
			throw new Error(message, { cause: error });
		}
		try {
			if (snapshot.policy.survive === "detached") await this.#launchDetached(entry, launch);
			else if (proc.pty) await this.#launchPty(entry, launch);
			else await this.#launchPipe(entry, launch);
			if (proc.ready?.port !== undefined) void this.#pollPort(entry, launch, proc.ready);
			this.#markReady(entry);
		} catch (error) {
			if (runtime.pidPublicationFailure) throw error;
			const message = errorMessage(error);
			runtime.log?.append(`Service launch failed: ${message}\n`);
			await this.#settleProc(entry, launch, undefined, message);
		}
		this.#evaluateIdle(entry);
		this.#onLivenessChange();
	}

	/** Keep a refused PID write counted until cleanup proves the launch stopped. */
	async #setPid(entry: UnitEntry, launch: number, leader: LaunchLeader): Promise<void> {
		const { pid, child } = leader;
		// A pipe child was pinned before anything could reap it; a PTY or detached one only now.
		const target = child ? child.pin : (Process.fromPid(pid) ?? undefined);
		entry.snapshot.pids = [pid];
		entry.snapshot.processStart = target?.startMark ?? undefined;
		entry.pidStartedAt = target?.startTime() ?? undefined;
		try {
			this.#transition(entry, "required");
		} catch (error) {
			entry.snapshot.pids = [];
			entry.snapshot.processStart = undefined;
			entry.pidStartedAt = undefined;
			const runtime = entry.procRuntime!;
			const reason = `Cannot record PID of unit ${entry.snapshot.key}: ${errorMessage(error)}`;
			const terminated = this.#stopUnrecorded(entry.snapshot.key, leader).then(
				() => true,
				cause => {
					logger.warn("A unit whose PID write failed stays counted: its process group is not proven gone", {
						pid,
						error: errorMessage(cause),
					});
					return false;
				},
			);
			runtime.pidPublicationFailure = { reason, terminated };
			await this.#settleProc(entry, launch);
			await runtime.terminalSettled;
			throw new Error(reason, { cause: error });
		}
		child?.releaseLaunch();
	}

	/**
	 * Only a held leader lets this path prove group cleanup. Native pseudoterminal and
	 * detached handles do not give this code such a hold, so those rows stay counted.
	 */
	async #stopUnrecorded(name: string, leader: LaunchLeader): Promise<void> {
		const child = leader.child;
		if (!child?.pin) {
			leader.kill();
			throw new Error("the launch keeps no hold on its leader's process group");
		}
		try {
			// The pinned tree may have joined a different group. The launch hold only
			// keeps the original group number safe to signal.
			if (child.pin.status() === "running") await terminateDaemonTree(child.pin, -1, 2_000, name, false);
			await killHeldGroup(child.pid, 2_000, name);
		} finally {
			child.releaseLaunch();
		}
		await child.exited;
	}

	#trackPidStart(entry: UnitEntry): void {
		const pid = entry.snapshot.pids[0];
		entry.pidStartedAt = pid === undefined ? undefined : processStartTime(pid);
	}

	#ptyHandlers(entry: UnitEntry, launch: number, session: PtySession): (error: Error | null, chunk: string) => void {
		const runtime = entry.procRuntime!;
		// Nothing plays terminal for a supervised PTY, so a program probing for cursor
		// position or device attributes would block on the reply. Answer those queries
		// from the output stream. On Windows ConPTY's INHERIT_CURSOR handshake is answered
		// by the PTY layer (crates/natives/src/pty.rs), so it must not be answered twice.
		const responder = new TerminalQueryResponder({ hostCursorHandshake: process.platform === "win32" });
		return (error, chunk) => {
			if (launch !== runtime.launch) return;
			if (error) runtime.log?.append(`PTY output error: ${error.message}\n`);
			if (!chunk) return;
			const reply = responder.feed(chunk);
			if (reply) {
				try {
					session.write(reply);
				} catch {
					// The PTY may exit between its final output and the reply.
				}
			}
			for (const tunnel of entry.tunnels) tunnel.send(chunk);
			this.#onOutput(entry, launch, chunk);
		};
	}

	#watchPtyRun(entry: UnitEntry, launch: number, run: Promise<PtyRunResult>): void {
		void run.then(
			result => this.#settleProc(entry, launch, result.exitCode, result.timedOut ? "timed out" : undefined),
			error => this.#settleProc(entry, launch, undefined, errorMessage(error)),
		);
	}

	async #launchPty(entry: UnitEntry, launch: number): Promise<void> {
		const runtime = entry.procRuntime!;
		const proc = entry.proc!;
		const session = new PtySession();
		runtime.pty = session;
		const started = Promise.withResolvers<number | undefined>();
		const run = session.startArgv(
			{
				application: proc.application,
				args: proc.args,
				cwd: proc.cwd,
				env: { TERM: "xterm-256color", ...proc.env },
				cols: DAEMON_PTY_COLUMNS,
				rows: DAEMON_PTY_ROWS,
			},
			this.#ptyHandlers(entry, launch, session),
			(error, pid) => {
				if (error) {
					runtime.log?.append(`PTY startup callback failed: ${error.message}\n`);
					started.resolve(undefined);
					return;
				}
				started.resolve(Number.isSafeInteger(pid) && pid > 0 ? pid : undefined);
			},
		);
		this.#watchPtyRun(entry, launch, run);
		void run.then(
			() => started.resolve(undefined),
			() => started.resolve(undefined),
		);
		const pid = await started.promise;
		if (pid !== undefined && launch === runtime.launch)
			await this.#setPid(entry, launch, { pid, kill: () => killPty(session) });
	}

	#wirePipeChild(entry: UnitEntry, launch: number, child: LaunchedChild): void {
		const runtime = entry.procRuntime!;
		runtime.child = child;
		const stdoutDecoder = new TextDecoder();
		const stderrDecoder = new TextDecoder();
		const forward = (decoder: TextDecoder) => (chunk: Uint8Array) => {
			if (launch !== runtime.launch) return;
			for (const tunnel of entry.tunnels) tunnel.send(chunk);
			this.#onOutput(entry, launch, decoder.decode(chunk, { stream: true }));
		};
		child.onStdout(forward(stdoutDecoder));
		child.onStderr(forward(stderrDecoder));
		void child.exited.then(
			exit => {
				const tail = stdoutDecoder.decode() + stderrDecoder.decode();
				if (tail) this.#onOutput(entry, launch, tail);
				const code = exit.exitCode ?? (exit.signal === undefined ? undefined : 128 + exit.signal);
				return this.#settleProc(entry, launch, code);
			},
			error => this.#settleProc(entry, launch, undefined, errorMessage(error)),
		);
	}

	async #launchPipe(entry: UnitEntry, launch: number): Promise<void> {
		const proc = entry.proc!;
		let child: LaunchedChild;
		try {
			child = spawnManagedChild(
				{ application: proc.application, args: proc.args, env: proc.env, cwd: proc.cwd },
				{ holdLaunch: true, trackGroup: true },
			);
		} catch (error) {
			if (error instanceof UnpinnedSpawnError) {
				const runtime = entry.procRuntime!;
				const failure = { reason: error.message, terminated: error.cleanup };
				runtime.pidPublicationFailure = failure;
				if ((await error.cleanup) && runtime.pidPublicationFailure === failure)
					runtime.pidPublicationFailure = undefined;
			}
			throw error;
		}
		try {
			this.#wirePipeChild(entry, launch, child);
			await this.#setPid(entry, launch, { pid: child.pid, child, kill: () => child.kill("SIGKILL") });
		} finally {
			child.releaseLaunch();
		}
	}

	async #launchDetached(entry: UnitEntry, launch: number): Promise<void> {
		const runtime = entry.procRuntime!;
		const proc = entry.proc!;
		// The process writes its log itself; this daemon only reads it.
		await runtime.log?.close();
		runtime.log = undefined;
		const dir = unitLogDir(entry.snapshot.id);
		await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
		const output = await fsp.open(path.join(dir, LOG_FILE), "a", 0o600);
		try {
			const child = Bun.spawn([proc.application, ...proc.args], {
				cwd: proc.cwd,
				env: proc.env,
				stdio: ["ignore", output.fd, output.fd],
				...DAEMON_SPAWN_OPTIONS,
			});
			child.unref();
			const state = { exited: false, child };
			runtime.detached = state;
			void child.exited.then(
				exitCode => {
					state.exited = true;
					return this.#settleProc(entry, launch, exitCode);
				},
				error => this.#settleProc(entry, launch, undefined, errorMessage(error)),
			);
			await this.#setPid(entry, launch, { pid: child.pid, kill: () => child.kill("SIGKILL") });
		} finally {
			await output.close();
		}
		this.#monitorProc(entry, launch);
	}

	/** Persistence has its own retry timer; only missing marks need extra maintenance during waits. */
	#needsProcRefresh(entry: UnitEntry): boolean {
		if (entry.removedByDetach || isSettled(entry.snapshot.state)) return false;
		if (entry.snapshot.policy.survive === "detached" || entry.procRuntime?.pendingKill) return true;
		return (
			entry.waiters.size > 0 &&
			entry.snapshot.processStart === undefined &&
			entry.procRuntime?.child?.running === true
		);
	}

	/** Share one refresh monitor per launch; output and state still settle through their events. */
	#monitorProc(entry: UnitEntry, launch: number): void {
		const runtime = entry.procRuntime!;
		if (this.#shuttingDown || runtime.monitoring || !this.#needsProcRefresh(entry)) return;
		runtime.monitoring = true;
		void (async () => {
			try {
				while (!this.#shuttingDown && launch === runtime.launch && this.#needsProcRefresh(entry)) {
					await Bun.sleep(DETACHED_POLL_MS);
					if (this.#shuttingDown || launch !== runtime.launch || !this.#needsProcRefresh(entry)) return;
					await this.#refreshDetached(entry, "poll");
				}
			} finally {
				runtime.monitoring = false;
				// A quick restart can replace this launch before its sleeping monitor wakes.
				if (launch !== runtime.launch) this.#monitorProc(entry, runtime.launch);
			}
		})().catch(error => logger.warn("Failed to refresh unit", { id: entry.snapshot.id, error: errorMessage(error) }));
	}

	#onOutput(entry: UnitEntry, launch: number, raw: string): void {
		const runtime = entry.procRuntime!;
		if (launch !== runtime.launch) return;
		const text = raw.toWellFormed();
		runtime.log?.append(text);
		entry.snapshot.outputBytes += Buffer.byteLength(text, "utf8");
		this.#trackOutput(entry, launch, text);
	}

	#readDetachedOutput(entry: UnitEntry, launch: number, mode: "live" | "restore" = "live"): Promise<void> {
		const runtime = entry.procRuntime;
		if (!runtime || entry.snapshot.policy.survive !== "detached" || launch !== runtime.launch)
			return Promise.resolve();
		const read = (runtime.detachedRead ?? Promise.resolve()).then(async () => {
			if (launch !== runtime.launch) return;
			const logPath = path.join(unitLogDir(entry.snapshot.id), LOG_FILE);
			const ownedLog = !entry.snapshot.adopted;
			try {
				const file = await fsp.open(logPath, ownedLog ? "r+" : "r");
				try {
					const { size } = await file.stat();
					if (launch !== runtime.launch) return;
					const truncated = size < entry.outputOffset;
					if (truncated) {
						entry.outputOffset = 0;
						if (!ownedLog) entry.snapshot.outputBytes = 0;
						runtime.lines = new TerminalLines();
						runtime.readinessBuffer = "";
					}

					// Recovery and truncation need only a recent window, not a replay of the file.
					if (mode === "restore" || truncated) {
						const start = Math.max(entry.outputOffset, size - DETACHED_TAIL_BYTES);
						entry.snapshot.outputBytes += start - entry.outputOffset;
						entry.outputOffset = start;
					}
					if (entry.outputOffset < size) {
						const buffer = Buffer.allocUnsafe(Math.min(DETACHED_READ_BYTES, size - entry.outputOffset));
						const decoder = new TextDecoder();
						while (launch === runtime.launch && entry.outputOffset < size) {
							const length = Math.min(buffer.length, size - entry.outputOffset);
							const { bytesRead } = await file.read(buffer, 0, length, entry.outputOffset);
							if (launch !== runtime.launch || bytesRead === 0) return;
							entry.outputOffset += bytesRead;
							entry.snapshot.outputBytes += bytesRead;
							const chunk = buffer.subarray(0, bytesRead);
							const text = decoder.decode(chunk, { stream: entry.outputOffset < size });
							if (mode === "restore") {
								takeLines(runtime, text);
								continue;
							}
							let drains: Promise<void>[] | undefined;
							for (const tunnel of entry.tunnels) {
								if (tunnel.send(chunk)) continue;
								// A slow reader must not queue the backlog or stall the unit indefinitely.
								(drains ??= []).push(
									withTimeout(
										tunnel.drained(),
										DETACHED_TUNNEL_DRAIN_MS,
										"Service output tunnel stalled",
									).catch(() => tunnel.close()),
								);
							}
							this.#trackOutput(entry, launch, text);
							if (drains) await Promise.all(drains);
						}
					}
					if (ownedLog && size >= MAX_LOG_BYTES && launch === runtime.launch) {
						// The child keeps its append fd. Rewind the file offset, not the client cursor.
						await file.truncate(0);
						if (launch !== runtime.launch) return;
						entry.outputOffset = 0;
						this.#persist(entry);
					}
				} finally {
					await file.close();
				}
			} catch (error) {
				if (launch !== runtime.launch || isEnoent(error)) return;
				throw error;
			}
		});
		runtime.detachedRead = read.catch(() => undefined);
		return read;
	}

	#trackOutput(entry: UnitEntry, launch: number, output: string): void {
		const runtime = entry.procRuntime!;
		if (launch !== runtime.launch) return;
		const ended = takeLines(runtime, output);
		if (!runtime.logReady && runtime.readyPattern) {
			const match = runtime.readyPattern.exec(runtime.readinessBuffer + runtime.lines.current);
			if (match) {
				runtime.logReady = true;
				entry.snapshot.readyMatch = match[0].slice(0, 500);
				syncReadyPending(entry);
			}
		}
		this.#markReady(entry);
		// Output printed while the owner is away is read past: neither reported nor counted.
		if (runtime.notify) {
			runtime.notify.tap.append(ended);
			if (this.#ownerConnection(entry)) runtime.notify.notifier.poll();
			else runtime.notify.notifier.skip();
		}
		this.#wake(entry);
	}

	/** The notifier of a new launch; nothing without a `notify` regex or when it does not compile. */
	#armNotify(entry: UnitEntry): ProcRuntime["notify"] {
		const pattern = entry.proc?.notify;
		if (pattern === undefined) return undefined;
		try {
			const tap = new TextTap("out", entry.snapshot.key);
			// A service has no deadline: without refill its matches stop after one burst per start.
			const notifier = new OutputNotifier(
				compileNotifyPattern(pattern),
				tap,
				batch => this.#publishNotify(entry, pattern, batch),
				{ refill: false },
			);
			return { tap, notifier };
		} catch (error) {
			logger.warn("Service notify regex does not compile", { key: entry.snapshot.key, error: errorMessage(error) });
			return undefined;
		}
	}

	#ownerConnection(entry: UnitEntry): UnitConnection | undefined {
		const owner = entry.snapshot.owner;
		const registration = owner === undefined ? undefined : this.#ownerConnections.get(owner);
		return registration && !registration.connection.closed ? registration.connection : undefined;
	}

	#publishNotify(entry: UnitEntry, pattern: string, batch: NotifyBatch): void {
		if (batch.stopped && entry.procRuntime) entry.procRuntime.notify = undefined;
		const owner = entry.snapshot.owner;
		const connection = this.#ownerConnection(entry);
		if (owner === undefined || !connection) return;
		connection.send({ ev: "notify", owner, unit: copySnapshot(entry.snapshot), pattern, ...batch });
	}

	/** Read past what `owner`'s detached units wrote while it was away. */
	#skipUnwatchedOutput(owner: string): void {
		for (const entry of this.#units.values()) {
			const runtime = entry.procRuntime;
			if (entry.snapshot.owner !== owner || !runtime?.notify || entry.snapshot.policy.survive !== "detached")
				continue;
			void this.#readDetachedOutput(entry, runtime.launch).catch(error =>
				logger.warn("Failed to read detached unit output", { id: entry.snapshot.id, error: errorMessage(error) }),
			);
		}
	}

	/** Refresh identity, deferred stops and output; request-triggered writes bypass retry backoff. */
	async #refreshDetached(entry: UnitEntry, retry: "request" | "poll" = "request"): Promise<void> {
		if (retry === "request" && entry.persistFailure) this.#persist(entry);
		const runtime = entry.procRuntime;
		if (!runtime || isSettled(entry.snapshot.state)) return;
		this.#refreshMark(entry);
		if (runtime.pendingKill && (await this.#retryPendingKill(entry, runtime.pendingKill))) return;
		if (entry.snapshot.policy.survive !== "detached") return;
		const launch = runtime.launch;
		await this.#readDetachedOutput(entry, launch);
		if (launch !== runtime.launch || (runtime.detached && !runtime.detached.exited)) return;
		if (pinDaemon({ pid: entry.snapshot.pids[0], processStart: entry.snapshot.processStart }).kind !== "gone") return;
		await this.#settleProc(entry, launch);
	}

	/** Recover a missing mark only while an unexited child still belongs to this daemon. */
	#refreshMark(entry: UnitEntry): void {
		const snapshot = entry.snapshot;
		const runtime = entry.procRuntime!;
		const pid = snapshot.pids[0];
		if (snapshot.processStart !== undefined || pid === undefined) return;
		const child = runtime.child;
		const detached = runtime.detached;
		const ownChild =
			(child?.pid === pid && child.running) ||
			(detached?.child.pid === pid && detached.child.exitCode === null && detached.child.signalCode === null);
		if (!ownChild) return;
		const target = Process.fromPid(pid);
		if (!target || target.ppid !== process.pid || target.status() !== "running") return;
		const mark = target.startMark;
		if (mark === null) return;
		snapshot.processStart = mark;
		const pending = runtime.pendingKill;
		if (pending?.launch === runtime.launch && pending.target.pid === pid) pending.target.processStart ??= mark;
		this.#persist(entry);
	}

	async #retryPendingKill(entry: UnitEntry, pending: PendingKill, reportError = false): Promise<boolean> {
		pending.attempt ??= this.#attemptPendingKill(entry, pending).finally(() => {
			pending.attempt = undefined;
		});
		try {
			return await pending.attempt;
		} catch (error) {
			if (reportError) throw error;
			logger.warn("Daemon kill refused; it stays pending", {
				name: entry.snapshot.key,
				error: errorMessage(error),
			});
			return true;
		}
	}

	async #attemptPendingKill(entry: UnitEntry, pending: PendingKill): Promise<boolean> {
		const runtime = entry.procRuntime!;
		if (pending.launch !== runtime.launch || entry.removedByDetach) {
			pending.group?.release();
			if (runtime.pendingKill === pending) runtime.pendingKill = undefined;
			return false;
		}
		const inheritedPipe = this.#resumed && pending.reap?.pipe === true;
		const inheritedStop =
			inheritedPipe && entry.snapshot.state === "stopping"
				? { gracefulMs: pending.gracefulMs, timeoutMs: pending.timeoutMs, name: entry.snapshot.key }
				: undefined;
		const pin = pinDaemon(pending.target);
		if (
			pin.kind !== "pinned" &&
			(pending.group ? pending.group.child.running : pin.kind === "unpinned" && !inheritedStop)
		)
			return true;
		if (pin.kind === "pinned") {
			if (entry.snapshot.adopted) await terminateAdopted(pin.process, pending.gracefulMs, entry.snapshot.key);
			else
				await terminateDaemonTree(
					pin.process,
					pending.gracefulMs,
					pending.timeoutMs,
					entry.snapshot.key,
					pending.group === undefined && !pending.reap?.pipe,
				);
			if (pin.process.status() === "running") return true;
		}
		if (pending.group) {
			await killHeldGroup(pending.group.child.pid, pending.timeoutMs, entry.snapshot.key);
			pending.group.release();
		}
		if (
			pending.reap?.pipe &&
			// Keep a recovered pipe open until the group drains and any inherited wait is collected.
			managedProcessLiveness(pending.target.pid, entry.pidStartedAt, pending.target.processStart, {
				requireReap: this.#resumed,
			}) !== "gone" &&
			(!inheritedPipe || !(await this.#recoverPipe(entry, pending.target, inheritedStop)))
		) {
			return true;
		}
		if (pending.launch !== runtime.launch || runtime.pendingKill !== pending) return false;
		runtime.pendingKill = undefined;
		if (pending.reap) this.#reapRecovered(entry, pending.reap.completion);
		else if (runtime.child?.pid !== pending.target.pid) await this.#settleProc(entry, runtime.launch);
		return true;
	}

	async #recoverPipe(
		entry: UnitEntry,
		target: RecoveredPipeTarget,
		stop?: { gracefulMs: number; timeoutMs: number; name: string },
	): Promise<boolean> {
		const { pid } = target;
		if (this.#recoveringPipes.has(pid)) return false;
		// An inherited pipe and any adopted handle must never compete for the same wait.
		const allowUnmarkedReap =
			target.processStart === undefined &&
			target.startTick === undefined &&
			!this.#restoring &&
			![...this.#moduleChildren].some(child => child.pid === pid) &&
			![...this.#units.values()].some(other => {
				if (other === entry || other.snapshot.pids[0] !== pid) return false;
				const runtime = other.procRuntime;
				return runtime?.child || runtime?.pty || runtime?.detached || runtime?.pendingKill?.target.startTick;
			});
		this.#recoveringPipes.add(pid);
		try {
			return await reapInheritedPipe(target, allowUnmarkedReap, stop);
		} finally {
			this.#recoveringPipes.delete(pid);
		}
	}

	#reapRecovered(entry: UnitEntry, completion: boolean): void {
		if (isTerminal(entry.snapshot.state)) return;
		const snapshot = entry.snapshot;
		snapshot.state = "exited";
		snapshot.pids = [];
		snapshot.processStart = undefined;
		snapshot.exitedAt = Date.now();
		snapshot.exitReason = "daemon exited";
		snapshot.readyPending = undefined;
		snapshot.idleAt = undefined;
		entry.pidStartedAt = undefined;
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
		entry.procRuntime!.stopRequested = true;
		const owner = snapshot.owner;
		let event: DaemonCompletionEvent | undefined;
		if (completion && owner && entry.completion.capable && entry.pendingCompletions.length === 0) {
			event = { ev: "completed", completionId: crypto.randomUUID(), owner, unit: copySnapshot(snapshot) };
			entry.pendingCompletions.push(event);
		}
		this.#transition(entry);
		if (event) this.#ownerConnections.get(event.owner)?.connection.send(event);
		this.#pruneHistory(snapshot.scope);
		this.#onLivenessChange();
	}

	async #pollPort(entry: UnitEntry, launch: number, ready: DaemonReadySpec): Promise<void> {
		const runtime = entry.procRuntime!;
		const port = ready.port;
		if (port === undefined) return;
		const hosts = readinessHosts(ready);
		while (launch === runtime.launch && !isTerminal(entry.snapshot.state)) {
			if ((await listeningHost(hosts, port)) !== undefined) {
				runtime.portReady = true;
				syncReadyPending(entry);
				this.#markReady(entry);
				return;
			}
			await Bun.sleep(100);
		}
	}

	#markReady(entry: UnitEntry): void {
		const runtime = entry.procRuntime!;
		if (runtime.pidPublicationFailure || !entry.proc?.ready || entry.snapshot.state !== "starting") return;
		if (!runtime.logReady || !runtime.portReady) return;
		entry.snapshot.state = "ready";
		entry.snapshot.readyAt = Date.now();
		this.#transition(entry);
		this.#evaluateIdle(entry);
	}

	async #settleProc(
		entry: UnitEntry,
		launch: number,
		exitCode?: number,
		error?: string,
		recovery: "restart-if-configured" | "no-restart" = "restart-if-configured",
	): Promise<void> {
		const runtime = entry.procRuntime!;
		// `restarting` is settled: re-settling would double-count restarts and orphan the timer.
		if (launch !== runtime.launch || isSettled(entry.snapshot.state)) return;
		const pidFailure = runtime.pidPublicationFailure;
		if (pidFailure && !(await pidFailure.terminated)) return;
		await this.#readDetachedOutput(entry, launch);
		if (launch !== runtime.launch || isSettled(entry.snapshot.state)) return;
		// The last matches, the unterminated line included, go out ahead of the exit notice.
		runtime.notify?.tap.append(runtime.lines.current);
		runtime.notify?.notifier.finish();
		runtime.notify = undefined;
		runtime.child = undefined;
		runtime.pty = undefined;
		runtime.detached = undefined;
		runtime.pendingKill = undefined;
		const snapshot = entry.snapshot;
		snapshot.pids = [];
		snapshot.processStart = undefined;
		snapshot.exitedAt = Date.now();
		snapshot.exitCode = exitCode;
		const failureReason = pidFailure?.reason ?? error;
		snapshot.exitReason = failureReason ?? (runtime.stopRequested ? runtime.stopReason : undefined);
		snapshot.readyPending = undefined;
		snapshot.idleAt = undefined;
		entry.pidStartedAt = undefined;
		entry.childFds = undefined;
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
		const failed = failureReason !== undefined || (exitCode !== undefined && exitCode !== 0);
		const restart = snapshot.policy.restart;
		const shouldRestart =
			!pidFailure && !runtime.stopRequested && (restart === "always" || (restart === "on-failure" && failed));
		if (shouldRestart && recovery === "restart-if-configured" && !this.#shuttingDown) {
			const uptime =
				runtime.launchedAt === undefined ? Date.now() - snapshot.startedAt : performance.now() - runtime.launchedAt;
			runtime.consecutiveFailures = uptime >= RESTART_STABLE_MS ? 0 : runtime.consecutiveFailures + 1;
			snapshot.restartCount++;
			snapshot.readyAt = undefined;
			snapshot.readyMatch = undefined;
			snapshot.state = "restarting";
			const delay = Math.min(
				this.#restartBackoffBaseMs * 2 ** Math.min(runtime.consecutiveFailures, 5),
				RESTART_MAX_DELAY_MS,
			);
			runtime.log?.append(
				`\n[service exited${exitCode === undefined ? "" : ` with code ${exitCode}`}; restarting in ${delay}ms]\n`,
			);
			this.#transition(entry);
			runtime.restartTimer = setTimeout(() => {
				runtime.restartTimer = undefined;
				void this.#relaunch(entry).catch(err =>
					logger.warn("Service restart failed", { id: snapshot.id, error: errorMessage(err) }),
				);
			}, delay);
			return;
		}
		snapshot.state = failed && (pidFailure || !runtime.stopRequested) ? "failed" : "exited";
		for (const tunnel of entry.tunnels) tunnel.close();
		runtime.terminalSettled = this.#publishTerminal(entry);
		await runtime.terminalSettled;
	}

	async #relaunch(entry: UnitEntry): Promise<void> {
		const runtime = entry.procRuntime!;
		if (entry.snapshot.policy.survive !== "detached") {
			await runtime.log?.close();
			runtime.log = await UnitLog.open(unitLogDir(entry.snapshot.id), false);
		}
		await this.#launch(entry);
	}

	async #publishTerminal(entry: UnitEntry): Promise<void> {
		const runtime = entry.procRuntime!;
		const owner = entry.snapshot.owner;
		const completion: DaemonCompletionEvent | undefined =
			owner !== undefined && !runtime.stopRequested && this.#subscriptions.has(owner)
				? { ev: "completed", completionId: crypto.randomUUID(), owner, unit: copySnapshot(entry.snapshot) }
				: undefined;
		if (completion) entry.pendingCompletions.push(completion);
		await runtime.log?.close();
		if (entry.removedByDetach) return;
		runtime.log = undefined;
		this.#transition(entry);
		if (completion) this.#ownerConnections.get(completion.owner)?.connection.send(completion);
		this.#pruneHistory(entry.snapshot.scope);
		this.#onLivenessChange();
	}

	/** Keep the newest terminal `proc` units of a scope; older ones (without pending completions) are deleted. */
	#pruneHistory(scope: UnitScope): void {
		const scopeText = scopeKey(scope);
		const terminal = [...this.#units.values()]
			.filter(
				entry =>
					entry.procRuntime !== undefined &&
					isTerminal(entry.snapshot.state) &&
					entry.pendingCompletions.length === 0 &&
					scopeKey(entry.snapshot.scope) === scopeText,
			)
			.sort((left, right) => (right.snapshot.exitedAt ?? 0) - (left.snapshot.exitedAt ?? 0));
		for (const entry of terminal.slice(MAX_TERMINAL_UNITS_PER_SCOPE)) this.#removeEntry(entry);
	}

	async #stopEntry(
		entry: UnitEntry,
		timeoutMs: number,
		reason: string,
		flush = false,
		generation?: string,
	): Promise<void> {
		if (generation !== undefined && entry.snapshot.generation !== generation) return;
		if (reason === "idle" && (!this.#idleEligible(entry) || this.#busy(entry))) return;
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
		entry.snapshot.idleAt = undefined;
		const moduleRuntime = entry.moduleRuntime;
		if (moduleRuntime) {
			const unit = moduleRuntime.unit;
			if (!unit || isTerminal(entry.snapshot.state)) return;
			entry.snapshot.state = "stopping";
			this.#transition(entry);
			if (flush) {
				try {
					await unit.flush?.();
				} catch (error) {
					logger.warn("Module unit flush failed", { id: entry.snapshot.id, error: errorMessage(error) });
				}
			}
			try {
				await unit.stop(reason);
			} catch (error) {
				logger.warn("Module unit stop failed", { id: entry.snapshot.id, error: errorMessage(error) });
			}
			// Not a bare sleep race: its pending timer would hold a shut-down daemon open for the full timeout.
			await withTimeout(unit.exited, timeoutMs + 1_000, "module unit exit timed out").catch(() => {});
			this.#settleModule(entry, unit, undefined, reason);
			return;
		}
		const runtime = entry.procRuntime;
		if (!runtime) {
			this.#removeEntry(entry);
			return;
		}
		await this.#refreshDetached(entry);
		// Detached output refresh yields: an adopter or a restart may have won while the idle stop waited.
		if (generation !== undefined && entry.snapshot.generation !== generation) return;
		if (reason === "idle" && (!this.#idleEligible(entry) || this.#busy(entry))) return;
		if (entry.removedByDetach || isTerminal(entry.snapshot.state)) return;
		runtime.stopRequested = true;
		runtime.stopReason = reason;
		runtime.notify?.notifier.stop();
		if (runtime.restartTimer) {
			clearTimeout(runtime.restartTimer);
			runtime.restartTimer = undefined;
			entry.snapshot.state = "exited";
			entry.snapshot.exitedAt = Date.now();
			entry.snapshot.exitReason = reason;
			runtime.terminalSettled = this.#publishTerminal(entry);
			await runtime.terminalSettled;
			return;
		}
		entry.snapshot.state = "stopping";
		this.#transition(entry);
		const pid = entry.snapshot.pids[0];
		const child = runtime.child;
		if (!runtime.pendingKill && child && child.pid === pid) {
			const release = child.hold();
			if (release) {
				runtime.pendingKill = {
					target: { pid, processStart: entry.snapshot.processStart },
					launch: runtime.launch,
					gracefulMs: timeoutMs,
					timeoutMs: timeoutMs + 1_000,
					group: { child, release },
				};
			}
		}
		if (runtime.pendingKill) {
			this.#monitorProc(entry, runtime.launch);
			await this.#retryPendingKill(entry, runtime.pendingKill, true);
		} else {
			const pin = pinDaemon({ pid, processStart: entry.snapshot.processStart });
			if (pin.kind === "pinned") {
				if (entry.snapshot.adopted) await terminateAdopted(pin.process, timeoutMs, entry.snapshot.key);
				else await terminateDaemonTree(pin.process, timeoutMs, timeoutMs + 1_000, entry.snapshot.key);
			} else if (runtime.pty) {
				killPty(runtime.pty);
			} else if (pin.kind === "unpinned" && pid !== undefined) {
				runtime.pendingKill = {
					target: { pid, processStart: entry.snapshot.processStart },
					launch: runtime.launch,
					gracefulMs: timeoutMs,
					timeoutMs: timeoutMs + 1_000,
				};
				this.#monitorProc(entry, runtime.launch);
			} else if (pin.kind === "gone" && !runtime.child && !runtime.detached) {
				// No handle of this image reports the exit: the pid is proven gone.
				await this.#settleProc(entry, runtime.launch);
			}
		}
		const settled = await this.#waitFor(entry, () => isTerminal(entry.snapshot.state), timeoutMs + 1_000);
		if (!settled && runtime.pty) killPty(runtime.pty);
		// A stop deadline cannot take over settlement from the local child's reap handler.
		if (
			!settled &&
			!isTerminal(entry.snapshot.state) &&
			!runtime.pendingKill &&
			!runtime.child &&
			pinDaemon({ pid: entry.snapshot.pids[0], processStart: entry.snapshot.processStart }).kind === "gone"
		) {
			await this.#settleProc(entry, runtime.launch);
		}
	}

	async #restartEntry(entry: UnitEntry, detached = false): Promise<void> {
		const moduleRuntime = entry.moduleRuntime;
		if (moduleRuntime) throw new Error(`Module unit ${entry.snapshot.key} restarts by being opened again`);
		const runtime = entry.procRuntime;
		if (!runtime) throw new Error(`Unit ${entry.snapshot.key} cannot be restarted`);
		if (!entry.proc) throw new Error(`Service ${entry.snapshot.key} was adopted and has no command to restart`);
		await this.#stopEntry(entry, 2_000, "restarting");
		if (!isTerminal(entry.snapshot.state)) throw new Error(`Service ${entry.snapshot.key} did not stop`);
		if (detached) {
			// The old launch keeps its I/O and survival policy until it has stopped.
			entry.proc = { ...entry.proc, pty: false };
			entry.snapshot.policy = { ...entry.snapshot.policy, hold: "detached", survive: "detached" };
		}
		await runtime.log?.close();
		runtime.log =
			entry.snapshot.policy.survive === "detached"
				? undefined
				: await UnitLog.open(unitLogDir(entry.snapshot.id), false);
		runtime.stopRequested = false;
		entry.completion = this.#completionFor(entry.snapshot.owner);
		// A restarted unit is live again under its identity.
		this.#byIdentity.set(identity(entry.snapshot.kind, entry.snapshot.scope, entry.snapshot.key), entry);
		await this.#launch(entry);
	}

	#setCompletionCapability(owner: string, capable: boolean): void {
		const subscriptionId = capable ? this.#subscriptions.get(owner) : undefined;
		for (const entry of this.#units.values()) {
			if (entry.snapshot.owner !== owner) continue;
			// Settled history without pending events has nothing more to deliver.
			if (isTerminal(entry.snapshot.state) && entry.pendingCompletions.length === 0) continue;
			const clearPending = !capable && entry.pendingCompletions.length > 0;
			if (
				entry.completion.capable === capable &&
				entry.completion.subscriptionId === subscriptionId &&
				!clearPending
			) {
				continue;
			}
			entry.completion = { capable, subscriptionId };
			if (!capable) entry.pendingCompletions = [];
			this.#persist(entry);
		}
	}

	// ── restore ────────────────────────────────────────────────────────────

	async #restore(stored: StoredUnit, inherited?: InheritedPipeStart): Promise<void> {
		const entry = this.#newEntry({
			id: stored.id,
			kind: stored.kind,
			scope: stored.scope,
			key: stored.key,
			label: stored.label,
			policy: stored.policy,
			now: stored.snapshot.createdAt,
			owner: stored.owner,
			supervised: stored.snapshot.supervised,
			proc: stored.proc,
		});
		entry.snapshot = { ...stored.snapshot, leases: 0, idleAt: undefined };
		entry.pidStartedAt = stored.pidStartedAt;
		entry.outputOffset = stored.outputOffset;
		entry.completion = stored.completion;
		entry.pendingCompletions = stored.pendingCompletions;
		if (stored.owner && stored.completion.capable)
			this.#subscriptions.set(stored.owner, stored.completion.subscriptionId);
		const wasLive = !isTerminal(stored.snapshot.state);
		const survive = stored.policy.survive;

		if (stored.kind !== "proc") {
			const module = this.#modules.get(stored.kind);
			const restorable =
				wasLive &&
				module?.restore !== undefined &&
				stored.moduleState !== undefined &&
				(survive === "detached" || (survive === "exec" && this.#resumed));
			if (!module || !restorable) {
				this.#store.deleteUnit(stored.id);
				return;
			}
			entry.moduleRuntime = { module, params: undefined, calls: 0, state: stored.moduleState };
			this.#units.set(entry.snapshot.id, entry);
			this.#byIdentity.set(identity(entry.snapshot.kind, entry.snapshot.scope, entry.snapshot.key), entry);
			let unit: ModuleUnit | undefined;
			try {
				unit = await module.restore!(
					this.#context(module),
					{ unitId: stored.id, scope: stored.scope, key: stored.key, proc: stored.proc },
					stored.moduleState,
				);
			} catch (error) {
				logger.warn("Module unit restore failed", { id: stored.id, error: errorMessage(error) });
			}
			if (!unit) {
				this.#removeEntry(entry);
				return;
			}
			this.#bindModuleUnit(entry, unit);
			return;
		}

		const proc = stored.proc;
		if (!proc && !stored.snapshot.adopted) {
			this.#store.deleteUnit(stored.id);
			return;
		}
		entry.procRuntime = {
			launch: 1,
			stopRequested: false,
			logReady: !proc?.ready?.log || stored.snapshot.state === "ready",
			portReady: proc?.ready?.port === undefined || stored.snapshot.state === "ready",
			lines: new TerminalLines(),
			readinessBuffer: "",
			readyPattern: proc?.ready?.log ? new RegExp(proc.ready.log, DAEMON_OUTPUT_PATTERN_FLAGS) : undefined,
			consecutiveFailures: 0,
			monitoring: false,
		};
		this.#units.set(entry.snapshot.id, entry);
		this.#byIdentity.set(identity(entry.snapshot.kind, entry.snapshot.scope, entry.snapshot.key), entry);
		const runtime = entry.procRuntime;
		const pid = stored.snapshot.pids[0] ?? stored.pid;
		const pin = wasLive ? pinDaemon({ pid, processStart: entry.snapshot.processStart }) : ({ kind: "gone" } as const);
		const alive = wasLive && stored.snapshot.state !== "stopping" && pin.kind !== "gone";
		if (alive && survive === "detached") {
			if (stored.snapshot.state === "restarting") entry.snapshot.state = proc?.ready ? "starting" : "running";
			// The saved offset lags what the last daemon reported: read to the end before arming notify.
			try {
				await this.#readDetachedOutput(entry, runtime.launch, "restore");
			} catch (error) {
				logger.warn("Failed to read recovered detached output", { id: stored.id, error: errorMessage(error) });
			}
			entry.snapshot.supervised = false;
			// Its clients' leases died with the last daemon: give them time to reconnect and retake them.
			entry.idleNotBefore = performance.now() + this.#leaseGraceMs;
			runtime.notify = this.#armNotify(entry);
			if (proc?.ready?.port !== undefined && entry.snapshot.state !== "ready") {
				void this.#pollPort(entry, runtime.launch, proc.ready);
			}
			this.#monitorProc(entry, runtime.launch);
			this.#persist(entry);
			return;
		}
		// A record from a build before start marks falls back to its start time.
		const sameExecProcess =
			pin.kind === "pinned" ||
			(entry.snapshot.processStart === undefined && pid !== undefined && isSameProcess(pid, stored.pidStartedAt));
		const fds = stored.childFds;
		if (
			wasLive &&
			pid !== undefined &&
			survive === "exec" &&
			this.#resumed &&
			fds &&
			(fds.kind === "pipe" || (alive && sameExecProcess))
		) {
			runtime.stopRequested = stored.snapshot.state === "stopping";
			if (await this.#adoptExec(entry, fds, pid)) {
				if (runtime.stopRequested) {
					await this.#stopEntry(entry, 500, "daemon exited").catch(error =>
						logger.warn("Inherited pipe stop remains pending", { id: stored.id, error: errorMessage(error) }),
					);
				}
				return;
			}
		}
		if (survive === "exec" && this.#resumed && stored.snapshot.state === "restarting") {
			// prepareReexec held this pending restart across the exec.
			this.#persist(entry);
			void this.#relaunch(entry).catch(error =>
				logger.warn("Service restart failed", { id: stored.id, error: errorMessage(error) }),
			);
			return;
		}
		const pipe = isRecordedPipe(stored);
		if (wasLive && pid !== undefined && (pin.kind !== "gone" || pipe)) {
			runtime.pendingKill = {
				target: {
					pid,
					processStart: entry.snapshot.processStart,
					startTick:
						pipe && inherited?.pid === pid && inherited.generation === stored.snapshot.generation
							? inherited.startTick
							: undefined,
				},
				launch: runtime.launch,
				gracefulMs: 500,
				timeoutMs: 2_000,
				reap: { completion: stored.snapshot.state !== "stopping", pipe },
			};
			await this.#retryPendingKill(entry, runtime.pendingKill);
			if (!isTerminal(entry.snapshot.state)) this.#monitorProc(entry, runtime.launch);
		} else if (wasLive) {
			this.#reapRecovered(entry, stored.snapshot.state !== "stopping");
		} else {
			runtime.stopRequested = true;
		}
		this.#persist(entry);
	}

	/** Re-attach a pipe or PTY unit whose fds this image inherited from its predecessor. */
	async #adoptExec(entry: UnitEntry, fds: StoredChildFds, pid: number): Promise<boolean> {
		const runtime = entry.procRuntime!;
		const launch = runtime.launch;
		const owned = fds.kind === "pipe" ? [fds.stdin, fds.stdout, fds.stderr] : [fds.master];
		// Only fds the previous image kept name this unit's pipes; any other number may alias a live fd.
		if (!owned.every(fd => this.#inheritedFds.has(fd))) return false;
		try {
			runtime.log = await UnitLog.resume(unitLogDir(entry.snapshot.id));
			if (fds.kind === "pipe") {
				const child = adoptChild(
					{
						pid,
						startedAt: entry.pidStartedAt ?? entry.snapshot.startedAt,
						processStart: entry.snapshot.processStart,
						stdin: fds.stdin,
						stdout: fds.stdout,
						stderr: fds.stderr,
					},
					true,
				);
				if (!child) {
					await runtime.log.close();
					runtime.log = undefined;
					return false;
				}
				this.#claimInherited(...owned);
				this.#wirePipeChild(entry, launch, child);
			} else {
				const session = PtySession.adopt(fds.master, pid);
				this.#claimInherited(...owned);
				runtime.pty = session;
				this.#watchPtyRun(entry, launch, session.resume(this.#ptyHandlers(entry, launch, session)));
			}
		} catch (error) {
			logger.warn("Failed to adopt unit across re-exec", { id: entry.snapshot.id, error: errorMessage(error) });
			await runtime.log?.close();
			runtime.log = undefined;
			return false;
		}
		entry.childFds = undefined;
		if (entry.snapshot.state === "restarting") entry.snapshot.state = entry.proc?.ready ? "starting" : "running";
		runtime.notify = this.#armNotify(entry);
		if (entry.proc?.ready?.port !== undefined && entry.snapshot.state !== "ready") {
			void this.#pollPort(entry, launch, entry.proc.ready);
		}
		this.#persist(entry);
		return true;
	}

	// ── plumbing ───────────────────────────────────────────────────────────

	#context(module: DaemonModule): ModuleContext {
		let context = this.#contexts.get(module.kind);
		if (context) return context;
		const stateDir = moduleStateDir(module.kind);
		let created = false;
		const table = this;
		context = {
			get stateDir(): string {
				if (!created) {
					fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
					created = true;
				}
				return stateDir;
			},
			spawn: spec => table.#trackModuleChild(spawnManagedChild(spec)),
			adoptChild: state => {
				// Only fds inherited from the previous image name this child's pipes; any other number may alias a live fd.
				const fds = [state.stdin, state.stdout, state.stderr];
				if (!fds.every(fd => table.#inheritedFds.has(fd))) return undefined;
				const child = adoptChild(state);
				if (!child) return undefined;
				table.#claimInherited(...fds);
				return table.#trackModuleChild(child);
			},
			changed: unitId => table.#moduleChanged(unitId),
			unit: (scope, key) => {
				const entry = table.#byIdentity.get(identity(module.kind, scope, key));
				return entry && !isTerminal(entry.snapshot.state) ? entry.moduleRuntime?.unit : undefined;
			},
		};
		this.#contexts.set(module.kind, context);
		return context;
	}

	/** Remember a module's child until it exits, so its fds cross a re-exec. */
	#trackModuleChild(child: ManagedChild): ManagedChild {
		this.#moduleChildren.add(child);
		void child.exited.then(
			() => this.#moduleChildren.delete(child),
			() => this.#moduleChildren.delete(child),
		);
		return child;
	}

	/** Inherited fds now owned by an adopted unit or child; the rest are closed after restore. */
	#claimInherited(...fds: number[]): void {
		for (const fd of fds) this.#inheritedFds.delete(fd);
	}

	#moduleChanged(unitId: string): void {
		const entry = this.#units.get(unitId);
		const unit = entry?.moduleRuntime?.unit;
		if (!entry || !unit) return;
		// Work over long-lived tunnels reports itself here; it counts as use for cap eviction.
		entry.lastUsed = Date.now();
		entry.snapshot.label = unit.label;
		entry.snapshot.pids = unit.pids();
		this.#trackPidStart(entry);
		if (entry.snapshot.policy.survive !== "none") {
			try {
				entry.moduleRuntime!.state = unit.snapshot?.();
			} catch (error) {
				logger.warn("Module unit snapshot failed", { id: unitId, error: errorMessage(error) });
			}
		}
		this.#transition(entry);
		this.#evaluateIdle(entry);
	}

	#resolve(ref: UnitRef): UnitEntry {
		if (typeof ref === "string") {
			const byId = this.#units.get(ref);
			if (byId) return byId;
			// A bare service name resolves when exactly one `proc` unit carries it.
			const named = [...this.#units.values()].filter(
				entry => entry.snapshot.kind === "proc" && entry.snapshot.key === ref,
			);
			if (named.length === 1) return named[0];
			const names = [...this.#units.values()]
				.filter(entry => entry.snapshot.kind === "proc")
				.map(entry => entry.snapshot.key);
			throw new Error(`Unknown unit ${ref}${names.length ? `. Available: ${names.join(", ")}` : ""}`);
		}
		const entry = this.#byIdentity.get(identity(ref.kind, ref.scope, ref.key));
		if (!entry) throw new Error(`Unknown ${ref.kind} unit ${ref.key} in ${scopeKey(ref.scope)}`);
		return entry;
	}

	#assertNotDetached(entry: UnitEntry): void {
		if (entry.removedByDetach) throw new Error(`Unit ${entry.snapshot.key} was detached`);
	}

	/** Resolve on a match, timeout, cancellation, or detach (false). */
	async #waitFor(
		entry: UnitEntry,
		condition: () => boolean,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (entry.removedByDetach) return false;
		if (condition()) return true;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		let done = false;
		const finish = (): void => {
			if (done) return;
			done = true;
			entry.waiters.delete(check);
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolve(!entry.removedByDetach && condition());
		};
		const check = (): void => {
			if (entry.removedByDetach || condition()) finish();
		};
		entry.waiters.add(check);
		const timer = setTimeout(finish, Math.max(0, timeoutMs));
		if (signal?.aborted) finish();
		else signal?.addEventListener("abort", finish, { once: true });
		if (entry.procRuntime) this.#monitorProc(entry, entry.procRuntime.launch);
		const matched = await promise;
		if (signal?.aborted || entry.removedByDetach) return matched;
		await this.#refreshDetached(entry, "poll");
		return !entry.removedByDetach && condition();
	}

	#wake(entry: UnitEntry): void {
		// A satisfied waiter removes only itself; Set iteration tolerates that.
		for (const waiter of entry.waiters) waiter();
		if (entry.procRuntime && entry.waiters.size > 0) this.#monitorProc(entry, entry.procRuntime.launch);
	}

	/** A state transition: persist, publish to the board, wake waiters. */
	#transition(entry: UnitEntry, write: "best-effort" | "required" = "best-effort"): void {
		this.#persist(entry, write);
		this.#emit(entry);
		this.#wake(entry);
	}

	#emit(entry: UnitEntry): void {
		this.#broadcast({ ev: "unit", unit: copySnapshot(entry.snapshot) });
	}

	#broadcast(event: DaemonEvent): void {
		for (const watcher of this.#watchers) {
			if (watcher.closed) this.#watchers.delete(watcher);
			else watcher.send(event);
		}
	}

	#persist(entry: UnitEntry, write: "best-effort" | "required" = "best-effort"): void {
		if (entry.externalConnection !== undefined || this.#units.get(entry.snapshot.id) !== entry) {
			if (write === "required") throw new Error(`Unit ${entry.snapshot.key} is no longer registered`);
			return;
		}
		const snapshot = entry.snapshot;
		clearTimeout(entry.persistFailure?.timer);
		try {
			this.#store.saveUnit({
				id: snapshot.id,
				kind: snapshot.kind,
				scope: snapshot.scope,
				key: snapshot.key,
				label: snapshot.label,
				policy: snapshot.policy,
				proc: entry.proc,
				snapshot: { ...snapshot, leases: 0, idleAt: undefined },
				pid: snapshot.pids[0],
				pidStartedAt: entry.pidStartedAt,
				childFds: entry.childFds,
				moduleState: entry.moduleRuntime?.state,
				outputOffset: entry.outputOffset,
				owner: snapshot.owner,
				completion: entry.completion,
				pendingCompletions: entry.pendingCompletions,
			});
			const failed = entry.persistFailure;
			entry.persistFailure = undefined;
			if (failed) {
				logger.warn("Persisted daemon unit again", { id: snapshot.id, failedWrites: failed.failures });
			}
		} catch (error) {
			const failures = (entry.persistFailure?.failures ?? 0) + 1;
			const delay = Math.min(PERSIST_RETRY_MAX_MS, 100 * 2 ** Math.min(failures - 1, 6));
			const timer = setTimeout(() => {
				if (!this.#shuttingDown) this.#persist(entry);
			}, delay);
			timer.unref();
			entry.persistFailure = { failures, timer };
			if (failures === 1)
				logger.warn("Failed to persist daemon unit", { id: snapshot.id, error: errorMessage(error) });
			if (write === "required") throw error;
		}
	}
}
