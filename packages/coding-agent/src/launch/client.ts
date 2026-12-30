import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { getGlobalDaemonRuntimeDir, isEexist, isEnoent, logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { brokerEnvFromParent, resolveWorkerSpawnCmd } from "../subprocess/worker-client";
import { canonicalProjectDir, daemonBrokerEndpoint, daemonRuntimeDir } from "./paths";
import {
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

/** How one request reaches its broker. */
export interface DaemonRequestOptions {
	/**
	 * `false`: use the open connection, or connect to a broker that listens now, but never start one; with
	 * neither, the request fails with {@link DaemonBrokerUnavailableError}. Default `true`.
	 */
	startBroker?: boolean;
}

/** Persistent per-process connection to one project or global daemon broker. */
export interface DaemonBrokerClient {
	onCompletion(
		owner: string,
		sink: (notification: DaemonCompletionNotification) => Promise<void> | void,
	): (options?: DaemonCompletionUnregisterOptions) => void;
	/** Canonical project directory or synthetic directory identifying a global scope. */
	readonly projectDir: string;
	request(operation: DaemonOperation, signal?: AbortSignal, options?: DaemonRequestOptions): Promise<DaemonRpcResult>;
	/** Called after a dropped connection reconnects so holders can retake connection-owned leases. */
	onReconnect(sink: () => void): () => void;
	close(): void;
}

/** A request reached the broker and the broker rejected the operation. */
export class DaemonBrokerRejectedError extends Error {}

/** A request that may not start a broker found no open connection and no broker accepting one. */
export class DaemonBrokerUnavailableError extends Error {}

/**
 * The connections this process holds to each broker endpoint, whichever client made them. One still open is one
 * its broker has not closed: it shows a broker is there where a new connection is refused and `broker.pid`
 * cannot be read.
 */
const openConnections = new Map<string, Set<IpcConnection>>();

/** How many connections this process holds open now to the broker of the scope at `runtimeDir`. */
export function openDaemonBrokerConnections(runtimeDir: string): number {
	let open = 0;
	for (const socket of openConnections.get(daemonBrokerEndpoint(runtimeDir)) ?? []) if (!socket.closed) open++;
	return open;
}

function forgetConnection(endpoint: string, socket: IpcConnection): void {
	const sockets = openConnections.get(endpoint);
	if (sockets?.delete(socket) && sockets.size === 0) openConnections.delete(endpoint);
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

function requestTimeoutMs(operation: DaemonOperation): number {
	switch (operation.op) {
		case "start":
			return (operation.spec.ready?.timeoutMs ?? CONNECT_TIMEOUT_MS) + 5_000;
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

	constructor(projectDir: string, runtimeDir: string, token: string, options: DaemonBrokerClientOptions) {
		this.projectDir = projectDir;
		this.#runtimeDir = runtimeDir;
		this.#endpoint = daemonBrokerEndpoint(runtimeDir);
		this.#token = token;
		this.#idleGraceMs = options.idleGraceMs;
	}

	async request(
		operation: DaemonOperation,
		signal?: AbortSignal,
		options: DaemonRequestOptions = {},
	): Promise<DaemonRpcResult> {
		if (this.#closed) throw new Error("Daemon broker client is closed");
		if (signal?.aborted) throw new Error("Daemon broker request aborted");
		await this.#connect(options.startBroker ?? true);
		const socket = this.#socket;
		if (signal?.aborted) throw new Error("Daemon broker request aborted");
		if (!socket || socket.closed) throw new Error("Daemon broker socket is unavailable");

		const completionUnsubscribes = [...this.#completionUnsubscribes];
		const completionReplays = [...this.#completionReplays];
		const id = crypto.randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<DaemonRpcResult>();
		const timeoutMs = requestTimeoutMs(operation);
		// The broker answers with an error a request it reads after this, so a frame read late launches nothing.
		const deadline = Date.now() + timeoutMs;
		const timer = setTimeout(() => {
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			if (operation.op === "open") this.#abandonedOpens.set(id, operation);
			pending.removeAbort?.();
			reject(new Error(`Daemon ${operation.op} request timed out`));
		}, timeoutMs);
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
				timeoutMs,
				deadline,
				operation,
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
		if (this.#socket) forgetConnection(this.#endpoint, this.#socket);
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

	async #connect(startBroker: boolean): Promise<void> {
		if (this.#socket && !this.#socket.closed) return;
		const pending = this.#connectPromise;
		if (pending) {
			try {
				return await pending;
			} catch (error) {
				// A connect that might not start a broker found none listening; this caller may start one.
				if (!startBroker || !(error instanceof DaemonBrokerUnavailableError)) throw error;
				return this.#connect(startBroker);
			}
		}
		const attempt = this.#connectOnce(startBroker);
		this.#connectPromise = attempt;
		try {
			await attempt;
		} finally {
			if (this.#connectPromise === attempt) this.#connectPromise = undefined;
		}
	}

	async #connectOnce(startBroker: boolean): Promise<void> {
		// The broker authenticates against the token file it read at startup. A
		// replacement broker may have started from a different file, or a deleted
		// runtime dir may need a fresh one before any broker can start.
		this.#token = await readOrCreateToken(this.#runtimeDir);
		try {
			this.#bindSocket(await IpcConnection.connect(this.#endpoint, { framing: "lines", timeoutMs: 250 }));
			return;
		} catch (error) {
			if (!startBroker) {
				throw new DaemonBrokerUnavailableError(
					`No daemon broker accepted a connection at ${this.#endpoint}: ${toError(error).message}`,
				);
			}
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
		const sockets = openConnections.get(this.#endpoint) ?? new Set<IpcConnection>();
		sockets.add(socket);
		openConnections.set(this.#endpoint, sockets);
		socket.start(
			line => this.#onLine(line),
			() => {
				forgetConnection(this.#endpoint, socket);
				if (this.#socket !== socket) return;
				this.#socket = undefined;
				this.#abandonedOpens.clear();
				this.#rejectPending(new Error("Daemon broker connection closed"));
				this.#scheduleReconnect();
			},
		);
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
	const shared = sharedClients.get(key);
	if (shared) return shared;
	const pending = create();
	sharedClients.set(key, pending);
	// A failed setup is not kept: every later caller in the process would get the same failure, though
	// its cause (a runtime dir that could not be made) may have cleared since.
	pending.catch(() => {
		if (sharedClients.get(key) === pending) sharedClients.delete(key);
	});
	if (!cancelExitCleanup) {
		cancelExitCleanup = postmortem.register("daemon-broker-clients", () => closeDaemonClients());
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

/**
 * Take this process's shared connection to one project's broker out of the shared set, for the caller to
 * use and close; `undefined` when the process holds none. Every other shared connection stays open, so one
 * owner can end its own use of a broker without closing connections other callers in the process hold.
 */
export async function takeProjectDaemonClient(projectDir: string): Promise<DaemonBrokerClient | undefined> {
	const key = `project:${await canonicalProjectDir(projectDir)}`;
	const pending = sharedClients.get(key);
	if (!pending) return undefined;
	sharedClients.delete(key);
	return pending.catch(() => undefined);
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
	// A connection whose setup failed has nothing to close, and its failure must not leave the others open.
	for (const settled of await Promise.allSettled(pending)) {
		if (settled.status === "fulfilled") settled.value.close();
	}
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
