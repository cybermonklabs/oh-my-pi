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
 * `OMP_TEST_REDUCER_COMPARE_CHILD=1`. Each row here reads its own row of that process's JUnit report. Two bounds hold
 * in that process, so that what its imports and setup keep counts, and no file that ran before this one in the same
 * `bun test` (sami-checks runs a whole ts-ca shard in one) can spend them:
 * - its RSS high-water mark (`maxRss`, read after every compaction, at each case's end and at the end of the process's
 *   `afterAll`, and checked against its own `VmHWM`) stays within `RSS_BUDGET`, so memory taken and given back
 *   between two reads counts as well;
 * - after a full collection at every 25th seed and after the last, the resume records still reachable
 *   (`reachableRecords`) stay within `RETAINED_RECORD_LIMIT`. The count follows each record's reducer states
 *   (`resume.reducers`), not what they hold: a store that keeps copies of records is bounded by `RSS_BUDGET` alone.
 *   A store that keeps the records themselves surely passes while it keeps 40 or fewer (the limit, less the most that a
 *   clean run leaves reachable, 24), but 40 is not where it fails: it fails at a collection where it keeps more than
 *   the limit less what a clean run leaves reachable there (8 to 24 in the clean runs), so more than 40 to 56.
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { readFileSync } from "node:fs";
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

/**
 * This process's RSS high-water mark in bytes (`ru_maxrss`). Linux carries into it the high-water mark of the memory
 * the process had before its exec, which `runComparison` keeps to a shell's few MiB.
 */
function maxRss(): number {
	return process.resourceUsage().maxRSS * 1024;
}

/**
 * `VmHWM` from /proc/self/status in bytes: the high-water mark of this process's memory since its exec, which no
 * earlier process raises; `undefined` where the file has no such line (not Linux).
 */
function vmHwm(): number | undefined {
	let status: string;
	try {
		status = readFileSync("/proc/self/status", "utf8");
	} catch {
		return undefined;
	}
	const kib = /^VmHWM:\s+(\d+) kB$/m.exec(status)?.[1];
	return kib === undefined ? undefined : Number(kib) * 1024;
}

/** RSS once this file's imports have loaded: in the comparison process, what its setup holds before any case. */
const rssAtLoad = process.memoryUsage.rss();
/** Read in this order: a mark of this process's own reads at most the `VmHWM` read after it. */
const maxRssAtLoad = maxRss();
const vmHwmAtLoad = vmHwm();
/**
 * How far `maxRss()` may read above the `VmHWM` read after it while both are this process's own mark: both sum the
 * kernel's per-CPU RSS counters, which each lag by up to 64 pages per CPU on a 32-CPU node (8 MiB). In 12 clean runs
 * `maxRss()` read 1.7 to 4.3 MB below `VmHWM` at load and the same at each case's end; a process that bun started
 * directly while bun held 1 GiB read 1,088,757,760 B above it.
 */
const OWN_PEAK_SLACK = 8 * 1024 * 1024;
/**
 * Why `maxRss()` is not this process's own mark, so that a reading over the budget could be another process's peak:
 * `undefined` when it is, and where no `VmHWM` can say.
 */
const peakNotOwn =
	vmHwmAtLoad !== undefined && maxRssAtLoad > vmHwmAtLoad + OWN_PEAK_SLACK
		? `UNKNOWN: this process's maxRSS read ${maxRssAtLoad} B at load against its own VmHWM of ${vmHwmAtLoad} B: it holds the mark of the process that started it`
		: undefined;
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
let peakReadCount = 0;
/**
 * A case's high-water mark reads, the resume records its sessions wrote, its full collections, and `maxRss()` and
 * `VmHWM` read next to each other when it ended.
 */
interface CaseReading {
	peakReads: number;
	records: number;
	collections: number;
	maxRssAtEnd?: number;
	vmHwmAtEnd?: number;
}
/** By generator, so that a row whose case read none says so. */
const cases: Record<string, CaseReading> = {};
/**
 * The most RSS the comparison process may reach (its high-water mark), counted from the process's start. In 12 clean
 * runs on the cluster harness (32 CPUs) its high-water mark read 381.5 to 390.9 MiB (254.2 to 259.6 MiB once its
 * imports had loaded), and GitHub ubuntu-24.04 runners read up to 396.1 MiB, sampled at each compaction, in
 * sami-checks' ts-ca shard 8. The budget is 121 MiB, 31%, over the highest harness reading. Without the retention
 * check, a session manager that keeps the resume record of every second compaction reaches it at about compaction
 * 13,100 of the 49,625.
 */
const RSS_BUDGET = 512 * 1024 * 1024;
/**
 * Resume records registered as their sessions end, and those the registry has seen collected since. A record counts as
 * reachable until its reducer states (`resume.reducers`) are collected: the record a compaction holds
 * (`holdResumeRecord` sets `compaction.resume`) and the record the session built and handed to it share that one
 * object, so a record kept through either stays counted.
 */
const records = { held: 0, collected: 0 };
const recordCollection = new FinalizationRegistry<undefined>(() => {
	records.collected++;
});
/** The resume records still reachable after the comparison's full collections: the most, and after the last. */
const retention = { max: 0, last: 0 };
/**
 * The most resume records that may stay reachable after a full collection. In the same 12 runs at most 24 stayed
 * reachable (13 in the r3 case, 8 to 10 after the last collection), of 35,172 written. A session manager that keeps
 * every 32nd record fails at r3 seed 125, with 69 reachable; over the 1,000 seeds, one that keeps every 512th fails at
 * fable seed 650, with 66, and one that keeps every 1,024th (34 records) passes, with at most 48.
 */
const RETAINED_RECORD_LIMIT = 64;
/**
 * How long the comparison process's `afterAll` waits at its end. bun test exits once its hooks end, so a timer the
 * cases or the hook left behind would never run, and one that throws would fail nothing. A timer due within this
 * window runs, and a throw from it fails the process, which fails both rows and names the error; one due later is not
 * seen.
 */
const TIMER_DRAIN_MS = 1_000;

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
			maxRssAtLoad,
			vmHwmAtLoad: vmHwmAtLoad ?? "UNKNOWN: no VmHWM in /proc/self/status",
			peakRss,
			rssBudget: RSS_BUDGET,
			records,
			retention,
			retainedRecordLimit: RETAINED_RECORD_LIMIT,
			cases,
		};
		console.log(JSON.stringify(summary));
		if (process.env.REDUCER_REPORT)
			await Bun.write(process.env.REDUCER_REPORT, `${JSON.stringify(summary, null, 2)}\n`);
		// The timers the comparison left behind run here (`TIMER_DRAIN_MS`); no condition to await can say when.
		await Bun.sleep(TIMER_DRAIN_MS);
		// The process's high-water mark over its whole life: what the hook and those timers took counts too. A case that
		// read a mark over the budget has failed and named it, and a later read of that same mark can be up to
		// `OWN_PEAK_SLACK` higher (the counters' lag), so only a mark above that is one that no case named.
		const lifeMaxRss = maxRss();
		const lifeVmHwm = vmHwm();
		const lifePeak = Math.max(lifeMaxRss, lifeVmHwm ?? 0);
		const namedPeak = peakRss > RSS_BUDGET ? peakRss + OWN_PEAK_SLACK : RSS_BUDGET;
		if (lifePeak > namedPeak) {
			throw new Error(
				`Reducer comparison process's RSS high-water mark was ${lifePeak} B (maxRSS ${lifeMaxRss} B; VmHWM ${lifeVmHwm ?? "unread"} B) at the end of its afterAll, over its budget of ${RSS_BUDGET} B (the cases read at most ${peakRss} B)`,
			);
		}
	});
}

/** Reads the process's high-water mark after a compaction: over `RSS_BUDGET`, the case fails. */
function observeMemory(): void {
	const peak = maxRss();
	peakReadCount++;
	peakRss = Math.max(peakRss, peak);
	if (peak > RSS_BUDGET) {
		throw new Error(
			`Reducer comparison process reached ${peak} B of RSS (maxRSS; VmHWM ${vmHwm() ?? "unread"} B), over its budget of ${RSS_BUDGET} B (${rssAtLoad} B at load, ${process.memoryUsage.rss()} B now)`,
		);
	}
}

/**
 * The resume records still reachable after a full collection: those registered less those the registry has seen
 * collected. Its callbacks run on the turns after the collection, so this waits until two turns read the same count.
 */
async function reachableRecords(): Promise<number> {
	Bun.gc(true);
	let reachable = Number.NaN;
	for (let turn = 0; turn < 10; turn++) {
		await Bun.sleep(0);
		const now = records.held - records.collected;
		if (now === reachable) break;
		reachable = now;
	}
	return reachable;
}

/** Collects fully and fails when more resume records than `RETAINED_RECORD_LIMIT` are still reachable. */
async function checkRetention(own: CaseReading, name: string, seed: number): Promise<void> {
	const reachable = await reachableRecords();
	own.collections++;
	retention.max = Math.max(retention.max, reachable);
	retention.last = reachable;
	if (reachable > RETAINED_RECORD_LIMIT) {
		throw new Error(
			`${reachable} of the ${records.held} resume records written so far are still reachable after a full collection at ${name} seed ${seed}, over the limit of ${RETAINED_RECORD_LIMIT}: something keeps records past their session`,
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

async function compareSeeds(generator: Generator, name: string): Promise<void> {
	if (peakNotOwn) throw new Error(peakNotOwn);
	const peakBefore = maxRss();
	if (peakBefore > RSS_BUDGET) {
		throw new Error(
			`UNKNOWN: this process's RSS high-water mark was ${peakBefore} B, over its budget of ${RSS_BUDGET} B, before the ${name} case began, so the case cannot read a peak of its own`,
		);
	}
	const own: CaseReading = { peakReads: 0, records: 0, collections: 0 };
	cases[name] = own;
	const readsBefore = peakReadCount;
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
			for (const entry of session.getEntries()) {
				if (entry.type !== "compaction" || !entry.resume) continue;
				recordCollection.register(entry.resume.reducers, undefined);
				records.held++;
				own.records++;
			}
		}
		if (seed % 25 === 0 || seed === last) await checkRetention(own, name, seed);
	}
	own.peakReads = peakReadCount - readsBefore;
	if (own.records === 0) throw new Error(`UNKNOWN: the ${name} case's sessions wrote no resume record to count`);
	own.maxRssAtEnd = maxRss();
	own.vmHwmAtEnd = vmHwm();
	if (own.vmHwmAtEnd !== undefined && Math.abs(own.maxRssAtEnd - own.vmHwmAtEnd) > OWN_PEAK_SLACK) {
		throw new Error(
			`UNKNOWN: this process's maxRSS (${own.maxRssAtEnd} B) and VmHWM (${own.vmHwmAtEnd} B) differ by more than ${OWN_PEAK_SLACK} B`,
		);
	}
	// What the case took after its last compaction (its last collection, the registration loop) counts too.
	const endPeak = Math.max(own.maxRssAtEnd, own.vmHwmAtEnd ?? 0);
	peakRss = Math.max(peakRss, endPeak);
	if (endPeak > RSS_BUDGET) {
		throw new Error(
			`Reducer comparison process's RSS high-water mark was ${endPeak} B (maxRSS ${own.maxRssAtEnd} B; VmHWM ${own.vmHwmAtEnd ?? "unread"} B) at the end of the ${name} case, over its budget of ${RSS_BUDGET} B (${rssAtLoad} B at load, ${process.memoryUsage.rss()} B now)`,
		);
	}
	console.log(JSON.stringify({ generator: name, first, last, ...comparisons, peakRss, records, retention, own }));
}

/**
 * One testcase of the comparison process's JUnit report: its name, its `classname` (the describe block or file it ran
 * in) and its failure, or `undefined` when it passed.
 */
interface JunitRow {
	name: string;
	classname: string | undefined;
	failure: string | undefined;
}
/**
 * What the comparison process left: its exit, whether its deadline killed it, its output, every testcase of its JUnit
 * report in the report's order (bun names each hook that throws `(unnamed)`, so one name can hold several failures)
 * and the summary its `afterAll` printed.
 */
interface ComparisonRun {
	exitCode: number;
	signalCode: string | null;
	timedOut: boolean;
	output: string;
	rows: JunitRow[];
	summary: { cases?: Record<string, { peakReads?: number; records?: number; collections?: number }> } | undefined;
}
/** One comparison process for both rows, so its RSS covers both generators, as this file's one process did before. */
let comparisonRun: Promise<ComparisonRun> | undefined;
/** Below the rows' own timeout, so that a stuck comparison process is killed and its row says so. */
const COMPARISON_DEADLINE_MS = 3_300_000;
/**
 * The shell script `runComparison` starts the comparison process with: the shell forks the process, so that it starts
 * from the shell's memory and not from bun's, waits for it, and kills it on SIGTERM (the deadline), SIGINT or SIGHUP.
 * The script exits as the process did.
 */
const FORK_AND_WAIT = 'trap \'kill -KILL "$child" 2>/dev/null; exit 137\' TERM INT HUP; "$@" & child=$!; wait "$child"';

/**
 * Runs this file's cases in a `bun test` process of its own, from the package's directory so that its bunfig.toml
 * preload applies, with a JUnit report to read the rows from. Prints the comparison's summary lines, so that this
 * process's log holds its counts and memory. A process that bun starts itself shares bun's memory until its exec, and
 * Linux keeps the high-water mark of that memory in the new program's `ru_maxrss` (in sami-checks' ts-ca shard 8 it
 * read the shard's 1,540,256 KiB), so `/bin/sh` forks the comparison process instead (`FORK_AND_WAIT`), and the mark
 * it starts from is the shell's. `peakNotOwn` checks that.
 */
async function runComparison(): Promise<ComparisonRun> {
	using dir = TempDir.createSync("@omp-reducer-compare-");
	const report = dir.join("comparison.junit.xml");
	const child = Bun.spawn(
		[
			"/bin/sh",
			"-c",
			FORK_AND_WAIT,
			"sh",
			process.execPath,
			"test",
			import.meta.path,
			"--reporter=junit",
			`--reporter-outfile=${report}`,
		],
		{
			cwd: dirname(dirname(import.meta.dir)),
			env: { ...process.env, [COMPARISON_PROCESS_ENV]: "1" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	let timedOut = false;
	const deadline = setTimeout(() => {
		timedOut = true;
		child.kill("SIGTERM");
	}, COMPARISON_DEADLINE_MS);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	clearTimeout(deadline);
	const output = `${stdout}\n${stderr}`;
	const lines = output.split("\n");
	for (const line of lines) if (line.startsWith('{"generator":') || line.startsWith('{"first":')) console.log(line);
	const summary = lines.findLast(line => line.startsWith('{"first":'));
	const xml = (await Bun.file(report).exists()) ? await Bun.file(report).text() : "";
	const rows: JunitRow[] = [];
	for (const [, attributes, body = ""] of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>(.*?)<\/testcase>)/gs)) {
		const name = /\bname="([^"]*)"/.exec(attributes)?.[1];
		const classname = /\bclassname="([^"]*)"/.exec(attributes)?.[1];
		if (name === undefined) continue;
		rows.push({
			name: unescapeXml(name),
			classname: classname && unescapeXml(classname),
			failure: junitFailure(body),
		});
	}
	return {
		exitCode,
		signalCode: child.signalCode,
		timedOut,
		output,
		rows,
		summary: summary ? JSON.parse(summary) : undefined,
	};
}

/** The text of a JUnit testcase's failure or error, or `undefined` when the testcase holds neither. */
function junitFailure(body: string): string | undefined {
	if (!/<(?:failure|error)\b/.test(body)) return undefined;
	const message = /\bmessage="([^"]*)"/.exec(body)?.[1];
	return unescapeXml(body.replace(/<[^>]*>/g, "").trim() || message || "a failure with no text");
}

/** Text from the JUnit report's XML: its numeric and five named escapes decoded (bun writes `&apos;` for `'`). */
function unescapeXml(text: string): string {
	return text
		.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/**
 * The comparison process's failures outside its named rows: each of its failed JUnit testcases of other names, those
 * that share a name too (bun names every hook that throws `(unnamed)`, a describe block's and the file's alike), and
 * the errors thrown while no test ran (a timer the cases left behind), which bun writes as no testcase, only in its
 * output under "# Unhandled error between tests" and in its count of errors.
 */
function failuresOutsideRows(run: ComparisonRun): string[] {
	const rows = run.rows
		.filter(({ name, failure }) => failure !== undefined && !CASES.some(named => named.row === name))
		.map(({ name, classname, failure }) => `"${name}" in "${classname ?? "unread"}": ${failure?.slice(0, 2000)}`);
	const unhandled = run.output
		.split(/^# Unhandled error between tests$/m)
		.slice(1)
		.map(block => {
			const body = block.split(/^-+$/m)[1] ?? block;
			return `an error outside any test: ${(/^error: (.*)$/m.exec(body)?.[1] ?? body.trim()).slice(0, 2000)}`;
		});
	const counted = Number(/^ (\d+) errors?$/m.exec(run.output)?.[1] ?? 0);
	for (let n = unhandled.length; n < counted; n++) {
		unhandled.push("UNKNOWN: an error outside any test that bun counted and whose output this could not find");
	}
	return [...rows, ...unhandled];
}

/**
 * Passes when the comparison process's row `row` passed, nothing in that process failed outside its named rows, and
 * its case read the process's high-water mark and counted its sessions' resume records after a full collection. A row
 * the report lacks, or a case that read either none, is UNKNOWN and fails. A failure outside the named rows
 * (`failuresOutsideRows`) fails both rows and each names it, whatever else failed; a named row's own failure fails that
 * row alone. A process that exits non-zero with no failure found fails both rows too.
 */
async function expectComparisonRow(row: string, generator: string): Promise<void> {
	comparisonRun ??= runComparison();
	const run = await comparisonRun;
	const tail = run.output.slice(-6000);
	if (run.timedOut || run.signalCode !== null) {
		const end = run.timedOut ? `its deadline of ${COMPARISON_DEADLINE_MS} ms` : run.signalCode;
		throw new Error(`The comparison process ended on ${end}: ${tail}`);
	}
	if (!run.rows.some(({ name }) => name === row)) {
		throw new Error(`UNKNOWN: the comparison process's report holds no row "${row}" (exit ${run.exitCode}): ${tail}`);
	}
	const failure = rowFailure(run, row);
	const outside = failuresOutsideRows(run);
	const alsoOutside = outside.length > 0 ? `; it also failed outside the named rows: ${outside.join("; ")}` : "";
	if (failure !== undefined) {
		throw new Error(`"${row}" failed in the comparison process: ${failure.slice(0, 4000)}${alsoOutside}`);
	}
	if (outside.length > 0) {
		throw new Error(`The comparison process failed outside the named rows: ${outside.join("; ")}: ${tail}`);
	}
	if (run.exitCode !== 0 && CASES.every(named => rowFailure(run, named.row) === undefined)) {
		throw new Error(
			`The comparison process exited ${run.exitCode} with neither named row failed and no other failure found: ${tail}`,
		);
	}
	const own = run.summary?.cases?.[generator];
	if (!((own?.peakReads ?? 0) > 0 && (own?.records ?? 0) > 0 && (own?.collections ?? 0) > 0)) {
		throw new Error(
			`UNKNOWN: the comparison process's summary shows no high-water mark read, resume record or full collection in the ${generator} case: ${tail}`,
		);
	}
}

/** The failure of the comparison process's row `row`: its first failed testcase of that name, if any. */
function rowFailure(run: ComparisonRun, row: string): string | undefined {
	return run.rows.find(({ name, failure }) => name === row && failure !== undefined)?.failure;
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
