/**
 * The trace artifact a run's journal spills to (`RunTraceHistory`), at its seal and at its cap:
 * - a run past the trace's lineage tables (more than 20,000 child processes) loses no event, so its sealed trailer
 *   counts the forgotten parent links in `lineageDropped` and never sets `historyTruncated`;
 * - `historyError()` names the first artifact or index write error, during the run or at the seal;
 * - once `sealHistory()` returns, the trace takes no more events: `snapshot()` is the sealed state;
 * - `maxBytes` bounds the artifact and its index together, trailer included: a head of at most half of it, then the
 *   newest retained events that fit (at least one), and the events between them counted once under `artifactBytes`
 *   with `after` = the head's event count. When not even the newest event fits after the head, the seal cuts the
 *   head's end back until it does; only a trailer and newest event that alone exceed `maxBytes` pass it.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { openShellHistory } from "@oh-my-pi/pi-tui/tools/shell-viz";
import { isShellTrace, type ShellTrace } from "@oh-my-pi/pi-wire";

// A namespace import, so a build without one of these classes fails only the rows that use it.
const { RunTrace, Shell } = natives;
const TIMEOUT_MS = 240_000;
/** The trace's lineage tables keep this many child processes and runs (`HISTORY_EVENTS`). */
const LINEAGE_LIMIT = 20_000;
/** The bytes before the artifact's first event. */
const PREFIX = '{"history":[';
/** Bytes of one index record. */
const RECORD = 32;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MID_TRACE = /^Replay starts mid-trace/;
const FILLER = "x".repeat(240);
/** A loop printing `lines` lines of 251 bytes, about a dozen journal events each. */
const loop = (lines: number) =>
	`i=0; while [ $i -lt ${lines} ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
const loopOutput = (lines: number) =>
	Array.from({ length: lines }, (_, i) => `line-${String(i).padStart(4, "0")}-${FILLER}\n`).join("");
/** 2,500 lines: about 30,000 events, so the journal rolls. */
const LONG = 2_500;
/** About 21,000 events: about 1,000 evictions, whose index records stay in the 64 KiB buffer until the seal. */
const SHORT = 1_750;
/** `iterations` runs of a pipeline of `stages` builtins (each stage a child process), then one printed line each. */
const pipelines = (iterations: number, stages: number) =>
	`i=0; while [ $i -lt ${iterations} ]; do ${Array.from({ length: stages }, () => ":").join(" | ")}; printf 'p-%05d\\n' "$i"; i=$((i+1)); done`;

type Drop = { limit: string; max: string; events: string; after?: string };
type Event = { kind: string; seq: number; t_ns: number; vpid?: number; text?: string } & Record<string, unknown>;
type Snapshot = ShellTrace & {
	historySpilled?: string;
	historyDropped?: Drop[];
	lineageDropped?: string;
};
/** A sealed artifact, parsed: its history is the run's events. */
type Sealed = Omit<Snapshot, "history"> & { history: Event[] };

let root: string;

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-artifact-cap-"));
});

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

interface Files {
	dir: string;
	historyPath: string;
	indexPath: string;
}

let runs = 0;
function files(paths: { historyPath?: string; indexPath?: string } = {}): Files {
	const dir = path.join(root, `run-${runs++}`);
	fs.mkdirSync(dir);
	return {
		dir,
		historyPath: paths.historyPath ?? path.join(dir, "trace.json"),
		indexPath: paths.indexPath ?? path.join(dir, "trace.index"),
	};
}

interface Run extends Files {
	trace: natives.RunTrace;
	/** The live snapshot after the run, before any seal. */
	live: Snapshot;
}

/** Run `command` in a fresh shell with a trace whose journal spills to `maxBytes` of artifact (0: unbounded). */
async function run(command: string, options: { maxBytes?: number; historyPath?: string; indexPath?: string } = {}) {
	const where = files(options);
	const trace = new RunTrace(command, {
		historyPath: where.historyPath,
		indexPath: where.indexPath,
		maxBytes: options.maxBytes ?? 0,
	});
	const result = await new Shell().run({ command, cwd: where.dir, trace }, () => {});
	expect(result.exitCode).toBe(0);
	return { ...where, trace, live: JSON.parse(trace.snapshot()) as Snapshot } satisfies Run;
}

const readSealed = (historyPath: string) => JSON.parse(fs.readFileSync(historyPath, "utf8")) as Sealed;
const size = (file: string) => fs.statSync(file).size;

interface Record32 {
	offset: number;
	len: number;
	tNs: number;
	seq: number;
}

function records(indexPath: string): Record32[] {
	const bytes = fs.readFileSync(indexPath);
	expect(bytes.length % RECORD).toBe(0);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const out: Record32[] = [];
	for (let at = 0; at < bytes.length; at += RECORD) {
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

const dropped = (trace: Snapshot) => (trace.historyDropped ?? []).reduce((sum, drop) => sum + BigInt(drop.events), 0n);

describe("a run past the trace's lineage tables", () => {
	/** Seal `command`'s artifact; the head notice is what the card shows first when it replays it. */
	async function sealedRun(command: string, maxBytes: number) {
		const ran = await run(command, { maxBytes });
		const count = ran.trace.sealHistory();
		expect(count).toMatch(/^[1-9][0-9]*$/);
		const { history, ...header } = readSealed(ran.historyPath);
		const vpids = new Set(history.map(event => event.vpid).filter(vpid => vpid !== undefined));
		const opened = openShellHistory(ran.historyPath, ran.indexPath, ran.live);
		if (!opened) throw new Error("openShellHistory refused the sealed artifact");
		const notice = opened.notice;
		opened.source.close();
		const bytes = size(ran.historyPath) + size(ran.indexPath);
		console.log(
			`[cap] ${command.slice(0, 40)}... maxBytes=${maxBytes}: events=${history.length} distinctVpids=${vpids.size} ` +
				`artifact+index=${bytes} live.lineageDropped=${ran.live.lineageDropped} ` +
				`trailer.historyTruncated=${header.historyTruncated} trailer.lineageDropped=${header.lineageDropped} ` +
				`trailer.historyDropped=${JSON.stringify(header.historyDropped)} notice=${JSON.stringify(notice)}`,
		);
		return { ...ran, history, header, distinctVpids: vpids.size, notice, bytes };
	}

	const printed = (history: readonly Event[]) => outputText(history).split("\n").filter(Boolean);

	it(
		"V1: the whole artifact says no event was lost, counts the forgotten parent links, and opens without a mid-trace warning",
		async () => {
			const iterations = 2_400;
			const stages = 10;
			const sealed = await sealedRun(pipelines(iterations, stages), 0);
			// The trigger: more child processes than the lineage table keeps.
			expect(sealed.distinctVpids).toBeGreaterThan(LINEAGE_LIMIT);
			expect(sealed.header.historyTruncated).toBeUndefined();
			expect(sealed.header.historyDropped).toBeUndefined();
			// One forgotten parent link per child process past the table's 20,000.
			expect(sealed.header.lineageDropped).toBe(String(iterations * stages - LINEAGE_LIMIT));
			expect(sealed.live.lineageDropped).toBe(sealed.header.lineageDropped);
			const lines = printed(sealed.history);
			expect(lines[0]).toBe("p-00000");
			expect(lines.length).toBe(iterations);
			expect(sealed.notice ?? "").not.toMatch(MID_TRACE);
		},
		TIMEOUT_MS,
	);

	it(
		"C1 (control): a run under the lineage limit carries no lineageDropped",
		async () => {
			const sealed = await sealedRun(loop(LONG), 0);
			expect(sealed.distinctVpids).toBeLessThan(LINEAGE_LIMIT);
			expect(sealed.history.length).toBeGreaterThan(LINEAGE_LIMIT);
			expect(sealed.header.lineageDropped).toBeUndefined();
			expect(sealed.live.lineageDropped).toBeUndefined();
			expect(sealed.header.historyTruncated).toBeUndefined();
			expect(outputText(sealed.history)).toBe(loopOutput(LONG));
		},
		TIMEOUT_MS,
	);

	it(
		"V1 at the default 16 MiB cap: the lineage adds no drop, and the artifact and its index stay within the cap",
		async () => {
			// The probe's run (`rh5r-vpid-default`) seals about 17 MB of artifact and index: past 16 MiB, so the cap now
			// takes a gap out of it. Its assertions that nothing was dropped and every line is there gave way to the cap
			// rule (owner decision 4); the gap is counted, and only under `artifactBytes`.
			const cap = 16 * 1024 * 1024;
			const iterations = 1_100;
			const stages = 20;
			const sealed = await sealedRun(pipelines(iterations, stages), cap);
			// The trigger (the artifact's gap may hold some of the child processes, so count the table's evictions).
			expect(sealed.header.lineageDropped).toBe(String(iterations * stages - LINEAGE_LIMIT));
			expect(sealed.live.lineageDropped).toBe(sealed.header.lineageDropped);
			expect(sealed.bytes).toBeLessThanOrEqual(cap);
			const drops = sealed.header.historyDropped ?? [];
			expect(drops.every(drop => drop.limit === "artifactBytes")).toBe(true);
			expect(sealed.header.historyTruncated === true).toBe(drops.length !== 0);
			// The printed lines: the run's first ones, then (past any gap) its last ones, in order.
			const lines = printed(sealed.history);
			expect(lines[0]).toBe("p-00000");
			expect(lines.at(-1)).toBe(`p-${String(iterations - 1).padStart(5, "0")}`);
			expect(lines.every((line, at) => at === 0 || line > lines[at - 1])).toBe(true);
			expect(sealed.notice ?? "").not.toMatch(MID_TRACE);
		},
		TIMEOUT_MS,
	);
});

describe("trace artifact write errors", () => {
	it(
		"F1: a history write that fails during the run is named before the seal, and the seal fails with it",
		async () => {
			const ran = await run(loop(LONG), { historyPath: "/dev/full" });
			const error = ran.trace.historyError();
			console.log(
				`[cap] F1 historyError=${JSON.stringify(error)} live.historyDropped=${JSON.stringify(ran.live.historyDropped)}`,
			);
			expect(error).toMatch(/^trace artifact: /);
			expect(ran.live.historySpilled).toBeUndefined();
			expect(ran.trace.sealHistory()).toBeNull();
			expect(ran.trace.historyError()).toBe(error);
		},
		TIMEOUT_MS,
	);

	it(
		"F2: an index write that fails at the seal is named, and every spilled event counts as dropped, exactly",
		async () => {
			const ref = await run(loop(SHORT));
			const total = BigInt(ref.trace.sealHistory() ?? "0");
			expect(total).toBeGreaterThan(0n);
			expect(ref.trace.historyError()).toBeNull();

			const ran = await run(loop(SHORT), { indexPath: "/dev/full" });
			const spilled = BigInt(ran.live.historySpilled ?? "0");
			// The trigger: the journal spilled, and every record is still in the index's 64 KiB buffer.
			expect(spilled).toBeGreaterThan(0n);
			expect(spilled * BigInt(RECORD)).toBeLessThan(64n * 1024n);
			expect(ran.trace.historyError()).toBeNull();
			expect(ran.trace.sealHistory()).toBeNull();
			const error = ran.trace.historyError();
			const after = JSON.parse(ran.trace.snapshot()) as Snapshot;
			console.log(
				`[cap] F2 total=${total} spilled=${spilled} historyError=${JSON.stringify(error)} after.historyDropped=${JSON.stringify(after.historyDropped)} after.history=${after.history?.length}`,
			);
			expect(error).toMatch(/^trace index: /);
			expect(after.historySpilled).toBeUndefined();
			expect(dropped(after)).toBe(spilled);
			expect(after.history?.length).toBe(ran.live.history?.length);
			expect(dropped(after) + BigInt(after.history?.length ?? 0)).toBe(total);
			// A later seal answers the same.
			expect(ran.trace.sealHistory()).toBeNull();
			expect(ran.trace.historyError()).toBe(error);
		},
		TIMEOUT_MS,
	);
});

describe("a sealed trace takes no more events", () => {
	it(
		"sealed before the run, the trace and its artifact stay as they were",
		async () => {
			const where = files();
			const command = loop(50);
			const trace = new RunTrace(command, {
				historyPath: where.historyPath,
				indexPath: where.indexPath,
				maxBytes: 0,
			});
			expect(trace.sealHistory()).toBe("0");
			const before = trace.snapshot();
			const version = trace.version();
			const result = await new Shell().run({ command, cwd: where.dir, trace }, () => {});
			expect(result.exitCode).toBe(0);
			expect(trace.snapshot()).toBe(before);
			expect(trace.version()).toBe(version);
			const document = readSealed(where.historyPath);
			expect(document.history).toEqual([]);
			expect(document.seq).toBe((JSON.parse(before) as Snapshot).seq);
			expect(trace.sealHistory()).toBe("0");
		},
		TIMEOUT_MS,
	);

	it(
		"sealed during the run, the snapshot stays the sealed state while the run goes on",
		async () => {
			const where = files();
			const command = `printf 'first\\n'; sleep 1; ${loop(50)}; printf 'last\\n'`;
			const trace = new RunTrace(command, {
				historyPath: where.historyPath,
				indexPath: where.indexPath,
				maxBytes: 0,
			});
			let count: string | null | undefined;
			let atSeal: string | undefined;
			let version = -1;
			const chunks: string[] = [];
			const result = await new Shell().run({ command, cwd: where.dir, trace }, (_error, chunk) => {
				chunks.push(chunk);
				if (atSeal === undefined && chunks.join("").includes("first")) {
					count = trace.sealHistory();
					atSeal = trace.snapshot();
					version = trace.version();
				}
			});
			expect(result.exitCode).toBe(0);
			if (atSeal === undefined) throw new Error("UNKNOWN: no output chunk reached the callback, so nothing sealed");
			const frozen = JSON.parse(atSeal) as Snapshot;
			console.log(`[cap] freeze: count=${count} frozen.seq=${frozen.seq} frozen.history=${frozen.history?.length}`);
			// The seal came before the run's end (else this row tests nothing), and the run went on after it.
			expect(frozen.status).toBeUndefined();
			expect(chunks.join("")).toContain("last");
			expect(trace.snapshot()).toBe(atSeal);
			expect(trace.version()).toBe(version);
			const history = (frozen.history ?? []) as unknown as Event[];
			expect(outputText(history)).not.toContain("last");
			const document = readSealed(where.historyPath);
			expect(count).toBe(String(document.history.length));
			expect(document.seq).toBe(frozen.seq);
			expect(document.history).toEqual(history);
		},
		TIMEOUT_MS,
	);
});

describe("the trace artifact's cap", () => {
	/** The uncapped run of `loop(LONG)`: the run's whole history. */
	let whole: Event[];

	beforeAll(async () => {
		const ran = await run(loop(LONG));
		expect(ran.trace.sealHistory()).toMatch(/^[1-9][0-9]*$/);
		whole = readSealed(ran.historyPath).history;
		expect(outputText(whole)).toBe(loopOutput(LONG));
	}, TIMEOUT_MS);

	/**
	 * Seal `capped` and check head + gap + tail against the whole run: the head is the run's first `after` events and
	 * takes at most half the cap, the tail its last ones, the gap counted once under `artifactBytes`; the snapshot after
	 * the seal is the sealed state. Within the cap unless only the newest event is left (`withinCap: false`).
	 */
	function expectHeadGapTail(capped: Run, maxBytes: number, withinCap = true) {
		const count = capped.trace.sealHistory();
		const state = JSON.parse(capped.trace.snapshot()) as Snapshot;
		const document = readSealed(capped.historyPath);
		const bytes = size(capped.historyPath) + size(capped.indexPath);
		console.log(
			`[cap] maxBytes=${maxBytes}: whole=${whole.length} events=${document.history.length} artifact+index=${bytes} historyDropped=${JSON.stringify(document.historyDropped)}`,
		);
		expect(isShellTrace(document)).toBe(true);
		if (withinCap) expect(bytes).toBeLessThanOrEqual(maxBytes);
		expect(count).toBe(String(document.history.length));
		expect(document.history.length).toBeLessThan(whole.length);
		const gap = whole.length - document.history.length;
		const drops = document.historyDropped ?? [];
		expect(drops).toHaveLength(1);
		const [drop] = drops;
		expect(drop.limit).toBe("artifactBytes");
		expect(drop.max).toBe(String(maxBytes));
		expect(drop.events).toBe(String(gap));
		expect(drop.after).toMatch(DECIMAL);
		const head = Number(drop.after);
		const tail = document.history.length - head;
		expect(tail).toBeGreaterThan(0);
		expect(document.history.slice(0, head).map(untimed)).toEqual(whole.slice(0, head).map(untimed));
		expect(document.history.slice(head).map(untimed)).toEqual(whole.slice(whole.length - tail).map(untimed));
		expect(document.historyTruncated).toBe(true);
		// The snapshot after the seal: the trailer's seq and drops, the tail as its history, the head as spilled.
		expect(state.seq).toBe(document.seq);
		expect(state.historyDropped).toEqual(document.historyDropped);
		expect(state.history as unknown as Event[]).toEqual(document.history.slice(head));
		expect(Number(state.historySpilled ?? "0")).toBe(head);
		const index = expectIndexed(capped.historyPath, capped.indexPath, document.history);
		const headBytes = head === 0 ? 0 : index[head - 1].offset + index[head - 1].len + RECORD * head;
		expect(headBytes).toBeLessThanOrEqual(Math.floor(maxBytes / 2));
		if (head !== 0) expect(index[head].offset).toBe(index[head - 1].offset + index[head - 1].len + 1);
		// The tail is the newest retained events that fit: the next older retained one, with its record and comma, would
		// not have.
		const retained = (capped.live.history ?? []) as unknown as Event[];
		if (tail < retained.length) {
			const next = JSON.stringify(retained[retained.length - tail - 1]);
			expect(bytes + Buffer.byteLength(next) + RECORD + 1).toBeGreaterThan(maxBytes);
		}
		return { document, state, head, tail, gap, index };
	}

	it(
		"Z1: a 1 MiB cap keeps the artifact and its index within 1 MiB, the run's head, its tail and the gap's count",
		async () => {
			const cap = 1024 * 1024;
			const capped = await run(loop(LONG), { maxBytes: cap });
			const { document, head, gap } = expectHeadGapTail(capped, cap);
			expect(head).toBeGreaterThan(0);
			expect(outputText(document.history.slice(0, head))).toMatch(/^line-0000-/);
			expect(outputText(document.history.slice(head)).endsWith(`line-${LONG - 1}-${FILLER}\n`)).toBe(true);
			const missing = outputText(whole.slice(head, head + gap));
			expect(outputText(document.history.slice(0, head)) + missing + outputText(document.history.slice(head))).toBe(
				loopOutput(LONG),
			);
		},
		TIMEOUT_MS,
	);

	it(
		"a 256 KiB cap keeps a head from the run's first event",
		async () => {
			const cap = 256 * 1024;
			const capped = await run(loop(LONG), { maxBytes: cap });
			const { document, head, index } = expectHeadGapTail(capped, cap);
			expect(head).toBeGreaterThan(0);
			expect(document.history[0].seq).toBe(whole[0].seq);
			expect(index[0].offset).toBe(PREFIX.length);
			expect(index[0].tNs).toBe(0);
		},
		TIMEOUT_MS,
	);

	it(
		"a 1-byte cap: no head, and the artifact holds the trailer and the run's newest event",
		async () => {
			const capped = await run(loop(LONG), { maxBytes: 1 });
			const { document, head, tail } = expectHeadGapTail(capped, 1, false);
			expect(fs.existsSync(capped.historyPath)).toBe(true);
			expect(head).toBe(0);
			expect(tail).toBe(1);
			expect(document.historyDropped?.[0]?.after).toBe("0");
			expect(document.history[0].seq).toBeGreaterThan(1);
			expect(untimed(document.history[0])).toEqual(untimed(whole[whole.length - 1]));
			expect(size(capped.indexPath)).toBe(RECORD);
		},
		TIMEOUT_MS,
	);
});
