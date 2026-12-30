/**
 * Data layer shared by the `omp ps` renderers (plain CLI and interactive TUI):
 * broker-scope discovery and daemon snapshot collection.
 *
 * Collection never spawns a broker: live scopes are queried over the broker
 * socket, dead scopes are read from the persisted per-daemon `meta.json`
 * snapshots and `spec.json` launch specs.
 */
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import {
	getDaemonRuntimeRoot,
	getGlobalDaemonRuntimeDir,
	getGlobalDaemonRuntimeRoot,
	getProjectDir,
	hasFsCode,
	isEnoent,
} from "@oh-my-pi/pi-utils";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../launch/client";
import { canonicalProjectDir, daemonRuntimeDir, readDaemonScopeMeta, readStoredDaemonRecord } from "../launch/paths";
import { daemonBrokerLeaseUnknown, readDaemonBrokerLease } from "../launch/presence";
import type { DaemonSnapshot, DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";
import {
	formatCommand,
	TERMINAL_STATES,
	type PsScope,
	type PsDaemonRow,
	type PsScopeReport,
	type PsTarget,
} from "@oh-my-pi/pi-tui/apps/ps-data";
import { parseDaemonSnapshot, parseDaemonSpec } from "../launch/protocol";

const PROJECT_SCOPE_KEY = /^[0-9a-f]{16}$/;
/** Hard SIGTERM->SIGKILL grace used by `kill`; effectively immediate. */
export const KILL_GRACE_MS = 100;

// ---------------------------------------------------------------------------
// Scope discovery
// ---------------------------------------------------------------------------

/**
 * One scope's broker as its lease shows it: the pid of a live broker, or the
 * reason the lease leaves that unknown (it cannot be read or decoded, or it
 * names a process of another PID namespace or boot). An unreadable lease is
 * never a broker that is gone.
 */
async function scopeBroker(runtimeDir: string): Promise<{ brokerPid?: number; brokerUnknown?: string }> {
	const lease = await readDaemonBrokerLease(runtimeDir);
	if (lease.state === "live") return { brokerPid: lease.pid };
	return { brokerUnknown: daemonBrokerLeaseUnknown(lease) };
}

/** The single scope named by `target` (defaults to the current project). */
export async function targetScope(target: PsTarget): Promise<PsScope> {
	if (target.global) {
		const runtimeDir = await canonicalRuntimeDir(getGlobalDaemonRuntimeDir(target.global));
		return {
			kind: "global",
			runtimeDir,
			service: target.global,
			...(await scopeBroker(runtimeDir)),
		};
	}
	const projectDir = await canonicalProjectDir(target.dir ?? getProjectDir());
	const runtimeDir = daemonRuntimeDir(projectDir);
	return { kind: "project", runtimeDir, projectDir, ...(await scopeBroker(runtimeDir)) };
}

async function canonicalRuntimeDir(dir: string): Promise<string> {
	try {
		return await fs.realpath(dir);
	} catch {
		return path.resolve(dir);
	}
}

/** Every scope on this machine: hash-keyed project scopes plus global service scopes. */
export async function discoverScopes(): Promise<PsScope[]> {
	const scopes: PsScope[] = [];
	for (const entry of await readdirQuiet(getDaemonRuntimeRoot())) {
		if (!entry.isDirectory() || !PROJECT_SCOPE_KEY.test(entry.name)) continue;
		const runtimeDir = path.join(getDaemonRuntimeRoot(), entry.name);
		scopes.push({
			kind: "project",
			runtimeDir,
			projectDir: await resolveScopeProjectDir(runtimeDir),
			...(await scopeBroker(runtimeDir)),
		});
	}
	for (const entry of await readdirQuiet(getGlobalDaemonRuntimeRoot())) {
		if (!entry.isDirectory()) continue;
		const runtimeDir = await canonicalRuntimeDir(path.join(getGlobalDaemonRuntimeRoot(), entry.name));
		scopes.push({
			kind: "global",
			runtimeDir,
			service: entry.name,
			...(await scopeBroker(runtimeDir)),
		});
	}
	return scopes;
}

async function readdirQuiet(dir: string): Promise<Dirent[]> {
	try {
		return await fs.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/**
 * Map a hash-keyed project runtime dir back to its project directory:
 * broker-written `scope.json` first, then any registered client presence file
 * (covers brokers started before scope metadata existed).
 */
async function resolveScopeProjectDir(runtimeDir: string): Promise<string | undefined> {
	const recorded = await readDaemonScopeMeta(runtimeDir);
	if (recorded) return recorded;
	for (const entry of await readdirQuiet(path.join(runtimeDir, "clients"))) {
		try {
			const decoded: unknown = await Bun.file(path.join(runtimeDir, "clients", entry.name)).json();
			if (
				typeof decoded === "object" &&
				decoded !== null &&
				"projectDir" in decoded &&
				typeof decoded.projectDir === "string"
			) {
				return decoded.projectDir;
			}
		} catch {
			// Unreadable presence files are skipped; the scope stays unlabeled.
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Snapshot collection
// ---------------------------------------------------------------------------

/**
 * Connect to a scope's broker; the endpoint derives from the runtime dir alone.
 * The caller owns the returned client and must close it.
 */
export async function scopeClient(scope: PsScope): Promise<DaemonBrokerClient> {
	return createDaemonBrokerClient(scope.projectDir ?? scope.runtimeDir, { runtimeDir: scope.runtimeDir });
}

/**
 * Persisted `{snapshot, spec}` pairs from `<runtimeDir>/daemons/<name>/`: the
 * spec lives in `spec.json`, or inside `meta.json` for records written by
 * older brokers.
 */
async function readPersistedDaemons(
	runtimeDir: string,
): Promise<Map<string, { snapshot: DaemonSnapshot; spec: DaemonSpec }>> {
	const persisted = new Map<string, { snapshot: DaemonSnapshot; spec: DaemonSpec }>();
	const root = path.join(runtimeDir, "daemons");
	for (const entry of await readdirQuiet(root)) {
		if (!entry.isDirectory()) continue;
		try {
			const stored = await readStoredDaemonRecord(path.join(root, entry.name));
			if (!stored) continue;
			const snapshot = parseDaemonSnapshot(stored.meta.daemon);
			persisted.set(snapshot.name, { snapshot, spec: parseDaemonSpec(stored.spec) });
		} catch {
			// Malformed or torn metadata is skipped; the broker rewrites it on next start.
		}
	}
	return persisted;
}

/** A recorded process as this one reads it now; `why` says what kept the reading from showing it either way. */
type RecordedProcess = { state: "live" | "dead" } | { state: "unknown"; why: string };

/**
 * The process a persisted record names, read through its pid and the native
 * handle: `dead` where no process holds the pid (ESRCH), where the process
 * pinned there has exited, or where its start mark is not the recorded one (a
 * process that reused the pid); `live` where it runs with the recorded mark
 * (by the pid alone for a record an older broker wrote without one).
 * Anything else proves nothing either way.
 */
function readRecordedProcess(snapshot: DaemonSnapshot): RecordedProcess {
	const { pid } = snapshot;
	if (pid === undefined) return { state: "unknown", why: "no pid is recorded for it" };
	try {
		process.kill(pid, 0);
	} catch (error) {
		if (hasFsCode(error, "ESRCH")) return { state: "dead" };
		const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
		return { state: "unknown", why: `pid ${pid} cannot be signalled (${code})` };
	}
	const handle = Process.fromPid(pid);
	if (!handle) return { state: "unknown", why: `pid ${pid} cannot be opened` };
	if (handle.status() !== ProcessStatus.Running) return { state: "dead" };
	if (snapshot.processStart === undefined) return { state: "live" };
	const mark = handle.startMark;
	if (mark === null) return { state: "unknown", why: `the start mark of pid ${pid} cannot be read` };
	return { state: mark === snapshot.processStart ? "live" : "dead" };
}

/**
 * Collect daemons for one scope. A broker that answers is authoritative, and
 * it is asked (never started) whenever its lease does not show it gone: an
 * unreadable lease is not an absent broker. When none answers, the persisted
 * snapshots stand in, unsupervised, and each record that is not terminal is
 * read through its own process: exited where that process is shown gone, its
 * recorded state where it runs, and otherwise its recorded state with the
 * reason it is not known — never exited on a reading that says nothing. A
 * broker that is gone may have left one running: one whose stop it could not
 * confirm, as a process of another user whose signals the kernel refused.
 * Either way, a daemon that ended while a member of its process group ran on
 * ({@link DaemonSnapshot.groupRuns}) keeps its state with that note as the
 * reason it is not known: never a plain end.
 */
export async function collectScope(scope: PsScope): Promise<PsScopeReport> {
	const persisted = await readPersistedDaemons(scope.runtimeDir);
	if (scope.brokerPid === undefined && scope.brokerUnknown === undefined) return offlineReport(scope, persisted);
	try {
		const client = await scopeClient(scope);
		try {
			if (scope.projectDir === undefined || scope.brokerPid === undefined) {
				const ping = await client.request({ op: "ping" }, undefined, { startBroker: false });
				if (ping.op === "ping") {
					scope.projectDir ??= ping.projectDir;
					// A broker that answers names its own pid, whatever its lease shows.
					if (scope.brokerPid === undefined && ping.pid !== undefined) {
						scope.brokerPid = ping.pid;
						scope.brokerUnknown = undefined;
					}
				}
			}
			const result = await client.request({ op: "list" }, undefined, { startBroker: false });
			if (result.op !== "list") throw new Error(`Unexpected broker response ${result.op}`);
			return {
				scope,
				daemons: result.daemons.map(snapshot => ({
					snapshot,
					command: formatCommand(persisted.get(snapshot.name)?.spec),
					cwd: persisted.get(snapshot.name)?.spec.cwd,
					supervised: true,
					stateUnknown: snapshot.groupRuns,
				})),
			};
		} finally {
			client.close();
		}
	} catch {
		// No broker answered: the lease says whether one is gone.
	}
	const lease = await readDaemonBrokerLease(scope.runtimeDir);
	scope.brokerPid = undefined;
	scope.brokerUnknown =
		lease.state === "live" ? `broker pid ${lease.pid} did not answer` : daemonBrokerLeaseUnknown(lease);
	// A broker of another PID namespace or boot recorded its children's pids there; here they name nothing.
	return offlineReport(scope, persisted, lease.state === "foreign");
}

/** The persisted snapshots of a scope no broker answered for (see {@link collectScope}). */
function offlineReport(
	scope: PsScope,
	persisted: Map<string, { snapshot: DaemonSnapshot; spec: DaemonSpec }>,
	foreignPids = false,
): PsScopeReport {
	const daemons: PsDaemonRow[] = [];
	for (const { snapshot, spec } of persisted.values()) {
		const row: PsDaemonRow = { snapshot, command: formatCommand(spec), cwd: spec.cwd, supervised: false };
		if (!TERMINAL_STATES[snapshot.state]) {
			const recorded: RecordedProcess = foreignPids
				? { state: "unknown", why: "its pid names a process of that namespace, not one here" }
				: readRecordedProcess(snapshot);
			if (recorded.state === "dead") {
				const exitReason =
					snapshot.exitReason ?? (scope.brokerUnknown === undefined ? "broker exited" : "process exited");
				row.snapshot = { ...snapshot, state: "exited", exitReason };
			} else if (recorded.state === "unknown") {
				row.stateUnknown = `${scope.brokerUnknown ?? "its broker is not running"}; ${recorded.why}`;
			}
		}
		// A daemon that ended while a member of its process group ran on is never read as a plain end.
		if (snapshot.groupRuns !== undefined) row.stateUnknown ??= snapshot.groupRuns;
		daemons.push(row);
	}
	daemons.sort(compareRows);
	return { scope, daemons };
}

function compareRows(a: PsDaemonRow, b: PsDaemonRow): number {
	const aTerminal = TERMINAL_STATES[a.snapshot.state] === true;
	const bTerminal = TERMINAL_STATES[b.snapshot.state] === true;
	if (aTerminal !== bTerminal) return aTerminal ? 1 : -1;
	return a.snapshot.name.localeCompare(b.snapshot.name);
}

/**
 * Collect the scopes selected by `all`/`target`: every scope with `all`; one
 * scope for an explicit `--dir`/`--global` target; otherwise the current
 * project plus the machine-global services (shared by all projects, e.g. the
 * text-prediction daemon) that have a live process — their exited history
 * only shows with `--all` or `--global`. Discovered scopes that are empty and
 * brokerless are hidden; the current project always shows.
 */
export async function collectReports(all: boolean, target: PsTarget): Promise<PsScopeReport[]> {
	if (!all && (target.dir !== undefined || target.global !== undefined)) {
		return [await collectScope(await targetScope(target))];
	}
	if (all) {
		const reports = await Promise.all((await discoverScopes()).map(collectScope));
		return reports.filter(
			report =>
				report.daemons.length > 0 ||
				report.scope.brokerPid !== undefined ||
				report.scope.brokerUnknown !== undefined,
		);
	}
	const globals = (await discoverScopes()).filter(scope => scope.kind === "global");
	const [current, globalReports] = await Promise.all([
		targetScope(target).then(collectScope),
		Promise.all(globals.map(collectScope)),
	]);
	const liveGlobals = globalReports
		.map(report => ({ ...report, daemons: report.daemons.filter(row => !TERMINAL_STATES[row.snapshot.state]) }))
		.filter(report => report.daemons.length > 0);
	return [current, ...liveGlobals];
}
