/**
 * Each core session reducer, and the branch-time reducer an extension declares (`session-reducers-extension.ts`),
 * against the reader it replaces, on the two committed generators of generated sessions (`zz-r3-fuzz.test.ts`,
 * `resume-record-review2-fable-fuzz.test.ts`), both recall modes. At every compaction, and at the end for every
 * compaction still on the leaf's path, each reducer's answer for each of its queries is read three ways
 * (`compareRecordReads`): folded from `init()` over every entry, which must equal the reader over the whole session;
 * from the record the session wrote (built on the previous record) plus the entries from the cut on; and from a record
 * built from every entry plus the same entries. A record read equals the reader, or throws
 * `SessionHistoryNotLoadedError` (counted by reducer, reason and record), never another answer. At the same points,
 * the reads the open-time call sites make through reducers (`compareCallSites`) are compared with the readers those
 * call sites read before. The generators stamp entries and the times they write from one clock (`stepTime`).
 * `REDUCER_FIRST`/`REDUCER_LAST` pick the seeds; `REDUCER_REPORT` names a file the counts are written to.
 *
 * The comparison runs in a `bun test` process of its own (`runComparison`): this file again, with
 * `OMP_TEST_REDUCER_COMPARE_CHILD=1`. Each row here reads its own row of that process's JUnit report. That process's
 * RSS, read after every compaction, is bounded by `RSS_BUDGET` from the process's start: what its imports and setup
 * keep counts against it, and no file that ran before this one in the same `bun test` (sami-checks runs a whole ts-ca
 * shard in one) can spend it.
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { dirname } from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { placementOfEntry } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { entriesAfterLatestReset } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	fullReadSessionReducer,
	readSessionReducer,
	reducerResumeBase,
	registerSessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	BRANCH_TIME_CASE,
	callSiteAnswers,
	callSiteReaders,
	compareRecordReads,
	readerComparisons,
	recordTail,
} from "./reducer-readers";
import * as r2 from "./resume-record-generated-fixture";
import { branchTimeReducer } from "./session-reducers-extension";
import * as r3 from "./resume-record-sequence-fixture";

/** RSS once this file's imports have loaded: in the comparison process, what its setup holds before any case. */
const rssAtLoad = process.memoryUsage.rss();
/** Set in the process `runComparison` starts, which runs the comparison. */
const COMPARISON_PROCESS_ENV = "OMP_TEST_REDUCER_COMPARE_CHILD";
const inComparisonProcess = process.env[COMPARISON_PROCESS_ENV] === "1";
if (inComparisonProcess) {
	registerSessionReducer(branchTimeReducer, { owner: `${import.meta.dir}/session-reducers-extension.ts` });
}
const first = Number(process.env.REDUCER_FIRST ?? 1);
const last = Number(process.env.REDUCER_LAST ?? 1000);
/** `dateCwdAnswered`: the compactions where the branch holds a date and cwd reminder placement since its last `/clear`. */
const comparisons = { compactions: 0, reads: 0, dateCwdAnswered: 0, dateCwdPlacements: 0 };
/** Typed errors by `reducer / reason / record`. */
const fences = new Map<string, number>();
/**
 * The call sites' reads from a compaction's record, those the record could not serve by reducer, and by answer the
 * compactions where the reader's answer was not empty (not `undefined`, `false` or an empty list).
 */
const callSites = { reads: 0, fenced: {} as Record<string, number>, nonEmpty: {} as Record<string, number> };
let peakRss = 0;
let rssReadCount = 0;
/** RSS reads by generator, so that a row whose case read none says so. */
const rssReads: Record<string, number> = {};
/**
 * The most RSS the comparison process may hold at any compaction, counted from the process's start. In 12 clean runs
 * on the cluster harness (32 CPUs) this process peaked at 380.0-393.0 MiB (252.4-259.4 MiB once its imports had
 * loaded), and a GitHub ubuntu-24.04 runner read 392.7 MiB in sami-checks' ts-ca shard 8; the budget adds a margin of
 * 119 MiB, 30% of the highest harness peak. A session manager that keeps the resume record of every second compaction
 * crosses it at about compaction 13,000 to 16,000 of the 49,625, and reaches 1,011 MiB by the end.
 */
const RSS_BUDGET = 512 * 1024 * 1024;

if (inComparisonProcess) {
	beforeAll(() => {
		setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	});
	afterAll(async () => {
		setSystemTime();
		expect(readerComparisons.size, "independent reader comparisons must run").toBeGreaterThan(0);
		for (const [key, coverage] of readerComparisons) {
			expect(coverage.full, `${key}: full-history oracle coverage`).toBeGreaterThan(0);
			expect(coverage.resumed + coverage.fenced, `${key}: record answer or typed fence coverage`).toBeGreaterThan(0);
		}
		const summary = {
			first,
			last,
			...comparisons,
			callSites,
			readerComparisons: Object.fromEntries(readerComparisons),
			fences: Object.fromEntries([...fences].sort(([a], [b]) => (a < b ? -1 : 1))),
			rssAtLoad,
			peakRss,
			rssBudget: RSS_BUDGET,
			rssReads,
		};
		console.log(JSON.stringify(summary));
		if (process.env.REDUCER_REPORT)
			await Bun.write(process.env.REDUCER_REPORT, `${JSON.stringify(summary, null, 2)}\n`);
	});
}

function observeMemory(): void {
	const rss = process.memoryUsage.rss();
	rssReadCount++;
	peakRss = Math.max(peakRss, rss);
	if (rss > RSS_BUDGET) {
		throw new Error(
			`Reducer comparison process holds ${rss} B of RSS, over its budget of ${RSS_BUDGET} B (${rssAtLoad} B at load)`,
		);
	}
}

function compareCompaction(session: SessionManager, compactionId: string, label: string): void {
	const result = compareRecordReads(session, compactionId, label, { extensions: [BRANCH_TIME_CASE] });
	comparisons.reads += result.reads;
	for (const fence of result.fences) fences.set(fence, (fences.get(fence) ?? 0) + 1);
	comparisons.compactions++;
	const placements = entriesAfterLatestReset(session.getBranch()).filter(entry => placementOfEntry(entry)).length;
	if (placements > 0) comparisons.dateCwdAnswered++;
	comparisons.dateCwdPlacements += placements;
	compareCallSites(session, compactionId, label);
	observeMemory();
}

/**
 * The call sites' reads against the readers they replace, read two ways: through `SessionManager.readReducer`, as the
 * call sites read them (from the newest record on the branch plus the entries from its cut on, a read past what the
 * record retains folding every entry); and from `compactionId`'s record plus the entries from its cut on, where a read
 * the record cannot serve is counted and folds every entry, as a resume does.
 */
function compareCallSites(session: SessionManager, compactionId: string, label: string): void {
	const now = Date.now();
	const expected = callSiteReaders(session.getBranch(), now);
	for (const [name, answer] of Object.entries(expected)) {
		if (answer === undefined || answer === false || (Array.isArray(answer) && answer.length === 0)) continue;
		callSites.nonEmpty[name] = (callSites.nonEmpty[name] ?? 0) + 1;
	}
	const managed = callSiteAnswers((reducer, query) => session.readReducer(reducer, query, now));
	if (!Bun.deepEquals(managed, expected))
		expect(managed, `${label}: call sites through readReducer`).toEqual(expected);
	const { tail, tailPath } = recordTail(session, compactionId);
	if (!reducerResumeBase(tail, tailPath, now, session.getSessionId())) return;
	const resumed = callSiteAnswers((reducer, query) => {
		callSites.reads++;
		try {
			return readSessionReducer(reducer, tail, tailPath, now, query, session.getSessionId());
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			callSites.fenced[reducer.id] = (callSites.fenced[reducer.id] ?? 0) + 1;
			return fullReadSessionReducer(reducer, session.getEntries(), session.getBranch(), now, query);
		}
	});
	if (!Bun.deepEquals(resumed, expected)) expect(resumed, `${label}: call sites from the record`).toEqual(expected);
}

interface Rng {
	next(): number;
	int(n: number): number;
	pick<T>(list: readonly T[]): T;
}
interface Generator {
	seeded(seed: number): Rng;
	compact(session: SessionManager, random: Rng, step: number): string;
	appendRandom(session: SessionManager, random: Rng, step: number, hidden: boolean): void;
}

function compareSeeds(generator: Generator, name: string): void {
	const readsBefore = rssReadCount;
	for (let seed = first; seed <= last; seed++) {
		for (const hidden of [false, true]) {
			const random = generator.seeded(seed);
			const session = SessionManager.inMemory();
			session.appendModelChange("anthropic/a");
			for (let step = 1; step <= 90; step++) {
				if (step % 15 === 0 || random.int(30) === 0) {
					const id = generator.compact(session, random, step);
					compareCompaction(session, id, `${name} seed=${seed} hidden=${hidden} step=${step}`);
				} else {
					generator.appendRandom(session, random, step, hidden);
				}
			}
			const path = session.getBranch();
			const cuts = path.flatMap((entry, index) =>
				entry.type === "compaction" ? [{ id: entry.id, cut: compactionKeptStart(path, entry, index) }] : [],
			);
			cuts.forEach(({ id, cut }, index) => {
				if (!cuts.slice(index + 1).some(later => later.cut < cut)) {
					compareCompaction(session, id, `${name} seed=${seed} hidden=${hidden} grown tail`);
				}
			});
		}
		if (seed % 25 === 0) Bun.gc(true);
	}
	rssReads[name] = rssReadCount - readsBefore;
	console.log(JSON.stringify({ generator: name, first, last, ...comparisons, peakRss }));
}

/**
 * What the comparison process left: its exit, its output, its JUnit rows by name (the failure, or `undefined` for a row
 * that passed) and the summary its `afterAll` printed.
 */
interface ComparisonRun {
	exitCode: number;
	signalCode: string | null;
	output: string;
	rows: Map<string, string | undefined>;
	summary: { rssReads?: Record<string, number> } | undefined;
}
/** One comparison process for both rows, so its RSS covers both generators, as this file's one process did before. */
let comparisonRun: Promise<ComparisonRun> | undefined;
/** Below the rows' own timeout, so that a stuck comparison process is killed and its row says so. */
const COMPARISON_DEADLINE_MS = 3_300_000;

/**
 * Runs this file's cases in a `bun test` process of its own, from the package's directory so that its bunfig.toml
 * preload applies, with a JUnit report to read the rows from. Prints the comparison's summary lines, so that this
 * process's log holds its counts and RSS.
 */
async function runComparison(): Promise<ComparisonRun> {
	using dir = TempDir.createSync("@omp-reducer-compare-");
	const report = dir.join("comparison.junit.xml");
	const child = Bun.spawn(
		[process.execPath, "test", import.meta.path, "--reporter=junit", `--reporter-outfile=${report}`],
		{
			cwd: dirname(dirname(import.meta.dir)),
			env: { ...process.env, [COMPARISON_PROCESS_ENV]: "1" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: COMPARISON_DEADLINE_MS,
			killSignal: "SIGKILL",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const output = `${stdout}\n${stderr}`;
	const lines = output.split("\n");
	for (const line of lines) if (line.startsWith('{"generator":') || line.startsWith('{"first":')) console.log(line);
	const summary = lines.findLast(line => line.startsWith('{"first":'));
	const xml = (await Bun.file(report).exists()) ? await Bun.file(report).text() : "";
	const rows = new Map<string, string | undefined>();
	for (const [, attributes, body = ""] of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>(.*?)<\/testcase>)/gs)) {
		const name = /\bname="([^"]*)"/.exec(attributes)?.[1];
		if (name !== undefined) rows.set(name, junitFailure(body));
	}
	return { exitCode, signalCode: child.signalCode, output, rows, summary: summary ? JSON.parse(summary) : undefined };
}

/** The text of a JUnit testcase's failure or error, or `undefined` when the testcase holds neither. */
function junitFailure(body: string): string | undefined {
	if (!/<(?:failure|error)\b/.test(body)) return undefined;
	const message = /\bmessage="([^"]*)"/.exec(body)?.[1];
	const text = body.replace(/<[^>]*>/g, "").trim() || message || "a failure with no text";
	return text
		.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/**
 * Passes when the comparison process's row `row` passed and its case read the process's RSS. A row the report lacks,
 * or a case that read no RSS, is UNKNOWN and fails; so does an exit with no failed row (a hook, or an error outside any
 * case).
 */
async function expectComparisonRow(row: string, generator: string): Promise<void> {
	comparisonRun ??= runComparison();
	const run = await comparisonRun;
	const tail = run.output.slice(-6000);
	if (run.signalCode !== null) {
		throw new Error(
			`The comparison process ended on ${run.signalCode} (deadline ${COMPARISON_DEADLINE_MS} ms): ${tail}`,
		);
	}
	if (!run.rows.has(row)) {
		throw new Error(`UNKNOWN: the comparison process's report holds no row "${row}" (exit ${run.exitCode}): ${tail}`);
	}
	const failure = run.rows.get(row);
	if (failure !== undefined) throw new Error(`"${row}" failed in the comparison process: ${failure.slice(0, 4000)}`);
	if (run.exitCode !== 0 && ![...run.rows.values()].some(other => other !== undefined)) {
		throw new Error(`The comparison process exited ${run.exitCode} with no failed row: ${tail}`);
	}
	if (!((run.summary?.rssReads?.[generator] ?? 0) > 0)) {
		throw new Error(`UNKNOWN: the comparison process's summary shows no RSS read in the ${generator} case: ${tail}`);
	}
}

const CASES = [
	{ row: "on the r3 generator", generator: "r3", source: r3 },
	{ row: "on the fable generator", generator: "fable", source: r2 },
];

describe("session reducers against the readers they replace", () => {
	for (const { row, generator, source } of CASES) {
		it(
			row,
			() => (inComparisonProcess ? compareSeeds(source, generator) : expectComparisonRow(row, generator)),
			3_600_000,
		);
	}
});
