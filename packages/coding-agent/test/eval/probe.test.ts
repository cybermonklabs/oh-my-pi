// Subprocess teardown runs on real clocks; only the descendant timeout is frozen until startup.
import { afterEach, describe, expect, test, vi } from "bun:test";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { probeCandidates, runBoundedProbe } from "../../src/eval/probe";
import { dialAndHold, livenessListener } from "../helpers/liveness-listener";

// A cross-platform "hangs forever" command: re-invoke the running Bun to sleep.
const bun = process.execPath;
const HANG = [bun, "-e", "await Bun.sleep(60_000)"];
const IGNORE_TERM = [bun, "-e", 'process.on("SIGTERM", () => {}); await Bun.sleep(60_000)'];
const opts = (extra: { timeoutMs?: number; signal?: AbortSignal }) => ({
	cwd: process.cwd(),
	env: { ...process.env },
	...extra,
});
const candidate = (command: string[], label: string) => ({ command, env: { ...process.env }, label });

async function expectExited(child: Process | null): Promise<void> {
	if (child) expect(await child.waitForExit({ timeoutMs: 2_000 })).toBe(true);
}

describe("runBoundedProbe", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test.each([
		["a hung probe (regression: #9466)", HANG],
		["a probe that ignores SIGTERM (force-kill)", IGNORE_TERM],
	])("bounds %s by its timeout instead of hanging", async (_label, command) => {
		const start = Date.now();
		expect(await runBoundedProbe(command, opts({ timeoutMs: 300 }))).toEqual({
			exitCode: null,
			timedOut: true,
			aborted: false,
		});
		expect(Date.now() - start).toBeLessThan(5_000);
	});

	test("kills descendants spawned by an interpreter shim", async () => {
		using liveness = livenessListener();
		const wrapper = [
			bun,
			"-e",
			`const child=Bun.spawn([process.execPath,"-e",${JSON.stringify(dialAndHold(liveness.port))}],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});await child.exited`,
		];
		vi.useFakeTimers();
		try {
			const probe = runBoundedProbe(wrapper, opts({ timeoutMs: 1_000 }));
			await liveness.started;
			vi.advanceTimersByTime(1_000);
			expect(await probe).toEqual({ exitCode: null, timedOut: true, aborted: false });
		} finally {
			vi.useRealTimers();
		}
		await liveness.exited;
	});

	test.skipIf(process.platform === "win32")("kills a probe group after its leader exits", async () => {
		const leader = Bun.spawn(
			[
				bun,
				"-e",
				`const child = Bun.spawn(${JSON.stringify(HANG)}, { stdio: ["ignore", "ignore", "ignore"] });
				child.unref();
				console.log(child.pid);`,
			],
			{ detached: true, stdout: "pipe" },
		);
		try {
			const pid = Number((await new Response(leader.stdout).text()).trim());
			expect(await leader.exited).toBe(0);
			const orphan = Process.fromPid(pid);
			expect(orphan?.status()).toBe(ProcessStatus.Running);
			expect(Process.killGroup(leader.pid)).toBe(true);
			await expectExited(orphan);
		} finally {
			Process.killGroup(leader.pid);
		}
	});

	test("an aborted signal short-circuits before spawning or kills an in-flight probe", async () => {
		const aborted = { exitCode: null, timedOut: false, aborted: true };
		expect(await runBoundedProbe(HANG, opts({ signal: AbortSignal.abort() }))).toEqual(aborted);
		const start = Date.now();
		expect(await runBoundedProbe(HANG, opts({ signal: AbortSignal.timeout(100) }))).toMatchObject({
			exitCode: null,
			aborted: true,
		});
		expect(Date.now() - start).toBeLessThan(5_000);
	});

	// Failure mode: an abort that comes while the probe starts, before its program runs (on Linux, while the launcher
	// of the tool process is made ready), rejects the probe with the spawn's `AbortError`: a turn's abort reads as a
	// candidate that failed instead of a probe reported aborted.
	test("an abort while the probe starts reports it aborted", async () => {
		const controller = new AbortController();
		const spawn = Bun.spawn.bind(Bun);
		// The abort comes just before the probe's first spawn: its launcher's on Linux, its program's elsewhere.
		const spawns = vi.spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: object) => {
			controller.abort();
			return spawn(cmd, options as never);
		}) as unknown as typeof Bun.spawn);
		try {
			const result = await runBoundedProbe(HANG, opts({ signal: controller.signal }));
			expect(result).toEqual({ exitCode: null, timedOut: false, aborted: true });
		} finally {
			spawns.mockRestore();
		}
	});

	test("ends through its spawn handle when the native tree kill cannot read the whole tree", async () => {
		// The Windows teardown path, on any host: `killTree` throws (no descriptor left) before
		// it killed anything, so only the Bun handle can still end the probe on timeout or abort.
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platform) throw new Error("process.platform descriptor is unavailable");
		const killTree = vi.spyOn(Process.prototype, "killTree").mockImplementation(() => {
			throw new Error("cannot list the threads of process 1: Too many open files (os error 24)");
		});
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		try {
			expect(await runBoundedProbe(HANG, opts({ timeoutMs: 300 }))).toEqual({
				exitCode: null,
				timedOut: true,
				aborted: false,
			});
			expect(await runBoundedProbe(HANG, opts({ signal: AbortSignal.timeout(100) }))).toEqual({
				exitCode: null,
				timedOut: false,
				aborted: true,
			});
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
		expect(killTree).toHaveBeenCalledTimes(2);
	});

	test.each([0, 3])("a fast probe reports its real exit code %d", async code => {
		expect(await runBoundedProbe([bun, "-e", `process.exit(${code})`], opts({ timeoutMs: 5_000 }))).toEqual({
			exitCode: code,
			timedOut: false,
			aborted: false,
		});
	});
});

describe("probeCandidates", () => {
	test("shares one discovery deadline across hung candidates instead of paying it per candidate", async () => {
		const start = Date.now();
		const result = await probeCandidates(
			["cand-a", "cand-b", "cand-c"].map(label => candidate(HANG, label)),
			{ cwd: process.cwd(), timeoutMs: 300 },
		);
		const elapsed = Date.now() - start;
		expect(result).toEqual({ ok: false, aborted: false, timedOut: true, failures: expect.any(Array) });
		// One 300ms budget total, not 3×: the whole discovery stays well under the
		// combined per-candidate cost it would incur without a shared deadline.
		expect(elapsed).toBeLessThan(900);
	});

	test("returns the first candidate that exits 0 and skips the rest", async () => {
		const result = await probeCandidates(
			[
				candidate([bun, "-e", "process.exit(1)"], "bad"),
				candidate([bun, "-e", "process.exit(0)"], "good"),
				candidate(HANG, "would-hang"),
			],
			{ cwd: process.cwd(), timeoutMs: 5_000 },
		);
		expect(result).toEqual({ ok: true, index: 1 });
	});
});
