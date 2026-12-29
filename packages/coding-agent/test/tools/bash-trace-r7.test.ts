/**
 * A bash run's trace artifact, round 7:
 * - the cap is a real maximum: when the newest event does not fit after the head and the trailer, the seal cuts the
 *   head's end back, so only a trailer and newest event that alone exceed the cap pass it;
 * - the trace keeps at most 8 MiB of compiled units and counts the rest (`unitsDropped`, named by the replay notice),
 *   finds the unit an announcement merges into without a scan, and never writes a trailer a reader refuses;
 * - a settled preview counts its caps on units and history in UTF-8 bytes, so a Unicode run's preview stays within them;
 * - the trailer's `indexDigest` checks every field of the index: any changed index byte makes the constructor throw and
 *   `open()` rebuild the index from the artifact, so a damaged index never changes the replay;
 * - the indexed reader refuses a second `history` in the trailer, reading little, and `open()` refuses it where the
 *   constructor does instead of streaming the whole artifact to refuse the same field;
 * - checkpoints are spaced by the weight of event JSON, and `open()` takes them all off the JS thread, so no seek on a
 *   large artifact (a first seek to the end included) runs longer than one 80 ms tick on the JS thread; the card waits
 *   for that prepared copy instead of reducing a whole history on the render thread;
 * - a short traced Bash takes no artifact id and removes no file, and a run stopped before its first spill leaves no
 *   trace file its result does not name;
 * - a live trace whose journal saved its events (no loss) is not "trimmed";
 * - a seal error that already names its file is not prefixed again.
 *
 * Round 8: every byte a kept unit records after the trace kept it counts against the 8 MiB of units, a unit whose
 * growth would pass the bound is cut (no `at`, `source` or nodes, and counted in `unitsDropped`), and one process that
 * drops a million more units holds no memory for them.
 */
import { afterAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { toolErrorDetails } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	boundSettledTrace,
	SETTLED_TRACE_HISTORY_BYTES,
	SETTLED_TRACE_UNIT_BYTES,
	settleRunTrace,
} from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { RunTrace, Shell, ShellHistoryReplay, ShellVisualization, type ShellVizOptions } from "@oh-my-pi/pi-natives";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as wire from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";

const TIMEOUT_MS = 900_000;
const MiB = 1024 * 1024;
const STEP = 32;
const TICK_MS = 80;
const PREFIX = '{"history":[';
const root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-r7-"));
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
const evals = (n: number) => `i=0; while [ $i -lt ${n} ]; do eval "v_$i=$i"; i=$((i+1)); done`;

interface Sealed {
	dir: string;
	historyPath: string;
	indexPath: string;
	live: string;
	events: number;
	runMs: number;
}

let runs = 0;
async function seal(command: string, maxBytes = 0): Promise<Sealed> {
	const dir = path.join(root, `run-${runs++}`);
	fs.mkdirSync(dir);
	const historyPath = path.join(dir, "trace.json");
	const indexPath = path.join(dir, "trace.index");
	const started = performance.now();
	const trace = new RunTrace(command, { historyPath, indexPath, maxBytes });
	const result = await new Shell().run({ command, cwd: dir, trace }, () => {});
	const runMs = Math.round(performance.now() - started);
	expect(result.exitCode).toBe(0);
	const live = trace.snapshot();
	const events = Number(trace.sealHistory());
	return { dir, historyPath, indexPath, live, events, runMs };
}

function combined(run: Sealed): number {
	return fs.statSync(run.historyPath).size + fs.statSync(run.indexPath).size;
}

/** The trailer (the trace without `history`) and the newest event's length, read through the index. */
function trailerOf(run: Sealed): { header: wire.ShellTrace; trailer: number; newest: number } {
	const index = fs.readFileSync(run.indexPath);
	const last = index.length - STEP;
	const newest = Number(index.readBigUInt64LE(last + 8));
	const end = Number(index.readBigUInt64LE(last)) + newest;
	const trailer = fs.statSync(run.historyPath).size - end;
	const replay = new ShellHistoryReplay(run.historyPath, run.indexPath);
	try {
		return { header: JSON.parse(replay.header()) as wire.ShellTrace, trailer, newest };
	} finally {
		replay.close();
	}
}

function artifactDrop(header: wire.ShellTrace): wire.ShellTraceHistoryDrop | undefined {
	return header.historyDropped?.find(drop => drop.limit === "artifactBytes");
}

/** Every (seq, tNs) of a replay, then closes it. */
function clocks(replay: ShellHistoryReplay): [number, number][] {
	try {
		return Array.from({ length: replay.length }, (_, i) => [replay.seq(i), replay.tNs(i)]);
	} finally {
		replay.close();
	}
}

function counter(file: string, label: string): number {
	const match = fs.readFileSync(`/proc/self/${file}`, "utf8").match(new RegExp(`^${label}:\\s+(\\d+)`, "m"));
	if (!match) throw new Error(`UNKNOWN: the ${label} counter is unavailable`);
	return Number(match[1]);
}

async function opens(run: Sealed): Promise<{ sync: string; open: string }> {
	let sync = "";
	try {
		new ShellHistoryReplay(run.historyPath, run.indexPath).close();
	} catch (error) {
		sync = error instanceof Error ? error.message : String(error);
	}
	const open = await ShellHistoryReplay.open(run.historyPath, run.indexPath).then(
		replay => {
			replay.close();
			return "";
		},
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	return { sync: sync.slice(0, 300), open: open.slice(0, 300) };
}

describe("round 7: the cap is a real maximum", () => {
	it(
		"a 64 KiB cap with a 20 KiB script: the head's end is cut so the artifact and its index fit",
		async () => {
			const cap = 64 * 1024;
			const control = await seal(loop(3_000), cap);
			// A 20 KiB argument (a comment would not be in the trailer): its unit and syntax make a trailer of about 51 KiB.
			const large = await seal(`: '${"z".repeat(20 * 1024)}'; ${loop(3_000)}`, cap);
			const { header, trailer, newest } = trailerOf(large);
			const minimum = PREFIX.length + trailer + newest + STEP;
			console.log(JSON.stringify({ cap, control: combined(control), large: combined(large), trailer, minimum }));
			expect(minimum, "the trailer and the newest event fit: the exception does not apply").toBeLessThanOrEqual(cap);
			expect(trailer, "the trailer takes more than half the cap, so the whole head cannot stay").toBeGreaterThan(
				cap / 2,
			);
			expect(combined(control)).toBeLessThanOrEqual(cap);
			expect(combined(large)).toBeLessThanOrEqual(cap);
			expect(Number(artifactDrop(header)?.events ?? 0)).toBeGreaterThan(0);
		},
		TIMEOUT_MS,
	);

	it(
		"a 512 KiB cap keeps a head (after > 0) and holds the cap when the trailer and newest event fit without it",
		async () => {
			const cap = 512 * 1024;
			const run = await seal(`${loop(3_000)}\n# ${"z".repeat(220_000)}`, cap);
			const { header, trailer, newest } = trailerOf(run);
			const minimum = PREFIX.length + trailer + newest + STEP;
			const drop = artifactDrop(header);
			// The head, the gap and the tail add up to the run: the first events replay from seq 1, the gap counts the rest.
			const replay = new ShellHistoryReplay(run.historyPath, run.indexPath);
			const after = Number(drop?.after ?? 0);
			const firstSeq = replay.seq(0);
			const beforeGap = after > 0 ? replay.seq(after - 1) : 0;
			const afterGap = replay.seq(after);
			replay.close();
			console.log(
				JSON.stringify({ cap, combined: combined(run), trailer, minimum, drop, firstSeq, beforeGap, afterGap }),
			);
			expect(minimum).toBeLessThanOrEqual(cap);
			expect(after).toBeGreaterThan(0);
			expect(firstSeq).toBe(1);
			expect(afterGap).toBeGreaterThan(beforeGap);
			expect(combined(run)).toBeLessThanOrEqual(cap);
		},
		TIMEOUT_MS,
	);

	it(
		"the default 16 MiB cap holds for a 20,000-eval loop, and a 1-byte cap keeps the trailer and newest event",
		async () => {
			const run = await seal(evals(20_000), 16 * MiB);
			const tiny = await seal("printf 'one\\n'; printf 'two\\n'", 1);
			const { header } = trailerOf(tiny);
			console.log(JSON.stringify({ combined: combined(run), tiny: combined(tiny), tinyDrop: artifactDrop(header) }));
			expect(combined(run)).toBeLessThanOrEqual(16 * MiB);
			expect(await opens(run)).toEqual({ sync: "", open: "" });
			expect(fs.statSync(tiny.indexPath).size).toBe(STEP);
			expect(artifactDrop(header)?.after).toBe("0");
		},
		TIMEOUT_MS,
	);
});

describe("round 7: compiled units are bounded and counted", () => {
	it(
		"traced time scales like untraced from 20,000 to 60,000 evals, and 250,000 evals run and open",
		async () => {
			const times: Record<string, number> = {};
			for (const n of [20_000, 60_000]) {
				const started = performance.now();
				expect((await new Shell().run({ command: evals(n), cwd: root }, () => {})).exitCode).toBe(0);
				times[`untraced-${n}`] = Math.round(performance.now() - started);
			}
			const t20 = await seal(evals(20_000));
			const t60 = await seal(evals(60_000));
			const t250 = await seal(evals(250_000));
			times["traced-20000"] = t20.runMs;
			times["traced-60000"] = t60.runMs;
			times["traced-250000"] = t250.runMs;
			const traced = t60.runMs / Math.max(1, t20.runMs);
			const untraced = times["untraced-60000"] / Math.max(1, times["untraced-20000"]);
			const live = JSON.parse(t250.live) as wire.ShellTrace;
			console.log(
				`UNIT-TIMES ${JSON.stringify({ times, traced, untraced, liveBytes: t250.live.length, unitsDropped: live.unitsDropped })}`,
			);
			expect(traced).toBeLessThan(6);
			expect(t250.live.length).toBeLessThan(24 * MiB);
			expect(BigInt(live.unitsDropped ?? 0)).toBeGreaterThan(0n);
			expect(await opens(t250)).toEqual({ sync: "", open: "" });
		},
		TIMEOUT_MS,
	);

	it(
		"130,000 evals open uncapped and under the default cap; 2,000 evals keep every unit; the notice names the drop",
		async () => {
			const small = await seal(evals(2_000));
			const large = await seal(evals(130_000));
			const capped = await seal(evals(130_000), 16 * MiB);
			const smallLive = JSON.parse(small.live) as wire.ShellTrace;
			const largeLive = JSON.parse(large.live) as wire.ShellTrace;
			const notice = wire.shellTraceReplayNotice(largeLive, { fromStart: true });
			console.log(
				JSON.stringify({
					small: { units: smallLive.units.length, dropped: smallLive.unitsDropped },
					large: { units: largeLive.units.length, dropped: largeLive.unitsDropped, bytes: large.live.length },
					cappedBytes: combined(capped),
					notice,
				}),
			);
			expect(smallLive.unitsDropped).toBeUndefined();
			expect(await opens(small)).toEqual({ sync: "", open: "" });
			expect(await opens(large)).toEqual({ sync: "", open: "" });
			expect(await opens(capped)).toEqual({ sync: "", open: "" });
			expect(combined(capped)).toBeLessThanOrEqual(16 * MiB);
			expect(BigInt(largeLive.unitsDropped ?? 0)).toBeGreaterThan(0n);
			expect(notice).toContain(`${BigInt(largeLive.unitsDropped ?? 0).toLocaleString("en-US")} compiled units`);
		},
		TIMEOUT_MS,
	);

	it(
		"the live snapshot grows by less than 1 MiB from 20,000 to 60,000 evals; a settled preview bounds its units",
		async () => {
			const e20 = await seal(evals(20_000));
			const e60 = await seal(evals(60_000));
			const live = JSON.parse(e60.live) as wire.ShellTrace;
			const preview = boundSettledTrace(live);
			const previewUnits = JSON.stringify(preview.units).length;
			console.log(
				JSON.stringify({
					live: [e20.live.length, e60.live.length],
					previewUnits,
					previewDropped: preview.unitsDropped,
				}),
			);
			expect(e60.live.length - e20.live.length).toBeLessThan(MiB);
			expect(previewUnits).toBeLessThanOrEqual(SETTLED_TRACE_UNIT_BYTES);
			expect(BigInt(preview.unitsDropped ?? 0)).toBeGreaterThan(BigInt(live.unitsDropped ?? 0));
			// The preview still presents.
			expect(() => new ShellVisualization(JSON.stringify(preview)).present(options())).not.toThrow();
		},
		TIMEOUT_MS,
	);

	it(
		"a settled preview counts UTF-8 bytes: a Unicode run keeps units and history within their caps; an ASCII run's cut does not move",
		async () => {
			const utf8 = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
			// 1,200 evals of 480 characters, each followed by a printed line of 80: about twice the unit cap, and history
			// entries that carry the characters. "a" is one byte of UTF-8 and one unit of a JavaScript string; "猫" is three
			// bytes and one unit. The ASCII run first: its bytes and string units agree, so it is cut where it always was.
			for (const [label, char] of [
				["ascii", "a"],
				["unicode", "猫"],
			] as const) {
				const run = await seal(
					`i=0; while [ $i -lt 1200 ]; do eval ": ${char.repeat(480)}$i"; printf '%s\\n' '${char.repeat(80)}'; i=$((i+1)); done`,
				);
				const live = JSON.parse(run.live) as wire.ShellTrace;
				const liveHistory = live.history ?? [];
				const preview = boundSettledTrace(live);
				const history = preview.history ?? [];
				const units = preview.units.length;
				const entries = history.length;
				const unitBytes = utf8(preview.units);
				const historyBytes = history.reduce((sum, entry) => sum + utf8(entry), 0);
				console.log(
					`UTF8-PREVIEW ${label} ${JSON.stringify({ units, of: live.units.length, unitBytes, unitCodeUnits: JSON.stringify(preview.units).length, entries, historyBytes, historyCodeUnits: history.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0) })}`,
				);
				// The first units and the newest entries, each whole: the preview cuts no string, so no character.
				expect(units).toBeLessThan(live.units.length);
				expect(entries).toBeLessThan(liveHistory.length);
				expect(preview.units).toEqual(live.units.slice(0, units));
				expect(history).toEqual(liveHistory.slice(liveHistory.length - entries));
				// Within each cap in UTF-8 bytes...
				expect(unitBytes).toBeLessThanOrEqual(SETTLED_TRACE_UNIT_BYTES);
				expect(historyBytes).toBeLessThanOrEqual(SETTLED_TRACE_HISTORY_BYTES);
				// ...and as much as fits: one unit or entry more would pass it.
				expect(utf8(live.units.slice(0, units + 1))).toBeGreaterThan(SETTLED_TRACE_UNIT_BYTES);
				expect(historyBytes + utf8(liveHistory[liveHistory.length - entries - 1])).toBeGreaterThan(
					SETTLED_TRACE_HISTORY_BYTES,
				);
				if (char === "a") {
					// Every byte count of the ASCII run is its string length, so counting either cuts it in the same place.
					expect(utf8(live.units)).toBe(JSON.stringify(live.units).length);
					expect(utf8(liveHistory)).toBe(JSON.stringify(liveHistory).length);
				} else {
					// Counted in string units, the Unicode run would keep at least one unit and one entry more.
					expect(JSON.stringify(live.units.slice(0, units + 1)).length).toBeLessThanOrEqual(
						SETTLED_TRACE_UNIT_BYTES,
					);
					expect(
						history.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0) +
							JSON.stringify(liveHistory[liveHistory.length - entries - 1]).length,
					).toBeLessThanOrEqual(SETTLED_TRACE_HISTORY_BYTES);
				}
			}
		},
		TIMEOUT_MS,
	);
});

/** The native trace's bound on the JSON of its units (`UNITS_BYTES`). */
const UNIT_BYTES = 8 * MiB;

/** What a native trace snapshot holds of its units. */
interface UnitSummary {
	units: number;
	/** The units' JSON, unit by unit, as the native trace measures it against {@link UNIT_BYTES}. */
	bytes: number;
	dropped?: string;
	/** Units cut at the bound: neither `at` nor `source`, or marked `cut`. */
	cut: number;
	/** Cut units that still hold nodes (none should). */
	cutWhole: number;
	/** Cut units that say they were cut. */
	cutMarked: number;
	/** The most runs of a node of the script's own unit (`at` 0). */
	scriptRuns: number;
}

/** The unit frames a presentation draws as dropped at the trace's limit, or the error presenting it threw. */
function droppedFrames(present: () => string): { error: string; dropped: number } {
	let json: string;
	try {
		json = present();
	} catch (error) {
		return { error: (error instanceof Error ? error.message : String(error)).slice(0, 300), dropped: 0 };
	}
	const presentation = JSON.parse(json) as wire.ShellVizPresentation;
	const dropped = presentation.rows.filter(row =>
		row.segments.some(segment => segment.text.includes("dropped at the trace's limit on unit bytes")),
	).length;
	return { error: "", dropped };
}

function unitsOf(live: string): UnitSummary {
	const trace: unknown = JSON.parse(live);
	if (!wire.isShellTrace(trace)) throw new Error("the native trace is not a valid trace");
	// A unit the trace cut keeps neither `at` nor `source`; one built after this round also says it was cut.
	const cut = trace.units.filter(unit => unit.cut === true || (unit.at === undefined && unit.source === undefined));
	const script = trace.units.find(unit => unit.at === 0);
	return {
		units: trace.units.length,
		bytes: trace.units.reduce((total, unit) => total + Buffer.byteLength(JSON.stringify(unit)), 0),
		dropped: trace.unitsDropped,
		cut: cut.length,
		cutWhole: cut.filter(unit => unit.nodes.length > 0).length,
		cutMarked: cut.filter(unit => unit.cut === true).length,
		scriptRuns: Math.max(0, ...(script?.nodes ?? []).map(node => node.runs ?? 0)),
	};
}

/** The units of a trace of `n` evals of distinct strings, the shape the native trace kept 10,381,082 bytes for at 520,000. */
async function evalUnits(n: number): Promise<UnitSummary> {
	const command = `i=0; while [ $i -lt ${n} ]; do eval ": $i"; i=$((i+1)); done`;
	const trace = new RunTrace(command);
	expect((await new Shell().run({ command, cwd: root, trace }, () => {})).exitCode).toBe(0);
	return unitsOf(trace.snapshot());
}

describe("round 8: every unit byte counts, and dropped units hold no heap each", () => {
	it(
		"what kept units record after admission counts: 520,000 evals stay within 8 MiB with the script's unit whole; 2,000 evals keep every unit",
		async () => {
			const small = await evalUnits(2_000);
			const large = await evalUnits(520_000);
			console.log(`R8-UNIT-BYTES ${JSON.stringify({ cap: UNIT_BYTES, small, large })}`);
			// Control: units that all fit are all kept whole, and none is counted.
			expect([small.units, small.cut, small.dropped, small.scriptRuns]).toEqual([2_001, 0, undefined, 2_001]);
			expect(small.bytes).toBeLessThan(UNIT_BYTES);
			expect(large.bytes).toBeLessThanOrEqual(UNIT_BYTES);
			expect(BigInt(large.dropped ?? 0)).toBeGreaterThan(460_000n);
			// The growth room keeps the script's own unit observed to the end: its test ran 520,001 times.
			expect(large.scriptRuns).toBe(520_001);
		},
		TIMEOUT_MS,
	);

	it(
		"kept units that grow past 8 MiB are cut: no source or nodes, counted, and drawn as dropped at the limit",
		async () => {
			// 20,000 evals fill the bound; then the same 20,000 strings run again with a 256-byte argument each, so the
			// units the trace kept grow by about 3.8 MB after it kept them.
			const command = `v=; i=0; while [ $i -lt 20000 ]; do eval ": \\$v $i"; i=$((i+1)); done; v=x; for k in 1 2 3 4 5 6 7 8; do v=$v$v; done; i=0; while [ $i -lt 20000 ]; do eval ": \\$v $i"; i=$((i+1)); done`;
			const run = await seal(command);
			const units = unitsOf(run.live);
			// The units the replay of the sealed artifact draws: the artifact's own trailer, read as text so a trace the
			// reader refuses is still counted here.
			const trailerUnits = unitsOf(fs.readFileSync(run.historyPath, "utf8"));
			const live = droppedFrames(() => new ShellVisualization(run.live).present(options()));
			const replayed = droppedFrames(() => {
				const replay = new ShellHistoryReplay(run.historyPath, run.indexPath);
				try {
					return replay.present(options(replay.length));
				} finally {
					replay.close();
				}
			});
			console.log(`R8-UNIT-CUT ${JSON.stringify({ units, trailerUnits, live, replayed })}`);
			expect(units.bytes).toBeLessThanOrEqual(UNIT_BYTES);
			expect(units.cut).toBeGreaterThan(0);
			expect(units.cutWhole).toBe(0);
			// Each unit announced once is kept, cut or dropped; a unit the shell announces again after it forgot it counts
			// again, so the count is at least the units the trace did not keep.
			expect(BigInt(units.dropped ?? 0)).toBeGreaterThanOrEqual(BigInt(20_001 - units.units + units.cut));
			// A cut unit is drawn as dropped at the limit, one frame each, never as a unit with no code: live, and in the
			// replay of the sealed artifact.
			expect(live).toEqual({ error: "", dropped: units.cut });
			expect(trailerUnits.cut).toBeGreaterThan(0);
			expect(replayed).toEqual({ error: "", dropped: trailerUnits.cut });
			expect(units.cutMarked).toBe(units.cut);
			expect(await opens(run)).toEqual({ sync: "", open: "" });
		},
		TIMEOUT_MS,
	);

	it(
		"one process dropping 1,000,000 more units past the unit cache holds no heap for them (child processes; untraced runs measure the shell)",
		async () => {
			const probe = path.join(import.meta.dir, "../fixtures/bash-trace-unit-rss.ts");
			const measure = async (evals: number, mode: "traced" | "untraced") => {
				const child = Bun.spawn([process.execPath, probe, String(evals), mode], { stdout: "pipe", stderr: "pipe" });
				const [out, err, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				if (code !== 0) throw new Error(`the probe exited ${code}: ${err.slice(0, 2000)}`);
				const row = JSON.parse(out) as { exitCode: number; grownKiB: number; units?: number; dropped?: string };
				expect(row.exitCode).toBe(0);
				// The heap the native shell and trace allocate from, in use (allocated and not freed), as malloc_stats
				// prints it: an allocator's unused arena, which resident memory also holds, is not in it.
				const marks = new Map(
					Array.from(err.matchAll(/@@MARK (\w+)\n([\s\S]*?)@@END \1/g), match => [match[1], match[2]]),
				);
				const inUse = (label: string) => {
					const total = marks.get(label)?.split("Total (incl. mmap):")[1] ?? "";
					const bytes = total.match(/in use bytes\s*=\s*(\d+)/);
					if (!bytes) throw new Error(`UNKNOWN: the probe printed no heap total for ${label}`);
					return Number(bytes[1]);
				};
				return { ...row, heapGrown: inUse("after") - inUse("before") };
			};
			// The shell's compiled-unit cache (32 MiB of unit weight) fills over the first few hundred thousand evals, in
			// both modes and faster traced (a traced unit also holds its syntax, which the weight does not count): between
			// 100,000 and 400,000 evals a traced run grows 82 bytes per eval more than an untraced one. Past the fill,
			// what a traced run gains per eval over an untraced one is what each dropped unit holds, so the window starts
			// at 1,100,000 evals.
			const few = 1_100_000;
			const many = 2_100_000;
			// One at a time, so no run competes with another for memory.
			const tracedFew = await measure(few, "traced");
			const tracedMany = await measure(many, "traced");
			const untracedFew = await measure(few, "untraced");
			const untracedMany = await measure(many, "untraced");
			const untracedBytesPerEval = (untracedMany.heapGrown - untracedFew.heapGrown) / (many - few);
			const perDroppedUnit = (field: "grownKiB" | "heapGrown", scale: number) =>
				((tracedMany[field] - tracedFew[field] - (untracedMany[field] - untracedFew[field])) * scale) /
				(many - few);
			const heapBytesPerDroppedUnit = perDroppedUnit("heapGrown", 1);
			const rssBytesPerDroppedUnit = perDroppedUnit("grownKiB", 1024);
			console.log(
				`R8-UNIT-INDEX ${JSON.stringify({ tracedFew, tracedMany, untracedFew, untracedMany, untracedBytesPerEval, heapBytesPerDroppedUnit, rssBytesPerDroppedUnit })}`,
			);
			// Both traced runs filled the bound; the larger dropped a million more units.
			const moreDropped = Number(BigInt(tracedMany.dropped ?? 0) - BigInt(tracedFew.dropped ?? 0));
			expect(moreDropped).toBeGreaterThan(990_000);
			expect(moreDropped).toBeLessThan(1_010_000);
			// Control: the probe sees the memory a held trace takes (its kept units and journal) over an untraced run.
			expect(tracedFew.heapGrown - untracedFew.heapGrown).toBeGreaterThan(8 * 1024 * 1024);
			// Precondition: the window starts after the unit cache filled, so the shell alone no longer grows per eval.
			// Between 100,000 and 400,000 evals it grows 38.8 bytes per eval; four runs of this window read -2.9 to 0.7,
			// this instrument's noise between two processes (a few MB over a million evals).
			expect(Math.abs(untracedBytesPerEval)).toBeLessThan(8);
			// A `by_id` key per dropped unit takes at least 45 bytes of heap: a 40-byte key (an `Option<u32>` segment
			// and a 32-byte `UnitId`), a 4-byte value and a control byte; about 51 in a table at most seven-eighths
			// full, and 94 to 101 measured here (a table that doubles is about half empty just after it grows). The
			// bounded form keeps no key: three runs of this window read -0.4, -0.07 and 7.6 bytes, the noise above. The
			// bound is half the cheapest a key can be: about three times that noise, and four times below any per-key
			// form measured.
			expect(heapBytesPerDroppedUnit).toBeLessThan(22);
		},
		TIMEOUT_MS,
	);
});

describe("round 7: a damaged index never changes the replay", () => {
	it(
		"each changed index byte is refused by the constructor and rebuilt by open(), which replays as the intact one",
		async () => {
			const sample = await seal("printf 'first\\n'; printf 'second\\n'");
			const bytes = fs.readFileSync(sample.indexPath);
			const output = path.join(sample.dir, "bad-index");
			const baseline = clocks(new ShellHistoryReplay(sample.historyPath, sample.indexPath));
			expect(baseline.length).toBeGreaterThan(3);
			const names = ["offset", "length", "t_ns", "seq"];
			const missed: Record<string, number> = {};
			const accepted: Record<string, number> = {};
			for (let i = 0; i < bytes.length; i++) {
				const damaged = Buffer.from(bytes);
				damaged[i] ^= 0x80;
				fs.writeFileSync(output, damaged);
				const name = names[Math.floor((i % STEP) / 8)];
				try {
					new ShellHistoryReplay(sample.historyPath, output).close();
					accepted[name] = (accepted[name] ?? 0) + 1;
				} catch {
					// Refused, as it should be.
				}
				const replay = await ShellHistoryReplay.open(sample.historyPath, output);
				const rebuilt = replay.indexRebuilt;
				if (JSON.stringify(clocks(replay)) !== JSON.stringify(baseline) || rebuilt === null) {
					missed[name] = (missed[name] ?? 0) + 1;
				}
			}
			// A false seq and a false clock, both kept coherent with the records around them.
			const wrongSeq = Buffer.from(bytes);
			wrongSeq.writeBigUInt64LE(1000000n, wrongSeq.length - 8);
			fs.writeFileSync(output, wrongSeq);
			const seqReplay = await ShellHistoryReplay.open(sample.historyPath, output);
			const counts = [seqReplay.countThroughSeq(baseline.at(-1)![0]), baseline.length];
			seqReplay.close();
			const falseClock = Buffer.from(bytes);
			falseClock.writeBigUInt64LE(3600_000_000_000n, STEP + 16);
			fs.writeFileSync(output, falseClock);
			expect(() => new ShellHistoryReplay(sample.historyPath, output)).toThrow(/digest/);
			const timeReplay = await ShellHistoryReplay.open(sample.historyPath, output);
			const position = timeReplay.advance(0, Math.max(...baseline.map(([, time]) => time)) + 1);
			const reason = timeReplay.indexRebuilt;
			timeReplay.close();
			console.log(JSON.stringify({ indexBytes: bytes.length, missed, accepted, counts, position, reason }));
			expect({ missed, accepted, counts, position }).toEqual({
				missed: {},
				accepted: {},
				counts: [baseline.length, baseline.length],
				position: baseline.length,
			});
			expect(reason).toMatch(/digest/);
		},
		TIMEOUT_MS,
	);

	it(
		"a coherent but incorrect event boundary is refused and rebuilt before playback",
		async () => {
			const sample = await seal("printf 'first\\n'; printf 'second\\n'");
			const bytes = fs.readFileSync(sample.indexPath);
			const output = path.join(sample.dir, "shifted-index");
			const healthy = new ShellHistoryReplay(sample.historyPath, sample.indexPath);
			const expected = healthy.present(options(healthy.length));
			healthy.close();
			bytes.writeBigUInt64LE(bytes.readBigUInt64LE(STEP + 8) + 1n, STEP + 8);
			bytes.writeBigUInt64LE(bytes.readBigUInt64LE(2 * STEP) + 1n, 2 * STEP);
			bytes.writeBigUInt64LE(bytes.readBigUInt64LE(2 * STEP + 8) - 1n, 2 * STEP + 8);
			fs.writeFileSync(output, bytes);
			expect(() => new ShellHistoryReplay(sample.historyPath, output)).toThrow(/digest/);
			const replay = await ShellHistoryReplay.open(sample.historyPath, output);
			const rebuilt = replay.indexRebuilt;
			const presented = replay.present(options(replay.length));
			replay.close();
			expect(rebuilt).toMatch(/digest/);
			expect(presented).toBe(expected);
		},
		TIMEOUT_MS,
	);
});

describe("round 7: the trailer has one history", () => {
	it(
		"the indexed reader refuses a second history in the trailer, reading and holding little",
		async () => {
			const run = await seal("printf hello");
			const original = fs.readFileSync(run.historyPath);
			expect(original[original.length - 1]).toBe("}".charCodeAt(0));
			const broken = path.join(run.dir, "duplicate-history.json");
			const fd = fs.openSync(broken, "w");
			const text = "x".repeat(16 * 1024);
			try {
				fs.writeSync(fd, original.subarray(0, original.length - 1));
				fs.writeSync(fd, ',"history":[');
				for (let i = 0; i < 1450; i++)
					fs.writeSync(
						fd,
						`${i ? "," : ""}${JSON.stringify({ seq: i + 1, t_ns: i, kind: "Output", text, fd: 1 })}`,
					);
				fs.writeSync(fd, "]}");
			} finally {
				fs.closeSync(fd);
			}
			const bytes = fs.statSync(broken).size;
			expect(bytes).toBeGreaterThan(20 * MiB);
			// Control: the instrument counts a whole read of the file.
			const controlBefore = counter("io", "rchar");
			fs.readFileSync(broken);
			expect(counter("io", "rchar") - controlBefore).toBeGreaterThanOrEqual(bytes);
			fs.writeFileSync("/proc/self/clear_refs", "5");
			const peakBefore = counter("status", "VmHWM");
			const readBefore = counter("io", "rchar");
			let error = "";
			try {
				new ShellHistoryReplay(broken, run.indexPath).close();
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
			}
			const read = counter("io", "rchar") - readBefore;
			const extraPeakKiB = counter("status", "VmHWM") - peakBefore;
			console.log(JSON.stringify({ bytes, read, extraPeakKiB, error }));
			expect(error).toMatch(/second history/);
			expect(error).toContain(`trace artifact ${broken}: `);
			expect(read).toBeLessThan(MiB);
			expect(extraPeakKiB).toBeLessThan(8 * 1024);
		},
		TIMEOUT_MS,
	);

	it(
		"the reopen refuses the same second history where the constructor does, reading no more than it",
		async () => {
			// A sealed artifact of over 20 MiB whose trailer then holds a second, empty history: the damage the
			// constructor finds in its bounded trailer read, on a file a streaming pass cannot cross cheaply.
			const run = await seal(loop(16_000));
			const bytes = fs.statSync(run.historyPath).size;
			expect(bytes).toBeGreaterThan(20 * MiB);
			// Control: with no index the same artifact still rebuilds, and the rebuilt replay presents what the
			// indexed one presents, so the refusal below is not a rebuild that refuses whatever it is given.
			const indexed = new ShellHistoryReplay(run.historyPath, run.indexPath);
			const length = indexed.length;
			const expected = indexed.present(options(length));
			indexed.close();
			const rebuilt = await ShellHistoryReplay.open(run.historyPath);
			const rebuiltReason = rebuilt.indexRebuilt;
			const rebuiltLength = rebuilt.length;
			const same = rebuilt.present(options(rebuiltLength)) === expected;
			rebuilt.close();
			expect({ rebuiltReason, rebuiltLength, same }).toEqual({
				rebuiltReason: "absent",
				rebuiltLength: length,
				same: true,
			});
			const tail = Buffer.alloc(1);
			const fd = fs.openSync(run.historyPath, "r");
			try {
				fs.readSync(fd, tail, 0, 1, bytes - 1);
			} finally {
				fs.closeSync(fd);
			}
			expect(tail[0]).toBe("}".charCodeAt(0));
			fs.truncateSync(run.historyPath, bytes - 1);
			fs.appendFileSync(run.historyPath, ',"history":[]}');
			// Control: the instrument counts a whole read of the artifact.
			const controlBefore = counter("io", "rchar");
			fs.readFileSync(run.historyPath);
			expect(counter("io", "rchar") - controlBefore).toBeGreaterThanOrEqual(bytes);
			let constructorError = "";
			const constructorBefore = counter("io", "rchar");
			try {
				new ShellHistoryReplay(run.historyPath, run.indexPath).close();
			} catch (caught) {
				constructorError = caught instanceof Error ? caught.message : String(caught);
			}
			const constructorRead = counter("io", "rchar") - constructorBefore;
			let reopenError = "";
			const reopenBefore = counter("io", "rchar");
			try {
				(await ShellHistoryReplay.open(run.historyPath, run.indexPath)).close();
			} catch (caught) {
				reopenError = caught instanceof Error ? caught.message : String(caught);
			}
			const reopenRead = counter("io", "rchar") - reopenBefore;
			const measured = { bytes, events: length, constructorRead, reopenRead };
			console.log(JSON.stringify({ ...measured, constructorError, reopenError }));
			expect(constructorError).toMatch(/second history/);
			expect(reopenError).toMatch(/second history/);
			expect(reopenRead).toBeLessThan(MiB);
			expect(reopenRead).toBeLessThan(4 * constructorRead);
			expect(reopenError).toBe(constructorError);
		},
		TIMEOUT_MS,
	);
});

describe("round 7: seeks on large artifacts stay within one tick on the JS thread", () => {
	async function table(label: string, command: string): Promise<Record<string, number | string>> {
		const run = await seal(command);
		let started = performance.now();
		const sync = new ShellHistoryReplay(run.historyPath, run.indexPath);
		const openMs = performance.now() - started;
		const length = sync.length;
		started = performance.now();
		const prepared = await ShellHistoryReplay.open(run.historyPath, run.indexPath);
		const prepareMs = performance.now() - started;
		expect(prepared.prepared).toBe(true);
		expect(prepared.pendingWeight(length)).toBe(0);
		started = performance.now();
		expect(JSON.parse(prepared.present(options(length))).timeline.cursor).toBe(length);
		const forwardMs = performance.now() - started;
		const targets = Array.from({ length: 8 }, (_, i) => Math.floor((length * (7 - i)) / 8) + 1);
		const seek = (replay: ShellHistoryReplay) => {
			let worst = 0;
			let mostReduced = 0;
			for (const cursor of targets) {
				const at = performance.now();
				expect(JSON.parse(replay.present(options(cursor))).timeline.cursor).toBe(cursor);
				worst = Math.max(worst, performance.now() - at);
				mostReduced = Math.max(mostReduced, replay.reduced);
			}
			return { worst, mostReduced };
		};
		const back = seek(prepared);
		prepared.close();
		// The render-thread copy, after one pass forward on it: its checkpoints are spaced the same way.
		sync.present(options(length));
		const syncBack = seek(sync);
		sync.close();
		const row = {
			label,
			length,
			openMs: Math.round(openMs * 10) / 10,
			prepareMs: Math.round(prepareMs),
			forwardMs: Math.round(forwardMs * 10) / 10,
			worstBackMs: Math.round(back.worst * 10) / 10,
			mostBackReduced: back.mostReduced,
			syncWorstBackMs: Math.round(syncBack.worst * 10) / 10,
			syncMostBackReduced: syncBack.mostReduced,
		};
		console.log(`SEEK ${JSON.stringify(row)}`);
		fs.rmSync(run.dir, { recursive: true, force: true });
		return row;
	}

	it(
		"540,013 events and about 1,032,013 events: open() prepares off the JS thread; every seek after it is within a tick",
		async () => {
			const medium = await table("sol-540k", loop(45_000));
			const large = await table(
				"anth-1m",
				`i=0; while [ $i -lt 86000 ]; do printf 'line-%04d-%s\\n' "$i" 'xxxxxxxx'; i=$((i+1)); done`,
			);
			for (const row of [medium, large]) {
				expect(Number(row.openMs)).toBeLessThan(TICK_MS);
				expect(Number(row.forwardMs)).toBeLessThan(TICK_MS);
				expect(Number(row.worstBackMs)).toBeLessThan(TICK_MS);
				expect(Number(row.syncWorstBackMs)).toBeLessThan(TICK_MS);
				// Checkpoint copies share their tables' and output's chunks, so the budget keeps the 2 MiB stride: a
				// backward seek reduces at most about two strides of events, not a stride doubled for every copy.
				expect(Number(row.mostBackReduced)).toBeLessThanOrEqual(16_000);
			}
			expect(Number(medium.length)).toBeGreaterThan(500_000);
			expect(Number(large.length)).toBeGreaterThan(900_000);
		},
		TIMEOUT_MS,
	);

	it(
		"the card waits for the prepared copy instead of reducing a whole history on the render thread",
		async () => {
			const command = loop(45_000);
			const run = await seal(command);
			const snapshot = JSON.parse(run.live) as wire.ShellTrace;
			const sealedTrace = { ...snapshot };
			const preview = boundSettledTrace(sealedTrace);
			// The preview must name the sealed run: same script and last revision as the trailer.
			const header = JSON.parse(new ShellHistoryReplay(run.historyPath, run.indexPath).header()) as wire.ShellTrace;
			const stored = { ...preview, seq: header.seq };
			const context: DescribeContext = {
				cols: 80,
				dark: true,
				reduceMotion: true,
				supports: () => true,
				feature: () => false,
			};
			const find = (node: NativeNode): wire.ShellVizPresentation | undefined => {
				if (node.k === "shell") return node.p?.presentation;
				for (const child of node.c ?? []) {
					const described = "k" in child ? child : child.describe?.(context);
					const found = described ? find(described) : undefined;
					if (found) return found;
				}
				return undefined;
			};
			// Each render request the card makes (a load or a preparation answered) wakes the row.
			let rendered = 0;
			let wake: (() => void) | undefined;
			const nextRender = () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				wake = resolve;
				return promise;
			};
			const card = new ToolExecutionComponent(
				"bash",
				{ command },
				{
					useBuiltInRenderer: true,
					showImages: false,
					artifactPath: async url => (url === "artifact://2" ? run.indexPath : run.historyPath),
				},
				undefined,
				{
					requestRender() {
						rendered++;
						wake?.();
					},
					requestComponentRender() {},
					resetDisplay() {},
				},
			);
			try {
				card.updateResult(
					{
						content: [{ type: "text", text: "lines" }],
						details: { trace: stored, traceArtifact: "artifact://1", traceIndex: "artifact://2" },
					},
					false,
				);
				card.shellVizAction("reset");
				for (;;) {
					const next = nextRender();
					if (!(find(card.describe(context))?.message ?? "").includes("Loading")) break;
					await next;
				}
				const length = find(card.describe(context))?.timeline.length ?? 0;
				expect(length).toBeGreaterThan(500_000);
				let started = performance.now();
				card.shellVizAction(`seek:${length}`);
				const waiting = find(card.describe(context));
				const waitMs = performance.now() - started;
				console.log(JSON.stringify({ length, waitMs, message: waiting?.message }));
				expect(waitMs).toBeLessThan(TICK_MS);
				expect(waiting?.message ?? "").toContain("Preparing the replay");
				for (;;) {
					const next = nextRender();
					if (!(find(card.describe(context))?.message ?? "").includes("Preparing")) break;
					await next;
				}
				started = performance.now();
				const atEnd = find(card.describe(context));
				const endMs = performance.now() - started;
				started = performance.now();
				card.shellVizAction(`seek:${Math.floor(length / 3)}`);
				const back = find(card.describe(context));
				const backMs = performance.now() - started;
				console.log(
					JSON.stringify({
						endMs,
						backMs,
						endCursor: atEnd?.timeline.cursor,
						backCursor: back?.timeline.cursor,
						rendered,
					}),
				);
				expect(atEnd?.timeline.cursor).toBe(length);
				expect(atEnd?.message ?? "").not.toContain("Preparing");
				expect(endMs).toBeLessThan(TICK_MS);
				expect(back?.timeline.cursor).toBe(Math.floor(length / 3));
				expect(backMs).toBeLessThan(TICK_MS);
			} finally {
				card.dispose();
			}
		},
		TIMEOUT_MS,
	);
});

describe("round 7: a short traced Bash and the live card", () => {
	it(
		"a short traced Bash takes no trace artifact id and removes no file; a spilling one names both artifacts",
		async () => {
			await using cleanup = new AsyncDisposableStack();
			const dir = TempDir.createSync("@omp-bash-trace-r7-alloc-");
			cleanup.defer(() => dir.removeSync());
			useAgentDir(cleanup, dir.join("agent"));
			const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage());
			cleanup.defer(() => manager.close());
			const removes: string[] = [];
			const realRm = fs.promises.rm;
			const rm = vi.spyOn(fs.promises, "rm").mockImplementation(async (file, rmOptions) => {
				if (typeof file === "string" && /trace/.test(path.basename(file))) removes.push(file);
				return realRm(file, rmOptions);
			});
			try {
				const rows = [];
				for (const command of [
					"printf ok",
					loop(2_500, "-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"),
				]) {
					const kinds: string[] = [];
					removes.length = 0;
					const session = {
						cwd: dir.path(),
						hasUI: false,
						skills: [],
						getSessionFile: () => manager.getSessionFile() ?? null,
						settings: Settings.isolated({
							"async.enabled": false,
							"bash.autoBackground.enabled": false,
							"bashInterceptor.enabled": false,
						}),
						getClientBridge: () => undefined,
						allocateOutputArtifact: async (kind: string) => {
							kinds.push(kind);
							return manager.allocateArtifactPath(kind);
						},
					} as unknown as ToolSession;
					const result = await new BashTool(session).execute(
						`r7-${command.length}`,
						{ command },
						undefined,
						() => {},
					);
					const details = result.details as {
						trace?: wire.ShellTrace;
						traceArtifact?: string;
						traceIndex?: string;
					};
					let opened = 0;
					if (details.traceArtifact && details.traceIndex) {
						const history = await manager.getArtifactPath(details.traceArtifact.replace(/^artifact:\/\//, ""));
						const index = await manager.getArtifactPath(details.traceIndex.replace(/^artifact:\/\//, ""));
						const replay = new ShellHistoryReplay(history!, index!);
						opened = replay.length;
						replay.close();
					}
					const leftover = fs
						.readdirSync(path.dirname(manager.getSessionFile() ?? dir.path()), { recursive: true })
						.filter(name => String(name).endsWith(".partial"));
					rows.push({
						command: command.slice(0, 12),
						kinds,
						removes: removes.map(file => path.basename(file)),
						traceArtifact: details.traceArtifact,
						opened,
						leftover,
					});
				}
				console.log(JSON.stringify(rows));
				expect(rows[0].kinds).toEqual(["bash"]);
				expect(rows[0].removes).toEqual([]);
				expect(rows[0].traceArtifact).toBeUndefined();
				expect(rows[1].kinds).toEqual(["bash", "bash-trace", "bash-trace-index"]);
				expect(rows[1].opened).toBeGreaterThan(20_000);
				expect(rows[1].leftover).toEqual([]);
			} finally {
				rm.mockRestore();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"a live trace whose journal saved its events is not trimmed; one that dropped events is",
		async () => {
			const command = loop(2_500, "-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
			const spilled = await seal(command);
			const live = JSON.parse(spilled.live) as wire.ShellTrace;
			expect(BigInt(live.historySpilled ?? 0)).toBeGreaterThan(0n);
			expect(live.historyDropped).toBeUndefined();
			const lossy = new RunTrace(command);
			expect((await new Shell().run({ command, cwd: root, trace: lossy }, () => {})).exitCode).toBe(0);
			const dropped = JSON.parse(lossy.snapshot()) as wire.ShellTrace;
			expect(dropped.historyDropped?.length ?? 0).toBeGreaterThan(0);
			const trimmed = (trace: wire.ShellTrace) =>
				JSON.parse(new ShellVisualization(JSON.stringify(trace)).present(options())).timeline.trimmed;
			const rows = {
				spilled: trimmed(live),
				dropped: trimmed(dropped),
				legacy: trimmed({ ...live, historySpilled: undefined }),
			};
			console.log(JSON.stringify(rows));
			expect(rows).toEqual({ spilled: undefined, dropped: true, legacy: true });
		},
		TIMEOUT_MS,
	);
});

describe("round 7: a run stopped before its first spill", () => {
	// The child ignores TERM and floods its output from 600 ms, while the stop's kill waits its one-second grace.
	const flood = `sh -c 'trap "" TERM INT HUP; sleep 0.6; : > flood-started; exec yes 0123456789abcdef0123456789abcdef'`;

	/** Press Esc after `stopMs`; 3 s later, every file in the run's directory whose name holds "trace", by name. */
	async function stopped(stopMs: number, plant?: string) {
		const dir = TempDir.createSync("@omp-bash-trace-r7-stop-");
		const byId = new Map<string, string>();
		let next = 1;
		const session = {
			cwd: dir.path(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings: Settings.isolated({
				"async.enabled": false,
				"bash.autoBackground.enabled": false,
				"bashInterceptor.enabled": false,
			}),
			getClientBridge: () => undefined,
			allocateOutputArtifact: async (kind: string) => {
				const id = String(next++);
				const file = path.join(dir.path(), `${id}.${kind}.log`);
				byId.set(id, file);
				return { id, path: file };
			},
		} as unknown as ToolSession;
		const stop = new AbortController();
		const timer = setTimeout(() => stop.abort(), stopMs);
		let details: { traceArtifact?: string; traceIndex?: string } = {};
		try {
			const result = await new BashTool(session).execute(
				`stop-${stopMs}`,
				{ command: flood },
				stop.signal,
				() => {},
			);
			details = (result.details ?? {}) as typeof details;
		} catch (error) {
			details = (toolErrorDetails(error) ?? {}) as typeof details;
		} finally {
			clearTimeout(timer);
		}
		if (plant) fs.writeFileSync(path.join(dir.path(), plant), "");
		// The kill's grace, then the KILL, on the platform clock.
		await Bun.sleep(3_000);
		const named = [details.traceArtifact, details.traceIndex]
			.filter((url): url is string => typeof url === "string")
			.map(url => path.basename(byId.get(url.replace(/^artifact:\/\//, "")) ?? url));
		const files = fs
			.readdirSync(dir.path())
			.filter(name => name.includes("trace"))
			.sort();
		const row = {
			stopMs,
			floodStarted: fs.existsSync(path.join(dir.path(), "flood-started")),
			named,
			files,
			orphans: files.filter(name => !named.includes(name)),
		};
		dir.removeSync();
		console.log(`STOP ${JSON.stringify(row)}`);
		return row;
	}

	it(
		"Esc before the flood leaves no trace file the result does not name, partial files included",
		async () => {
			const row = await stopped(200);
			// Controls: the listing sees a sealed artifact's files, and a partial file nothing names.
			const sealed = await stopped(1_200);
			const planted = await stopped(200, ".1.bash.log.trace.partial");
			expect(row.floodStarted).toBe(true);
			expect(row.orphans).toEqual([]);
			expect(sealed.named).toHaveLength(2);
			expect(sealed.files).toEqual([...sealed.named].sort());
			expect(planted.orphans).toContain(".1.bash.log.trace.partial");
		},
		TIMEOUT_MS,
	);
});

describe("round 7: a seal error names its file once", () => {
	it("keeps a native error that names its file, and prefixes one that does not", () => {
		const snapshot = {
			v: 1,
			seq: 2,
			t_ns: 0,
			script: "x",
			units: [],
			history: [],
			historySpilled: "1",
		} as unknown as wire.ShellTrace;
		const index = settleRunTrace(snapshot, () => {
			throw new Error("trace index: No space left on device (os error 28)");
		});
		const other = settleRunTrace(snapshot, () => {
			throw new Error("boom");
		});
		expect(index.sealError).toBe("trace index: No space left on device (os error 28)");
		expect(other.sealError).toBe("trace artifact: boom");
	});
});
