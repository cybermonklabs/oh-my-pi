/**
 * Broker-owned browser relay daemon.
 *
 * The MV3 extension can only dial OUT (service workers cannot listen on
 * sockets), so a native process must own the relay port. Instead of making
 * the user run `omp browser-relay` by hand, the relay kind lazily starts one
 * under a profile-independent, machine-global daemon broker. Every relay
 * consumer holds a connection to that broker, so one project exiting cannot
 * tear down the fixed-port singleton while another project still uses it.
 *
 * A manually started relay may already own the port. Consumers still acquire
 * the global broker lease before probing, then adopt that external server
 * without attempting another bind.
 */
import type { DaemonSnapshot } from "@oh-my-pi/pi-tui/tools/daemon";
import { logger } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { type DaemonBrokerClient, daemonClientForGlobal } from "../../../launch/client";
import { stopQuietly, waitReady } from "../../../launch/ensure";
import { ompDaemonSpecEnv, resolveWorkerSpawnCmd, type WorkerSpawnCommand } from "../../../subprocess/worker-client";
import { throwIfAborted } from "../../tool-errors";
import { answerCdp } from "../attach";
import { DEFAULT_RELAY_URL } from "./kind";
import { relayCdpClientsOf, relayVersionOf } from "./probe";
import { isOlderOmpVersion } from "./protocol";

const DEFAULT_RELAY_PORT = new URL(DEFAULT_RELAY_URL).port;

/** Broker daemon name for the relay on `port`; one per port, so relays on different ports never replace each other. */
function relayDaemonName(port: string): string {
	return port === DEFAULT_RELAY_PORT ? "omp.browser.relay" : `omp.browser.relay.${port}`;
}

function relayPort(cdpUrl: string): string | null {
	try {
		return String(new URL(cdpUrl).port || 80);
	} catch {
		return null;
	}
}

const RELAY_BROKER_SCOPE = "browser-relay";
/** Matches the serve banner (`omp browser relay listening on http://…`). */
const READY_LOG_PATTERN = String.raw`browser relay listening on http://\S+`;
const READY_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 1_500;
/** probe→describe→start rounds; bounds cross-process races and wedged-relay replacement. */
const ENSURE_ATTEMPTS = 3;

/**
 * Whether a relay HTTP server answers /json/version at `cdpUrl`: `serving` on
 * 200 (extension connected) or 503 (waiting for it); `absent` when nothing, or
 * something that is not a relay, answers; `unanswered` when something may hold
 * the endpoint but no probe was answered within the {@link answerCdp} window,
 * which shows neither that a relay serves nor that the port is free.
 */
export async function probeRelayServer(
	cdpUrl: string,
	signal?: AbortSignal,
): Promise<"serving" | "absent" | "unanswered"> {
	const answer = await answerCdp(`${cdpUrl}/json/version`, {
		probeTimeoutMs: PROBE_TIMEOUT_MS,
		readBody: false,
		signal,
	});
	if (answer.kind !== "response") return answer.kind;
	const { status } = answer.response;
	return status === 503 || (status >= 200 && status < 300) ? "serving" : "absent";
}

/** Auto-start is only safe for endpoints this machine can own. */
export function isLoopbackRelayUrl(cdpUrl: string): boolean {
	try {
		const { hostname } = new URL(cdpUrl);
		return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
	} catch {
		return false;
	}
}

/**
 * Ensure a relay server answers at `cdpUrl`, starting the broker-owned daemon
 * when nothing is serving. Returns true once the HTTP endpoint responds — the
 * extension handshake (503 → 200) is the caller's wait. False when the relay
 * could not be started (broker unavailable or start rounds exhausted), or when
 * something the broker does not run holds the port and answered no probe: a
 * start there would only lose the bind.
 */
export async function ensureRelayDaemon(opts: { cdpUrl: string; signal?: AbortSignal }): Promise<boolean> {
	const port = relayPort(opts.cdpUrl);
	if (port === null) return false;
	const name = relayDaemonName(port);
	// Open the lazy client before probing. Merely caching SocketDaemonClient
	// would not create the broker connection (and therefore would hold no lease).
	const client = await daemonClientForGlobal(RELAY_BROKER_SCOPE);
	throwIfAborted(opts.signal);
	await client.request({ op: "ping" }, opts.signal);
	let spawn: WorkerSpawnCommand | undefined;
	for (let attempt = 0; attempt < ENSURE_ATTEMPTS; attempt++) {
		throwIfAborted(opts.signal);
		// The broker launch this round's probe can judge: one that was already ready when the probe began.
		const before = await describeLaunch(client, name, opts.signal);
		// A manual serve or concurrent global-broker start may have won the
		// port since the last round; adopt it instead of fighting the bind.
		const presence = await probeRelayServer(opts.cdpUrl, opts.signal);
		if (presence === "serving") return true;
		const current = await describeLaunch(client, name, opts.signal);
		if (current && isLiveRelay(current.daemon)) {
			const probed =
				before !== undefined &&
				isLiveRelay(before.daemon) &&
				before.daemon.readyAt !== undefined &&
				isSameLaunch(before, current);
			if (!probed) {
				// Not ready when probed, or launched again during the probe (a replacement, or `omp ps restart`,
				// which keeps the record's id): the probe said nothing about this launch. Wait for its ready line
				// and probe it in the next round.
				if (current.daemon.readyAt === undefined) await waitReady(client, name, "Browser relay", opts.signal);
				continue;
			}
			// A refusal from a ready relay may be a listener still being set up: one more look before replacing it.
			if (presence === "absent" && (await probeRelayServer(opts.cdpUrl, opts.signal)) === "serving") return true;
			// This ready launch served nothing (refused twice, or answered nothing for a whole window): replace
			// it, and only it; the broker refuses the stop if the record was launched again since.
			await stopQuietly(client, name, "Browser relay", opts.signal, launchFence(current));
			continue;
		}
		if (presence === "unanswered") {
			// The broker's relay was live when the probe began and has ended since: the silence may have been its.
			if (before && isLiveRelay(before.daemon)) continue;
			return false;
		}
		spawn ??= resolveWorkerSpawnCmd("browser-relay");
		try {
			const started = await client.request(
				{
					op: "start",
					spec: {
						name,
						application: spawn.cmd[0]!,
						args: [...spawn.cmd.slice(1), "--port", port],
						env: ompDaemonSpecEnv({}),
						cwd: spawn.cwd ?? client.projectDir,
						pty: false,
						ready: { log: READY_LOG_PATTERN, timeoutMs: READY_TIMEOUT_MS },
						restart: "no",
						persist: false,
						detached: false,
					},
				},
				opts.signal,
			);
			if (started.op !== "start") continue;
			if ((await probeRelayServer(opts.cdpUrl, opts.signal)) === "serving") return true;
			// One refusal decides here: the start returned after the relay's ready line, which it prints only once
			// it has bound the port, so nothing listening now means this launch is not serving. Stop this launch only.
			await stopQuietly(client, name, "Browser relay", opts.signal, {
				id: started.daemon.id,
				startedAt: started.daemon.startedAt,
			});
		} catch (error) {
			throwIfAborted(opts.signal);
			// Lost a cross-process start race; the next round adopts the winner.
			logger.debug("Browser relay start contention", {
				name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return false;
}

function isLiveRelay(snapshot: DaemonSnapshot | undefined): snapshot is DaemonSnapshot {
	return snapshot !== undefined && snapshot.state !== "exited" && snapshot.state !== "failed";
}

/** One launch of the relay's broker record: the record keeps its id across launches; `generation` counts them. */
interface RelayLaunch {
	daemon: DaemonSnapshot;
	generation?: number;
}

/** The broker's record for `name` with its launch generation; undefined when the broker could not describe it. */
async function describeLaunch(
	client: DaemonBrokerClient,
	name: string,
	signal: AbortSignal | undefined,
): Promise<RelayLaunch | undefined> {
	try {
		const described = await client.request({ op: "describe", name }, signal);
		return described.op === "describe" ? { daemon: described.daemon, generation: described.generation } : undefined;
	} catch (error) {
		throwIfAborted(signal);
		logger.debug("Browser relay describe failed", {
			name,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

function isSameLaunch(a: RelayLaunch, b: RelayLaunch): boolean {
	return a.daemon.id === b.daemon.id && a.daemon.startedAt === b.daemon.startedAt && a.generation === b.generation;
}

/** A stop the broker carries out only while this launch is still the record's current one. */
function launchFence(launch: RelayLaunch): { id: string; startedAt?: number; generation?: number } {
	return { id: launch.daemon.id, startedAt: launch.daemon.startedAt, generation: launch.generation };
}

/**
 * Replace the broker-owned relay at `cdpUrl` with one from this OMP version
 * when it comes from an older one; with `idleOnly`, only while it reports no
 * CDP client connected. True once the old relay has stopped (the caller's wait
 * reports whether the new one serves) or another process already replaced it
 * or stopped it to replace it. False when a relay the broker does not run
 * serves there (a manually started relay is left alone), the relay comes from
 * a newer OMP (a concurrently running newer omp owns it), an `idleOnly` relay
 * has a client or does not report its clients, the old relay did not stop, or
 * the relay answered no probe within the answer window: what it is stays
 * unknown, so nothing is stopped or started over it.
 */
export async function restartRelayDaemon(opts: {
	cdpUrl: string;
	signal?: AbortSignal;
	idleOnly?: boolean;
}): Promise<boolean> {
	const port = relayPort(opts.cdpUrl);
	if (port === null) return false;
	const name = relayDaemonName(port);
	const client = await daemonClientForGlobal(RELAY_BROKER_SCOPE);
	const described = await describeLaunch(client, name, opts.signal);
	const existing = described?.daemon;
	if (!existing || existing.state === "exited" || existing.state === "failed") {
		// Another omp may have stopped the old relay and not yet registered its
		// replacement; start or adopt it unless a relay the broker does not run serves.
		const presence = await probeRelayServer(opts.cdpUrl, opts.signal);
		if (presence === "unanswered") return false;
		if (presence === "serving") {
			const status = await relayStatusAt(opts.cdpUrl, opts.signal);
			return status !== null && status !== "unanswered" && status.version === VERSION;
		}
		// Returns true even if the start fails: the caller's next wait then reports
		// the relay unreachable, which is accurate, rather than out of date.
		await ensureRelayDaemon(opts);
		return true;
	}
	// Another omp of this version may have replaced it since the caller's probe,
	// possibly with a relay that has not printed its ready line yet.
	if (existing.readyAt === undefined) await waitReady(client, name, "Browser relay", opts.signal);
	// The launch the status read below judges; a stop fenced to it is refused if the record is launched again.
	const judged = (await describeLaunch(client, name, opts.signal)) ?? {
		daemon: existing,
		generation: described?.generation,
	};
	const status = await relayStatusAt(opts.cdpUrl, opts.signal);
	if (status === "unanswered") return false;
	if (status?.version === VERSION) return true;
	// A newer omp running alongside this one owns a newer relay; replacing it
	// would only make the two versions take turns killing each other's relay.
	if (status !== null && !isOlderOmpVersion(status.version, VERSION)) return false;
	// The last read before the stop: a client that connected since the caller's
	// probe keeps the relay. One connecting during the stop request itself loses
	// its connection, as on any relay restart.
	if (opts.idleOnly && status?.cdpClients !== 0) return false;
	// Stops only the launch judged outdated, not one another omp (or `omp ps restart`) started since.
	const stopped = await stopQuietly(client, name, "Browser relay", opts.signal, launchFence(judged));
	if (stopped?.state === "exited" || stopped?.state === "failed") {
		// As above: a failed start surfaces as unreachable on the caller's wait.
		await ensureRelayDaemon(opts);
		return true;
	}
	if (stopped === undefined || stopped.id === existing.id) return false;
	if (stopped.readyAt === undefined) await waitReady(client, name, "Browser relay", opts.signal);
	return true;
}

/**
 * The OMP version (empty for a relay too old to report one) and connected CDP
 * client count the relay at `cdpUrl` reports on `/json/version`, ready or
 * waiting for its extension; null when nothing, or nothing parseable, answers;
 * `unanswered` when no probe was answered within the answer window.
 */
async function relayStatusAt(
	cdpUrl: string,
	signal: AbortSignal | undefined,
): Promise<{ version: string; cdpClients: number | null } | null | "unanswered"> {
	const answer = await answerCdp(`${cdpUrl}/json/version`, {
		probeTimeoutMs: PROBE_TIMEOUT_MS,
		readBody: true,
		signal,
	});
	if (answer.kind === "unanswered") return "unanswered";
	if (answer.kind === "absent") return null;
	try {
		const parsed: unknown = JSON.parse(answer.response.body);
		return typeof parsed === "object" && parsed !== null
			? { version: relayVersionOf(parsed), cdpClients: relayCdpClientsOf(parsed) }
			: null;
	} catch {
		return null;
	}
}
