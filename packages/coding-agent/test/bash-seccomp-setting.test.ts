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

/** The `NoNewPrivs` flag a `/proc/<pid>/status` text reports. */
function noNewPrivs(status: string): string[] {
	return [...status.matchAll(/^NoNewPrivs:\s*(\d)/gm)].map(match => match[1]);
}

const linux = process.platform === "linux";
// A process that already runs with the flag (an omp bash child, for one) passes it to every child:
// the rows below would read 1 whatever the setting says.
const inheritedFlag = linux && noNewPrivs(fsSync.readFileSync("/proc/self/status", "utf8"))[0] === "1";
const sudo = Bun.which("sudo");
const setuidSudo = sudo !== null && (fsSync.statSync(sudo).mode & 0o4000) !== 0;
const python = Bun.which("python3");
// Syscall tracking needs Linux 5.8. gVisor reports its own kernel, 4.4.0 built on this date.
const [kernelMajor = 0, kernelMinor = 0] = os
	.release()
	.split(".")
	.map(part => Number.parseInt(part, 10) || 0);
const oldKernel = kernelMajor < 5 || (kernelMajor === 5 && kernelMinor < 8);
const gvisor = os.version().includes("Sun Jan 10 15:06:54 PST 2016");

describe.skipIf(!linux)("bash.seccompTracking", () => {
	const made: string[] = [];
	let workspace = "";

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

	function tracked(onChange?: (path: string) => void): BashTool {
		return new BashTool(
			toolSession(workspace, {
				skills: [],
				settings: Settings.isolated({ "bash.direnv": "off", "bashInterceptor.enabled": false }),
				getClientBridge: () => undefined,
				recordFileChange: change => onChange?.(change.path),
			}),
		);
	}

	async function run(tool: BashTool, command: string): Promise<string> {
		const result = await tool.execute("seccomp", { command });
		expect(result.isError).toBeUndefined();
		return result.content.find(entry => entry.type === "text")?.text ?? "";
	}

	// A value omp itself inherited (an omp bash with the setting off exports it) would turn every row off.
	const inheritedOff = process.env.PI_DISABLE_SECCOMP_TRACKING;
	beforeAll(() => {
		delete process.env.PI_DISABLE_SECCOMP_TRACKING;
		__resetShellConfigCacheForTests();
	});
	afterAll(() => {
		if (inheritedOff !== undefined) process.env.PI_DISABLE_SECCOMP_TRACKING = inheritedOff;
		__resetShellConfigCacheForTests();
	});

	afterEach(async () => {
		resetSettingsForTest();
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

	it("starts this test outside a no_new_privs process", () => {
		expect(inheritedFlag).toBe(false);
	});

	it.skipIf(inheritedFlag)("off: a bash child and its own children run without no_new_privs", async () => {
		await init("bash:\n  seccompTracking: false\n");
		const text = await run(
			tracked(),
			"/bin/sh -c 'grep NoNewPrivs /proc/self/status; sh -c \"grep NoNewPrivs /proc/self/status\"'",
		);

		expect(noNewPrivs(text)).toEqual(["0", "0"]);
	});

	it.skipIf(inheritedFlag || oldKernel || gvisor || !hasSeccompTracking())(
		"off, and no touch route opens: the launch still runs without no_new_privs",
		async () => {
			await init("bash:\n  seccompTracking: false\n");
			// The daemon's touch channel can be down; the setting holds without it.
			const route = spyOn(touchClient, "openDaemonTouch").mockResolvedValue(undefined);
			try {
				const text = await run(tracked(), "/bin/sh -c 'grep NoNewPrivs /proc/self/status'");

				expect(route).toHaveBeenCalled();
				expect(noNewPrivs(text)).toEqual(["0"]);
			} finally {
				route.mockRestore();
			}
		},
	);

	it.skipIf(inheritedFlag || !hasSeccompTracking())("unset: the default installs no filter", async () => {
		await init();
		const text = await run(tracked(), "/bin/sh -c 'grep NoNewPrivs /proc/self/status'");

		expect(noNewPrivs(text)).toEqual(["0"]);
	});

	it.skipIf(inheritedFlag || !hasSeccompTracking())("true: seccomp tracking stays on", async () => {
		await init("bash:\n  seccompTracking: true\n");
		const text = await run(tracked(), "/bin/sh -c 'grep NoNewPrivs /proc/self/status'");

		expect(noNewPrivs(text)).toEqual(["1"]);
	});

	// `sudo -n` refuses under no_new_privs before it looks at a password or a rule.
	const sudoFromPython = `python3 -c 'import subprocess; r = subprocess.run(["sudo", "-n", "true"], capture_output=True, text=True); print("sudo-stderr:", r.stderr.strip())'`;

	it.skipIf(inheritedFlag || !setuidSudo || python === null)(
		"off: a set-user-ID program started from Python keeps its privileges",
		async () => {
			await init("bash:\n  seccompTracking: false\n");
			const text = await run(tracked(), sudoFromPython);

			expect(text).toContain("sudo-stderr:");
			expect(text).not.toContain("no new privileges");
		},
	);

	it.skipIf(inheritedFlag || !setuidSudo || python === null)(
		"default: a set-user-ID program started from Python keeps its privileges",
		async () => {
			await init();
			const text = await run(tracked(), sudoFromPython);

			expect(text).toContain("sudo-stderr:");
			expect(text).not.toContain("no new privileges");
		},
	);

	it.skipIf(inheritedFlag || !setuidSudo || python === null || !hasSeccompTracking())(
		"true: a set-user-ID program started from Python loses its privileges",
		async () => {
			await init("bash:\n  seccompTracking: true\n");
			const text = await run(tracked(), sudoFromPython);

			expect(text).toContain("no new privileges");
		},
	);

	it.skipIf(inheritedFlag || !python)("off: a Python write is still reported, through the preload hook", async () => {
		await init("bash:\n  seccompTracking: false\n");
		// The preload hook reports over the daemon's touch channel.
		await using _daemon = await IsolatedDaemon.create();
		const target = path.join(workspace, "py-out.txt");
		const reported = Promise.withResolvers<void>();
		const text = await run(
			tracked(changed => {
				if (changed === target) reported.resolve();
			}),
			`python3 -c 'open("py-out.txt", "w").write("x"); print(open("/proc/self/status").read())'`,
		);

		// No filter on the writer, so only the interpreter hook can have reported its write.
		expect(noNewPrivs(text)).toEqual(["0"]);
		await reported.promise;
	});

	it.skipIf(inheritedFlag || !python)(
		"true, PI_DISABLE_SECCOMP_TRACKING inherited on: no filter, and the preload hook reports",
		async () => {
			await init("bash:\n  seccompTracking: true\n");
			process.env.PI_DISABLE_SECCOMP_TRACKING = "1";
			__resetShellConfigCacheForTests();
			try {
				await using _daemon = await IsolatedDaemon.create();
				const target = path.join(workspace, "inherited-out.txt");
				const reported = Promise.withResolvers<void>();
				const text = await run(
					tracked(changed => {
						if (changed === target) reported.resolve();
					}),
					`python3 -c 'open("inherited-out.txt", "w").write("x"); print(open("/proc/self/status").read())'`,
				);

				expect(noNewPrivs(text)).toEqual(["0"]);
				await reported.promise;
			} finally {
				delete process.env.PI_DISABLE_SECCOMP_TRACKING;
				__resetShellConfigCacheForTests();
			}
		},
	);

	it.skipIf(inheritedFlag || !python || !hasSeccompTracking())(
		"true, PI_DISABLE_SECCOMP_TRACKING set inline: the filter stays, and the write is reported",
		async () => {
			await init("bash:\n  seccompTracking: true\n");
			const target = path.join(workspace, "inline-out.txt");
			const reported = Promise.withResolvers<void>();
			// omp did not stage the preload hook for this run, so only the filter can report the write.
			const text = await run(
				tracked(changed => {
					if (changed === target) reported.resolve();
				}),
				`PI_DISABLE_SECCOMP_TRACKING=1 python3 -c 'open("inline-out.txt", "w").write("x"); print(open("/proc/self/status").read())'`,
			);

			expect(noNewPrivs(text)).toEqual(["1"]);
			await within(reported.promise, 15_000, "a report of inline-out.txt");
		},
	);
});
