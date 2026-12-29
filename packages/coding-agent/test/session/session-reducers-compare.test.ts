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
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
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

registerSessionReducer(branchTimeReducer, { owner: `${import.meta.dir}/session-reducers-extension.ts` });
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
/**
 * The process's RSS after a full collection before the first case: what the process held before this file's work.
 * `bun test` runs many files in one process (sami-checks runs a whole shard so), and the RSS the files before this one
 * left is theirs, so the bound below is on what this file adds to it.
 */
let baselineRss = 0;
let peakGrowth = 0;
/** The most RSS this file's comparisons may add to `baselineRss`. */
const GROWTH_LIMIT = 1024 * 1024 * 1024;

beforeAll(() => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	Bun.gc(true);
	baselineRss = process.memoryUsage.rss();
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
		peakRss,
		baselineRss,
		peakGrowth,
		maxRssKiB: process.resourceUsage().maxRSS,
	};
	console.log(JSON.stringify(summary));
	if (process.env.REDUCER_REPORT) await Bun.write(process.env.REDUCER_REPORT, `${JSON.stringify(summary, null, 2)}\n`);
});

function observeMemory(): void {
	const rss = process.memoryUsage.rss();
	peakRss = Math.max(peakRss, rss);
	peakGrowth = Math.max(peakGrowth, rss - baselineRss);
	if (peakGrowth > GROWTH_LIMIT) {
		throw new Error(`Reducer comparison grew RSS by more than 1 GiB over its start (${baselineRss}): ${peakGrowth}`);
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
	console.log(JSON.stringify({ generator: name, first, last, ...comparisons, peakRss }));
}

describe("session reducers against the readers they replace", () => {
	it("on the r3 generator", () => compareSeeds(r3, "r3"), 3_600_000);
	it("on the fable generator", () => compareSeeds(r2, "fable"), 3_600_000);
});
