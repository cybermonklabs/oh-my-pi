/**
 * Shared automation Chromium owned by the per-project daemon broker.
 *
 * Instead of every omp process launching (and sometimes orphaning) a private
 * Chromium, the headless browser kind attaches to one broker-supervised Chrome
 * per project directory — sessions and subagents each open their own tabs in
 * it. Each attached consumer holds a connection-owned lease; the broker stops
 * Chrome shortly after the last lease is released. Concurrent acquisitions
 * across processes converge on a single launch instead of a launch storm.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { acquireFileLock, type FileLockHandle, logger, withTimeout } from "@oh-my-pi/pi-utils";
import { type DaemonBrokerClient, daemonClientForProject, DaemonBrokerRejectedError } from "../../launch/client";
import { describeDaemon } from "../../launch/ensure";
import { daemonRuntimeDir } from "../../launch/paths";
import type { DaemonSnapshot } from "@oh-my-pi/pi-tui/tools/daemon";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import type { DaemonLeasePolicy, DaemonOpenRequest } from "../../launch/protocol";
import { throwIfAborted } from "../tool-errors";
import { answerCdp, CDP_ANSWER_WINDOW_MS } from "./attach";
import {
	discardOwnedProfileSessions,
	resolveSharedBrowserLaunchSpec,
	type SharedBrowserLaunchSpec,
	seedOwnedProfilePreferences,
} from "./launch";
import type { SharedTargetScope } from "./orphan-registry";
import { UnitLease } from "./unit-lease";

/** Chrome prints this on stderr once the CDP listener is up; the broker's ready probe captures the line. */
const READY_LOG_PATTERN = String.raw`DevTools listening on ws://\S+`;
const READY_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;
/** describe→open rounds before giving up; bounds launch-generation races and wedged-Chrome replacement. */
const ENSURE_ATTEMPTS = 3;
/** Only the broker stops Chrome after the last consumer lease and any reconnect grace expire. */
const SHARED_BROWSER_POLICY: DaemonLeasePolicy = { hold: "leases", idleMs: 3_000, onIdle: "stop" };
/**
 * Longest one client holds the profile claim through a cold start: the
 * broker's ready wait plus the endpoint probe and IPC slack. A waiter that
 * gives up after this may still adopt a running browser, but never starts one.
 */
const PROFILE_CLAIM_WAIT_MS = READY_TIMEOUT_MS + 15_000;
const PROFILE_CLAIM_RETRY_MS = 100;
/** Grace `restartSharedBrowser` gives Chrome to exit before the broker kills it; matches `omp ps stop`. */
const RESTART_STOP_TIMEOUT_MS = 5_000;
/**
 * Window in which a reachability check waits for the endpoint to answer
 * ({@link answerCdp}): every probe it sends stays open for the whole window,
 * so an answer at any point before the decision keeps the browser. Twelve
 * seconds without an answer to `/json/version` means no session can drive
 * the browser either.
 */
const DECISION_WINDOW_MS = 12_000;
/**
 * Time a reachability check keeps back, after its decision window, for the
 * one probe bound {@link answerCdp} adds after a stall of this process, the
 * confirming describe and the broker stop with its
 * {@link RESTART_STOP_TIMEOUT_MS} grace. A check that cannot fit a whole
 * window and this reserve in what is left of its budget decides nothing.
 */
const STOP_RESERVE_MS = PROBE_TIMEOUT_MS + RESTART_STOP_TIMEOUT_MS + 3_000;
/**
 * Hard bound on one post-cleanup reachability check: the first describe, the
 * decision window and {@link STOP_RESERVE_MS}, with room for a slow first
 * describe. Also the guarantee behind the single-flight entry: whatever stalls
 * underneath, the check settles and the entry clears.
 */
const HEALTH_CHECK_BUDGET_MS = 30_000;

/** Broker-owned browser endpoint one omp process can attach to. */
export interface SharedBrowserEndpoint {
	wsEndpoint: string;
	daemonName: string;
	/** Canonical project directory owning the broker (used to address later stop requests). */
	projectDir: string;
	/** Owned by the endpoint until attach transfers it to a browser handle. */
	lease: UnitLease;
}

/** Stable broker daemon name for the shared automation browser. */
export function sharedBrowserDaemonName(headless: boolean): string {
	return headless ? "omp.browser.headless" : "omp.browser.headed";
}

/** True for the broker daemon names of the project-shared browsers. */
export function isSharedBrowserDaemonName(name: string): boolean {
	return name === sharedBrowserDaemonName(true) || name === sharedBrowserDaemonName(false);
}

/**
 * Stable profile under the broker's runtime dir: reused across launches, and
 * never contended by pre-daemon Chromiums that used throwaway temp profiles.
 */
function sharedBrowserProfileDir(projectDir: string, name: string): string {
	return path.join(daemonRuntimeDir(projectDir), `${name}.profile`);
}

function wsEndpointOf(snapshot: DaemonSnapshot | undefined): string | undefined {
	return snapshot?.readyMatch?.match(/ws:\/\/\S+/)?.[0];
}

/** What {@link probeEndpoint} learned of a shared browser's CDP endpoint. */
export type EndpointPresence = "answered" | "negative" | "absent" | "unanswered";

/**
 * Whether the ws endpoint's host answers /json/version: `answered` on a 2xx
 * within `windowMs` ({@link answerCdp}), `negative` on any other answer (a
 * non-2xx status, or bytes that are not HTTP), `absent` when nothing listens
 * (refused, or a malformed endpoint), `unanswered` when a probe reached it and
 * nothing answered within the window, which shows neither a live nor a dead
 * browser. With `until: "ok"` every probe stays open until a 2xx or the window's
 * end, so a negative answer never closes a probe that may still answer.
 * Throws when `signal` aborts, and when no probe reached the endpoint.
 */
async function probeEndpoint(
	wsEndpoint: string,
	opts: { windowMs?: number; signal?: AbortSignal; until?: "ok" } = {},
): Promise<EndpointPresence> {
	let host: string;
	try {
		host = new URL(wsEndpoint).host;
	} catch {
		return "absent";
	}
	const answer = await answerCdp(`http://${host}/json/version`, {
		probeTimeoutMs: PROBE_TIMEOUT_MS,
		readBody: false,
		windowMs: opts.windowMs,
		signal: opts.signal,
		until: opts.until,
	});
	if (answer.kind !== "response") return answer.kind;
	return answer.response.status >= 200 && answer.response.status < 300 ? "answered" : "negative";
}

/**
 * Ensure the project-shared automation Chromium is running and reachable,
 * launching it under the daemon broker when needed. Idempotent across
 * processes: each describe→open round runs under a cross-process claim on the
 * profile, so racing clients converge on one launch. If the described launch
 * changes before open, the next bounded round describes it again. Returns null
 * when Chromium cannot be resolved or the profile cannot safely be started.
 * Throws a ToolError when the running browser's endpoint answers nothing
 * within the answer window: that browser is busy or stuck, not gone, so it is
 * left running and no other round is tried.
 * A broker that does not support leased open is a visible error; a CLI host
 * never falls back to a lease-less browser.
 *
 * Per-open process flags are intentionally absent: a running shared Chromium
 * cannot be relaunched for one tab. `allow_file_access` is rejected before this
 * boundary; invalid-certificate handling remains page-scoped through CDP.
 */
export async function ensureSharedBrowser(opts: {
	projectDir: string;
	headless: boolean;
	viewport?: { width: number; height: number };
	signal?: AbortSignal;
}): Promise<SharedBrowserEndpoint | null> {
	const client = await daemonClientForProject(opts.projectDir);
	const name = sharedBrowserDaemonName(opts.headless);
	const userDataDir = sharedBrowserProfileDir(client.projectDir, name);
	const launch = await resolveSharedBrowserLaunchSpec({
		headless: opts.headless,
		userDataDir,
		viewport: opts.viewport,
	});
	if (!launch) return null;
	await fs.mkdir(userDataDir, { recursive: true });
	for (let attempt = 0; attempt < ENSURE_ATTEMPTS; attempt++) {
		throwIfAborted(opts.signal);
		// Chromium reads Preferences only at startup and rewrites them from
		// memory, so only the client that launches it may write them, and only
		// before the launch. The claim makes adopt-or-start one decision per
		// profile: a racing client describes after the winner's open settled
		// and adopts it without writing over the live profile's Preferences.
		// Only a claim holder starts Chrome, so every launch runs on a
		// prepared profile.
		const claim = await claimProfile(userDataDir, opts.signal);
		try {
			const endpoint = await adoptOrStart(client, name, launch, userDataDir, claim !== null, opts.signal);
			if (endpoint === "unanswered") {
				throw new ToolError(
					`The shared browser ${name} is running but its DevTools endpoint did not answer within ${CDP_ANSWER_WINDOW_MS / 1000}s: it is busy or stuck. It was left running; retry once it answers, or stop it with \`omp ps\`.`,
				);
			}
			if (endpoint) return endpoint;
		} finally {
			claim?.release();
		}
	}
	return null;
}

/** Claim the shared profile; null when another client held it past the wait. */
async function claimProfile(userDataDir: string, signal?: AbortSignal): Promise<FileLockHandle | null> {
	try {
		return await acquireFileLock(userDataDir, {
			retries: Math.ceil(PROFILE_CLAIM_WAIT_MS / PROFILE_CLAIM_RETRY_MS),
			retryDelayMs: PROFILE_CLAIM_RETRY_MS,
			signal,
		});
	} catch (error) {
		throwIfAborted(signal);
		logger.warn("Shared browser profile stayed claimed", {
			userDataDir,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/**
 * Restart a project-shared browser for `omp ps`. The broker's own restart
 * relaunches the persisted spec on the same profile, where Chromium would
 * reopen every page the stopped process had open. This holds the profile
 * claim throughout, so no other client starts Chrome in between, stops the
 * daemon, prepares the profile as for a cold start once the stop is
 * confirmed, and only then asks the broker to relaunch.
 */
export async function restartSharedBrowser(
	client: DaemonBrokerClient,
	name: string,
	signal?: AbortSignal,
): Promise<DaemonSnapshot> {
	const userDataDir = sharedBrowserProfileDir(client.projectDir, name);
	const claim = await claimProfile(userDataDir, signal);
	if (!claim) throw new Error(`${name} is being started by another omp process; try again shortly`);
	try {
		const stopped = await client.request({ op: "stop", name, timeoutMs: RESTART_STOP_TIMEOUT_MS }, signal);
		if (stopped.op !== "stop") throw new Error(`Unexpected broker response ${stopped.op}`);
		if (stopped.daemon.state !== "exited" && stopped.daemon.state !== "failed") {
			throw new Error(`${name} is still ${stopped.daemon.state} after the stop; it was not restarted`);
		}
		await seedOwnedProfilePreferences(userDataDir);
		await discardOwnedProfileSessions(userDataDir);
		const restarted = await client.request({ op: "restart", name }, signal);
		if (restarted.op !== "restart") throw new Error(`Unexpected broker response ${restarted.op}`);
		return restarted.daemon;
	} finally {
		claim.release();
	}
}

/**
 * One describe→adopt-or-start round. Starts Chrome only when this round holds
 * the profile claim and the broker established that no live daemon owns the
 * profile, after preparing it (seeding Preferences, discarding the previous
 * Chrome's session-restore state); adopting an existing browser never writes
 * the profile.
 * Resolves undefined when the caller should run another round, and
 * `unanswered` when the browser's endpoint answered nothing within the window.
 */
async function adoptOrStart(
	client: DaemonBrokerClient,
	name: string,
	launch: SharedBrowserLaunchSpec,
	userDataDir: string,
	claimed: boolean,
	signal?: AbortSignal,
): Promise<SharedBrowserEndpoint | "unanswered" | undefined> {
	const described = await describeDaemon(client, name, "Shared browser", signal);
	// An unanswered describe proves nothing about who is writing to this profile.
	if (described.status === "unknown") return undefined;
	const existing = described.status === "found" ? described.daemon : undefined;
	const live = existing && existing.state !== "exited" && existing.state !== "failed";
	if (existing?.state === "stopping") {
		await stopBrowserGeneration(client, existing, signal);
		return undefined;
	}
	if (!live) {
		// Only the claim holder prepares a profile, and only before Chrome starts.
		if (!claimed) return undefined;
		await seedOwnedProfilePreferences(userDataDir);
		await discardOwnedProfileSessions(userDataDir);
	}
	const request: DaemonOpenRequest = {
		spec: {
			name,
			application: launch.executablePath,
			args: launch.args,
			env: {},
			cwd: client.projectDir,
			pty: false,
			ready: { log: READY_LOG_PATTERN, timeoutMs: READY_TIMEOUT_MS },
			restart: "no",
			persist: false,
			detached: false,
		},
		policy: SHARED_BROWSER_POLICY,
		// Adoption must not start an unprepared replacement if the described Chrome exits meanwhile.
		id: live ? existing.id : undefined,
		startedAt: live ? existing.startedAt : undefined,
	};
	let lease: UnitLease;
	try {
		const opened = await client.request({ op: "open", ...request }, signal);
		if (opened.op !== "open") throw new ToolError(`Shared browser received unexpected broker response ${opened.op}`);
		lease = new UnitLease(client, request, opened);
	} catch (error) {
		throwIfAborted(signal);
		if (error instanceof ToolError) throw error;
		if (error instanceof DaemonBrokerRejectedError && error.message.startsWith("Unknown daemon operation:")) {
			throw new ToolError(`Shared browser daemon refused a leased open: ${error.message}`);
		}
		logger.debug("Shared browser open did not settle", {
			name,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
	let transferred = false;
	let presence: EndpointPresence = "absent";
	try {
		const wsEndpoint = wsEndpointOf(lease.daemon);
		if (wsEndpoint) presence = await probeEndpoint(wsEndpoint, { signal });
		if (wsEndpoint && presence === "answered") {
			transferred = true;
			return { wsEndpoint, daemonName: name, projectDir: client.projectDir, lease };
		}
	} finally {
		// The open's abort also ends the wait for the broker's release reply: an aborted open returns at once.
		if (!transferred) await lease.release(signal);
	}
	// A Chrome that answered nothing within the window may be busy, not gone, and other sessions may be driving it:
	// leave it running, and tell the caller.
	if (presence === "unanswered") return "unanswered";
	await stopBrowserGeneration(client, lease.daemon, signal, lease.generation);
	return undefined;
}

/** Stop only the launch whose endpoint failed; a newer launch remains untouched. */
async function stopBrowserGeneration(
	client: DaemonBrokerClient,
	daemon: DaemonSnapshot,
	signal?: AbortSignal,
	generation?: number,
): Promise<DaemonSnapshot | undefined> {
	try {
		const stopped = await client.request(
			{
				op: "stop",
				name: daemon.name,
				id: daemon.id,
				startedAt: daemon.startedAt,
				generation,
				timeoutMs: RESTART_STOP_TIMEOUT_MS,
			},
			signal,
		);
		return stopped.op === "stop" ? stopped.daemon : undefined;
	} catch (error) {
		throwIfAborted(signal);
		logger.debug("Shared browser generation stop failed", {
			name: daemon.name,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/** Seams for {@link stopSharedBrowserIfUnreachable}; the defaults hit the real broker and CDP probe. */
export interface SharedBrowserHealthDeps {
	client?: DaemonBrokerClient;
	probe?: (wsEndpoint: string, windowMs: number, signal?: AbortSignal) => Promise<EndpointPresence>;
	signal?: AbortSignal;
	/** Override the decision window ({@link DECISION_WINDOW_MS}); only for tests. */
	decisionWindowMs?: number;
}

/** In-flight checks per broker daemon, so the tabs of one failed sweep share one stop round. */
const reachabilityChecks = new Map<string, Promise<boolean>>();

/**
 * Stop the project-shared browser when its CDP endpoint has stopped answering.
 *
 * `ensureSharedBrowser` checks reachability only while attaching. A Chromium
 * that wedges after attach can stay alive while consumers retain leases, even
 * when their target closes time out. Cleanup failures re-run the same decision
 * off the acquire path: stop the daemon, so the next attach launches a fresh
 * Chromium and the leaked targets die with the old one.
 *
 * The liveness probe gates the stop — in one 12 s decision window with every
 * probe kept open until a 2xx or the window's end, only two readings count
 * against the browser: nothing listens (two refusals, with no reached probe
 * still open) or nothing answered at all. Any answer, even a non-2xx one,
 * leaves it, because a slow answer on a loaded machine is not a wedge and
 * stopping the shared browser costs every session in the project its tabs.
 * The check decides only when the whole window and the stop's
 * {@link STOP_RESERVE_MS} still fit its budget, and the daemon is re-described
 * before the stop, so a browser another session replaced meanwhile is never
 * stopped under its name. A daemon that has not become ready is left to the
 * acquire path, which owns that race. Concurrent failed closes share one check.
 * Best-effort: never throws, and returns true only when the broker confirmed the stop.
 */
export function stopSharedBrowserIfUnreachable(
	scope: SharedTargetScope,
	deps: SharedBrowserHealthDeps = {},
): Promise<boolean> {
	const key = `${scope.projectDir}\u0000${scope.daemonName}`;
	const inFlight = reachabilityChecks.get(key);
	if (inFlight) return inFlight;
	// The body bounds every phase it can see. This outer race is what guarantees
	// the check — and therefore its single-flight entry — settles on schedule
	// even when an await underneath cannot be bounded from here (a broker socket
	// connect, a TCP connect that never opens).
	const run = withTimeout(
		checkSharedBrowserReachable(scope, deps),
		HEALTH_CHECK_BUDGET_MS,
		"Shared browser reachability check exceeded its budget",
	).catch(() => false);
	reachabilityChecks.set(key, run);
	void run.finally(() => {
		if (reachabilityChecks.get(key) === run) reachabilityChecks.delete(key);
	});
	return run;
}

/** True when a re-describe still names the daemon instance whose endpoint failed the probes. */
function isSameDaemonInstance(before: DaemonSnapshot, after: DaemonSnapshot | undefined): boolean {
	if (!after || after.state === "exited" || after.state === "failed") return false;
	return (
		after.id === before.id && after.startedAt === before.startedAt && wsEndpointOf(after) === wsEndpointOf(before)
	);
}

/** One reachability round. Resolves false for every non-destructive outcome; never rejects. */
async function checkSharedBrowserReachable(scope: SharedTargetScope, deps: SharedBrowserHealthDeps): Promise<boolean> {
	const signal = deps.signal ?? AbortSignal.timeout(HEALTH_CHECK_BUDGET_MS);
	const deadlineAt = Date.now() + HEALTH_CHECK_BUDGET_MS;
	try {
		const client = deps.client ?? (await daemonClientForProject(scope.projectDir));
		const described = await client.request({ op: "describe", name: scope.daemonName }, signal);
		const existing = described.op === "describe" ? described.daemon : undefined;
		if (!existing || existing.state === "exited" || existing.state === "failed") return false;
		const wsEndpoint = wsEndpointOf(existing);
		// No endpoint stamped yet: still starting (or never became ready). The
		// acquire path owns that state; stopping here would race a cross-process
		// start that is about to succeed.
		if (!wsEndpoint) return false;
		const probe =
			deps.probe ??
			((endpoint: string, windowMs: number, probeSignal?: AbortSignal) =>
				probeEndpoint(endpoint, { windowMs, signal: probeSignal, until: "ok" }));
		// The whole window and the time the stop needs must fit what is left of the budget; otherwise a stop could go
		// out that the budget cannot confirm, and the caller would keep the dead browser's targets.
		const windowMs = deps.decisionWindowMs ?? DECISION_WINDOW_MS;
		if (deadlineAt - Date.now() - STOP_RESERVE_MS < windowMs) {
			logger.debug("Shared browser reachability check had no room for a whole window", { daemon: scope.daemonName });
			return false;
		}
		// The window runs on answerCdp's clock, so a test can move it; the budget above is wall time.
		const presence = await probe(wsEndpoint, windowMs, signal);
		if (presence !== "absent" && presence !== "unanswered") return false;
		// Re-describe, then fence the broker-side stop: a replacement between
		// this answer and the stop must not lose another session's browser.
		const confirmation = await client.request({ op: "describe", name: scope.daemonName }, signal);
		const confirmed = confirmation.op === "describe" ? confirmation.daemon : undefined;
		if (!isSameDaemonInstance(existing, confirmed)) return false;
		const stopped = await stopBrowserGeneration(
			client,
			existing,
			signal,
			described.op === "describe" ? described.generation : undefined,
		);
		// The helper absorbs a rejected or unanswered stop, so only a terminal
		// snapshot proves the daemon actually ended. Reporting a stop that never
		// happened would let the caller forget targets that are still open —
		// exactly the leak this check exists to prevent.
		if (stopped?.state !== "exited" && stopped?.state !== "failed") {
			logger.debug("Shared browser stop was not confirmed", { daemon: scope.daemonName, state: stopped?.state });
			return false;
		}
		logger.warn("Stopped the project-shared browser after a cleanup failure", {
			daemon: scope.daemonName,
			projectDir: scope.projectDir,
			reason: "its CDP endpoint stopped answering",
		});
		return true;
	} catch (error) {
		logger.debug("Shared browser reachability check failed", {
			daemon: scope.daemonName,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}
