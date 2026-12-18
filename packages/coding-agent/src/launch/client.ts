import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import {
	getGlobalDaemonRuntimeDir,
	isEexist,
	isEnoent,
	isRecord,
	logger,
	postmortem,
	toError,
} from "@oh-my-pi/pi-utils";
import { brokerEnvFromParent, resolveWorkerSpawnCmd } from "../subprocess/worker-client";
import { canonicalProjectDir, daemonBrokerEndpoint, daemonRuntimeDir } from "./paths";
import {
	DAEMON_BROKER_CONNECT_TIMEOUT_MS,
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
		 * Adopt an answered candidate, or give up once `ms` pass or `ended` settles. The wait ends on
		 * its timer: a timer can fire slightly before the clock reaches its time, so a wait cut to the
		 * window's end can end just before it (the callers' deadline checks account for that).
		 */
		const adoptNext = async (ms: number, ended?: Promise<void>): Promise<boolean> => {
			const deadlineAt = performance.now() + Math.max(0, ms);
			for (;;) {
				if (adoptAnswered()) return true;
				const left = deadlineAt - performance.now();
				if (left <= 0) return false;
				const elapsed = Promise.withResolvers<boolean>();
				const timer = setTimeout(() => elapsed.resolve(true), left);
				try {
					const waits = [changed.promise.then(() => false), elapsed.promise];
					if (ended) waits.push(ended.then(() => true));
					if (await this.#untilClosed(Promise.race(waits))) return adoptAnswered();
				} finally {
					clearTimeout(timer);
				}
			}
		};
		let spawnedAt: number | undefined;
		let answerMs = FIRST_ANSWER_MS;
		let lastError: Error | undefined;
		try {
			for (;;) {
				if (performance.now() >= deadline) break;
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
					if (await adoptNext(Math.min(answerMs, deadline - performance.now()), ended)) return;
					if (candidates.has(dialled)) answerMs *= 2;
				}
				// An answer that arrived while this pass dialled is read before anything else, also after a
				// failed dial: a broker is started only while nothing has answered.
				if (adoptAnswered()) return;
				const now = performance.now();
				if (now >= deadline) break;
				this.#throwIfClosed();
				// Start a broker when none listens, and again while nothing answers: the one started may
				// have lost the scope lease to a broker that was shutting down. Multiple clients may race
				// to spawn; the broker's process-owned lease selects one winner before any candidate
				// touches the socket. Only while a dial can still follow the wait after the start.
				const due = spawnedAt === undefined ? !dialled : now - spawnedAt >= RESPAWN_MS;
				if (due && deadline - now > CONNECT_RETRY_MS) {
					this.#spawnBroker();
					spawnedAt = now;
				}
				if (await adoptNext(Math.min(CONNECT_RETRY_MS, deadline - performance.now()))) return;
			}
		} finally {
			for (const socket of candidates) socket.destroy();
		}
		throw new Error(
			`Failed to start daemon broker at ${this.#endpoint} after ${DAEMON_BROKER_CONNECT_TIMEOUT_MS / 1000}s: ` +
				`${lastError?.message ?? "socket unavailable"}. Scope: ${this.#runtimeDir}. ` +
				"Run `omp --smoke-test` to verify broker startup, or `omp ps` to inspect supervised processes.",
		);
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
