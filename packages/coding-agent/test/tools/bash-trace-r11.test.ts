/**
 * Round 11 (JA review):
 * - a replay's clock tick (`ShellHistoryReplay.advance`) seeks by the index: however far the cursor moves it reads at
 *   most two pages of 1,024 index records, and it stops where a walk from its cursor stops, though an event's `t_ns`
 *   may read a little before the one before it;
 * - a child that outlives the trace's 20,000-entry lineage table loses no event unseen: the events of a process the
 *   table dropped, and of the processes it starts after, are counted (`lineageEventsDropped`, in the live snapshot and
 *   the sealed trailer alike), the replay names how many, and the presentation says its history was trimmed.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RunTrace, Shell, ShellHistoryReplay, ShellVisualization, type ShellVizOptions } from "@oh-my-pi/pi-natives";
import { readShellHistory } from "@oh-my-pi/pi-tui/tools/shell-viz";
import type { ShellTrace, ShellTraceHistoryEvent } from "@oh-my-pi/pi-wire";

const TIMEOUT_MS = 300_000;
const RECORD_BYTES = 32;
/** The index records one seek page holds. */
const PAGE_RECORDS = 1024;
/** Two pages of index records, and room for the read counter's own read of `/proc/self/io`. */
const ADVANCE_BOUND = 2 * PAGE_RECORDS * RECORD_BYTES + 1024;
const SKIP = "from processes the trace stopped tracking at its lineage limit";
/** The JA probe's test for a notice that names the loss. */
const WARNED =
	/(?:lost|left out|dropped|skips|unavailable|cannot replay).*(?:event|child|lineage)|lineage.*(?:lost|dropped)/i;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-r11-"));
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

/** A sealed run: its directory, its artifact and index, its live snapshot, and its artifact's event count. */
interface SealedRun {
	dir: string;
	historyPath: string;
	indexPath: string;
	stored: ShellTrace;
	length: number;
}

/** Run `command` with a trace whose artifact has no cap; the trace's live snapshot, and the sealed artifact. */
async function seal(command: string): Promise<SealedRun> {
	const dir = fs.mkdtempSync(path.join(root, "run-"));
	const historyPath = path.join(dir, "artifact.json");
	const indexPath = path.join(dir, "artifact.index");
	const trace = new RunTrace(command, { historyPath, indexPath, maxBytes: 0 });
	const run = await new Shell().run({ command, cwd: dir, trace, timeoutMs: 240_000 }, () => {});
	expect(run.exitCode).toBe(0);
	const stored = JSON.parse(trace.snapshot()) as ShellTrace;
	return { dir, historyPath, indexPath, stored, length: Number(trace.sealHistory()) };
}

/** This process's bytes read so far (`rchar`). */
function readBytes(): number {
	const count = /^rchar:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/io", "utf8"));
	if (!count) throw new Error("UNKNOWN: /proc/self/io does not expose rchar");
	return Number(count[1]);
}

function measured<T>(read: () => T): { value: T; readBytes: number } {
	const before = readBytes();
	const value = read();
	return { value, readBytes: readBytes() - before };
}

describe("round 11: a replay clock tick seeks by the index", () => {
	let run: SealedRun;
	let replay: ShellHistoryReplay;
	/** Each event's `t_ns`, read from the index file itself, not through the replay. */
	let clock: bigint[];

	beforeAll(async () => {
		run = await seal(`i=0; while [ "$i" -lt 30000 ]; do printf 'line-%06d\\n' "$i"; i=$((i+1)); done`);
		const index = fs.readFileSync(run.indexPath);
		clock = Array.from({ length: index.length / RECORD_BYTES }, (_, at) =>
			index.readBigUInt64LE(at * RECORD_BYTES + 16),
		);
		replay = new ShellHistoryReplay(run.historyPath, run.indexPath);
	}, TIMEOUT_MS);

	afterAll(() => replay?.close());

	/** Where a walk from `cursor` stops: the first event whose `t_ns` is past `ns`, else the end. */
	function walked(cursor: number, ns: bigint): number {
		for (let at = cursor; at < clock.length; at++) if (clock[at] > ns) return at;
		return clock.length;
	}

	it("C (control): the read counter sees each 32-byte index record a replay reads, on this index", () => {
		expect(run.length).toBeGreaterThan(300_000);
		expect(clock.length).toBe(run.length);
		const end = measured(() => replay.advance(run.length, Number.MAX_SAFE_INTEGER));
		const hundred = measured(() => {
			let last = 0;
			for (let at = run.length - 100; at < run.length; at++) last = replay.tNs(at);
			return last;
		});
		console.log(`R11_ADVANCE_CONTROL ${JSON.stringify({ length: run.length, end, hundred })}`);
		expect(end.value).toBe(run.length);
		expect(end.readBytes).toBeLessThan(1024);
		expect(hundred.value).toBe(Number(clock[run.length - 1]));
		expect(hundred.readBytes - end.readBytes).toBeGreaterThanOrEqual(100 * RECORD_BYTES);
		expect(hundred.readBytes).toBeLessThan(8192);
	});

	it("A: one advance from anywhere to the end reads at most two pages of index records", () => {
		const rows = [0, Math.floor(run.length / 2), run.length - 100, run.length].map(from => ({
			from,
			...measured(() => replay.advance(from, Number.MAX_SAFE_INTEGER)),
		}));
		console.log(`R11_ADVANCE_FAR ${JSON.stringify({ length: run.length, bound: ADVANCE_BOUND, rows })}`);
		for (const row of rows) {
			expect(row.value, `from ${row.from}`).toBe(run.length);
			expect(row.readBytes, `from ${row.from}`).toBeLessThanOrEqual(ADVANCE_BOUND);
		}
	});

	it("B: an advance that stops mid-history stops where a walk from its cursor does, reading at most two pages", () => {
		const length = run.length;
		const cursors = [0, 1, PAGE_RECORDS - 1, PAGE_RECORDS, PAGE_RECORDS + 1, Math.floor(length / 2), length - 1500];
		// Where `t_ns` reads before the event before it: the walk stops at the first event past the clock, not after it.
		const back = clock.flatMap((ns, at) => (at > 0 && ns < clock[at - 1] ? [at] : []));
		for (const at of back.slice(0, 8)) cursors.push(at - 1, Math.max(0, at - PAGE_RECORDS - 3));
		const pairs: { cursor: number; ns: bigint }[] = [];
		for (const cursor of cursors) {
			for (const ahead of [0, 1, 500, PAGE_RECORDS - 1, PAGE_RECORDS, 3000, 50_000]) {
				const ns = clock[Math.min(cursor + ahead, length - 1)];
				pairs.push({ cursor, ns }, { cursor, ns: ns > 0n ? ns - 1n : 0n });
			}
		}
		for (const at of back.slice(0, 8)) pairs.push({ cursor: at - 1, ns: clock[at] }, { cursor: 0, ns: clock[at] });
		let most = 0;
		let moved = 0;
		for (const { cursor, ns } of pairs) {
			const expected = walked(cursor, ns);
			const got = measured(() => replay.advance(cursor, Number(ns)));
			most = Math.max(most, got.readBytes);
			if (expected - cursor > 2 * PAGE_RECORDS) moved++;
			expect(got.value, `from ${cursor} past ${ns}`).toBe(expected);
			expect(got.readBytes, `from ${cursor} past ${ns}`).toBeLessThanOrEqual(ADVANCE_BOUND);
		}
		console.log(`R11_ADVANCE_EXACT ${JSON.stringify({ pairs: pairs.length, moved, back: back.length, most })}`);
		// The pairs move the cursor past more than two pages, so a walk would read more than the bound.
		expect(moved).toBeGreaterThan(10);
	});
});

/** A history event's assigned name, when it is an assignment. */
function assigned(event: ShellTraceHistoryEvent): string | undefined {
	if (event.kind !== "Assign") return undefined;
	return typeof event.name === "string" ? event.name : undefined;
}

/** What {@link lateChild} read of its run. */
interface LateChild {
	length: number;
	lineageDropped: number;
	lineageEventsDropped: string | undefined;
	liveLineageEventsDropped: string | undefined;
	assignmentCount: number;
	grandchildAssigns: number;
	grandchildEvents: number;
	drops: unknown[];
	notice: string;
	trimmedLive: unknown;
	trimmedSealed: unknown;
}

/**
 * A background child that waits while `iterations` ten-stage pipelines run in its parent, then assigns, runs a
 * grandchild subshell that assigns 1,000 times, and writes a file. With 2,100 iterations the pipelines' 21,000 stage
 * processes push the child out of the trace's 20,000-entry lineage table before it is released.
 */
async function lateChild(iterations: number): Promise<LateChild> {
	const pipeline = Array.from({ length: 10 }, () => ":").join(" | ");
	const command = `
		(
			: > lineage-child-started
			while [ ! -f lineage-release ]; do sleep 0.02; done
			LATE_LINEAGE_ASSIGNMENT=executed
			( g=0; while [ "$g" -lt 1000 ]; do LATE_GRANDCHILD=$g; g=$((g+1)); done )
			printf '%s' "$LATE_LINEAGE_ASSIGNMENT" > lineage-child-finished
		) & child=$!
		while [ ! -f lineage-child-started ]; do sleep 0.02; done
		i=0; while [ "$i" -lt ${iterations} ]; do ${pipeline}; i=$((i+1)); done
		: > lineage-release
		wait "$child"
	`;
	const run = await seal(command);
	expect(fs.readFileSync(path.join(run.dir, "lineage-child-finished"), "utf8")).toBe("executed");
	const sealed = JSON.parse(fs.readFileSync(run.historyPath, "utf8")) as ShellTrace;
	const history = sealed.history ?? [];
	expect(history.length).toBe(run.length);
	expect(history[0]?.kind).toBe("RunStart");
	const opened = readShellHistory(run.historyPath, run.indexPath, run.stored);
	if (opened.kind !== "opened") throw new Error(`UNKNOWN: trace failed to open: ${JSON.stringify(opened)}`);
	opened.history.source.close();
	const grandchild = history.find(event => assigned(event) === "LATE_GRANDCHILD")?.vpid;
	const replay = new ShellHistoryReplay(run.historyPath, run.indexPath);
	let trimmedSealed: unknown;
	try {
		trimmedSealed = JSON.parse(replay.present(options(replay.length))).timeline.trimmed;
	} finally {
		replay.close();
	}
	return {
		length: run.length,
		lineageDropped: Number(sealed.lineageDropped ?? 0),
		lineageEventsDropped: sealed.lineageEventsDropped,
		liveLineageEventsDropped: run.stored.lineageEventsDropped,
		assignmentCount: history.filter(event => assigned(event) === "LATE_LINEAGE_ASSIGNMENT").length,
		grandchildAssigns: history.filter(event => assigned(event) === "LATE_GRANDCHILD").length,
		grandchildEvents:
			grandchild === undefined
				? 0
				: history.filter(event => event.kind !== "Output" && event.vpid === grandchild).length,
		drops: sealed.historyDropped ?? [],
		notice: opened.history.notice ?? "",
		trimmedLive: JSON.parse(new ShellVisualization(JSON.stringify(run.stored)).present(options())).timeline.trimmed,
		trimmedSealed,
	};
}

describe("round 11: a child that outlives the lineage table", () => {
	let control: LateChild;

	beforeAll(async () => {
		control = await lateChild(3);
	}, TIMEOUT_MS);

	it("C (control): under the lineage limit the child and grandchild are recorded, and nothing is skipped", () => {
		console.log(`R11_LATE_CONTROL ${JSON.stringify(control)}`);
		expect(control.lineageDropped).toBe(0);
		expect(control.lineageEventsDropped).toBeUndefined();
		expect(control.liveLineageEventsDropped).toBeUndefined();
		expect(control.assignmentCount).toBe(1);
		expect(control.grandchildAssigns).toBe(1000);
		// Each of the grandchild's 1,000 iterations records more than its one assignment.
		expect(control.grandchildEvents).toBeGreaterThan(2000);
		expect(control.notice).toBe("");
		expect(control.trimmedLive).toBeUndefined();
		expect(control.trimmedSealed).toBeUndefined();
	});

	it(
		"L: past the lineage limit the late child's events and its grandchild's are counted, and the replay names how many",
		async () => {
			const overflow = await lateChild(2100);
			console.log(`R11_LATE_OVERFLOW ${JSON.stringify(overflow)}`);
			expect(overflow.lineageDropped).toBeGreaterThan(0);
			expect(overflow.length).toBeGreaterThan(20_000);
			expect(overflow.drops).toEqual([]);
			// The JA probe's assertion: the late child's assignment is kept, or the notice names a loss.
			const warned = WARNED.test(overflow.notice);
			expect(overflow.assignmentCount > 0 || warned).toBe(true);
			// The trace counts them: not in history, counted alike in the live snapshot and the sealed trailer.
			expect(overflow.assignmentCount + overflow.grandchildAssigns).toBe(0);
			const counted = BigInt(overflow.lineageEventsDropped ?? "0");
			expect(overflow.liveLineageEventsDropped).toBe(overflow.lineageEventsDropped);
			// The grandchild, which the forgotten child started, counts every event it recorded in the control.
			expect(counted).toBeGreaterThanOrEqual(BigInt(control.grandchildEvents));
			expect(overflow.notice).toContain(`Replay skips ${counted.toLocaleString("en-US")} events ${SKIP}`);
			expect(overflow.trimmedLive).toBe(true);
			expect(overflow.trimmedSealed).toBe(true);
		},
		TIMEOUT_MS,
	);
});
