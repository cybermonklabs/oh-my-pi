/**
 * Round 11 card rows for INFRA-10195, from the JA reader's review of round 10:
 * - L: the inspector's Left key steps back from the cursor the replay holds, not from the presentation shown, which is
 *   the checkpoint before the cursor while a move is short of it: presses between two paints land where asked.
 * - W: while a move waits for the prepared copy, the inspector shows the last presentation: End and Left act on the
 *   replay's own length and cursor, not on that presentation's.
 * - D: a preparation that fails on damage leaves the replay on the render-thread copy, which replays the events before
 *   the damage, and the card names the damage; a move past it falls back to the preview, naming it.
 * - P: a preparation the system refuses (the artifact removed after the card opened it) names the OS error, not
 *   damage, and the replay goes on over the whole history.
 * - O: a load the system refuses names the OS error, not damage, and the next seek loads the history again with no new
 *   result; damage, the control, holds until a new result.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RunTrace, Shell, ShellHistoryReplay, type ShellVizOptions } from "@oh-my-pi/pi-natives";
import {
	SHELL_HISTORY_SLICE_EVENTS,
	SHELL_HISTORY_SYNC_WEIGHT,
	ToolExecutionComponent,
} from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import type { ShellTrace, ShellVizPresentation } from "@oh-my-pi/pi-wire";

const TIMEOUT_MS = 600_000;
const LEFT = "\x1b[D";
const END = "\x1b[F";
const DAMAGED = "The trace artifact is damaged: ";
const UNREADABLE = "The trace artifact could not be read: ";
const UNPREPARED = "The replay could not prepare the trace artifact: ";
const PREPARING = "Preparing the replay";
const MOVING = "Moving the replay";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-card-r11-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const options = (cursor?: number): ShellVizOptions => ({
	view: "pseudo",
	layers: { color: true, inline: true, idioms: true, effects: true, unwrap: false },
	split: false,
	...(cursor === undefined ? {} : { cursor }),
	playing: false,
	speed: 1,
	expandedNodes: [],
});
const loop = (lines: number, filler = "") =>
	`i=0; while [ $i -lt ${lines} ]; do printf 'line-%06d${filler}\\n' "$i"; i=$((i+1)); done`;

interface Sealed {
	dir: string;
	historyPath: string;
	indexPath: string;
	live: string;
	events: number;
}

let runs = 0;
async function seal(command: string): Promise<Sealed> {
	const dir = path.join(root, `run-${runs++}`);
	fs.mkdirSync(dir);
	const historyPath = path.join(dir, "trace.json");
	const indexPath = path.join(dir, "trace.index");
	const trace = new RunTrace(command, { historyPath, indexPath, maxBytes: 0 });
	const result = await new Shell().run({ command, cwd: dir, trace }, () => {});
	expect(result.exitCode).toBe(0);
	const live = trace.snapshot();
	const events = Number(trace.sealHistory());
	return { dir, historyPath, indexPath, live, events };
}

/** A preview of the newest 16 events, with the artifact's own last revision. */
function shortPreview(run: Sealed): ShellTrace {
	const snapshot = JSON.parse(run.live) as ShellTrace;
	const probe = new ShellHistoryReplay(run.historyPath, run.indexPath);
	const header = JSON.parse(probe.header()) as ShellTrace;
	probe.close();
	return { ...snapshot, history: snapshot.history?.slice(-16) ?? [], seq: header.seq };
}

/** Hold the off-thread preparation until `gate` opens; record why the native open rejected. */
function gatePrepare() {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	let error = "";
	const nativeOpen = ShellHistoryReplay.open.bind(ShellHistoryReplay);
	const spy = vi.spyOn(ShellHistoryReplay, "open").mockImplementation(async (...args) => {
		started.resolve();
		await gate.promise;
		try {
			return await nativeOpen(...args);
		} catch (caught) {
			error = String(caught);
			throw caught;
		} finally {
			ended.resolve();
		}
	});
	return {
		gate,
		started,
		ended,
		error: () => error,
		restore: () => {
			gate.resolve();
			spy.mockRestore();
		},
	};
}

interface Overlay {
	render(width: number): readonly string[];
	handleInput(data: string): void;
	host: { presentation(): ShellVizPresentation | undefined };
}

const context: DescribeContext = {
	cols: 80,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

function found(node: NativeNode): ShellVizPresentation | undefined {
	if (node.k === "shell") return node.p?.presentation;
	for (const child of node.c ?? []) {
		const described = "k" in child ? child : child.describe?.(context);
		const presentation = described ? found(described) : undefined;
		if (presentation) return presentation;
	}
	return undefined;
}

/** A finished card over `run`'s stored trace `stored`, whose artifact resolves to `historyPath`. */
function makeCard(run: Sealed, stored: ShellTrace, command: string, historyPath = run.historyPath) {
	let wake: (() => void) | undefined;
	let overlay: Overlay | undefined;
	let lookups = 0;
	const ui = {
		requestRender() {
			wake?.();
		},
		requestComponentRender() {},
		resetDisplay() {},
		showOverlay(component: unknown) {
			overlay = component as Overlay;
			return { hide() {} };
		},
		setFocus() {},
		terminal: { rows: 40 },
	};
	const card = new ToolExecutionComponent(
		"bash",
		{ command },
		{
			useBuiltInRenderer: true,
			showImages: false,
			artifactPath: async (url: string) => {
				lookups++;
				return url === "artifact://2" ? run.indexPath : historyPath;
			},
		},
		undefined,
		ui as never,
	);
	card.updateResult(
		{
			content: [{ type: "text", text: "lines" }],
			details: { trace: stored, traceArtifact: "artifact://1", traceIndex: "artifact://2" },
		},
		false,
	);
	const nextRequest = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		wake = resolve;
		return promise;
	};
	/** Describe the card (a paint) until `done` holds of what it shows, waiting for the card's requests between. */
	const until = async (done: (shown: ShellVizPresentation) => boolean) => {
		let shown: ShellVizPresentation | undefined;
		for (let paint = 0; paint < 400; paint++) {
			const next = nextRequest();
			shown = found(card.describe(context));
			if (shown && done(shown)) return shown;
			await Promise.race([next, Bun.sleep(50)]);
		}
		return shown;
	};
	return { card, nextRequest, until, lookups: () => lookups, overlay: () => overlay };
}

/** The inspector's presentations, as each paint and key press reads them. */
function shownBy(overlay: Overlay): () => ShellVizPresentation | undefined {
	let shown: ShellVizPresentation | undefined;
	const original = overlay.host.presentation.bind(overlay.host);
	overlay.host.presentation = () => {
		shown = original();
		return shown;
	};
	return () => shown;
}

/** A cursor `from` events past a checkpoint of a prepared replay, and that checkpoint: a move there from the end starts at it. */
async function pastCheckpoint(run: Sealed, from: number): Promise<{ checkpoint: number; cursor: number }> {
	const probe = await ShellHistoryReplay.open(run.historyPath, run.indexPath);
	try {
		probe.present(options(run.events));
		let checkpoint = Math.floor(run.events * 0.6);
		while (checkpoint > 0 && probe.pendingWeight(checkpoint) !== 0) checkpoint--;
		const cursor = checkpoint + from;
		// Control: the newest checkpoint at or before `cursor` is `checkpoint`, so a move there reduces `from` events.
		probe.present(options(run.events));
		probe.present(options(cursor));
		expect(probe.reduced).toBe(from);
		return { checkpoint, cursor };
	} finally {
		probe.close();
	}
}

const settled = (message: string | undefined) =>
	!(message ?? "").includes(MOVING) && !(message ?? "").includes(PREPARING) && !(message ?? "").includes("Loading");

describe("round 11: the inspector's keys act on the replay's own cursor and length", () => {
	const command = loop(20_000);
	// Output-heavy lines: a move to the end weighs more than the render thread reduces, so it waits for the prepared copy.
	const heavyCommand = loop(12_000, "x".repeat(850));
	let run: Sealed;
	let heavy: Sealed;
	beforeAll(async () => {
		run = await seal(command);
		heavy = await seal(heavyCommand);
	}, TIMEOUT_MS);

	it(
		"L: three Left presses between two paints land three events back from the cursor the replay holds",
		async () => {
			const h = makeCard(run, shortPreview(run), command);
			try {
				h.card.openShellVisualizer();
				const overlay = h.overlay();
				if (!overlay) throw new Error("the inspector did not open");
				const shown = shownBy(overlay);
				const paint = () => overlay.render(100);
				/** Paint whenever the card asks, until the replay stands at `cursor` and names no move. */
				const settle = async (cursor: number) => {
					for (let i = 0; i < 400; i++) {
						const next = h.nextRequest();
						paint();
						if (shown()?.timeline.cursor === cursor && settled(shown()?.message)) return;
						await Promise.race([next, Bun.sleep(50)]);
					}
					throw new Error(`the replay did not settle at ${cursor}: ${JSON.stringify(shown()?.timeline)}`);
				};
				h.card.shellVizAction("reset");
				await settle(0);
				h.card.shellVizAction(`seek:${run.events}`);
				await settle(run.events);
				const { checkpoint, cursor } = await pastCheckpoint(run, 6_000);
				// Control: two backward moves from the cursor need more than one paint's events, so a paint can show
				// the checkpoint.
				expect(2 * (cursor - 1 - checkpoint)).toBeGreaterThan(SHELL_HISTORY_SLICE_EVENTS);
				h.card.shellVizAction(`seek:${cursor}`);
				await settle(cursor);
				// Control: one Left per paint steps back one event each time.
				for (let press = 1; press <= 3; press++) {
					overlay.handleInput(LEFT);
					await settle(cursor - press);
				}
				// Three presses between two paints, as a held key at the terminal's repeat rate can land.
				const keys: { press: number; asked: number; shown?: number }[] = [];
				for (let press = 1; press <= 3; press++) {
					const before = overlay.host.presentation();
					keys.push({ press, asked: cursor - 3 - (press - 1), shown: before?.timeline.cursor });
					overlay.handleInput(LEFT);
				}
				let landed: number | undefined;
				for (let i = 0; i < 400; i++) {
					const next = h.nextRequest();
					paint();
					if (settled(shown()?.message)) {
						landed = shown()?.timeline.cursor;
						break;
					}
					await Promise.race([next, Bun.sleep(50)]);
				}
				const expected = cursor - 6;
				console.log(
					`R11_LEFT ${JSON.stringify({ events: run.events, checkpoint, cursor, expected, landed, keys })}`,
				);
				// Control: a press read a presentation that trails the cursor the replay holds (a checkpoint).
				expect(keys.some(key => key.shown !== key.asked)).toBe(true);
				expect(landed).toBe(expected);
			} finally {
				h.card.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"W: while a move waits for the prepared copy, End and two Left presses land two events before the whole history's end",
		async () => {
			const prep = gatePrepare();
			const h = makeCard(heavy, shortPreview(heavy), heavyCommand);
			try {
				h.card.openShellVisualizer();
				const overlay = h.overlay();
				if (!overlay) throw new Error("the inspector did not open");
				const shown = shownBy(overlay);
				const paint = () => overlay.render(100);
				// The load opened the whole history on the render thread, and its preparation is held: a move to the end
				// weighs more than the render thread reduces, so it waits for the prepared copy, and the inspector keeps
				// the presentation drawn before the wait.
				await prep.started.promise;
				paint();
				const keys: { key: string; cursor?: number; asked?: number; length?: number; message?: string }[] = [];
				const record = (key: string) =>
					keys.push({
						key,
						cursor: shown()?.timeline.cursor,
						asked: shown()?.preferences.cursor,
						length: shown()?.timeline.length,
						message: shown()?.message,
					});
				record("open");
				for (const [name, key] of [
					["End", END],
					["Left", LEFT],
					["Left", LEFT],
				] as const) {
					overlay.handleInput(key);
					paint();
					record(name);
				}
				prep.gate.resolve();
				await prep.ended.promise;
				let landed: ShellVizPresentation | undefined;
				for (let i = 0; i < 400; i++) {
					const next = h.nextRequest();
					paint();
					landed = shown();
					if (settled(landed?.message)) break;
					await Promise.race([next, Bun.sleep(50)]);
				}
				console.log(
					`R11_WAIT ${JSON.stringify({ events: heavy.events, keys, landed: { cursor: landed?.timeline.cursor, length: landed?.timeline.length } })}`,
				);
				// Control: before the Left presses, the inspector showed a presentation drawn before the wait, short of the
				// end and named as a move, and End left it so.
				for (const key of keys.slice(0, 2)) {
					expect(key.length).toBe(heavy.events);
					expect(key.cursor ?? heavy.events).toBeLessThan(heavy.events - 2);
					expect(key.message ?? "").toMatch(/Moving the replay to event|Preparing the replay of/);
				}
				expect(prep.error()).toBe("");
				expect(landed?.timeline.length).toBe(heavy.events);
				expect(landed?.timeline.cursor).toBe(heavy.events - 2);
			} finally {
				h.card.dispose();
				prep.restore();
			}
		},
		TIMEOUT_MS,
	);
});

describe("round 11: a failed preparation keeps the whole history, and a refused load loads again", () => {
	const command = loop(12_000, "x".repeat(850));
	let run: Sealed;
	let stored: ShellTrace;
	let previewLength: number;
	let lastLine: string;
	beforeAll(async () => {
		run = await seal(command);
		stored = JSON.parse(run.live) as ShellTrace;
		previewLength = stored.history?.length ?? 0;
		lastLine = `line-011999${"x".repeat(850)}`;
	}, TIMEOUT_MS);

	it(
		"D: a preparation that fails on damage leaves the replay on the whole history up to the damage, named; a move past it falls back to the preview",
		async () => {
			const damaged = path.join(run.dir, "damaged-events.json");
			fs.copyFileSync(run.historyPath, damaged);
			// The index still describes the file; the event bytes halfway through the history are garbage.
			const index = fs.readFileSync(run.indexPath);
			const offset = Number(index.readBigUInt64LE(Math.floor(run.events / 2) * 32));
			const fd = fs.openSync(damaged, "r+");
			try {
				fs.writeSync(fd, Buffer.from("#####"), 0, 5, offset);
			} finally {
				fs.closeSync(fd);
			}
			// A cursor the render-thread copy reaches within one presentation, far before the damage.
			const fresh = new ShellHistoryReplay(damaged, run.indexPath);
			let prefix = Math.floor(run.events / 8);
			while (prefix > 1 && fresh.pendingWeight(prefix) >= SHELL_HISTORY_SYNC_WEIGHT / 2)
				prefix = Math.floor(prefix / 2);
			fresh.close();
			const prep = gatePrepare();
			const h = makeCard(run, stored, command, damaged);
			try {
				h.card.shellVizAction("reset");
				await prep.started.promise;
				h.card.shellVizAction(`seek:${prefix}`);
				const before = await h.until(shown => shown.timeline.cursor === prefix && settled(shown.message));
				prep.gate.resolve();
				await prep.ended.promise;
				await Bun.sleep(10);
				const after = found(h.card.describe(context));
				h.card.shellVizAction(`seek:${prefix - 1}`);
				const again = await h.until(shown => shown.timeline.cursor === prefix - 1 && settled(shown.message));
				h.card.shellVizAction(`seek:${run.events}`);
				const past = await h.until(shown => shown.timeline.length === previewLength);
				const view = (shown: ShellVizPresentation | undefined) => ({
					length: shown?.timeline.length,
					cursor: shown?.timeline.cursor,
					message: shown?.message,
				});
				console.log(
					`R11_DAMAGE ${JSON.stringify({ events: run.events, previewLength, prefix, error: prep.error().slice(0, 200), before: view(before), after: view(after), again: view(again), past: view(past) })}`,
				);
				// Controls: the card replayed the prefix from the whole history, and the preparation rejected on the damage.
				expect(before?.timeline.length).toBe(run.events);
				expect(before?.timeline.cursor).toBe(prefix);
				expect(prep.error()).toContain("damaged-events.json");
				expect(prep.error()).not.toContain("(os error");
				// The whole history stays, at the same event, and the card names the damage.
				expect(after?.timeline.length).toBe(run.events);
				expect(after?.timeline.cursor).toBe(prefix);
				expect(after?.message ?? "").toContain(DAMAGED);
				expect(after?.message ?? "").toContain("the replay goes on up to the damage");
				expect(after?.message ?? "").not.toContain(PREPARING);
				expect(again?.timeline.length).toBe(run.events);
				expect(again?.timeline.cursor).toBe(prefix - 1);
				// A move across the damage falls back to the preview and names what the reader met.
				expect(past?.timeline.length).toBe(previewLength);
				expect(past?.message ?? "").toContain(DAMAGED);
				expect(past?.message ?? "").toContain("does not parse");
				expect(past?.message ?? "").not.toContain("the replay goes on up to the damage");
			} finally {
				h.card.dispose();
				prep.restore();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"P: a preparation the system refuses names the OS error, not damage, and the replay goes on over the whole history",
		async () => {
			const removed = path.join(run.dir, "removed.json");
			fs.copyFileSync(run.historyPath, removed);
			const prep = gatePrepare();
			const h = makeCard(run, stored, command, removed);
			try {
				h.card.shellVizAction("reset");
				await prep.started.promise;
				const opened = found(h.card.describe(context));
				// The artifact goes away once the card opened it: the render-thread copy reads through its open file, and
				// the preparation's own open finds no file.
				fs.rmSync(removed);
				prep.gate.resolve();
				await prep.ended.promise;
				await Bun.sleep(10);
				const after = found(h.card.describe(context));
				h.card.shellVizAction(`seek:${run.events}`);
				const end = await h.until(shown => shown.timeline.cursor === run.events && settled(shown.message));
				console.log(
					`R11_UNPREPARED ${JSON.stringify({ events: run.events, error: prep.error().slice(0, 200), after: { length: after?.timeline.length, message: after?.message }, end: { length: end?.timeline.length, cursor: end?.timeline.cursor, message: end?.message } })}`,
				);
				// Controls: the card had opened the whole history, and the preparation rejected with the OS error.
				expect(opened?.timeline.length).toBe(run.events);
				expect(prep.error()).toContain("(os error 2)");
				expect(after?.timeline.length).toBe(run.events);
				expect(after?.message ?? "").toContain(UNPREPARED);
				expect(after?.message ?? "").toContain("(os error 2)");
				expect(after?.message ?? "").not.toContain(DAMAGED);
				expect(end?.timeline.length).toBe(run.events);
				expect(end?.timeline.cursor).toBe(run.events);
				expect(end?.output ?? "").toContain(lastLine);
				expect(end?.message ?? "").not.toContain(DAMAGED);
			} finally {
				h.card.dispose();
				prep.restore();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"O: a load the system refuses names the OS error, not damage, and the next seek loads the history with no new result",
		async () => {
			const later = path.join(run.dir, "later.json");
			const preview = shortPreview(run);
			const h = makeCard(run, preview, command, later);
			try {
				// No file at the artifact's path yet.
				h.card.shellVizAction("reset");
				const refused = await h.until(shown =>
					[UNREADABLE, DAMAGED].some(notice => (shown.message ?? "").includes(notice)),
				);
				const lookups = h.lookups();
				fs.copyFileSync(run.historyPath, later);
				h.card.shellVizAction("seek:1");
				const loaded = await h.until(shown => shown.timeline.length === run.events && settled(shown.message));
				console.log(
					`R11_REFUSED ${JSON.stringify({ events: run.events, lookups, lookupsAfter: h.lookups(), refused: { length: refused?.timeline.length, message: refused?.message }, loaded: { length: loaded?.timeline.length, cursor: loaded?.timeline.cursor, message: loaded?.message } })}`,
				);
				expect(refused?.timeline.length).toBe(16);
				expect(refused?.message ?? "").toContain(UNREADABLE);
				expect(refused?.message ?? "").toContain("(os error 2)");
				expect(refused?.message ?? "").toContain("the next play, step or seek reads it again");
				expect(refused?.message ?? "").not.toContain(DAMAGED);
				// The next seek loaded the history again: its paths were looked up again, with no new result.
				expect(h.lookups()).toBeGreaterThan(lookups);
				expect(loaded?.timeline.length).toBe(run.events);
				expect(loaded?.message ?? "").not.toContain(UNREADABLE);
			} finally {
				h.card.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"O (control): a damaged artifact is named damaged, and the next seek does not load it again",
		async () => {
			const broken = path.join(run.dir, "broken.json");
			fs.copyFileSync(run.historyPath, broken);
			// The trailer no longer ends the file: every read of these bytes fails the same way.
			fs.truncateSync(broken, fs.statSync(broken).size - 2);
			const h = makeCard(run, shortPreview(run), command, broken);
			try {
				h.card.shellVizAction("reset");
				const damaged = await h.until(shown =>
					[UNREADABLE, DAMAGED].some(notice => (shown.message ?? "").includes(notice)),
				);
				const lookups = h.lookups();
				h.card.shellVizAction("seek:1");
				await Bun.sleep(200);
				const after = found(h.card.describe(context));
				console.log(
					`R11_DAMAGED_LOAD ${JSON.stringify({ lookups, lookupsAfter: h.lookups(), damaged: damaged?.message, after: { length: after?.timeline.length, message: after?.message } })}`,
				);
				expect(damaged?.message ?? "").toContain(DAMAGED);
				expect(damaged?.message ?? "").not.toContain(UNREADABLE);
				expect(h.lookups()).toBe(lookups);
				expect(after?.timeline.length).toBe(16);
				expect(after?.message ?? "").toContain(DAMAGED);
			} finally {
				h.card.dispose();
			}
		},
		TIMEOUT_MS,
	);
});
