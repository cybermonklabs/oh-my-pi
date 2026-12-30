/**
 * A temporary directory of each test file's own, and a check that the file left the system's as it found it.
 * `scripts/test-preload.ts` calls {@link startTempGuard} before anything reads the temporary directory.
 *
 * Every test process on a machine shares the system's temporary directory, so a test that names a fixed path
 * there (a literal `/tmp/...`, or `os.tmpdir()` with a fixed name), or that reaches code which sweeps it, can
 * collide with another process or depend on what another left. So TMPDIR names a new directory,
 * `omp-test-tmp-<euid>/<12 hex>` in the system's, removed when the file ends. It goes into `process.env` and the
 * C environment, which `os.tmpdir()` (read at each call), native code and every child the file starts read.
 * Bun runs the preload once for each test file under `--isolate` and `--parallel` (which implies it), each time
 * with the environment the process started with, so each file gets its own; without `--isolate` it runs once,
 * and the files of the process share one (Bun 1.4.5, measured). Every file's directory is in the one
 * `omp-test-tmp-<euid>`, so a file that starts and ends while another runs does not change the system's directory
 * in the other's window.
 *
 * The check lists every entry under the system's temporary directory (`/tmp`, and the directory TMPDIR named
 * when the process started when that is another) with its kind, owner, inode, size, and modification and change
 * times, before the file loads and again after its last hook. It fails the file for what a test left: each entry
 * of the file's own user that is there after the last hook and was made, replaced, or (but for a directory)
 * changed in between. It does not fail the file for:
 * - An entry another user owns. A test runs as its own user, and in a sticky `/tmp` it can neither make nor remove
 *   an entry of another user. On a GitHub Actions runner systemd makes and removes root's `systemd-private-*`
 *   directories there while the tests run.
 * - An entry gone by the check: one removed, or made and removed again. It leaves nothing behind, and another
 *   process may have removed it. So a directory's own times, `/tmp`'s among them, are not judged either: they
 *   move when an entry comes or goes in it.
 * The check does not see:
 * - The guard's own directory, `omp-test-tmp-<euid>` at the top of a listed directory, and what it holds: the
 *   files' own directories (each removed by its file's guard when the file ends) and the window log. Only that
 *   exact name is skipped: an entry whose name merely starts the same way is listed.
 * - What a directory this user cannot read holds. Its own entry is listed.
 * - Part of `/tmp/omp-<euid>`, where the runtime binds a Unix socket whose path is too long: the directory's own
 *   entry, its sockets and their bind locks, see {@link socketRelocationDir}.
 * - The desktop input lock the runtime keeps in `/tmp`, see {@link desktopInputLock}.
 * `OMP_TEST_SYSTEM_TMPDIRS` names the listed directories, so a `bun test` a test starts, which inherits the
 * file's own directory as TMPDIR, lists the same ones. A test that runs the guard on directories of its own
 * names them there, and the last one stands for `/tmp`. `OMP_TEST_TEMP_GUARD_UID` names the user id whose
 * entries count, for a test of the check: a test cannot make an entry of another user, so it names another id.
 *
 * Other programs on a developer's machine change the system's temporary directory too, with entries of the same
 * user that cannot be told from a test's, so the check runs only on a GitHub Actions runner
 * (`GITHUB_ACTIONS=true`), or when `OMP_TEST_TEMP_GUARD=1` (the repository's other CI sets it). There too the
 * directory is not the run's alone: the runner's services make and remove entries of other users in it, which the
 * rules above leave out. It does not read `CI`: omp exports `CI=true` to every command an agent runs, and agents
 * share the machine's temporary directory with each other. `OMP_TEST_TEMP_GUARD=0` turns it off; the directory of
 * the file's own stays. Each file records its window (file, process, start and end) in
 * `omp-test-tmp-<euid>/windows`, whether or not the check runs. When it runs, a change fails every file whose
 * window holds it, and the failure names the other files whose windows overlap its own: in a run of parallel files
 * any of them may have made it, and the check does not guess which. A file whose process is killed before its
 * last hook records no end and does not remove its own directory; {@link readWindows}, which each file runs as it
 * starts, records an end for it and removes its directory whether or not the check runs, and removes the records
 * that can overlap no window still running or yet to start.
 */
import { afterAll } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The user every entry this process makes belongs to: its effective user, not its real one, which a
 * set-user-id program runs with and which owns nothing the process writes. Undefined where a process has no
 * user id (Windows).
 */
function ownUserId(): number | undefined {
	return process.geteuid?.() ?? process.getuid?.();
}

/** The guard's own directory at the top of a listed directory, the one name the check does not list there. */
const GUARD_DIR = `omp-test-tmp-${ownUserId() ?? "user"}`;

/** The listed directories, `path.delimiter` between them; the guard's own go in the first. */
const SYSTEM_TMPDIRS = "OMP_TEST_SYSTEM_TMPDIRS";

/** The user id whose entries the check judges, for a test of the check; this process's own when unset. */
const OWNER = "OMP_TEST_TEMP_GUARD_UID";

/** How many changes a failure lists before it counts the rest. */
const LISTED_CHANGES = 40;

/** The bind lock of a relocated socket: `<hash16>.sock.bind.lock` (`unix_endpoint` and `bind_lock_path`). */
const RELOCATED_BIND_LOCK = /^[0-9a-f]{16}\.sock\.bind\.lock$/;

/**
 * How long after its end a window's record stays in the log at least. A window takes its start time a moment
 * before its record is in the log, so a record that ended just now may overlap a window whose record is not there
 * yet; a minute covers that moment on a loaded machine.
 */
const RECORD_GRACE_MS = 60_000;

/** No test file runs a day: a record that old is removed whatever it says (its process id may have been reused). */
const RECORD_LIFETIME_MS = 24 * 60 * 60 * 1000;

interface Entry {
	kind: "directory" | "file" | "symlink" | "other";
	uid: number;
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

interface Window {
	file: string;
	pid: number;
	/** When process `pid` started, as {@link processStart} reads it; absent where it cannot be read. */
	pidStart?: string;
	/** The file's own temporary directory, which its process removes when the file ends. */
	dir?: string;
	start: number;
	end?: number;
	/** The process was gone before it recorded its end: `end` is when that was found, not when it ended. */
	killed?: boolean;
}

/** Sets or removes a variable in the C environment, which `process.env` does not reach. */
export type SetProcessEnvironment = (name: string, value: string | undefined) => void;

/** Whether the check runs, from `OMP_TEST_TEMP_GUARD` and `GITHUB_ACTIONS`; never from `CI` (see the header). */
function checkRuns(env: NodeJS.ProcessEnv): boolean {
	const setting = env.OMP_TEST_TEMP_GUARD?.trim();
	if (setting === "1") return true;
	if (setting === "0") return false;
	return env.GITHUB_ACTIONS?.trim().toLowerCase() === "true";
}

/**
 * The user whose entries the check judges: the one {@link OWNER} names, else the user this process's entries
 * belong to ({@link ownUserId}). Undefined where a process has no user id (Windows): then every entry counts.
 */
function ownUser(env: NodeJS.ProcessEnv): number | undefined {
	const named = env[OWNER]?.trim();
	if (!named) return ownUserId();
	if (!/^\d+$/.test(named)) throw new Error(`${OWNER} must be a user id, not ${JSON.stringify(named)}`);
	return Number(named);
}

/** The device and inode of a directory: what makes two paths one directory. */
export type DirectoryIdentity = (dir: string) => { dev: bigint; ino: bigint };

/**
 * `dirs` by their real paths, each directory once, in their order: two paths name one directory when they have
 * the same device and inode, which a bind mount gives two different real paths. A directory that does not exist
 * is left out: it holds nothing a test could have left.
 */
export function distinctDirectories(
	dirs: readonly string[],
	identify: DirectoryIdentity = dir => fs.statSync(dir, { bigint: true }),
): string[] {
	const byIdentity = new Map<string, string>();
	for (const dir of dirs) {
		try {
			const real = fs.realpathSync(dir);
			const { dev, ino } = identify(real);
			const key = `${dev}:${ino}`;
			if (!byIdentity.has(key)) byIdentity.set(key, real);
		} catch {
			// Not there.
		}
	}
	return [...byIdentity.values()];
}

/**
 * The directories to list: `systemDir`, and `/tmp` after it on a POSIX system, each by its real path, each once.
 * A directory inside another is listed on its own and skipped by the walk of the one that holds it, so the
 * guard's directories at its top are known as such.
 */
function listedDirectories(systemDir: string): string[] {
	return distinctDirectories(process.platform === "win32" ? [systemDir] : [systemDir, "/tmp"]);
}

/**
 * The directory omp's native IPC binds a Unix socket in when the socket's own path would not fit `sun_path`
 * (`relocation_dir` in `crates/pi-natives/src/ipc/endpoint.rs`): `/tmp/omp-<euid>`, here `omp-<euid>` in the last
 * of `roots`, which stands for `/tmp`. It is fixed whatever TMPDIR names because every process that binds or dials
 * an endpoint must compute the same path from the endpoint's directory and name: under a per-process TMPDIR a
 * dialer would compute another path than the binder and could not connect. So a test of a long socket path cannot
 * keep that socket in its own directory, and the guard lists this directory only in part:
 * - Its own entry is not listed: the first bind of a long socket path on the machine makes it, and it stays for
 *   the binds after.
 * - Its sockets are not listed: each is named by a hash of its directory and name, so files whose sockets'
 *   directories are in their own temporary directories do not meet there. `packages/natives/test/ipc.test.ts`
 *   checks that a closed listener removes its socket; a socket a test never closes is not seen.
 * - The bind lock of each socket, a regular file named `<hash16>.sock.bind.lock`, is not listed: a bind makes it
 *   and removes it again while it binds, so another file's bind can make or remove it in any file's window.
 *   `packages/natives/test/ipc.test.ts` checks that a bind, relocated or not, leaves no lock.
 * Every other entry in it is listed as anywhere else: a file of another name, or a symbolic link at a lock's path.
 */
function socketRelocationDir(roots: readonly string[]): string | undefined {
	const euid = process.geteuid?.();
	const tmp = roots.at(-1);
	if (euid === undefined || tmp === undefined) return undefined;
	return path.join(tmp, `omp-${euid}`);
}

/**
 * The lock file omp's native desktop control takes for input (`KernelLease` in
 * `crates/pi-natives/src/desktop/control.rs`): `/tmp/pi-desktop-input-<euid>.lock`, here in the last of `roots`. It
 * is one fixed inode for each login user, so that hosts started on their own all lock the same file, and it is
 * never removed: removing a locked file would let a second host lock a new one beside it. A test that takes desktop
 * input leaves it the first time. Its entry is not listed; anything else of that name's directory is.
 */
function desktopInputLock(roots: readonly string[]): string | undefined {
	const euid = process.geteuid?.();
	const tmp = roots.at(-1);
	if (euid === undefined || tmp === undefined) return undefined;
	return path.join(tmp, `pi-desktop-input-${euid}.lock`);
}

function entryOf(stats: fs.Stats): Entry {
	return {
		kind: stats.isDirectory() ? "directory" : stats.isSymbolicLink() ? "symlink" : stats.isFile() ? "file" : "other",
		uid: stats.uid,
		ino: stats.ino,
		size: stats.size,
		mtimeMs: stats.mtimeMs,
		ctimeMs: stats.ctimeMs,
	};
}

/**
 * Every entry under `roots`, without following links, except the guard's own directory at a root's top, part of
 * {@link socketRelocationDir}, and {@link desktopInputLock}. What a directory this user cannot read holds is not
 * listed; its own entry is.
 */
function list(roots: readonly string[]): Map<string, Entry> {
	const entries = new Map<string, Entry>();
	const rootSet = new Set(roots);
	const relocated = socketRelocationDir(roots);
	const desktopLock = desktopInputLock(roots);
	const visit = (dir: string) => {
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const child = path.join(dir, name);
			// The guard's own directory, which holds the files' own directories and the window log: not walked.
			if (rootSet.has(dir) && name === GUARD_DIR) continue;
			// Another listed directory is walked on its own.
			if (rootSet.has(child)) continue;
			let stats: fs.Stats;
			try {
				stats = fs.lstatSync(child);
			} catch {
				// Removed between the read of its directory and now: the next listing tells.
				continue;
			}
			// The socket relocation directory: its own entry is not listed, and what it holds is, but for its
			// sockets and their bind locks.
			if (child === relocated) {
				if (stats.isDirectory()) visit(child);
				continue;
			}
			if (dir === relocated && (stats.isSocket() || (stats.isFile() && RELOCATED_BIND_LOCK.test(name)))) continue;
			// The desktop input lock, see desktopInputLock.
			if (child === desktopLock) continue;
			const childEntry = entryOf(stats);
			entries.set(child, childEntry);
			if (childEntry.kind === "directory") visit(child);
		}
	};
	for (const root of roots) {
		try {
			entries.set(root, entryOf(fs.lstatSync(root)));
		} catch {
			continue;
		}
		visit(root);
	}
	return entries;
}

function describeEntry(entry: Entry): string {
	return entry.kind === "file" ? `file, ${entry.size} bytes` : entry.kind;
}

/**
 * What a test left, one line each: each entry of `owner` (every entry when it is undefined) that is in `after` and
 * was not in `before`, or was replaced, or, but for a directory, changed. What another user owns, what is gone by
 * `after`, and a directory's own times are not judged (see the header).
 */
function compare(before: Map<string, Entry>, after: Map<string, Entry>, owner: number | undefined): string[] {
	const lines: string[] = [];
	for (const [file, now] of after) {
		if (owner !== undefined && now.uid !== owner) continue;
		const was = before.get(file);
		if (was === undefined) {
			lines.push(`made     ${file} (${describeEntry(now)})`);
		} else if (now.kind !== was.kind || now.ino !== was.ino) {
			lines.push(`replaced ${file} (${describeEntry(was)}, now ${describeEntry(now)})`);
		} else if (
			now.kind !== "directory" &&
			(now.mtimeMs !== was.mtimeMs || now.ctimeMs !== was.ctimeMs || now.size !== was.size)
		) {
			lines.push(`changed  ${file} (${describeEntry(was)}, now ${describeEntry(now)})`);
		}
	}
	return lines;
}

/** Writes `window` to `record` whole: a reader finds the record as it was or as it is now, never part of it. */
function writeWindow(record: string, window: Window): void {
	const partial = `${record}.${process.pid}.partial`;
	fs.writeFileSync(partial, JSON.stringify(window));
	fs.renameSync(partial, record);
}

/**
 * When process `pid` started: on Linux the start time in `/proc/<pid>/stat` (clock ticks after boot), which
 * tells a process from a later one that got the same id. Undefined where it cannot be read (no such process,
 * or another system).
 */
function processStart(pid: number): string | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command name, in parentheses, may hold spaces; the fields after it start at the third, so the
		// 22nd, the start time, is the 20th after it.
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch {
		return undefined;
	}
}

/**
 * Whether the process of `window` is gone: no process has its id, or the one that has it started at another
 * time than the window's (its id was given again). One of another user is not gone.
 */
function processGone(window: Window): boolean {
	try {
		process.kill(window.pid, 0);
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ESRCH";
	}
	if (window.pidStart === undefined) return false;
	const start = processStart(window.pid);
	return start !== undefined && start !== window.pidStart;
}

/**
 * Removes the file's own directory that the killed process of `window` left, when it is one the guard made: a
 * direct child of `guardDir`.
 */
function removeLeftDirectory(window: Window, guardDir: string): void {
	if (window.dir === undefined || path.dirname(window.dir) !== guardDir) return;
	try {
		fs.rmSync(window.dir, { recursive: true, force: true });
	} catch {
		// The next reader tries again.
	}
}

/**
 * The windows recorded in `ledger`, by record name, after three changes:
 * - A window with no end whose process is gone ({@link processGone}) was killed before its last hook. Its record
 *   gets the time this found that as its end, marked as killed, so no later failure shows it as still running,
 *   and it overlaps no window that starts after this.
 * - The directory of the file's own that a killed window's process left is removed ({@link removeLeftDirectory}).
 * - A record that can overlap no window still running or yet to start is removed: one that ended before every
 *   window still open started, and more than {@link RECORD_GRACE_MS} ago, and one older than
 *   {@link RECORD_LIFETIME_MS}.
 */
function readWindows(ledger: string): Map<string, Window> {
	const windows = new Map<string, Window>();
	let names: string[];
	try {
		names = fs.readdirSync(ledger);
	} catch {
		return windows;
	}
	const now = Date.now();
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const record = path.join(ledger, name);
		let window: Window;
		try {
			window = JSON.parse(fs.readFileSync(record, "utf8")) as Window;
		} catch {
			// Removed since the directory was read, or written by something else: not a window.
			continue;
		}
		if (window.end === undefined && processGone(window)) {
			window.end = now;
			window.killed = true;
			try {
				writeWindow(record, window);
			} catch {
				// The next reader records it.
			}
		}
		if (window.killed) removeLeftDirectory(window, path.dirname(ledger));
		windows.set(name, window);
	}
	const lifetimeStart = now - RECORD_LIFETIME_MS;
	let horizon = now - RECORD_GRACE_MS;
	for (const window of windows.values()) {
		if (window.end === undefined && window.start >= lifetimeStart) horizon = Math.min(horizon, window.start);
	}
	for (const [name, window] of windows) {
		if (window.start >= lifetimeStart && (window.end === undefined || window.end >= horizon)) continue;
		fs.rmSync(path.join(ledger, name), { force: true });
		windows.delete(name);
	}
	return windows;
}

function describeWindow(window: Window): string {
	const end =
		window.end === undefined
			? "still running"
			: window.killed
				? `killed before its last hook, gone by ${new Date(window.end).toISOString()}`
				: new Date(window.end).toISOString();
	return `${path.relative(process.cwd(), window.file) || window.file} (process ${window.pid}, ${new Date(window.start).toISOString()} to ${end})`;
}

/**
 * Makes the test file's own temporary directory and points TMPDIR at it (TEMP and TMP on Windows), in
 * `process.env` and through `setProcessEnvironment` in the C environment, records the file's window, and
 * registers the `afterAll` that records its end and removes the directory. When the check runs, lists the
 * system's temporary directory now, and that hook lists it again and throws on what a test left. Outside the test
 * runner (a `bun --preload … -e` child) there is no test file to check, and the process's `exit` event removes the
 * directory.
 *
 * A kill leaves no directory no later file ever removes, at either end of the file's life: the window's record
 * names the directory before it is made, and the directory goes before the record says the window ended. A
 * record with no end whose process is gone is what makes a later file sweep the directory ({@link readWindows}),
 * so a directory made before its record, or kept after a record that says the file finished, is one no sweep
 * reaches.
 */
export function startTempGuard(setProcessEnvironment: SetProcessEnvironment): void {
	const setEnv = (name: string, value: string) => {
		setProcessEnvironment(name, value);
		process.env[name] = value;
	};
	// A `bun test` a test started has the test file's directory as TMPDIR, and its parent's listed directories.
	const inherited = process.env[SYSTEM_TMPDIRS]?.split(path.delimiter).filter(Boolean) ?? [];
	const roots = inherited.length > 0 ? inherited : listedDirectories(os.tmpdir());
	setEnv(SYSTEM_TMPDIRS, roots.join(path.delimiter));
	const systemDir = roots[0] ?? os.tmpdir();
	const guardDir = path.join(systemDir, GUARD_DIR);
	fs.mkdirSync(guardDir, { recursive: true, mode: 0o700 });
	// The name before the directory: a kill between the record and the directory leaves a record naming a
	// directory a later file removes, and a record whose directory was never made costs that file one removal
	// of a path that is not there (rmSync force). mkdtemp would make the directory before any record names it.
	const dir = path.join(guardDir, crypto.randomBytes(6).toString("hex"));
	const makeDir = () => {
		fs.mkdirSync(dir, { mode: 0o700 });
		for (const name of process.platform === "win32" ? ["TEMP", "TMP"] : ["TMPDIR"]) setEnv(name, dir);
	};
	const remove = () => fs.rmSync(dir, { recursive: true, force: true });
	let finish = () => {};
	try {
		afterAll(() => finish());
	} catch (error) {
		if (!(error instanceof Error && error.message.includes("outside of the test runner"))) throw error;
		// No test file to check and no window to record: the directory is this process's, and its `exit` event
		// removes it.
		makeDir();
		process.on("exit", remove);
		return;
	}
	finish = remove;
	// Each file records its window whether or not the check runs, so that a later file finds the own directory of
	// one killed before its last hook and removes it (readWindows).
	const ledger = path.join(guardDir, "windows");
	fs.mkdirSync(ledger, { recursive: true });
	// Before this window starts, so that a window found killed here ended before it.
	readWindows(ledger);
	const window: Window = {
		file: Bun.main,
		pid: process.pid,
		pidStart: processStart(process.pid),
		dir,
		start: Date.now(),
	};
	const record = `${process.pid}-${window.start}-${crypto.randomBytes(4).toString("hex")}.json`;
	writeWindow(path.join(ledger, record), window);
	makeDir();
	const close = (): number => {
		// The directory goes first: a kill between the two leaves a record with no end, which the next file
		// finds and sweeps. The other way round it leaves a record that says the file finished and a directory
		// no sweep ever reaches.
		remove();
		const end = Date.now();
		window.end = end;
		// Without --isolate one window spans every file of the process.
		if (Bun.main !== window.file) window.file = `${window.file} through ${Bun.main}`;
		writeWindow(path.join(ledger, record), window);
		return end;
	};
	finish = close;
	if (!checkRuns(process.env)) return;

	const owner = ownUser(process.env);
	const before = list(roots);
	finish = () => {
		const changes = compare(before, list(roots), owner);
		const end = close();
		if (changes.length === 0) return;
		const others = [...readWindows(ledger)]
			.filter(([name, other]) => name !== record && other.start <= end && (other.end ?? end) >= window.start)
			.map(([, other]) => other);
		const lines = [
			`test temp guard: this file's user has entries in the system's temporary directory (${roots.join(", ")}), which every test process shares, that were made or changed while this file ran:`,
			...changes.slice(0, LISTED_CHANGES).map(change => `  ${change}`),
			...(changes.length > LISTED_CHANGES ? [`  ... and ${changes.length - LISTED_CHANGES} more`] : []),
			`A test file has a temporary directory of its own: os.tmpdir() and TMPDIR name it (${dir}). Put what a test makes there, or in a directory the test makes in it.`,
			...(others.length === 0
				? []
				: [
						"These test files ran in the same window, so the change may be one of theirs; each that saw it fails too:",
						...others.map(other => `  ${describeWindow(other)}`),
					]),
		];
		throw new Error(lines.join("\n"));
	};
}
