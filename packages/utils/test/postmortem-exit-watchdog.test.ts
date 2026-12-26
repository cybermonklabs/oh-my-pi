/**
 * A shutdown ends the process within its cleanup allowance plus the exit bound, in each phase where
 * no timer of the process can run, and waits for an allowance a callback registered.
 *
 * Measured on release c849ea34e26f957081c32086637699125af025d9: 6 of 36 omp runs stopped with
 * SIGTERM were still alive 60 s later and needed SIGKILL (dispatch://INFRA-3570/comment/e75f48a5-0b36-4157-9da0-a46293e72fe7).
 * Each of those panes holds `[Stopped by SIGTERM]` and the recovery hint, which `exitAfterSignal`
 * writes after its cleanup pass settles and before `exitProcess`, so the process was wedged past the
 * 10 s cleanup deadline, which bounds only callbacks that give the thread back. A slow `fsync` under
 * the runtime's own SQLite teardown reproduces that phase: with `fsync` on `history.db-wal` held
 * 30 s, omp stayed alive through the whole hold
 * (`/mnt/scratch/sami/session-tmp/sigterm-probe.tK1Q/runs/slow-models-e7`). Two more phases hang the
 * same way and were measured on the first fix: a synchronous callback that holds the thread (a
 * production SQLite checkpoint, 24.138 s and still alive), and a final report written to a full pipe
 * (past 12 s).
 *
 * The rows stand in for those without fault injection in the runtime: exit primitives that block
 * instead of returning, a callback that parks the thread, and a report written to a FIFO nobody
 * drains. Each case runs in a process of its own, since postmortem's state is process-wide.
 *
 * Some rows combine a slow cleanup callback and a wedged exit. They check that settling a pass
 * cannot move its deadline out, and that the process stays alive for as long as an open hold needs.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const postmortemModuleUrl = pathToFileURL(join(import.meta.dir, "../src/index.ts")).href;
const nativesModuleUrl = pathToFileURL(join(import.meta.dir, "../../natives/native/index.js")).href;

/**
 * Longer than the watchdog's bound, so a bounded exit is told apart from one this kills. The bound
 * under test is a real one: it has to end a process whose main thread is parked, which no clock in
 * this process drives, so these rows wait on the child's own wall clock.
 */
const PROBE_WATCHDOG_MS = 45_000;
/** Longer than {@link PROBE_WATCHDOG_MS}, so an unbounded exit fails an expectation here, not bun's own timeout. */
const CASE_TIMEOUT_MS = 90_000;

interface ProbeResult {
	exitCode: number | null;
	signalCode: string | null;
	killedByProbe: boolean;
	elapsedMs: number;
	stdout: string;
	stderr: string;
}

/**
 * Run `source` with postmortem's process handlers installed. Returns how the child ended, and how
 * long it took: a child still alive at {@link PROBE_WATCHDOG_MS} is killed and reported as such, so
 * an unbounded exit is a failed expectation rather than a timed-out test.
 */
async function runProbe(
	source: string,
	options: {
		blockingStderr?: boolean;
		undrainedStdout?: boolean;
		sendSigterm?: boolean;
		probeTimeoutMs?: number;
	} = {},
): Promise<ProbeResult> {
	const root = await mkdtemp(join(tmpdir(), "omp-postmortem-exit-watchdog-"));
	const probePath = join(root, "probe.ts");
	// A row that blocks the child's final write gives it a FIFO for stderr, opened read-write here so
	// the open does not wait and nothing drains it: a plain spawn pipe is non-blocking on the child's
	// side, where an oversized write fails with EAGAIN instead of waiting, and nothing would block.
	let stderrFd: number | undefined;
	if (options.blockingStderr) {
		const fifo = join(root, "stderr.fifo");
		Bun.spawnSync(["mkfifo", fifo]);
		stderrFd = fs.openSync(fifo, fs.constants.O_RDWR);
	}
	// A row that needs `drainStdout()` to wait gives stdout a pipe nobody reads, so buffered bytes
	// stay buffered and the drain spends its own 5 s inside the exit window.
	let stdoutFd: number | undefined;
	if (options.undrainedStdout) {
		const fifo = join(root, "stdout.fifo");
		Bun.spawnSync(["mkfifo", fifo]);
		stdoutFd = fs.openSync(fifo, fs.constants.O_RDWR);
	}
	try {
		// The parent sends SIGTERM after the child installs its handlers and registers its callbacks.
		const ready = options.sendSigterm ? '\nsetInterval(() => {}, 1000);\nprocess.send("ready");\n' : "";
		await Bun.write(
			probePath,
			`import { postmortem } from "${postmortemModuleUrl}";\npostmortem.installProcessHandlers();\n${source}${ready}`,
		);
		let signaledAt: number | undefined;
		const proc = Bun.spawn([process.execPath, probePath], {
			cwd: process.cwd(),
			stdin: "ignore",
			stdout: stdoutFd ?? "pipe",
			stderr: stderrFd ?? "pipe",
			env: { ...process.env, OMP_AGENT_DIR: join(root, "agent") },
			ipc: options.sendSigterm
				? (message, child) => {
						if (message !== "ready" || signaledAt !== undefined) return;
						signaledAt = performance.now();
						child.kill("SIGTERM");
					}
				: undefined,
		});
		const started = performance.now();
		let killedByProbe = false;
		const watchdog = setTimeout(() => {
			killedByProbe = true;
			proc.kill("SIGKILL");
		}, options.probeTimeoutMs ?? PROBE_WATCHDOG_MS);
		const readPipes = async (): Promise<[string, string]> => {
			const out = proc.stdout as ReadableStream<Uint8Array>;
			const err = proc.stderr as ReadableStream<Uint8Array>;
			const texts = await Promise.all([new Response(out).text(), new Response(err).text(), proc.exited]);
			return [texts[0], texts[1]];
		};
		const collected =
			stderrFd === undefined && stdoutFd === undefined
				? readPipes()
				: proc.exited.then((): [string, string] => ["", ""]);
		const [stdout, stderr] = await collected.finally(() => clearTimeout(watchdog));
		if (options.sendSigterm) expect(signaledAt).toBeDefined();
		const elapsedMs = performance.now() - (signaledAt ?? started);
		return { exitCode: proc.exitCode, signalCode: proc.signalCode, killedByProbe, elapsedMs, stdout, stderr };
	} finally {
		if (stderrFd !== undefined) fs.closeSync(stderrFd);
		if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
		await rm(root, { recursive: true, force: true });
	}
}

/**
 * Source that replaces both exit primitives with ones that never return, as a runtime exit wedged in
 * its own teardown does. They carry no {@link postmortem.NATIVE_PROCESS_EXIT}, so the module's chain
 * walk lands on them, and they park the main thread, so no timer of this process can run afterwards.
 */
const WEDGE_EXIT_CHAIN = `
	const wedge = (() => {
		const block = () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000); };
		return block;
	})();
	if (typeof process.reallyExit === "function") process.reallyExit = wedge;
	process.exit = wedge;
`;

/** Model the OAuth refresher's 125 s hold around work that blocks the main thread. */
function runOAuthDrain(workMs: number): Promise<ProbeResult> {
	return runProbe(
		`
		import * as fs from "node:fs";
		postmortem.register("oauth-drain", () => {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${workMs});
			fs.writeSync(2, "DRAIN-DONE\\n");
		}, { deadlineMs: 125_000 });
		${WEDGE_EXIT_CHAIN}
	`,
		{ sendSigterm: true },
	);
}

/** A row the kernel ended: by `SIGALRM`, inside the window the bound under test predicts. */
function expectKilledWithin(result: ProbeResult, lowMs: number, highMs: number): void {
	expect(result.killedByProbe).toBe(false);
	expect(result.signalCode).toBe("SIGALRM");
	expect(result.elapsedMs).toBeGreaterThan(lowMs);
	expect(result.elapsedMs).toBeLessThan(highMs);
}

describe("postmortem exit watchdog", () => {
	it(
		"ends the process within the bound when the hard exit never returns",
		async () => {
			const result = await runProbe(`
			${WEDGE_EXIT_CHAIN}
			postmortem.exitProcess(143);
		`);
			// No pass ran, so the exit gets the full hard-exit bound of its own.
			expectKilledWithin(result, 8_000, 20_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"ends a SIGTERM shutdown within the bound, after its recovery hint",
		async () => {
			const result = await runProbe(`
			import * as fs from "node:fs";
			postmortem.registerFatalRecoveryHint(() => ({ label: "Main", command: "omp --resume probe" }));
			postmortem.register("store", () => { fs.writeSync(2, "STORE-CLEANUP\\n"); });
			${WEDGE_EXIT_CHAIN}
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			// The pass settles at once, so the report and the exit share one 10 s window.
			expectKilledWithin(result, 8_000, 20_000);
			// What the bound must not cost: the cleanup pass and the resume command still reach the user.
			expect(result.stderr).toContain("STORE-CLEANUP");
			expect(result.stderr).toContain("[Stopped by SIGTERM]");
			expect(result.stderr).toContain("omp --resume probe");
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"leaves a hard exit that does return with its own exit status",
		async () => {
			// The control for both rows above: the watchdog must not end a process the exit primitives
			// already ended, nor change what it exits with.
			const result = await runProbe(`postmortem.exitProcess(143);`);
			expect(result.killedByProbe).toBe(false);
			expect(result.signalCode).toBeNull();
			expect(result.exitCode).toBe(143);
			expect(result.elapsedMs).toBeLessThan(10_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"ends a SIGTERM shutdown whose cleanup callback holds the thread",
		async () => {
			// A synchronous callback — a store's own checkpoint, whose fsync stalls — runs before the
			// pass installs its JavaScript deadline, and holds the thread that deadline would run on.
			const result = await runProbe(`
			postmortem.register("blocking-store", () => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
			});
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			// It dies at the pass's own allowance plus the exit window, not before it: a callback that
			// would have returned in time still gets the 10 s every cleanup pass has.
			expectKilledWithin(result, 15_000, 30_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"holds a slow callback's wedged exit to the deadline the pass armed, not a fresh window",
		async () => {
			// The two phases that hang in one run, which neither row above reaches on its own: a
			// synchronous callback that holds the thread for less than the pass's bound, and then an
			// exit that never returns. The pass settles when the callback lands, and settling used to
			// arm a full exit window from that moment, so the deadline moved out by everything the
			// callback had spent: measured on 8ae05033055 (the first fix), a 16 s callback's wedged
			// exit died at 26.668 s, past the 20 s the pass had armed before any callback ran. A
			// supervisor that reaches for SIGKILL at a cutoff is reading exactly that overrun.
			const result = await runProbe(
				`
			postmortem.register("slow-checkpoint", () => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 16_000);
			});
			${WEDGE_EXIT_CHAIN}
		`,
				{ sendSigterm: true },
			);
			// The 10 s pass plus the 10 s exit window, as armed at the signal. The upper bound is
			// halfway between that 20 s and the 26 s a fresh window costs, so neither load on this box
			// nor the one-second granularity of `alarm(2)` decides the row.
			expectKilledWithin(result, 17_000, 23_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"keeps the SIGTERM deadline when a blocking peer delays the close of a short hold",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			postmortem.register("slow-peer", () => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 16_000);
				fs.writeSync(2, "PEER-DONE\\n");
			});
			// Callbacks run in reverse registration order. The fulfilled promise's close runs
			// after the synchronous peer returns, although the hold never needed extra time.
			postmortem.register("short-hold", () => Promise.resolve(), { deadlineMs: 1_000 });
			${WEDGE_EXIT_CHAIN}
		`,
				{ sendSigterm: true },
			);
			expect(result.stderr).toContain("PEER-DONE");
			expectKilledWithin(result, 17_000, 23_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"still gives a registered hold its own allowance when its work outlasts the pass deadline",
		async () => {
			// A hold must keep the process alive while work runs past the 20 s base bound.
			const result = await runOAuthDrain(25_000);
			expect(result.stderr).toContain("DRAIN-DONE");
			expectKilledWithin(result, 24_000, 40_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"exits promptly after the OAuth drain closes its hold past the base deadline",
		async () => {
			const result = await runOAuthDrain(22_000);
			expect(result.stderr).toContain("DRAIN-DONE");
			// The base deadline expired during the drain. The wedged exit gets the one-second floor.
			expectKilledWithin(result, 21_000, 28_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"ends a SIGTERM shutdown blocked writing its final report",
		async () => {
			// The cleanup pass settles, and the recovery hint is written to a full pipe nobody drains:
			// the write blocks past the pass, where no timer of this process runs either.
			const result = await runProbe(
				`
			postmortem.registerFatalRecoveryHint(() => ({ label: "Main", command: "x".repeat(4 * 1024 * 1024) }));
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`,
				{ blockingStderr: true },
			);
			// The pass settled first, so this is the one exit window.
			expectKilledWithin(result, 8_000, 20_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"waits for a slow callback that registered a longer allowance, and exits with its own status",
		async () => {
			// The other end of the bound, and the control that it can fire: the same 12 s of work that
			// a fixed bound armed at the signal would have cut, under the allowance an isolated task's
			// release registers, finishes and the process exits for itself.
			const result = await runProbe(`
			import * as fs from "node:fs";
			postmortem.register("isolation-release", async () => {
				await Bun.sleep(12_000);
				fs.writeSync(2, "SLOW-CLEANUP-DONE\\n");
			}, { deadlineMs: 120_000 });
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			expect(result.killedByProbe).toBe(false);
			expect(result.stderr).toContain("SLOW-CLEANUP-DONE");
			expect(result.signalCode).toBeNull();
			expect(result.exitCode).toBe(143);
			expect(result.elapsedMs).toBeGreaterThan(12_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"honours an allowance a callback registers after the signal",
		async () => {
			// The allowance that matters is often not registered when the signal lands: the OAuth
			// refresher registers its hold only while a refresh is in flight, and can register it after
			// cleanup has begun. A bound sized before that hold existed would cut the rotation it saves.
			const result = await runProbe(`
			import * as fs from "node:fs";
			postmortem.register("quick", async () => {
				setTimeout(() => {
					postmortem.register("late-oauth", async () => {
						await Bun.sleep(25_000);
						fs.writeSync(2, "LATE-HOLD-DONE\\n");
					}, { deadlineMs: 125_000, exitOnly: true });
				}, 300);
				await Bun.sleep(1_000);
			});
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			expect(result.killedByProbe).toBe(false);
			expect(result.stderr).toContain("LATE-HOLD-DONE");
			expect(result.signalCode).toBeNull();
			expect(result.exitCode).toBe(143);
			// Past the bound the pass had before that hold opened: 10 s of cleanup plus the 10 s exit.
			expect(result.elapsedMs).toBeGreaterThan(21_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"sizes the kernel's deadline from the pass's own, as a hold opens and closes",
		async () => {
			// The seconds each arm asks for, with the kernel's ops replaced by ones that print them:
			// this reads the sizing directly, so a 125 s allowance needs no 125 s of wall clock.
			const result = await runProbe(`
			import * as fs from "node:fs";
			let pending = 0;
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => { const previous = pending; pending = seconds; fs.writeSync(1, "ARM " + seconds + "\\n"); return previous; },
				signal: () => 0,
			});
			postmortem.register("oauth-refresh", async () => { await Bun.sleep(300); }, { deadlineMs: 125_000 });
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			expect(result.killedByProbe).toBe(false);
			const armed = [...result.stdout.matchAll(/^ARM (\d+)$/gm)].map(match => Number(match[1]));
			// At the signal: the pass's 10 s plus the 10 s exit. While the 125 s hold is open: that hold
			// plus the exit. Once it closes: back to what is left of the base. Once the pass settles:
			// the one exit window. The hard exit leaves the already armed window in place.
			expect(armed[0]).toBe(20);
			expect(armed[1]).toBe(135);
			expect(armed[2]).toBeLessThanOrEqual(20);
			expect(armed[2]).toBeGreaterThan(10);
			expect(armed.slice(3)).toEqual([10]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"keeps the exit window when a callback registers after the pass settles",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => { fs.writeSync(1, "ARM " + seconds + "\\n"); return 0; },
				signal: () => 0,
			});
			postmortem.register("initial", () => {
				const registerLate = (turn: number) => {
					if (turn < 3) {
						queueMicrotask(() => registerLate(turn + 1));
						return;
					}
					postmortem.register("late", () => {
						fs.writeSync(1, "LATE " + turn + "\\n");
						return Promise.withResolvers<void>().promise;
					}, { deadlineMs: 125_000 });
				};
				queueMicrotask(() => registerLate(1));
			});
		`,
				{ sendSigterm: true },
			);
			// The late callback still runs, but the already-selected exit window stays armed.
			expect(result.stdout).toBe("ARM 20\nARM 10\nLATE 3\n");
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"settles cleanup before reporting a callback rejection",
		async () => {
			const queueLate = `
			postmortem.register("snapshot", () => {
				let turns = 3;
				const next = () => {
					if (turns-- > 0) return queueMicrotask(next);
					postmortem.register("late", late, { deadlineMs: 125_000 });
				};
				queueMicrotask(next);
				throw reason;
			});`;
			const trace = (reason: string) =>
				runProbe(
					`
					import * as fs from "node:fs";
					postmortem.setExitWatchdogOpsForTest({
						alarm: seconds => { fs.writeSync(1, "ARM " + seconds + "\\n"); return 0; },
						signal: () => 0,
					});
					const reason = ${reason};
					const late = () => { fs.writeSync(1, "LATE 3\\n"); };
					${queueLate}
					`,
					{ sendSigterm: true },
				);
			const normal = await trace('new Error("ordinary rejection")');
			const throwing = await trace(`{
				[Symbol.toPrimitive]() {
					fs.writeSync(1, "REASON-COERCION-THROWS\\n");
					throw new Error("cannot coerce reason");
				}
			}`);
			const reentrant = await trace(`Object.defineProperty(new Error("reporting failure"), "stack", {
				get() {
					postmortem.register("reporting", () => {
						fs.writeSync(1, "REPORTING-LATE\\n");
						return Promise.withResolvers<void>().promise;
					}, { deadlineMs: 125_000 });
					throw new Error("cannot read the stack");
				}
			})`);
			const kernel = await runProbe(
				`
				import * as fs from "node:fs";
				const reason = Object.create(null);
				const late = () => {
					fs.writeSync(2, "LATE-START\\n");
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 24_000);
					fs.writeSync(2, "LATE-DONE\\n");
				};
				${queueLate}
				`,
				{ sendSigterm: true },
			);
			const lateFailures = await runProbe(
				`
				import * as fs from "node:fs";
				import { logger } from "${postmortemModuleUrl}";
				postmortem.setExitWatchdogOpsForTest({
					alarm: seconds => { fs.writeSync(1, "ARM " + seconds + "\\n"); return 0; },
					signal: () => 0,
				});
				logger.registerLogSink(({ message, context }) => {
					if (message !== "Cleanup callback failed") return;
					postmortem.register("from diagnostic", () => {
						fs.writeSync(1, "REPORT " + context?.id + "\\n");
					}, { deadlineMs: 125_000 });
				});
				postmortem.register("snapshot", () => {
					postmortem.register("sync", () => { throw new Error("synchronous rejection"); });
					postmortem.register("async", async () => {
						await Bun.sleep(20);
						fs.writeSync(1, "ASYNC-DONE\\n");
						throw new Error("asynchronous rejection");
					});
				});
				`,
				{ sendSigterm: true },
			);
			const joined = await runProbe(
				`
				import * as fs from "node:fs";
				import { logger } from "${postmortemModuleUrl}";
				const adopted = Promise.withResolvers<void>();
				postmortem.setExitWatchdogOpsForTest({
					alarm: seconds => {
						fs.writeSync(1, "ARM " + seconds + "\\n");
						if (seconds === 20) adopted.resolve();
						return 0;
					},
					signal: () => 0,
				});
				postmortem.register("exit-only", () => { fs.writeSync(1, "EXIT-ONLY-RAN\\n"); }, { exitOnly: true });
				postmortem.register("manual-rejection", async reason => {
					if (reason !== postmortem.Reason.MANUAL) return;
					await adopted.promise;
					throw new Error("manual rejection");
				});
				logger.registerLogSink(({ message }) => {
					if (message !== "Cleanup callback failed") return;
					postmortem.register("from manual diagnostic", () => {
						fs.writeSync(1, "MANUAL-REPORT\\n");
					}, { exitOnly: true, deadlineMs: 125_000 });
				});
				void postmortem.cleanup();
				`,
				{ sendSigterm: true },
			);

			expect(normal.stdout).toBe("ARM 20\nARM 10\nLATE 3\n");
			expect(throwing.stdout).toBe("ARM 20\nARM 10\nREASON-COERCION-THROWS\nLATE 3\n");
			expect(reentrant.stdout).toBe("ARM 20\nARM 10\nREPORTING-LATE\nLATE 3\n");
			expect([normal.exitCode, throwing.exitCode, reentrant.exitCode]).toEqual([143, 143, 143]);
			expect(kernel.stderr).toContain("LATE-START");
			expect(kernel.stderr).not.toContain("LATE-DONE");
			expectKilledWithin(kernel, 8_000, 13_000);
			expect(lateFailures.stdout).toBe("ARM 20\nASYNC-DONE\nARM 10\nREPORT sync\nREPORT async\n");
			expect(lateFailures.exitCode).toBe(143);
			expect(joined.stdout).toBe("ARM 20\nEXIT-ONLY-RAN\nARM 10\nMANUAL-REPORT\n");
			expect(joined.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"reports a known snapshot rejection when an unheld peer times out",
		async () => {
			const result = await runProbe(
				`
				import * as fs from "node:fs";
				import { logger } from "${postmortemModuleUrl}";
				logger.registerLogSink(({ message, context }) => {
					if (message === "Cleanup callback failed" && context?.err?.message === "known failure") {
						fs.writeSync(1, "KNOWN-FAILURE\\n");
					}
					if (message === "Cleanup deadline exceeded; proceeding with exit") {
						fs.writeSync(1, "TIMED-OUT\\n");
					}
				});
				postmortem.register("unheld-peer", () => Promise.withResolvers<void>().promise);
				postmortem.register("rejects", () => { throw new Error("known failure"); });
				`,
				{ sendSigterm: true },
			);
			expect(result.stdout).toBe("KNOWN-FAILURE\nTIMED-OUT\n");
			expect(result.exitCode).toBe(143);
			expect(result.killedByProbe).toBe(false);
		},
		CASE_TIMEOUT_MS,
	);

	it.each(["NaN", "Infinity"])(
		"keeps the pass deadline for a non-finite hold (%s)",
		async deadline => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			postmortem.register("invalid-hold", () => {
				fs.writeSync(2, "CALLBACK-STARTED\\n");
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
			}, { deadlineMs: ${deadline} });
		`,
				{ sendSigterm: true, probeTimeoutMs: 25_000 },
			);
			expect(result.stderr).toContain("CALLBACK-STARTED");
			expectKilledWithin(result, 17_000, 23_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"follows the longest hold still open, not the longest one ever opened",
		async () => {
			// A 60 s hold closes early. The surviving 17 s hold must keep the process alive
			// past the 20 s base bound, while the thread is blocked.
			const result = await runProbe(`
			postmortem.register("short-hold", async () => { await Bun.sleep(30_000); }, { deadlineMs: 17_000 });
			postmortem.register("long-hold", async () => { await Bun.sleep(700); }, { deadlineMs: 60_000 });
			setTimeout(() => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
			}, 1_000);
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			// The 17 s hold plus the exit window puts the alarm at about 27 s.
			expectKilledWithin(result, 24_000, 33_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"arms when a signal joins a cleanup pass already running",
		async () => {
			// What the CLI's restart does: a signal lands while the process is inside a `cleanup()` of
			// its own. That pass never armed anything, and the report runs before `exitProcess` could.
			const result = await runProbe(
				`
			postmortem.registerFatalRecoveryHint(() => ({ label: "Main", command: "x".repeat(4 * 1024 * 1024) }));
			postmortem.register("slow", async () => { await Bun.sleep(500); });
			void postmortem.cleanup();
			setTimeout(() => { process.kill(process.pid, "SIGTERM"); }, 100);
			setInterval(() => {}, 1000);
		`,
				{ blockingStderr: true },
			);
			// The joined pass settles at about 0.5 s, and the blocked report then spends one window.
			expectKilledWithin(result, 5_000, 25_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"keeps the SIGTERM deadline through a joined manual cleanup and its exit callbacks",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			postmortem.register("slow", reason =>
				reason === postmortem.Reason.MANUAL ? Bun.sleep(8_000) : Promise.withResolvers<void>().promise
			);
			postmortem.register("exit-only", () => { fs.writeSync(2, "EXIT-ONLY-RAN\\n"); }, { exitOnly: true });
			${WEDGE_EXIT_CHAIN}
			void postmortem.cleanup();
		`,
				{ sendSigterm: true },
			);
			expect(result.stderr).toContain("EXIT-ONLY-RAN");
			expectKilledWithin(result, 17_000, 23_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"preserves the joined deadline when a cleanup caller schedules another pass",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			postmortem.register("slow", reason =>
				reason === postmortem.Reason.MANUAL ? Bun.sleep(8_000) : Promise.withResolvers<void>().promise
			);
			postmortem.register("exit-only", () => { fs.writeSync(2, "EXIT-ONLY-RAN\\n"); }, { exitOnly: true });
			${WEDGE_EXIT_CHAIN}
			void postmortem.cleanup().then(() => postmortem.cleanup());
		`,
				{ sendSigterm: true },
			);
			expect(result.stderr).toContain("EXIT-ONLY-RAN");
			expectKilledWithin(result, 17_000, 23_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"joins the reserved exit pass when a separate cleanup is queued during the handoff",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			const signalJoined = Promise.withResolvers<void>();
			postmortem.setExitWatchdogOpsForTest({
				alarm: () => { signalJoined.resolve(); return 0; },
				signal: () => 0,
			});
			let manualCalls = 0;
			postmortem.register("manual", async reason => {
				if (reason !== postmortem.Reason.MANUAL) return;
				if (++manualCalls > 1) {
					fs.writeSync(2, "REENTERED-MANUAL\\n");
					return;
				}
				await signalJoined.promise;
				// Keep an independent cleanup request queued as the manual pass settles
				// and its completion promise hands control to the exit pass.
				let remaining = 40;
				const requestCleanup = () => {
					if (remaining-- <= 0) return;
					queueMicrotask(requestCleanup);
					void postmortem.cleanup().catch(() => {});
				};
				queueMicrotask(requestCleanup);
			});
			postmortem.register("exit-only", () => { fs.writeSync(2, "EXIT-ONLY-RAN\\n"); }, { exitOnly: true });
			void postmortem.cleanup();
		`,
				{ sendSigterm: true },
			);
			expect(result.stderr).not.toContain("REENTERED-MANUAL");
			expect(result.stderr).toContain("EXIT-ONLY-RAN");
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"joins the published manual pass when a callback requests exit synchronously",
		async () => {
			const result = await runProbe(`
			import * as fs from "node:fs";
			postmortem.register("manual", async reason => {
				if (reason !== postmortem.Reason.MANUAL) return;
				process.emit("SIGTERM");
				await Bun.sleep(100);
				fs.writeSync(2, "MANUAL-DONE\\n");
			});
			postmortem.register("exit-only", () => { fs.writeSync(2, "EXIT-ONLY-RAN\\n"); }, { exitOnly: true });
			setInterval(() => {}, 1000);
			void postmortem.cleanup();
		`);
			expect(result.stderr).toContain("MANUAL-DONE\nEXIT-ONLY-RAN\n");
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"lets an exit callback await a synchronous cleanup request without waiting on itself",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			postmortem.register("manual", reason => {
				if (reason === postmortem.Reason.MANUAL) return Bun.sleep(500);
			});
			postmortem.register("exit-only", async () => {
				await postmortem.cleanup();
				fs.writeSync(2, "EXIT-ONLY-DONE\\n");
			}, { exitOnly: true });
			void postmortem.cleanup();
		`,
				{ sendSigterm: true },
			);
			expect(result.stderr).toContain("EXIT-ONLY-DONE");
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"prevents a restart exec while the exit-only OAuth drain is pending",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			import { execReplace } from "${nativesModuleUrl}";
			postmortem.register("manual-work", reason => {
				if (reason === postmortem.Reason.MANUAL) return Bun.sleep(700);
			});
			postmortem.register("exit-only-oauth-drain", async () => {
				fs.writeSync(2, "DRAIN-PENDING\\n");
				await Bun.sleep(200);
				fs.writeSync(2, "DRAIN-DONE\\n");
			}, { deadlineMs: 125_000, exitOnly: true });
			// The restart's cleanup, stdout drain and native exec sequence.
			void postmortem.cleanup().then(async () => {
				await postmortem.drainStdout();
				const suspended = postmortem.suspendShutdownWatchdog();
				try {
					execReplace([process.execPath, "-e", "process.stdout.write('EXEC-RAN'); process.exit(42);"]);
				} finally {
					postmortem.resumeShutdownWatchdog(suspended);
				}
			});
		`,
				{ sendSigterm: true },
			);
			expect(result.stderr).toContain("DRAIN-PENDING");
			expect(result.stderr).toContain("DRAIN-DONE");
			expect(result.stdout).not.toContain("EXEC-RAN");
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"caps the bound a chain of holds can ask for",
		async () => {
			// Holds opening one after another could postpone the exit for ever; the kernel's deadline
			// never goes past the cap, whatever a caller registers.
			const result = await runProbe(`
			import * as fs from "node:fs";
			let pending = 0;
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => { const previous = pending; pending = seconds; fs.writeSync(1, "ARM " + seconds + "\\n"); return previous; },
				signal: () => 0,
			});
			postmortem.register("greedy", async () => { await Bun.sleep(200); }, { deadlineMs: 600_000 });
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			expect(result.killedByProbe).toBe(false);
			const armed = [...result.stdout.matchAll(/^ARM (\d+)$/gm)].map(match => Number(match[1]));
			// 180 s of pass plus the 10 s exit window, not the 600 s the hold asked for.
			expect(Math.max(...armed)).toBe(190);
		},
		CASE_TIMEOUT_MS,
	);

	it("ends a chain of holds within one second of the watchdog cap", async () => {
		const result = await runProbe(
			`
			import * as fs from "node:fs";
			const futex = new Int32Array(new SharedArrayBuffer(4));
			postmortem.register("capped-hold", () => Bun.sleep(189_100), { deadlineMs: 600_000 });
			postmortem.register("chain", () => {
				fs.writeSync(2, "CHAIN-RAN\\n");
				for (let step = 0; step < 30; step++) {
					postmortem.register("next-" + step, () => {
						Atomics.wait(futex, 0, 0, 180);
					}, { deadlineMs: 600_000 });
				}
			}, { afterOthers: true });
			${WEDGE_EXIT_CHAIN}
		`,
			{ sendSigterm: true, probeTimeoutMs: 205_000 },
		);
		expect(result.stderr).toContain("CHAIN-RAN");
		// 180 s of cleanup plus 10 s to exit, with at most one second for alarm rounding.
		expectKilledWithin(result, 188_000, 191_000);
	}, 220_000);

	it(
		"extends a one-second alarm when an open hold has time left under the cap",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			let now = 0;
			Object.defineProperty(performance, "now", { value: () => now });
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => { fs.writeSync(1, "ARM " + now + " " + seconds + "\\n"); return 0; },
				signal: () => 0,
			});
			postmortem.register("spent-base", () => { now = 188_550; }, { deadlineMs: 600_000 });
			postmortem.register("late-peer", () => {
				now = 189_150;
				postmortem.register("late-oauth", () => { now = 189_750; }, { deadlineMs: 125_000 });
			}, { afterOthers: true });
		`,
				{ sendSigterm: true },
			);
			// The old alarm expires at 189.55 s. The newly open hold can run until the 190 s cap.
			expect(result.stdout).toContain("ARM 189150 1\n");
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"gives a late callback's synchronous work its own allowance",
		async () => {
			// A callback registered during the pass runs its synchronous part before anything binds its
			// allowance, so that part used to be spent against the bound the pass had without it.
			const result = await runProbe(`
			import * as fs from "node:fs";
			postmortem.register("opens-the-pass", async () => {
				setTimeout(() => {
					postmortem.register("late-sync", () => {
						Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25_000);
						fs.writeSync(2, "LATE-SYNC-DONE\\n");
					}, { deadlineMs: 60_000 });
				}, 300);
				await Bun.sleep(1_000);
			});
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			expect(result.killedByProbe).toBe(false);
			expect(result.stderr).toContain("LATE-SYNC-DONE");
			expect(result.signalCode).toBeNull();
			expect(result.exitCode).toBe(143);
			// Past the 20 s the pass was bounded to before that callback registered its allowance.
			expect(result.elapsedMs).toBeGreaterThan(24_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"spends one window on the report and the exit together",
		async () => {
			// A report that takes 7 s of the exit window leaves the wedged exit the rest of it, not a
			// second window of its own.
			const result = await runProbe(`
			postmortem.registerFatalRecoveryHint(() => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7_000);
				return { label: "Main", command: "omp --resume probe" };
			});
			${WEDGE_EXIT_CHAIN}
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			expectKilledWithin(result, 8_000, 15_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"suspends the deadline for a caller that replaces the process image, and gives it back",
		async () => {
			// `alarm(2)` survives an exec, so the restart suspends before it replaces this image. The
			// exec does not return on success, so a return is a failure and the deadline goes back with
			// the time it had left, rather than leaving the shutdown that armed it unbounded.
			const result = await runProbe(`
			import * as fs from "node:fs";
			let pending = 0;
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => { const previous = pending; pending = seconds; fs.writeSync(1, "ARM " + seconds + "\\n"); return previous; },
				signal: () => 0,
			});
			postmortem.register("slow", async () => { await Bun.sleep(600); });
			void postmortem.cleanup();
			setTimeout(() => { process.kill(process.pid, "SIGTERM"); }, 100);
			// Where the restart suspends and, because the exec failed, gives the deadline back.
			setTimeout(() => {
				const suspended = postmortem.suspendShutdownWatchdog();
				fs.writeSync(1, "SUSPENDED " + suspended?.seconds + "\\n");
				postmortem.resumeShutdownWatchdog(suspended);
			}, 300);
			setInterval(() => {}, 1000);
		`);
			expect(result.killedByProbe).toBe(false);
			const armed = [...result.stdout.matchAll(/^ARM (\d+)$/gm)].map(match => Number(match[1]));
			const suspended = Number(/^SUSPENDED (\d+)$/m.exec(result.stdout)?.[1]);
			// The joining signal armed the pass it adopted; the suspend cancelled it and reported what
			// was left; the resume armed that same remainder, not a fresh window and not nothing.
			expect(armed[0]).toBeGreaterThan(0);
			expect(suspended).toBe(armed[0]);
			expect(armed[1]).toBe(0);
			expect(armed[2]).toBe(suspended);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"keeps the original cap after a suspended watchdog is restored",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			let now = 0;
			let expiresAt = 0;
			Object.defineProperty(performance, "now", { value: () => now });
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => {
					const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
					expiresAt = now + seconds * 1000;
					fs.writeSync(1, "ARM " + seconds + "\\n");
					return remaining;
				},
				signal: () => 0,
			});
			postmortem.register("restore", () => {
				now = 189_000;
				postmortem.resumeShutdownWatchdog(postmortem.suspendShutdownWatchdog());
				now = 190_001;
				postmortem.exitProcess(143);
			}, { deadlineMs: 240_000 });
		`,
				{ sendSigterm: true },
			);
			// The hard exit arrives after the original cap and cannot renew the restored alarm.
			expect(result.stdout).toBe("ARM 20\nARM 190\nARM 0\nARM 1\n");
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"keeps a deadline armed when a hold closes after the base window has passed",
		async () => {
			// Closing a hold recomputes the bound from the pass's own deadline, which by then is in the
			// past: the remainder is negative, and arming it as seconds would cancel the alarm instead.
			// The callback that runs after such a hold would then have nothing bounding it.
			const result = await runProbe(`
			// A peer that never settles, so the pass is still running when the hold closes and the only
			// thing bounding what follows is what that close armed.
			postmortem.register("never-settles", () => Promise.withResolvers().promise);
			postmortem.register("long-hold", async () => {
				await Bun.sleep(25_000);
				// The damage needs work right after the close, in the macrotask the re-arm precedes.
				setTimeout(() => {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
				}, 0);
			}, { deadlineMs: 60_000 });
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			// The hold closes at about 25 s. The base deadline has passed, so the block after it
			// is bounded by the one-second floor.
			expectKilledWithin(result, 24_000, 30_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"never arms zero as a bound when a hold closes late",
		async () => {
			// The arithmetic, read directly: the re-arm computes seconds from the pass's own deadline,
			// which a late close leaves in the past, and `alarm(0)` cancels rather than arms.
			const result = await runProbe(`
			import * as fs from "node:fs";
			let pending = 0;
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => { const previous = pending; pending = seconds; fs.writeSync(1, "ARM " + seconds + "\\n"); return previous; },
				signal: () => 0,
			});
			postmortem.register("never-settles", () => Promise.withResolvers().promise);
			postmortem.register("late-close", async () => { await Bun.sleep(25_000); }, { deadlineMs: 60_000 });
			setInterval(() => {}, 1000);
			process.kill(process.pid, "SIGTERM");
		`);
			expect(result.killedByProbe).toBe(false);
			const armed = [...result.stdout.matchAll(/^ARM (\d+)$/gm)].map(match => Number(match[1]));
			// The close arms the one-second floor, which stays armed through hard exit.
			expect(armed.length).toBeGreaterThan(1);
			expect(armed).not.toContain(0);
			expect(armed.at(-1)).toBe(1);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"arms a one-second exit window when a hold-less callback outlasts the watchdog deadline",
		async () => {
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			let pending = 0;
			// Let the callback return after the 20 s deadline to exercise the spent-window calculation.
			postmortem.setExitWatchdogOpsForTest({
				alarm: seconds => { const previous = pending; pending = seconds; fs.writeSync(1, "ARM " + seconds + "\\n"); return previous; },
				signal: () => 0,
			});
			postmortem.register("blocked-checkpoint", () => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 22_000);
			});
		`,
				{ sendSigterm: true },
			);
			expect(result.killedByProbe).toBe(false);
			expect(result.exitCode).toBe(143);
			const armed = [...result.stdout.matchAll(/^ARM (\d+)$/gm)].map(match => Number(match[1]));
			expect(armed).toEqual([20, 1]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"ends a pass whose callback outlives its deadline one window after that deadline",
		async () => {
			// The deadline ends the pass at 10 s while the callback runs on, and the report, the stdout
			// drain and the wedged exit then share one window: 20 s in all, not 13 s and a window after.
			const result = await runProbe(
				`
			import * as fs from "node:fs";
			postmortem.register("outlasts-the-deadline", async () => { await Bun.sleep(13_000); });
			${WEDGE_EXIT_CHAIN}
			setInterval(() => {}, 1000);
			// The undrained stdout keeps the exit in its window when the late callback returns
			// and calls settle() again. The pass's original deadline still bounds the exit.
			process.stdout.write("x".repeat(4 * 1024 * 1024));
			postmortem.exitAfterCleanup(143, { exit: "native" });
		`,
				{ undrainedStdout: true },
			);
			// 10 s of pass, then one exit window: not a second window armed when the callback lands.
			expectKilledWithin(result, 15_000, 22_000);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"runs the exit-only callbacks a joined keep-alive pass skipped",
		async () => {
			// The allowance this guard exists to protect is registered `exitOnly` (the OAuth drain), and
			// a keep-alive pass skips those: a signal that only joined such a pass would never run it.
			const result = await runProbe(`
			import * as fs from "node:fs";
			postmortem.register("drain", () => { fs.writeSync(2, "EXIT-ONLY-RAN\\n"); }, { exitOnly: true });
			postmortem.register("slow", async () => { await Bun.sleep(500); });
			void postmortem.cleanup();
			setTimeout(() => { process.kill(process.pid, "SIGTERM"); }, 100);
			setInterval(() => {}, 1000);
		`);
			expect(result.killedByProbe).toBe(false);
			expect(result.stderr).toContain("EXIT-ONLY-RAN");
			expect(result.signalCode).toBeNull();
			expect(result.exitCode).toBe(143);
		},
		CASE_TIMEOUT_MS,
	);
});
