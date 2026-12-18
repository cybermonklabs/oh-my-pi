import { describe, expect, it } from "bun:test";
import { TUI } from "@oh-my-pi/pi-tui";
import { ClockScheduler } from "./clock-scheduler";
import {
	ALT_ENTER,
	ALT_EXIT,
	committedThen,
	ED3,
	EDITOR_ROWS,
	FULLSCREEN,
	inTmux,
	LONG_HISTORY,
	modal,
	nonBlank,
	PROBE,
	ProbeTerminal,
	run,
	SHOWN,
	SyncScheduler,
} from "./helpers/resize-probe";
import { withoutTerminalMultiplexer } from "./helpers/terminal-multiplexer";

// A resize notice at the size the terminal already has is a SIGWINCH that
// changed nothing: a resize away and back whose signals the kernel merged while
// omp was busy, dtach's `-r winch` reattach, a pixel-only change. A client that
// just attached shows nothing until omp paints, so the renderer repaints at that
// size. Nothing reflowed for certain, so it neither borrows the alternate buffer
// nor erases the viewport, and a stream of such notices cannot hold the repaint.

withoutTerminalMultiplexer();

describe("a resize notice at the size the terminal already has", () => {
	for (const inPlace of [false, true]) {
		it(`keeps the viewport on screen without a borrow or an erase until the settled repaint rewrites it (${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			if (inPlace) Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
			const term = new ProbeTerminal(40, 12);
			term.answering = false;
			const scheduler = new ClockScheduler();
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS));
			try {
				tui.start();
				scheduler.advance(1000);
				const mark = term.writes.length;
				term.resize(40, 12);
				expect(term.since(mark)).toBe("");
				scheduler.advance(70);
				expect(term.since(mark)).toBe("");
				expect(nonBlank(term.getViewport())).toEqual(SHOWN);
				scheduler.advance(60);
				const [tag] = term.probes(mark);
				expect(tag).toBeDefined();
				const settled = term.writes.length;
				term.sendInput(`\x1b[${term.getCursor().row + 1};${tag}R`);
				scheduler.advance(20);
				// One write rewrites every live row where it was.
				expect(term.since(settled)).toContain("transcript");
				expect(term.since(mark)).not.toContain(ALT_ENTER);
				expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
			} finally {
				tui.stop();
			}
		});
	}

	it("repaints every live row of a screen a client that just attached shows blank", () => {
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			run(scheduler, term, 1000);
			term.write("\x1b[2J");
			term.resize(40, 12);
			run(scheduler, term, 400);
			expect(nonBlank(term.getViewport())).toEqual(["transcript", "status", "editor"]);
		} finally {
			tui.stop();
		}
	});

	it("repaints without clearing scrollback on a host that owns its grid", () => {
		// ConPTY re-emits its own grid on a resize, so a settled resize there
		// rebuilds (ED3 and a replay of the history); a notice that resized
		// nothing keeps the history. The provider can replay, so a rebuild would
		// show here.
		const term = new (class extends ProbeTerminal {
			readonly hostOwnsGridOnResize = true;
		})(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setResizeScrollback("rebuild");
		let batch = 1;
		let pending = true;
		tui.setFrameProvider({
			renderFrame: () => ({
				history: pending ? { id: batch, rows: [...LONG_HISTORY] } : undefined,
				viewport: [...EDITOR_ROWS],
			}),
			acknowledgeHistory() {
				pending = false;
			},
			beginHistoryReplay() {
				batch++;
				pending = true;
			},
		});
		try {
			tui.start();
			run(scheduler, term, 1000);
			const before = nonBlank(term.getScrollBuffer());
			// Control: a real resize on this host rebuilds.
			const control = term.writes.length;
			term.resize(40, 13);
			run(scheduler, term, 400);
			expect(term.since(control)).toContain(ED3);
			term.resize(40, 12);
			run(scheduler, term, 400);
			const settled = nonBlank(term.getScrollBuffer());
			expect(settled.filter(row => row.startsWith("committed-"))).toEqual(
				before.filter(row => row.startsWith("committed-")),
			);
			const mark = term.writes.length;
			term.resize(40, 12);
			run(scheduler, term, 400);
			expect(term.since(mark)).not.toContain(ED3);
			expect(term.since(mark)).toContain("transcript");
			expect(nonBlank(term.getScrollBuffer())).toEqual(settled);
		} finally {
			tui.stop();
		}
	});

	it("borrows the alternate buffer when a real resize joins a repaint request's transaction", () => {
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			run(scheduler, term, 1000);
			const mark = term.writes.length;
			term.resize(40, 12);
			scheduler.advance(20);
			expect(term.since(mark)).not.toContain(ALT_ENTER);
			term.resize(40, 14);
			scheduler.advance(20);
			expect(term.since(mark)).toContain(ALT_ENTER);
			run(scheduler, term, 500);
			expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
		} finally {
			tui.stop();
		}
	});

	it("asks for the cursor again, once per probe, while the anchor probe waits", () => {
		Bun.env.PI_TUI_RESIZE_IN_PLACE = "0";
		const term = new ProbeTerminal(40, 12);
		term.answering = false;
		const scheduler = new SyncScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			scheduler.settle();
			scheduler.t += 200;
			const mark = term.writes.length;
			term.resize(40, 20);
			scheduler.settle();
			const [first] = term.probes(mark);
			expect(first).toBeDefined();
			// The notice can stand for a resize away and back that moved the cursor
			// after the first report was asked for: that report no longer anchors.
			term.resize(40, 20);
			expect(term.probes(mark)).toHaveLength(2);
			// Asking again for every notice of a burst would hold the repaint.
			term.resize(40, 20);
			expect(term.probes(mark)).toHaveLength(2);
			const late = term.writes.length;
			term.sendInput(`\x1b[4;${first}R`);
			expect(term.since(late)).not.toContain("transcript");
		} finally {
			tui.stop();
		}
	});

	for (const order of ["the new client first", "the attached client first"] as const) {
		for (const inPlace of [false, true]) {
			it(`keeps an attached client's rows when a client that just attached answers the repaint's cursor query (${order}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
				// dtach and `kubectl attach` give every client the same output; a new
				// client's blank screen answers from its top row.
				Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
				const term = new ProbeTerminal(40, 12);
				term.answering = false;
				const scheduler = new ClockScheduler();
				const tui = new TUI(term, undefined, { renderScheduler: scheduler });
				tui.setFrameProvider(committedThen(EDITOR_ROWS, ["c1", "c2", "c3"]));
				try {
					tui.start();
					scheduler.advance(1000);
					const mark = term.writes.length;
					term.resize(40, 12);
					scheduler.advance(130);
					const [tag] = term.probes(mark);
					expect(tag).toBeDefined();
					const attached = `\x1b[${term.getCursor().row + 1};${tag}R`;
					const fresh = `\x1b[1;${tag}R`;
					for (const reply of order === "the new client first" ? [fresh, attached] : [attached, fresh]) {
						term.sendInput(reply);
					}
					scheduler.advance(200);
					expect(nonBlank(term.getScrollBuffer())).toEqual(["c1", "c2", "c3", "transcript", "status", "editor"]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const inPlace of [false, true]) {
		it(`keeps an attached client's committed rows when a client that just attached answers first after a hidden resize moved them down (${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			// Scrollback from before omp: a grow and back that omp never saw pulls
			// it down and drops blank rows on the way back, so the rows sit lower
			// than the last frame left them. The new client's reply would move
			// the repaint up; the attached client's reply places it.
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const term = new ProbeTerminal(40, 12);
			term.write(`${Array.from({ length: 30 }, (_, i) => `shell-${i}\r\n`).join("")}\x1b[H\x1b[2J`);
			term.answering = false;
			const scheduler = new ClockScheduler();
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS, ["c1", "c2", "c3"]));
			try {
				tui.start();
				scheduler.advance(1000);
				const shell = nonBlank(term.getScrollBuffer()).filter(row => row.startsWith("shell-"));
				expect(shell.length).toBeGreaterThan(4);
				term.notices = false;
				term.resize(40, 16);
				term.write("");
				term.resize(40, 12);
				term.write("");
				term.notices = true;
				const mark = term.writes.length;
				term.resize(40, 12);
				scheduler.advance(130);
				const [tag] = term.probes(mark);
				expect(tag).toBeDefined();
				const attached = `\x1b[${term.getCursor().row + 1};${tag}R`;
				term.sendInput(`\x1b[1;${tag}R`);
				term.sendInput(attached);
				scheduler.advance(300);
				const shown = nonBlank(term.getScrollBuffer());
				expect(shell.filter(row => !shown.includes(row))).toEqual([]);
				expect(shown.filter(row => !row.startsWith("shell-"))).toEqual([
					"c1",
					"c2",
					"c3",
					"transcript",
					"status",
					"editor",
				]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [tmux, inPlace] of [
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	] as const) {
		it(`frees a held reply's tag when no other client answers, so repeated reattaches leave a later resize its cursor query (${tmux ? "multiplexer" : "direct"}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			// dtach clears a reattaching client's screen before it attaches, so
			// every reply says row 1 and is held; with no other client the probe
			// times out (in a multiplexer after asking once more, answered the same
			// way). A tag left live would take a column for good: after the span no
			// resize could ask for the cursor, and a narrowing would anchor blind.
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const wide = ["W00", "W01", "W02"].map(id => `${id}-${"x".repeat(26)}|end`);
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS, wide));
			try {
				tui.start();
				run(scheduler, term, 1000);
				term.answering = false;
				let read = term.writes.length;
				for (let reattach = 0; reattach < 40; reattach++) {
					term.resize(40, 12);
					for (let elapsed = 0; elapsed < 600; elapsed += 5) {
						scheduler.advance(5);
						const unread = term.since(read);
						read = term.writes.length;
						for (const [, tag] of unread.matchAll(PROBE)) term.sendInput(`\x1b[1;${tag}R`);
					}
				}
				term.answering = true;
				const mark = term.writes.length;
				term.resize(20, 12);
				run(scheduler, term, 1500);
				expect(term.probes(mark).length).toBeGreaterThan(0);
				const text = nonBlank(term.getScrollBuffer()).join("");
				expect(wide.filter(row => !text.includes(row))).toEqual([]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const reask of [false, true]) {
		it(`frees every answered tag of a held probe, ${reask ? "also when a notice asks again while it is held" : "with one query"}`, () => {
			// A held reply's tag stays live for another client's reply; a tag
			// whose reply came must not, or a key that looks like a cursor report
			// on that column is swallowed for good.
			Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
			const term = new ProbeTerminal(40, 12);
			term.answering = false;
			const scheduler = new ClockScheduler();
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS, ["c1", "c2", "c3"]));
			const typed: string[] = [];
			tui.setFocus({ render: () => [], invalidate() {}, handleInput: (data: string) => typed.push(data) } as never);
			try {
				tui.start();
				scheduler.advance(1000);
				let mark = term.writes.length;
				term.resize(40, 12);
				scheduler.advance(130);
				const [first] = term.probes(mark);
				expect(first).toBeDefined();
				const attachedRow = term.getCursor().row + 1;
				term.sendInput(`\x1b[1;${first}R`);
				let second: string | undefined;
				if (reask) {
					mark = term.writes.length;
					term.resize(40, 12);
					scheduler.advance(1);
					[second] = term.probes(mark);
					expect(second).toBeDefined();
					term.sendInput(`\x1b[1;${second}R`);
				}
				term.sendInput(`\x1b[${attachedRow};${first}R`);
				if (second) term.sendInput(`\x1b[${attachedRow};${second}R`);
				scheduler.advance(400);
				expect(nonBlank(term.getScrollBuffer())).toEqual(["c1", "c2", "c3", "transcript", "status", "editor"]);
				typed.length = 0;
				term.sendInput(`\x1b[5;${first}R`);
				expect(typed.length).toBeGreaterThan(0);
			} finally {
				tui.stop();
			}
		});
	}

	it("keeps one settle for a burst of such notices", () => {
		// A notice every millisecond for 150 ms: the cursor is asked for 120 ms
		// after the first notice, not after the last, and once more by the next.
		const term = new ProbeTerminal(40, 12);
		term.answering = false;
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			scheduler.advance(1000);
			const mark = term.writes.length;
			for (let notice = 0; notice < 150; notice++) {
				term.resize(40, 12);
				scheduler.advance(1);
			}
			expect(term.probes(mark)).toHaveLength(2);
		} finally {
			tui.stop();
		}
	});

	it("paints at the probe timeout while such notices come faster than a timer can fire", () => {
		Bun.env.PI_TUI_RESIZE_IN_PLACE = "0";
		const term = new ProbeTerminal(40, 12);
		term.answering = false;
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			scheduler.advance(1000);
			term.resize(40, 20);
			scheduler.advance(150);
			expect(term.probes()).toHaveLength(1);
			const mark = term.writes.length;
			// Unanswered reports and a notice every half millisecond for a second.
			for (let notice = 0; notice < 2000; notice++) {
				term.resize(40, 20);
				scheduler.advance(0.5);
			}
			expect(term.since(mark)).toContain("transcript");
		} finally {
			tui.stop();
		}
	});

	for (const [inPlace, answered] of [
		[true, false],
		[true, true],
		[false, true],
	] as const) {
		it(`paints a settled repaint before a later notice can reopen the transaction (${inPlace ? "in place" : "alternate-buffer path"}, ${answered ? "reply" : "timeout"})`, () => {
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const term = new ProbeTerminal(40, 12);
			term.answering = answered;
			// A busy loop runs queued render callbacks a few milliseconds late.
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider(committedThen(EDITOR_ROWS));
			try {
				tui.start();
				scheduler.advance(1000);
				const mark = term.writes.length;
				// A notice every millisecond; each report is followed at once by
				// another notice.
				for (let notice = 0; notice < 850; notice++) {
					term.resize(40, 12);
					scheduler.advance(1);
					for (const reply of term.replies.splice(0)) {
						term.sendInput(reply);
						term.resize(40, 12);
					}
				}
				expect(term.since(mark)).toContain("transcript");
				expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
			} finally {
				tui.stop();
			}
		});
	}

	it("repaints once per settle for such notices right after a resize settles, and after the last", () => {
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider({ renderFrame: () => ({ viewport: ["transcript", "editor"] }), acknowledgeHistory() {} });
		try {
			tui.start();
			scheduler.advance(1000);
			// The alternate-buffer resize settles, its probe is answered, and the
			// window right after the settle opens.
			term.resize(40, 14);
			scheduler.advance(130);
			expect(term.replies).toHaveLength(1);
			term.answer();
			const paints: number[] = [];
			tui.addPaintListener(paint => {
				if (!paint.alt) paints.push(scheduler.now());
			});
			for (let notice = 0; notice < 50; notice++) {
				term.resize(40, 14);
				scheduler.advance(1);
				term.answer();
			}
			const lastNotice = scheduler.now();
			run(scheduler, term, 200);
			// One forced paint per notice was fifty.
			expect(paints.length).toBeGreaterThan(0);
			expect(paints.length).toBeLessThanOrEqual(2);
			expect(paints.at(-1)!).toBeGreaterThanOrEqual(lastNotice - 1);
			expect(nonBlank(term.getViewport())).toEqual(["transcript", "editor"]);
		} finally {
			tui.stop();
		}
	});

	it("repaints the normal screen after a fullscreen overlay took the anchored repaint", () => {
		// A resize away and back that arrived as one notice rewrapped the rows on
		// screen. An overlay opened before the cursor report takes the forced
		// frame; the normal screen still owes its repaint when the overlay closes.
		Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
		const term = new ProbeTerminal(40, 12);
		term.answering = false;
		const scheduler = new ClockScheduler(3);
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		const rows = Array.from({ length: 10 }, (_, i) => `live-${i}:${"x".repeat(29)}`);
		tui.setFrameProvider({ renderFrame: () => ({ viewport: rows }), acknowledgeHistory() {} });
		try {
			tui.start();
			scheduler.advance(1000);
			term.notices = false;
			term.resize(10, 12);
			term.write("");
			term.resize(40, 12);
			term.write("");
			term.notices = true;
			const mark = term.writes.length;
			term.resize(40, 12);
			scheduler.advance(125);
			const [tag] = term.probes(mark);
			expect(tag).toBeDefined();
			const overlay = tui.showOverlay(modal(), FULLSCREEN);
			term.sendInput(`\x1b[${term.getCursor().row + 1};${tag}R`);
			scheduler.advance(50);
			overlay.hide();
			scheduler.advance(150);
			expect(term.getViewport().filter(row => row.startsWith("live-"))).toHaveLength(10);
		} finally {
			tui.stop();
		}
	});

	it("repaints a fullscreen overlay in full, and recovers the covered screen's anchor when it closes", () => {
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			run(scheduler, term, 1000);
			const overlay = tui.showOverlay(modal(), FULLSCREEN);
			run(scheduler, term, 100);
			term.write("\x1b[2J");
			term.resize(40, 12);
			run(scheduler, term, 150);
			expect(term.getViewport().join("")).toContain("modal");
			const mark = term.writes.length;
			overlay.hide();
			run(scheduler, term, 400);
			// The notice can hide a resize away and back that rewrapped the buffer.
			expect(term.probes(mark)).toHaveLength(1);
			expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
		} finally {
			tui.stop();
		}
	});

	it("takes the alternate buffer again for a client that attached while a fullscreen overlay is open", () => {
		// A client that attaches (dtach `-r winch`, `kubectl attach`) shows its
		// own blank main buffer: the modal must not be painted into it.
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			run(scheduler, term, 1000);
			const overlay = tui.showOverlay(modal(), FULLSCREEN);
			run(scheduler, term, 100);
			term.write("\x1b[?1049l\x1b[2J\x1b[H");
			const mark = term.writes.length;
			term.resize(40, 12);
			run(scheduler, term, 150);
			expect(term.getViewport().join("")).toContain("modal");
			// The modal's mouse reporting goes to the new client too.
			const reentry = term.since(mark);
			expect(reentry.slice(reentry.lastIndexOf(ALT_ENTER))).toContain("\x1b[?1000h");
			overlay.hide();
			run(scheduler, term, 400);
			expect(term.getScrollBuffer().join("\n")).not.toContain("modal");
			expect(nonBlank(term.getViewport()).slice(-3)).toEqual(["transcript", "status", "editor"]);
		} finally {
			tui.stop();
		}
	});

	it("drops a queued alternate-buffer re-entry when the overlay closes before its frame paints", () => {
		// Output backlog holds the frame that carries the re-entry; a later
		// overlay's first frame must not carry a stray exit and entry.
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			run(scheduler, term, 1000);
			const first = tui.showOverlay(modal(), FULLSCREEN);
			run(scheduler, term, 100);
			term.blocked = true;
			term.resize(40, 12);
			run(scheduler, term, 150);
			first.hide();
			term.blocked = false;
			run(scheduler, term, 400);
			const mark = term.writes.length;
			const second = tui.showOverlay(modal(), FULLSCREEN);
			run(scheduler, term, 100);
			expect(term.since(mark)).not.toContain("\x1b[?1049l");
			second.hide();
			run(scheduler, term, 400);
			expect(nonBlank(term.getScrollBuffer())).toEqual(SHOWN);
		} finally {
			tui.stop();
		}
	});

	it("anchors the closing overlay's repaint at the cursor it saved, not the viewport top", () => {
		// The editor's cursor sits two rows below the viewport top; taking the
		// report for the top would repaint the viewport two rows low.
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider({ renderFrame: () => ({ viewport: EDITOR_ROWS }), acknowledgeHistory() {} });
		try {
			tui.start();
			run(scheduler, term, 1000);
			const overlay = tui.showOverlay(modal(), FULLSCREEN);
			run(scheduler, term, 100);
			term.resize(40, 12);
			run(scheduler, term, 150);
			overlay.hide();
			run(scheduler, term, 1000);
			expect(nonBlank(term.getViewport())).toEqual(["transcript", "status", "editor"]);
		} finally {
			tui.stop();
		}
	});

	for (const notices of [
		"merged into one at an unchanged size",
		"each observed",
		"merged, across a stop and start",
	] as const) {
		it(`recovers the normal screen a fullscreen overlay covered through a resize away and back, ${notices}`, () => {
			// The covered buffer rewrapped at 10 columns although the size is back at 40.
			Bun.env.PI_TUI_RESIZE_IN_PLACE = "1";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			const rows = Array.from({ length: 10 }, (_, i) => `live-${i}:${"x".repeat(29)}`);
			tui.setFrameProvider({ renderFrame: () => ({ viewport: rows }), acknowledgeHistory() {} });
			try {
				tui.start();
				run(scheduler, term, 1000);
				const overlay = tui.showOverlay(modal(), FULLSCREEN);
				run(scheduler, term, 100);
				term.notices = notices === "each observed";
				term.resize(10, 12);
				term.write("");
				term.resize(40, 12);
				term.write("");
				term.notices = true;
				if (notices !== "each observed") term.resize(40, 12);
				run(scheduler, term, 150);
				if (notices === "merged, across a stop and start") {
					tui.stop();
					tui.start();
					run(scheduler, term, 1000);
				}
				overlay.hide();
				run(scheduler, term, 1000);
				expect(term.getViewport().filter(row => row.startsWith("live-"))).toHaveLength(10);
			} finally {
				tui.stop();
			}
		});
	}

	for (const ordinary of [false, true]) {
		it(`paints a fullscreen overlay in full at most once per settle for such notices${ordinary ? ", with ordinary render requests among them" : ""}, and after the last`, () => {
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler();
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			tui.setFrameProvider({ renderFrame: () => ({ viewport: ["transcript", "editor"] }), acknowledgeHistory() {} });
			try {
				tui.start();
				tui.showOverlay(modal(), FULLSCREEN);
				scheduler.advance(1000);
				expect(term.getViewport().join("")).toContain("modal");
				const mark = term.writes.length;
				const paints: number[] = [];
				tui.addPaintListener(paint => {
					if (paint.alt) paints.push(scheduler.now());
				});
				for (let notice = 0; notice < 100; notice++) {
					term.resize(40, 12);
					if (ordinary) tui.requestRender();
					scheduler.advance(1);
				}
				const lastNotice = scheduler.now();
				scheduler.advance(200);
				// One forced paint per notice was a hundred; the modal's row is
				// written once per full repaint.
				const full = term.since(mark).split("modal").length - 1;
				expect(full).toBeGreaterThan(0);
				expect(full).toBeLessThanOrEqual(2);
				expect(paints.at(-1)!).toBeGreaterThanOrEqual(lastNotice - 1);
			} finally {
				tui.stop();
			}
		});
	}

	it("takes the alternate buffer again once for one notice when Warp echoes both halves of the re-entry", () => {
		Bun.env.TERM_PROGRAM = "WarpTerminal";
		const term = new ProbeTerminal(40, 12);
		let echoes = 0;
		const write = term.write.bind(term);
		term.write = (data: string) => {
			write(data);
			echoes += (data.match(/\x1b\[\?1049[hl]/g) ?? []).length;
		};
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider({ renderFrame: () => ({ viewport: ["transcript", "editor"] }), acknowledgeHistory() {} });
		// Each toggle comes back as a notice at the same size.
		const runEchoing = (ms: number) => {
			for (let elapsed = 0; elapsed < ms; elapsed += 5) {
				scheduler.advance(5);
				term.answer();
				for (; echoes > 0; echoes--) term.resize(40, 12);
			}
		};
		try {
			tui.start();
			runEchoing(1000);
			tui.showOverlay(modal(), FULLSCREEN);
			runEchoing(1000);
			const mark = term.writes.length;
			term.resize(40, 12);
			runEchoing(1000);
			expect(term.since(mark).split(ALT_EXIT).length - 1).toBe(1);
		} finally {
			tui.stop();
		}
	});

	it("paints a destructive reset that closes an overlay without asking the alternate buffer for a cursor", () => {
		// The reset paints from row zero together with the buffer exit, so a
		// cursor report could not anchor it.
		const term = new ProbeTerminal(40, 12);
		term.answering = false;
		const scheduler = new ClockScheduler(3);
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider({ renderFrame: () => ({ viewport: ["transcript", "editor"] }), acknowledgeHistory() {} });
		try {
			tui.start();
			scheduler.advance(1000);
			const overlay = tui.showOverlay(modal(), FULLSCREEN);
			scheduler.advance(100);
			term.resize(40, 12);
			scheduler.advance(150);
			const mark = term.writes.length;
			tui.requestRender(true, { clearScrollback: true });
			overlay.hide();
			scheduler.advance(20);
			expect(term.since(mark)).not.toContain("\x1b[6n");
			expect(term.getViewport().join("")).toContain("transcript");
		} finally {
			tui.stop();
		}
	});

	it("consumes Warp's toggle echo expectation with a notice at an unchanged size during the probe", () => {
		// The first notice after an alternate-buffer toggle answers its echo,
		// whatever its size, so a real one-row resize after it restarts the
		// transaction.
		Bun.env.TERM_PROGRAM = "WarpTerminal";
		Bun.env.PI_TUI_RESIZE_IN_PLACE = "0";
		const term = new ProbeTerminal(40, 12);
		term.answering = false;
		const scheduler = new SyncScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			scheduler.settle();
			scheduler.t += 200;
			const mark = term.writes.length;
			term.resize(40, 20);
			scheduler.settle();
			expect(term.probes(mark)).toHaveLength(1);
			term.resize(40, 20);
			term.resize(40, 21);
			scheduler.settle();
			expect(term.since(mark).split(ALT_ENTER)).toHaveLength(3);
		} finally {
			tui.stop();
		}
	});
});

describe("a resize notice at an unchanged size with a new frame provider", () => {
	for (const [when, tmux, inPlace] of [
		["before an overlay", false, false],
		["before an overlay", true, true],
		["during the notice's settle", false, true],
		["during the notice's settle", true, false],
	] as const) {
		it(`anchors an overlay's close at the rows the old provider left, replaced ${when} (${tmux ? "multiplexer" : "direct"}, ${inPlace ? "in place" : "alternate-buffer path"})`, () => {
			// The new provider's cache starts empty, but the old provider's rows stay
			// on screen until its first frame, which the overlay holds back.
			if (tmux) inTmux();
			Bun.env.PI_TUI_RESIZE_IN_PLACE = inPlace ? "1" : "0";
			const term = new ProbeTerminal(40, 12);
			const scheduler = new ClockScheduler(3);
			const tui = new TUI(term, undefined, { renderScheduler: scheduler });
			const provider = committedThen(EDITOR_ROWS);
			tui.setFrameProvider(provider);
			try {
				tui.start();
				run(scheduler, term, 1000);
				if (when === "during the notice's settle") {
					term.resize(40, 12);
					scheduler.advance(10);
				}
				tui.setFrameProvider({ ...provider });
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

	it("anchors an overlay's close that entered before a multiplexer notice's repaint painted", () => {
		inTmux();
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler();
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		tui.setFrameProvider(committedThen(EDITOR_ROWS));
		try {
			tui.start();
			run(scheduler, term, 1000);
			term.resize(40, 12);
			scheduler.advance(10);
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

	it("leaves a borrow that exits into a pending rebuild in one write with the replay", () => {
		// The settled rebuild has not painted when the notice comes: it joins
		// the rebuild instead of resuming the borrow.
		const term = new ProbeTerminal(40, 12);
		const scheduler = new ClockScheduler(3);
		const tui = new TUI(term, undefined, { renderScheduler: scheduler });
		let historyPending = true;
		tui.setResizeScrollback("rebuild");
		tui.setFrameProvider({
			renderFrame: () => ({
				history: historyPending ? { id: 1, rows: ["committed"] } : undefined,
				viewport: ["transcript", "editor"],
			}),
			acknowledgeHistory() {
				historyPending = false;
			},
			beginHistoryReplay() {
				historyPending = true;
			},
		});
		try {
			tui.start();
			run(scheduler, term, 1000);
			term.resize(30, 12);
			scheduler.advance(121);
			term.resize(30, 12);
			run(scheduler, term, 400);
			const leave = term.writes.filter(write => write.includes(ALT_EXIT));
			expect(leave).toHaveLength(1);
			expect(leave[0]).toContain(ED3);
		} finally {
			tui.stop();
		}
	});
});
