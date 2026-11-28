// Integration test: runBoundedProbe spawns and kills a real subprocess, so the
// timeout/abort teardown is inherently wall-clock bound. Fake timers cannot
// advance a child process's execution or resolve its `exited` promise, so the
// real-timer exception in ts-no-test-timers applies here. The one case whose
// child must start a process of its own before the bound fakes only the bound's
// clock, so the bound cannot run out before that process is up.
import { describe, expect, test, vi } from "bun:test";
import { probeCandidates, runBoundedProbe } from "../../src/eval/probe";
import { dialAndHold, livenessListener } from "../helpers/liveness-listener";

// A cross-platform "hangs forever" command: re-invoke the running Bun to sleep.
const bun = process.execPath;
const HANG = [bun, "-e", "await Bun.sleep(60_000)"];
const IGNORE_TERM = [bun, "-e", 'process.on("SIGTERM", () => {}); await Bun.sleep(60_000)'];
const baseEnv = (): Record<string, string | undefined> => ({ ...process.env });

describe("runBoundedProbe", () => {
	test("a hung probe is bounded by its timeout instead of hanging (regression: #9466)", async () => {
		const start = Date.now();
		const result = await runBoundedProbe(HANG, { cwd: process.cwd(), env: baseEnv(), timeoutMs: 300 });
		expect(result).toEqual({ exitCode: null, timedOut: true, aborted: false });
		expect(Date.now() - start).toBeLessThan(5_000);
	});

	test("force-kills a probe that ignores SIGTERM when its timeout expires", async () => {
		const start = Date.now();
		const result = await runBoundedProbe(IGNORE_TERM, {
			cwd: process.cwd(),
			env: baseEnv(),
			timeoutMs: 300,
		});
		expect(result).toEqual({ exitCode: null, timedOut: true, aborted: false });
		expect(Date.now() - start).toBeLessThan(5_000);
	});

	test("kills descendants spawned by an interpreter shim", async () => {
		// The shim's child dials this listener once it runs and holds the connection, so the
		// connection opening says it is up and its closing says it is dead.
		using liveness = livenessListener();
		const wrapper = [
			bun,
			"-e",
			`const child=Bun.spawn([process.execPath,"-e",${JSON.stringify(dialAndHold(liveness.port))}],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});await child.exited`,
		];
		vi.useFakeTimers();
		try {
			const probe = runBoundedProbe(wrapper, { cwd: process.cwd(), env: baseEnv(), timeoutMs: 1_000 });
			await liveness.started;
			vi.advanceTimersByTime(1_000);
			expect(await probe).toEqual({ exitCode: null, timedOut: true, aborted: false });
		} finally {
			vi.useRealTimers();
		}
		await liveness.exited;
	});

	test("an already-aborted signal short-circuits without spawning", async () => {
		const result = await runBoundedProbe(HANG, {
			cwd: process.cwd(),
			env: baseEnv(),
			signal: AbortSignal.abort(),
		});
		expect(result).toEqual({ exitCode: null, timedOut: false, aborted: true });
	});

	test("an in-flight probe is killed when its signal aborts", async () => {
		const start = Date.now();
		const result = await runBoundedProbe(HANG, {
			cwd: process.cwd(),
			env: baseEnv(),
			signal: AbortSignal.timeout(100),
		});
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBeNull();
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
			const result = await runBoundedProbe(HANG, { cwd: process.cwd(), env: baseEnv(), signal: controller.signal });
			expect(result).toEqual({ exitCode: null, timedOut: false, aborted: true });
		} finally {
			spawns.mockRestore();
		}
	});

	test("a fast probe reports its real exit code", async () => {
		const ok = await runBoundedProbe([bun, "-e", "process.exit(0)"], {
			cwd: process.cwd(),
			env: baseEnv(),
			timeoutMs: 5_000,
		});
		expect(ok).toEqual({ exitCode: 0, timedOut: false, aborted: false });

		const failing = await runBoundedProbe([bun, "-e", "process.exit(3)"], {
			cwd: process.cwd(),
			env: baseEnv(),
			timeoutMs: 5_000,
		});
		expect(failing).toEqual({ exitCode: 3, timedOut: false, aborted: false });
	});
});

describe("probeCandidates", () => {
	test("shares one discovery deadline across hung candidates instead of paying it per candidate", async () => {
		const start = Date.now();
		const result = await probeCandidates(
			[
				{ command: HANG, env: baseEnv(), label: "cand-a" },
				{ command: HANG, env: baseEnv(), label: "cand-b" },
				{ command: HANG, env: baseEnv(), label: "cand-c" },
			],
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
				{ command: [bun, "-e", "process.exit(1)"], env: baseEnv(), label: "bad" },
				{ command: [bun, "-e", "process.exit(0)"], env: baseEnv(), label: "good" },
				{ command: HANG, env: baseEnv(), label: "would-hang" },
			],
			{ cwd: process.cwd(), timeoutMs: 5_000 },
		);
		expect(result).toEqual({ ok: true, index: 1 });
	});
});
