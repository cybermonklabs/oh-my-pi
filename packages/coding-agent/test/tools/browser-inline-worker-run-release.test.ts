/**
 * A Puppeteer tab on the inline tab worker runs its code in omp's own realm, like a cmux or Tern tab. A run that
 * times out with its code still pending must give the realm back, or every later runtime in the process fails
 * with "another same-realm JS runtime is running".
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as os from "node:os";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import * as rewriteImports from "@oh-my-pi/pi-coding-agent/eval/js/shared/rewrite-imports";
import * as toolBridge from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { type InProcessRunTab, runInProcessTab } from "@oh-my-pi/pi-coding-agent/tools/browser/in-process-run";
import * as navigation from "@oh-my-pi/pi-coding-agent/tools/browser/navigation";
import { setTurnQueuedForTest, type TurnQueuedForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/realm-turn";
import { type RunClock, runClock, setRunClockForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/run-clock";
import { acquireBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	setBeforeRunFinishedForTest,
	setBeforeRunRuntimeForTest,
	WorkerCore,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

function makeSession(): ToolSession {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
	};
}

/** Each tab worker the supervisor spawns falls back to the inline worker in omp's realm. */
function refuseWorkers(): void {
	// The `Worker` class seen as a plain function, so the spy can throw in its place.
	const workerGlobal = globalThis as unknown as { Worker: () => never };
	spyOn(workerGlobal, "Worker").mockImplementation(() => {
		throw new Error("this test refuses tab Workers, so tabs use the inline worker");
	});
}

async function openInlineTab(name: string): Promise<void> {
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: os.tmpdir() });
	const { tab } = await acquireTab(name, browser, { timeoutMs: 30_000 });
	if (tab.backend !== "worker") throw new Error(`expected a Puppeteer tab, got ${tab.backend}`);
	expect(tab.worker.mode).toBe("inline");
}

afterEach(async () => {
	// oxlint-disable-next-line unicorn/no-useless-spread -- releasing tabs mutates the map
	for (const name of [...getTabsMapForTest().keys()]) await releaseTab(name, { kill: false }).catch(() => undefined);
	vi.restoreAllMocks();
});

describe.skipIf(!CHROMIUM_AVAILABLE)("an inline tab worker's run that never settles", () => {
	it("gives the realm back when it times out, so the next tab runs", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("inline-stuck");
		// The run's budget is on a clock the test moves, and runs out only once the cell is running: the run times out
		// in its code however long a loaded host takes to start it.
		const clock = manualRunClock();
		setRunClockForTest(clock.clock);
		const started = realmGate("__omp_realm_gate_stuck");
		try {
			const stuck = runInTab("inline-stuck", {
				code: "globalThis.__omp_realm_gate_stuck.entered(); await new Promise(() => {});",
				timeoutMs: 300,
				session,
			}).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			await started.entered;
			clock.advance(300);
			expect(await stuck).toStartWith("Browser code execution timed out after 300ms");
		} finally {
			setRunClockForTest(undefined);
			started.open();
			Reflect.deleteProperty(globalThis, "__omp_realm_gate_stuck");
		}

		// Another runtime in this realm can start: the stuck run's runtime was discarded.
		let probe: JsRuntime | undefined;
		try {
			probe = new JsRuntime({ initialCwd: os.tmpdir(), sessionId: "after-inline-timeout" });
		} finally {
			probe?.dispose();
		}
		await openInlineTab("inline-next");
		expect((await runInTab("inline-next", { code: "1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
	}, 120_000);

	it("times out in real time once its cell runs, and gives the realm back", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("inline-stuck-real");
		// Real timers end to end: the run's own timeout, not a test clock, ends the hung cell.
		const started = realmGate("__omp_realm_gate_stuck_real");
		try {
			const stuck = runInTab("inline-stuck-real", {
				code: "globalThis.__omp_realm_gate_stuck_real.entered(); await new Promise(() => {});",
				timeoutMs: 3_000,
				session,
			}).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			// A cell that never starts ends `stuck` with "did not start": that fails the check below at once.
			await Promise.race([started.entered, stuck]);
			expect(await stuck).toStartWith("Browser code execution timed out after 3000ms");
		} finally {
			started.open();
			Reflect.deleteProperty(globalThis, "__omp_realm_gate_stuck_real");
		}
		await openInlineTab("inline-next-real");
		expect((await runInTab("inline-next-real", { code: "1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
	}, 120_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("two inline tab workers in one realm", () => {
	it("runs the second tab's code once the first tab's run gives the realm back, instead of failing it", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("inline-holder");
		await openInlineTab("inline-waiter");
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const hold = { entered: () => entered.resolve(), wait: gate.promise };
		Object.assign(globalThis, { __omp_inline_realm_gate: hold });
		try {
			// The holder's code owns the realm until a macrotask after its gate opens.
			const holding = runInTab("inline-holder", {
				code: "globalThis.__omp_inline_realm_gate.entered(); await globalThis.__omp_inline_realm_gate.wait; await new Promise(resolve => setImmediate(resolve)); 'held';",
				timeoutMs: 30_000,
				session,
			});
			await entered.promise;
			// The gate opens as the waiter's run is about to build its runtime, so the waiter asks for the realm while
			// the holder still has it: microtasks all run before the holder's macrotask.
			setBeforeRunRuntimeForTest(async () => {
				gate.resolve();
			});
			const waiting = runInTab("inline-waiter", { code: "1 + 1;", timeoutMs: 30_000, session });
			expect((await waiting).returnValue).toBe(2);
			expect((await holding).returnValue).toBe("held");
		} finally {
			setBeforeRunRuntimeForTest(undefined);
			gate.resolve();
			Reflect.deleteProperty(globalThis, "__omp_inline_realm_gate");
		}
	}, 120_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("an inline tab run that another tab's run holds the realm against", () => {
	it("is refused at once when the holder is its own caller, through a tool call, instead of waiting on itself", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("inline-outer");
		await openInlineTab("inline-inner");
		// The outer tab's code calls a host tool that runs code in the inner tab, as `tool.browser` or a PDF `tool.read`
		// does: the call crosses the outer worker's transport to the host and the inner worker's transport back.
		const callTool = spyOn(toolBridge, "callSessionTool").mockImplementation(async () => {
			try {
				return `ran: ${(await runInTab("inline-inner", { code: "1 + 1;", timeoutMs: 20_000, session })).returnValue}`;
			} catch (error) {
				return `failed: ${error instanceof Error ? error.message : String(error)}`;
			}
		});
		try {
			const outer = await runInTab("inline-outer", {
				code: 'await __omp_call_tool__("nested", {});',
				timeoutMs: 60_000,
				session,
			});
			// The realm takes one run at a time, so the nested run cannot run while its caller holds it; it is refused.
			expect(outer.returnValue).toBe(
				"failed: Cannot initialize a JS runtime while another same-realm JS runtime is running",
			);
		} finally {
			callTool.mockRestore();
		}
	}, 120_000);

	it("keeps its tab when its budget runs out before its turn, and runs the next call there", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("inline-holder");
		await openInlineTab("inline-late");
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		Object.assign(globalThis, {
			__omp_inline_realm_gate: { entered: () => entered.resolve(), wait: gate.promise },
		});
		try {
			const holding = runInTab("inline-holder", {
				code: "globalThis.__omp_inline_realm_gate.entered(); await globalThis.__omp_inline_realm_gate.wait; 'held';",
				timeoutMs: 60_000,
				session,
			});
			await entered.promise;
			const late = getTabsMapForTest().get("inline-late");
			const error = await runInTab("inline-late", { code: "1 + 1;", timeoutMs: 500, session }).then(
				() => undefined,
				(reason: unknown) => (reason instanceof Error ? reason.message : String(reason)),
			);
			gate.resolve();
			expect((await holding).returnValue).toBe("held");
			// The tab that ran out of budget before its code started is the same live tab, and runs the next call.
			expect(getTabsMapForTest().get("inline-late")).toBe(late);
			expect(late?.state).toBe("alive");
			expect((await runInTab("inline-late", { code: "1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
			// The message says the code never started, not that it ran out of time, which kills a tab.
			expect(error).toStartWith("Browser code did not start within its 500ms budget");
		} finally {
			gate.resolve();
			Reflect.deleteProperty(globalThis, "__omp_inline_realm_gate");
		}
	}, 120_000);
});

/** A cmux or Tern tab: its `tab.run` code executes in this process's realm. */
function inProcessTabForTest(): InProcessRunTab {
	let runtime: JsRuntime | undefined;
	return {
		runLabel: "fake-run",
		page: {},
		browser: {},
		ensureRuntime: snapshot =>
			(runtime ??= new JsRuntime({ initialCwd: snapshot.cwd, sessionId: `fake-${crypto.randomUUID()}` })),
		setRunContext: () => {},
		clearRunContext: () => {},
		discardRuntime: () => {
			runtime?.dispose();
			runtime = undefined;
		},
	};
}

describe.skipIf(!CHROMIUM_AVAILABLE)("an inline tab run and an in-process tab run take turns at the realm", () => {
	const holdCode =
		"globalThis.__omp_inline_realm_gate.entered(); await globalThis.__omp_inline_realm_gate.wait; 'held';";

	it("an inline run waits for an in-process run", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("inline-after-in-process");
		const inProcessTab = inProcessTabForTest();
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		Object.assign(globalThis, {
			__omp_inline_realm_gate: { entered: () => entered.resolve(), wait: gate.promise },
		});
		try {
			const holding = runInProcessTab(inProcessTab, {
				code: holdCode,
				timeoutMs: 60_000,
				session,
				snapshot: { cwd: os.tmpdir() },
			});
			await entered.promise;
			// The gate opens as the inline run is about to build its runtime: it asks for the realm while the in-process
			// run still has it.
			setBeforeRunRuntimeForTest(async () => {
				gate.resolve();
			});
			const waiting = runInTab("inline-after-in-process", { code: "1 + 1;", timeoutMs: 30_000, session });
			expect((await waiting).returnValue).toBe(2);
			expect((await holding).returnValue).toBe("held");
		} finally {
			setBeforeRunRuntimeForTest(undefined);
			gate.resolve();
			Reflect.deleteProperty(globalThis, "__omp_inline_realm_gate");
			inProcessTab.discardRuntime();
		}
	}, 120_000);

	it("an in-process run waits for an inline run", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("inline-before-in-process");
		const inProcessTab = inProcessTabForTest();
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		Object.assign(globalThis, {
			__omp_inline_realm_gate: { entered: () => entered.resolve(), wait: gate.promise },
		});
		try {
			const holding = runInTab("inline-before-in-process", { code: holdCode, timeoutMs: 60_000, session });
			await entered.promise;
			// Started while the inline run holds the realm; it runs once that run has finished.
			const waiting = runInProcessTab(inProcessTab, {
				code: "1 + 1;",
				timeoutMs: 30_000,
				session,
				snapshot: { cwd: os.tmpdir() },
			});
			gate.resolve();
			expect((await waiting).returnValue).toBe(2);
			expect((await holding).returnValue).toBe("held");
		} finally {
			gate.resolve();
			Reflect.deleteProperty(globalThis, "__omp_inline_realm_gate");
			inProcessTab.discardRuntime();
		}
	}, 120_000);
});

/** A gate tab code can hold the realm on: `globalThis[key].entered()` marks it held, `await globalThis[key].wait`. */
function realmGate(key: string): { entered: Promise<void>; open(): void; code(value: string): string } {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	Object.assign(globalThis, { [key]: { entered: () => entered.resolve(), wait: gate.promise } });
	return {
		entered: entered.promise,
		open: () => gate.resolve(),
		code: value => `globalThis.${key}.entered(); await globalThis.${key}.wait; ${JSON.stringify(value)};`,
	};
}

/** Opens `name` on a tab worker of its own thread; waits until its worker reports ready. */
async function openThreadedTab(name: string): Promise<void> {
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: os.tmpdir() });
	const { tab } = await acquireTab(name, browser, { timeoutMs: 60_000 });
	if (tab.backend !== "worker") throw new Error(`expected a Puppeteer tab, got ${tab.backend}`);
	expect(tab.worker.mode).not.toBe("inline");
}

/** Settles with what the next request for a realm turn found, as it is decided; removes its hook then. */
function nextTurnQueued(): Promise<TurnQueuedForTest> {
	const queued = Promise.withResolvers<TurnQueuedForTest>();
	setTurnQueuedForTest(found => {
		setTurnQueuedForTest(undefined);
		queued.resolve(found);
	});
	return queued.promise;
}

/** A run clock that moves only when the test advances it. */
function manualRunClock(): { clock: RunClock; advance(ms: number): void } {
	let now = performance.timeOrigin + performance.now();
	const timers: { at: number; fn: () => void; done: boolean }[] = [];
	const setTimer = (fn: () => void, ms: number): (() => void) => {
		const timer = { at: now + Math.max(0, ms), fn, done: false };
		timers.push(timer);
		return () => {
			timer.done = true;
		};
	};
	return {
		clock: {
			now: () => now,
			timeout: ms => {
				const controller = new AbortController();
				setTimer(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
				return controller.signal;
			},
			setTimer,
		},
		advance(ms) {
			now += ms;
			for (const timer of timers.filter(entry => !entry.done && entry.at <= now).sort((a, b) => a.at - b.at)) {
				timer.done = true;
				timer.fn();
			}
		},
	};
}

/** Calls `stall` in the microtask before each later message `matches` is delivered to the tab's worker. */
function beforeDelivery(name: string, matches: (msg: WorkerInbound) => boolean, stall: () => void): () => void {
	const tab = getTabsMapForTest().get(name);
	if (tab?.backend !== "worker") throw new Error(`expected a worker tab ${name}`);
	const worker = tab.worker;
	const send = worker.send;
	worker.send = msg => {
		if (matches(msg)) queueMicrotask(stall);
		send(msg);
	};
	return () => {
		worker.send = send;
	};
}

/** Blocks the host for `ms`. */
function blockHost(ms: number): void {
	const until = performance.now() + ms;
	while (performance.now() < until) {
		// Blocking on purpose.
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("the turn a run's code holds", () => {
	afterEach(() => {
		setBeforeRunRuntimeForTest(undefined);
		setBeforeRunFinishedForTest(undefined);
		setTurnQueuedForTest(undefined);
		setRunClockForTest(undefined);
		for (const key of ["__omp_realm_gate_a", "__omp_realm_gate_b", "__omp_late_evaluated", "__omp_n_evaluated"]) {
			Reflect.deleteProperty(globalThis, key);
		}
	});

	it("ends with the run: a run a finished run's detached tool call starts takes its turn like any other", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("turn-ended-outer");
		await openInlineTab("turn-ended-inner");
		await openInlineTab("turn-ended-third");
		const inner = realmGate("__omp_realm_gate_a");
		const callerEnded = Promise.withResolvers<void>();
		let started: Promise<unknown> | undefined;
		const callTool = spyOn(toolBridge, "callSessionTool").mockImplementation(async () => {
			// Runs after the calling run has finished: its tool call was not awaited.
			await callerEnded.promise;
			started = runInTab("turn-ended-inner", { code: inner.code("inner"), timeoutMs: 60_000, session });
			return "started";
		});
		try {
			const outer = await runInTab("turn-ended-outer", {
				code: 'void __omp_call_tool__("detached", {}); "outer";',
				timeoutMs: 30_000,
				session,
			});
			expect(outer.returnValue).toBe("outer");
			callerEnded.resolve();
			await inner.entered;
			// The inner run holds the realm; a third tab's run queues behind it instead of skipping the queue and being
			// refused. The gate opens once the third run's request for a turn is decided.
			const thirdQueued = nextTurnQueued();
			const third = runInTab("turn-ended-third", { code: "1 + 1;", timeoutMs: 60_000, session }).then(
				result => result.returnValue,
				(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			expect(await thirdQueued).toEqual({ skipped: false, waits: true });
			inner.open();
			expect(await third).toBe(2);
			expect(((await started) as { returnValue: unknown }).returnValue).toBe("inner");
		} finally {
			inner.open();
			callTool.mockRestore();
		}
	}, 180_000);

	it("is held across a tab worker of its own thread: a run its code starts through that tab is refused at once", async () => {
		const session = makeSession();
		refuseWorkers();
		await openInlineTab("turn-thread-caller");
		await openInlineTab("turn-thread-callee");
		vi.restoreAllMocks();
		await openThreadedTab("turn-thread-middle");
		// The inline caller's code runs code in the threaded tab, whose code runs code in another inline tab. The
		// caller holds the realm until that returns, so the innermost run cannot wait for its turn.
		const callTool = spyOn(toolBridge, "callSessionTool").mockImplementation(async name => {
			const [tab, code] =
				name === "to_middle"
					? ["turn-thread-middle", 'await __omp_call_tool__("to_callee", {});']
					: ["turn-thread-callee", "1 + 1;"];
			try {
				return `ran: ${(await runInTab(tab, { code, timeoutMs: 20_000, session })).returnValue}`;
			} catch (error) {
				return `failed: ${error instanceof Error ? error.message : String(error)}`;
			}
		});
		try {
			const caller = await runInTab("turn-thread-caller", {
				code: 'await __omp_call_tool__("to_middle", {});',
				timeoutMs: 60_000,
				session,
			});
			expect(caller.returnValue).toBe(
				"ran: failed: Cannot initialize a JS runtime while another same-realm JS runtime is running",
			);
		} finally {
			callTool.mockRestore();
		}
	}, 180_000);

	it("keeps keys an earlier call held when the budget runs out before the turn", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("turn-holder");
		await openInlineTab("turn-keys");
		await runInTab("turn-keys", {
			code: `await tab.goto("data:text/html,<title>keys</title>");
await tab.evaluate(() => {
	globalThis.__keys = [];
	addEventListener("keydown", event => __keys.push("down:" + event.key));
	addEventListener("keyup", event => __keys.push("up:" + event.key));
});
await tab.keyDown("Shift");`,
			timeoutMs: 30_000,
			session,
		});
		const holder = realmGate("__omp_realm_gate_a");
		try {
			const holding = runInTab("turn-holder", { code: holder.code("held"), timeoutMs: 60_000, session });
			await holder.entered;
			const late = await runInTab("turn-keys", { code: "1;", timeoutMs: 500, session }).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(late).toStartWith("Browser code did not start within its 500ms budget");
			holder.open();
			await holding;
			const keys = await runInTab("turn-keys", {
				code: "return await tab.evaluate(() => globalThis.__keys);",
				timeoutMs: 30_000,
				session,
			});
			expect(keys.returnValue).toEqual(["down:Shift"]);
		} finally {
			holder.open();
		}
	}, 180_000);

	it("names the time it spent waiting for its turn when its code then runs out of time", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("turn-wait-holder");
		await openInlineTab("turn-wait-late");
		// The runs' budgets are measured on a clock the test moves, so the outcome does not hang on how much of the
		// budget a slow host leaves after the wait.
		const clock = manualRunClock();
		setRunClockForTest(clock.clock);
		const holder = realmGate("__omp_realm_gate_a");
		const lateStarted = realmGate("__omp_realm_gate_b");
		try {
			const holding = runInTab("turn-wait-holder", { code: holder.code("held"), timeoutMs: 60_000, session });
			await holder.entered;
			const lateQueued = nextTurnQueued();
			const late = runInTab("turn-wait-late", {
				code: "globalThis.__omp_realm_gate_b.entered(); await new Promise(() => {});",
				timeoutMs: 3_000,
				session,
			}).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(await lateQueued).toEqual({ skipped: false, waits: true });
			// The late run waits 500 ms of its budget for its turn, then its code starts and uses up the rest.
			clock.advance(500);
			holder.open();
			await holding;
			await lateStarted.entered;
			clock.advance(2_500);
			const message = await late;
			const note =
				/^Browser code execution timed out after 3000ms(?: \(stalled on [^)]*\))?; (\d+)ms of it went to waiting for the run's JavaScript turn before the cell started/;
			expect(message).toMatch(note);
			expect(Number(note.exec(message)?.[1])).toBe(500);
		} finally {
			holder.open();
		}
	}, 180_000);

	it("keeps a queued inline tab when the host stalls past every deadline, and takes a retry made at once", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("stall-holder");
		await openInlineTab("stall-waiter");
		const holder = realmGate("__omp_realm_gate_a");
		try {
			const holding = runInTab("stall-holder", { code: holder.code("held"), timeoutMs: 60_000, session });
			await holder.entered;
			const waiterQueued = nextTurnQueued();
			// The caller calls again in the rejection's own continuation, as the error tells it to.
			const late = runInTab("stall-waiter", { code: "1;", timeoutMs: 300, session }).then(
				() => ({ message: "ran", retry: undefined }),
				(error: unknown) => ({
					message: error instanceof Error ? error.message : String(error),
					retry: runInTab("stall-waiter", { code: "1 + 1;", timeoutMs: 30_000, session }).then(
						result => result.returnValue,
						(retryError: unknown) =>
							`failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
					),
				}),
			);
			expect(await waiterQueued).toEqual({ skipped: false, waits: true });
			// The host blocks past the run's budget and the supervisor's grace after it, so both timers are due at once.
			const until = performance.now() + 2_000;
			while (performance.now() < until) {
				// Blocking on purpose.
			}
			const { message, retry } = await late;
			expect(message).toStartWith("Browser code did not start within its 300ms budget");
			expect(getTabsMapForTest().get("stall-waiter")?.state).toBe("alive");
			holder.open();
			await holding;
			expect(await retry).toBe(2);
		} finally {
			holder.open();
		}
	}, 180_000);

	it("never evaluates a cell past its deadline when the holder lets go before the stalled host's timers run", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("expired-holder");
		await openInlineTab("expired-waiter");
		const holder = realmGate("__omp_realm_gate_a");
		try {
			const holding = runInTab("expired-holder", { code: holder.code("held"), timeoutMs: 60_000, session });
			await holder.entered;
			const waiterQueued = nextTurnQueued();
			const late = runInTab("expired-waiter", {
				code: "globalThis.__omp_late_evaluated = true; 1;",
				timeoutMs: 300,
				session,
			}).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(await waiterQueued).toEqual({ skipped: false, waits: true });
			// The host blocks past both deadlines and lets the holder go before it yields: the holder's end, the turn
			// and the compile all advance in promise continuations, ahead of the overdue timers.
			const until = performance.now() + 2_000;
			while (performance.now() < until) {
				// Blocking on purpose.
			}
			holder.open();
			expect(await late).toStartWith("Browser code did not start within its 300ms budget");
			expect(Reflect.get(globalThis, "__omp_late_evaluated")).toBeUndefined();
			expect(getTabsMapForTest().get("expired-waiter")?.state).toBe("alive");
			await holding;
		} finally {
			holder.open();
		}
	}, 180_000);

	it("holds the realm while a cut-off cell compiles: the next run waits, the cell never runs, the tab keeps its state", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("compile-keys");
		await openInlineTab("compile-other");
		await runInTab("compile-keys", {
			code: `var kept = 41;
await tab.goto("data:text/html,<title>keys</title>");
await tab.evaluate(() => {
	globalThis.__keys = [];
	addEventListener("keydown", event => __keys.push("down:" + event.key));
	addEventListener("keyup", event => __keys.push("up:" + event.key));
});
await tab.keyDown("Shift");`,
			timeoutMs: 30_000,
			session,
		});
		// The cell's compile, inside `JsRuntime.run` (which holds the realm's run slot by then), takes longer than its
		// budget.
		const compiling = Promise.withResolvers<void>();
		const compiled = Promise.withResolvers<void>();
		const wrap = rewriteImports.wrapCode;
		const slowCompile = spyOn(rewriteImports, "wrapCode").mockImplementation(async code => {
			if (code.includes("'held in compile'")) {
				compiling.resolve();
				await compiled.promise;
			}
			return await wrap(code);
		});
		try {
			const late = runInTab("compile-keys", {
				code: "globalThis.__omp_late_evaluated = true; 'held in compile';",
				timeoutMs: 500,
				session,
			}).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			await Promise.race([
				compiling.promise,
				late.then(message => Promise.reject(new Error(`settled first: ${message}`))),
			]);
			expect(await late).toStartWith(
				"Browser code did not start within its 500ms budget: it was still being compiled",
			);
			expect(getTabsMapForTest().get("compile-keys")?.state).toBe("alive");
			// Another tab's run waits for the compile, which still holds the realm.
			const otherQueued = nextTurnQueued();
			const other = runInTab("compile-other", { code: "1 + 1;", timeoutMs: 30_000, session });
			expect(await otherQueued).toEqual({ skipped: false, waits: true });
			compiled.resolve();
			expect((await other).returnValue).toBe(2);
			expect(Reflect.get(globalThis, "__omp_late_evaluated")).toBeUndefined();
			const state = await runInTab("compile-keys", {
				code: "return [kept, await tab.evaluate(() => globalThis.__keys)];",
				timeoutMs: 30_000,
				session,
			});
			expect(state.returnValue).toEqual([41, ["down:Shift"]]);
		} finally {
			compiled.resolve();
			slowCompile.mockRestore();
		}
	}, 180_000);

	it("cancels a retry that waits for the previous call's cleanup: none of its code runs", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("cancel-holder");
		await openInlineTab("cancel-waiter");
		const holder = realmGate("__omp_realm_gate_a");
		// The first run to finish holds its cleanup open, the core still busy with it, until the test lets it go.
		const cleanup = Promise.withResolvers<void>();
		const cleanupHeld = Promise.withResolvers<void>();
		let held = false;
		setBeforeRunFinishedForTest(async () => {
			if (held) return;
			held = true;
			cleanupHeld.resolve();
			await cleanup.promise;
		});
		const retryCancel = new AbortController();
		const retryCode = "globalThis.__omp_late_evaluated = true; 2;";
		// The caller cancels the retry right after it is sent, while it waits for the cut-off run's cleanup.
		const restore = beforeDelivery(
			"cancel-waiter",
			msg => msg.type === "run" && msg.code === retryCode,
			() => retryCancel.abort(),
		);
		try {
			const holding = runInTab("cancel-holder", { code: holder.code("held"), timeoutMs: 60_000, session });
			await holder.entered;
			// Its budget runs out while it waits for its turn; its cleanup is held, so the watchdog answers its caller.
			const late = runInTab("cancel-waiter", { code: "1;", timeoutMs: 300, session }).then(
				() => ({ message: "ran", retry: undefined }),
				(error: unknown) => ({
					message: error instanceof Error ? error.message : String(error),
					retry: runInTab("cancel-waiter", {
						code: retryCode,
						timeoutMs: 30_000,
						session,
						signal: retryCancel.signal,
					}).then(
						result => `returned ${String(result.returnValue)}`,
						(retryError: unknown) => retryError,
					),
				}),
			);
			await cleanupHeld.promise;
			const { message, retry } = await late;
			expect(message).toStartWith("Browser code did not start within its 300ms budget");
			// Let the cleanup and the realm go before reading the retry's outcome, so a retry the cancel missed runs.
			cleanup.resolve();
			holder.open();
			await holding;
			expect(await retry).toBeInstanceOf(ToolAbortError);
			expect(Reflect.get(globalThis, "__omp_late_evaluated")).toBeUndefined();
			expect(getTabsMapForTest().get("cancel-waiter")?.state).toBe("alive");
			expect((await runInTab("cancel-waiter", { code: "1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
		} finally {
			restore();
			cleanup.resolve();
			holder.open();
		}
	}, 180_000);

	it("does not answer busy to a retry when the call it replaces was itself waiting for cleanup", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("chain-holder");
		await openInlineTab("chain-waiter");
		const holder = realmGate("__omp_realm_gate_a");
		const cleanup = Promise.withResolvers<void>();
		let held = false;
		setBeforeRunFinishedForTest(async () => {
			if (held) return;
			held = true;
			await cleanup.promise;
		});
		const nCode = "globalThis.__omp_n_evaluated = true; 'n';";
		// The host stalls between the second call's dispatch and its delivery, past both its deadlines, so its
		// watchdog fires while it waits for the first call's cleanup.
		const restore = beforeDelivery(
			"chain-waiter",
			msg => msg.type === "run" && msg.code === nCode,
			() => blockHost(2_000),
		);
		try {
			const holding = runInTab("chain-holder", { code: holder.code("held"), timeoutMs: 60_000, session });
			await holder.entered;
			const chain = runInTab("chain-waiter", { code: "1;", timeoutMs: 300, session }).then(
				() => {
					throw new Error("the first call ran");
				},
				() =>
					runInTab("chain-waiter", { code: nCode, timeoutMs: 300, session }).then(
						() => {
							throw new Error("the second call ran");
						},
						(nError: unknown) => {
							// The third call is made at once, and the first call's cleanup ends right after.
							const retry = runInTab("chain-waiter", { code: "1 + 1;", timeoutMs: 30_000, session }).then(
								result => result.returnValue,
								(retryError: unknown) =>
									`failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
							);
							cleanup.resolve();
							return { nMessage: nError instanceof Error ? nError.message : String(nError), retry };
						},
					),
			);
			const { nMessage, retry } = await chain;
			expect(nMessage).toStartWith("Browser code did not start within its 300ms budget");
			holder.open();
			await holding;
			expect(await retry).toBe(2);
			expect(Reflect.get(globalThis, "__omp_n_evaluated")).toBeUndefined();
		} finally {
			restore();
			cleanup.resolve();
			holder.open();
		}
	}, 180_000);

	it("never evaluates a cell when the host stalls between its dispatch and its delivery past its deadline", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("dispatch-stall");
		// An earlier run, so this cell's compile needs no parser load.
		expect((await runInTab("dispatch-stall", { code: "1;", timeoutMs: 30_000, session })).returnValue).toBe(1);
		const lateCode = "globalThis.__omp_late_evaluated = true; 1;";
		const restore = beforeDelivery(
			"dispatch-stall",
			msg => msg.type === "run" && msg.code === lateCode,
			() => blockHost(2_000),
		);
		try {
			const late = await runInTab("dispatch-stall", { code: lateCode, timeoutMs: 300, session }).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(late).toStartWith("Browser code did not start within its 300ms budget");
			expect(Reflect.get(globalThis, "__omp_late_evaluated")).toBeUndefined();
			expect(getTabsMapForTest().get("dispatch-stall")?.state).toBe("alive");
			expect((await runInTab("dispatch-stall", { code: "1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
		} finally {
			restore();
		}
	}, 180_000);

	it("runs a threaded tab's calls when the host's run clock reads 120 s behind or ahead of the worker's", async () => {
		const session = makeSession();
		await openThreadedTab("skew-threaded");
		// Each thread's clock has its own origin; a wall-clock step or a suspend between the two threads' starts sets
		// them apart by that much. Here the host's clock alone moves, by more than the call's budget.
		setRunClockForTest(undefined);
		const real = runClock();
		for (const offsetMs of [-120_000, 120_000]) {
			setRunClockForTest({ now: () => real.now() + offsetMs, timeout: real.timeout, setTimer: real.setTimer });
			const outcome = await runInTab("skew-threaded", { code: "1 + 1;", timeoutMs: 30_000, session }).then(
				result => result.returnValue,
				(error: unknown) => `failed at ${offsetMs} ms: ${error instanceof Error ? error.message : String(error)}`,
			);
			expect(outcome).toBe(2);
		}
	}, 180_000);

	it("names a hung tab.goto's timeout within what is left of a late-delivered run's budget, and keeps the tab", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("late-goto");
		const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
		const url = `http://127.0.0.1:${server.port}/hang`;
		const code = `await tab.goto(${JSON.stringify(url)});`;
		// The run's budget is on a clock the test moves: 1,250 ms of its 3,000 ms go by before the inline worker gets
		// the run, as a host stall there does, and no more. The goto's own bound is real time, so it fails named
		// however slow the host is, and its bound shows it came out of what was left.
		const clock = manualRunClock();
		setRunClockForTest(clock.clock);
		const restore = beforeDelivery(
			"late-goto",
			msg => msg.type === "run" && msg.code === code,
			() => clock.advance(1_250),
		);
		try {
			const message = await runInTab("late-goto", { code, timeoutMs: 3_000, session }).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			const named = /^tab\.goto\(.*\) timed out after (\d+)ms; pending navigation stopped/;
			expect(message).toMatch(named);
			// 1,750 ms were left: the goto gets them less its reserve, not the cell budget less the slack (2,000 ms).
			expect(Number(named.exec(message)?.[1])).toBe(875);
			expect(getTabsMapForTest().get("late-goto")?.state).toBe("alive");
			expect((await runInTab("late-goto", { code: "1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
		} finally {
			restore();
			server.stop(true);
		}
	}, 180_000);

	it("gives a tab.goto started with under a second of the run's budget left half of it, not a 1 ms bound", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("late-goto-ok");
		const code = `await tab.goto("data:text/html,<title>ok</title>"); "goto ran";`;
		// The run's budget is on a clock the test moves: 2,000 ms of its 3,000 ms go by before the inline worker gets
		// the run, and no more, so the cell starts with 1,000 ms left. The navigation itself is recorded, not run: how
		// fast a page loads on a loaded host says nothing about the bound it was given.
		const clock = manualRunClock();
		setRunClockForTest(clock.clock);
		const bounds: number[] = [];
		const navigate = spyOn(navigation, "navigateMainFrame").mockImplementation(async (_page, _waitUntil, timeout) => {
			bounds.push(timeout);
		});
		const restore = beforeDelivery(
			"late-goto-ok",
			msg => msg.type === "run" && msg.code === code,
			() => clock.advance(2_000),
		);
		try {
			const outcome = await runInTab("late-goto-ok", { code, timeoutMs: 3_000, session }).then(
				result => result.returnValue,
				(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			expect(outcome).toBe("goto ran");
			expect(bounds).toEqual([500]);
		} finally {
			restore();
			navigate.mockRestore();
		}
	}, 180_000);

	it("names the realm wait in a tab.goto timeout when the wait used most of the run's budget", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("wait-goto-holder");
		await openInlineTab("wait-goto");
		const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
		const url = `http://127.0.0.1:${server.port}/hang`;
		// The runs' budgets are on a clock the test moves: it moves only for the wait, by 4,000 ms of the run's 6,000 ms
		// budget; the navigation then gets what is left, in real time.
		const clock = manualRunClock();
		setRunClockForTest(clock.clock);
		const holder = realmGate("__omp_realm_gate_a");
		try {
			const holding = runInTab("wait-goto-holder", { code: holder.code("held"), timeoutMs: 60_000, session });
			await holder.entered;
			const lateQueued = nextTurnQueued();
			const late = runInTab("wait-goto", {
				code: `await tab.goto(${JSON.stringify(url)});`,
				timeoutMs: 6_000,
				session,
			}).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(await lateQueued).toEqual({ skipped: false, waits: true });
			clock.advance(4_000);
			holder.open();
			await holding;
			const message = await late;
			const note =
				/^tab\.goto\(.*\) timed out after \d+ms; the run waited (\d+)ms for its JavaScript turn before the cell started; pending navigation stopped/;
			expect(message).toMatch(note);
			expect(Number(note.exec(message)?.[1])).toBe(4_000);
			expect(getTabsMapForTest().get("wait-goto")?.state).toBe("alive");
		} finally {
			holder.open();
			server.stop(true);
		}
	}, 180_000);

	it("ends a run that waits for the previous run's cleanup at once when the core is terminated", async () => {
		const handle = await acquireBrowser({ kind: "headless", headless: true }, { cwd: os.tmpdir() });
		if (!("wsEndpoint" in handle) || !handle.wsEndpoint) throw new Error("expected a CDP endpoint");
		const results = new Map<string, PromiseWithResolvers<Extract<WorkerOutbound, { type: "result" }>>>();
		const resultFor = (id: string) => {
			let entry = results.get(id);
			if (!entry) {
				entry = Promise.withResolvers();
				results.set(id, entry);
			}
			return entry.promise;
		};
		const ready = Promise.withResolvers<WorkerOutbound>();
		let receive!: (message: WorkerInbound) => void;
		const core = new WorkerCore(
			{
				send(message) {
					if (message.type === "ready" || message.type === "init-failed") ready.resolve(message);
					if (message.type === "result") {
						resultFor(message.id);
						results.get(message.id)?.resolve(message);
					}
				},
				onMessage(handler) {
					receive = handler as (message: WorkerInbound) => void;
					return () => {};
				},
				close() {},
			},
			false,
		);
		receive({
			type: "init",
			payload: {
				mode: "headless",
				browserWSEndpoint: handle.wsEndpoint,
				safeDir: getPuppeteerDir(),
				uploadDir: os.tmpdir(),
			},
		});
		expect((await ready.promise).type).toBe("ready");
		// The first run times out, and its cleanup is held open, the core still busy with it.
		const cleanupHeld = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		setBeforeRunFinishedForTest(async () => {
			cleanupHeld.resolve();
			await cleanup.promise;
		});
		const send = (id: string, code: string, timeoutMs: number) =>
			receive({
				type: "run",
				id,
				name: "terminate-waiter",
				code,
				timeoutMs,
				deadline: runClock().now() + timeoutMs,
				session: { cwd: os.tmpdir() },
			});
		try {
			send("first", "await new Promise(() => {});", 300);
			await cleanupHeld.promise;
			send("retry", "globalThis.__omp_late_evaluated = true; 2;", 30_000);
			core.terminate();
			const answered = await Promise.race([
				resultFor("retry"),
				Bun.sleep(5_000).then(() => "still waiting for the first run's cleanup" as const),
			]);
			if (typeof answered === "string") throw new Error(answered);
			expect(answered.ok).toBe(false);
			expect(answered.ok ? undefined : answered.error.message).toBe("Tab worker terminated");
			expect(Reflect.get(globalThis, "__omp_late_evaluated")).toBeUndefined();
		} finally {
			cleanup.resolve();
		}
	}, 180_000);

	it("reports a hung tab.goto's named error before the run's own timeout when the host stalls past both, and keeps the tab", async () => {
		refuseWorkers();
		const session = makeSession();
		await openInlineTab("race-goto");
		const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
		const url = `http://127.0.0.1:${server.port}/hang`;
		const tab = getTabsMapForTest().get("race-goto");
		// Real timers for the run's own timeout and for the goto's bound. The supervisor's watchdog (the run's deadline
		// plus grace) is held, so the run's timeout alone competes with the goto's report. Right after the goto arms its
		// timeout, the host stalls past the run's deadline: both timers are due when it wakes, so however slow the host,
		// the outcome shows which one omp lets win.
		setRunClockForTest(undefined);
		const real = runClock();
		let runDue = Number.NaN;
		setRunClockForTest({
			now: real.now,
			timeout: ms => {
				runDue = real.now() + ms;
				return real.timeout(ms);
			},
			setTimer: () => () => {},
		});
		const realNavigate = navigation.navigateMainFrame;
		const bounds: number[] = [];
		let stalledPastDeadline = false;
		const navigate = spyOn(navigation, "navigateMainFrame").mockImplementation((...args) => {
			bounds.push(args[2]);
			const navigating = realNavigate(...args);
			blockHost(runDue + 50 - real.now());
			stalledPastDeadline = real.now() > runDue;
			return navigating;
		});
		try {
			const message = await runInTab("race-goto", {
				code: `await tab.goto(${JSON.stringify(url)});`,
				timeoutMs: 3_000,
				session,
			}).then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(stalledPastDeadline).toBe(true);
			const named = /^tab\.goto\(.*\) timed out after (\d+)ms; pending navigation stopped/;
			expect(message).toMatch(named);
			// At most 3,000 ms were left when the goto started; it keeps min(1 s, half) of them for its report.
			expect(bounds).toEqual([Number(named.exec(message)?.[1])]);
			expect(bounds[0]).toBeLessThanOrEqual(2_000);
			setRunClockForTest(undefined);
			navigate.mockRestore();
			expect(getTabsMapForTest().get("race-goto")).toBe(tab);
			expect(tab?.state).toBe("alive");
			expect((await runInTab("race-goto", { code: "1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
		} finally {
			setRunClockForTest(undefined);
			navigate.mockRestore();
			server.stop(true);
		}
	}, 180_000);

	it("bounds a re-open's navigation by the open's own reserve when little of the open's budget is left", async () => {
		refuseWorkers();
		await openInlineTab("short-open");
		const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: os.tmpdir() });
		const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
		const url = `http://127.0.0.1:${server.port}/hang`;
		const real = navigation.navigateMainFrame;
		const bounds: number[] = [];
		const navigate = spyOn(navigation, "navigateMainFrame").mockImplementation(async (...args) => {
			bounds.push(args[2]);
			return await real(...args);
		});
		// The open's budget and its run's are on a clock the test moves: 200 ms of the open's 1,200 ms went by before
		// it, and no more go by, so the bound depends on the formula alone and not on the host's speed. Of the 1,000 ms
		// left the open keeps min(500 ms, half) = 500 ms for goto's report: its navigation gets exactly 500 ms (a flat
		// second on top of the run's budget gave it 750 ms). The navigation's own timeout is real time.
		const clock = manualRunClock();
		setRunClockForTest(clock.clock);
		try {
			const message = await acquireTab("short-open", browser, {
				url,
				timeoutMs: 1_200,
				deadlineStartMs: clock.clock.now() - 200,
			}).then(
				() => "opened",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(bounds).toEqual([500]);
			expect(message).toMatch(/^tab\.goto\(.*\) timed out after 500ms; pending navigation stopped/);
			expect(getTabsMapForTest().get("short-open")?.state).toBe("alive");
		} finally {
			setRunClockForTest(undefined);
			navigate.mockRestore();
			server.stop(true);
		}
	}, 180_000);

	it("keeps the tab an open created when its navigation reports its own timeout before the open's deadline", async () => {
		refuseWorkers();
		const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: os.tmpdir() });
		const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
		const url = `http://127.0.0.1:${server.port}/hang`;
		try {
			const timeoutMs = 4_000;
			const message = await acquireTab("new-open", browser, {
				url,
				timeoutMs,
				deadlineStartMs: performance.now(),
				signal: AbortSignal.timeout(timeoutMs),
			}).then(
				() => "opened",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(message).toMatch(/^tab\.goto\(.*\) timed out after \d+ms; pending navigation stopped/);
			expect(getTabsMapForTest().get("new-open")?.state).toBe("alive");
		} finally {
			server.stop(true);
		}
	}, 180_000);
});
