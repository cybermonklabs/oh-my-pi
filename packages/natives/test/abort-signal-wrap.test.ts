import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { spawnText } from "./helpers/tnatives1";

const PROBE_PATH = path.join(import.meta.dir, "fixtures", "abort-signal-wrap-probe.ts");

// Calibrated on Bun 1.4.5 Linux x64 (W = 2,000, N = 10,000): red growth across 10 runs was
// 2,186.6–2,294.9 KiB; green growth was 5.9–15.4 KiB. 256 KiB sits > 16x above max green and > 8x below min red.
const WARMUP = 2_000;
const COUNT = 10_000;
const MAX_GROWTH_BYTES = 256 * 1024;
const TIMEOUT_MS = 60_000;

const UNITS: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 * 1024 };
/** A mimalloc size column: bare `0`, or a number with an optional unit. */
const SIZE = String.raw`(0(?![.\d])(?:\s+[A-Za-z]+)?|\d+(?:\.\d+)?(?:\s+[A-Za-z]+)?)`;
const BIN_S_LINE = new RegExp(String.raw`^\s*bin\s+S\s+(\d+)\s*:\s*${SIZE}\s*${SIZE}\s*${SIZE}`);

interface SmallBins {
	/** Live bytes of each bin, by bin index. */
	bins: Map<number, number>;
	total: number;
}

/** The largest block size Bun ≤1.4 reported as a small (`bin S`) bin. */
const SMALL_BLOCK_MAX = 10 * 1024;
/** A Bun ≥1.5 dump row: block size (or `huge`), then peak, total and current block counts. */
const BLOCK_ROW = /^\s*(\d+|huge)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/;

/**
<<<<<<< HEAD
 * Live bytes in a mimalloc dump's small blocks. Bun ≤1.4 prints `bin S` lines whose third size is the current
 * bytes; Bun 1.5 prints a `blocks of size` table of block counts, summed here as size × current over the same
 * small range. Any unknown format throws, so a changed Bun dump format fails the test rather than silently passing.
||||||| 571236a1085b
 * Sums the `current` column (the third size) of a mimalloc dump's `bin S` lines. Any unknown format throws, so
 * a changed Bun dump format fails the test rather than silently passing.
=======
 * Reads the `current` column (the third size) of a mimalloc dump's `bin S` lines. Any unknown format throws, so a
 * changed Bun dump format fails the test rather than silently passing.
>>>>>>> 899836acd5f0
 */
<<<<<<< HEAD
function smallBinBytes(dump: string): number {
	const lines = dump.split(/\r?\n/);
	const header = lines.findIndex(line => /^\s*blocks of size\s+peak\s+total\s+current\s*$/.test(line));
	if (header !== -1) {
		let total = 0;
		let rows = 0;
		// The table ends at the first blank line; process-wide counters follow.
		for (const line of lines.slice(header + 1)) {
			if (!line.trim()) break;
			const row = BLOCK_ROW.exec(line);
			if (!row) throw new Error(`malformed mimalloc block line: ${line}`);
			rows++;
			if (row[1] !== "huge" && Number(row[1]) <= SMALL_BLOCK_MAX) total += Number(row[1]) * Number(row[4]);
		}
		if (rows === 0) throw new Error("mimalloc dump contained no block rows");
		return total;
	}
||||||| 571236a1085b
function smallBinBytes(dump: string): number {
=======
function smallBins(dump: string): SmallBins {
	const bins = new Map<number, number>();
>>>>>>> 899836acd5f0
	let total = 0;
<<<<<<< HEAD
	let bins = 0;
	for (const line of lines) {
||||||| 571236a1085b
	let bins = 0;
	for (const line of dump.split(/\r?\n/)) {
=======
	for (const line of dump.split(/\r?\n/)) {
>>>>>>> 899836acd5f0
		if (!/^\s*bin\s+S\s+\d+\s*:/.test(line)) continue;
		const fields = BIN_S_LINE.exec(line);
		if (!fields) throw new Error(`malformed mimalloc bin S line: ${line}`);
		const current = fields[4];
		let bytes = 0;
		if (current !== "0") {
			const match = /^(\d+(?:\.\d+)?)\s+(B|KiB|MiB)$/.exec(current);
			if (!match) throw new Error(`unsupported mimalloc current value "${current}" in line: ${line}`);
			bytes = Math.round(Number(match[1]) * UNITS[match[2]]);
		}
		bins.set(Number(fields[1]), bytes);
		total += bytes;
	}
	if (bins.size === 0) throw new Error("mimalloc dump contained no bin S lines");
	return { bins, total };
}

function formatBinsDiff(before: SmallBins, after: SmallBins): string {
	const indices = [...new Set([...before.bins.keys(), ...after.bins.keys()])].sort((a, b) => a - b);
	const rows = indices.map(index => {
		const b = before.bins.get(index) ?? 0;
		const a = after.bins.get(index) ?? 0;
		return `  bin S ${String(index).padStart(2)}: before=${b} B, after=${a} B, delta=${a - b >= 0 ? "+" : ""}${a - b} B`;
	});
	return [
		`total: before=${before.total} B, after=${after.total} B, growth=${after.total - before.total} B`,
		...rows,
	].join("\n");
}

/**
 * Throws when live small-bin bytes grew by `MAX_GROWTH_BYTES` or more. The error lists every bin: a total says only
 * that memory leaked, while the bins that grew say which allocation sizes hold it.
 */
function checkSmallBinGrowth(beforeDump: string, afterDump: string): void {
	const before = smallBins(beforeDump);
	const after = smallBins(afterDump);
	const growth = after.total - before.total;
	if (growth >= MAX_GROWTH_BYTES) {
		throw new Error(
			`mimalloc small-bin live bytes grew by ${growth} B (limit < ${MAX_GROWTH_BYTES} B) across ${COUNT} fresh AbortSignal calls:\n${formatBinsDiff(before, after)}`,
		);
	}
}

describe.skipIf(process.platform !== "linux")("AbortSignal napi_wrap native memory", () => {
	// Needs this PR's rust; PR CI loads main's newest or the published natives build.
	test.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
		"frees the native memory that a native call keeps for each new AbortSignal once the signal is collected",
		async () => {
			const { stdout, stderr, exitCode } = await spawnText([process.execPath, PROBE_PATH], {
				env: { ...process.env, PROBE_WARMUP: String(WARMUP), PROBE_COUNT: String(COUNT) },
				killAfterMs: TIMEOUT_MS - 5_000,
			});
			if (exitCode !== 0) throw new Error(`probe exited with ${exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
			const dumps = [...stderr.matchAll(/^MIDUMP-BEGIN\r?\n([\s\S]*?)^MIDUMP-END$/gm)].map(match => match[1]);
			expect(dumps.length).toBe(2);
			checkSmallBinGrowth(dumps[0], dumps[1]);
		},
		TIMEOUT_MS,
	);
});

describe("small-bin growth check", () => {
	test("lists each bin's live bytes before and after once growth reaches the limit", () => {
		// Bin 1 holds steady, bin 4 shrinks, bin 6 grows and bin 24 is new.
		const before = [
			"  bin S    1  :     9.1 KiB    18.9 KiB     5.7 KiB     8   B       2.4 K    not all freed",
			"  bin S    4  :   728.7 KiB     5.7 MiB   206.2 KiB    32   B     190.0 K    not all freed",
			"  bin S    6  :   378.3 KiB     1.8 MiB    66.5 KiB    48   B      41.4 K    not all freed",
		];
		const after = [
			"  bin S    1  :     9.7 KiB    18.9 KiB     5.7 KiB     8   B       2.4 K    not all freed",
			"  bin S    4  :   699.5 KiB     6.1 MiB   204.8 KiB    32   B     201.9 K    not all freed",
			"  bin S    6  :   826.8 KiB     1.8 MiB   631.4 KiB    48   B      41.3 K    not all freed",
			"  bin S   24  :     1.4 MiB     1.8 MiB     1.2 MiB     1.0 KiB     1.9 K    not all freed",
		];
		const diff = [
			"total: before=285082 B, after=2120397 B, growth=1835315 B",
			"  bin S  1: before=5837 B, after=5837 B, delta=+0 B",
			"  bin S  4: before=211149 B, after=209715 B, delta=-1434 B",
			"  bin S  6: before=68096 B, after=646554 B, delta=+578458 B",
			"  bin S 24: before=0 B, after=1258291 B, delta=+1258291 B",
		].join("\n");
		expect(() => checkSmallBinGrowth(before.join("\n"), after.join("\n"))).toThrow(diff);
	});

	test("passes growth just below 256 KiB and fails growth of 256 KiB", () => {
		const dump = (current: string) => `  bin S    1  :   ${current}   ${current}   ${current}`;
		expect(() => checkSmallBinGrowth(dump("0"), dump("255.9 KiB"))).not.toThrow();
		expect(() => checkSmallBinGrowth(dump("0"), dump("256.0 KiB"))).toThrow("grew by 262144 B");
	});
});
