import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { getGlobalDaemonRuntimeDir, isEexist, isEnoent, logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { brokerEnvFromParent, resolveWorkerSpawnCmd } from "../subprocess/worker-client";
import { canonicalProjectDir, daemonBrokerEndpoint, daemonRuntimeDir } from "./paths";
import {
	DAEMON_BROKER_REPLY_WINDOW_MS,
	DAEMON_BROKER_WORKER_ARG,
	DAEMON_IDLE_GRACE_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_REPLACE_STOP_GRACE_MS,
	DAEMON_REPLY_DEADLINE_MS,
	DAEMON_RUNTIME_DIR_ENV,
	DAEMON_STATUS_POLL_MS,
	type DaemonCompletionNotification,
	type DaemonOperation,
	type DaemonOperationPhase,
	type DaemonRpcResult,
	type DaemonWireMessage,
	daemonBrokerReplyWindowMs,
	parseDaemonRpcResult,
	parseDaemonWireMessage,
} from "./protocol";

const CONNECT_TIMEOUT_MS = 10_000;
const CONNECT_RETRY_MS = 50;
const TOKEN_FILE = "broker.token";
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
	/** The operation whose result shape the answer has: a `status` read is shaped like the operation it reads. */
	operation: DaemonOperation;
	resolve: (result: DaemonRpcResult) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
	removeAbort?: () => void;
}

/** Broker location and lifecycle overrides used by smoke tests and isolated consumers. */
export interface DaemonBrokerClientOptions {
	/** Runtime directory override; defaults to the project-scoped config path. */
	runtimeDir?: string;
	/** Last-client shutdown grace override in milliseconds. */
	idleGraceMs?: number;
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

/**
 * The caller's observation deadline passed while the broker's operation was still running. Nothing was cancelled:
 * the operation stays the broker's, it keeps the service name it holds, and `operationId` reads it again. `phase` is
 * the last phase the broker confirmed.
 */
export class DaemonOperationPendingError extends Error {
	readonly operationId: string;
	readonly phase: DaemonOperationPhase;

	constructor(op: DaemonOperation["op"], operationId: string, phase: DaemonOperationPhase, name?: string) {
		super(`Daemon ${op}${name === undefined ? "" : ` of ${name}`} is still ${phase} (operation ${operationId})`);
		this.operationId = operationId;
		this.phase = phase;
	}
}

/**
 * No answer arrived within {@link DAEMON_REPLY_DEADLINE_MS}, or before the caller's own deadline when that came first
 * and the broker had confirmed nothing yet. Silence tells a stuck broker from a slow one in neither
 * direction, so what became of the request is unknown: it may be done, it may be running, and the request id names
 * it to the broker and in its log.
 */
export class DaemonBrokerUnresponsiveError extends Error {
	readonly requestId: string;

	constructor(requestId: string) {
		super(`Daemon broker unresponsive; outcome unknown (request ${requestId})`);
		this.requestId = requestId;
	}
}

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

/** What a caller watches past the work it asked for: the broker's own bookkeeping, and the record's write. */
const OBSERVE_SLACK_MS = 5_000;

/** What a caller watches an operation that states no time of its own (`list`, `describe`, `send`, `ping`). */
const OBSERVE_DEFAULT_MS = 30_000;

/**
 * How long this client follows an `open` its caller gave up on, to return the lease that open may take. It outlasts
 * the caller's own estimate: the operation it reads is the one that was too slow for that estimate.
 */
const ABANDONED_OPEN_FOLLOW_MS = 5 * 60_000;

/**
 * How long the caller of `operation` watches it before it takes the last phase the broker confirmed as its answer.
 * This is a work estimate, and running out of it ends no work: the operation stays the broker's, keeps the service
 * name it holds, and a later `status` or `describe` reads it. The deadline on an *answer* is
 * {@link DAEMON_REPLY_DEADLINE_MS}, which estimates no work, so no number here can make the broker look unreachable.
 */
export function observationBudgetMs(operation: DaemonOperation): number {
	switch (operation.op) {
		case "start":
			// A replace retires the running generation first, and the readiness window counts from the new launch.
			return (
				(operation.replace ? DAEMON_REPLACE_STOP_GRACE_MS : 0) +
				(operation.awaitReady === false ? 0 : (operation.spec.ready?.timeoutMs ?? CONNECT_TIMEOUT_MS)) +
				OBSERVE_SLACK_MS
			);
		case "open":
			// An open had the default half minute whatever readiness it asked for, and a browser open behind a busy
			// name spends it queueing: the readiness it asks for is added to that half minute rather than taken out
			// of it, so no open watches for less time than it did before this estimate existed.
			return (
				OBSERVE_DEFAULT_MS +
				(operation.replace ? DAEMON_REPLACE_STOP_GRACE_MS : 0) +
				(operation.awaitReady === false ? 0 : (operation.spec.ready?.timeoutMs ?? 0))
			);
		case "stop":
		case "wait":
		case "logs":
			// A negative grace or timeout asks for no wait at all (`omp ps stop --timeout=-3`), never for a wait backwards.
			return Math.max(0, operation.timeoutMs) + OBSERVE_SLACK_MS;
		case "restart":
		case "mode":
			// Both retire a generation and then do their own work; they too had the default half minute before.
			return Math.max(OBSERVE_DEFAULT_MS, DAEMON_REPLACE_STOP_GRACE_MS + OBSERVE_SLACK_MS);
		case "status":
			return 0;
		default:
			return OBSERVE_DEFAULT_MS;
	}
}

class SocketDaemonClient implements DaemonBrokerClient {
	readonly projectDir: string;
	readonly #runtimeDir: string;
	readonly #endpoint: string;
	#token: string;
	readonly #seenCompletionIds = new Set<string>();
	readonly #idleGraceMs: number | undefined;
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
	/**
	 * Whether the broker on the current connection answers within the window a request names. It stays `undefined`
	 * until that broker says so: a client that assumes a bounded answer from a broker that gives none reports a
	 * working broker as unreachable the first time it asks for something slow.
	 */
	#boundedReplies: boolean | undefined;
	#closed = false;
	#completionReconnectTimer: NodeJS.Timeout | undefined;

	constructor(projectDir: string, runtimeDir: string, token: string, options: DaemonBrokerClientOptions) {
		this.projectDir = projectDir;
		this.#runtimeDir = runtimeDir;
		this.#endpoint = daemonBrokerEndpoint(runtimeDir);
		this.#token = token;
		this.#idleGraceMs = options.idleGraceMs;
	}

	/**
	 * Asks the broker for `operation` and watches it to the caller's observation deadline
	 * ({@link observationBudgetMs}). Each answer on the way is waited for up to {@link DAEMON_REPLY_DEADLINE_MS}, and
	 * never past that deadline: work the broker cannot finish in its window is answered `pending`, and this reads that
	 * one operation's phase until it ends. Silence throws {@link DaemonBrokerUnresponsiveError}; an operation still
	 * running at the observation deadline, or one whose next answer has not come by then, throws
	 * {@link DaemonOperationPendingError} with the last phase the broker confirmed.
	 */
	async request(operation: DaemonOperation, signal?: AbortSignal): Promise<DaemonRpcResult> {
		// A closed client starts no broker: the connect below would spawn one for a request this client can never
		// deliver. Both checks come before it, where `#call` used to make them.
		if (this.#closed) throw new Error("Daemon broker client is closed");
		if (signal?.aborted) throw new Error("Daemon broker request aborted");
		// The estimate covers the work, not the connection: a cold connect (or a broker this client starts) is
		// not part of what the caller asked the broker to do, and used to sit outside the old request timer too.
		await this.#connect();
		const budgetMs = observationBudgetMs(operation);
		const observeUntil = performance.now() + budgetMs;
		let pending: { operationId: string; phase: DaemonOperationPhase; name?: string } | undefined;
		/**
		 * Leaves the operation to the broker and takes back what only this client can: an `open`'s lease, and the
		 * polling of a `wait` or a follow. Every exit from the loop below goes through here, because an operation
		 * abandoned between two polls leaves exactly as much behind as one abandoned at the deadline.
		 */
		const abandon = (operationId: string): void => {
			if (operation.op === "open") void this.#releaseAbandonedOpen(operationId, operation);
			if (operation.op === "wait" || operation.op === "logs") this.#cancelOperation(operationId);
		};
		for (;;) {
			// What is left of the caller's deadline caps the wait for this answer. A `status` the caller sends itself
			// states no deadline of its own (its budget is nothing), so only the reply deadline bounds it.
			const leftMs = budgetMs > 0 ? Math.max(1, observeUntil - performance.now()) : undefined;
			let answer: DaemonRpcResult;
			try {
				answer = await this.#call(
					pending === undefined ? operation : { op: "status", operationId: pending.operationId },
					operation,
					signal,
					leftMs,
				);
			} catch (error) {
				// The operation is admitted and its id is known, so a failure of this round trip — silence, a closed
				// client, an abort — leaves the broker running it. It is given up by the operation's own id, never by
				// the id of the status read that failed, which names no work the broker holds.
				if (pending !== undefined) {
					abandon(pending.operationId);
					// The caller's deadline came before this read was answered: the phase the broker last confirmed is
					// the answer at that deadline, as it is when a read at the deadline still says `pending`. Silence
					// for the whole reply deadline, inside the caller's, is still the broker's silence.
					if (
						error instanceof DaemonBrokerUnresponsiveError &&
						leftMs !== undefined &&
						leftMs < DAEMON_REPLY_DEADLINE_MS
					) {
						throw new DaemonOperationPendingError(operation.op, pending.operationId, pending.phase, pending.name);
					}
				}
				throw error;
			}
			if (answer.op !== "pending") return answer;
			pending = { operationId: answer.operationId, phase: answer.phase, name: answer.name };
			const left = observeUntil - performance.now();
			if (left <= 0) {
				abandon(answer.operationId);
				throw new DaemonOperationPendingError(operation.op, answer.operationId, answer.phase, answer.name);
			}
			await Bun.sleep(Math.min(DAEMON_STATUS_POLL_MS, left));
			if (this.#closed) {
				abandon(answer.operationId);
				throw new Error("Daemon broker client is closed");
			}
			if (signal?.aborted) {
				abandon(answer.operationId);
				throw new Error("Daemon broker request aborted");
			}
		}
	}

	/**
	 * One round trip. `sent` is what goes to the broker, `shape` the operation whose result the answer has: a `status`
	 * read answers with the result of the operation it reads. The only deadline here is the broker's silence, which
	 * `leftMs` (what remains of the caller's deadline) cuts short.
	 */
	async #call(
		sent: DaemonOperation,
		shape: DaemonOperation,
		signal?: AbortSignal,
		leftMs?: number,
	): Promise<DaemonRpcResult> {
		if (this.#closed) throw new Error("Daemon broker client is closed");
		if (signal?.aborted) throw new Error("Daemon broker request aborted");
		await this.#connect();
		const socket = this.#socket;
		if (signal?.aborted) throw new Error("Daemon broker request aborted");
		if (!socket || socket.closed) throw new Error("Daemon broker socket is unavailable");

		const completionUnsubscribes = [...this.#completionUnsubscribes];
		const completionReplays = [...this.#completionReplays];
		const id = crypto.randomUUID();
		// A `wait` or follow-`logs` the caller gives up on is ended by its operation id, which is the id of the request
		// that admitted it; a later round trip of the same call carries its own id and cancels nothing.
		const operationId = sent.op === "status" ? sent.operationId : id;
		const { promise, resolve, reject } = Promise.withResolvers<DaemonRpcResult>();
		// A broker that answers in a bounded window owes an answer within it, and silence for the whole reply deadline
		// means the broker is stuck; the caller's own deadline ends the wait sooner when it comes first. A broker that
		// does not (one older than `pending`, or one this connection has not asked yet) answers when the work is done,
		// so silence is only silence after the whole estimate for that work, as it was before that window existed.
		const silenceMs =
			this.#boundedReplies === true
				? Math.min(DAEMON_REPLY_DEADLINE_MS, leftMs ?? DAEMON_REPLY_DEADLINE_MS)
				: Math.max(DAEMON_BROKER_REPLY_WINDOW_MS, observationBudgetMs(shape));
		const timer = setTimeout(() => {
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			if (shape.op === "open") this.#rememberAbandonedOpen(id, shape);
			pending.removeAbort?.();
			reject(new DaemonBrokerUnresponsiveError(id));
		}, silenceMs);
		const pending: PendingRequest = { operation: shape, resolve, reject, timer };
		if (signal) {
			const abort = (): void => {
				if (!this.#pending.delete(id)) return;
				if (shape.op === "open") this.#rememberAbandonedOpen(id, shape);
				clearTimeout(timer);
				reject(new Error("Daemon broker request aborted"));
				// Dropping the local entry alone leaves the broker polling a wait or
				// follow until its own timeout; ask it to stop. The answer is unread.
				if ((shape.op === "wait" || shape.op === "logs") && !socket.closed) {
					socket.send(
						JSON.stringify({
							id: crypto.randomUUID(),
							token: this.#token,
							operation: { op: "cancel", requestId: operationId } satisfies DaemonOperation,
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
				replyByMs: daemonBrokerReplyWindowMs(leftMs ?? DAEMON_REPLY_DEADLINE_MS),
				operation: sent,
			}),
		);
		const result = await promise;
		for (const owner of completionUnsubscribes) {
			if (!this.#completionSinks.has(owner)) this.#completionUnsubscribes.delete(owner);
		}
		for (const owner of completionReplays) {
			if (this.#completionSinks.has(owner)) this.#completionReplays.delete(owner);
		}
		return result;
	}

	/**
	 * Keeps a browser `open` this client stopped waiting for, so a late answer still gives its lease back. An
	 * answer that never comes would hold the entry for the life of the connection, so it is dropped after the same
	 * window {@link #releaseAbandonedOpen} follows, and the lease is left to the broker's own release on disconnect.
	 */
	#rememberAbandonedOpen(id: string, open: DaemonOperation): void {
		this.#abandonedOpens.set(id, open);
		const timer = setTimeout(() => {
			if (!this.#abandonedOpens.delete(id)) return;
			logger.warn("No answer came for an abandoned daemon open; a lease it took stays until disconnect", {
				request: id,
			});
		}, ABANDONED_OPEN_FOLLOW_MS);
		timer.unref?.();
	}

	/**
	 * Reads an `open` this client stopped watching until it ends, and returns the lease it took. Its caller is gone,
	 * so an unreturned lease would hold the service until the connection drops. A single failed read says nothing
	 * about the operation: the broker may be busy with the very work that holds the lease, so a read that fails is
	 * tried again, and only a closed client or the outer ceiling ends the follow.
	 */
	async #releaseAbandonedOpen(operationId: string, open: DaemonOperation): Promise<void> {
		const until = performance.now() + ABANDONED_OPEN_FOLLOW_MS;
		while (!this.#closed && performance.now() < until) {
			await Bun.sleep(DAEMON_STATUS_POLL_MS);
			const answer = await this.#call({ op: "status", operationId }, open).catch(() => undefined);
			if (answer === undefined || answer.op === "pending") continue;
			if (answer.op === "open" && answer.lease !== undefined) {
				await this.request({ op: "release", lease: answer.lease }).catch(() => undefined);
			}
			return;
		}
		logger.warn("Daemon open was abandoned and never read to its end; a lease it took stays until disconnect", {
			operationId,
		});
	}

	/**
	 * Tells the broker that nobody reads `operationId` any more. A `wait` or a follow otherwise polls the record to
	 * its own timeout. The answer is unread: this is the last thing said about that operation.
	 */
	#cancelOperation(operationId: string): void {
		const socket = this.#socket;
		if (!socket || socket.closed) return;
		socket.send(
			JSON.stringify({
				id: crypto.randomUUID(),
				token: this.#token,
				operation: { op: "cancel", requestId: operationId } satisfies DaemonOperation,
			}),
		);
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
		}, CONNECT_RETRY_MS);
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
		// runtime dir may need a fresh one before any broker can start.
		this.#token = await readOrCreateToken(this.#runtimeDir);
		try {
			this.#bindSocket(await IpcConnection.connect(this.#endpoint, { framing: "lines", timeoutMs: 250 }));
			return;
		} catch {
			// No live broker. Multiple clients may race to spawn; the broker's
			// process-owned lease selects one winner before any candidate touches
			// the socket.
		}
		this.#spawnBroker();
		// The monotonic clock: a step of the wall clock neither holds the wait for
		// the broker past CONNECT_TIMEOUT_MS nor ends it early.
		const deadline = performance.now() + CONNECT_TIMEOUT_MS;
		let lastError: Error | undefined;
		while (performance.now() < deadline) {
			try {
				this.#bindSocket(await IpcConnection.connect(this.#endpoint, { framing: "lines", timeoutMs: 250 }));
				return;
			} catch (error) {
				lastError = toError(error);
				await Bun.sleep(CONNECT_RETRY_MS);
			}
		}
		throw new Error(
			`Failed to start daemon broker at ${this.#endpoint} after ${CONNECT_TIMEOUT_MS / 1000}s: ` +
				`${lastError?.message ?? "socket unavailable"}. Scope: ${this.#runtimeDir}. ` +
				"Run `omp --smoke-test` to verify broker startup, or `omp ps` to inspect supervised processes.",
		);
	}

	#spawnBroker(): void {
		const spawn = resolveWorkerSpawnCmd(DAEMON_BROKER_WORKER_ARG);
		const overlay: Record<string, string> = {
			[DAEMON_PROJECT_DIR_ENV]: this.projectDir,
			[DAEMON_RUNTIME_DIR_ENV]: this.#runtimeDir,
		};
		if (this.#idleGraceMs !== undefined) overlay[DAEMON_IDLE_GRACE_ENV] = String(this.#idleGraceMs);
		const child = Bun.spawn(spawn.cmd, {
			cwd: spawn.cwd,
			env: brokerEnvFromParent(overlay),
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			...BROKER_SPAWN_OPTIONS,
		});
		child.unref();
	}

	#bindSocket(socket: IpcConnection): void {
		this.#socket = socket;
		// A new connection may be to another broker, and an older one than the last: what the last one answered says
		// nothing about this one.
		this.#boundedReplies = undefined;
		socket.start(
			line => this.#onLine(line),
			() => {
				if (this.#socket !== socket) return;
				this.#socket = undefined;
				this.#abandonedOpens.clear();
				this.#rejectPending(new Error("Daemon broker connection closed"));
				this.#scheduleReconnect();
			},
		);
		// Asked once the reader above is attached, and never awaited: requests made before the answer arrives use
		// the unbounded deadline, which is what a broker that never answers it would be owed anyway.
		void this.#askReplyWindow(socket);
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

	/**
	 * Asks a freshly bound socket whether its broker bounds its replies. The `ping` carries the same bookkeeping as
	 * any other request, so an old broker answers it as it always did: no advert means no bounded replies.
	 */
	async #askReplyWindow(socket: IpcConnection): Promise<void> {
		const answer = await this.#call({ op: "ping" }, { op: "ping" }).catch(() => undefined);
		if (this.#socket !== socket) return;
		this.#boundedReplies = answer?.op === "ping" && answer.boundedReplies === true;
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
			if (!response.ok) return;
			let result: DaemonRpcResult;
			try {
				result = parseDaemonRpcResult(abandoned, response.result);
			} catch (error) {
				logger.warn("Invalid abandoned browser open response", { error: toError(error).message });
				return;
			}
			if (result.op === "pending") {
				// The late answer says the open is still running, so this says nothing about its lease yet: the
				// operation is read to its end, where a lease it took is returned.
				void this.#releaseAbandonedOpen(result.operationId, abandoned);
				return;
			}
			if (result.op === "open" && result.lease !== undefined) {
				void this.request({ op: "release", lease: result.lease }).catch(error =>
					logger.debug("Failed to release an abandoned browser lease", { error: toError(error).message }),
				);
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
