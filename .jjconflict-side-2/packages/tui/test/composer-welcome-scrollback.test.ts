import { afterEach, beforeAll, expect, it, vi } from "bun:test";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { Text } from "@oh-my-pi/pi-tui";
import { VirtualRenderScheduler } from "./virtual-render-scheduler";
import { VirtualTerminal } from "./virtual-terminal";
import { withoutTerminalMultiplexer } from "./helpers/terminal-multiplexer";
import { SlowOutputTerminal } from "./helpers/slow-output-terminal";

withoutTerminalMultiplexer();
beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});
it("makes an oversized startup changelog available in scrollback after the intro without input", async () => {
	const terminal = new VirtualTerminal(100, 30);
	vi.useFakeTimers();
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { spellingTypoDetection: false, spellingAutocomplete: "off", spellingAutocorrect: false },
	});
	const entries = Array.from({ length: 60 }, (_, i) => `Changelog entry ${i}`);
	composer.setHeaderExtras([], [new Text(entries.join("\n"), 0, 0)]);
	composer.setRuntimeChildren([new TranscriptContainer(), new Text("EDITOR", 0, 0)]);
	composer.start();
	try {
		await scheduler.settle(terminal);
		// Complete the intro with no key or unrelated render to rescue its
		// completion frame.
		now = 3200;
		vi.advanceTimersByTime(33);
		await scheduler.settle(terminal);
		const rows = terminal.getScrollBuffer().map(row => Bun.stripANSI(row).trimEnd());
		expect(rows.filter(row => row.startsWith("Changelog entry "))).toEqual(entries);
		expect(terminal.getViewport().at(-1)?.trimEnd()).toBe("EDITOR");
	} finally {
		composer.stop();
	}
});

it("appends historical batches in order and releases each only after terminal acknowledgement", async () => {
	const terminal = new VirtualTerminal(80, 12);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	const tail = new TranscriptContainer();
	tail.addChild(new Text(Array.from({ length: 30 }, (_, index) => `tail-${index}`).join("\n"), 0, 0));
	composer.setHeaderExtras([], [new Text("HEADER", 0, 0)]);
	composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		expect(terminal.getScrollBuffer().map(Bun.stripANSI).join("\n")).toContain("tail-0");
		const acknowledged: number[] = [];
		const ordering: string[] = [];
		const writes: string[] = [];
		const write = terminal.write.bind(terminal);
		vi.spyOn(terminal, "write").mockImplementation(data => {
			writes.push(data);
			if (data.includes("history-a-0")) ordering.push("write-1");
			if (data.includes("history-b-0")) ordering.push("write-2");
			write(data);
		});
		const batches = [
			Array.from({ length: 15 }, (_, index) => `history-a-${index}`),
			Array.from({ length: 15 }, (_, index) => `history-b-${index}`),
		];
		let index = 0;
		composer.setHistoricalReplay({
			peek: () => (index < batches.length ? { id: index + 1, rows: batches[index]! } : null),
			acknowledge: id => {
				ordering.push(`ack-${id}`);
				acknowledged.push(id);
				index++;
			},
			dispose: () => {},
		});
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.runUntilIdle(terminal);
		const scrollback = terminal
			.getScrollBuffer()
			.map(row => Bun.stripANSI(row).trimEnd())
			.join("\n");
		expect(scrollback).toContain("history-a-0");
		expect(scrollback).toContain("history-b-0");
		expect(scrollback.indexOf("history-a-0")).toBeLessThan(scrollback.indexOf("history-b-0"));
		expect(Bun.stripANSI(writes.join(""))).toContain("tail-0");
		expect(scrollback).toContain("tail-0");
		expect(scrollback.indexOf("history-b-0")).toBeLessThan(scrollback.indexOf("tail-0"));
		expect(ordering).toEqual(["write-1", "ack-1", "write-2", "ack-2"]);
		expect(acknowledged).toEqual([1, 2]);
	} finally {
		composer.stop();
	}
});

it("clears a superseded historical stream before appending its replacement", async () => {
	const terminal = new VirtualTerminal(80, 12);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	composer.setRuntimeChildren([new TranscriptContainer(), new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		let nextDone = false;
		let firstDisposed = false;
		const replacement = {
			peek: () => (nextDone ? null : { id: 1, rows: Array.from({ length: 20 }, (_, i) => `NEW-${i}`) }),
			acknowledge: () => {
				nextDone = true;
			},
			dispose: () => {},
		};
		composer.setHistoricalReplay({
			peek: () => ({ id: 1, rows: Array.from({ length: 20 }, (_, i) => `STALE-${i}`) }),
			acknowledge: () => {
				composer.setHistoricalReplay(replacement);
				composer.ui.requestRender(true, { clearScrollback: true });
			},
			dispose: () => {
				firstDisposed = true;
			},
		});
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.settle(terminal);
		const screen = [...terminal.getScrollBuffer(), ...terminal.getViewport()].map(Bun.stripANSI).join("\n");
		expect(screen).toContain("NEW-0");
		expect(screen).not.toContain("STALE-0");
		expect(firstDisposed).toBeTrue();
	} finally {
		composer.stop();
	}
});

it("restarts a pending history offer without duplicating it after a clear", async () => {
	const terminal = new VirtualTerminal(80, 12);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	composer.setRuntimeChildren([new TranscriptContainer(), new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		const create = () => {
			let done = false;
			return {
				peek: () => (done ? null : { id: 1, rows: Array.from({ length: 20 }, (_, i) => `ROW-${i}`) }),
				acknowledge: () => {
					done = true;
				},
				dispose: () => {},
			};
		};
		composer.setHistoricalReplay(create(), create);
		const offered = composer.renderFrame({ columns: 80, rows: 12 });
		expect(offered.history?.rows.join("\n")).toContain("ROW-0");
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.settle(terminal);
		const screen = [...terminal.getScrollBuffer(), ...terminal.getViewport()].map(Bun.stripANSI).join("\n");
		expect(screen.match(/ROW-0\b/g)).toHaveLength(1);
	} finally {
		composer.stop();
	}
});

/**
 * A historical prefix of `pages` pages of `rows` rows each, recording what the composer took from it.
 * From page `waitFrom` on the prefix is still preparing (resolving links, rasterizing a figure) until
 * `state.prepared` is set: `peek` returns no page yet.
 */
function pagedHistory(pages: number, rows: number, waitFrom = Number.POSITIVE_INFINITY) {
	const state = { page: 0, disposed: false, prepared: false };
	return {
		state,
		replay: {
			peek: (_width: number) =>
				state.page >= pages
					? null
					: state.page >= waitFrom && !state.prepared
						? undefined
						: { id: state.page + 1, rows: Array.from({ length: rows }, (_, i) => `HIST-${state.page}-${i}`) },
			acknowledge: () => {
				state.page++;
			},
			dispose: () => {
				state.disposed = true;
			},
		},
	};
}

/** Rows of the terminal (scrollback and screen) that carry `marker`. */
function rowsWith(terminal: VirtualTerminal, marker: RegExp): string[] {
	return [...terminal.getScrollBuffer(), ...terminal.getViewport()]
		.map(row => Bun.stripANSI(row))
		.filter(row => marker.test(row));
}

it("stops a pending historical replay at exit and writes within the exit row cap", async () => {
	for (const [flush, tailRows] of [
		[{ maxRows: 50 }, 50],
		[{}, 120],
	] as const) {
		const terminal = new VirtualTerminal(80, 12);
		const scheduler = new VirtualRenderScheduler();
		const composer = new Composer({
			terminal,
			tuiOptions: { renderScheduler: scheduler },
			preferences: { quiet: true },
		});
		const tail = new TranscriptContainer();
		composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
		composer.start({ playWelcomeIntro: false });
		await scheduler.settle(terminal);
		const history = pagedHistory(300, 128);
		composer.setHistoricalReplay(history.replay);
		for (let i = 0; i < 120; i++) tail.addChild(new Text(`TAIL-${i}`, 0, 0));
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.settle(terminal);
		const pagesBefore = history.state.page;
		const historyRowsBefore = rowsWith(terminal, /HIST-/).length;
		expect(pagesBefore).toBeLessThan(300);
		// Quit while most of the prefix is still to come.
		composer.ui.stop(flush);
		expect({
			flush,
			pages: history.state.page,
			historyRows: rowsWith(terminal, /HIST-/).length,
			disposed: history.state.disposed,
		}).toEqual({ flush, pages: pagesBefore, historyRows: historyRowsBefore, disposed: true });
		// The stored prefix stays in the session file; the newest tail rows land within the cap.
		const written = [...new Set(rowsWith(terminal, /TAIL-\d+/).map(row => row.trim()))];
		expect(written.length).toBeLessThanOrEqual(tailRows);
		expect(written.at(-1)).toBe("TAIL-119");
	}
});

it("shows the newest live rows at full height while a historical prefix is pending", async () => {
	const terminal = new VirtualTerminal(80, 12);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	const tail = new TranscriptContainer();
	composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		const history = pagedHistory(300, 128);
		composer.setHistoricalReplay(history.replay);
		for (let i = 0; i < 60; i++) tail.addChild(new Text(`TAIL-${i}-a\nTAIL-${i}-b\nTAIL-${i}-c`, 0, 0));
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.settle(terminal);
		expect(history.state.page).toBeLessThan(300);
		const screen = terminal.getViewport().map(row => Bun.stripANSI(row).trim());
		// No tail block can retire yet, and the screen shows the newest ones whole.
		expect(screen.filter(row => row.startsWith("TAIL-59-"))).toEqual(["TAIL-59-a", "TAIL-59-b", "TAIL-59-c"]);
		expect(screen.some(row => row.includes("more transcript blocks active"))).toBeFalse();
	} finally {
		composer.stop();
	}
});

it("writes none of a pending historical prefix at a handoff stop and rebuilds after it", async () => {
	// Room for the whole transcript in scrollback.
	const terminal = new SlowOutputTerminal(80, 12, 20_000);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	const tail = new TranscriptContainer();
	composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		const rebuild = rebuildOnLostOutput(composer, () => pagedHistory(50, 100));
		const history = pagedHistory(50, 100);
		composer.setHistoricalReplay(history.replay);
		for (let i = 0; i < 30; i++) tail.addChild(new Text(`TAIL-${i}`, 0, 0));
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.settle(terminal);
		const pagesBefore = history.state.page;
		expect(pagesBefore).toBeLessThan(50);
		// An external editor or a suspend while the terminal is not reading: a blocked writer.
		terminal.stall(0);
		const bytesBefore = terminal.outputBytesAccepted;
		composer.ui.stop({ resuming: true });
		// The stop renders and queues none of the rest of the prefix, and the replay stops.
		expect(terminal.outputBytesAccepted - bytesBefore).toBeLessThan(4_096);
		expect({ pages: history.state.page - pagesBefore, disposed: history.state.disposed }).toEqual({
			pages: 0,
			disposed: true,
		});
		// The editor exits and the terminal reads again.
		terminal.resume();
		composer.ui.start();
		await scheduler.runUntilIdle(terminal);
		expect({ rebuilds: rebuild.rebuilds, rows: transcriptRows(terminal) }).toEqual({
			rebuilds: 1,
			rows: wholeTranscript(50, 100, 30),
		});
	} finally {
		composer.stop();
	}
});

/**
 * Stand in for the owner's rebuild after a handoff lost output (the coding agent rebuilds the
 * transcript from its session with a scrollback clear): a fresh historical prefix, then a redraw
 * that clears scrollback. Counts the rebuilds.
 */
function rebuildOnLostOutput(composer: Composer, history: () => ReturnType<typeof pagedHistory>): { rebuilds: number } {
	const count = { rebuilds: 0 };
	const create = () => history().replay;
	composer.ui.setOutputLostHandler(() => {
		count.rebuilds++;
		composer.setHistoricalReplay(create(), create);
		composer.ui.requestRender(true, { clearScrollback: true });
		return true;
	});
	return count;
}

/** Rows of scrollback and screen that belong to history or the tail, in order. */
function transcriptRows(terminal: VirtualTerminal): string[] {
	return terminal
		.getScrollBuffer()
		.map(row => Bun.stripANSI(row).trim())
		.filter(row => /^(?:HIST|TAIL)-/.test(row));
}

/** `pages` pages of `rows` history rows, then `tail` tail rows: the whole transcript, once. */
function wholeTranscript(pages: number, rows: number, tail: number): string[] {
	return [
		...Array.from({ length: pages }, (_, page) => Array.from({ length: rows }, (_, i) => `HIST-${page}-${i}`)).flat(),
		...Array.from({ length: tail }, (_, i) => `TAIL-${i}`),
	];
}

it("rebuilds the transcript once after a handoff whose settle dropped queued frames", async () => {
	const terminal = new SlowOutputTerminal(80, 12);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	const tail = new TranscriptContainer();
	composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		const rebuild = rebuildOnLostOutput(composer, () => pagedHistory(20, 10));
		const history = pagedHistory(20, 10);
		composer.setHistoricalReplay(history.replay);
		for (let i = 0; i < 30; i++) tail.addChild(new Text(`TAIL-${i}`, 0, 0));
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.runUntilIdle(terminal);
		expect(composer.hasPendingHistoricalReplay()).toBeFalse();
		// The terminal takes one more write, then backs up: the next frames queue and are discarded.
		terminal.stall(1);
		for (const i of [30, 31]) {
			tail.addChild(new Text(`TAIL-${i}`, 0, 0));
			composer.ui.requestRender();
			await scheduler.settle(terminal);
		}
		composer.ui.stop({ resuming: true });
		expect(terminal.discarded).toBeGreaterThan(0);
		composer.ui.start();
		await scheduler.runUntilIdle(terminal);
		expect({ rebuilds: rebuild.rebuilds, rows: transcriptRows(terminal) }).toEqual({
			rebuilds: 1,
			rows: wholeTranscript(20, 10, 32),
		});
		// A handoff whose output drains asks for none.
		composer.ui.stop({ resuming: true });
		composer.ui.start();
		await scheduler.runUntilIdle(terminal);
		expect({ rebuilds: rebuild.rebuilds, rows: transcriptRows(terminal) }).toEqual({
			rebuilds: 1,
			rows: wholeTranscript(20, 10, 32),
		});
	} finally {
		composer.stop();
	}
});

it("erases the tail where the terminal shows it when a handoff abandons pending history, then rebuilds", async () => {
	// A tall screen with room to spare: a page that arrived would push the tail down.
	const terminal = new SlowOutputTerminal(80, 24);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	const tail = new TranscriptContainer();
	composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		const rebuild = rebuildOnLostOutput(composer, () => pagedHistory(3, 4));
		// One page lands, then the prefix waits (a figure still rasterizing).
		const history = pagedHistory(3, 4, 1);
		composer.setHistoricalReplay(history.replay);
		for (let i = 0; i < 3; i++) tail.addChild(new Text(`TAIL-${i}`, 0, 0));
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.settle(terminal);
		expect(history.state.page).toBe(1);
		const screenRows = (): string[] => terminal.getViewport().map(row => Bun.stripANSI(row).trim());
		expect(screenRows().some(row => row.startsWith("TAIL-"))).toBeTrue();
		// A handoff while the rest of the prefix is pending writes none of it.
		composer.ui.stop({ resuming: true });
		// Nothing of the tail is left on screen for the shell to scroll above the missing pages.
		expect(screenRows().filter(row => row.startsWith("TAIL-"))).toEqual([]);
		composer.ui.start();
		await scheduler.runUntilIdle(terminal);
		expect({ rebuilds: rebuild.rebuilds, rows: transcriptRows(terminal) }).toEqual({
			rebuilds: 1,
			rows: wholeTranscript(3, 4, 3),
		});
	} finally {
		composer.stop();
	}
});

it("erases a tail at the top of the screen without tmux archiving it when a handoff abandons pending history", async () => {
	const terminal = new SlowOutputTerminal(80, 24);
	terminal.preserveFullScreenClear = true;
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	const tail = new TranscriptContainer();
	composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		const rebuild = rebuildOnLostOutput(composer, () => pagedHistory(3, 4));
		// No page has landed: the tail starts on the first row.
		const history = pagedHistory(3, 4, 0);
		composer.setHistoricalReplay(history.replay);
		for (let i = 0; i < 3; i++) tail.addChild(new Text(`TAIL-${i}`, 0, 0));
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.settle(terminal);
		expect(history.state.page).toBe(0);
		terminal.archivedClears = 0;
		composer.ui.stop({ resuming: true });
		expect({ archivedClears: terminal.archivedClears, rows: transcriptRows(terminal) }).toEqual({
			archivedClears: 0,
			rows: [],
		});
		composer.ui.start();
		await scheduler.runUntilIdle(terminal);
		expect({ rebuilds: rebuild.rebuilds, rows: transcriptRows(terminal) }).toEqual({
			rebuilds: 1,
			rows: wholeTranscript(3, 4, 3),
		});
	} finally {
		composer.stop();
	}
});

it("rebuilds the transcript when a handoff finds the output queue already backed up", async () => {
	// A short screen the tail fills, so placing the shell prompt would scroll it.
	const terminal = new SlowOutputTerminal(80, 8);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { quiet: true },
	});
	const tail = new TranscriptContainer();
	composer.setRuntimeChildren([tail, new Text("EDITOR", 0, 0)]);
	composer.start({ playWelcomeIntro: false });
	try {
		await scheduler.settle(terminal);
		const rebuild = rebuildOnLostOutput(composer, () => pagedHistory(3, 4));
		const history = pagedHistory(3, 4);
		composer.setHistoricalReplay(history.replay);
		for (let i = 0; i < 10; i++) tail.addChild(new Text(`TAIL-${i}`, 0, 0));
		composer.ui.requestRender(true, { clearScrollback: true });
		await scheduler.runUntilIdle(terminal);
		expect(composer.hasPendingHistoricalReplay()).toBeFalse();
		// The terminal stops reading; the next frame queues behind it and is dropped at the handoff.
		terminal.stall(0);
		tail.addChild(new Text("TAIL-10", 0, 0));
		composer.ui.requestRender();
		await scheduler.settle(terminal);
		composer.ui.stop({ resuming: true });
		expect(terminal.discarded).toBeGreaterThan(0);
		expect(terminal.getViewport().filter(row => Bun.stripANSI(row).trim().startsWith("TAIL-"))).toEqual([]);
		composer.ui.start();
		await scheduler.runUntilIdle(terminal);
		expect({ rebuilds: rebuild.rebuilds, rows: transcriptRows(terminal) }).toEqual({
			rebuilds: 1,
			rows: wholeTranscript(3, 4, 11),
		});
	} finally {
		composer.stop();
	}
});
