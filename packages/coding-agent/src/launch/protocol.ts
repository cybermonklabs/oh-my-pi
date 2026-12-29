import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type DaemonState,
	type DaemonRestartPolicy,
	type DaemonReadySpec,
	type DaemonSpec,
	type DaemonSnapshot,
} from "@oh-my-pi/pi-tui/tools/daemon";
/**
 * Cross-process daemon broker protocol shared by the tool, client, and broker.
 */
export { DAEMON_BROKER_WORKER_ARG } from "../cli/worker-selectors";

/** Fixed dimensions negotiated with every supervised PTY. */
export const DAEMON_PTY_COLUMNS = 120;
export const DAEMON_PTY_ROWS = 40;

/** Environment key carrying the broker's canonical project or synthetic global scope directory. */
export const DAEMON_PROJECT_DIR_ENV = "OMP_DAEMON_PROJECT_DIR";

/** Environment key carrying the broker's private runtime directory. */
export const DAEMON_RUNTIME_DIR_ENV = "OMP_DAEMON_RUNTIME_DIR";

/** Optional environment key overriding last-client shutdown grace. */
export const DAEMON_IDLE_GRACE_ENV = "OMP_DAEMON_IDLE_GRACE_MS";

/** Time for a disconnected browser consumer to reconnect and retake its leases. */
export const DAEMON_RESUME_LEASE_GRACE_MS = 15_000;

/** The grace between the TERM and the KILL when a start replaces a running service. */
export const DAEMON_REPLACE_STOP_GRACE_MS = 2_000;

/**
 * How long the broker holds an answer for work that may end: an operation that ends inside it is answered with its
 * result, and one still running is answered `pending` with its phase, which the client then reads with `status`. It
 * is short so that a caller hears a phase early; it is not the client's deadline ({@link DAEMON_REPLY_DEADLINE_MS}).
 */
export const DAEMON_BROKER_REPLY_WINDOW_MS = 1_000;

/**
 * The one deadline on an answer from the broker: how long a client waits in silence for one answer before it reports
 * the broker unresponsive, capped by what is left of the caller's own deadline. It estimates no work, so no stop,
 * launch, or readiness window is ever added to it. It is set by how late an answer the broker has already sent can
 * arrive, not by how fast a broker answers: an idle broker answers in milliseconds, but while processes were being
 * started and killed on a loaded machine (load average 830 to 980 on 288 CPUs) about one answer in two hundred
 * arrived 0.5 s to 8.2 s late, with neither event loop blocked.
 */
export const DAEMON_REPLY_DEADLINE_MS = 30_000;

/**
 * The window a request gives the broker when `leftMs` is what remains of the caller's deadline: the broker's own
 * window, or half of what remains when that is shorter, so a `pending` answer can still reach the caller in time.
 */
export function daemonBrokerReplyWindowMs(leftMs: number): number {
	return Math.max(1, Math.min(DAEMON_BROKER_REPLY_WINDOW_MS, Math.floor(leftMs / 2)));
}

/** How often a client reads the phase of an operation the broker answered `pending`. */
export const DAEMON_STATUS_POLL_MS = 50;

/** How long the broker keeps an operation readable by `status` after it ends. */
export const DAEMON_OPERATION_RETENTION_MS = 60_000;

/**
 * How many ended operations the broker keeps beside the running ones, oldest dropped first. The retention window
 * above is the rule; this is the ceiling that holds under a flood, and it is far above the traffic a busy client
 * makes in that window, so a result a caller was told to read back is still there when it reads.
 */
export const DAEMON_OPERATION_HISTORY = 4_096;

const DAEMON_OPERATION_PHASES = [
	/** Another operation holds this service name; this one has done nothing yet. */
	"queued",
	/** Reading what the service's process and record are now. */
	"refreshing",
	/** The TERM or the KILL was sent; the generation has not been confirmed gone. */
	"stopping",
	/** The process could not be pinned when the kill was asked; a later pin makes it. */
	"kill pending",
	/** The kill reported the tree not ended, and the process is still there. */
	"exit unconfirmed",
	/** Writing the retired generation's log, metadata, and completion. */
	"publishing",
	/** Opening the log and starting the process. */
	"launching",
	/** The process runs; its readiness conditions are unmet so far. */
	"awaiting ready",
	/** Waiting for the record's write to reach the disk. */
	"persisting",
	/** Work with no phase of its own. */
	"working",
] as const;

/** Where a broker-owned operation has got to, as a `pending` answer and `status` report it. */
export type DaemonOperationPhase = (typeof DAEMON_OPERATION_PHASES)[number];

const DAEMON_OPERATION_NAMES = [
	"ping",
	"start",
	"open",
	"release",
	"list",
	"logs",
	"wait",
	"send",
	"stop",
	"restart",
	"mode",
	"describe",
	"cancel",
	"status",
	"shutdown",
] as const;

/** Creation-only idle policy for connection-leased daemons. Other daemons keep their existing lifetime. */
export interface DaemonLeasePolicy {
	hold: "leases";
	idleMs: number;
	onIdle: "stop";
}

/** Find or start a daemon and take one connection-owned lease. */
export interface DaemonOpenRequest {
	spec: DaemonSpec;
	owner?: string;
	replace?: boolean;
	awaitReady?: boolean;
	lease?: boolean;
	policy?: DaemonLeasePolicy;
	/** Retake/adopt only this launch; never create or lease its replacement. */
	id?: string;
	startedAt?: number;
	generation?: number;
}

export interface DaemonOpenResult {
	op: "open";
	daemon: DaemonSnapshot;
	/** Broker-local launch counter, paired with daemon.id to fence retakes across explicit restart. */
	generation: number;
	lease?: string;
	created: boolean;
	readyTimedOut: boolean;
}

/** Signals accepted by daemon input operations. */
export type DaemonSignal = "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGQUIT" | "SIGKILL";

/** Typed broker operation sent over the authenticated socket. */
export type DaemonOperation =
	| { op: "ping" }
	| {
			op: "start";
			spec: DaemonSpec;
			owner?: string;
			replace?: boolean;
			/** `false` answers once the process launches; follow with a `wait` for readiness. Legacy brokers ignore it and wait. */
			awaitReady?: boolean;
	  }
	| ({ op: "open" } & DaemonOpenRequest)
	| { op: "release"; lease: string }
	| { op: "list" }
	| {
			op: "logs";
			name: string;
			lines: number;
			head: boolean;
			grep?: string;
			follow: boolean;
			cursor?: number;
			/** Ask an upgraded broker to replay PTY output; absent preserves legacy raw-text responses. */
			renderTerminalRows?: boolean;
			timeoutMs: number;
	  }
	| {
			op: "wait";
			name: string;
			for: "ready" | "exit";
			pattern?: string;
			timeoutMs: number;
			/** Observe this launch (`DaemonOpenResult.generation`) alone, so a `start` and the `wait` after it share one. */
			generation?: number;
			/**
			 * The generation's own identity (`DaemonSnapshot.id`). A replacing `start` makes a fresh record whose
			 * generation counts from zero again, so a generation number alone can name a different daemon.
			 */
			id?: string;
	  }
	| { op: "send"; name: string; data?: string; signal?: DaemonSignal }
	| {
			op: "stop";
			name: string;
			timeoutMs: number;
			/** Stop only this generation (`DaemonSnapshot.id`); another one is left running. Legacy brokers ignore it. */
			id?: string;
			startedAt?: number;
			generation?: number;
	  }
	| { op: "restart"; name: string }
	| { op: "mode"; name: string; mode: "persist" | "session" | "detached" }
	| { op: "describe"; name: string }
	/** Abort this connection's in-flight `wait`/follow-`logs` operation `requestId`. Legacy brokers reject it. */
	| { op: "cancel"; requestId: string }
	/** Read a broker-owned operation that answered `pending`: its own result once it ends, else its phase again. */
	| { op: "status"; operationId: string }
	| { op: "shutdown" };

/** Typed broker result decoded before it reaches tool code. */
export type DaemonRpcResult =
	| {
			op: "ping";
			projectDir: string;
			/**
			 * This broker answers within the window a request names, with a `pending` answer where the work is not
			 * done. A broker that predates bounded replies omits it, and its clients wait for the work as before.
			 */
			boundedReplies?: boolean;
	  }
	| {
			op: "start";
			daemon: DaemonSnapshot;
			/** The launch this result reports, so a `wait` that follows observes it and not a later one. */
			generation?: number;
			readyTimedOut: boolean;
			/**
			 * How long before this answer the broker launched the process, on its monotonic clock. A client that waits
			 * for readiness itself counts the spec's timeout from the launch with it, not from its request, which can
			 * first spawn a broker or stop the service it replaces. Older brokers leave it out.
			 */
			launchedMsAgo?: number;
	  }
	| DaemonOpenResult
	| { op: "release" }
	| { op: "list"; daemons: DaemonSnapshot[] }
	| {
			op: "logs";
			name: string;
			text: string;
			/** Virtual PTY rows reconstructed by the broker for terminal display. */
			terminalRows?: string[];
			/** Raw PTY bytes returned by legacy brokers and to clients that did not request rendered rows. */
			terminalText?: string;
			cursor: number;
			timedOut: boolean;
			state: DaemonState;
	  }
	| { op: "wait"; daemon: DaemonSnapshot; matched?: string; timedOut: boolean }
	| { op: "send"; daemon: DaemonSnapshot }
	| { op: "stop"; daemon: DaemonSnapshot }
	| { op: "restart"; daemon: DaemonSnapshot }
	| { op: "mode"; daemon: DaemonSnapshot }
	| { op: "describe"; daemon: DaemonSnapshot; spec: DaemonSpec; generation?: number }
	| { op: "cancel"; cancelled: boolean }
	/**
	 * The work was admitted as a broker-owned operation and has not finished. Nothing was repeated and nothing was
	 * abandoned: `status` with `operationId` reads this same operation, and a service name it holds stays reserved
	 * until it ends.
	 */
	| {
			op: "pending";
			operationId: string;
			/** The operation that was asked for. */
			requested: DaemonOperation["op"];
			/** The service it holds, where it holds one. */
			name?: string;
			phase: DaemonOperationPhase;
	  }
	| { op: "shutdown" };

/** Authenticated request envelope used by socket clients. */
export interface DaemonWireRequest {
	id: string;
	token: string;
	/** This client takes explicit unit leases; absent on pre-lease clients. */
	unitLeases?: boolean;
	owners?: string[];
	detachedOwners?: string[];
	completionEvents?: boolean;
	completionAcks?: string[];
	completionUnsubscribes?: string[];
	completionReplays?: string[];
	completionSubscriptionId?: string;
	/**
	 * The window the broker has to answer this request ({@link daemonBrokerReplyWindowMs}): work still running then is
	 * answered `pending`. Absent on clients that cannot read a `pending` answer: the broker then holds the answer until
	 * the work ends.
	 */
	replyByMs?: number;
	operation: DaemonOperation;
}

/** Response envelope kept raw until matched with its pending operation. */
export type DaemonWireResponse = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: string };

/** Unsolicited terminal completion sent to the socket that owns a daemon. */
export interface DaemonCompletionNotification {
	event: "daemon-completed";
	completionId: string;
	owner: string;
	daemon: DaemonSnapshot;
}

export type DaemonWireMessage = DaemonWireResponse | DaemonCompletionNotification;

function record(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${label} must be an object`);
	return value;
}

function stringValue(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
	return value;
}
function rawString(value: unknown, label: string): string {
	if (typeof value !== "string") throw new Error(`${label} must be a string`);
	return value;
}

function optionalString(value: unknown, label: string): string | undefined {
	if (value === undefined) return undefined;
	return stringValue(value, label);
}

function optionalRawString(value: unknown, label: string): string | undefined {
	if (value === undefined) return undefined;
	return rawString(value, label);
}

function booleanValue(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
	return value;
}

function numberValue(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
	return value;
}

function optionalNumber(value: unknown, label: string): number | undefined {
	if (value === undefined) return undefined;
	return numberValue(value, label);
}

function stringArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
	const result: string[] = [];
	for (const item of value) result.push(rawString(item, `${label} item`));
	return result;
}

function stringRecord(value: unknown, label: string): Record<string, string> {
	const source = record(value, label);
	const result: Record<string, string> = {};
	for (const key in source) result[key] = rawString(source[key], `${label}.${key}`);
	return result;
}

function daemonState(value: unknown): DaemonState {
	const state = stringValue(value, "daemon state");
	if (state === "starting" || state === "running" || state === "ready" || state === "restarting") return state;
	if (state === "stopping" || state === "exited" || state === "failed") return state;
	throw new Error(`Unknown daemon state: ${state}`);
}

function restartPolicy(value: unknown): DaemonRestartPolicy {
	const policy = stringValue(value, "restart policy");
	if (policy === "no" || policy === "on-failure" || policy === "always") return policy;
	throw new Error(`Unknown restart policy: ${policy}`);
}

function daemonSignal(value: unknown): DaemonSignal {
	const signal = stringValue(value, "signal");
	if (signal === "SIGINT" || signal === "SIGTERM" || signal === "SIGHUP") return signal;
	if (signal === "SIGQUIT" || signal === "SIGKILL") return signal;
	throw new Error(`Unknown daemon signal: ${signal}`);
}

function readyPendingList(value: unknown): ("log" | "port")[] {
	if (!Array.isArray(value)) throw new Error("daemon.readyPending must be an array");
	const result: ("log" | "port")[] = [];
	for (const item of value) {
		if (item !== "log" && item !== "port") throw new Error(`Unknown readiness condition: ${String(item)}`);
		result.push(item);
	}
	return result;
}

function readySpec(value: unknown): DaemonReadySpec {
	const source = record(value, "ready");
	const log = optionalString(source.log, "ready.log");
	const port = optionalNumber(source.port, "ready.port");
	const host = optionalString(source.host, "ready.host");
	const timeoutMs = numberValue(source.timeoutMs, "ready.timeoutMs");
	if (!log && port === undefined) throw new Error("ready requires log or port");
	return { log, port, host, timeoutMs };
}

/** Decode and validate a daemon launch specification. */
export function parseDaemonSpec(value: unknown): DaemonSpec {
	const source = record(value, "daemon spec");
	const detached = source.detached === undefined ? false : booleanValue(source.detached, "spec.detached");
	return {
		name: stringValue(source.name, "spec.name"),
		application: stringValue(source.application, "spec.application"),
		args: stringArray(source.args, "spec.args"),
		env: stringRecord(source.env, "spec.env"),
		cwd: stringValue(source.cwd, "spec.cwd"),
		pty: booleanValue(source.pty, "spec.pty"),
		ready: source.ready === undefined ? undefined : readySpec(source.ready),
		restart: restartPolicy(source.restart),
		persist: booleanValue(source.persist, "spec.persist") || detached,
		detached,
	};
}

/** Decode and validate one daemon snapshot. */
export function parseDaemonSnapshot(value: unknown): DaemonSnapshot {
	const source = record(value, "daemon snapshot");
	return {
		name: stringValue(source.name, "daemon.name"),
		id: stringValue(source.id, "daemon.id"),
		state: daemonState(source.state),
		pid: optionalNumber(source.pid, "daemon.pid"),
		processStart: optionalString(source.processStart, "daemon.processStart"),
		createdAt: numberValue(source.createdAt, "daemon.createdAt"),
		startedAt: numberValue(source.startedAt, "daemon.startedAt"),
		readyAt: optionalNumber(source.readyAt, "daemon.readyAt"),
		exitedAt: optionalNumber(source.exitedAt, "daemon.exitedAt"),
		exitCode: optionalNumber(source.exitCode, "daemon.exitCode"),
		exitReason: optionalString(source.exitReason, "daemon.exitReason"),
		restartCount: numberValue(source.restartCount, "daemon.restartCount"),
		outputBytes: numberValue(source.outputBytes, "daemon.outputBytes"),
		owner: optionalString(source.owner, "daemon.owner"),
		readyMatch: optionalRawString(source.readyMatch, "daemon.readyMatch"),
		readyPending: source.readyPending === undefined ? undefined : readyPendingList(source.readyPending),
		persist: booleanValue(source.persist, "daemon.persist"),
		detached: source.detached === undefined ? false : booleanValue(source.detached, "daemon.detached"),
	};
}

/** Decode a socket request before the broker acts on it. */
export function parseDaemonWireRequest(value: unknown): DaemonWireRequest {
	const source = record(value, "daemon request");
	return {
		id: stringValue(source.id, "request.id"),
		token: stringValue(source.token, "request.token"),
		unitLeases: source.unitLeases === undefined ? undefined : booleanValue(source.unitLeases, "request.unitLeases"),
		owners: source.owners === undefined ? undefined : stringArray(source.owners, "request.owners"),
		detachedOwners:
			source.detachedOwners === undefined ? undefined : stringArray(source.detachedOwners, "request.detachedOwners"),
		completionEvents:
			source.completionEvents === undefined
				? undefined
				: booleanValue(source.completionEvents, "request.completionEvents"),
		completionAcks:
			source.completionAcks === undefined ? undefined : stringArray(source.completionAcks, "request.completionAcks"),
		completionUnsubscribes:
			source.completionUnsubscribes === undefined
				? undefined
				: stringArray(source.completionUnsubscribes, "request.completionUnsubscribes"),
		completionReplays:
			source.completionReplays === undefined
				? undefined
				: stringArray(source.completionReplays, "request.completionReplays"),
		completionSubscriptionId:
			source.completionSubscriptionId === undefined
				? undefined
				: stringValue(source.completionSubscriptionId, "request.completionSubscriptionId"),
		replyByMs: optionalNumber(source.replyByMs, "request.replyByMs"),
		operation: parseDaemonOperation(source.operation),
	};
}

/** Decode a socket response envelope before resolving a pending call. */
export function parseDaemonWireResponse(value: unknown): DaemonWireResponse {
	const source = record(value, "daemon response");
	const id = stringValue(source.id, "response.id");
	if (source.ok === true) return { id, ok: true, result: source.result };
	if (source.ok === false) return { id, ok: false, error: stringValue(source.error, "response.error") };
	throw new Error("response.ok must be a boolean");
}

/** Decode one broker response or unsolicited completion notification. */
export function parseDaemonWireMessage(value: unknown): DaemonWireMessage {
	const source = record(value, "daemon message");
	if (source.event === "daemon-completed") {
		return {
			event: "daemon-completed",
			completionId: stringValue(source.completionId, "completion.id"),
			owner: stringValue(source.owner, "completion.owner"),
			daemon: parseDaemonSnapshot(source.daemon),
		};
	}
	return parseDaemonWireResponse(value);
}

function parseDaemonOperation(value: unknown): DaemonOperation {
	const source = record(value, "daemon operation");
	const op = stringValue(source.op, "operation.op");
	switch (op) {
		case "ping":
		case "list":
		case "shutdown":
			return { op };
		case "start":
			return {
				op,
				spec: parseDaemonSpec(source.spec),
				owner: optionalString(source.owner, "operation.owner"),
				replace: source.replace === undefined ? undefined : booleanValue(source.replace, "operation.replace"),
				awaitReady:
					source.awaitReady === undefined ? undefined : booleanValue(source.awaitReady, "operation.awaitReady"),
			};
		case "open": {
			let policy: DaemonLeasePolicy | undefined;
			if (source.policy !== undefined) {
				const value = record(source.policy, "operation.policy");
				const idleMs = numberValue(value.idleMs, "policy.idleMs");
				if (value.hold !== "leases" || value.onIdle !== "stop" || idleMs < 0) {
					throw new Error("lease policy requires hold:leases, onIdle:stop and a non-negative idleMs");
				}
				policy = { hold: "leases", idleMs, onIdle: "stop" };
			}
			return {
				op,
				spec: parseDaemonSpec(source.spec),
				owner: optionalString(source.owner, "operation.owner"),
				replace: source.replace === undefined ? undefined : booleanValue(source.replace, "operation.replace"),
				awaitReady:
					source.awaitReady === undefined ? undefined : booleanValue(source.awaitReady, "operation.awaitReady"),
				lease: source.lease === undefined ? undefined : booleanValue(source.lease, "operation.lease"),
				policy,
				id: optionalString(source.id, "operation.id"),
				startedAt: optionalNumber(source.startedAt, "operation.startedAt"),
				generation: optionalNumber(source.generation, "operation.generation"),
			};
		}
		case "release":
			return { op, lease: stringValue(source.lease, "operation.lease") };
		case "logs":
			return {
				op,
				name: stringValue(source.name, "operation.name"),
				lines: numberValue(source.lines, "operation.lines"),
				head: booleanValue(source.head, "operation.head"),
				grep: optionalString(source.grep, "operation.grep"),
				follow: booleanValue(source.follow, "operation.follow"),
				cursor: optionalNumber(source.cursor, "operation.cursor"),
				renderTerminalRows:
					source.renderTerminalRows === undefined
						? undefined
						: booleanValue(source.renderTerminalRows, "operation.renderTerminalRows"),
				timeoutMs: numberValue(source.timeoutMs, "operation.timeoutMs"),
			};
		case "wait": {
			const target = stringValue(source.for, "operation.for");
			if (target !== "ready" && target !== "exit") throw new Error("operation.for must be ready or exit");
			return {
				op,
				name: stringValue(source.name, "operation.name"),
				for: target,
				pattern: optionalString(source.pattern, "operation.pattern"),
				timeoutMs: numberValue(source.timeoutMs, "operation.timeoutMs"),
				generation: optionalNumber(source.generation, "operation.generation"),
				id: optionalString(source.id, "operation.id"),
			};
		}
		case "send":
			return {
				op,
				name: stringValue(source.name, "operation.name"),
				data: optionalString(source.data, "operation.data"),
				signal: source.signal === undefined ? undefined : daemonSignal(source.signal),
			};
		case "stop":
			return {
				op,
				name: stringValue(source.name, "operation.name"),
				timeoutMs: numberValue(source.timeoutMs, "operation.timeoutMs"),
				id: optionalString(source.id, "operation.id"),
				startedAt: optionalNumber(source.startedAt, "operation.startedAt"),
				generation: optionalNumber(source.generation, "operation.generation"),
			};
		case "restart":
		case "describe":
			return { op, name: stringValue(source.name, "operation.name") };
		case "cancel":
			return { op, requestId: stringValue(source.requestId, "operation.requestId") };
		case "status":
			return { op, operationId: stringValue(source.operationId, "operation.operationId") };
		case "mode": {
			const mode = stringValue(source.mode, "operation.mode");
			if (mode !== "persist" && mode !== "session" && mode !== "detached")
				throw new Error("operation.mode must be persist, session, or detached");
			return { op, name: stringValue(source.name, "operation.name"), mode };
		}
		default:
			throw new Error(`Unknown daemon operation: ${op}`);
	}
}

function daemonOperationPhase(value: unknown): DaemonOperationPhase {
	const phase = stringValue(value, "result.phase");
	for (const known of DAEMON_OPERATION_PHASES) if (known === phase) return known;
	throw new Error(`Unknown daemon operation phase: ${phase}`);
}

function daemonOperationName(value: unknown, field = "result.requested"): DaemonOperation["op"] {
	const name = stringValue(value, field);
	for (const known of DAEMON_OPERATION_NAMES) if (known === name) return known;
	throw new Error(`Unknown daemon operation: ${name}`);
}

/**
 * Decode a broker result using the operation it answers as the discriminator. A `pending` answer is decoded whatever
 * was asked for, and a `status` read is decoded as the operation it reads, which its caller holds.
 */
export function parseDaemonRpcResult(operation: DaemonOperation, value: unknown): DaemonRpcResult {
	const source = record(value, `${operation.op} result`);
	if (source.op === "pending") {
		return {
			op: "pending",
			operationId: stringValue(source.operationId, "result.operationId"),
			requested: daemonOperationName(source.requested),
			name: optionalString(source.name, "result.name"),
			phase: daemonOperationPhase(source.phase),
		};
	}
	// A `status` read answers with the result of the operation it reads, and that result names its own operation:
	// the caller of a read it did not make itself (a tool, a test, a later owner) need not hold what was asked for.
	const kind = operation.op === "status" ? daemonOperationName(source.op, "result.op") : operation.op;
	switch (kind) {
		case "ping":
			return {
				op: "ping",
				projectDir: stringValue(source.projectDir, "result.projectDir"),
				// Absent from a broker that predates bounded replies, which is what its absence means to the client.
				boundedReplies:
					source.boundedReplies === undefined
						? undefined
						: booleanValue(source.boundedReplies, "result.boundedReplies"),
			};
		case "start":
			return {
				op: "start",
				daemon: parseDaemonSnapshot(source.daemon),
				generation: optionalNumber(source.generation, "result.generation"),
				readyTimedOut: booleanValue(source.readyTimedOut, "result.readyTimedOut"),
				launchedMsAgo: optionalNumber(source.launchedMsAgo, "result.launchedMsAgo"),
			};
		case "open":
			return {
				op: "open",
				daemon: parseDaemonSnapshot(source.daemon),
				generation: numberValue(source.generation, "result.generation"),
				lease: optionalString(source.lease, "result.lease"),
				created: booleanValue(source.created, "result.created"),
				readyTimedOut: booleanValue(source.readyTimedOut, "result.readyTimedOut"),
			};
		case "release":
			return { op: "release" };
		case "list": {
			if (!Array.isArray(source.daemons)) throw new Error("result.daemons must be an array");
			return { op: "list", daemons: source.daemons.map(parseDaemonSnapshot) };
		}
		case "logs":
			return {
				op: "logs",
				name: stringValue(source.name, "result.name"),
				text: typeof source.text === "string" ? source.text : "",
				terminalRows:
					source.terminalRows === undefined ? undefined : stringArray(source.terminalRows, "result.terminalRows"),
				terminalText:
					source.terminalText === undefined ? undefined : rawString(source.terminalText, "result.terminalText"),
				cursor: numberValue(source.cursor, "result.cursor"),
				timedOut: booleanValue(source.timedOut, "result.timedOut"),
				state: daemonState(source.state),
			};
		case "wait":
			return {
				op: "wait",
				daemon: parseDaemonSnapshot(source.daemon),
				matched: optionalRawString(source.matched, "result.matched"),
				timedOut: booleanValue(source.timedOut, "result.timedOut"),
			};
		case "send":
			return { op: "send", daemon: parseDaemonSnapshot(source.daemon) };
		case "stop":
			return { op: "stop", daemon: parseDaemonSnapshot(source.daemon) };
		case "restart":
			return { op: "restart", daemon: parseDaemonSnapshot(source.daemon) };
		case "mode":
			return { op: "mode", daemon: parseDaemonSnapshot(source.daemon) };
		case "describe":
			return {
				op: "describe",
				daemon: parseDaemonSnapshot(source.daemon),
				...(source.generation === undefined
					? {}
					: { generation: numberValue(source.generation, "result.generation") }),
				spec: parseDaemonSpec(source.spec),
			};
		case "cancel":
			return { op: "cancel", cancelled: booleanValue(source.cancelled, "result.cancelled") };
		case "status":
			throw new Error("A status answer names the operation it reads, and that answer is another status read");
		case "shutdown":
			return { op: "shutdown" };
	}
}
