import { afterEach, describe, expect, it, vi } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";
import {
	createProcessTerminalRenderHarness,
	type ProcessTerminalRenderHarness,
} from "./process-terminal-render-harness";

const PLATFORM_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, "platform");

// Geometry-reflow contract for the *real* terminal driven through the *real*
// renderer. These exercise the seam VirtualTerminal cannot model: the OS channel
// (SIGWINCH) and the DEC 2048 in-band channel disagreeing. The observable
// contract is `probe.last` — the width the transcript actually reflowed to.
describe("ProcessTerminal geometry reflow through the renderer", () => {
	let harness: ProcessTerminalRenderHarness | undefined;

	afterEach(() => {
		harness?.dispose();
		harness = undefined;
		if (PLATFORM_DESCRIPTOR) Object.defineProperty(process, "platform", PLATFORM_DESCRIPTOR);
		vi.restoreAllMocks();
	});

	it("reflows to the OS width on resize when in-band resize is inactive", async () => {
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.settle();
		expect(harness.probe.last).toBe(100);

		await harness.osResize(160, 40);

		expect(harness.terminal.columns).toBe(160);
		expect(harness.probe.last).toBe(160);
	});

	// Windows has no SIGWINCH: ConPTY resizes arrive as stdout `resize` alone.
	it.skipIf(process.platform === "win32")(
		"repaints at the current size on every SIGWINCH, also one that left the size as it was",
		async () => {
			// Two resizes that land while the event loop is busy (away and back, as a
			// terminal attach sends them) arrive as one SIGWINCH at the old size, and
			// dtach's `-r winch` reattach signals at an unchanged size on purpose. A
			// client that just attached shows nothing until omp repaints.
			harness = createProcessTerminalRenderHarness(100, 30);
			const row = "x".repeat(100);
			for (let signal = 0; signal < 2; signal++) {
				// Past the resize transaction's settle and anchor probe, so each signal starts its own.
				for (let frame = 0; frame < 8; frame++) await harness.settle();
				const from = harness.writes.length;
				await harness.sigwinch();
				// The in-place path paints after its settle and probe timeout, the alt borrow at once.
				for (let frame = 0; frame < 8; frame++) await harness.settle();
				expect(harness.writes.slice(from).join("")).toContain(row);
			}
			expect(harness.resizes).toEqual([
				{ columns: 100, rows: 30 },
				{ columns: 100, rows: 30 },
			]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"repaints while SIGWINCHes that change nothing come faster than a resize settles",
		async () => {
			// Restarting the open resize transaction on each such signal would hold the
			// in-place path's repaint for as long as the signals kept coming. Nothing
			// else asks for a frame here, so the repaint can only come from the signals.
			const savedInPlace = Bun.env.PI_TUI_RESIZE_IN_PLACE;
			Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
			try {
				harness = createProcessTerminalRenderHarness(100, 30);
				const row = "x".repeat(100);
				for (let frame = 0; frame < 8; frame++) await harness.settle();
				const from = harness.writes.length;
				let answered = from;
				for (let signal = 0; signal < 15; signal++) {
					await harness.sigwinch();
					// A terminal answers each cursor probe (its tag is the column it parks on).
					const unanswered = harness.writes.slice(answered).join("");
					answered = harness.writes.length;
					for (const [, column] of unanswered.matchAll(/\x1b\[(\d+)G\x1b\[6n/g))
						await harness.feed(`\x1b[1;${column}R`);
				}
				expect(harness.writes.slice(from).join("")).toContain(row);
			} finally {
				if (savedInPlace === undefined) delete Bun.env.PI_TUI_RESIZE_IN_PLACE;
				else Bun.env.PI_TUI_RESIZE_IN_PLACE = savedInPlace;
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"tells the renderer of an OS resize once, and of start()'s own SIGWINCH at an unchanged size not at all",
		async () => {
			harness = createProcessTerminalRenderHarness(100, 30);
			await harness.settle();
			expect(harness.signals).toContainEqual({ pid: process.pid, signal: "SIGWINCH" });
			expect(harness.resizes).toEqual([]);

			await harness.osResize(160, 40);

			expect(harness.resizes).toEqual([{ columns: 160, rows: 40 }]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"repaints on a SIGWINCH after a restart, at the size the terminal took while stopped",
		async () => {
			harness = createProcessTerminalRenderHarness(100, 30);
			await harness.settle();
			harness.tui.stop();
			Object.defineProperty(process.stdout, "columns", { value: 120, configurable: true });
			harness.tui.start();
			await harness.settle();
			const reported = harness.resizes.length;

			await harness.sigwinch();

			expect(harness.resizes.slice(reported)).toEqual([{ columns: 120, rows: 30 }]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"reports a size that changed while suspended as resized while stopped, and later resizes as not",
		async () => {
			harness = createProcessTerminalRenderHarness(100, 30);
			await harness.settle();
			harness.tui.stop();
			// Suspended: the size the process reads stays old until start()'s
			// refresh signal, whose stream listener emits `resize` first.
			harness.tui.start();
			const reported = harness.resizes.length;
			Object.defineProperty(process.stdout, "columns", { value: 120, configurable: true });
			process.stdout.emit("resize");
			await harness.settle();
			await harness.osResize(130, 30);

			expect(harness.resizes.slice(reported)).toEqual([
				{ columns: 120, rows: 30 },
				{ columns: 130, rows: 30 },
			]);
			expect(harness.resizedWhileStopped.slice(reported)).toEqual([true, false]);
		},
	);

	it("reflows to the OS width when the post-resize in-band report is missed", async () => {
		// The regression: SIGWINCH fires and process.stdout dims update, but the
		// matching DEC 2048 report is dropped/malformed. Before the fix the getter
		// stayed pinned to the cached report and the transcript reflowed at the old
		// width — content never resized.
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.feed("\x1b[?2048;1$y"); // DECRPM: 2048 supported -> in-band active
		await harness.inBand(30, 100, 600, 1000); // seed cached geometry at 100 cols
		expect(harness.probe.last).toBe(100);

		await harness.osResize(160, 40); // no follow-up in-band report

		expect(harness.terminal.columns).toBe(160);
		expect(harness.probe.last).toBe(160);
	});

	it("reflows to in-band geometry that disagrees with the OS (in-band stays authoritative)", async () => {
		// No OS resize: process.stdout stays at 100, but an in-band report claims
		// 140. The getter must keep preferring in-band (it can be more accurate than
		// ioctl under some multiplexers), so the reconcile fix must not make the OS
		// channel unconditionally win.
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.feed("\x1b[?2048;1$y");
		await harness.inBand(30, 100, 600, 1000);

		await harness.inBand(30, 140, 700, 1400);

		expect(harness.terminal.columns).toBe(140);
		expect(harness.probe.last).toBe(140);

		// A SIGWINCH that left the OS size as it was asks for a repaint at the
		// in-band size: it brings no newer OS size.
		const reported = harness.resizes.length;
		await harness.sigwinch();
		expect(harness.resizes.slice(reported)).toEqual([{ columns: 140, rows: 30 }]);
		expect(harness.terminal.columns).toBe(140);
		expect(harness.probe.last).toBe(140);
	});

	it("reflows when an in-band report is split across stdin reads", async () => {
		// A report fragmented mid-sequence must be reassembled by StdinBuffer within
		// the flush window and still drive a reflow — exercises the parser through
		// the full ProcessTerminal -> TUI stack.
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.feed("\x1b[?2048;1$y");
		await harness.inBand(30, 100, 600, 1000);

		await harness.feed("\x1b[48;40;160", ";800;1600t");

		expect(harness.terminal.columns).toBe(160);
		expect(harness.probe.last).toBe(160);
	});

	it("recovers the full height when the grow-back report carries colon subparameters (#4748)", async () => {
		// iOS soft keyboard under tmux-over-SSH: an in-band shrink lands (keyboard
		// up), then the keyboard is dismissed and the grow-back report arrives with
		// a spec-permitted `:`-subparameter and no accompanying OS resize. The
		// parser must ignore the subparameter — dropping the report leaves the
		// viewport pinned at the keyboard-present height.
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.feed("\x1b[?2048;1$y");
		await harness.inBand(15, 100, 300, 1000); // keyboard appears: 30 -> 15 rows
		expect(harness.terminal.rows).toBe(15);

		await harness.feed("\x1b[48;30;100;600;1000:0t"); // keyboard dismissed: grow back

		expect(harness.terminal.rows).toBe(30);
		expect(harness.terminal.columns).toBe(100);
	});

	it("stops rendering and raises SIGHUP when terminal input ends", async () => {
		// SIGHUP is the POSIX exit path; Windows quits directly (covered below).
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.settle();
		const rendersBeforeDisconnect = harness.probe.widths.length;
		const signalsBeforeDisconnect = harness.signals.length;

		await harness.endInput();
		harness.tui.requestRender(true);
		await harness.settle();

		expect(harness.probe.widths).toHaveLength(rendersBeforeDisconnect);
		expect(harness.signals.slice(signalsBeforeDisconnect)).toContainEqual({ pid: process.pid, signal: "SIGHUP" });
	});

	it("does not wait for terminal output to drain after input ends on Windows", async () => {
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		const quit = vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		harness = createProcessTerminalRenderHarness(100, 30);

		await harness.endInput();

		expect(quit).toHaveBeenCalledWith(129, { drainStdout: false });
		expect(harness.signals).toHaveLength(0);
	});

	it("stops rendering and raises SIGHUP when terminal output fails", async () => {
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.settle();
		const rendersBeforeDisconnect = harness.probe.widths.length;
		const signalsBeforeDisconnect = harness.signals.length;

		await harness.failOutput();
		harness.tui.requestRender(true);
		await harness.settle();

		expect(harness.probe.widths).toHaveLength(rendersBeforeDisconnect);
		expect(harness.signals.slice(signalsBeforeDisconnect)).toContainEqual({ pid: process.pid, signal: "SIGHUP" });
	});
});
