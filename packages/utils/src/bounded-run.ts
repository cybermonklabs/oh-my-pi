/**
 * Bounded runs of a command: a deadline, a memory cap on the command's process tree, caps on the output kept, and
 * one stop that ends the processes the command started.
 *
 * On Linux and macOS each run has one supervisor process (`bun -e`), which is the only process that signals any
 * process of the run. The supervisor starts the command with `posix_spawnp` as the leader of a new process group and
 * reaps it only after its last signal to that group, so the group's number cannot name another group while the
 * supervisor signals it. On Linux the supervisor is also a child subreaper: a process the command orphans becomes its
 * child, and its hard stop SIGKILLs its own children until `waitpid` reports that none is left. The host never
 * signals the run: it talks to the supervisor over Bun's IPC channel, and its death closes that channel.
 *
 * The supervisor starts in a fixed directory with a fixed Bun config and no `.env` loading, and its own environment
 * holds none of the caller's runtime or loader options (`BUN_OPTIONS`, `NODE_OPTIONS`), so no preload runs inside it
 * and could reap the command. The command's argv and environment travel as plain values under prefixed names, and
 * only the command gets them.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { TempDir } from "./temp";

/** The environment variable that carries a run's spec to its supervisor. */
const SPEC_ENV = "OMP_BOUNDED_RUN_SPEC";
/** Prefix of the supervisor's variables that carry the command's argv, one per argument: `<prefix>0`, `<prefix>1`... */
const ARG_PREFIX = "OMP_BOUNDED_RUN_ARG_";
/** Prefix of the supervisor's variables that carry the command's environment, one `NAME=value` per variable. */
const ENV_PREFIX = "OMP_BOUNDED_RUN_ENV_";
/** The supervisor's working directory: fixed, so no workspace `bunfig.toml` or `.env` applies to it. */
const SUPERVISOR_CWD = "/";
/** A fixed, empty Bun config and no automatic `.env` loading for the supervisor. */
const SUPERVISOR_BUN_FLAGS = ["--config=/dev/null", "--no-env-file"];
/** The first backing store of an output collector; it doubles up to the stream's cap. */
const COLLECTOR_INITIAL_BYTES = 64 * 1024;
/** Default grace between the polite stop (SIGTERM) and the hard stop (SIGKILL). */
const DEFAULT_GRACE_MS = 1000;
/** Grace that the processes a command leaves running get after its exit (Linux). */
const LEFTOVER_GRACE_MS = 1000;
/** How long after its deadline and grace the host waits for a supervisor before it stops waiting. */
const BACKSTOP_SLACK_MS = 10_000;
/** How long the host waits for the supervisor's report after the supervisor exited. */
const REPORT_WAIT_MS = 500;
/** How long the host reads output after the supervisor exited; a process outside the run can hold the pipes. */
const DRAIN_AFTER_EXIT_MS = 200;
/** Longest delay `setTimeout` takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Why a run was stopped before its command finished on its own. */
export type BoundedRunStop =
	| "cancel"
	| "deadline"
	| "memory"
	| "output"
	| "host-gone"
	| "signalled"
	| "supervisor-error";

export interface BoundedRunOptions {
	cwd: string;
	/** The command's environment; defaults to `Bun.env`, which holds what omp loads from `.env` files. */
	env?: Record<string, string | undefined>;
	/**
	 * Bytes the command reads on its stdin; without them its stdin is `/dev/null`. On Linux and macOS the host writes
	 * them to a file in a private temporary directory; the supervisor opens the file, removes it and its directory,
	 * and gives the command the open descriptor as its stdin, so no named copy outlives a crash after that. The host
	 * removes them if the supervisor did not (it could not start, or exited first). Elsewhere they go through a pipe.
	 */
	stdin?: string | Uint8Array;
	/** An abort asks for a polite stop: SIGTERM to the command's process group, a grace, then SIGKILL. */
	signal?: AbortSignal;
	/**
	 * The run's deadline in ms of elapsed time from launch; reaching it is a polite stop. Ending the run can take
	 * longer: a stalled spawn or `/proc` scan, the grace, the leftover grace and the wait for the supervisor's report.
	 */
	timeoutMs: number;
	/**
	 * Cap in bytes on the resident memory of the command's process tree (Linux, macOS), sampled every 250 ms: a sample
	 * above it is a hard stop, and a tree can pass it between samples unseen.
	 */
	maxTreeRssBytes: number;
	/** The host keeps at most this many bytes of stdout; reaching it is a hard stop. */
	maxStdoutBytes: number;
	/** The host keeps at most this many bytes of stderr; reaching it is a hard stop. */
	maxStderrBytes: number;
	/** Grace between the polite and the hard stop; default 1000 ms. */
	graceMs?: number;
	/**
	 * Called once, with the cause of the run's first stop, as soon as the host learns of it: at once when the host's
	 * own collector stops the run at an output cap, otherwise when the supervisor reports that it began the stop, which
	 * it does before it ends any process of the run. The report of the run's end can come much later (a stalled
	 * sweep, a stopped supervisor), so a caller can bound its own wait from here. Not called once the call settled.
	 */
	onStop?: (cause: BoundedRunStop) => void;
	/** @internal Test hooks. */
	testHooks?: BoundedRunTestHooks;
}

/** @internal */
export interface BoundedRunTestHooks {
	/** A supervisor script from {@link createSupervisorScript}, in place of the production one. */
	supervisorScript?: string;
	/** Called with the number of bytes the host holds for a stream each time it keeps a chunk. */
	onHeldBytes?: (stream: "stdout" | "stderr", bytes: number) => void;
}

export interface BoundedRunResult {
	/** The first bytes of the command's stdout, up to `maxStdoutBytes`. */
	stdout: string;
	/** The first bytes of the command's stderr, up to `maxStderrBytes`. */
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
	/** The command's exact exit status; null when it never started or the supervisor did not report it. */
	exit: { code: number } | { signal: NodeJS.Signals } | null;
	/** Set when the run was stopped before its command finished on its own. */
	stopped?: BoundedRunStop;
	/**
	 * Why the command could not start, such as `ENOENT`: the error of `posix_spawnp` (Linux, macOS) or of `Bun.spawn`
	 * (elsewhere).
	 */
	spawnError?: string;
	/** Whether the supervisor reported and exited cleanly; otherwise what went wrong with it. */
	supervisor: "ok" | { failed: string };
	/**
	 * Set only when the host stopped waiting at its backstop, before the supervisor ended the run (`supervisor` then
	 * says that it did not finish its stop): what the supervisor reports if it runs again and exits, read as
	 * `supervisor` is, so `"ok"` once every process of the run has ended. It stays pending while the supervisor does
	 * not exit, for example while it is stopped.
	 */
	lateSupervisor?: Promise<BoundedRunResult["supervisor"]>;
	/** The largest resident memory of the command's process tree that the supervisor sampled. */
	peakTreeRssBytes?: number;
	/**
	 * Whether the supervisor had a source to sample the tree's memory: false on Linux without a usable `/proc` (or one
	 * from another PID namespace), where the memory cap is not applied.
	 */
	memorySampled?: boolean;
	/**
	 * `subreaper`: every process the command started stayed under the supervisor (Linux). `group`: only the command's
	 * process group is reachable (macOS, or Linux without `/proc` or a child subreaper).
	 */
	mode?: "subreaper" | "group";
}

/** The spec the host passes to the supervisor in {@link SPEC_ENV}. */
interface SupervisorSpec {
	cwd: string;
	timeoutMs: number;
	maxTreeRssBytes: number;
	graceMs: number;
	hostPid: number;
	/** The absolute path of the file the command reads as its stdin, in place of `/dev/null`. */
	stdinPath?: string;
}

/** The supervisor's report. */
interface DoneMessage {
	t: "done";
	exit: { code: number } | { signal: NodeJS.Signals } | null;
	stopped?: BoundedRunStop;
	spawnError?: string;
	peakTreeRssBytes?: number;
	memorySampled?: boolean;
	mode?: "subreaper" | "group";
	swept?: number;
	error?: string;
}

/** The supervisor's notice that it began the run's first stop, sent before it ends any process of the run. */
interface StoppingMessage {
	t: "stopping";
	cause: BoundedRunStop;
}

/** @internal Hooks the supervisor script reads; production passes none. */
export interface SupervisorTestHooks {
	/** A file the supervisor appends one JSON line to for each signal it sends and for the reap of the command. */
	signalLog?: string;
	/** A fixed pause between passes of the hard stop's sweep, in place of 1 ms doubling to 50 ms. */
	sweepPauseMs?: number;
	/** Run the sequence of systems without a child subreaper (macOS) on Linux too. */
	forceMode?: "group";
	/** The host-death inputs the supervisor acts on; default all three. */
	hostDeathInputs?: readonly ("ipc" | "pdeathsig" | "ppid")[];
	/** The grace the processes a command leaves running get after its exit; default 1000 ms. */
	leftoverGraceMs?: number;
	/**
	 * Make the supervisor's listing of its own children return none, as a listing that misses children would; the
	 * hard stop then finds them only through `waitpid(-1)` and its own scan of /proc.
	 */
	hideChildren?: boolean;
	/** Make a file, then pause this long between the last host check and the spawn. */
	pauseBeforeSpawn?: { ms: number; file: string };
	/** Throw in the first pass of the hard stop's sweep ("once"), or in every pass ("always"). */
	sweepThrow?: "once" | "always";
	/** Throw from the 50th tick of the running supervisor. */
	tickThrow?: boolean;
	/** Reap the command from the tick, as a preload calling `waitpid(-1)` would. */
	stealAnchor?: boolean;
	/** Add these pids to the first listing of the hard stop, as /proc numbers from another PID namespace would. */
	foreignPids?: number[];
	/** Ignore the host's stop requests, as a supervisor that reported before they came would. */
	ignoreHostStop?: boolean;
	/** Reap the command from the tick right after its exit was seen, before the stop that the exit starts. */
	stealAnchorAfterExit?: boolean;
	/** From the hard stop on, make listing /proc fail with EACCES and the children files unreadable. */
	procUnreadable?: boolean;
	/** At most this many /proc entries visited per scan pass, and processes per memory sample, in place of 32768. */
	maxScanEntries?: number;
	/** Step the wall clock (Date.now) back one hour once the polite stop has started. */
	clockJumpBack?: boolean;
	/** Hold the report until this file exists, as a supervisor that is late to finish its stop would. */
	holdReport?: string;
}

/** @internal */
export interface SupervisorScriptOptions {
	platform?: NodeJS.Platform;
	/** Sonames tried in order for libc; the first that loads is used. */
	libcCandidates?: readonly string[];
	testHooks?: SupervisorTestHooks;
}

/** Linux libc sonames: glibc, then musl on x64 and arm64 (the release builds musl targets), then a plain name. */
const LINUX_LIBC = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"];
const DARWIN_LIBC = ["/usr/lib/libSystem.B.dylib"];

/**
 * Build the supervisor script, run as `bun --config=/dev/null --no-env-file -e <script>` with `BUN_BE_BUN=1`.
 *
 * The supervisor installs every handler before its first turn of the event loop, opens the run's stdin file and removes
 * it and its directory, starts the command with `posix_spawnp` in a new process group (stdin that open file or
 * `/dev/null`, stdout and stderr its own, which are the host's pipes; all signals back to their default action and none
 * blocked), and runs one stop state machine: `starting`, `running`, `polite`, `hard`, `reporting`. Its only `kill`
 * calls, all in `send`, are a SIGTERM to the group at most once and a SIGKILL to the group and to the command's pid at
 * the start of the hard stop, each only if a non-reaping `waitid` in the same synchronous block confirms the command is
 * still its unreaped child, and (Linux) a SIGKILL to a pid that such a `waitid` confirms is its own child. A failed
 * pass of the hard stop's sweep (an error, or a /proc that cannot be listed) is tried again; after 20 failed passes the
 * supervisor reports failure. Its timers read the monotonic clock.
 *
 * @internal Exported for tests, which pass hooks.
 */
export function createSupervisorScript(options: SupervisorScriptOptions = {}): string {
	const platform = options.platform ?? process.platform;
	const config = {
		platform,
		libcCandidates: options.libcCandidates ?? (platform === "darwin" ? DARWIN_LIBC : LINUX_LIBC),
		testHooks: options.testHooks ?? {},
		specEnv: SPEC_ENV,
		argPrefix: ARG_PREFIX,
		envPrefix: ENV_PREFIX,
		defaultLeftoverGraceMs: LEFTOVER_GRACE_MS,
	};
	return `// Supervisor of one bounded run (packages/utils/src/bounded-run.ts). Standalone: run by bun -e.
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CONFIG = ${JSON.stringify(config)};
const hooks = CONFIG.testHooks;
const linux = CONFIG.platform === "linux";
const darwin = CONFIG.platform === "darwin";
const inputs = new Set(hooks.hostDeathInputs ?? ["ipc", "pdeathsig", "ppid"]);
const SIG = os.constants.signals;
const ERR = os.constants.errno;
const signalNames = {};
for (const [name, number] of Object.entries(SIG)) signalNames[number] ??= name;
const errnoNames = {};
for (const [name, number] of Object.entries(ERR)) errnoNames[number] ??= name;
const WNOHANG = 1;
const WEXITED = 4;
const WNOWAIT = darwin ? 0x20 : 0x01000000;
const P_PID = 1;
const SI_PID_OFFSET = darwin ? 12 : 16;
const MAX_SWEEP_FAILURES = 20;
/**
 * At most this many /proc entries visited per scan pass (each process visited costs one read of its stat file), and
 * processes per memory sample. Bun reads a directory whole on its first read (it ignores opendir's bufferSize), so the
 * kernel's listing of /proc is read once per scan, not in parts.
 */
const MAX_SCAN_ENTRIES = hooks.maxScanEntries ?? 32768;

// ── State. Every input below feeds requestStop(); a request for a state already passed does nothing. ──
let state = "starting"; // starting -> running -> polite -> hard -> reporting
let stopCause;
let scriptError;
let G = 0; // the command's pid, and the number of its process group
let commandExited = false; // waitid saw it exit; its zombie stays as the anchor of G
let commandReaped = false; // by this process, or (anchorLost) by something else
let anchorLost = false;
let exitStatus = null;
let spawnError;
let stdinFd; // the run's stdin file, open and already removed; the command gets it as its stdin
let politeSent = false;
let graceUntil = 0; // on the monotonic clock (performance.now)
let deadlineTimer;
let ticker;
let ticks = 0;
let peak = 0;
let swept = 0;
let sweepFailures = 0;
let foreignListed = false;
let scanDir; // the listing of /proc the sweep's next scan reads on from; undefined: open a fresh one
let listingPartial = false; // the last listing of this process's children stopped at its limit
let procIdentity = false; // /proc numbers processes as kill and waitpid do here
let memorySampled = false;
let mode = linux && hooks.forceMode !== "group" ? "subreaper" : "group";
let connected = true;
let finishing = false;
let stopNoticed = false;
let spec;
let libc;
const adjusted = new Set();

function requestStop(kind, cause) {
	if (state === "hard" || state === "reporting") return;
	stopCause ??= cause;
	if (state === "starting") return; // checked in the same synchronous block as the spawn
	noticeStop();
	if (kind === "hard") startHard();
	else if (state === "running") startPolite(spec.graceMs);
}

/**
 * Tell the host that the run's first stop began, before any process of the run is ended: the report of the run's end
 * can come much later, and the host bounds its caller's wait from here.
 */
function noticeStop() {
	if (stopNoticed || stopCause === undefined || !connected) return;
	stopNoticed = true;
	try {
		process.send({ t: "stopping", cause: stopCause });
	} catch {}
}

function onScriptError(error) {
	scriptError ??= String(error?.stack ?? error);
	stopCause ??= "supervisor-error";
	if (state === "starting") report();
	else if (state === "running" || state === "polite") startHard();
	else if (state === "reporting") finish();
	// In "hard" the sweep goes on: it retries its own failed passes.
}

process.on("message", message => {
	if (message?.t === "stop" && !hooks.ignoreHostStop) requestStop(message.kind === "hard" ? "hard" : "polite", message.cause);
	else if (message?.t === "ack") finish();
});
process.on("disconnect", () => {
	connected = false;
	if (state === "reporting") return finish();
	if (inputs.has("ipc")) requestStop("hard", "host-gone");
});
for (const name of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) process.on(name, () => requestStop("hard", "signalled"));
// PR_SET_PDEATHSIG delivers SIGUSR2; the handler stays installed so that the signal never ends this process.
process.on("SIGUSR2", () => {
	if (inputs.has("pdeathsig")) requestStop("hard", "host-gone");
});
process.on("uncaughtException", onScriptError);
process.on("unhandledRejection", onScriptError);

// ── libc ──
function loadLibc() {
	const { i32, u32, i16, ptr: P, u64 } = FFIType;
	const symbols = {
		kill: { args: [i32, i32], returns: i32 },
		waitpid: { args: [i32, P, i32], returns: i32 },
		waitid: { args: [i32, u32, P, i32], returns: i32 },
		getppid: { args: [], returns: i32 },
		posix_spawnp: { args: [P, P, P, P, P, P], returns: i32 },
		posix_spawn_file_actions_init: { args: [P], returns: i32 },
		posix_spawn_file_actions_destroy: { args: [P], returns: i32 },
		posix_spawn_file_actions_addopen: { args: [P, i32, P, i32, u32], returns: i32 },
		posix_spawn_file_actions_adddup2: { args: [P, i32, i32], returns: i32 },
		posix_spawn_file_actions_addclose: { args: [P, i32], returns: i32 },
		posix_spawnattr_init: { args: [P], returns: i32 },
		posix_spawnattr_destroy: { args: [P], returns: i32 },
		posix_spawnattr_setflags: { args: [P, i16], returns: i32 },
		posix_spawnattr_setpgroup: { args: [P, i32], returns: i32 },
		posix_spawnattr_setsigmask: { args: [P, P], returns: i32 },
		posix_spawnattr_setsigdefault: { args: [P, P], returns: i32 },
		sigemptyset: { args: [P], returns: i32 },
		sigfillset: { args: [P], returns: i32 },
		sigdelset: { args: [P, i32], returns: i32 },
	};
	if (darwin) {
		symbols.__error = { args: [], returns: P };
		symbols.posix_spawn_file_actions_addinherit_np = { args: [P, i32], returns: i32 };
		symbols.proc_listpgrppids = { args: [i32, P, i32], returns: i32 };
		symbols.proc_pidinfo = { args: [i32, i32, u64, P, i32], returns: i32 };
	} else {
		symbols.__errno_location = { args: [], returns: P };
		if (linux) symbols.prctl = { args: [i32, u64, u64, u64, u64], returns: i32 };
	}
	const failures = [];
	for (const name of CONFIG.libcCandidates) {
		try {
			return dlopen(name, symbols).symbols;
		} catch (error) {
			failures.push(name + ": " + error);
		}
	}
	throw new Error("failed to load libc: " + failures.join("; "));
}

function errno() {
	const at = darwin ? libc.__error() : libc.__errno_location();
	return at ? read.i32(at, 0) : -1;
}

const cstr = text => Buffer.from(text + "\\0");

function decodeStatus(status) {
	const low = status & 0x7f;
	if (low === 0) return { code: (status >> 8) & 0xff };
	return { signal: signalNames[low] ?? "SIG" + low };
}

/** Whether pid is this process's child, exited or not: a non-reaping wait, which fails with ECHILD otherwise. */
function isOwnChild(pid) {
	const info = new Uint8Array(128);
	return libc.waitid(P_PID, pid, info, WEXITED | WNOHANG | WNOWAIT) === 0;
}

/**
 * Whether the command is still this process's unreaped child, by a non-reaping wait in the caller's synchronous block:
 * a reap by something else since the last check is seen here, before a signal to G.
 */
function anchorHeld() {
	if (isOwnChild(G)) return true;
	if (errno() === ERR.ECHILD) markAnchorLost();
	return false;
}

// ── The only function that signals. A target that fails its check gets no signal. ──
function send(target, signal) {
	const pid = Math.abs(target);
	const group = target < 0;
	let ok;
	if (!(G > 0) || pid <= 1) ok = false;
	else if (pid === G) ok = !commandReaped && anchorHeld(); // I1: the command, unreaped, anchors G
	else ok = !group && mode === "subreaper" && isOwnChild(pid); // I3: confirmed in this synchronous block
	if (hooks.signalLog) {
		const entry = { target, signal: signalNames[signal], check: group ? "I1" : "I3", ok };
		fs.appendFileSync(hooks.signalLog, JSON.stringify(entry) + "\\n");
	}
	if (ok) libc.kill(target, signal);
}

// ── /proc reads (Linux). Measurement and listing of this process's own children only. ──
function statFields(pid) {
	try {
		const text = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
		return text.slice(text.lastIndexOf(")") + 2).split(" ");
	} catch {
		return undefined;
	}
}

/** Open /proc for listing. Throws if it cannot be opened: that is no listing, not an empty one. */
function openProc() {
	if (hooks.procUnreadable && state === "hard") {
		throw Object.assign(new Error("EACCES: permission denied, opendir '/proc'"), { code: "EACCES" });
	}
	return fs.opendirSync("/proc");
}

/**
 * Visit the next entries of dir, at most MAX_SCAN_ENTRIES in this call, and call visit(pid, fields) for each process
 * among them. Returns true once the listing has ended. The first read of a listing reads all of /proc into memory;
 * the later ones read from there.
 */
function readProc(dir, visit) {
	for (let read = 0; read < MAX_SCAN_ENTRIES; read++) {
		const entry = dir.readSync();
		if (entry === null) return true;
		if (!/^[0-9]+$/.test(entry.name)) continue;
		const fields = statFields(entry.name);
		if (fields) visit(Number(entry.name), fields);
	}
	return false;
}

function closeScan() {
	try {
		scanDir?.closeSync();
	} catch {}
	scanDir = undefined;
}

/**
 * The pids whose parent is pid, from the next part of one listing of /proc. A pass that stops at its limit sets
 * listingPartial and keeps the listing open, so the next pass reads on from where it stopped; a listing that ended or
 * failed is closed, and the next pass opens a fresh one. The report closes a listing still open.
 */
function scanForParent(parent) {
	const found = [];
	let ended;
	try {
		scanDir ??= openProc();
		ended = readProc(scanDir, (pid, fields) => {
			if (Number(fields[1]) === parent) found.push(pid);
		});
	} catch (error) {
		closeScan();
		throw error;
	}
	if (ended) closeScan();
	listingPartial = !ended;
	return found;
}

/** Each parent's children, from one fresh listing of /proc (its first MAX_SCAN_ENTRIES entries). */
function scanParents() {
	const byParent = new Map();
	const dir = openProc();
	try {
		readProc(dir, (pid, fields) => {
			const kids = byParent.get(Number(fields[1]));
			if (kids) kids.push(pid);
			else byParent.set(Number(fields[1]), [pid]);
		});
	} finally {
		dir.closeSync();
	}
	return byParent;
}

/** The pids listed as children of every thread of pid; undefined where the children files cannot be read. */
function listedChildren(pid) {
	if (hooks.procUnreadable && state === "hard") return undefined;
	let threads;
	try {
		threads = fs.readdirSync("/proc/" + pid + "/task");
	} catch {
		return undefined;
	}
	const kids = new Set();
	let readAny = false;
	for (const tid of threads) {
		let text;
		try {
			text = fs.readFileSync("/proc/" + pid + "/task/" + tid + "/children", "utf8");
		} catch {
			continue;
		}
		readAny = true;
		for (const word of text.split(" ")) if (word.trim()) kids.add(Number(word));
	}
	return readAny ? [...kids] : undefined;
}

/**
 * This process's children, from the children file of each of its threads (an orphan can be attached to any), or from
 * a scan of /proc where the kernel has no children files.
 */
function ownChildren() {
	const listed = listedChildren(process.pid);
	if (listed === undefined) return scanForParent(process.pid);
	listingPartial = false;
	return listed;
}

/** The listing the stop sequence acts on: {@link ownChildren}, or none with the hideChildren hook. */
function children() {
	if (hooks.hideChildren) return [];
	const kids = ownChildren();
	if (hooks.foreignPids && state === "hard" && !foreignListed) {
		foreignListed = true;
		kids.push(...hooks.foreignPids);
	}
	return kids;
}

function vmRssBytes(file) {
	try {
		const match = /^VmRSS:\\s+(\\d+) kB$/m.exec(fs.readFileSync(file, "utf8"));
		return match ? Number(match[1]) * 1024 : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resident memory of pid. A process whose main thread exited while other threads run has no VmRSS line of its own:
 * its memory belongs to the address space its threads share, so it is read from the first thread that has one.
 */
function residentBytes(pid) {
	const own = vmRssBytes("/proc/" + pid + "/status");
	if (own !== undefined) return own;
	try {
		for (const tid of fs.readdirSync("/proc/" + pid + "/task")) {
			const shared = vmRssBytes("/proc/" + pid + "/task/" + tid + "/status");
			if (shared !== undefined) return shared;
		}
	} catch {}
	return 0;
}

/**
 * The sum of the resident memory of this process's descendants. A child counts only if it started no earlier than
 * its parent, so a pid that was reused while the walk ran is not counted. Nothing is signalled from the walk. Where
 * the kernel has no children files, one scan of /proc per sample serves the whole walk.
 */
function linuxTreeRss() {
	let total = 0;
	const own = statFields(process.pid);
	if (!own) return 0;
	let byParent;
	const queue = [[process.pid, Number(own[19])]];
	const seen = new Set([process.pid]);
	while (queue.length > 0) {
		const [pid, start] = queue.shift();
		const kids = listedChildren(pid) ?? (byParent ??= scanParents()).get(pid) ?? [];
		for (const kid of kids) {
			if (seen.size > MAX_SCAN_ENTRIES) return total; // seen holds this process and each process sampled
			if (seen.has(kid)) continue;
			const fields = statFields(kid);
			if (!fields || Number(fields[19]) < start) continue;
			seen.add(kid);
			total += residentBytes(kid);
			queue.push([kid, Number(fields[19])]);
		}
	}
	return total;
}

/**
 * macOS: the pids libproc lists in G, zombies among them, or null where the listing failed. libproc returns 0 for a
 * failure (and sets errno), and while the command is not reaped the group is never empty: the command stays in G, as a
 * zombie once it exits. A group that something else's reap of the command emptied reads as a failed listing, which
 * costs at most the rest of the grace.
 */
function darwinGroupMembers() {
	const pids = new Int32Array(4096);
	// libproc's proc_listpgrppids returns the number of pids it wrote (proc_listpids' byte count / sizeof(int)).
	const count = libc.proc_listpgrppids(G, pids, pids.byteLength);
	if (count <= 0) return null;
	return Array.from(pids.subarray(0, Math.min(count, pids.length))).filter(pid => pid > 0);
}

/**
 * macOS: the sum of the resident memory of the members of G (libproc), best effort: a member whose task information
 * does not read (a zombie, or one the kernel does not show this process) counts as none.
 */
function darwinTreeRss() {
	const info = new BigUint64Array(12); // struct proc_taskinfo, 96 bytes
	let total = 0;
	for (const pid of darwinGroupMembers() ?? []) {
		if (libc.proc_pidinfo(pid, 4 /* PROC_PIDTASKINFO */, 0, info, info.byteLength) === info.byteLength) {
			total += Number(info[1]); // pti_resident_size
		}
	}
	return total;
}

function sampleMemory() {
	if (!memorySampled) return;
	const total = linux ? linuxTreeRss() : darwinTreeRss();
	if (total > peak) peak = total;
	if (total > spec.maxTreeRssBytes) requestStop("hard", "memory");
}

/** Ask the kernel's OOM killer to prefer pid to this process (a preference, not a guarantee); pid is its own child. */
function adjustOom(pid) {
	if (!procIdentity || adjusted.has(pid)) return;
	adjusted.add(pid);
	try {
		fs.writeFileSync("/proc/" + pid + "/oom_score_adj", "1000");
	} catch {}
}

// ── Start. ──
/**
 * Open the run's stdin file, then remove it and its private directory: from here on only the descriptor holds the
 * bytes, so no named copy outlives a crash of the host or of this process. If a removal fails, the host removes both
 * once the run settles.
 */
function openStdin() {
	try {
		return fs.openSync(spec.stdinPath, "r");
	} finally {
		try {
			fs.unlinkSync(spec.stdinPath);
			fs.rmdirSync(path.dirname(spec.stdinPath));
		} catch {}
	}
}

function spawnCommand(argv, env) {
	const actions = new Uint8Array(1024);
	const attr = new Uint8Array(1024);
	const mask = new Uint8Array(256);
	const defaults = new Uint8Array(256);
	const check = (rc, step) => {
		if (rc !== 0) throw new Error(step + " failed: " + rc);
	};
	check(libc.posix_spawn_file_actions_init(actions), "posix_spawn_file_actions_init");
	check(libc.posix_spawnattr_init(attr), "posix_spawnattr_init");
	try {
		if (stdinFd === undefined) {
			// Opened O_RDONLY (flags 0).
			const devNull = cstr("/dev/null");
			check(libc.posix_spawn_file_actions_addopen(actions, 0, devNull, 0, 0), "posix_spawn_file_actions_addopen");
		} else {
			// The command gets the open stdin file as its fd 0, and no other descriptor of it.
			check(libc.posix_spawn_file_actions_adddup2(actions, stdinFd, 0), "posix_spawn_file_actions_adddup2");
			if (stdinFd !== 0) {
				check(libc.posix_spawn_file_actions_addclose(actions, stdinFd), "posix_spawn_file_actions_addclose");
			}
		}
		let flags = 0x02 | 0x04 | 0x08; // POSIX_SPAWN_SETPGROUP | SETSIGDEF | SETSIGMASK
		if (darwin) {
			// Close every descriptor but the ones named here: Darwin has no O_CLOEXEC default on inherited fds.
			check(libc.posix_spawn_file_actions_addinherit_np(actions, 1), "posix_spawn_file_actions_addinherit_np");
			check(libc.posix_spawn_file_actions_addinherit_np(actions, 2), "posix_spawn_file_actions_addinherit_np");
			flags |= 0x4000; // POSIX_SPAWN_CLOEXEC_DEFAULT
		}
		check(libc.sigemptyset(mask), "sigemptyset");
		check(libc.sigfillset(defaults), "sigfillset");
		check(libc.sigdelset(defaults, SIG.SIGKILL), "sigdelset");
		check(libc.sigdelset(defaults, SIG.SIGSTOP), "sigdelset");
		check(libc.posix_spawnattr_setsigmask(attr, mask), "posix_spawnattr_setsigmask");
		check(libc.posix_spawnattr_setsigdefault(attr, defaults), "posix_spawnattr_setsigdefault");
		check(libc.posix_spawnattr_setpgroup(attr, 0), "posix_spawnattr_setpgroup");
		check(libc.posix_spawnattr_setflags(attr, flags), "posix_spawnattr_setflags");
		const argvStrings = argv.map(cstr);
		const argvPointers = new BigUint64Array(argvStrings.length + 1);
		argvStrings.forEach((value, i) => (argvPointers[i] = BigInt(ptr(value))));
		const envStrings = env.map(cstr);
		const envPointers = new BigUint64Array(envStrings.length + 1);
		envStrings.forEach((value, i) => (envPointers[i] = BigInt(ptr(value))));
		const pid = new Int32Array(1);
		const rc = libc.posix_spawnp(pid, argvStrings[0], actions, attr, argvPointers, envPointers);
		// The strings must stay alive through the call.
		void argvStrings;
		void envStrings;
		return rc === 0 ? { pid: pid[0] } : { error: errnoNames[rc] ?? "errno " + rc };
	} finally {
		libc.posix_spawn_file_actions_destroy(actions);
		libc.posix_spawnattr_destroy(attr);
		// Only the command keeps a descriptor of the stdin file.
		if (stdinFd !== undefined) fs.closeSync(stdinFd);
	}
}

/** The values of the variables prefix0, prefix1, ... up to the first one missing. */
function listed(prefix) {
	const values = [];
	for (let i = 0; process.env[prefix + i] !== undefined; i++) values.push(process.env[prefix + i]);
	return values;
}

function start() {
	spec = JSON.parse(process.env[CONFIG.specEnv] ?? "null");
	if (!spec) throw new Error("missing run spec");
	spec.argv = listed(CONFIG.argPrefix);
	if (spec.argv.length === 0) throw new Error("missing run spec");
	const env = listed(CONFIG.envPrefix);
	if (spec.stdinPath) {
		try {
			stdinFd = openStdin();
		} catch (error) {
			spawnError = error?.code ?? String(error);
			return report();
		}
	}
	libc = loadLibc();
	if (linux) {
		// /proc numbers processes as the PID namespace it was mounted in does; kill, waitpid and fork use this
		// process's own. A /proc number is used only when the two agree.
		try {
			procIdentity = fs.readlinkSync("/proc/self") === String(process.pid) && fs.existsSync("/proc/self/task");
		} catch {}
	}
	memorySampled = linux ? procIdentity : darwin;
	if (mode === "subreaper" && (!procIdentity || libc.prctl(36 /* PR_SET_CHILD_SUBREAPER */, 1, 0, 0, 0) !== 0)) {
		mode = "group";
	}
	if (linux && inputs.has("pdeathsig")) libc.prctl(1 /* PR_SET_PDEATHSIG */, SIG.SIGUSR2, 0, 0, 0);
	try {
		process.chdir(spec.cwd);
	} catch (error) {
		spawnError = error?.code ?? String(error);
		return report();
	}
	// One synchronous block from here to the spawn: a stop or a host death that came first means no command starts;
	// one that comes after runs its handler in a later turn, when G is set.
	if (inputs.has("ppid") && libc.getppid() !== spec.hostPid) stopCause ??= "host-gone";
	if (stopCause !== undefined) return report();
	if (hooks.pauseBeforeSpawn) {
		fs.writeFileSync(hooks.pauseBeforeSpawn.file, "");
		Bun.sleepSync(hooks.pauseBeforeSpawn.ms);
	}
	const started = spawnCommand(spec.argv, env);
	if (started.error) {
		spawnError = started.error;
		return report();
	}
	G = started.pid;
	state = "running";
	adjustOom(G);
	if (connected) {
		try {
			process.send({ t: "launched", pid: G, mode });
		} catch {}
	}
	// A host that died between the check above and the spawn: the command is ended at once.
	if (inputs.has("ppid") && libc.getppid() !== spec.hostPid) {
		stopCause ??= "host-gone";
		return startHard();
	}
	deadlineTimer = setTimeout(() => requestStop("polite", "deadline"), Math.min(spec.timeoutMs, ${MAX_TIMER_MS}));
	ticker = setInterval(tick, 10);
}

function otherChildren() {
	return children().filter(pid => pid !== G);
}

function commandHasExited() {
	if (commandExited) return true;
	const info = new Uint8Array(128);
	if (libc.waitid(P_PID, G, info, WEXITED | WNOHANG | WNOWAIT) === 0) {
		commandExited = new DataView(info.buffer).getInt32(SI_PID_OFFSET, true) === G;
	} else if (errno() === ERR.ECHILD) {
		loseAnchor();
	}
	return commandExited;
}

/**
 * Something else reaped the command, so G may name another group: no group signal is sent from here on, the sweep
 * signals only confirmed children, and the supervisor reports failure.
 */
function markAnchorLost() {
	commandReaped = true;
	anchorLost = true;
	scriptError ??= "the command's process was reaped by something else, so its process group was not signalled";
	stopCause ??= "supervisor-error";
}

function loseAnchor() {
	markAnchorLost();
	startHard();
}

function tick() {
	if (state !== "running" && state !== "polite") return;
	ticks++;
	if (hooks.tickThrow && ticks === 50) throw new Error("planted error in the supervisor's tick");
	if (hooks.stealAnchor) libc.waitpid(G, null, WNOHANG);
	if (ticks % 25 === 0) {
		if (inputs.has("ppid") && libc.getppid() !== spec.hostPid) requestStop("hard", "host-gone");
		if (state === "hard") return;
		sampleMemory();
		if (state === "hard") return;
		if (mode === "subreaper") {
			// Reap orphans that exited, so they do not pile up as zombies; never waitpid(-1), which would reap G.
			for (const pid of otherChildren()) {
				adjustOom(pid);
				if (libc.waitpid(pid, null, WNOHANG) === pid) adjusted.delete(pid);
			}
		}
	}
	const exited = commandHasExited();
	if (exited && hooks.stealAnchorAfterExit) libc.waitpid(G, null, WNOHANG);
	if (state === "hard") return; // the anchor was lost
	if (state === "running") {
		if (!exited) return;
		if (mode === "subreaper" && otherChildren().length > 0) startPolite(hooks.leftoverGraceMs ?? CONFIG.defaultLeftoverGraceMs);
		else startHard();
		return;
	}
	// polite: the grace ends at its time, or once the command exited and no other process is left to stop: (subreaper)
	// no other child, (macOS) no other member of G; a group that cannot be listed waits out the grace
	if (performance.now() >= graceUntil || (exited && !othersLeft())) startHard();
}

/**
 * Whether a process other than the command may still be running for the polite stop to wait for. On macOS a member
 * counts whether or not its task information reads: the kernel can refuse that by effective user id to a process that
 * may still signal the member by its real or saved one. A listed zombie costs at most the rest of the grace.
 */
function othersLeft() {
	if (mode === "subreaper") return otherChildren().length > 0;
	if (!darwin) return false;
	const members = darwinGroupMembers();
	return members === null || members.some(pid => pid !== G);
}

function startPolite(graceMs) {
	state = "polite";
	graceUntil = performance.now() + graceMs;
	if (hooks.clockJumpBack) {
		const wallClock = Date.now;
		Date.now = () => wallClock() - 3_600_000;
	}
	if (!politeSent) {
		politeSent = true;
		send(-G, SIG.SIGTERM); // I1: the command is not reaped yet
	}
}

function startHard() {
	if (state === "hard" || state === "reporting") return;
	state = "hard";
	noticeStop(); // a stop of the supervisor's own (an error, a lost anchor, the host gone at the spawn)
	clearTimeout(deadlineTimer);
	clearInterval(ticker);
	hardStop().then(report, error => {
		scriptError ??= String(error?.stack ?? error);
		report();
	});
}

function nextPause(pause) {
	return hooks.sweepPauseMs ?? Math.min(pause * 2, 50);
}

/** Reap the command once it is dead; from here on no group signal is sent (I2). */
async function reapCommand() {
	if (anchorLost) return null;
	const status = new Int32Array(1);
	for (let pause = hooks.sweepPauseMs ?? 1; ; pause = nextPause(pause)) {
		const reaped = libc.waitpid(G, status, WNOHANG);
		if (reaped === G) {
			commandReaped = true;
			if (hooks.signalLog) fs.appendFileSync(hooks.signalLog, JSON.stringify({ reaped: G }) + "\\n");
			return decodeStatus(status[0]);
		}
		if (reaped < 0) {
			const error = errno();
			if (error === ERR.EINTR) continue;
			if (error === ERR.ECHILD) {
				markAnchorLost();
				return null;
			}
			throw new Error("waitpid of the command failed: " + (errnoNames[error] ?? error));
		}
		await Bun.sleep(pause);
	}
}

/** waitpid(-1, WNOHANG) until it reports a live child (live) or none (ECHILD). */
function reapAll() {
	for (;;) {
		const reaped = libc.waitpid(-1, null, WNOHANG);
		if (reaped > 0) {
			adjusted.delete(reaped);
			continue;
		}
		if (reaped === 0) return "live";
		const error = errno();
		if (error === ERR.EINTR) continue;
		return error === ERR.ECHILD ? "ECHILD" : "live";
	}
}

/** Count a failed pass of the hard stop's sweep, which is then tried again; too many end the supervisor. */
function sweepFailed(error) {
	sweepFailures++;
	if (sweepFailures >= MAX_SWEEP_FAILURES) {
		throw new Error("the hard stop could not finish: " + sweepFailures + " passes failed; last: " + String(error?.stack ?? error));
	}
}

function plantedSweepError() {
	if (hooks.sweepThrow === "always" || (hooks.sweepThrow === "once" && sweepFailures === 0)) {
		throw new Error("planted error in the hard stop's sweep");
	}
}

async function hardStop() {
	send(-G, SIG.SIGKILL); // I1: the command is not reaped yet
	send(G, SIG.SIGKILL); // I3: the command, in case it left G
	if (mode !== "subreaper") {
		exitStatus = await reapCommand();
		return;
	}
	for (let pause = hooks.sweepPauseMs ?? 1; ; pause = nextPause(pause)) {
		// H1: this process's children other than the command, one generation at a time
		try {
			plantedSweepError();
			const kids = otherChildren();
			if (kids.length === 0 && !listingPartial) break;
			for (const pid of kids) send(pid, SIG.SIGKILL); // I3
			for (const pid of kids) libc.waitpid(pid, null, WNOHANG);
			swept += kids.length;
		} catch (error) {
			sweepFailed(error); // H1
		}
		await Bun.sleep(pause);
	}
	exitStatus = await reapCommand(); // H2
	for (let pause = hooks.sweepPauseMs ?? 1; ; pause = nextPause(pause)) {
		// H3. Only ECHILD ends the sweep: a child the listing missed, or one that left its session, is still a
		// descendant of this subreaper and becomes its child once its parent dies.
		try {
			plantedSweepError();
			if (reapAll() === "ECHILD") return;
			let kids = children();
			if (kids.length === 0) kids = scanForParent(process.pid);
			for (const pid of kids) send(pid, SIG.SIGKILL); // I3
			swept += kids.length;
		} catch (error) {
			sweepFailed(error); // H3
		}
		await Bun.sleep(pause);
	}
}

// ── Report, then exit. ──
function report() {
	if (state === "reporting") return;
	if (hooks.holdReport && !fs.existsSync(hooks.holdReport)) return void setTimeout(report, 5);
	closeScan(); // every end of this process comes through here: finish() runs only once the report is made
	state = "reporting";
	clearTimeout(deadlineTimer);
	clearInterval(ticker);
	const done = {
		t: "done",
		exit: exitStatus,
		stopped: stopCause,
		spawnError,
		peakTreeRssBytes: peak,
		memorySampled,
		mode,
		swept,
	};
	if (scriptError) done.error = scriptError;
	if (!connected) return finish();
	try {
		process.send(done);
	} catch {
		return finish();
	}
	setTimeout(finish, 2000);
}

function finish() {
	if (finishing) return;
	finishing = true;
	process.exit(scriptError ? 70 : 0);
}

try {
	start();
} catch (error) {
	onScriptError(error);
}
`;
}

let productionScript: string | undefined;

/**
 * A reader of one output stream that keeps at most `limit` bytes in one buffer and then reads on, discarding, until
 * end of file. A stream of exactly `limit` bytes is kept whole; one byte more is truncated.
 */
class CappedCollector {
	#buffer: Uint8Array;
	held = 0;
	truncated = false;
	readonly ended: Promise<void>;
	readonly #cancel: () => void;

	constructor(
		stream: ReadableStream<Uint8Array>,
		readonly limit: number,
		onCap: () => void,
		onHeld?: (bytes: number) => void,
	) {
		this.#buffer = new Uint8Array(Math.min(limit, COLLECTOR_INITIAL_BYTES));
		const reader = stream.getReader();
		this.#cancel = () => {
			reader.cancel().catch(() => {});
		};
		this.ended = (async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) return;
					if (this.truncated) continue;
					const room = this.limit - this.held;
					if (value.byteLength > room) {
						this.#keep(value.subarray(0, Math.max(room, 0)));
						this.truncated = true;
						onHeld?.(this.held);
						onCap();
						continue;
					}
					this.#keep(value);
					onHeld?.(this.held);
				}
			} catch {
				// A cancelled or failed read ends the collection; the bytes kept so far stand.
			}
		})();
	}

	#keep(bytes: Uint8Array): void {
		const needed = this.held + bytes.byteLength;
		if (needed > this.#buffer.byteLength) {
			const grown = new Uint8Array(Math.min(this.limit, Math.max(needed, this.#buffer.byteLength * 2)));
			grown.set(this.#buffer.subarray(0, this.held));
			this.#buffer = grown;
		}
		this.#buffer.set(bytes, this.held);
		this.held = needed;
	}

	cancel(): void {
		this.#cancel();
	}

	text(): string {
		return new TextDecoder().decode(this.#buffer.subarray(0, this.held));
	}
}

/**
 * Run `argv` bounded by `options`; see the module comment. Resolves for every outcome, and rejects only if the
 * supervisor process cannot be started. A caller signal that is already aborted starts nothing.
 *
 * On abort the host asks the supervisor for one polite stop, and the call settles only once the supervisor has
 * exited, that is, once the run's processes are gone (Linux) or its process group is (elsewhere), or at the host's
 * backstop, 10 s after the deadline and grace, with the supervisor reported as failed and its later report in
 * {@link BoundedRunResult.lateSupervisor}.
 */
export function runBounded(argv: string[], options: BoundedRunOptions): Promise<BoundedRunResult> {
	if (options.signal?.aborted) {
		return Promise.resolve({
			stdout: "",
			stderr: "",
			stdoutTruncated: false,
			stderrTruncated: false,
			exit: null,
			stopped: "cancel",
			supervisor: "ok",
		});
	}
	if (process.platform !== "linux" && process.platform !== "darwin") return runWithoutSupervisor(argv, options);
	return runSupervised(argv, options);
}

function runSupervised(argv: string[], options: BoundedRunOptions): Promise<BoundedRunResult> {
	const { signal, testHooks } = options;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const commandEnv = options.env ?? Bun.env;
	// The command's stdin bytes go in a file of a temporary directory, which the supervisor removes once it has opened
	// the file, and this host when the run settles if the supervisor did not. The supervisor opens it from a directory
	// of its own, so its path is absolute even when TMPDIR is relative to this process's directory.
	const stdinDir =
		options.stdin === undefined ? undefined : TempDir.createSync(path.resolve(os.tmpdir(), "omp-run-stdin-"));
	const spec: SupervisorSpec = {
		cwd: options.cwd,
		timeoutMs: options.timeoutMs,
		maxTreeRssBytes: options.maxTreeRssBytes,
		graceMs,
		hostPid: process.pid,
		stdinPath: stdinDir?.join("stdin"),
	};
	// The supervisor's own environment holds none of the caller's variables but PATH, which posix_spawnp searches.
	const env: Record<string, string> = { BUN_BE_BUN: "1", [SPEC_ENV]: JSON.stringify(spec) };
	if (typeof commandEnv.PATH === "string") env.PATH = commandEnv.PATH;
	let count = 0;
	for (const [key, value] of Object.entries(commandEnv)) {
		if (typeof value === "string") env[`${ENV_PREFIX}${count++}`] = `${key}=${value}`;
	}
	for (const [index, arg] of argv.entries()) env[`${ARG_PREFIX}${index}`] = arg;
	const script = testHooks?.supervisorScript ?? (productionScript ??= createSupervisorScript());
	const report = Promise.withResolvers<DoneMessage>();
	let done: DoneMessage | undefined;
	// Synchronous up to here and through the spawn, so the supervisor exists when this function returns.
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		// Only this user can enter the directory (`mkdtemp`) and read the file.
		if (spec.stdinPath) fs.writeFileSync(spec.stdinPath, options.stdin ?? "", { mode: 0o600, flag: "wx" });
		proc = Bun.spawn([process.execPath, ...SUPERVISOR_BUN_FLAGS, "-e", script], {
			cwd: SUPERVISOR_CWD,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			detached: true,
			windowsHide: true,
			serialization: "json",
			ipc(message) {
				if (message?.t === "stopping") return hearStop((message as StoppingMessage).cause);
				if (message?.t !== "done" || done) return;
				done = message as DoneMessage;
				report.resolve(done);
				trySend({ t: "ack" });
			},
		});
	} catch (error) {
		stdinDir?.[Symbol.dispose]();
		throw error;
	}
	const trySend = (message: object) => {
		try {
			proc.send(message);
		} catch {
			// The channel closed: the supervisor has exited or is exiting.
		}
	};
	let stopHeard = false;
	let settled = false;
	const hearStop = (cause: BoundedRunStop) => {
		if (stopHeard || settled) return;
		stopHeard = true;
		options.onStop?.(cause);
	};
	let outputStopSent = false;
	const outputStop = () => {
		if (outputStopSent) return;
		outputStopSent = true;
		hearStop("output");
		trySend({ t: "stop", kind: "hard", cause: "output" });
	};
	const stdout = new CappedCollector(
		proc.stdout,
		options.maxStdoutBytes,
		outputStop,
		testHooks?.onHeldBytes && (bytes => testHooks.onHeldBytes?.("stdout", bytes)),
	);
	const stderr = new CappedCollector(
		proc.stderr,
		options.maxStderrBytes,
		outputStop,
		testHooks?.onHeldBytes && (bytes => testHooks.onHeldBytes?.("stderr", bytes)),
	);
	const onAbort = () => trySend({ t: "stop", kind: "polite", cause: "cancel" });
	signal?.addEventListener("abort", onAbort, { once: true });

	return (async () => {
		const backstop = Promise.withResolvers<"backstop">();
		const backstopTimer = setTimeout(
			() => backstop.resolve("backstop"),
			Math.min(options.timeoutMs + graceMs + BACKSTOP_SLACK_MS, MAX_TIMER_MS),
		);
		try {
			const first = await Promise.race([proc.exited.then(() => "exited" as const), backstop.promise]);
			if (first === "backstop") {
				// The supervisor did not end the run in time (a process stuck in uninterruptible sleep, or a stopped
				// supervisor). Stop waiting, and drop the output. The channel stays open: a hard stop waits in it for a
				// supervisor that runs again, whose report then confirms the run's end through `lateSupervisor`. The
				// handle is unreferenced, so this process can still exit, which the supervisor takes as a hard stop.
				// No signal.
				stdout.cancel();
				stderr.cancel();
				trySend({ t: "stop", kind: "hard", cause: "deadline" });
				proc.unref();
				const lateSupervisor = proc.exited.then(async () => {
					await Promise.race([report.promise, Bun.sleep(REPORT_WAIT_MS)]);
					return supervisorOutcome();
				});
				return { ...result({ failed: "the supervisor did not finish its stop" }), lateSupervisor };
			}
			await Promise.all([
				Promise.race([report.promise, Bun.sleep(REPORT_WAIT_MS)]),
				Promise.race([Promise.all([stdout.ended, stderr.ended]), Bun.sleep(DRAIN_AFTER_EXIT_MS)]).then(() => {
					stdout.cancel();
					stderr.cancel();
				}),
			]);
			return result(supervisorOutcome());
		} finally {
			settled = true;
			clearTimeout(backstopTimer);
			signal?.removeEventListener("abort", onAbort);
			stdinDir?.[Symbol.dispose]();
		}
	})();

	function supervisorOutcome(): BoundedRunResult["supervisor"] {
		if (proc.signalCode) return { failed: `the supervisor was killed by ${proc.signalCode}` };
		if (proc.exitCode === 70)
			return { failed: `the supervisor's script failed${done?.error ? `: ${done.error}` : ""}` };
		if (proc.exitCode !== 0) return { failed: `the supervisor exited with code ${proc.exitCode}` };
		if (!done) return { failed: "the supervisor exited without a report" };
		return "ok";
	}

	function result(supervisor: BoundedRunResult["supervisor"]): BoundedRunResult {
		return {
			stdout: stdout.text(),
			stderr: stderr.text(),
			stdoutTruncated: stdout.truncated,
			stderrTruncated: stderr.truncated,
			exit: done?.exit ?? null,
			// The host's own collectors decide truncation: the supervisor may have reported before the stop came.
			stopped: done?.stopped ?? (stdout.truncated || stderr.truncated ? "output" : undefined),
			spawnError: done?.spawnError,
			supervisor,
			peakTreeRssBytes: done?.peakTreeRssBytes,
			memorySampled: done?.memorySampled,
			mode: done?.mode,
		};
	}
}

/**
 * The stop of the native handle of a run's command that the run without a supervisor uses: the walk of its tree.
 *
 * @internal
 */
export type TreeHandle = Pick<Process, "killTree">;

/**
 * Windows (and any system other than Linux and macOS): no process groups and no `posix_spawn`, so a stop ends the
 * process tree that the native walk (`Process`, `@oh-my-pi/pi-natives`) finds under the command. Every stop (the
 * deadline, a cancel or an output cap) walks the tree from the handle taken at the spawn, also once the command has
 * exited, and a later stop walks it again. No memory cap, and the host's death leaves the run running. Runs on Linux
 * and macOS call no native code. The run ends at the command's own exit: a process it left that holds the output pipes
 * gets the same short drain as on Linux and macOS, after which both pipes are cancelled, so that process does not keep
 * the caller's process alive. A command that cannot start is reported through `spawnError`, as on Linux and macOS.
 *
 * @internal Exported for tests, which run it on Linux; `pin` stands in for the native handle there.
 */
export async function runWithoutSupervisor(
	argv: string[],
	options: BoundedRunOptions,
	pin: (pid: number) => TreeHandle | null = pid => Process.fromPid(pid),
): Promise<BoundedRunResult> {
	let proc: Bun.Subprocess<"ignore" | Buffer, "pipe", "pipe">;
	try {
		proc = Bun.spawn(argv, {
			cwd: options.cwd,
			env: options.env ?? Bun.env,
			// Bun writes the bytes through a pipe as the command reads them.
			stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
	} catch (error) {
		// Here the command itself could not start (no supervisor is between them).
		return {
			stdout: "",
			stderr: "",
			stdoutTruncated: false,
			stderrTruncated: false,
			exit: null,
			spawnError: (error as NodeJS.ErrnoException).code ?? String(error),
			supervisor: "ok",
		};
	}
	// A native handle taken at once pins the command's identity (on Windows it keeps the pid reserved after the exit),
	// so the stop's tree walk stays on the run's processes; without one, the stop signals the command alone.
	let root: TreeHandle | null = null;
	try {
		root = pin(proc.pid);
	} catch {}
	let stopped: BoundedRunStop | undefined;
	// Every stop walks the tree through the retained handle. A stop can come after the command exited (the deadline or
	// a cancel before the run saw the exit, an output stop in the drain): the native terminate() then returns at once,
	// but the walk still finds what the command left (Windows keeps parent ids). A later stop walks again, for what an
	// earlier walk did not end; the first cause is the one reported.
	const stop = (cause: BoundedRunStop) => {
		if (stopped === undefined) options.onStop?.(cause);
		stopped ??= cause;
		if (!root) proc.kill();
		else {
			try {
				root.killTree();
			} catch {
				proc.kill();
			}
		}
	};
	const outputStop = () => stop("output");
	// The collectors are the only readers of the pipes, so cancelling them below releases both.
	const stdout = new CappedCollector(proc.stdout, options.maxStdoutBytes, outputStop);
	const stderr = new CappedCollector(proc.stderr, options.maxStderrBytes, outputStop);
	const deadline = setTimeout(() => stop("deadline"), Math.min(options.timeoutMs, MAX_TIMER_MS));
	const onAbort = () => stop("cancel");
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await proc.exited;
	} finally {
		clearTimeout(deadline);
		options.signal?.removeEventListener("abort", onAbort);
	}
	await Promise.race([Promise.all([stdout.ended, stderr.ended]), Bun.sleep(DRAIN_AFTER_EXIT_MS)]);
	stdout.cancel();
	stderr.cancel();
	return {
		stdout: stdout.text(),
		stderr: stderr.text(),
		stdoutTruncated: stdout.truncated,
		stderrTruncated: stderr.truncated,
		exit:
			typeof proc.signalCode === "string"
				? { signal: proc.signalCode }
				: proc.exitCode === null
					? null
					: { code: proc.exitCode },
		stopped,
		supervisor: "ok",
	};
}
