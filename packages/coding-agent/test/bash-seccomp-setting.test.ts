import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as touchClient from "@oh-my-pi/pi-coding-agent/daemon/touch-client";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { hasSeccompTracking } from "@oh-my-pi/pi-natives";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { initRepo } from "./helpers/tcodingagen38";
import { trackedFilesPrefix } from "./helpers/tracked-files";
import { toolSession } from "./helpers/ucodingagen7";

/** The `NoNewPrivs` flags and `Seccomp_filters` counts that `/proc/<pid>/status` texts report, in order. */
interface ProcStatus {
	noNewPrivs: string[];
	filters: string[];
}

/** The {@link ProcStatus} of the status texts in `text`. */
function procStatus(text: string): ProcStatus {
	const field = (name: string) => [...text.matchAll(new RegExp(`^${name}:\\s*(\\d+)`, "gm"))].map(match => match[1]);
	return { noNewPrivs: field("NoNewPrivs"), filters: field("Seccomp_filters") };
}

const linux = process.platform === "linux";
// omp can start with no_new_privs already set: in a container that forbids privilege escalation, or under systemd's
// NoNewPrivileges=yes. Every child inherits the flag and nothing clears it, so the rows compare a launch with this
// process: the filter count tells whether omp added its filter (a container runtime's profile is a filter of this
// process already), the flag whether omp set it. Linux reports the count from 5.9 on; where it does not, whether omp
// reported what a shell wrote (SH_WRITE) tells whether the launch got omp's filter.
const parent = procStatus(linux ? fsSync.readFileSync("/proc/self/status", "utf8") : "");
const inheritedFlag = parent.noNewPrivs[0] === "1";
const [kernelMajor = 0, kernelMinor = 0] = os
	.release()
	.split(".")
	.map(part => Number.parseInt(part, 10) || 0);
const countReported = kernelMajor > 5 || (kernelMajor === 5 && kernelMinor >= 9);
const python = Bun.which("python3");

// A process installs a seccomp filter with a listener of its own, as omp's launches do (PR_SET_NO_NEW_PRIVS, then
// SECCOMP_SET_MODE_FILTER with SECCOMP_FILTER_FLAG_NEW_LISTENER), and says why the kernel refused it.
const LISTENER_PROBE = `
import ctypes, errno, os, platform, sys
nr = {"x86_64": 317, "aarch64": 277}.get(platform.machine())
if nr is None:
    print("seccomp(2) has no number here for " + platform.machine())
    sys.exit(1)
class Insn(ctypes.Structure):
    _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte), ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint)]
class Prog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.POINTER(Insn))]
allow = (Insn * 1)(Insn(0x06, 0, 0, 0x7FFF0000))
prog = Prog(1, allow)
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
word = ctypes.c_ulong
if libc.prctl(38, word(1), word(0), word(0), word(0)) != 0:
    call = "prctl(PR_SET_NO_NEW_PRIVS)"
elif libc.syscall(ctypes.c_long(nr), ctypes.c_long(1), ctypes.c_long(8), ctypes.byref(prog)) < 0:
    call = "seccomp(SECCOMP_FILTER_FLAG_NEW_LISTENER)"
else:
    print("listener installed")
    sys.exit(0)
code = ctypes.get_errno()
print("%s: %s %s" % (call, errno.errorcode.get(code, code), os.strerror(code)))
sys.exit(1)
`;

/**
 * Why a process this one starts cannot install a seccomp filter with a listener of its own; `undefined` when it can.
 * `hasSeccompTracking()` only asks whether the kernel offers user notifications. Under a filter that has a listener
 * already (a supervisor's, an outer omp's) the kernel refuses a second one with EBUSY, and omp runs the launch
 * untracked, with no_new_privs set.
 */
function listenerRefusal(): string | undefined {
	if (!hasSeccompTracking()) return "hasSeccompTracking() is false";
	if (python === null) return "python3, which runs the listener probe, is absent";
	const probe = Bun.spawnSync([python, "-I", "-c", LISTENER_PROBE], { stdout: "pipe", stderr: "pipe" });
	const said = `${probe.stdout.toString()}${probe.stderr.toString()}`.trim();
	return probe.exitCode === 0 && said === "listener installed" ? undefined : said || `exit ${probe.exitCode}`;
}

/** What sudo prints when it did not become root: no_new_privs, or a sudo that is not set-user-ID root. */
const SUDO_NOT_ROOT = /no new privileges|effective uid is not|must be owned by uid/;

/**
 * Why the sudo rows cannot run here; `undefined` when they can. sudo checks no_new_privs only when it did not become
 * root, so the rows need a caller other than root and a sudo that becomes root when this process starts it.
 */
function sudoRefusal(): string | undefined {
	const sudo = Bun.which("sudo");
	if (python === null) return "python3 is absent";
	if (sudo === null) return "sudo is absent";
	const { uid, mode } = fsSync.statSync(sudo);
	if (uid !== 0 || (mode & 0o4000) === 0) return `${sudo} is not set-user-ID root`;
	if (process.geteuid?.() === 0) return "this test runs as root, and sudo reports no_new_privs only to other users";
	const direct = Bun.spawnSync([sudo, "-n", "true"], { stdout: "ignore", stderr: "pipe" }).stderr.toString().trim();
	const works = inheritedFlag ? direct.includes("no new privileges") : !SUDO_NOT_ROOT.test(direct);
	return works ? undefined : `sudo started by this process says: ${direct}`;
}

const noListener = linux ? listenerRefusal() : undefined;
const noSudo = linux ? sudoRefusal() : undefined;
if (noListener)
	console.warn(`bash-seccomp-setting: skipped: the rows that need a launch's own listener: ${noListener}`);
if (noSudo) console.warn(`bash-seccomp-setting: skipped: the sudo rows: ${noSudo}`);

/** `status` once for each of `launches` launches, as their status lines list it. */
function repeated(status: ProcStatus, launches: number): ProcStatus {
	const each = (values: string[]) => Array.from({ length: launches }, () => values).flat();
	return { noNewPrivs: each(status.noNewPrivs), filters: each(status.filters) };
}

/** What `launches` launches report when omp adds no filter: this process's flag and filter count. */
function unfiltered(launches = 1): ProcStatus {
	return repeated(parent, launches);
}

/** What `launches` launches report under omp's filter: no_new_privs, and one filter more than this process. */
function filtered(launches = 1): ProcStatus {
	return repeated({ noNewPrivs: ["1"], filters: parent.filters.map(count => String(Number(count) + 1)) }, launches);
}

/** The {@link ProcStatus} that `launches` launches printed in `text`; each must print a field, or a row compares nothing. */
function launchStatus(text: string, launches = 1): ProcStatus {
	const status = procStatus(text);
	expect(Math.max(status.noNewPrivs.length, status.filters.length)).toBe(launches);
	return status;
}

/** Prints the flag and the filter count of the process that runs it. */
const STATUS = "grep -e ^NoNewPrivs: -e ^Seccomp_filters: /proc/self/status";
/** A /bin/sh launch that writes sh-out.txt and prints its status: no preload sees a shell's own write, only a filter. */
const SH_WRITE = `/bin/sh -c 'printf x > sh-out.txt; ${STATUS}'`;
/** A write of omp's own shell. As a command's last step, its report follows every report of the steps before it. */
const LAST_WRITE = "printf x > last.txt";
/** A Python launch that writes `name` and prints its status. */
const pythonWrite = (name: string) =>
	`python3 -c 'open("${name}", "w").write("x"); print(open("/proc/self/status").read())'`;

describe.skipIf(!linux)("bash.seccompTracking", () => {
	const made: string[] = [];
	let workspace = "";
	/** The workspace files omp reported changed in this row. */
	const reported = new Set<string>();
	/** A promise per workspace file the row waits for, settled once omp reports the file. */
	const awaited = new Map<string, PromiseWithResolvers<void>>();

	/**
	 * Global settings from a config.yml in a fresh agent dir: the executor reads the global layer. The
	 * workspace is a checkout outside system temp, where the preload hook reports writes.
	 */
	async function init(config?: string): Promise<void> {
		workspace = await fs.realpath(await fs.mkdtemp(trackedFilesPrefix("bash-seccomp-ws-")));
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-seccomp-agent-"));
		made.push(workspace, agentDir);
		await initRepo(workspace);
		if (config !== undefined) await Bun.write(path.join(agentDir, "config.yml"), config);
		resetSettingsForTest();
		await Settings.init({ cwd: workspace, agentDir });
	}

	function tracked(): BashTool {
		return new BashTool(
			toolSession(workspace, {
				skills: [],
				settings: Settings.isolated({ "bash.direnv": "off", "bashInterceptor.enabled": false }),
				getClientBridge: () => undefined,
				recordFileChange: change => {
					const name = path.relative(workspace, change.path);
					reported.add(name);
					awaited.get(name)?.resolve();
				},
			}),
		);
	}

	async function run(tool: BashTool, command: string): Promise<string> {
		const result = await tool.execute("seccomp", { command });
		expect(result.isError).toBeUndefined();
		return result.content.find(entry => entry.type === "text")?.text ?? "";
	}

	/** Resolves once omp reports a change of workspace file `name`; fails after 15 s instead of at the test's deadline. */
	function reportOf(name: string): Promise<void> {
		let entry = awaited.get(name);
		if (!entry) {
			entry = Promise.withResolvers<void>();
			awaited.set(name, entry);
			if (reported.has(name)) entry.resolve();
		}
		return within(entry.promise, 15_000, `a report of ${name}`);
	}

	/** Expects no report of workspace file `name` before the report of last.txt, the command's last write. */
	async function expectUnreported(name: string): Promise<void> {
		await reportOf("last.txt");
		expect([...reported]).not.toContain(name);
	}

	// Values omp itself inherited (an omp bash exports both) would change what the rows expect: the variable on turns
	// every row off, and with the hook the shell leaves the filter off a launch that sets the variable inline. The
	// shell starts from this process's C environment, which deleting a process.env entry leaves as it is, and then
	// applies process.env over it: an empty value there hides an inherited one.
	const inherited = {
		PI_DISABLE_SECCOMP_TRACKING: process.env.PI_DISABLE_SECCOMP_TRACKING,
		PI_TOUCH_HOOK: process.env.PI_TOUCH_HOOK,
	};
	// A launch reports its writes over the daemon's touch channel. Own the daemon instead of reaching the user's.
	let daemon: IsolatedDaemon | undefined;
	/** Fired by the teardown: a setup still running then gives up, with the env as it was and no dir left. */
	const setup = new AbortController();
	// IsolatedDaemon.create() first waits out a shared daemon connection still being made: a start and a hello, then
	// the upgrade of an older daemon and the dial of its successor. The client's timers for that add up to about 130 s,
	// and some of its steps wait on the file system outside them (daemon/client.ts), so no hook timeout bounds it. If
	// this hook times out all the same, the teardown runs first and fires the signal: create() checks it before it
	// touches the env, so it never points OMP_DAEMON_DIR at a dir no row uses, and removes that dir itself.
	beforeAll(async () => {
		for (const name of Object.keys(inherited)) process.env[name] = "";
		__resetShellConfigCacheForTests();
		daemon = await IsolatedDaemon.create({ signal: setup.signal }).catch((error: unknown) => {
			if (setup.signal.aborted) return undefined;
			throw error;
		});
	}, 150_000);
	// dispose() waits up to 10 s for the daemon to exit; without --timeout, Bun gives a hook only 5 s.
	afterAll(async () => {
		setup.abort();
		// Before dispose(): one that stalls past this hook's timeout must not keep the rows' values.
		for (const [name, value] of Object.entries(inherited)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		__resetShellConfigCacheForTests();
		await daemon?.dispose();
	}, 15_000);

	afterEach(async () => {
		resetSettingsForTest();
		reported.clear();
		awaited.clear();
		for (const dir of made.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	/** Resolves once `promise` does; fails after `ms` instead of waiting out the test's deadline. */
	async function within(promise: Promise<void>, ms: number, what: string): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms);
		});
		try {
			await Promise.race([promise, late]);
		} finally {
			clearTimeout(timer);
		}
	}

	// Where omp can add its filter, a kernel that reports no flag would leave the rows nothing to compare.
	it.skipIf(noListener !== undefined)(
		"reads this process's no_new_privs flag, and its seccomp filter count on Linux 5.9 or later",
		() => {
			expect(parent.noNewPrivs).toHaveLength(1);
			expect(parent.filters).toHaveLength(countReported ? 1 : 0);
		},
	);

	it("off: a bash child and its own children get no filter and keep omp's no_new_privs", async () => {
		await init("bash:\n  seccompTracking: false\n");
		const text = await run(
			tracked(),
			`/bin/sh -c '${STATUS}; sh -c "printf x > sh-out.txt; ${STATUS}"'; ${LAST_WRITE}`,
		);

		expect(launchStatus(text, 2)).toEqual(unfiltered(2));
		await expectUnreported("sh-out.txt");
	});

	it.skipIf(noListener !== undefined)("off, and no touch route opens: the launch still gets no filter", async () => {
		await init("bash:\n  seccompTracking: false\n");
		// The daemon's touch channel can be down; the setting holds without it.
		const route = spyOn(touchClient, "openDaemonTouch").mockResolvedValue(undefined);
		try {
			const text = await run(tracked(), `${SH_WRITE}; ${LAST_WRITE}`);

			expect(route).toHaveBeenCalled();
			expect(launchStatus(text)).toEqual(unfiltered());
			await expectUnreported("sh-out.txt");
		} finally {
			route.mockRestore();
		}
	});

	it.skipIf(noListener !== undefined)("unset: the default installs no filter", async () => {
		await init();
		const text = await run(tracked(), `${SH_WRITE}; ${LAST_WRITE}`);

		expect(launchStatus(text)).toEqual(unfiltered());
		await expectUnreported("sh-out.txt");
	});

	it.skipIf(noListener !== undefined)("true: seccomp tracking stays on and reports a shell's write", async () => {
		await init("bash:\n  seccompTracking: true\n");
		const text = await run(tracked(), SH_WRITE);

		expect(launchStatus(text)).toEqual(filtered());
		await reportOf("sh-out.txt");
	});

	// sudo checks no_new_privs only when it did not become root, and then refuses before it looks at a password or a
	// rule. A flag omp inherited stays on every launch, so there sudo refuses whatever the setting says.
	const sudoFromPython = `python3 -c 'import subprocess; r = subprocess.run(["sudo", "-n", "true"], capture_output=True, text=True); print("sudo-stderr:", r.stderr.strip())'`;

	it.skipIf(noSudo !== undefined)(
		"off: sudo started from Python reports no_new_privs only when omp inherited it",
		async () => {
			await init("bash:\n  seccompTracking: false\n");
			const text = await run(tracked(), sudoFromPython);

			expect(text).toContain("sudo-stderr:");
			expect(text.includes("no new privileges")).toBe(inheritedFlag);
			expect(SUDO_NOT_ROOT.test(text)).toBe(inheritedFlag);
		},
	);

	it.skipIf(noSudo !== undefined)(
		"default: sudo started from Python reports no_new_privs only when omp inherited it",
		async () => {
			await init();
			const text = await run(tracked(), sudoFromPython);

			expect(text).toContain("sudo-stderr:");
			expect(text.includes("no new privileges")).toBe(inheritedFlag);
			expect(SUDO_NOT_ROOT.test(text)).toBe(inheritedFlag);
		},
	);

	it.skipIf(noSudo !== undefined || noListener !== undefined)(
		"true: sudo started from Python reports no_new_privs",
		async () => {
			await init("bash:\n  seccompTracking: true\n");
			const text = await run(tracked(), sudoFromPython);

			expect(text).toContain("no new privileges");
		},
	);

	it.skipIf(!python)("off: a Python write is still reported, through the preload hook", async () => {
		await init("bash:\n  seccompTracking: false\n");
		const text = await run(tracked(), `${SH_WRITE}; ${pythonWrite("py-out.txt")}; ${LAST_WRITE}`);

		// No filter added by these launches, so only the interpreter hook can have reported the Python write.
		expect(launchStatus(text, 2)).toEqual(unfiltered(2));
		await reportOf("py-out.txt");
		await expectUnreported("sh-out.txt");
	});

	it.skipIf(!python)(
		"true, PI_DISABLE_SECCOMP_TRACKING inherited on: no filter, and the preload hook reports",
		async () => {
			await init("bash:\n  seccompTracking: true\n");
			process.env.PI_DISABLE_SECCOMP_TRACKING = "1";
			__resetShellConfigCacheForTests();
			try {
				const text = await run(tracked(), `${SH_WRITE}; ${pythonWrite("inherited-out.txt")}; ${LAST_WRITE}`);

				expect(launchStatus(text, 2)).toEqual(unfiltered(2));
				await reportOf("inherited-out.txt");
				await expectUnreported("sh-out.txt");
			} finally {
				process.env.PI_DISABLE_SECCOMP_TRACKING = "";
				__resetShellConfigCacheForTests();
			}
		},
	);

	it.skipIf(noListener !== undefined)(
		"true, PI_DISABLE_SECCOMP_TRACKING set inline: the filter stays, and the write is reported",
		async () => {
			await init("bash:\n  seccompTracking: true\n");
			// omp did not stage the preload hook for this run, so only the filter can report the Python write. Only a
			// filter reports a shell's own write in any case.
			const inline = "PI_DISABLE_SECCOMP_TRACKING=1";
			const text = await run(tracked(), `${inline} ${SH_WRITE}; ${inline} ${pythonWrite("inline-out.txt")}`);

			expect(launchStatus(text, 2)).toEqual(filtered(2));
			await reportOf("sh-out.txt");
			await reportOf("inline-out.txt");
		},
	);
});
