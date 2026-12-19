import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import {
	getGlobalDaemonRuntimeDir,
	isEexist,
	isEnoent,
	isPidAlive,
	isRecord,
	logger,
	postmortem,
	toError,
} from "@oh-my-pi/pi-utils";
import { brokerEnvFromParent, resolveWorkerSpawnCmd } from "../subprocess/worker-client";
import { canonicalProjectDir, daemonBrokerEndpoint, daemonRuntimeDir } from "./paths";
import { daemonProcessDomain, readLiveDaemonBrokerPid } from "./presence";
import {
	DAEMON_BROKER_CONNECT_TIMEOUT_MS,
	DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS,
	DAEMON_BROKER_STARTUP_TIMEOUT_ENV,
	DAEMON_BROKER_STARTUP_TIMEOUT_MAX_MS,
	DAEMON_BROKER_STARTUP_TIMEOUT_MS,
	DAEMON_BROKER_WORKER_ARG,
	DAEMON_IDLE_GRACE_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_RUNTIME_DIR_ENV,
	type DaemonCompletionNotification,
	type DaemonOperation,
	type DaemonRpcResult,
	type DaemonWireMessage,
	parseDaemonRpcResult,
	parseDaemonWireMessage,
} from "./protocol";

const CONNECT_RETRY_MS = 50;
/**
 * Start a broker again when nothing has answered this long since the last start: the started one
 * exits at once when another broker still holds the scope lease (one that is shutting down).
 */
const RESPAWN_MS = 1_000;
/**
 * How long a connect waits for the broker to answer the ping on its first connection before it
 * also dials again; each further unanswered connection doubles it (1 s, 2 s, 4 s). Every unanswered
 * connection stays open until one is answered or the connect window ends, so a listener that never
 * answers delays a successor by one wait, and a slow broker's answer still counts.
 */
const FIRST_ANSWER_MS = 1_000;
/** Bounds of the delay between reconnects that keep failing; it doubles from the first to the second. */
const RECONNECT_MIN_MS = 50;
const RECONNECT_MAX_MS = 2_000;
const TOKEN_FILE = "broker.token";
/**
 * Past the startup bound of a broker this client started, how long it still waits for that broker
 * to answer or exit: the broker ends itself at its bound, or at the kernel alarm 5 s after it,
 * counted from its own runtime start, which comes a few milliseconds after `Bun.spawn` returns here;
 * the 2 s over the alarm absorb that, unless the exec itself stalls that long. The client kills
 * nothing.
 */
const STARTUP_WAIT_GRACE_MS = DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS + 2_000;
/**
 * Each broker a client starts writes its stdout and stderr to a scope file of its own,
 * `broker-start.<domain>.<client pid>.<id>.stderr`, so a crash is reported with that broker's output
 * alone. `<domain>` names the client's boot and pid namespace ({@link daemonProcessDomain}): a
 * client pid means something only there. The connect removes the file when it ends; a later start
 * removes the files of clients of its own domain that no longer run (one that died mid-connect),
 * whatever the files' times say, and keeps every other domain's.
 */
const BROKER_OUTPUT_PREFIX = "broker-start.";
const BROKER_OUTPUT_SUFFIX = ".stderr";
const BROKER_OUTPUT_NAME = /^broker-start\.([0-9a-f]{16})\.(\d+)\.[0-9a-f-]{36}\.stderr$/;
/** The name builds of 55faf12b gave the file: no domain; its pid is tested as is. */
const BROKER_OUTPUT_NAME_NO_DOMAIN = /^broker-start\.(\d+)\.[0-9a-f-]{36}\.stderr$/;
/**
 * The name builds of 6f929eee gave the file: no client at all, so its time alone can say its connect
 * is over. Such a file older than this is removed.
 */
const BROKER_OUTPUT_NAME_NO_CLIENT = /^broker-start\.[0-9a-f-]{36}\.stderr$/;
const BROKER_OUTPUT_NO_CLIENT_STALE_MS = 60 * 60_000;
/** The most of a broker's output an error quotes. */
const BROKER_OUTPUT_TAIL_BYTES = 2048;
/** Delay before replaying a completion its sink failed to handle, without dropping browser leases. */
const COMPLETION_RETRY_MS = 2_000;
/**
 * The broker must outlive whichever omp process happened to spawn it: other
 * clients (and persistent daemons) still hold its lease. Bun on Windows puts
 * every non-detached child in a kill-on-close job object owned by the parent,
 * so an undetached broker died with its spawner and took the scope's daemons
 * with it. Detached, it has no console; its daemons then spawn hidden.
 */
const BROKER_SPAWN_OPTIONS = { detached: true, windowsHide: true } as const;

interface PendingRequest {
	operation: DaemonOperation;
	resolve: (result: DaemonRpcResult) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
	removeAbort?: () => void;
}

/** A broker process a connect started. */
interface StartedBroker {
	readonly pid: number;
	/** `performance.now()` when `Bun.spawn` returned it. */
	readonly startedAt: number;
	/** The file its stdout and stderr go to, when one could be opened. */
	readonly outputPath: string | undefined;
	/** Settles once it has exited and {@link exit} is set. */
	readonly ended: Promise<void>;
	/** How it ended, once it has exited, and `performance.now()` then. */
	exit?: { code: number | null; signal: NodeJS.Signals | null };
	exitedAt?: number;
}

function describeExit(exit: NonNullable<StartedBroker["exit"]>): string {
	return exit.signal !== null ? `was killed by ${exit.signal}` : `exited with code ${exit.code}`;
}

/** What `broker` wrote to its output file, for an error that reports it: at most its last 2 KiB. */
function brokerOutput(broker: StartedBroker): string {
	if (broker.outputPath === undefined) return "Its output was not captured.";
	let text: string;
	try {
		const file = fsSync.openSync(broker.outputPath, "r");
		try {
			const size = fsSync.fstatSync(file).size;
			const from = Math.max(0, size - BROKER_OUTPUT_TAIL_BYTES);
			const buffer = Buffer.alloc(size - from);
			fsSync.readSync(file, buffer, 0, buffer.length, from);
			text = buffer.toString("utf8").trim();
		} finally {
			fsSync.closeSync(file);
		}
	} catch (error) {
		return `Its output (${broker.outputPath}) could not be read: ${toError(error).message}.`;
	}
	return text ? `Its output: ${text}` : "It wrote no output.";
}

/**
 * Remove a started broker's output file once its connect is over. One that still runs keeps writing
 * to the removed file on Linux and macOS; Windows refuses to remove a file a process holds open, and
 * a start after this client is gone removes it.
 */
function removeBrokerOutput(broker: StartedBroker): void {
	if (broker.outputPath === undefined) return;
	try {
		fsSync.rmSync(broker.outputPath, { force: true });
	} catch (error) {
		logger.debug("Daemon broker output file kept", { path: broker.outputPath, error: toError(error).message });
	}
}

/** The 16-hex-digit tag of a {@link daemonProcessDomain} in an output file name. */
function brokerOutputDomainTag(domain: string): string {
	return createHash("sha256").update(domain).digest("hex").slice(0, 16);
}

/**
 * Remove the scope's broker output files whose connect is over, so nobody reads them: those of
 * clients of this domain (`domainTag`) that no longer run, decided by the client's pid in the name,
 * not by the files' times, so no step of the wall clock removes a file a waiting connect still
 * reads. A pid reused by another process keeps its file until that process is gone too; another
 * domain's files are kept, since their pids name nothing here. Files of older builds: one with a
 * pid and no domain gets the same pid test, as a daemon record without a domain does; one with
 * neither goes once it is an hour old.
 */
function removeStaleBrokerOutputs(runtimeDir: string, domainTag: string): void {
	let names: string[];
	try {
		names = fsSync.readdirSync(runtimeDir);
	} catch {
		return;
	}
	const clientGone = (pidText: string): boolean => {
		const pid = Number(pidText);
		return pid > 0 && pid !== process.pid && !isPidAlive(pid);
	};
	for (const name of names) {
		const file = path.join(runtimeDir, name);
		let stale: boolean;
		const scoped = BROKER_OUTPUT_NAME.exec(name);
		const unscoped = scoped ? null : BROKER_OUTPUT_NAME_NO_DOMAIN.exec(name);
		if (scoped) stale = scoped[1] === domainTag && clientGone(scoped[2]!);
		else if (unscoped) stale = clientGone(unscoped[1]!);
		else if (BROKER_OUTPUT_NAME_NO_CLIENT.test(name)) {
			try {
				stale = Date.now() - fsSync.statSync(file).mtimeMs > BROKER_OUTPUT_NO_CLIENT_STALE_MS;
			} catch {
				continue;
			}
		} else continue;
		if (!stale) continue;
		try {
			fsSync.rmSync(file, { force: true });
		} catch {
			// Held open where that blocks removal (Windows): a later start tries again.
		}
	}
}

/** Broker location and lifecycle overrides used by smoke tests and isolated consumers. */
export interface DaemonBrokerClientOptions {
	/** Runtime directory override; defaults to the project-scoped config path. */
	runtimeDir?: string;
	/** Last-client shutdown grace override in milliseconds. */
	idleGraceMs?: number;
	/**
	 * The startup bound of a broker this client starts (at least the 10 s connect window); tests
	 * shorten it. The broker enforces it on itself.
	 */
	startupTimeoutMs?: number;
}

export interface DaemonCompletionUnregisterOptions {
	/** Detach this process without deleting broker-persisted pending notifications. */
	preservePending?: boolean;
}

/** Persistent per-process connection to one project or global daemon broker. */
export interface DaemonBrokerClient {
	onCompletion(
		owner: string,
		sink: (notification: DaemonCompletionNotification) => Promise<void> | void,
	): (options?: DaemonCompletionUnregisterOptions) => void;
	/** Canonical project directory or synthetic directory identifying a global scope. */
	readonly projectDir: string;
	request(operation: DaemonOperation, signal?: AbortSignal): Promise<DaemonRpcResult>;
	/** Called after a dropped connection reconnects so holders can retake connection-owned leases. */
	onReconnect(sink: () => void): () => void;
	close(): void;
}

/** A request reached the broker and the broker rejected the operation. */
export class DaemonBrokerRejectedError extends Error {}

async function readOrCreateToken(runtimeDir: string): Promise<string> {
	await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	const tokenPath = path.join(runtimeDir, TOKEN_FILE);
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			// node:fs, not Bun.file().text(): on Windows (Bun 1.4.2) a Bun.file
			// read that rejects with ENOENT holds no event-loop ref, so the loop
			// drains mid-await — `omp --smoke-test` exited 1 via the unsettled-entry
			// guard, and a bare script silently stops at that await.
			const token = (await fs.readFile(tokenPath, "utf8")).trim();
			if (token.length > 0) return token;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}

		try {
			const handle = await fs.open(tokenPath, "wx", 0o600);
			try {
				const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
				await handle.writeFile(token, "utf8");
				return token;
			} finally {
				await handle.close();
			}
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
		await Bun.sleep(10);
	}
	throw new Error(`Timed out initializing daemon broker token in ${runtimeDir}`);
}

function requestTimeoutMs(operation: DaemonOperation): number {
	switch (operation.op) {
		case "start":
			return (operation.spec.ready?.timeoutMs ?? DAEMON_BROKER_CONNECT_TIMEOUT_MS) + 5_000;
		case "open":
			return (operation.awaitReady === false ? 0 : (operation.spec.ready?.timeoutMs ?? 0)) + 30_000;
		case "wait":
		case "logs":
		case "stop":
			return operation.timeoutMs + 5_000;
		default:
			return 30_000;
	}
}

class SocketDaemonClient implements DaemonBrokerClient {
	readonly projectDir: string;
	readonly #runtimeDir: string;
	readonly #endpoint: string;
	#token: string;
	readonly #seenCompletionIds = new Set<string>();
	readonly #idleGraceMs: number | undefined;
	readonly #startupTimeoutMs: number;
	readonly #pending = new Map<string, PendingRequest>();
	/** Opens whose caller gave up; their eventual successful answer still needs its lease returned. */
	readonly #abandonedOpens = new Map<string, DaemonOperation>();
	readonly #reconnectSinks = new Set<() => void>();
	readonly #completionSinks = new Map<string, (notification: DaemonCompletionNotification) => Promise<void> | void>();
	readonly #completionUnsubscribes = new Set<string>();
	readonly #preservedCompletionOwners = new Set<string>();
	readonly #completionReplays = new Set<string>();
	readonly #inFlightCompletionIds = new Set<string>();
	readonly #completionSubscriptionId = crypto.randomUUID();
	readonly #retryCompletionOwners = new Set<string>();
	#completionReplayTimer: NodeJS.Timeout | undefined;
	#connectedOnce = false;
	#socket: IpcConnection | undefined;
	#connectPromise: Promise<void> | undefined;
	#closed = false;
	#completionReconnectTimer: NodeJS.Timeout | undefined;
	/** Delay before the next reconnect; reset by a request the broker served. */
	#reconnectDelayMs = RECONNECT_MIN_MS;
	/** Wakes every wait of a connect in progress when the client closes. */
	readonly #closeWaiters = new Set<() => void>();

	constructor(projectDir: string, runtimeDir: string, token: string, options: DaemonBrokerClientOptions) {
		this.projectDir = projectDir;
		this.#runtimeDir = runtimeDir;
		this.#endpoint = daemonBrokerEndpoint(runtimeDir);
		this.#token = token;
		this.#idleGraceMs = options.idleGraceMs;
		const startupTimeoutMs = options.startupTimeoutMs ?? DAEMON_BROKER_STARTUP_TIMEOUT_MS;
		// A broker must not end itself while a client may still wait for it inside its connect window.
		if (
			!Number.isFinite(startupTimeoutMs) ||
			startupTimeoutMs < DAEMON_BROKER_CONNECT_TIMEOUT_MS ||
			startupTimeoutMs > DAEMON_BROKER_STARTUP_TIMEOUT_MAX_MS
		) {
			throw new RangeError(
				`Daemon broker startupTimeoutMs must be at least the ${DAEMON_BROKER_CONNECT_TIMEOUT_MS} ms connect window ` +
					`and at most ${DAEMON_BROKER_STARTUP_TIMEOUT_MAX_MS} ms, got ${startupTimeoutMs}`,
			);
		}
		this.#startupTimeoutMs = startupTimeoutMs;
	}

	async request(operation: DaemonOperation, signal?: AbortSignal): Promise<DaemonRpcResult> {
		if (this.#closed) throw new Error("Daemon broker client is closed");
		if (signal?.aborted) throw new Error("Daemon broker request aborted");
		await this.#connect();
		const socket = this.#socket;
		if (signal?.aborted) throw new Error("Daemon broker request aborted");
		if (!socket || socket.closed) throw new Error("Daemon broker socket is unavailable");

		const completionUnsubscribes = [...this.#completionUnsubscribes];
		const completionReplays = [...this.#completionReplays];
		const id = crypto.randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<DaemonRpcResult>();
		const timer = setTimeout(() => {
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			if (operation.op === "open") this.#abandonedOpens.set(id, operation);
			pending.removeAbort?.();
			reject(new Error(`Daemon ${operation.op} request timed out`));
		}, requestTimeoutMs(operation));
		const pending: PendingRequest = { operation, resolve, reject, timer };
		if (signal) {
			const abort = (): void => {
				if (!this.#pending.delete(id)) return;
				if (operation.op === "open") this.#abandonedOpens.set(id, operation);
				clearTimeout(timer);
				reject(new Error("Daemon broker request aborted"));
				// Dropping the local entry alone leaves the broker polling a wait or
				// follow until its own timeout; ask it to stop. The answer is unread.
				if ((operation.op === "wait" || operation.op === "logs") && !socket.closed) {
					socket.send(
						JSON.stringify({
							id: crypto.randomUUID(),
							token: this.#token,
							operation: { op: "cancel", requestId: id } satisfies DaemonOperation,
						}),
					);
				}
			};
			signal.addEventListener("abort", abort, { once: true });
			pending.removeAbort = () => signal.removeEventListener("abort", abort);
		}
		this.#pending.set(id, pending);
		socket.send(
			JSON.stringify({
				id,
				token: this.#token,
				unitLeases: true,
				owners: [...this.#completionSinks.keys()],
				detachedOwners: [...this.#preservedCompletionOwners],
				completionEvents: true,
				completionUnsubscribes,
				completionReplays,
				completionSubscriptionId: this.#completionSubscriptionId,
				operation,
			}),
		);
		const result = await promise;
		// A served request shows the connection works: only now does the reconnect delay start over.
		this.#reconnectDelayMs = RECONNECT_MIN_MS;
		for (const owner of completionUnsubscribes) {
			if (!this.#completionSinks.has(owner)) this.#completionUnsubscribes.delete(owner);
		}
		for (const owner of completionReplays) {
			if (this.#completionSinks.has(owner)) this.#completionReplays.delete(owner);
		}
		return result;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#completionReconnectTimer);
		this.#completionReconnectTimer = undefined;
		clearTimeout(this.#completionReplayTimer);
		this.#completionReplayTimer = undefined;
		this.#retryCompletionOwners.clear();
		this.#reconnectSinks.clear();
		this.#abandonedOpens.clear();
		this.#socket?.destroy();
		for (const wake of this.#closeWaiters) wake();
		this.#closeWaiters.clear();
		this.#completionSinks.clear();
		this.#preservedCompletionOwners.clear();
		this.#completionReplays.clear();
		this.#socket = undefined;
		this.#rejectPending(new Error("Daemon broker client closed"));
	}

	onReconnect(sink: () => void): () => void {
		this.#reconnectSinks.add(sink);
		this.#scheduleReconnect();
		return () => {
			this.#reconnectSinks.delete(sink);
			this.#cancelReconnectIfUnused();
		};
	}

	onCompletion(
		owner: string,
		sink: (notification: DaemonCompletionNotification) => Promise<void> | void,
	): (options?: DaemonCompletionUnregisterOptions) => void {
		this.#completionUnsubscribes.delete(owner);
		if (this.#preservedCompletionOwners.delete(owner)) this.#completionReplays.add(owner);
		this.#completionSinks.set(owner, sink);
		this.#publishCompletionOwners();
		return options => {
			if (this.#completionSinks.get(owner) !== sink) return;
			this.#completionSinks.delete(owner);
			this.#retryCompletionOwners.delete(owner);
			this.#completionReplays.delete(owner);
			if (options?.preservePending) {
				this.#preservedCompletionOwners.add(owner);
			} else {
				this.#preservedCompletionOwners.delete(owner);
				this.#completionUnsubscribes.add(owner);
			}
			this.#cancelReconnectIfUnused();
			this.#publishCompletionOwners();
		};
	}

	#publishCompletionOwners(): void {
		if (this.#closed) return;
		void this.request({ op: "ping" }).catch(() => this.#scheduleReconnect());
	}

	#cancelReconnectIfUnused(): void {
		if (this.#completionSinks.size === 0 && this.#reconnectSinks.size === 0) {
			clearTimeout(this.#completionReconnectTimer);
			this.#completionReconnectTimer = undefined;
		}
	}

	#scheduleReconnect(): void {
		if (
			this.#closed ||
			(this.#completionSinks.size === 0 && this.#reconnectSinks.size === 0) ||
			this.#completionReconnectTimer !== undefined ||
			(this.#socket !== undefined && !this.#socket.closed)
		) {
			return;
		}
		this.#completionReconnectTimer = setTimeout(() => {
			this.#completionReconnectTimer = undefined;
			this.#publishCompletionOwners();
		}, this.#reconnectDelayMs);
		this.#reconnectDelayMs = Math.min(this.#reconnectDelayMs * 2, RECONNECT_MAX_MS);
		this.#completionReconnectTimer.unref();
	}

	#scheduleCompletionReplay(owner: string): void {
		this.#retryCompletionOwners.add(owner);
		if (this.#completionReplayTimer !== undefined) return;
		this.#completionReplayTimer = setTimeout(() => {
			this.#completionReplayTimer = undefined;
			for (const retry of this.#retryCompletionOwners) {
				if (this.#completionSinks.has(retry)) this.#completionReplays.add(retry);
			}
			this.#retryCompletionOwners.clear();
			this.#publishCompletionOwners();
		}, COMPLETION_RETRY_MS);
		this.#completionReplayTimer.unref();
	}

	async #connect(): Promise<void> {
		if (this.#socket && !this.#socket.closed) return;
		if (this.#connectPromise) return this.#connectPromise;
		this.#connectPromise = this.#connectOnce();
		try {
			await this.#connectPromise;
		} finally {
			this.#connectPromise = undefined;
		}
	}

	async #connectOnce(): Promise<void> {
		// The broker authenticates against the token file it read at startup. A
		// replacement broker may have started from a different file, or a deleted
		// runtime dir may need a fresh one before any broker can start. A close stops
		// the wait for this read, not the read itself, which ends on its own.
		this.#token = await this.#untilClosed(readOrCreateToken(this.#runtimeDir));
		// The domain the names of this connect's broker output files carry, read before the window starts.
		const domainTag = brokerOutputDomainTag(await daemonProcessDomain());
		// The monotonic clock: a step of the wall clock neither holds the wait for
		// the broker past DAEMON_BROKER_CONNECT_TIMEOUT_MS nor ends it early.
		const started = performance.now();
		const deadline = started + DAEMON_BROKER_CONNECT_TIMEOUT_MS;
		// Every connection dialled and not yet taken. Each stays open until one is taken or the window
		// ends, so a slow broker's answer still wins while a successor is tried.
		const candidates = new Set<IpcConnection>();
		// Answered candidates, in answer order. One that has closed since is skipped when taking one.
		const answered: IpcConnection[] = [];
		let refused: Error | undefined;
		// Settles at each answer, refusal or candidate end, then is armed again.
		let changed = Promise.withResolvers<void>();
		const notify = (): void => {
			const settled = changed;
			changed = Promise.withResolvers<void>();
			settled.resolve();
		};
		/**
		 * Make the first answered candidate still open this client's connection, in the one
		 * synchronous step that checks it is open, so no close made from JavaScript (a close callback,
		 * the client's own close) lands between the check and the install. A peer close the native
		 * side records meanwhile can: that connection then dies just after it was taken, as one can
		 * at any later moment. True once one is installed; a candidate that died before the check is
		 * skipped. A refusal counts only when no answered candidate is open: a broker that serves the
		 * client wins over another's refusal.
		 */
		const adoptAnswered = (): boolean => {
			for (;;) {
				const socket = answered.shift();
				if (!socket) break;
				if (socket.closed) {
					candidates.delete(socket);
					continue;
				}
				this.#adopt(socket, candidates);
				return true;
			}
			if (refused) throw refused;
			return false;
		};
		/**
		 * Adopt an answered candidate, or give up once `ms` pass, `ended` settles, or the broker this
		 * connect started (alive when the wait began) exits: its exit decides what comes next. The wait
		 * ends on its timer: a timer can fire slightly before the clock reaches its time, so a wait cut
		 * to the window's end can end just before it (the callers' deadline checks account for that).
		 */
		const adoptNext = async (ms: number, ended?: Promise<void>): Promise<boolean> => {
			const deadlineAt = performance.now() + Math.max(0, ms);
			const watched = broker?.exit === undefined ? broker : undefined;
			for (;;) {
				if (adoptAnswered()) return true;
				if (watched?.exit) return false;
				const left = deadlineAt - performance.now();
				if (left <= 0) return false;
				const elapsed = Promise.withResolvers<boolean>();
				const timer = setTimeout(() => elapsed.resolve(true), left);
				try {
					const waits = [changed.promise.then(() => false), elapsed.promise];
					if (ended) waits.push(ended.then(() => true));
					if (watched) waits.push(watched.ended.then(() => true));
					if (await this.#untilClosed(Promise.race(waits))) return adoptAnswered();
				} finally {
					clearTimeout(timer);
				}
			}
		};
		// The broker this connect started last, and every one it started (their output files go when
		// the connect ends). The connect waits for the last past its window while it lives (a loaded
		// machine can slow a cold start past 10 s), starts no other beside it, and fails at once, with
		// its exit status and output, when it dies before anything answers. It kills none: a broker
		// ends itself at its startup bound, and one this client got no answer from may serve others.
		let broker: StartedBroker | undefined;
		const starts: StartedBroker[] = [];
		const waitUntil = (): number =>
			broker && broker.exit === undefined
				? Math.max(deadline, broker.startedAt + this.#startupTimeoutMs + STARTUP_WAIT_GRACE_MS)
				: deadline;
		const brokerExited = (): void => {
			// A broker that exits with code 0 before listening lost the scope lease to another broker (one
			// shutting down, or another client's); the next start may take it.
			if (broker?.exit && (broker.exit.code !== 0 || broker.exit.signal !== null)) {
				throw new Error(
					`Failed to start daemon broker at ${this.#endpoint}: the broker it started, pid ${broker.pid}, ` +
						`${describeExit(broker.exit)} before it answered this client. ${brokerOutput(broker)} Scope: ${this.#runtimeDir}.`,
				);
			}
		};
		// Whether the one final dial after the window has been decided on.
		let finalDialDecided = false;
		// The final dial was decided on after a failed dial: the next pass makes it.
		let finalDue = false;
		/**
		 * Whether the connect goes on at `now` ("dial"), ends ("end"), or first reads whether a broker
		 * holds the scope lease ("holder", once): when the broker it started, waited for past the window,
		 * exited with code 0 after it, having found the lease held. That holder lives and may listen by
		 * now (another client's broker, as slow as this one was), so the connect dials it once before it
		 * fails. Synchronous, like the looks for an answer and a crash that precede it and the start
		 * decision that follows: no task may land between them unseen.
		 */
		const nextPass = (now: number): "dial" | "holder" | "end" => {
			if (now < waitUntil()) return "dial";
			if (finalDialDecided) return "end";
			finalDialDecided = true;
			const lostLeaseLate =
				broker?.exit?.code === 0 && broker.exit.signal === null && (broker.exitedAt ?? 0) > deadline;
			return lostLeaseLate ? "holder" : "end";
		};
		/** Whether a live broker holds the scope lease, for the final dial. */
		const leaseHeld = async (): Promise<boolean> =>
			(await readLiveDaemonBrokerPid(this.#runtimeDir).catch(() => undefined)) !== undefined;
		let answerMs = FIRST_ANSWER_MS;
		let lastError: Error | undefined;
		try {
			try {
				for (;;) {
					// An answer is read before a crash, the deadline or a start decide anything.
					if (adoptAnswered()) return;
					brokerExited();
					let finalPass = finalDue;
					finalDue = false;
					if (!finalPass) {
						const pass = nextPass(performance.now());
						if (pass === "end") break;
						if (pass === "holder") {
							const held = await leaseHeld();
							// What arrived during the read is read first.
							if (adoptAnswered()) return;
							brokerExited();
							if (!held) break;
							finalPass = true;
						}
					}
					this.#throwIfClosed();
					let dialled: IpcConnection | undefined;
					let ended: Promise<void> | undefined;
					try {
						dialled = await this.#untilClosed(
							IpcConnection.connect(this.#endpoint, { framing: "lines", timeoutMs: 250 }),
							late => late.destroy(),
						);
						const socket = dialled;
						// Owned from here: the close check before the greeting and every exit's cleanup
						// both see it.
						candidates.add(socket);
						this.#throwIfClosed();
						ended = this.#greet(socket, () => {
							candidates.delete(socket);
							notify();
						}).then(
							() => {
								answered.push(socket);
								notify();
							},
							(error: unknown) => {
								if (error instanceof DaemonBrokerRejectedError) refused = error;
								else lastError = toError(error);
								notify();
							},
						);
					} catch (error) {
						if (this.#closed) throw error;
						lastError = toError(error);
					}
					if (dialled) {
						// An answer on any open candidate, this candidate's end, or this attempt's share of the
						// window; then dial again beside the candidates still open.
						const answerWait = Math.min(answerMs, waitUntil() - performance.now());
						if (await adoptNext(finalPass ? Math.max(answerWait, FIRST_ANSWER_MS) : answerWait, ended)) return;
						if (candidates.has(dialled)) answerMs *= 2;
					}
					// An answer that arrived while this pass dialled is read before anything else, also after a
					// failed dial: a broker is started only while nothing has answered.
					if (adoptAnswered()) return;
					const now = performance.now();
					brokerExited();
					const after = nextPass(now);
					if (after === "end") break;
					if (after === "holder") {
						const held = await leaseHeld();
						// What arrived during the read is read first.
						if (adoptAnswered()) return;
						brokerExited();
						if (!held) break;
						finalDue = true;
						continue;
					}
					this.#throwIfClosed();
					// Start a broker when none listens, and again while nothing answers once the one started
					// has exited: it lost the scope lease to a broker that was shutting down. Multiple clients
					// may race to spawn; the broker's process-owned lease selects one winner before any
					// candidate touches the socket. Only while a dial can still follow the wait after the
					// start, and never beside a broker this connect started that still lives.
					const due =
						broker === undefined ? !dialled : broker.exit !== undefined && now - broker.startedAt >= RESPAWN_MS;
					if (due && deadline - now > CONNECT_RETRY_MS) {
						broker = this.#spawnBroker(domainTag, notify);
						starts.push(broker);
					}
					if (await adoptNext(Math.min(CONNECT_RETRY_MS, waitUntil() - performance.now()))) return;
				}
			} finally {
				for (const socket of candidates) socket.destroy();
			}
			if (broker && broker.exit === undefined) {
				// It may serve other clients, or still be starting: it ends itself at its startup bound if it
				// has not listened by then. This client stops waiting for it.
				throw new Error(
					`Failed to start daemon broker at ${this.#endpoint}: the broker it started, pid ${broker.pid}, ` +
						`still runs and gave this client no answer within ` +
						`${Math.round((this.#startupTimeoutMs + STARTUP_WAIT_GRACE_MS) / 1000)}s of its start. ` +
						`A broker that has not listened ${Math.round(this.#startupTimeoutMs / 1000)}s after its start exits on its own. ` +
						`Scope: ${this.#runtimeDir}.`,
				);
			}
			// Nothing this connect started is still starting. Name what the last one did, and the broker that
			// holds the scope lease, if one lives: a broker that exits with code 0 before it listens found
			// the lease held.
			const holder = await readLiveDaemonBrokerPid(this.#runtimeDir).catch(() => undefined);
			const outcome = broker?.exit
				? ` The broker it started last, pid ${broker.pid}, ${describeExit(broker.exit)} before it answered this client.`
				: "";
			const lease = holder === undefined ? "" : ` Broker pid ${holder} holds the scope lease.`;
			throw new Error(
				`Failed to start daemon broker at ${this.#endpoint} after ${Math.round((performance.now() - started) / 1000)}s: ` +
					`${lastError?.message ?? "socket unavailable"}.${outcome}${lease} Scope: ${this.#runtimeDir}. ` +
					"Run `omp --smoke-test` to verify broker startup, or `omp ps` to inspect supervised processes.",
			);
		} finally {
			for (const start of starts) removeBrokerOutput(start);
		}
	}

	#throwIfClosed(): void {
		if (this.#closed) throw new Error("Daemon broker client is closed");
	}

	/**
	 * `work`'s outcome, or a rejection as soon as the client closes. A value `work` yields after the
	 * close goes to `discard`.
	 */
	#untilClosed<T>(work: Promise<T>, discard?: (late: T) => void): Promise<T> {
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const wake = (): void => reject(new Error("Daemon broker client is closed"));
		if (this.#closed) wake();
		else this.#closeWaiters.add(wake);
		work.then(
			value => {
				this.#closeWaiters.delete(wake);
				if (this.#closed) discard?.(value);
				else resolve(value);
			},
			(error: unknown) => {
				this.#closeWaiters.delete(wake);
				reject(error);
			},
		);
		return promise;
	}

	/**
	 * Start a broker process for this scope, with this client's startup bound. Its stdout and stderr
	 * go to an output file of its own, so a broker that dies before it listens is reported with what
	 * it wrote and nothing another broker wrote; `onExit` runs once it exits.
	 */
	#spawnBroker(domainTag: string, onExit: () => void): StartedBroker {
		const spawn = resolveWorkerSpawnCmd(DAEMON_BROKER_WORKER_ARG);
		const overlay: Record<string, string> = {
			[DAEMON_PROJECT_DIR_ENV]: this.projectDir,
			[DAEMON_RUNTIME_DIR_ENV]: this.#runtimeDir,
			[DAEMON_BROKER_STARTUP_TIMEOUT_ENV]: String(this.#startupTimeoutMs),
		};
		if (this.#idleGraceMs !== undefined) overlay[DAEMON_IDLE_GRACE_ENV] = String(this.#idleGraceMs);
		removeStaleBrokerOutputs(this.#runtimeDir, domainTag);
		const outputPath = path.join(
			this.#runtimeDir,
			`${BROKER_OUTPUT_PREFIX}${domainTag}.${process.pid}.${crypto.randomUUID()}${BROKER_OUTPUT_SUFFIX}`,
		);
		let output: number | undefined;
		try {
			output = fsSync.openSync(outputPath, "wx", 0o600);
		} catch (error) {
			logger.debug("Daemon broker output file unavailable", { error: toError(error).message });
		}
		let child: Bun.Subprocess;
		try {
			child = Bun.spawn(spawn.cmd, {
				cwd: spawn.cwd,
				env: brokerEnvFromParent(overlay),
				stdin: "ignore",
				stdout: output ?? "ignore",
				stderr: output ?? "ignore",
				...BROKER_SPAWN_OPTIONS,
			});
		} catch (error) {
			if (output !== undefined) {
				fsSync.closeSync(output);
				output = undefined;
				fsSync.rmSync(outputPath, { force: true });
			}
			throw error;
		} finally {
			if (output !== undefined) fsSync.closeSync(output);
		}
		child.unref();
		const exited = child.exited.then(() => {
			started.exit = { code: child.exitCode, signal: child.signalCode };
			started.exitedAt = performance.now();
			onExit();
		});
		const started: StartedBroker = {
			pid: child.pid,
			startedAt: performance.now(),
			outputPath: output === undefined ? undefined : outputPath,
			ended: exited,
		};
		return started;
	}

	/**
	 * Resolves once the broker answers a ping on `socket`. A broker that is shutting down, or that
	 * closed the connection before reading it, has taken no request, so a close before that answer
	 * is a failed dial and the caller dials again; a ping is safe to repeat, and every broker answers
	 * one. A refused ping (another token) rejects with the broker's error. `onCandidateClosed` runs
	 * when the connection closes before it became this client's connection.
	 */
	#greet(socket: IpcConnection, onCandidateClosed: () => void): Promise<void> {
		const helloId = crypto.randomUUID();
		const greeted = Promise.withResolvers<void>();
		let greeting = true;
		const fail = (error: Error): void => {
			if (!greeting) return;
			greeting = false;
			greeted.reject(error);
			socket.destroy();
		};
		socket.start(
			line => {
				if (greeting) {
					let answer: unknown;
					try {
						answer = JSON.parse(line);
					} catch {
						answer = undefined;
					}
					if (isRecord(answer) && answer.id === helloId) {
						if (answer.ok !== true) {
							const reason =
								typeof answer.error === "string" ? answer.error : "Daemon broker refused the client";
							fail(new DaemonBrokerRejectedError(reason));
							return;
						}
						greeting = false;
						greeted.resolve();
						return;
					}
				}
				this.#onLine(line);
			},
			() => {
				fail(new Error("Daemon broker closed the connection before answering"));
				if (this.#socket !== socket) {
					onCandidateClosed();
					return;
				}
				this.#socket = undefined;
				this.#abandonedOpens.clear();
				this.#rejectPending(new Error("Daemon broker connection closed"));
				this.#scheduleReconnect();
			},
		);
		socket.send(JSON.stringify({ id: helloId, token: this.#token, unitLeases: true, operation: { op: "ping" } }));
		return greeted.promise;
	}

	/**
	 * Make the answered `socket` this client's connection, unless the client closed meanwhile (the
	 * socket then stays a candidate, which the caller closes), and close every other candidate in the
	 * same step.
	 */
	#adopt(socket: IpcConnection, candidates: Set<IpcConnection>): void {
		this.#throwIfClosed();
		candidates.delete(socket);
		this.#socket = socket;
		for (const other of candidates) other.destroy();
		candidates.clear();
		const reconnected = this.#connectedOnce;
		this.#connectedOnce = true;
		if (reconnected) {
			for (const sink of this.#reconnectSinks) {
				try {
					sink();
				} catch (error) {
					logger.warn("Daemon broker reconnect sink failed", { error: toError(error).message });
				}
			}
		}
	}

	#onLine(line: string): void {
		let decoded: unknown;
		try {
			decoded = JSON.parse(line);
		} catch (error) {
			this.#rejectPending(toError(error));
			return;
		}
		let message: DaemonWireMessage;
		try {
			message = parseDaemonWireMessage(decoded);
		} catch (error) {
			const parseError = toError(error);
			if (
				typeof decoded === "object" &&
				decoded !== null &&
				"event" in decoded &&
				decoded.event === "daemon-completed"
			) {
				logger.warn("Ignoring malformed daemon completion", { error: parseError.message });
				return;
			}
			this.#rejectPending(parseError);
			return;
		}
		if ("event" in message) {
			void this.#deliverCompletion(message);
			return;
		}
		const response = message;
		const pending = this.#pending.get(response.id);
		if (!pending) {
			const abandoned = this.#abandonedOpens.get(response.id);
			if (!abandoned) return;
			this.#abandonedOpens.delete(response.id);
			if (response.ok) {
				try {
					const result = parseDaemonRpcResult(abandoned, response.result);
					if (result.op === "open" && result.lease !== undefined) {
						void this.request({ op: "release", lease: result.lease }).catch(error =>
							logger.debug("Failed to release an abandoned browser lease", { error: toError(error).message }),
						);
					}
				} catch (error) {
					logger.warn("Invalid abandoned browser open response", { error: toError(error).message });
				}
			}
			return;
		}
		this.#pending.delete(response.id);
		clearTimeout(pending.timer);
		pending.removeAbort?.();
		if (!response.ok) {
			pending.reject(new DaemonBrokerRejectedError(response.error));
			return;
		}
		try {
			pending.resolve(parseDaemonRpcResult(pending.operation, response.result));
		} catch (error) {
			pending.reject(toError(error));
		}
	}

	async #deliverCompletion(message: DaemonCompletionNotification): Promise<void> {
		if (this.#seenCompletionIds.has(message.completionId)) {
			this.#ackCompletion(message.completionId);
			return;
		}
		if (this.#inFlightCompletionIds.has(message.completionId)) return;
		const sink = this.#completionSinks.get(message.owner);
		if (!sink) return;
		this.#inFlightCompletionIds.add(message.completionId);
		try {
			await sink(message);
			if (this.#seenCompletionIds.size >= 512) {
				const oldest = this.#seenCompletionIds.values().next().value;
				if (oldest !== undefined) this.#seenCompletionIds.delete(oldest);
			}
			this.#seenCompletionIds.add(message.completionId);
			this.#ackCompletion(message.completionId);
		} catch (error) {
			logger.warn("Daemon completion sink failed", {
				owner: message.owner,
				completionId: message.completionId,
				error: error instanceof Error ? error.message : String(error),
			});
			// A socket close would relinquish every active browser lease. Replay the unacked
			// completion on this connection instead; failure again schedules another replay.
			this.#scheduleCompletionReplay(message.owner);
		} finally {
			this.#inFlightCompletionIds.delete(message.completionId);
		}
	}

	#ackCompletion(completionId: string): void {
		const socket = this.#socket;
		if (!socket || socket.closed) return;
		socket.send(
			JSON.stringify({
				id: crypto.randomUUID(),
				token: this.#token,
				unitLeases: true,
				owners: [...this.#completionSinks.keys()],
				detachedOwners: [...this.#preservedCompletionOwners],
				completionEvents: true,
				completionAcks: [completionId],
				completionUnsubscribes: [...this.#completionUnsubscribes],
				completionSubscriptionId: this.#completionSubscriptionId,
				operation: { op: "ping" },
			}),
		);
	}

	#rejectPending(error: Error): void {
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.removeAbort?.();
			pending.reject(error);
		}
		this.#pending.clear();
	}
}

const sharedClients = new Map<string, Promise<DaemonBrokerClient>>();
let cancelExitCleanup: (() => void) | undefined;

function sharedDaemonClient(key: string, create: () => Promise<DaemonBrokerClient>): Promise<DaemonBrokerClient> {
	let pending = sharedClients.get(key);
	if (!pending) {
		pending = create();
		sharedClients.set(key, pending);
		if (!cancelExitCleanup) {
			cancelExitCleanup = postmortem.register("daemon-broker-clients", () => closeDaemonClients());
		}
	}
	return pending;
}

/** Create an independent socket connection to one daemon broker scope. */
export async function createDaemonBrokerClient(
	projectDir: string,
	options: DaemonBrokerClientOptions = {},
): Promise<DaemonBrokerClient> {
	const canonical = await canonicalProjectDir(projectDir);
	const runtimeDir = options.runtimeDir ?? daemonRuntimeDir(canonical);
	const token = await readOrCreateToken(runtimeDir);
	return new SocketDaemonClient(canonical, runtimeDir, token, options);
}

/** Get the process-shared daemon broker client for one canonical project directory. */
export async function daemonClientForProject(projectDir: string): Promise<DaemonBrokerClient> {
	const canonical = await canonicalProjectDir(projectDir);
	return sharedDaemonClient(`project:${canonical}`, () => createDaemonBrokerClient(canonical));
}

/** Get the process-shared client that leases one profile-independent, machine-global daemon broker. */
export async function daemonClientForGlobal(service: string): Promise<DaemonBrokerClient> {
	const runtimeDir = getGlobalDaemonRuntimeDir(service);
	// Canonicalize only after creation so the first caller and later callers
	// derive the same Windows pipe key even when an ancestor is a symlink.
	await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	const canonical = await fs.realpath(runtimeDir);
	return sharedDaemonClient(`global:${canonical}`, () =>
		createDaemonBrokerClient(canonical, {
			runtimeDir: canonical,
		}),
	);
}

/** Close every project and machine-global broker connection held by this omp process. */
export async function closeDaemonClients(): Promise<void> {
	const pending = [...sharedClients.values()];
	sharedClients.clear();
	for (const client of await Promise.all(pending)) client.close();
	cancelExitCleanup?.();
	cancelExitCleanup = undefined;
}

/** Exercise worker-host broker startup and authenticated RPC for distribution smoke tests. */
export async function smokeTestDaemonBroker(): Promise<void> {
	// Keep the broker's runtime dir under a private parent this process owns, so
	// the broker's dead-scope sweep (pruneDeadDaemonRuntimeDirs, fired on startup)
	// can only ever reclaim siblings inside it — never unrelated neighbours in
	// os.tmpdir() such as tmux/ssh sockets or build trees (issue #8721).
	const smokeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-daemon-smoke-"));
	const projectDir = path.join(smokeRoot, "project");
	const runtimeDir = path.join(smokeRoot, "run");
	await fs.mkdir(projectDir, { recursive: true });
	const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
	try {
		const ping = await client.request({ op: "ping" });
		if (ping.op !== "ping" || ping.projectDir !== client.projectDir) throw new Error("daemon broker ping mismatch");
		await client.request({ op: "shutdown" });
	} finally {
		client.close();
		await fs.rm(smokeRoot, { recursive: true, force: true });
	}
}
