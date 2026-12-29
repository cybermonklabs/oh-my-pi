/** Session-scoped service supervision through the shared project broker. */
import * as path from "node:path";
import { TERMINAL_STATES } from "@oh-my-pi/pi-tui/apps/ps-data";
import type { DaemonSnapshot, DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";
import { formatDuration, replaceTabs } from "@oh-my-pi/pi-tui/render/render-utils";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { getDaemonRuntimeDir, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import {
	type DaemonBrokerClient,
	DaemonBrokerUnresponsiveError,
	daemonClientForProject,
	DaemonOperationPendingError,
} from "./client";
import { canonicalProjectDir } from "./paths";
import { DAEMON_STATUS_POLL_MS, type DaemonOperation, type DaemonRpcResult } from "./protocol";
import { renderTerminalOutputIsolated } from "./terminal-output-worker-client";
import type { ToolSession } from "../tools";
import { resolveToCwd } from "../tools/path-utils";
import { isSharedBrowserDaemonName } from "../tools/browser/shared-daemon";

import { cfgLaunchEnabled } from "../tools/settings";

export interface ServiceReady {
	log?: string;
	port?: number;
	host?: string;
	timeout?: number;
}
export interface ServiceStart {
	name: string;
	command: string;
	cwd?: string;
	pty?: boolean;
	ready?: ServiceReady;
	/** Overlay on the configured shell env; wins over it. */
	env?: Record<string, string>;
}

const serviceStateKey = Symbol("ownedServices");
interface ServiceSession extends ToolSession {
	[serviceStateKey]?: {
		owned: Map<string, { id: string; startedAt: number }>;
		listeners: Set<() => void>;
		subscribed: Set<DaemonBrokerClient>;
		/** Lifecycle operations of this session's services that outlived the request that asked for them. */
		following: Map<string, AbortController>;
	};
}
function serviceState(session: ToolSession): NonNullable<ServiceSession[typeof serviceStateKey]> {
	return ((session as ServiceSession)[serviceStateKey] ??= {
		owned: new Map(),
		listeners: new Set(),
		subscribed: new Set(),
		following: new Map(),
	});
}

export function hasLiveOwnedService(session: ToolSession): boolean {
	return ((session as ServiceSession)[serviceStateKey]?.owned.size ?? 0) > 0;
}

export function waitForOwnedServiceCompletion(session: ToolSession, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted || !hasLiveOwnedService(session)) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const pending = serviceState(session).listeners;
	const finish = (): void => {
		pending.delete(finish);
		signal?.removeEventListener("abort", finish);
		resolve();
	};
	pending.add(finish);
	signal?.addEventListener("abort", finish, { once: true });
	return promise;
}

function serviceOwner(session: ToolSession): string | null | undefined {
	return session.getSessionId?.() ?? session.getAgentId?.();
}

function track(session: ToolSession, daemon: DaemonSnapshot): void {
	const owner = serviceOwner(session);
	if (daemon.owner !== owner) return;
	const services = serviceState(session).owned;
	if (TERMINAL_STATES[daemon.state]) services.delete(daemon.name);
	else services.set(daemon.name, { id: daemon.id, startedAt: daemon.startedAt });
}

function subscribe(session: ToolSession, client: DaemonBrokerClient): void {
	const owner = serviceOwner(session);
	if (!owner) return;
	const clients = serviceState(session).subscribed;
	if (clients.has(client)) return;
	clients.add(client);
	const unsubscribe = client.onCompletion(owner, notification => {
		const tracked = serviceState(session).owned.get(notification.daemon.name);
		if (tracked?.id === notification.daemon.id && tracked.startedAt === notification.daemon.startedAt) {
			track(session, notification.daemon);
			for (const listener of serviceState(session).listeners) listener();
		}
		return session.queueLaunchCompletion?.(notification);
	});
	const forget = (): void => {
		unsubscribe({ preservePending: true });
		clients.delete(client);
		const state = serviceState(session);
		for (const controller of state.following.values()) controller.abort();
		state.following.clear();
		state.owned.clear();
		for (const listener of state.listeners) listener();
	};
	session.registerDisposeCallback?.(forget);
	// The previous session stays resumable (`/resume`, fork parent), so keep its
	// completions queued in the broker for replay when that session id re-subscribes.
	session.registerSessionChangeCallback?.(forget);
}

async function request(
	session: ToolSession,
	operation: DaemonOperation,
	signal?: AbortSignal,
): Promise<DaemonRpcResult> {
	const client = await daemonClientForProject(session.cwd);
	subscribe(session, client);
	const result = await client.request(operation, signal);
	if (result.op === "list") {
		const owner = serviceOwner(session);
		serviceState(session).owned.clear();
		for (const daemon of result.daemons) if (daemon.owner === owner) track(session, daemon);
	} else if ("daemon" in result) track(session, result.daemon);
	return result;
}

export async function listServices(session: ToolSession, signal?: AbortSignal): Promise<DaemonSnapshot[]> {
	const result = await request(session, { op: "list" }, signal);
	if (result.op !== "list") throw new Error("Unexpected daemon list response");
	return result.daemons;
}

/**
 * {@link listServices} for callers whose jobs and agents live in-process (`wait`,
 * `proc://`): a broker failure (timeout, crash) must not hide that state. Returns
 * the failure message alongside an empty list; owned-service tracking keeps its
 * last known state. A caller abort still throws.
 */
export async function listServicesTolerant(
	session: ToolSession,
	signal?: AbortSignal,
): Promise<{ services: DaemonSnapshot[]; error?: string }> {
	try {
		return { services: await listServices(session, signal) };
	} catch (error) {
		if (signal?.aborted) throw error;
		const message = error instanceof Error ? error.message : String(error);
		logger.warn("Daemon broker list failed; continuing without service state", { error: message });
		return { services: [], error: message };
	}
}

export async function findService(
	session: ToolSession,
	name: string,
	signal?: AbortSignal,
): Promise<DaemonSnapshot | undefined> {
	return (await listServices(session, signal)).find(daemon => daemon.name === name);
}

export async function serviceLogPath(session: ToolSession, name: string): Promise<string> {
	const canonical = await canonicalProjectDir(session.cwd);
	return path.join(getDaemonRuntimeDir(canonical), "daemons", name, "output.log");
}

/** Render legacy broker PTY bytes outside the client process. */
export async function renderServiceLogTerminalRows(
	result: Extract<DaemonRpcResult, { op: "logs" }>,
	lines = 1_000,
): Promise<string[] | undefined> {
	if (result.terminalRows !== undefined) return result.terminalRows;
	if (result.terminalText === undefined) return undefined;
	return renderTerminalOutputIsolated(result.terminalText, { head: false, maxRows: lines });
}

export async function serviceLogsWithRows(
	session: ToolSession,
	name: string,
	signal?: AbortSignal,
): Promise<{ text: string; terminalRows?: string[] }> {
	const result = await request(
		session,
		{
			op: "logs",
			name,
			lines: 1_000,
			head: false,
			follow: false,
			timeoutMs: 1_000,
			renderTerminalRows: true,
		},
		signal,
	);
	if (result.op !== "logs") throw new Error("Unexpected daemon logs response");
	const rows = await renderServiceLogTerminalRows(result).catch(() => undefined);
	return {
		text: replaceTabs(sanitizeText(rows?.join("\n") ?? result.text)),
		...(rows ? { terminalRows: rows } : {}),
	};
}

export async function serviceLogs(session: ToolSession, name: string, signal?: AbortSignal): Promise<string> {
	return (await serviceLogsWithRows(session, name, signal)).text;
}

/**
 * Directory a service process starts in. An absolute path is already resolved —
 * a hoisted shell `cd /` is the filesystem root — so it must not be passed
 * through the tool-input alias again. Relative paths still use that alias.
 */
function serviceDirectory(cwd: string | undefined, sessionCwd: string): string {
	const requested = cwd ?? sessionCwd;
	return path.isAbsolute(requested) ? requested : resolveToCwd(requested, sessionCwd);
}

/**
 * Start a session-owned daemon and wait for its requested readiness condition.
 * `readyInterrupt` ends only the readiness wait, after the broker acknowledged
 * the launch: the call then resolves `readyInterrupted` with the launched
 * snapshot while the service keeps starting. Validation, connection, and launch
 * failures still reject.
 */
export async function startService(
	session: ToolSession,
	params: ServiceStart,
	signal?: AbortSignal,
	readyInterrupt?: AbortSignal,
): Promise<{
	daemon: DaemonSnapshot;
	readyTimedOut: boolean;
	readyInterrupted: boolean;
}> {
	if (!cfgLaunchEnabled.get(session.settings)) throw new ToolError("Service launch is disabled in this session.");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(params.name))
		throw new ToolError("Service name must be 1-48 letters, numbers, dots, underscores, or hyphens");
	const ready = params.ready;
	if (ready?.port !== undefined && (!Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65_535))
		throw new ToolError("ready.port must be an integer from 1 to 65535");
	if (ready && !ready.log && ready.port === undefined) throw new ToolError("ready requires log or port");
	if (ready?.log) {
		try {
			new RegExp(ready.log, "u");
		} catch (error) {
			throw new ToolError(`Invalid readiness regex: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const shell = session.settings.getShellConfig();
	const spec: DaemonSpec = {
		name: params.name,
		application: shell.shell,
		args: [...shell.args, `${shell.prefix ? `${shell.prefix} ` : ""}${params.command}`],
		env: { ...shell.env, ...params.env },
		cwd: serviceDirectory(params.cwd, session.cwd),
		pty: params.pty ?? true,
		ready: ready
			? {
					log: ready.log,
					port: ready.port,
					host: ready.host,
					timeoutMs: Math.round(Math.max(0.05, Math.min(3_600, ready.timeout ?? 30)) * 1_000),
				}
			: undefined,
		restart: "no",
		persist: false,
		detached: false,
	};
	// The ready wait's time is counted from the start of the launch, on
	// monotonic clocks: the broker says how long ago it began to launch the
	// process (`launchedMsAgo`), and the time since its answer is added here.
	// The broker's `startedAt` is a wall-clock time, which a step of the clock
	// would move. A broker that does not say (a released one) gets the time
	// since `startedAt`, bounded by the time since the request: without a step
	// that is the launch count; a forward step counts at most from the
	// request, and a backward one adds at most the time from the request to
	// the answer.
	const requestedAt = performance.now();
	const result = await request(
		session,
		{
			op: "start",
			spec,
			owner: serviceOwner(session) ?? undefined,
			replace: true,
			awaitReady: readyInterrupt === undefined,
		},
		signal,
	);
	const answeredAt = performance.now();
	if (result.op !== "start") throw new Error("Unexpected daemon start response");
	const launched = result.daemon;
	// A legacy broker ignores `awaitReady` and already waited: its result is
	// ready, terminal, or timed out, so the wait phase is skipped.
	if (
		!readyInterrupt ||
		!spec.ready ||
		result.readyTimedOut ||
		launched.readyAt !== undefined ||
		TERMINAL_STATES[launched.state]
	)
		return { daemon: launched, readyTimedOut: result.readyTimedOut, readyInterrupted: false };
	const sinceLaunch =
		result.launchedMsAgo === undefined
			? Math.min(Math.max(0, Date.now() - launched.startedAt), performance.now() - requestedAt)
			: result.launchedMsAgo + (performance.now() - answeredAt);
	const timeoutMs = Math.max(0, spec.ready.timeoutMs - sinceLaunch);
	try {
		const waited = await request(
			session,
			// Bound to the launch this start reported: a generation retired since is never reported ready, and a
			// record replaced since counts its own generations, so the daemon's own id goes with the number.
			{ op: "wait", name: params.name, for: "ready", timeoutMs, generation: result.generation, id: launched.id },
			signal ? AbortSignal.any([signal, readyInterrupt]) : readyInterrupt,
		);
		if (waited.op !== "wait") throw new Error("Unexpected daemon wait response");
		// A pre-ready exit is reported by its terminal state, not as a timeout.
		return {
			daemon: waited.daemon,
			readyTimedOut: waited.timedOut && !TERMINAL_STATES[waited.daemon.state],
			readyInterrupted: false,
		};
	} catch (error) {
		if (readyInterrupt.aborted && !signal?.aborted)
			return { daemon: launched, readyTimedOut: false, readyInterrupted: true };
		throw error;
	}
}

export async function sendService(
	session: ToolSession,
	name: string,
	content: string,
	signal?: AbortSignal,
): Promise<DaemonSnapshot> {
	const data = /[\r\n]$/.test(content) ? content : `${content}\r`;
	const result = await request(session, { op: "send", name, data }, signal);
	if (result.op !== "send") throw new Error("Unexpected daemon send response");
	return result.daemon;
}

/**
 * Follows a lifecycle operation of this session's own service to its end, and takes its result into what this
 * session knows about its services. A stop the broker was asked for publishes no completion — the asker is told
 * the outcome — so a stop whose asker stopped watching would otherwise leave this session counting a service
 * whose name the broker freed long before. One follow per operation; the session's dispose ends them.
 */
function followUnfinished(session: ToolSession, operationId: string): void {
	const state = serviceState(session);
	if (state.following.has(operationId)) return;
	const controller = new AbortController();
	state.following.set(operationId, controller);
	void (async () => {
		try {
			while (!controller.signal.aborted) {
				try {
					// A read of the operation carries its result, which `request` tracks like any other.
					await request(session, { op: "status", operationId }, controller.signal);
					for (const listener of state.listeners) listener();
					return;
				} catch (error) {
					// Still running: read it again shortly. Anything else — a broker that never answered, an
					// operation this broker no longer holds — is left for the next listing to correct.
					if (!(error instanceof DaemonOperationPendingError)) return;
				}
				await Bun.sleep(DAEMON_STATUS_POLL_MS);
			}
		} finally {
			state.following.delete(operationId);
		}
	})();
}

/**
 * What a caller is told when the broker is still running the operation it asked for, or answered nothing at all.
 * Neither is a failure of the service: the operation goes on, and the name stays the broker's until the generation
 * it retires is confirmed gone, so the reply names the phase it reached rather than claiming an outcome.
 */
function serviceOperationUnfinished(session: ToolSession, name: string, error: unknown): never {
	if (error instanceof DaemonOperationPendingError) {
		followUnfinished(session, error.operationId);
		throw new ToolError(
			`Service ${name} is still ${error.phase}; the broker keeps the name until its process is gone (operation ${error.operationId}).`,
		);
	}
	if (error instanceof DaemonBrokerUnresponsiveError) {
		throw new ToolError(
			`The service broker did not answer, so the outcome is unknown (request ${error.requestId}). Read \`omp ps\` for the service's state.`,
		);
	}
	throw error;
}

export async function stopService(session: ToolSession, name: string, signal?: AbortSignal): Promise<DaemonSnapshot> {
	const result = await request(session, { op: "stop", name, timeoutMs: 5_000 }, signal).catch(error =>
		serviceOperationUnfinished(session, name, error),
	);
	if (result.op !== "stop") throw new Error("Unexpected daemon stop response");
	return result.daemon;
}

export async function modeService(
	session: ToolSession,
	name: string,
	mode: "persist" | "session" | "detached",
	signal?: AbortSignal,
): Promise<DaemonSnapshot> {
	// The broker detaches a service by relaunching it, which would start the
	// shared Chrome on an unprepared profile and reopen its previous pages.
	if (mode === "detached" && isSharedBrowserDaemonName(name))
		throw new Error(`${name} is omp's project-shared browser and cannot be detached`);
	const result = await request(session, { op: "mode", name, mode }, signal).catch(error =>
		serviceOperationUnfinished(session, name, error),
	);
	if (result.op !== "mode") throw new Error("Unexpected daemon mode response");
	return result.daemon;
}

export function serviceStatus(daemon: DaemonSnapshot): string {
	const age = formatDuration(Math.max(0, (daemon.exitedAt ?? Date.now()) - daemon.startedAt));
	return `${daemon.name} [service] — ${daemon.state} — up ${age}${daemon.pid === undefined ? "" : ` — pid ${daemon.pid}`}${daemon.persist ? " — persistent" : ""}${daemon.detached ? " — detached" : ""}`;
}
