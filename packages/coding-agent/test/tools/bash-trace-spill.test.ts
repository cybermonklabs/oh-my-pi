/**
 * The native shell's trace journal keeps a run's newest 20,000 events. Given a trace artifact (`RunTraceHistory`), it
 * appends each event it evicts to that artifact before it drops it, with a 32-byte seek index record per event, and
 * `sealHistory()` completes the artifact into one `ShellTrace` whose history is the run's whole history from its
 * first event. `ShellHistoryReplay` replays that artifact through its index, one page at a time, with the same
 * presentation as `ShellVisualization` over the whole document; its output is the newest 2 MiB. Counts the journal
 * reports are decimal strings, so none rounds in a JavaScript number.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import type { ShellVizOptions } from "@oh-my-pi/pi-natives";
import { isShellTrace, type ShellTrace } from "@oh-my-pi/pi-wire";

// A namespace import, so a build without one of these classes fails only the rows that use it.
const { RunTrace, Shell, ShellVisualization } = natives;
const TIMEOUT_MS = 180_000;
/** The native journal's limit on the events it keeps (`HISTORY_EVENTS`). */
const JOURNAL_EVENTS = 20_000;
/** The newest output a replay presents (`HISTORY_OUTPUT_BYTES`). */
const OUTPUT_TAIL_BYTES = 2 * 1024 * 1024;
const FILLER = "x".repeat(240);
/** The loop below from the shell's current `i` up to line `end`. */
const linesTo = (end: number) =>
	`while [ $i -lt ${end} ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
/** A loop printing `lines` lines of 251 bytes, about a dozen journal events each. */
const loop = (lines: number) => `i=0; ${linesTo(lines)}`;
const loopOutput = (lines: number) =>
	Array.from({ length: lines }, (_, i) => `line-${String(i).padStart(4, "0")}-${FILLER}\n`).join("");
/** 2,500 lines: about 30,000 events, so the journal rolls. */
const LONG = 2_500;
/** 40 lines of 65,548 bytes: 2,621,920 bytes of output, past the 2 MiB a replay presents, in few events. */
const BLOCKS = 40;
const BLOCK = "y".repeat(65_536);
const blocks = `s=y; for k in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do s="$s$s"; done; i=0; while [ $i -lt ${BLOCKS} ]; do printf 'block-%04d-%s\\n' "$i" "$s"; i=$((i+1)); done`;
const blockLine = (i: number) => `block-${String(i).padStart(4, "0")}-${BLOCK}\n`;
const blocksOutput = Array.from({ length: BLOCKS }, (_, i) => blockLine(i)).join("");
/**
 * The long loop with one line of 65,537 bytes after its first 40 lines. The journal keeps that line as Output events
 * of up to 16 KiB each, far longer than any event of the loop (under 600 bytes).
 */
const SPIKE_AT = 40;
const SPIKE_LINE = `${"spike".padStart(65_536)}\n`;
const spiked = `${loop(SPIKE_AT)}; printf '%65536s\\n' spike; ${linesTo(LONG)}`;
const spikedOutput = loopOutput(SPIKE_AT) + SPIKE_LINE + loopOutput(LONG).slice(loopOutput(SPIKE_AT).length);
/**
 * Bytes one event of a script can differ by between two runs of it: only its clocks differ (`t_ns`, and a CmdEnd's
 * `dur_ns`), each a u64 of 1 to 20 digits.
 */
const CLOCK_DIGITS = 2 * 19;

type Drop = { limit: string; max: string; events: string; after?: string };
type Event = { kind: string; seq: number; t_ns: number; text?: string } & Record<string, unknown>;
type Snapshot = ShellTrace & { historySpilled?: string; historyDropped?: Drop[] };
/** A sealed artifact, parsed: its history is the run's events. */
type Sealed = Omit<Snapshot, "history"> & { history: Event[] };

let root: string;

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-spill-"));
});

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

interface Run {
	trace: natives.RunTrace;
	/** The live snapshot after the run, before any seal. */
	live: Snapshot;
	historyPath: string;
	indexPath: string;
}

let runs = 0;
/** Run `command` in a fresh shell with a trace whose journal spills to new files (or, with `maxBytes: null`, none). */
async function run(command: string, maxBytes?: number | null): Promise<Run> {
	const dir = path.join(root, `run-${runs++}`);
	fs.mkdirSync(dir);
	const historyPath = path.join(dir, "trace.json");
	const indexPath = path.join(dir, "trace.index");
	const trace =
		maxBytes === null
			? new RunTrace(command)
			: new RunTrace(command, { historyPath, indexPath, ...(maxBytes === undefined ? {} : { maxBytes }) });
	const result = await new Shell().run({ command, cwd: dir, trace }, () => {});
	expect(result.exitCode).toBe(0);
	return { trace, live: JSON.parse(trace.snapshot()) as Snapshot, historyPath, indexPath };
}

interface Record32 {
	offset: number;
	len: number;
	tNs: number;
	seq: number;
}

function records(indexPath: string): Record32[] {
	const bytes = fs.readFileSync(indexPath);
	expect(bytes.length % 32).toBe(0);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const out: Record32[] = [];
	for (let at = 0; at < bytes.length; at += 32) {
		const word = (index: number) => Number(view.getBigUint64(at + index * 8, true));
		out.push({ offset: word(0), len: word(1), tNs: word(2), seq: word(3) });
	}
	return out;
}

/** Each index record locates `history[i]` in the artifact and carries its `t_ns` and `seq`. */
function expectIndexed(historyPath: string, indexPath: string, history: readonly Event[]): Record32[] {
	const index = records(indexPath);
	expect(index.length).toBe(history.length);
	const bytes = fs.readFileSync(historyPath);
	index.forEach((record, i) => {
		const event = history[i];
		expect(JSON.parse(bytes.subarray(record.offset, record.offset + record.len).toString("utf8"))).toEqual(event);
		expect(record.tNs).toBe(event.t_ns);
		expect(record.seq).toBe(event.seq);
	});
	return index;
}

const outputText = (history: readonly Event[]) =>
	history
		.filter(event => event.kind === "Output")
		.map(event => event.text ?? "")
		.join("");

/** An event without its clocks (`t_ns`, and a CmdEnd's `dur_ns`), to compare two runs of one script. */
const untimed = (event: Event) => ({ ...event, t_ns: 0, ...("dur_ns" in event ? { dur_ns: 0 } : {}) });

const options = (cursor?: number, cursorSeq?: number): ShellVizOptions => ({
	view: "pseudo",
	layers: { color: true, inline: true, idioms: true, effects: true, unwrap: false },
	split: false,
	...(cursor === undefined ? {} : { cursor }),
	...(cursorSeq === undefined ? {} : { cursorSeq }),
	playing: false,
	speed: 1,
	expandedNodes: [],
});

describe("trace journal spill", () => {
	let long: Run;
	let sealedText: string;
	let sealed: Sealed;
	let count: string | null = null;
	let sealedOnce = false;

	beforeAll(async () => {
		long = await run(loop(LONG));
	}, TIMEOUT_MS);

	/** Seal the long run's artifact once (the first row that needs it does; a seal that threw is tried again). */
	function seal() {
		if (!sealedOnce) {
			count = long.trace.sealHistory();
			sealedText = fs.readFileSync(long.historyPath, "utf8");
			sealed = JSON.parse(sealedText);
			sealedOnce = true;
		}
	}

	it(
		"(a) appends every evicted event to the artifact, which seals into the whole history from line 0",
		() => {
			seal();
			expect(long.live.historyDropped).toBeUndefined();
			expect(long.live.historySpilled).toMatch(/^[1-9][0-9]*$/);
			const spilled = Number(long.live.historySpilled);
			const liveHistory = long.live.history as unknown as Event[];
			expect(long.live.historyTruncated).toBe(true);

			expect(count).toBe(String(spilled + liveHistory.length));
			expect(isShellTrace(sealed)).toBe(true);
			expect(Object.keys(sealed)[0]).toBe("history");
			expect(sealed.history.length).toBe(Number(count));
			expect(sealed.historySpilled).toBeUndefined();
			expect(sealed.historyDropped).toBeUndefined();
			expect(sealed.historyTruncated).toBeUndefined();
			expect(sealed.script).toBe(loop(LONG));
			expect(sealed.history.slice(spilled)).toEqual(liveHistory);
			const output = outputText(sealed.history);
			expect(output.startsWith("line-0000-")).toBe(true);
			expect(output).toBe(loopOutput(LONG));

			const index = expectIndexed(long.historyPath, long.indexPath, sealed.history);
			expect(index[0].offset).toBe('{"history":['.length);

			// Sealing again writes nothing and answers the same count.
			expect(long.trace.sealHistory()).toBe(count);
			expect(fs.readFileSync(long.historyPath, "utf8")).toBe(sealedText);
			expect(fs.readFileSync(long.indexPath).length).toBe(index.length * 32);
		},
		TIMEOUT_MS,
	);

	it(
		"(b) ShellHistoryReplay presents as ShellVisualization over the sealed document, forward and back",
		() => {
			seal();
			const replay = new natives.ShellHistoryReplay(long.historyPath, long.indexPath);
			const whole = new ShellVisualization(sealedText);
			const length = sealed.history.length;
			expect(replay.length).toBe(length);
			const header = JSON.parse(replay.header()) as Snapshot;
			expect(header.history).toBeUndefined();
			expect(header.script).toBe(loop(LONG));
			expect(header.seq).toBe(sealed.seq);

			// After a backward move (a fresh reduction) to an Output event, the forward move applies that event first.
			const out = sealed.history.findIndex((event, at) => at >= 9_000 && event.kind === "Output");
			expect(out).toBeGreaterThan(0);
			for (const cursor of [0, 1, 5_000, length - 1, length, 5_000, 1, length, out, out + 1, out + 40, length]) {
				const paged = replay.present(options(cursor));
				expect(paged).toBe(whole.present(options(cursor)));
				expect(JSON.parse(paged).timeline.length).toBe(length);
				expect(JSON.parse(paged).timeline.cursor).toBe(cursor);
			}
			expect(replay.present(options())).toBe(whole.present(options()));
			for (const at of [0, 7, 5_000, length - 1]) {
				const seq = sealed.history[at].seq;
				expect(replay.present(options(undefined, seq))).toBe(whole.present(options(undefined, seq)));
				expect(replay.countThroughSeq(seq)).toBe(sealed.history.filter(event => event.seq <= seq).length);
			}
			expect(replay.countThroughSeq(0)).toBe(sealed.history.filter(event => event.seq <= 0).length);
			for (const at of [0, 1, 4_999, length - 1]) {
				expect(replay.tNs(at)).toBe(sealed.history[at].t_ns);
				expect(replay.seq(at)).toBe(sealed.history[at].seq);
			}
			const advance = (cursor: number, ns: number) => {
				while (cursor < length && sealed.history[cursor].t_ns <= ns) cursor++;
				return cursor;
			};
			for (const [cursor, at] of [
				[0, 0],
				[0, 9_000],
				[100, 20_000],
				[0, length - 1],
			] as const) {
				const ns = sealed.history[at].t_ns;
				expect(replay.advance(cursor, ns)).toBe(advance(cursor, ns));
			}
			expect(() => replay.tNs(length)).toThrow();
			replay.close();
			expect(() => replay.present(options(0))).toThrow();
			expect(() => new natives.ShellHistoryReplay(long.indexPath, long.indexPath)).toThrow();
		},
		TIMEOUT_MS,
	);

	it(
		"(c) a replay of more than 2 MiB of output presents its newest 2 MiB exactly",
		async () => {
			const big = await run(blocks);
			expect(big.trace.sealHistory()).toMatch(/^[1-9][0-9]*$/);
			const text = fs.readFileSync(big.historyPath, "utf8");
			const document = JSON.parse(text) as Sealed;
			expect(outputText(document.history)).toBe(blocksOutput);
			const replay = new natives.ShellHistoryReplay(big.historyPath, big.indexPath);
			const whole = new ShellVisualization(text);
			const length = replay.length;
			const end = JSON.parse(replay.present(options(length)));
			expect(end.output.length).toBe(OUTPUT_TAIL_BYTES);
			expect(end.output).toBe(blocksOutput.slice(-OUTPUT_TAIL_BYTES));
			expect(replay.present(options(length))).toBe(whole.present(options(length)));
			const middle = Math.floor(length * 0.8);
			const applied = outputText(document.history.slice(0, middle));
			expect(JSON.parse(replay.present(options(middle))).output).toBe(applied.slice(-OUTPUT_TAIL_BYTES));
			replay.close();
		},
		TIMEOUT_MS,
	);

	it(
		"(d) past maxBytes the artifact and its index hold the run's head, then the newest events that fit, and count the gap exactly",
		async () => {
			// The same script's whole run, from an uncapped artifact.
			const whole = await run(spiked);
			expect(whole.trace.sealHistory()).toMatch(/^[1-9][0-9]*$/);
			const full = JSON.parse(fs.readFileSync(whole.historyPath, "utf8")) as Sealed;
			const uncapped = expectIndexed(whole.historyPath, whole.indexPath, full.history);
			expect(outputText(full.history)).toBe(spikedOutput);
			// The head (the events the journal spills while the run goes, after the 12-byte prefix, each with the comma
			// before it and its 32-byte record) may take half of maxBytes. That half leaves `room` bytes after the events
			// before the spike's first Output event: the artifact refuses that event, with room left for the loop's events
			// after it, and must take none of them. The other half holds the trailer and the newest retained events that
			// fit. Two runs' clocks move the head's size by a few hundred bytes at most, far less than either margin.
			const room = 4_096;
			const refused = uncapped.findIndex(record => record.len > 2 * room);
			expect(refused).toBeGreaterThan(0);
			expect(full.history[refused].kind).toBe("Output");
			expect(outputText(full.history.slice(0, refused))).toBe(loopOutput(SPIKE_AT));
			const headBytes =
				'{"history":['.length + uncapped.slice(0, refused).reduce((sum, record) => sum + record.len + 1 + 32, -1);
			const maxBytes = 2 * (headBytes + room);
			const half = Math.floor(maxBytes / 2);
			const capped = await run(spiked, maxBytes);
			const refusals = capped.live.historyDropped;
			expect(refusals?.length).toBe(1);
			const [refusal] = refusals ?? [];
			expect(refusal.limit).toBe("artifactBytes");
			expect(refusal.max).toBe(String(maxBytes));
			const spilled = Number(capped.live.historySpilled);
			expect(spilled).toBeGreaterThan(0);
			expect(refusal.after).toBe(String(spilled));
			const retained = capped.live.history as unknown as Event[];
			// While the run goes, every event of it is in the head, among the refusals, or retained.
			expect(refusal.events).toBe(String(full.history.length - spilled - retained.length));

			const count = capped.trace.sealHistory();
			// The snapshot after the seal is the sealed state: its history is the tail the artifact ends with.
			const state = JSON.parse(capped.trace.snapshot()) as Snapshot;
			const tail = state.history as unknown as Event[];
			// The seal keeps the newest retained events that fit in the rest of the cap, and leaves out the others.
			expect(tail.length).toBeGreaterThan(0);
			expect(tail.length).toBeLessThan(retained.length);
			expect(tail).toEqual(retained.slice(-tail.length));
			expect(count).toBe(String(spilled + tail.length));
			// Every event of the run is in exactly one place: the head, the gap (counted once, as a decimal string, after
			// the head's events), or the tail.
			const gap = full.history.length - spilled - tail.length;
			const drop = {
				limit: "artifactBytes" as const,
				max: String(maxBytes),
				events: String(gap),
				after: String(spilled),
			};
			expect(state.historyDropped).toEqual([drop]);
			expect(state.historySpilled).toBe(String(spilled));
			const text = fs.readFileSync(capped.historyPath, "utf8");
			const document = JSON.parse(text) as Sealed;
			expect(isShellTrace(document)).toBe(true);
			expect(document.historyDropped).toEqual([drop]);
			expect(document.historyTruncated).toBe(true);
			expect(document.seq).toBe(state.seq);
			// The artifact and its index, trailer included, stay within maxBytes.
			expect(fs.statSync(capped.historyPath).size + fs.statSync(capped.indexPath).size).toBeLessThanOrEqual(
				maxBytes,
			);
			const index = expectIndexed(capped.historyPath, capped.indexPath, document.history);
			// The artifact took the run's events before the spike's first Output event, within the half...
			expect(document.history.slice(0, refused).map(untimed)).toEqual(full.history.slice(0, refused).map(untimed));
			const before = index[refused - 1];
			const headBefore = before.offset + before.len + 32 * refused;
			expect(headBefore).toBeLessThanOrEqual(half);
			// ...and refused that event, whatever its clocks...
			expect(headBefore + uncapped[refused].len - CLOCK_DIGITS + 33).toBeGreaterThan(half);
			// ...though a later event it was offered (the journal evicted it while the run went), the printf's CmdEnd,
			// would have fit, whatever its clocks...
			const later = full.history.findIndex((event, at) => at > refused && event.kind === "CmdEnd");
			expect(later).toBeLessThan(full.history.length - retained.length);
			expect(headBefore + uncapped[later].len + CLOCK_DIGITS + 33).toBeLessThanOrEqual(half);
			console.log(
				`SPILL-D ${JSON.stringify({ maxBytes, half, refused, spilled, headBefore, roomLeft: half - headBefore, refusedEvent: uncapped[refused].len, laterEvent: uncapped[later].len, tail: tail.length, gap })}`,
			);
			// ...and its head took none after it: once the artifact refuses an event, its head takes none after it.
			expect(spilled).toBe(refused);

			// The history is the run's first `spilled` events, then its last `tail.length`: the same script's whole run
			// (`full`), clocks aside, without the gap's events.
			expect(document.history.length).toBe(spilled + tail.length);
			const head = document.history.slice(0, spilled);
			expect(document.history.slice(spilled)).toEqual(tail);
			expect(head.map(untimed)).toEqual(full.history.slice(0, spilled).map(untimed));
			expect(tail.map(untimed)).toEqual(full.history.slice(spilled + gap).map(untimed));
			expect(outputText(head)).toMatch(/^line-0000-/);
			const missing = outputText(full.history.slice(spilled, spilled + gap));
			expect(missing.startsWith(SPIKE_LINE)).toBe(true);
			expect(outputText(head) + missing + outputText(tail)).toBe(spikedOutput);

			const last = index[spilled - 1];
			// The gap leaves no bytes: the tail's first event follows the head's last after one comma.
			expect(index[spilled].offset).toBe(last.offset + last.len + 1);
			const replay = new natives.ShellHistoryReplay(capped.historyPath, capped.indexPath);
			expect(replay.length).toBe(spilled + tail.length);
			expect(replay.present(options(replay.length))).toBe(
				new ShellVisualization(text).present(options(replay.length)),
			);
			replay.close();
		},
		TIMEOUT_MS,
	);

	it(
		"(e) with no artifact the journal drops and counts as before, as decimal strings",
		async () => {
			seal();
			const bare = await run(loop(LONG), null);
			expect(bare.live.historySpilled).toBeUndefined();
			expect(bare.live.history?.length).toBe(JOURNAL_EVENTS);
			expect(bare.live.historyDropped).toEqual([
				{ limit: "events", max: "20000", events: String(sealed.history.length - JOURNAL_EVENTS) },
			]);
			expect(bare.live.historyTruncated).toBe(true);
			expect(bare.trace.sealHistory()).toBeNull();
			expect(fs.existsSync(bare.historyPath)).toBe(false);
		},
		TIMEOUT_MS,
	);

	it("(f) dropped counts survive a JSON round trip exactly, past 2^53 too", () => {
		const trace: Snapshot = {
			...(JSON.parse(long.trace.snapshot()) as Snapshot),
			historyDropped: [{ limit: "events", max: "20000", events: "18446744073709551615" }],
		};
		const text = JSON.stringify(trace);
		expect((JSON.parse(text) as Snapshot).historyDropped).toEqual([
			{ limit: "events", max: "20000", events: "18446744073709551615" },
		]);
		const native = JSON.parse(long.trace.snapshot()) as Snapshot;
		expect(typeof native.historySpilled).toBe("string");
		expect(JSON.parse(JSON.stringify(native)).historySpilled).toBe(native.historySpilled);
		// The native reader takes the strings, and the legacy numbers, and nothing past u64.
		expect(() => new ShellVisualization(text).present(options(0))).not.toThrow();
		const legacy = { ...trace, historyDropped: [{ limit: "events", max: 20_000, events: 13 }] };
		expect(() => new ShellVisualization(JSON.stringify(legacy))).not.toThrow();
		for (const events of ["18446744073709551616", "01", "-1", "1.5", ""]) {
			const bad = { ...trace, historyDropped: [{ limit: "events", max: "20000", events }] };
			expect(() => new ShellVisualization(JSON.stringify(bad))).toThrow();
		}
	});
});
