/**
 * `ShellHistoryReplay` replays a trace artifact through its 32-byte-per-event seek index. Its constructor finds the
 * artifact's trailer by a bounded read from the end, so an empty or wrong index never makes it read the events, and
 * then checks every index record against the artifact and the whole index against the trailer's `indexDigest`; it
 * throws naming the damage. `ShellHistoryReplay.open` runs on a libuv worker: when the index is absent, empty or
 * damaged, or the artifact was saved before seek indexes (one `ShellTrace` object with `history` at any key position),
 * it rebuilds the index in one streaming pass, holding a read buffer and one event, never the history. Checkpoints are
 * spaced by event weight (the bytes of event JSON plus a fixed cost per event), so a backward seek reduces at most one
 * stride of weight from the newest checkpoint at or before its cursor, not the run from event 0.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import type { ShellVizOptions } from "@oh-my-pi/pi-natives";

// A namespace import, so a build without one of these classes fails only the rows that use it.
const { RunTrace, Shell, ShellHistoryReplay, ShellVisualization } = natives;
const TIMEOUT_MS = 300_000;
const FILLER = "x".repeat(240);
/** A loop printing `lines` lines, about a dozen journal events each. */
const loop = (lines: number, filler = FILLER) =>
	`i=0; while [ $i -lt ${lines} ]; do printf 'line-%04d-%s\\n' "$i" '${filler}'; i=$((i+1)); done`;
/** The native journal's limit on the events it keeps (`HISTORY_EVENTS`). */
const JOURNAL_EVENTS = 20_000;
/** Event weight between two replay checkpoints (`CHECKPOINT_STRIDE`). */
const CHECKPOINT_STRIDE = 2 * 1024 * 1024;
/** What one event weighs besides its JSON bytes (`EVENT_WEIGHT`). */
const EVENT_WEIGHT = 64;
/** One frame of playback: a backward seek must present within it. */
const TICK_MS = 80;

type Event = { kind: string; seq: number; t_ns: number } & Record<string, unknown>;

let root: string;

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-index-rebuild-"));
});

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

interface Sealed {
	historyPath: string;
	indexPath: string;
}

let runs = 0;
/** Run `command` in a fresh shell whose trace journal spills to an artifact, and seal it. */
async function sealedRun(command: string): Promise<Sealed> {
	const dir = path.join(root, `run-${runs++}`);
	fs.mkdirSync(dir);
	const historyPath = path.join(dir, "trace.json");
	const indexPath = path.join(dir, "trace.index");
	const trace = new RunTrace(command, { historyPath, indexPath });
	const result = await new Shell().run({ command, cwd: dir, trace }, () => {});
	expect(result.exitCode).toBe(0);
	trace.sealHistory();
	expect(fs.existsSync(historyPath)).toBe(true);
	expect(fs.existsSync(indexPath)).toBe(true);
	return { historyPath, indexPath };
}

/** 2,500 lines: about 30,000 events, so the journal rolls and the artifact holds more than it keeps. */
let longRun: Promise<Sealed> | undefined;
const long = () => (longRun ??= sealedRun(loop(2_500)));

const options = (cursor?: number): ShellVizOptions => ({
	view: "pseudo",
	layers: { color: true, inline: true, idioms: true, effects: true, unwrap: false },
	split: false,
	...(cursor === undefined ? {} : { cursor }),
	playing: false,
	speed: 1,
	expandedNodes: [],
});

function procNumber(file: string, pattern: RegExp): number {
	const match = pattern.exec(fs.readFileSync(file, "utf8"));
	if (!match) throw new Error(`${file} does not report ${pattern}`);
	return Number(match[1]);
}
/** Bytes this process has read, every thread together (libuv workers too). */
const readChars = () => procNumber("/proc/self/io", /^rchar:\s+(\d+)$/m);
/** This process's peak resident memory, in KiB. */
const peakKiB = () => procNumber("/proc/self/status", /^VmHWM:\s+(\d+) kB$/m);
/** Reset the peak to the current resident memory and return it. Throws when the kernel does not allow it. */
function resetPeak(): number {
	fs.writeFileSync("/proc/self/clear_refs", "5");
	return peakKiB();
}

/** The weight of the events before `cursor`: the end of the last one's JSON plus `EVENT_WEIGHT` per event. */
function weightBefore(index: Buffer, cursor: number): number {
	if (cursor === 0) return 0;
	const at = (cursor - 1) * 32;
	return Number(index.readBigUInt64LE(at) + index.readBigUInt64LE(at + 8)) + cursor * EVENT_WEIGHT;
}

/** A copy of `indexPath` with `change` applied to its bytes, at a new path. */
function damaged(indexPath: string, name: string, change: (bytes: Buffer) => Buffer): string {
	const out = path.join(root, name);
	fs.writeFileSync(out, change(Buffer.from(fs.readFileSync(indexPath))));
	return out;
}

describe("trace index validation and rebuild", () => {
	it(
		"rejects a malformed index record at open, and open() rebuilds the index so the whole history replays and the seek lands",
		async () => {
			const run = await long();
			const healthy = new ShellHistoryReplay(run.historyPath, run.indexPath);
			const length = healthy.length;
			const bad = 2048;
			expect(length).toBeGreaterThan(bad + 2);
			const expected = healthy.present(options(bad + 2));
			expect(JSON.parse(expected).timeline.cursor).toBe(bad + 2);
			const atEnd = healthy.present(options(length));
			// A real run's index: seq never decreases, while t_ns may (an output callback's clock).
			const index = fs.readFileSync(run.indexPath);
			let tDown = 0;
			let seqDown = 0;
			for (let at = 32; at < index.length; at += 32) {
				if (index.readBigUInt64LE(at + 16) < index.readBigUInt64LE(at - 16)) tDown++;
				if (index.readBigUInt64LE(at + 24) < index.readBigUInt64LE(at - 8)) seqDown++;
			}
			console.log(JSON.stringify({ length, tNsDecreases: tDown, seqDecreases: seqDown }));
			expect(seqDown).toBe(0);

			// The record is 1 byte long: it can be read, but no event is 1 byte.
			const badPath = damaged(run.indexPath, "bad-middle-record.idx", bytes => {
				bytes.writeBigUInt64LE(1n, bad * 32 + 8);
				return bytes;
			});
			expect(() => new ShellHistoryReplay(run.historyPath, badPath)).toThrow(/record 2048 is 1 bytes long/);
			const rebuilt = await ShellHistoryReplay.open(run.historyPath, badPath);
			expect(rebuilt.indexRebuilt).toMatch(/^record 2048 is 1 bytes long/);
			expect(rebuilt.length).toBe(length);
			expect(rebuilt.present(options(bad + 2))).toBe(expected);
			expect(rebuilt.present(options(length))).toBe(atEnd);
			rebuilt.close();

			const used = await ShellHistoryReplay.open(run.historyPath, run.indexPath);
			expect(used.indexRebuilt).toBeNull();
			expect(used.length).toBe(length);
			used.close();
			healthy.close();
		},
		TIMEOUT_MS,
	);

	it(
		"rejects an empty index before reading the body of a large artifact",
		async () => {
			const historyPath = path.join(root, "sparse-history.json");
			const emptyIndex = path.join(root, "empty-index");
			const length = 24 * 1024 * 1024;
			fs.writeFileSync(historyPath, '{"history":[{');
			fs.truncateSync(historyPath, length);
			fs.writeFileSync(emptyIndex, "");
			// Control: the instrument counts a read of the whole file.
			const beforeControl = readChars();
			expect(fs.readFileSync(historyPath).length).toBe(length);
			expect(readChars() - beforeControl).toBeGreaterThanOrEqual(length);
			const before = readChars();
			expect(() => new ShellHistoryReplay(historyPath, emptyIndex)).toThrow(/trailer/);
			const bytesRead = readChars() - before;
			console.log(`empty seek index, bytes read before rejecting the trailer: ${bytesRead}`);
			expect(bytesRead).toBeLessThan(128 * 1024);
			fs.rmSync(historyPath);
		},
		TIMEOUT_MS,
	);

	it(
		"replays a pre-index artifact's 20,000 events through open(), with history first or after the units",
		async () => {
			const run = await long();
			const whole = JSON.parse(fs.readFileSync(run.historyPath, "utf8")) as Record<string, unknown> & {
				history: Event[];
			};
			expect(whole.history.length).toBeGreaterThan(JOURNAL_EVENTS);
			const {
				history,
				historyCut: _cut,
				historySpilled: _spilled,
				historyTruncated: _truncated,
				historyDropped: _dropped,
				...rest
			} = whole;
			expect(Object.keys(rest)[0]).toBe("v");
			const tail = history.slice(-JOURNAL_EVENTS);
			// The legacy numeric counts a pre-index result saved.
			const dropped = [{ limit: "events", max: JOURNAL_EVENTS, events: history.length - JOURNAL_EVENTS }];
			const layouts = [
				// As the review's fixture wrote it: history first, then v.
				["history first", { history: tail, ...rest, historyTruncated: true, historyDropped: dropped }, "absent"],
				// As a bash result saved its trace before seek indexes: the snapshot's own order, history after units.
				[
					"history after units",
					{ ...rest, history: tail, historyTruncated: true, historyDropped: dropped },
					"pre-index artifact",
				],
			] as const;
			for (const [label, trace, reason] of layouts) {
				const text = JSON.stringify(trace);
				const tracePath = path.join(root, `pre-index-${label.replaceAll(" ", "-")}.json`);
				fs.writeFileSync(tracePath, text);
				const replay = await ShellHistoryReplay.open(tracePath);
				expect(replay.indexRebuilt, label).toBe(reason);
				expect(replay.length, label).toBe(JOURNAL_EVENTS);
				const header = JSON.parse(replay.header()) as Record<string, unknown>;
				expect(header.history, label).toBeUndefined();
				expect(header.script, label).toBe(whole.script);
				expect(header.historyDropped, label).toEqual(dropped);
				const view = new ShellVisualization(text);
				for (const cursor of [0, 1, 7_000, JOURNAL_EVENTS - 1, JOURNAL_EVENTS, 3, 12_345]) {
					expect(replay.present(options(cursor)), `${label} at ${cursor}`).toBe(view.present(options(cursor)));
				}
				expect(replay.present(options()), label).toBe(view.present(options()));
				replay.close();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"rejects an artifact that is not one whole trace and an index that does not match it, naming the damage",
		async () => {
			const run = await long();
			const text = fs.readFileSync(run.historyPath);
			const garbage: [string, Buffer | string, RegExp][] = [
				["cut", text.subarray(0, Math.floor(text.length / 2)), /ends at byte \d+/],
				["zeros", Buffer.alloc(64), /holds byte 0x00 at byte 0/],
				["no history", "{}", /holds no history/],
				["no event", '{"history":[{"seq":1}],"v":1}', /event 0 at byte 12 is not a trace event/],
				["two histories", '{"history":[],"history":[]}', /holds a second history at byte \d+/],
				["bytes past the end", Buffer.concat([text, Buffer.from("x")]), /holds bytes past the trace's end/],
			];
			for (const [label, bytes, reason] of garbage) {
				const tracePath = path.join(root, `garbage-${label.replaceAll(" ", "-")}.json`);
				fs.writeFileSync(tracePath, bytes);
				const rejected = await ShellHistoryReplay.open(tracePath).then(
					() => "",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
				expect(rejected, label).toMatch(reason);
				expect(rejected, label).toContain(`trace artifact ${tracePath}: `);
			}

			const length = fs.statSync(run.indexPath).size / 32;
			const damages: [string, (bytes: Buffer) => Buffer, RegExp][] = [
				[
					"odd size",
					bytes => Buffer.concat([bytes, Buffer.alloc(5)]),
					/^index is \d+ bytes, not a multiple of 32$/,
				],
				["empty", () => Buffer.alloc(0), /^empty$/],
				[
					"shifted record",
					bytes => {
						bytes.writeBigUInt64LE(bytes.readBigUInt64LE(100 * 32) + 1n, 100 * 32);
						return bytes;
					},
					/^record 100 starts at byte \d+, not one byte after record 99 ends at byte \d+$/,
				],
				[
					"seq back",
					bytes => {
						bytes.writeBigUInt64LE(0n, 200 * 32 + 24);
						return bytes;
					},
					/^record 200 has seq 0, less than record 199's \d+$/,
				],
				["last record gone", bytes => bytes.subarray(0, bytes.length - 32), /^record \d+ ends at byte \d+/],
			];
			for (const [label, change, reason] of damages) {
				const indexPath = damaged(run.indexPath, `damaged-${label.replaceAll(" ", "-")}.idx`, change);
				expect(() => new ShellHistoryReplay(run.historyPath, indexPath), label).toThrow(
					`trace index ${indexPath}: `,
				);
				expect(() => new ShellHistoryReplay(run.historyPath, indexPath), label).toThrow(
					new RegExp(reason.source.replace(/^\^/, "")),
				);
				const replay = await ShellHistoryReplay.open(run.historyPath, indexPath);
				expect(replay.indexRebuilt, label).toMatch(reason);
				expect(replay.length, label).toBe(length);
				replay.close();
			}

			// A t_ns lower than the record before is a real index's shape, but this one is not the artifact's clock: the
			// trailer's digest refuses it, and open() rebuilds the index with the clock the artifact holds.
			const intact = new ShellHistoryReplay(run.historyPath, run.indexPath);
			const clock = intact.tNs(301);
			intact.close();
			const earlier = damaged(run.indexPath, "earlier-clock.idx", bytes => {
				expect(bytes.readBigUInt64LE(300 * 32 + 16)).toBeGreaterThan(0n);
				bytes.writeBigUInt64LE(0n, 301 * 32 + 16);
				return bytes;
			});
			expect(() => new ShellHistoryReplay(run.historyPath, earlier)).toThrow(`trace index ${earlier}: `);
			expect(() => new ShellHistoryReplay(run.historyPath, earlier)).toThrow(/digest/);
			const reclocked = await ShellHistoryReplay.open(run.historyPath, earlier);
			expect(reclocked.indexRebuilt).toMatch(/digest/);
			expect(reclocked.length).toBe(length);
			expect(reclocked.tNs(301)).toBe(clock);
			expect(clock).toBeGreaterThan(0);
			reclocked.close();

			for (const index of [undefined, null, path.join(root, "no-such-index")]) {
				const replay = await ShellHistoryReplay.open(run.historyPath, index);
				expect(replay.indexRebuilt, String(index)).toBe("absent");
				expect(replay.length).toBe(length);
				replay.close();
			}
			// An index is no artifact.
			expect(() => new ShellHistoryReplay(run.indexPath, run.indexPath)).toThrow(
				/does not start with \{"history":\[/,
			);
		},
		TIMEOUT_MS,
	);

	it(
		"rebuilds the index of a 196 MiB artifact in one pass without holding its history in memory, then prepares it",
		async () => {
			// The other fields from a real run's snapshot, v first, as a sealed artifact ends.
			const dir = path.join(root, "bounded");
			fs.mkdirSync(dir);
			const small = new RunTrace("echo hi");
			expect((await new Shell().run({ command: "echo hi", cwd: dir, trace: small }, () => {})).exitCode).toBe(0);
			const { history: _history, v, ...others } = JSON.parse(small.snapshot()) as Record<string, unknown>;
			const fields = JSON.stringify({ v, ...others });
			const events = 12_500;
			const text = "z".repeat(16 * 1024);
			const tracePath = path.join(dir, "big.json");
			const fd = fs.openSync(tracePath, "w");
			try {
				fs.writeSync(fd, '{"history":[');
				for (let i = 0; i < events; i++) {
					const event = JSON.stringify({ seq: i + 1, t_ns: i * 1000, kind: "Output", text, fd: 1 });
					fs.writeSync(fd, i === 0 ? event : `,${event}`);
				}
				fs.writeSync(fd, `],${fields.slice(1)}`);
			} finally {
				fs.closeSync(fd);
			}
			const size = fs.statSync(tracePath).size;
			expect(size).toBeGreaterThan(192 * 1024 * 1024);

			const baseline = resetPeak();
			const beforeRead = readChars();
			const replay = await ShellHistoryReplay.open(tracePath);
			const peakMiB = (peakKiB() - baseline) / 1024;
			const read = readChars() - beforeRead;
			console.log(JSON.stringify({ size, rebuildPeakMiB: peakMiB, rebuildRead: read }));
			expect(peakMiB).toBeLessThan(64);
			// Two passes over the artifact: one rebuilds the index (the trailer, which names the root process the
			// reduction needs, comes after the history), one reduces every event for the replay's checkpoints.
			expect(read).toBeGreaterThanOrEqual(2 * size);
			expect(read).toBeLessThan(size * 2.25);
			expect(replay.indexRebuilt).toBe("absent");
			expect(replay.length).toBe(events);
			expect(replay.seq(events - 1)).toBe(events);
			expect(replay.tNs(events - 1)).toBe((events - 1) * 1000);

			// Control: the instrument sees the artifact held whole.
			const controlBaseline = resetPeak();
			const held = fs.readFileSync(tracePath);
			const controlMiB = (peakKiB() - controlBaseline) / 1024;
			console.log(JSON.stringify({ heldBytes: held.length, controlPeakMiB: controlMiB }));
			expect(controlMiB).toBeGreaterThan(150);

			const end = JSON.parse(replay.present(options(events)));
			expect(end.timeline.length).toBe(events);
			expect(end.timeline.cursor).toBe(events);
			replay.close();
			fs.rmSync(dir, { recursive: true, force: true });
		},
		TIMEOUT_MS,
	);

	it(
		"seeks backward on a 100,000-event artifact within one tick, reducing at most one checkpoint stride of weight",
		async () => {
			const run = await sealedRun(loop(8_600, "x".repeat(8)));
			const index = fs.readFileSync(run.indexPath);
			const replay = new ShellHistoryReplay(run.historyPath, run.indexPath);
			const length = replay.length;
			expect(length).toBeGreaterThan(100_000);
			expect(index.length).toBe(length * 32);
			// The cursors whose event crosses a multiple of the stride: where the replay takes its checkpoints.
			const checkpoints: number[] = [];
			for (let cursor = 1; cursor <= length; cursor++) {
				const before = Math.floor(weightBefore(index, cursor - 1) / CHECKPOINT_STRIDE);
				if (before !== Math.floor(weightBefore(index, cursor) / CHECKPOINT_STRIDE)) checkpoints.push(cursor);
			}
			// Control: the run spans several strides, so a seek reducing from event 0 would pass the bound below.
			expect(checkpoints.length).toBeGreaterThanOrEqual(4);
			let peakMiB: number | string = "UNKNOWN (no /proc/self/clear_refs)";
			let baseline = 0;
			try {
				baseline = resetPeak();
			} catch {
				baseline = -1;
			}
			let started = performance.now();
			replay.present(options(length));
			const fullMs = performance.now() - started;
			if (baseline >= 0) peakMiB = (peakKiB() - baseline) / 1024;
			const forward = replay.reduced;
			// Each target is a backward move from the one before, just short of a checkpoint: the most it reduces.
			const targets = [length - 1];
			for (const cursor of checkpoints.toReversed())
				if (cursor - 1 < length - 1 && cursor > 1) targets.push(cursor - 1);
			const seeks: { cursor: number; ms: number; reduced: number; weight: number }[] = [];
			for (const cursor of targets) {
				started = performance.now();
				const presented = JSON.parse(replay.present(options(cursor)));
				const ms = performance.now() - started;
				expect(presented.timeline.cursor).toBe(cursor);
				const reduced = replay.reduced;
				const weight = weightBefore(index, cursor) - weightBefore(index, cursor - reduced);
				seeks.push({ cursor, ms: Math.round(ms * 10) / 10, reduced, weight });
			}
			const worstMs = Math.max(...seeks.map(seek => seek.ms));
			const mostWeight = Math.max(...seeks.map(seek => seek.weight));
			console.log(
				JSON.stringify({
					length,
					checkpoints: checkpoints.length,
					fullMs: Math.round(fullMs * 10) / 10,
					forward,
					firstPresentPeakMiB: peakMiB,
					worstMs,
					mostWeight,
					seeks,
				}),
			);
			expect(worstMs).toBeLessThan(TICK_MS);
			expect(forward).toBe(length);
			expect(weightBefore(index, length)).toBeGreaterThan(2 * CHECKPOINT_STRIDE);
			expect(mostWeight).toBeLessThan(CHECKPOINT_STRIDE);
			// A seek from a checkpoint presents what a reduction from event 0 does.
			for (const cursor of [targets[1], targets[targets.length - 2], checkpoints[2], checkpoints[2] + 1]) {
				const fresh = new ShellHistoryReplay(run.historyPath, run.indexPath);
				expect(replay.present(options(cursor)), `at ${cursor}`).toBe(fresh.present(options(cursor)));
				fresh.close();
			}
			replay.close();
		},
		TIMEOUT_MS,
	);
});
