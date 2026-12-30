import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { hasFsCode, isEnoent, logger, postmortem } from "@oh-my-pi/pi-utils";
import { canonicalProjectDir, daemonBrokerEndpoint, daemonRuntimeDir, probeBrokerEndpoint } from "./paths";

const CLIENTS_DIR = "clients";
const BROKER_PID_FILE = "broker.pid";
/**
 * Basename of the container holding per-project daemon scopes
 * (`<state>/run/daemons`). {@link pruneDeadDaemonRuntimeDirs} refuses to sweep
 * any other root so a runtime dir passed from outside the state tree cannot
 * turn the reclaim into an rm -rf of unrelated neighbours (issue #8721).
 */
const DAEMONS_DIR = "daemons";
/**
 * Name shape of a project daemon scope: the 16-hex wyhash of the project dir
 * produced by `getDaemonRuntimeDir`. Only entries matching this are pruned,
 * which excludes the machine-global `global` container and any foreign dir.
 */
const DAEMON_SCOPE_KEY = /^[0-9a-f]{16}$/;
/**
 * Grace before a dead daemon runtime dir becomes prune-eligible. Guards against
 * deleting a scope whose owning omp process is mid-startup (token written, broker
 * not yet spawned, presence not yet registered). The leak this reclaims is a
 * weeks-scale accumulation, so a few minutes of slack costs nothing.
 */
const DAEMON_RUNTIME_STALE_GRACE_MS = 5 * 60_000;
/**
 * How long after its last write a presence entry that is no record still holds
 * its scope's broker. An older build writes its entry straight into
 * `clients/`, so such an entry can be a live client's write in flight; a
 * present one renames its entry in whole. Entries are written once and never
 * refreshed, so this is no multiple of a refresh interval: it is many times
 * the longest a write of one small file takes. The time since the last write
 * is never negative: an entry dated ahead of this clock counts as just written.
 */
const MALFORMED_PRESENCE_GRACE_MS = 30_000;

/** A pid recorded in a daemon scope: a broker lease or a client presence entry. */
interface PidRecord {
	pid: number;
	/** {@link daemonProcessDomain} of the writer; absent in records from older builds. */
	domain?: unknown;
	/**
	 * The writer's `Process.startMark`: with `pid` it names that process alone, so a process that
	 * reused the pid is told from it. Absent in records from older builds and where the mark could not
	 * be read.
	 */
	start?: unknown;
}

let processDomain: Promise<string> | undefined;

/**
 * Identity of the boot and PID namespace this process's pid belongs to (the
 * inputs of the X11 pointer registry's owner domain in `mpx.rs`). A recorded
 * pid means something only inside the domain that wrote it: containers and
 * hosts sharing one state directory each see the others' pids as dead or as
 * unrelated processes. Off Linux, or where procfs cannot say, the platform
 * name: processes on one such platform compare equal and keep the pid test,
 * while every other platform reads their records as foreign.
 */
export function daemonProcessDomain(): Promise<string> {
	processDomain ??= readProcessDomain();
	return processDomain;
}

async function readProcessDomain(): Promise<string> {
	if (process.platform === "linux") {
		try {
			// node:fs, not Bun.file(): the broker records this before it listens, and
			// a Bun.file read holds no event-loop ref there.
			const [boot, namespace] = await Promise.all([
				fs.readFile("/proc/sys/kernel/random/boot_id", "utf8"),
				fs.readlink("/proc/self/ns/pid"),
			]);
			return `${boot.trim()}/${namespace}`;
		} catch {
			// procfs cannot place this process; fall back to the platform.
		}
	}
	return process.platform;
}

/**
 * Whether `value` can name one process: `process.kill` reads 0 and a negative
 * pid as a process group and throws a TypeError for a fraction, which the pid
 * test would take for a process that ended.
 */
export function isProcessId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
}

/** A record whose pid can name one process; one whose pid cannot (1.5, 0, -1) is no record. */
function isPidRecord(value: unknown): value is PidRecord {
	return typeof value === "object" && value !== null && "pid" in value && isProcessId(value.pid);
}

/**
 * `foreign` when the record comes from another domain: its pid names nothing
 * here, so its process can be proven neither alive nor dead. Records without
 * a domain fall back to the pid test. EPERM means the process exists under
 * another uid, so it reads as live. A live pid whose start mark is not the
 * recorded one names another process that reused the pid: the recorded one
 * is dead. A record with no mark, or a process whose mark cannot be read now,
 * keeps the pid test alone.
 */
async function recordedProcessState(record: PidRecord): Promise<"live" | "dead" | "foreign"> {
	if (record.domain !== undefined && record.domain !== (await daemonProcessDomain())) return "foreign";
	try {
		process.kill(record.pid, 0);
	} catch (error) {
		if (!hasFsCode(error, "EPERM")) return "dead";
	}
	return pidReusedSince(record) ? "dead" : "live";
}

/**
 * Whether the live process `record.pid` names now is another one than the
 * record's writer: its start mark is not the recorded one. A record with no
 * mark, or a process whose mark cannot be read, gives `false`.
 */
function pidReusedSince(record: PidRecord): boolean {
	if (typeof record.start !== "string") return false;
	const mark = Process.fromPid(record.pid)?.startMark;
	return mark != null && mark !== record.start;
}

/** Handle keeping one omp process registered in a project daemon scope. */
export interface DaemonProjectPresence {
	close(): Promise<void>;
}

/** Register this omp process so project daemons survive while it remains alive. */
export async function registerDaemonProjectPresence(
	projectDir: string,
	runtimeOverride?: string,
): Promise<DaemonProjectPresence> {
	const canonical = await canonicalProjectDir(projectDir);
	const runtimeDir = runtimeOverride ?? daemonRuntimeDir(canonical);
	const clientsDir = path.join(runtimeDir, CLIENTS_DIR);
	await fs.mkdir(clientsDir, { recursive: true, mode: 0o700 });
	const id = `${process.pid}-${crypto.randomUUID()}`;
	const presencePath = path.join(clientsDir, `${id}.json`);
	// Written whole beside the clients dir, then renamed into it, so a reader of
	// the dir never meets this entry half written.
	const pending = path.join(runtimeDir, `.${id}.json.pending`);
	await fs.writeFile(
		pending,
		JSON.stringify({
			pid: process.pid,
			id,
			projectDir: canonical,
			domain: await daemonProcessDomain(),
			start: Process.fromPid(process.pid)?.startMark ?? undefined,
		}),
		{ mode: 0o600 },
	);
	await fs.rename(pending, presencePath);
	let closed = false;
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		cancelCleanup();
		await fs.rm(presencePath, { force: true });
	};
	const cancelCleanup = postmortem.register(`daemon-presence:${id}`, () => close());
	return { close };
}

/**
 * Return whether a registered omp process in this runtime directory may still
 * be alive. This is the broker's own idle check, the one path in the product
 * that ends a broker, so an entry that does not show its process gone never
 * reads as gone: one it could not read, and one that is no presence record
 * but was written within {@link MALFORMED_PRESENCE_GRACE_MS}, are kept,
 * counted as possibly live, and named in a warning. Entries whose process is
 * provably gone are removed, and so is an older entry that is no record, with
 * a warning that names it. Entries from another domain are kept but not
 * counted: their process can be proven neither alive nor dead, and counting
 * them would keep the broker up for good once their domain is gone (a reboot,
 * a removed container).
 */
export async function hasLiveDaemonProjectPresence(runtimeDir: string): Promise<boolean> {
	const scan = await scanDaemonProjectPresence(runtimeDir, true);
	return scan.live || scan.held;
}

/** One presence entry as one read gives it, before its process is read. */
type PresenceEntryFile =
	| { kind: "unreadable"; why: string }
	| { kind: "malformed"; why: string; writtenMs: number }
	| { kind: "record"; record: PidRecord };

/** The code of a failed file operation (`EACCES`, say), else the error itself as text. */
function fsErrorWhy(error: unknown): string {
	const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
	return typeof code === "string" ? code : String(error);
}

/**
 * Read one presence entry. `unreadable`: the read itself failed (a mode this
 * process may not read, say), so the file says nothing about any process.
 * `malformed`: the file was read and is no presence record (no JSON, no pid,
 * a pid that is no process id), with the time it was last written: an older
 * build writes its entry straight into `clients/`, so a young one can be a
 * live client's write in flight.
 */
async function readPresenceEntry(presencePath: string): Promise<PresenceEntryFile | undefined> {
	let why: string;
	try {
		const raw: unknown = await Bun.file(presencePath).json();
		if (isPidRecord(raw)) return { kind: "record", record: raw };
		const pid = typeof raw === "object" && raw !== null && "pid" in raw ? raw.pid : undefined;
		why = typeof pid === "number" ? `its pid ${pid} is no process id` : "no pid in it";
	} catch (error) {
		if (isEnoent(error)) return undefined; // Removed since the listing.
		if (!(error instanceof SyntaxError)) return { kind: "unreadable", why: fsErrorWhy(error) };
		why = "not JSON";
	}
	try {
		return { kind: "malformed", why, writtenMs: (await fs.stat(presencePath)).mtimeMs };
	} catch (error) {
		return isEnoent(error) ? undefined : { kind: "unreadable", why: fsErrorWhy(error) };
	}
}

/**
 * Classify a scope's presence entries: `live` when one names a live process,
 * `unknown` when one can be proven neither alive nor dead (one of another
 * domain, one that is no record, one this process could not read). With
 * `clean` (the broker's own idle check) `held` says an entry may name a live
 * process although it names none: one it could not read, or one that is no
 * record and was written within {@link MALFORMED_PRESENCE_GRACE_MS}; each is
 * kept and named in a warning. An entry whose process is dead is removed, and
 * an older one that is no record is removed with a warning. A sweep of
 * sibling scopes passes false: it must never rewrite a scope it might not own.
 */
async function scanDaemonProjectPresence(
	runtimeDir: string,
	clean: boolean,
): Promise<{ live: boolean; unknown: boolean; held: boolean }> {
	const clientsDir = path.join(runtimeDir, CLIENTS_DIR);
	let entries: string[];
	try {
		entries = await fs.readdir(clientsDir);
	} catch (error) {
		if (isEnoent(error)) return { live: false, unknown: false, held: false };
		throw error;
	}
	let live = false;
	let unknown = false;
	let held = false;
	for (const entry of entries) {
		const presencePath = path.join(clientsDir, entry);
		const file = await readPresenceEntry(presencePath);
		if (file === undefined) continue;
		if (file.kind === "record") {
			const state = await recordedProcessState(file.record);
			if (state === "live") live = true;
			else if (state === "foreign") unknown = true;
			else if (clean) await fs.rm(presencePath, { force: true });
			continue;
		}
		// It names no process, so it never shows its writer gone.
		unknown = true;
		if (!clean) continue;
		// Time since its last write. One dated ahead of this clock (the wall clock stepped back since, or
		// another host's clock wrote it) was written no earlier than now, so it counts as just written.
		const now = Date.now();
		const ahead = file.kind === "malformed" && file.writtenMs > now;
		if (file.kind === "malformed" && Math.max(0, now - file.writtenMs) >= MALFORMED_PRESENCE_GRACE_MS) {
			logger.warn("Daemon broker removed a client presence entry that is no record", {
				entry: presencePath,
				reason: file.why,
			});
			await fs.rm(presencePath, { force: true });
			continue;
		}
		held = true;
		logger.warn("Daemon broker kept running: a client presence entry cannot be read", {
			entry: presencePath,
			reason:
				file.kind === "unreadable"
					? file.why
					: ahead
						? `${file.why}; dated ${new Date(file.writtenMs).toISOString()}, ahead of this clock, so a write may be in flight`
						: `${file.why}; written within ${MALFORMED_PRESENCE_GRACE_MS / 1000} s, so a write may be in flight`,
		});
	}
	return { live, unknown, held };
}

/** `broker.pid` as one read gives it; `why` names what refused the read or the decode. */
type BrokerPidFile = { kind: "absent" } | { kind: "unreadable"; why: string } | { kind: "record"; record: PidRecord };

async function readBrokerPidFile(runtimeDir: string): Promise<BrokerPidFile> {
	let raw: unknown;
	try {
		raw = await Bun.file(path.join(runtimeDir, BROKER_PID_FILE)).json();
	} catch (error) {
		if (isEnoent(error)) return { kind: "absent" };
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		const why = typeof code === "string" ? code : error instanceof SyntaxError ? "not JSON" : String(error);
		return { kind: "unreadable", why };
	}
	if (isPidRecord(raw)) return { kind: "record", record: raw };
	const pid = typeof raw === "object" && raw !== null && "pid" in raw ? raw.pid : undefined;
	return { kind: "unreadable", why: typeof pid === "number" ? `its pid ${pid} is no process id` : "no pid in it" };
}

/**
 * One reading of a scope's `broker.pid` and of the process it names. Its PID
 * namespace, pid and start mark come from a single read, so they are one
 * writer's: two reads can fall either side of a broker's exit and its
 * successor's lease, or of a mode change. `unreadable`: the file is there but
 * cannot be read (a permission refused, say) or decoded, or its pid is no
 * process id (see {@link isProcessId}); `why` names the error. It says nothing
 * of whether a broker runs. Otherwise the record and its process's state:
 * `foreign` for a record of another PID namespace or boot, `dead` for a pid no
 * process holds or one that a process with another start mark reused, `live`
 * for a process that holds it, one this process may not signal (EPERM)
 * included. Every reader of `broker.pid` here goes through this one: the
 * sweep, `omp ps` and {@link readLiveDaemonBrokerPid}.
 */
export type DaemonBrokerLease =
	| { state: "absent" }
	| { state: "unreadable"; why: string }
	| { state: "live" | "dead" | "foreign"; pid: number; start?: string; domain?: string };

export async function readDaemonBrokerLease(runtimeDir: string): Promise<DaemonBrokerLease> {
	const file = await readBrokerPidFile(runtimeDir);
	if (file.kind === "absent") return { state: "absent" };
	if (file.kind === "unreadable") return { state: "unreadable", why: file.why };
	const { record } = file;
	return {
		state: await recordedProcessState(record),
		pid: record.pid,
		start: typeof record.start === "string" ? record.start : undefined,
		domain: typeof record.domain === "string" ? record.domain : undefined,
	};
}

/**
 * Why a lease leaves unknown whether the scope's broker runs: it cannot be
 * read or decoded, or it names a process of another PID namespace or boot.
 * Undefined for a lease that shows it: live, dead or absent.
 */
export function daemonBrokerLeaseUnknown(lease: DaemonBrokerLease): string | undefined {
	if (lease.state === "unreadable") return `broker.pid unreadable: ${lease.why}`;
	if (lease.state === "foreign") return `broker.pid names process ${lease.pid} of another PID namespace or boot`;
	return undefined;
}

/**
 * PID recorded in the runtime dir's broker lease when that broker process is
 * still alive (see {@link readDaemonBrokerLease}); undefined for a lease that
 * is absent or unreadable, or names an ended process or one of another PID
 * namespace or boot. A caller that must tell those apart reads the lease
 * itself.
 */
export async function readLiveDaemonBrokerPid(runtimeDir: string): Promise<number | undefined> {
	const lease = await readDaemonBrokerLease(runtimeDir);
	return lease.state === "live" ? lease.pid : undefined;
}

/**
 * Remove sibling project daemon runtime directories whose broker is gone and
 * whose client-presence set is empty, reclaiming the disk that short-lived
 * project directories leave behind (issue #8674).
 *
 * Best-effort and non-throwing: a scope is deleted only when its `broker.pid`
 * (read by {@link readDaemonBrokerLease}) is absent or names a process that
 * has ended, no live client presence remains, its endpoint shows that nothing
 * listens there, and it has been untouched for
 * {@link DAEMON_RUNTIME_STALE_GRACE_MS}. Where one of those cannot be shown (a
 * `broker.pid` or presence entry it cannot read or decode, one whose pid is no
 * process id, one written in another domain — see {@link daemonProcessDomain}
 * — or an endpoint whose state is unknown) the scope is kept and a warning
 * names it and why. A refused connect behind a `broker.pid` without a domain
 * keeps it too, and the sweep never removes presence entries. The caller's
 * own `currentRuntimeDir` is always skipped, and the sweep runs only inside
 * the {@link DAEMONS_DIR} container over entries named like a
 * {@link DAEMON_SCOPE_KEY} — so a runtime dir relocated elsewhere (e.g. the
 * smoke test under `os.tmpdir()`) never reclaims unrelated neighbours (issue
 * #8721).
 */
export async function pruneDeadDaemonRuntimeDirs(currentRuntimeDir: string): Promise<void> {
	const root = path.dirname(currentRuntimeDir);
	if (path.basename(root) !== DAEMONS_DIR) return;
	const current = path.resolve(currentRuntimeDir);
	let entries: Dirent[];
	try {
		entries = await fs.readdir(root, { withFileTypes: true });
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to scan daemon runtime root for pruning", {
				root,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return;
	}
	const now = Date.now();
	for (const entry of entries) {
		if (!entry.isDirectory() || !DAEMON_SCOPE_KEY.test(entry.name)) continue;
		const dir = path.join(root, entry.name);
		if (path.resolve(dir) === current) continue;
		try {
			const stat = await fs.stat(dir);
			if (now - stat.mtimeMs < DAEMON_RUNTIME_STALE_GRACE_MS) continue;
			const broker = await readDaemonBrokerLease(dir);
			if (broker.state === "live") continue;
			const leaseUnknown = daemonBrokerLeaseUnknown(broker);
			if (leaseUnknown !== undefined) {
				warnKeptUnknown(dir, leaseUnknown);
				continue;
			}
			const presence = await scanDaemonProjectPresence(dir, false);
			if (presence.live) continue;
			if (presence.unknown) {
				warnKeptUnknown(
					dir,
					"a client presence entry cannot be read, or names no process id, or names one of another domain",
				);
				continue;
			}
			const endpointState = await probeBrokerEndpoint(daemonBrokerEndpoint(dir));
			if (endpointState === "live") continue;
			if (endpointState === "unknown") {
				warnKeptUnknown(dir, "its broker endpoint neither answers nor shows that nothing listens there");
				continue;
			}
			// A live broker can be refused too (see BrokerEndpointState), so a
			// refused connect proves the broker gone only when broker.pid already
			// does: absent (every broker writes it before listening) or naming a dead
			// process of this domain. A pid written without a domain, by an older
			// build, may belong to another PID namespace; only a missing socket rules
			// that broker out.
			if (endpointState === "refused" && broker.state === "dead" && broker.domain === undefined) continue;
			await fs.rm(dir, { recursive: true, force: true });
		} catch (error) {
			if (isEnoent(error)) continue;
			logger.warn("Failed to prune dead daemon runtime dir", {
				dir,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/** Name, where the operator reads warnings, a scope the sweep kept because it cannot show its broker gone. */
function warnKeptUnknown(dir: string, reason: string): void {
	logger.warn("Kept daemon runtime dir: whether its broker is gone is not known", { dir, reason });
}
