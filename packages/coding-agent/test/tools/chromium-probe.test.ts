import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { type Browser, type LaunchOptions, TimeoutError } from "puppeteer-core";
import {
	browsersUsing,
	chromiumCdpAvailable,
	chromiumDevToolsListening,
	cleanUpAll,
	type DeadlineClock,
	ExtensionNotReadyError,
	launchWithExtensionReady,
	processGroupAlive,
} from "./chromium-probe";

// The same executable the gate probes; none resolving is the one reason to skip the real-browser case.
const REAL_EXECUTABLE = process.platform === "linux" ? await ensureChromiumExecutable() : undefined;

// What the browser suites' gate decides: skip only on evidence the browser cannot run here.
describe("chromium probe", () => {
	let dir = "";

	async function fakeExecutable(name: string, script: string): Promise<string> {
		const file = path.join(dir, name);
		await fs.writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		return file;
	}

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-chromium-probe-test-"));
	});

	afterAll(async () => {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "win32")(
		"counts a browser that is still starting when the wait runs out as available",
		async () => {
			// Stays alive without ever answering CDP, as Chrome does on a host too loaded to start it in time.
			const starting = await fakeExecutable("starting-browser", "exec sleep 30");
			expect(await chromiumCdpAvailable(starting, 300)).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32")(
		"counts a browser that exits before CDP answers as unavailable",
		async () => {
			// Chrome's exit when a system library such as libnspr4 is missing.
			const missingLibrary = await fakeExecutable("missing-library", "exit 127");
			expect(await chromiumCdpAvailable(missingLibrary, 300)).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")("counts an executable that cannot be spawned as unavailable", async () => {
		expect(await chromiumCdpAvailable(path.join(dir, "no-such-browser"), 300)).toBe(false);
	});

	it.skipIf(!REAL_EXECUTABLE)(
		"counts this host's Chromium as available",
		async () => {
			expect(await chromiumCdpAvailable(REAL_EXECUTABLE ?? "")).toBe(true);
		},
		30_000,
	);
});

// The wait a test makes for a Chromium it launched: Chromium's own report, or its exit.
describe.skipIf(process.platform === "win32")("chromium DevTools listening", () => {
	it("resolves with the endpoint once Chromium reports it is listening", async () => {
		const child = Bun.spawn(
			["/bin/sh", "-c", 'echo "DevTools listening on ws://127.0.0.1:9/devtools/browser/x" >&2; exec sleep 30'],
			{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		try {
			expect(await chromiumDevToolsListening(child)).toBe("ws://127.0.0.1:9/devtools/browser/x");
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	});

	it("rejects with what Chromium printed when it exits first", async () => {
		const child = Bun.spawn(
			["/bin/sh", "-c", 'echo "error while loading shared libraries: libnspr4.so" >&2; exit 127'],
			{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		const error = await chromiumDevToolsListening(child).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(String(error)).toContain("exited (code 127) before its DevTools endpoint was listening");
		expect(String(error)).toContain("libnspr4.so");
	});
});

/** A launch whose browser never comes, and that ignores the abort: a Chromium stuck where no signal reaches it. */
function heldLaunch(signals: AbortSignal[]) {
	return (options: LaunchOptions) => {
		if (options.signal) signals.push(options.signal);
		return Promise.withResolvers<Browser>().promise;
	};
}

/** A launched browser whose close does what `close` does: never finish, or fail. */
function launchWithClose(signals: AbortSignal[], close: () => Promise<void>) {
	return async (options: LaunchOptions) => {
		if (options.signal) signals.push(options.signal);
		return { close } as unknown as Browser;
	};
}

/** `ms` from now, as the `performance.now()` time the deadlines take. */
const inMs = (ms: number) => performance.now() + ms;

/**
 * A clock whose time moves only when the test fires a timer, from 0. On it, a wait that needs some time to pass
 * never ends by itself: only the timers the test fires run.
 */
function manualClock() {
	let time = 0;
	let set = 0;
	const pending = new Map<number, { at: number; callback: () => void }>();
	const clock: DeadlineClock = {
		now: () => time,
		setTimeout: (callback, ms) => {
			set++;
			pending.set(set, { at: time + ms, callback });
			return set;
		},
		clearTimeout: handle => void pending.delete(handle as number),
	};
	return {
		clock,
		/** How many timers the code has set, fired or not. */
		set: () => set,
		/** When each timer still pending would fire. */
		pendingAt: () => [...pending.values()].map(timer => timer.at),
		/** Moves time to the earliest pending timer and runs it. */
		fireNext() {
			const [id, timer] = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
			pending.delete(id);
			time = timer.at;
			timer.callback();
		},
	};
}

/**
 * A `late` marker that settles in its own `setImmediate`, queued by this call. Queue it before the event the test
 * waits on, then race the work against it: the race shows whether the work settled before that already-queued
 * immediate ran. Every promise job runs before it, and immediates queued after it run after it, so a result held by
 * such an immediate, a timer or a sleep loses (a timer, as measured under bun's test runner). Some callbacks can still
 * be handled before the marker: a `process.nextTick` callback, a `MessageChannel` message and a finished I/O
 * operation, so a wait on one of those can land before the check.
 */
function nextMacrotaskMarker(late: string): Promise<string> {
	return new Promise<string>(resolve => setImmediate(() => resolve(late)));
}

describe("launchWithExtensionReady", () => {
	it("fails named within the deadline plus the shutdown grace when the launch never settles", async () => {
		const signals: AbortSignal[] = [];
		const startedAt = performance.now();
		const outcome = await launchWithExtensionReady(
			async () => ({}),
			{ readyBy: inMs(100) },
			async () => "ready",
			{
				launch: heldLaunch(signals),
				graceMs: 200,
			},
		).catch((error: unknown) => error);
		const elapsed = performance.now() - startedAt;
		expect(outcome).toBeInstanceOf(ExtensionNotReadyError);
		expect((outcome as Error).message).toContain("still waiting for the launch");
		expect((outcome as Error).message).toContain("not confirmed: it did not finish within 200 ms");
		expect(signals[0]?.aborted).toBe(true);
		// The deadline and the grace both ran (300 ms); a timer can fire a fraction of a millisecond early (299.95 ms
		// was measured), so the bound leaves 10 ms.
		expect(elapsed).toBeGreaterThanOrEqual(290);
		// The deadline plus the grace, with room for a loaded host; an unbounded wait never returns.
		expect(elapsed).toBeLessThan(5_000);
	});

	it("starts nothing when the deadline passed before the call", async () => {
		let prepared = 0;
		let launches = 0;
		const outcome = await launchWithExtensionReady(
			async () => {
				prepared++;
				return {};
			},
			{ readyBy: inMs(-10) },
			async () => "ready",
			{
				launch: async () => {
					launches++;
					return { close: async () => undefined } as unknown as Browser;
				},
			},
		).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(ExtensionNotReadyError);
		expect((outcome as Error).message).toMatch(/^extension not ready: its deadline passed \d+ ms before the launch/);
		expect([prepared, launches]).toEqual([0, 0]);
	});

	it("fails named at the deadline while the preparation still runs, through the deadline alone, and starts no browser after it", async () => {
		const time = manualClock();
		let launches = 0;
		const preparation = Promise.withResolvers<LaunchOptions>();
		const preparing = Promise.withResolvers<void>();
		const call = launchWithExtensionReady(
			() => {
				preparing.resolve();
				return preparation.promise;
			},
			{ readyBy: 100 },
			async () => "ready",
			{
				clock: time.clock,
				launch: async () => {
					launches++;
					return { close: async () => undefined } as unknown as Browser;
				},
			},
		).catch((error: unknown) => error);
		// The call reaches its preparation; one that ended first (it rejected before preparing) fails here, by name.
		const started = await Promise.race([
			preparing.promise.then(() => "preparing"),
			call.then(early => `the call ended before it prepared: ${early instanceof Error ? early.message : early}`),
		]);
		expect(started).toBe("preparing");
		// The preparation runs and the deadline is the one timer set: fire it, and nothing else.
		expect(time.pendingAt()).toEqual([100]);
		// The marker is queued before the deadline fires. The test asserts that the named error settles before that
		// already-queued immediate, and (below) that the manual clock recorded exactly one timer on the clock seam, with
		// none pending. An immediate queued from the deadline on, a global timer or a sleep loses to the marker; a
		// process.nextTick callback, a MessageChannel message or a finished I/O operation can still land first.
		const marker = nextMacrotaskMarker("no error by the next macrotask after the deadline fired");
		time.fireNext();
		const outcome = await Promise.race([call, marker]);
		expect(outcome).toBeInstanceOf(ExtensionNotReadyError);
		expect((outcome as Error).message).toMatch(
			/^extension not ready 100 ms after launch \(deadline 100 ms\), still waiting for the launch's preparation/,
		);
		expect([time.set(), time.pendingAt()]).toEqual([1, []]);
		// A preparation that ends after the deadline still starts nothing: a launch would start in the promise jobs
		// that resolving it queues, which have all run once the next macrotask runs.
		preparation.resolve({});
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(launches).toBe(0);
	});

	it("starts no browser when the fixture closes in the turn the preparation ends", async () => {
		let launches = 0;
		const closing = new AbortController();
		const outcome = await launchWithExtensionReady(
			() => {
				// The preparation's answer is already settled; the close comes in a promise job queued before the
				// call's own wait on it, so that wait wakes with the answer and the close both in.
				const prepared = Promise.resolve<LaunchOptions>({});
				queueMicrotask(() => closing.abort());
				return prepared;
			},
			{ readyBy: inMs(60_000), cancel: closing.signal },
			async () => "ready",
			{
				launch: async () => {
					launches++;
					return { close: async () => undefined } as unknown as Browser;
				},
			},
		).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(ExtensionNotReadyError);
		expect((outcome as Error).message).toMatch(
			/^the fixture closed \d+ ms after launch, still waiting for the launch's preparation/,
		);
		expect(launches).toBe(0);
	});

	it("ends the shutdown grace at shutdownBy, not a fresh grace after a late failure", async () => {
		const signals: AbortSignal[] = [];
		const startedAt = performance.now();
		const outcome = await launchWithExtensionReady(
			async () => ({}),
			{ readyBy: inMs(100), shutdownBy: inMs(250) },
			async () => "ready",
			{ launch: heldLaunch(signals), graceMs: 10_000 },
		).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(ExtensionNotReadyError);
		expect((outcome as Error).message).toContain("not confirmed: it did not finish by its shutdown deadline");
		expect(performance.now() - startedAt).toBeLessThan(5_000);
	});

	it("requests the kill when an early failure's close never finishes, keeping the failure", async () => {
		const signals: AbortSignal[] = [];
		const blocked = new ExtensionNotReadyError("relay extension pages still blocked 10000 ms after launch");
		const startedAt = performance.now();
		const outcome = await launchWithExtensionReady(
			async () => ({}),
			{ readyBy: inMs(60_000) },
			async () => {
				throw blocked;
			},
			{ launch: launchWithClose(signals, () => Promise.withResolvers<void>().promise), graceMs: 100 },
		).catch((error: unknown) => error);
		expect(outcome).toBe(blocked);
		expect(blocked.message).toContain(
			"not confirmed: it did not finish within 100 ms, so a kill of its process group",
		);
		expect(signals[0]?.aborted).toBe(true);
		expect(performance.now() - startedAt).toBeLessThan(5_000);
	});

	it("requests the kill when the close fails, keeping the failure", async () => {
		const signals: AbortSignal[] = [];
		const blocked = new ExtensionNotReadyError("relay extension pages still blocked 10000 ms after launch");
		const outcome = await launchWithExtensionReady(
			async () => ({}),
			{ readyBy: inMs(60_000) },
			async () => {
				throw blocked;
			},
			{
				launch: launchWithClose(signals, async () => {
					throw new Error("Protocol error (Browser.close): Target closed");
				}),
			},
		).catch((error: unknown) => error);
		expect(outcome).toBe(blocked);
		expect(blocked.message).toContain("not confirmed: closing it failed (Protocol error (Browser.close)");
		expect(signals[0]?.aborted).toBe(true);
	});

	it("requests the kill when the launch rejects before handing over its browser, keeping the launch's error", async () => {
		const signals: AbortSignal[] = [];
		const installFailed = new Error("Protocol error (Extensions.loadUnpacked): Manifest file is missing");
		const outcome = await launchWithExtensionReady(
			async () => ({}),
			{ readyBy: inMs(60_000) },
			async () => "ready",
			{
				launch: async options => {
					if (options.signal) signals.push(options.signal);
					throw installFailed;
				},
			},
		).catch((error: unknown) => error);
		expect(outcome).toBe(installFailed);
		expect(installFailed.message).toContain("not confirmed: the launch rejected before handing over its browser");
		expect(signals[0]?.aborted).toBe(true);
	});

	it("fails named, and requests the kill, when the fixture closes mid-launch", async () => {
		const signals: AbortSignal[] = [];
		const closing = new AbortController();
		const launched = Promise.withResolvers<void>();
		const outcome = launchWithExtensionReady(
			async () => ({}),
			{ readyBy: inMs(60_000), cancel: closing.signal },
			async () => "ready",
			{
				launch: options => {
					launched.resolve();
					return heldLaunch(signals)(options);
				},
				graceMs: 50,
			},
		).catch((error: unknown) => error);
		await launched.promise;
		closing.abort();
		expect(await outcome).toBeInstanceOf(ExtensionNotReadyError);
		const message = ((await outcome) as Error).message;
		expect(message).toMatch(/^the fixture closed \d+ ms after launch, still waiting for the launch:/);
		expect(message).toContain("after a kill of its process group was requested when the fixture closed");
		expect(signals[0]?.aborted).toBe(true);
	});

	it("keeps the named failure when the profile scan rejects or throws at once", async () => {
		const scanFailures: Array<(userDataDir: string) => Promise<number[]>> = [
			async () => {
				throw Object.assign(new Error("EACCES: permission denied, open '/proc/1/cmdline'"), { code: "EACCES" });
			},
			() => {
				throw Object.assign(new Error("EACCES: permission denied, scandir '/proc'"), { code: "EACCES" });
			},
		];
		for (const scan of scanFailures) {
			let scans = 0;
			const outcome = await launchWithExtensionReady(
				async () => ({ userDataDir: "/omp-no-such-profile" }),
				{ readyBy: inMs(50) },
				async () => "ready",
				{
					launch: heldLaunch([]),
					graceMs: 50,
					scan: userDataDir => {
						scans++;
						return scan(userDataDir);
					},
				},
			).catch((error: unknown) => error);
			expect(outcome).toBeInstanceOf(ExtensionNotReadyError);
			expect((outcome as Error).message).toContain("still waiting for the launch");
			// The scan only adds to the message; on Linux it runs, elsewhere it has no /proc to read.
			if (process.platform === "linux") {
				expect(scans).toBe(1);
				expect((outcome as Error).message).toContain("the profile scan failed: EACCES");
			}
		}
	});

	it("names a Puppeteer timeout in the fixture's own wait with the time it took, and closes the browser", async () => {
		let closed = false;
		const browser = { close: async () => void (closed = true) } as unknown as Browser;
		const outcome = await launchWithExtensionReady(
			async () => ({}),
			{ readyBy: inMs(60_000) },
			async () => {
				throw new TimeoutError("Waiting for target failed: 1 ms exceeded");
			},
			{ launch: async () => browser },
		).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(ExtensionNotReadyError);
		expect((outcome as Error).message).toContain("still waiting for the fixture's wait for the extension");
		expect((outcome as Error).message).toMatch(/\(deadline 60000 ms\)|\(deadline 59999 ms\)/);
		const took = Number(/not ready (\d+) ms after launch/.exec((outcome as Error).message)?.[1]);
		expect(took).toBeLessThan(30_000);
		expect((outcome as Error).cause).toBeInstanceOf(TimeoutError);
		expect(closed).toBe(true);
	});
});

describe("processGroupAlive", () => {
	it("sees a detached process's group while it runs and not after it is gone", async () => {
		const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30_000)"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		});
		try {
			expect(await processGroupAlive(child.pid)).toBe(true);
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
		expect(await processGroupAlive(child.pid)).toBe(false);
	});

	// Process groups are what Linux and macOS have; on Windows the check walks the process tree instead.
	it.skipIf(process.platform === "win32")(
		"sees the group a leader left a child in after the leader exited",
		async () => {
			const leader = Bun.spawn(["sh", "-c", "sleep 300 & exit 0"], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				detached: true,
			});
			await leader.exited;
			try {
				// The leader is gone and reaped; its pid now names only the group its child still runs in.
				expect(await processGroupAlive(leader.pid)).toBe(true);
			} finally {
				process.kill(-leader.pid, "SIGKILL");
			}
			for (let tries = 0; tries < 100 && (await processGroupAlive(leader.pid)); tries++) await Bun.sleep(20);
			expect(await processGroupAlive(leader.pid)).toBe(false);
		},
	);
});

// browsersUsing reads /proc: the property it checks exists only on Linux.
describe.skipIf(process.platform !== "linux")("browsersUsing", () => {
	it("finds the profile flag only as a whole argument or title word", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browsers-using-"));
		const profile = path.join(dir, "p-1");
		const titles = [
			`chrome --type=renderer --user-data-dir=${profile} --lang=en`,
			`chrome --user-data-dir=${profile}0`,
			`chrome x--user-data-dir=${profile}`,
		];
		// exec -a sets the whole argv[0], as Chrome's rewritten title is one space-joined string. The children live
		// until the teardown below kills them.
		const titled = titles.map(title =>
			Bun.spawn(["bash", "-c", `exec -a ${JSON.stringify(title)} sleep infinity`], {
				stdin: "ignore",
				stdout: "ignore",
			}),
		);
		// The browser's own form: the flag as one NUL-separated argument (a shell builtin waits, so bash stays).
		const argument = Bun.spawn(["bash", "-c", "read || true", "chrome", `--user-data-dir=${profile}`], {
			stdin: "pipe",
			stdout: "ignore",
		});
		const children = [...titled, argument];
		try {
			// Until a child has exec'd, its cmdline is bash's, which names the flag in another form: wait for each title.
			const execd = async () => {
				const cmdlines = await Promise.all(
					titled.map(child => fs.readFile(`/proc/${child.pid}/cmdline`, "utf8").catch(() => "")),
				);
				return cmdlines.every((cmdline, index) => cmdline.startsWith(titles[index]!));
			};
			for (let tries = 0; tries < 500 && !(await execd()); tries++) await Bun.sleep(10);
			expect(await execd()).toBe(true);
			const found = new Set(await browsersUsing(profile));
			expect(children.map(child => found.has(child.pid))).toEqual([true, false, false, true]);
		} finally {
			for (const child of children) child.kill("SIGKILL");
			await Promise.all(children.map(child => child.exited));
			await removeWithRetries(dir);
		}
	});
});

describe("closeWithTest", () => {
	it("fails only the test that owns a fixture, also when that test times out before its cleanup fails", async () => {
		const out = await fs.mkdtemp(path.join(os.tmpdir(), "omp-close-with-test-"));
		try {
			const junit = path.join(out, "junit.xml");
			const run = Bun.spawnSync(
				[
					process.execPath,
					"test",
					"--reporter=junit",
					`--reporter-outfile=${junit}`,
					"./test/fixtures/close-with-test.fixture.ts",
				],
				{
					cwd: path.resolve(import.meta.dir, "../.."),
					env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
					// The fixture file runs in about 5 s; a hung child must not hold this test past its own timeout.
					timeout: 40_000,
				},
			);
			const log = run.stdout.toString() + run.stderr.toString();
			expect(run.signalCode ?? null).toBeNull();
			const report = await fs.readFile(junit, "utf8");
			const cases = new Map(
				[...report.matchAll(/<testcase name="([^"]*)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)].map(match => [
					match[1],
					match[3] ?? "",
				]),
			);
			expect([...cases.keys()]).toEqual([
				"times out, then its cleanup fails",
				"passes after a test whose cleanup failed late",
				"passes, and its cleanup fails",
				"fails, and its cleanup fails",
				"times out while it awaits a launch its cleanup cancels",
				"passes after a test whose cancelled launch rejected",
				"times out in setup, whose handshake then fails",
				"passes after a test whose setup failed after its timeout",
			]);
			// Bun's JUnit entry for a timed-out test holds only its TimeoutError; the cleanup error is in the log.
			expect(cases.get("times out, then its cleanup fails")).toContain("<failure");
			expect(cases.get("passes after a test whose cleanup failed late")).not.toContain("<failure");
			expect(cases.get("passes, and its cleanup fails")).toContain("CLEANUP-C");
			expect(cases.get("fails, and its cleanup fails")).toMatch(/Expected: 2[\s\S]*CLEANUP-D/);
			// The timed-out test's cleanup error is printed with that test, before its result line.
			expect(log).toMatch(/CLEANUP-A[\s\S]*\(fail\) times out, then its cleanup fails/);
			expect(log).not.toMatch(/\(fail\) times out[\s\S]*CLEANUP-A/);
			// A launch the cleanup cancelled rejects into an abandoned body: that row has its timeout, its cleanup
			// released what the row handed it (the next row checks the count), the next row passes, and nothing is
			// charged between them. That row never reaches its finally, so this cannot show a release that both
			// callers run happens once.
			expect(cases.get("times out while it awaits a launch its cleanup cancels")).toContain("<failure");
			expect(cases.get("passes after a test whose cancelled launch rejected")).not.toContain("<failure");
			expect(log).not.toContain("CANCELLED-LAUNCH");
			// A setup error after the cleanup closed the fixture stays in the abandoned body too.
			expect(cases.get("times out in setup, whose handshake then fails")).toContain("<failure");
			expect(cases.get("passes after a test whose setup failed after its timeout")).not.toContain("<failure");
			expect(log).not.toContain("SETUP-FAILED");
			expect(log).not.toMatch(/Unhandled error/);
		} finally {
			await removeWithRetries(out);
		}
	}, 60_000);
});

describe("cleanUpAll", () => {
	it("runs every step past failures and reports the fixture's failure first, then each cleanup failure in order", async () => {
		const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cleanup-all-profile-"));
		await fs.writeFile(path.join(profileDir, "Preferences"), "{}");
		const primary = new Error("the test's assertion");
		const first = new Error("the extension directory could not be removed");
		const last = new Error("the relay server would not stop");
		const outcome = await cleanUpAll(
			[
				() => {
					throw first;
				},
				() => removeWithRetries(profileDir),
				() => {
					throw last;
				},
			],
			{ error: primary },
		).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(AggregateError);
		expect((outcome as AggregateError).errors).toEqual([primary, first, last]);
		expect(
			await fs.stat(profileDir).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});
});
