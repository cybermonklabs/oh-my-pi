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
	| { op: "wait"; name: string; for: "ready" | "exit"; pattern?: string; timeoutMs: number }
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
	/** Abort this connection's in-flight `wait`/follow-`logs` request `requestId`. Legacy brokers reject it. */
	| { op: "cancel"; requestId: string }
	/**
	 * Ask the broker named by `pid` and `processStart` to retire: to shut down if this connection is its only
	 * client, and from that moment to admit none. The broker decides and closes its door in one step, so no
	 * client can authenticate between the decision and the shutdown. A broker that serves another client, or
	 * one that is not the named process, says so and stays. Legacy brokers reject it.
	 */
	| { op: "retire"; pid: number; processStart?: string }
	| { op: "shutdown" };

/** Typed broker result decoded before it reaches tool code. */
export type DaemonRpcResult =
	| {
			op: "ping";
			projectDir: string;
			/** The broker's pid and `Process.startMark`, which name its process alone. Older brokers leave them out. */
			pid?: number;
			processStart?: string;
			/** Authenticated client connections the broker holds, the asker's included. Older brokers leave it out. */
			clients?: number;
	  }
	| {
			op: "start";
			daemon: DaemonSnapshot;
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
	| {
			op: "retire";
			/** The broker is retiring: it serves no other client and admits none from now on. */
			retired: boolean;
			/** Which process answered, and how many clients it held when it decided (the asker included). */
			pid: number;
			processStart?: string;
			clients: number;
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
	 * How long the caller waits for this answer, from when it sends the request. The broker never
	 * gives a request longer than this from when its handler starts. Absent from older clients.
	 */
	timeoutMs?: number;
	/**
	 * When the caller stops waiting for this answer: `Date.now()` at the send plus `timeoutMs`. The
	 * broker reads the same wall clock as its handler starts, and from then on times the time left on
	 * its own monotonic clock, so a request whose caller has given up is answered with an error, however
	 * late its frame was read. Absent from older clients.
	 */
	deadline?: number;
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
		groupRuns: optionalString(source.groupRuns, "daemon.groupRuns"),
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
		timeoutMs: optionalNumber(source.timeoutMs, "request.timeoutMs"),
		deadline: optionalNumber(source.deadline, "request.deadline"),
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
		case "retire":
			return {
				op,
				pid: numberValue(source.pid, "operation.pid"),
				processStart: optionalString(source.processStart, "operation.processStart"),
			};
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

/** Decode a broker result using its pending operation as the discriminator. */
export function parseDaemonRpcResult(operation: DaemonOperation, value: unknown): DaemonRpcResult {
	const source = record(value, `${operation.op} result`);
	switch (operation.op) {
		case "ping":
			return {
				op: "ping",
				projectDir: stringValue(source.projectDir, "result.projectDir"),
				pid: optionalNumber(source.pid, "result.pid"),
				processStart: optionalString(source.processStart, "result.processStart"),
				clients: optionalNumber(source.clients, "result.clients"),
			};
		case "start":
			return {
				op: "start",
				daemon: parseDaemonSnapshot(source.daemon),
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
		case "retire":
			return {
				op: "retire",
				retired: booleanValue(source.retired, "result.retired"),
				pid: numberValue(source.pid, "result.pid"),
				processStart: optionalString(source.processStart, "result.processStart"),
				clients: numberValue(source.clients, "result.clients"),
			};
		case "shutdown":
			return { op: "shutdown" };
	}
}
