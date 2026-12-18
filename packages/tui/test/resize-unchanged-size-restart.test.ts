import { describe, expect, it } from "bun:test";
import { CURSOR_MARKER, TUI } from "@oh-my-pi/pi-tui";
import { ClockScheduler } from "./clock-scheduler";
import {
	committedThen,
	EDITOR_ROWS,
	FULLSCREEN,
	inTmux,
	LONG_HISTORY,
	modal,
	nonBlank,
	ProbeTerminal,
	run,
	SHOWN,
} from "./helpers/resize-probe";
import { withoutTerminalMultiplexer } from "./helpers/terminal-multiplexer";

// Resize notices around a stop and start. After a stop the terminal's previous
// owner (an external editor, the shell) may have moved the cursor; start()
// parks it again where stop() left it, so a resize before the first restarted
// frame is anchored by a cursor report.

withoutTerminalMultiplexer();

describe("a resize notice at an unchanged size around a stop and start", () => {
	for (const full of [false, true]) {
		it(`repaints a restart's first frame where the rows are (${full ? "screen full, history in scrollback" : "screen not full"})`, () => {
			// At a full screen the handoff's newline scrolls the rows up one.
			const history = full ? LONG_HISTORY : ["committed"];
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(["transcript", "status", "editor"], history));
			try {
				tui.start();
				run(scheduler, term, 1000);
				tui.stop();
				tui.start();
				run(scheduler, term, 1000);
				expect(nonBlank(term.getScrollBuffer())).toEqual([...history, "transcript", "status", "editor"]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [screen, moved] of [
		["screen not full", false],
		["screen not full", true],
		["screen full", false],
		["screen full", true],
		["screen not full, shell history in scrollback", false],
	] as const) {
		for (const inPlace of [false, true]) {
			it(`keeps the rows through a real resize before the first restarted frame (cursor ${moved ? "moved" : "untouched"} in the handoff, ${screen}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
				// An external editor can leave the cursor anywhere; start() parks it
				// again where stop() handed it off, so the resize's cursor report
				// measures how far the grow pulled scrollback down.
				Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
				const history = screen === "screen full" ? LONG_HISTORY : ["committed"];
				const live = ["transcript", "status", "editor"];
				const term = new ProbeTerminal(40, 12);
				if (screen.endsWith("scrollback")) {
					// A shell cleared with Ctrl+L before omp started.
					term.write(`${Array.from({ length: 30 }, (_, i) => `shell-${i}\r\n`).join("")}\x1b[H\x1b[2J`);
				}
				const scheduler = new ClockScheduler(3);
				const tui = new TUI(term, undefined, { renderScheduler: scheduler });
				tui.setFrameProvider(committedThen(live, history));
				try {
					tui.start();
					run(scheduler, term, 1000);
					tui.stop();
					if (moved) {
						// To the first live row.
						const row = term.getViewport().findIndex(text => text.trimEnd() === "transcript");
						term.write(`\x1b[${row + 1};1H`);
					}
					tui.start();
					term.resize(40, 13);
					run(scheduler, term, 1000);
					const shown = nonBlank(term.getScrollBuffer()).filter(row => !row.startsWith("shell-"));
					expect(shown).toEqual([...history, ...live]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const [tmux, moved, inPlace] of [
		[false, false, false],
		[false, false, true],
		[false, true, false],
		[true, true, false],
		[true, true, true],
	] as const) {
		it(`keeps the rows through a grow before the first frame of a provider set right after a restart (cursor ${moved ? "moved" : "untouched"} in the handoff, ${tmux ? "multiplexer" : "direct"}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			// The new provider's cache starts empty while the old rows stay on
			// screen: nothing it holds places them for a cursor report.
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			const provider = committedThen(["transcript", "status", "editor"]);
			tui.setFrameProvider(provider);
			try {
				tui.start();
				run(scheduler, term, 1000);
				// A notice at an unchanged size whose repaint output backlog holds.
				term.resize(40, 12);
				scheduler.advance(10);
				term.blocked = true;
				run(scheduler, term, 10);
				tui.stop();
				if (moved) term.write("\x1b[2;1H");
				tui.start();
				tui.setFrameProvider({ ...provider });
				term.resize(40, 13);
				term.blocked = false;
				run(scheduler, term, 1000);
				expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
			} finally {
				tui.stop();
			}
		});
	}

	for (const tmux of [false, true]) {
		it(`leaves such a notice before the first restarted frame to that frame (${tmux ? "multiplexer" : "direct"})`, () => {
			// start() already asks for that frame; a probe begun before it would
			// anchor on a cursor the terminal's previous owner may have moved.
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(["transcript", "status", "editor"]));
			try {
				tui.start();
				run(scheduler, term, 1000);
				tui.stop();
				tui.start();
				term.resize(40, 12);
				const overlay = tui.showOverlay(modal(), FULLSCREEN);
				run(scheduler, term, 1000);
				term.resize(40, 12);
				run(scheduler, term, 150);
				overlay.hide();
				run(scheduler, term, 1000);
				expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [tmux, retained, notices] of [
		[false, false, "a notice at an unchanged size"],
		[false, true, "a notice at an unchanged size"],
		[true, false, "a notice at an unchanged size"],
		[true, true, "a notice at an unchanged size"],
		[false, true, "a resize away and back"],
		[true, false, "a resize away and back"],
	] as const) {
		it(`keeps the rows when ${retained ? "a resumed" : "a new"} overlay that covered the normal screen since a restart closes after ${notices}, with the cursor moved in the handoff (${tmux ? "multiplexer" : "direct"})`, () => {
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = "0";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS));
			try {
				tui.start();
				run(scheduler, term, 1000);
				let overlay = retained ? tui.showOverlay(modal(), FULLSCREEN) : undefined;
				run(scheduler, term, 1000);
				tui.stop();
				term.write("\x1b[1;1H");
				overlay ??= tui.showOverlay(modal(), FULLSCREEN);
				tui.start();
				run(scheduler, term, 1000);
				if (notices === "a resize away and back") {
					term.resize(20, 12);
					run(scheduler, term, 150);
				}
				term.resize(40, 12);
				run(scheduler, term, 150);
				overlay.hide();
				run(scheduler, term, 1000);
				expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [tmux, change] of [
		[false, "a real resize"],
		[true, "a real resize"],
		[false, "a new frame provider and a real resize"],
		[true, "a new frame provider and a real resize"],
	] as const) {
		it(`keeps the rows when an overlay opened right after a restart closes after ${change} (${tmux ? "multiplexer" : "direct"})`, () => {
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			const provider = committedThen(["transcript", "status", "editor"]);
			tui.setFrameProvider(provider);
			try {
				tui.start();
				run(scheduler, term, 1000);
				tui.stop();
				term.write("\x1b[2;1H");
				tui.start();
				const overlay = tui.showOverlay(modal(), FULLSCREEN);
				scheduler.advance(10);
				if (change === "a new frame provider and a real resize") tui.setFrameProvider({ ...provider });
				term.resize(40, 13);
				scheduler.advance(300);
				overlay.hide();
				run(scheduler, term, 1000);
				expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
			} finally {
				tui.stop();
			}
		});
	}

	for (const tmux of [false, true]) {
		it(`anchors an overlay a restart opens at the window the stop's history flush painted (${tmux ? "multiplexer" : "direct"})`, () => {
			// The flush grows the viewport from three rows to five before the handoff.
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			const after = ["transcript", "line2", "line3", "status", `editor${CURSOR_MARKER}`];
			let flushing = false;
			let batch = 1;
			tui.setFrameProvider({
				renderFrame: () => ({
					history: batch ? { id: batch, rows: [batch === 1 ? "committed" : "flushed"] } : undefined,
					viewport: flushing ? after : EDITOR_ROWS,
				}),
				acknowledgeHistory() {
					batch = 0;
				},
				beginHistoryFlush() {
					flushing = true;
					batch = 2;
				},
			});
			try {
				tui.start();
				run(scheduler, term, 1000);
				tui.stop();
				const overlay = tui.showOverlay(modal(), FULLSCREEN);
				tui.start();
				run(scheduler, term, 1000);
				term.resize(40, 12);
				run(scheduler, term, 150);
				overlay.hide();
				run(scheduler, term, 1000);
				expect(nonBlank(term.getScrollBuffer())).toEqual([
					"committed",
					"flushed",
					...after.map(row => row.replace(CURSOR_MARKER, "")),
				]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [tmux, inPlace, restart] of [
		[false, true, false],
		[false, true, true],
		[true, false, false],
		[true, false, true],
	] as const) {
		it(`keeps the rows across ${restart ? "a restart and " : ""}a grow while output backlog holds a notice's repaint (${tmux ? "multiplexer" : "direct"}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS));
			try {
				tui.start();
				run(scheduler, term, 1000);
				term.resize(40, 12);
				scheduler.advance(10);
				term.blocked = true;
				run(scheduler, term, 600);
				if (restart) {
					tui.stop();
					tui.start();
				}
				term.resize(40, 13);
				run(scheduler, term, 600);
				term.blocked = false;
				run(scheduler, term, 1000);
				expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [screen, shell] of [
		["screen full", true],
		["screen full", false],
		["screen not full, shell history in scrollback", true],
		["screen not full, shell history in scrollback", false],
	] as const) {
		for (const inPlace of [false, true]) {
			it(`keeps every committed row through a grow while suspended (${screen}, ${shell ? "shell lines" : "no shell lines"}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
				// Ctrl+Z, a resize, then `fg`: the suspended process gets no SIGWINCH,
				// so start() reads the old size and parks the cursor with it while
				// the terminal has already reflowed; start()'s size refresh then
				// reports the grow.
				Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
				const full = screen === "screen full";
				const history = full ? LONG_HISTORY : ["committed"];
				const term = new ProbeTerminal(40, 12);
				if (!full) term.write(`${Array.from({ length: 30 }, (_, i) => `shell-${i}\r\n`).join("")}\x1b[H\x1b[2J`);
				const scheduler = new ClockScheduler(3);
				const tui = new TUI(term, undefined, { renderScheduler: scheduler });
				tui.setFrameProvider(committedThen(EDITOR_ROWS, history));
				try {
					tui.start();
					run(scheduler, term, 1000);
					tui.stop();
					if (shell) term.write("[1]+  Stopped  omp\r\n$ fg\r\n");
					term.stale = { columns: 40, rows: 12 };
					term.resize(40, 16);
					tui.start();
					term.stale = undefined;
					term.resizedWhileStopped = true;
					term.resize(40, 16);
					term.resizedWhileStopped = false;
					run(scheduler, term, 1500);
					const shown = nonBlank(term.getScrollBuffer());
					expect(history.filter(row => !shown.includes(row))).toEqual([]);
					expect(shown.slice(-3)).toEqual(["transcript", "status", "editor"]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const full of [false, true]) {
		for (const moved of [false, true]) {
			it(`keeps every committed row when the terminal grew while stopped and start() reads the new size (${full ? "screen full" : "screen not full"}, cursor ${moved ? "moved" : "untouched"} in the handoff)`, () => {
				// An external editor took the SIGWINCH: no notice comes, and the
				// rows reflowed away from the last frame's geometry.
				const history = full ? LONG_HISTORY : ["committed"];
				const term = new ProbeTerminal(40, 12);
				const scheduler = new ClockScheduler(3);
				const tui = new TUI(term, undefined, { renderScheduler: scheduler });
				tui.setFrameProvider(committedThen(EDITOR_ROWS, history));
				try {
					tui.start();
					run(scheduler, term, 1000);
					tui.stop();
					if (moved) term.write("\x1b[2;1H");
					term.resize(40, 13);
					tui.start();
					run(scheduler, term, 1000);
					const shown = nonBlank(term.getScrollBuffer());
					expect(history.filter(row => !shown.includes(row))).toEqual([]);
					expect(shown.slice(-3)).toEqual(["transcript", "status", "editor"]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const flow of ["suspended", "start() reads the new size"] as const) {
		for (const [rows, inPlace] of [
			[12, false],
			[12, true],
			[18, false],
		] as const) {
			it(`keeps the wrapped tail of wide committed rows when the window narrows while stopped (${flow}, ${rows === 12 ? "width only" : "and grows"}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
				// The rows above ours rewrap onto more rows and push ours down by an
				// amount no report measures.
				Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
				const wide = ["W00", "W01", "W02"].map(id => `${id}-${"x".repeat(26)}|end`);
				const term = new ProbeTerminal(40, 12);
				const scheduler = new ClockScheduler(3);
				const tui = new TUI(term, undefined, { renderScheduler: scheduler });
				tui.setFrameProvider(committedThen(EDITOR_ROWS, wide));
				try {
					tui.start();
					run(scheduler, term, 1000);
					tui.stop();
					if (flow === "suspended") {
						term.write("[1]+  Stopped  omp\r\n$ fg\r\n");
						term.stale = { columns: 40, rows: 12 };
						term.resize(20, rows);
						tui.start();
						term.stale = undefined;
						term.resizedWhileStopped = true;
						term.resize(20, rows);
						term.resizedWhileStopped = false;
					} else {
						term.resize(20, rows);
						tui.start();
					}
					run(scheduler, term, 1500);
					const shown = nonBlank(term.getScrollBuffer());
					const text = shown.join("");
					expect(wide.filter(row => !text.includes(row))).toEqual([]);
					expect(shown.slice(-3)).toEqual(["transcript", "status", "editor"]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const inPlace of [false, true]) {
		it(`keeps every committed row through a grow while suspended on a terminal that cannot report it (${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			// A custom Terminal without `resizedWhileStopped` and a stale size read:
			// a notice before the first restarted frame may report a resize that
			// happened while stopped.
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const term = new ProbeTerminal(40, 12);
			term.resizedWhileStopped = undefined;
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS, LONG_HISTORY));
			try {
				tui.start();
				run(scheduler, term, 1000);
				tui.stop();
				term.stale = { columns: 40, rows: 12 };
				term.resize(40, 18);
				tui.start();
				term.stale = undefined;
				term.resize(40, 18);
				run(scheduler, term, 1500);
				const shown = nonBlank(term.getScrollBuffer());
				expect(LONG_HISTORY.filter(row => !shown.includes(row))).toEqual([]);
				expect(shown.slice(-3)).toEqual(["transcript", "status", "editor"]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const flow of ["suspended", "start() reads the new size"] as const) {
		for (const inPlace of [false, true]) {
			it(`keeps one copy of rows that fit when the window narrows while stopped (${flow}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
				// Nothing on screen is wider than the new width, so nothing rewraps
				// and the rows stay where they were.
				Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
				const term = new ProbeTerminal(40, 12);
				const scheduler = new ClockScheduler(3);
				const tui = new TUI(term, undefined, { renderScheduler: scheduler });
				tui.setFrameProvider(committedThen(EDITOR_ROWS, ["c1", "c2", "c3"]));
				try {
					tui.start();
					run(scheduler, term, 1000);
					tui.stop();
					if (flow === "suspended") {
						term.stale = { columns: 40, rows: 12 };
						term.resize(20, 12);
						tui.start();
						term.stale = undefined;
						term.resizedWhileStopped = true;
						term.resize(20, 12);
						term.resizedWhileStopped = false;
					} else {
						term.resize(20, 12);
						tui.start();
					}
					run(scheduler, term, 1500);
					expect(nonBlank(term.getScrollBuffer())).toEqual(["c1", "c2", "c3", "transcript", "status", "editor"]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const [tmux, inPlace] of [
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	] as const) {
		it(`keeps the previous owner's lines when a full screen shrank while stopped and start() reads the new size (${tmux ? "multiplexer" : "direct"}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			// The shell's lines scrolled the rows up and the shrink pushed them
			// further: a repaint placed by the old geometry would land on the
			// shell's lines. (With the cursor moved up, the shrink itself drops the
			// lines below it, whatever the repaint does.)
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS, LONG_HISTORY));
			try {
				tui.start();
				run(scheduler, term, 1000);
				tui.stop();
				term.write("[1]+  Stopped  omp\r\n$ fg\r\n");
				term.resize(40, 9);
				tui.start();
				run(scheduler, term, 1500);
				const shown = nonBlank(term.getScrollBuffer());
				expect(shown).toContain("$ fg");
				expect(LONG_HISTORY.filter(row => !shown.includes(row))).toEqual([]);
				expect(shown.slice(-3)).toEqual(["transcript", "status", "editor"]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [size, columns, rows] of [
		["grows", 40, 16],
		["narrows and grows", 20, 14],
	] as const) {
		for (const [tmux, shell] of [
			[false, false],
			[false, true],
			[true, false],
		] as const) {
			for (const inPlace of [false, true]) {
				it(`keeps one copy of the rows when a short screen ${size} while stopped and start() reads the new size (${tmux ? "multiplexer" : "direct"}, ${shell ? "shell lines, " : ""}${inPlace ? "in place" : "alternate-buffer path"})`, () => {
					// Nothing scrolled, so the grow pulls nothing down: the rows are where
					// the last frame left them.
					if (tmux) inTmux();
					Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
					const term = new ProbeTerminal(40, 12);
					const scheduler = new ClockScheduler(3);
					const tui = new TUI(term, undefined, { renderScheduler: scheduler });
					tui.setFrameProvider(committedThen(EDITOR_ROWS));
					try {
						tui.start();
						run(scheduler, term, 1000);
						tui.stop();
						if (shell) term.write("[1]+  Stopped  omp\r\n$ fg\r\n");
						term.resize(columns, rows);
						tui.start();
						run(scheduler, term, 1500);
						const shown = nonBlank(term.getScrollBuffer()).filter(
							row => !["[1]+  Stopped  omp", "$ fg"].includes(row),
						);
						expect(shown).toEqual(SHOWN);
					} finally {
						tui.stop();
					}
				});
			}
		}
	}
});
