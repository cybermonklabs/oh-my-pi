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
 * The default corpus is each generator's seeds 1-25 and every seed of 1-1000 that reaches a line seeds 1-25 do not
 * (`COVERING_SEEDS`). It must reach every typed refusal (`REFUSALS`), every call-site answer that seeds 1-1000 find not
 * empty (`CALL_SITE_ANSWERS`) and a date and cwd placement, or the generator's test fails: a read the corpus stops
 * reaching is a check it stops making. `REDUCER_FIRST`/`REDUCER_LAST` pick a range of seeds instead (`REDUCER_FIRST`
 * alone runs to seed 1000, as before), with no such floor; seeds 1-1000 are the full sweep the corpus was measured
 * against (`REDUCER_LAST=1000`, about 6 minutes). `REDUCER_REPORT` names a file the counts are written to: `first`
 * and `last` as before, and for each generator that ran the seeds it started, counted and named past `first`-`last`.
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
/**
 * Either picks a range of seeds, from seed 0 on, instead of the default corpus; `REDUCER_FIRST` alone still runs to
 * seed 1000. A bound is decimal digits only: a blank, signed or other bound, or a range that names no seed, is refused
 * rather than run as seed 0 or an empty pass. `range` picks the default, not an equality test on an environment
 * variable: `scripts/ci-test-ts.ts` reads that as an assignment and runs the file in its singleton bucket.
 */
const range = process.env.REDUCER_FIRST !== undefined || process.env.REDUCER_LAST !== undefined;
const bound = (value: string | undefined, unset: number): number =>
	value === undefined ? unset : /^\d+$/.test(value) ? Number(value) : Number.NaN;
const first = bound(process.env.REDUCER_FIRST, 1);
const last = bound(process.env.REDUCER_LAST, range ? 1000 : 25);
if (range && !(Number.isSafeInteger(first) && Number.isSafeInteger(last) && first <= last)) {
	const given = ["REDUCER_FIRST", "REDUCER_LAST"]
		.map(name => `${name}=${JSON.stringify(process.env[name])}`)
		.join(" ");
	throw new Error(`${given} (seeds ${first}-${last}) names no seed`);
}
/**
 * The seeds of 1-1000 that reach a line seeds 1-25 do not, all of them, on this line's production code. A hidden
 * recall message that repeats a recall from before the cut, a typed refusal (`recall-entry.ts`): 344 of r3, 721 and
 * 924 of fable. An assistant turn whose unanswered tool calls `buildSessionContext` drops while it keeps the rest of
 * the turn: 501, 942, 983 and 986 of r3. A call id past the twelfth distinct one, which grows the exit diagnostics'
 * table (`exit-diagnostics.ts`): 188 of r3. A default model a context build reads from an assistant reply, no explicit
 * default model change among the entries it read: 462 and 491 of r3, and ten seeds of fable. The thinking level before
 * a model change that a retry-fallback hop reaches back to: seven seeds of r3 and eleven of fable. Measured on
 * 2026-12-29 by a run of seeds 1-1000 that logged the seeds reaching each such line, and by the line coverage and
 * per-file function-hit counts of seeds 1-1000, of seeds 1-25 and of this corpus, which are equal for seeds 1-1000
 * and this corpus.
 */
const COVERING_SEEDS = {
	r3: [183, 188, 326, 344, 349, 390, 462, 491, 501, 763, 784, 909, 942, 983, 986],
	fable: [
		38, 88, 93, 129, 242, 244, 247, 260, 280, 301, 382, 390, 406, 440, 441, 657, 662, 721, 820, 872, 924, 959, 997,
	],
};
type GeneratorName = keyof typeof COVERING_SEEDS;
/** The typed refusals of each generator's seeds 1-1000, as `reducer / reason`; each is reached from both records. */
const REFUSALS: Record<GeneratorName, readonly string[]> = {
	r3: [
		"core.memory-recall / a hidden recall message repeats a recall from before the cut",
		"core.memory-recall / a recall text from before the cut",
		"core.memory-transcript / a first append's tool result from before the cut",
		"core.model-context / compaction <id> keeps an entry from before the cut",
	],
	fable: [
		"core.memory-recall / a hidden recall message repeats a recall from before the cut",
		"core.memory-recall / a recall text from before the cut",
		"core.memory-transcript / a first append's tool result from before the cut",
	],
};
const RECORD_MODES = ["anew", "composed"] as const;
/** The answers of `callSiteAnswers` that are not empty at some compaction of each generator's seeds 1-1000. */
const CALL_SITE_ANSWERS = [
	"restorable",
	"restoreAbort",
	"restoreResults",
	"switchAbort",
	"modelCandidates",
	"hasThinkingEntry",
	"hasServiceTierEntry",
] as const;
/**
 * A seed (both recall modes) took 0.26 s run alone on a loaded 288-core box, and 0.36 s in a cluster pod in this
 * file's ten-file chunk of `bun run test`, which runs each chunk with `--parallel=1` and twelve chunks at once
 * (8f4e9c8e, 2026-12-29). A test gets 2 s a seed, so one that turns about six times slower fails; a timer holds no
 * more than 2^31 - 1 ms.
 */
const MS_PER_SEED = 2_000;
const timeoutOf = (name: GeneratorName): number => Math.min(seedCount(name) * MS_PER_SEED, 2 ** 31 - 1);
/** `dateCwdAnswered`: the compactions where the branch holds a date and cwd reminder placement since its last `/clear`. */
const comparisons = { compactions: 0, reads: 0, dateCwdAnswered: 0, dateCwdPlacements: 0 };
/** Typed errors by `reducer / reason / record`. */
const fences = new Map<string, number>();
/**
 * The call sites' reads from a compaction's record, those the record could not serve by reducer, and by answer the
 * compactions where the reader's answer was not empty (not `undefined`, `false` or an empty list).
 */
const callSites = { reads: 0, fenced: {} as Record<string, number>, nonEmpty: {} as Record<string, number> };
/** What each generator's test ran, for the report: how many seeds it started, and those past `first`-`last`. */
const ran = new Map<GeneratorName, { seeds: number; covering: number[] }>();
let peakRss = 0;

beforeAll(() => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
});
afterAll(async () => {
	setSystemTime();
	const summary = {
		first,
		last,
		generators: Object.fromEntries(ran),
		...comparisons,
		callSites,
		readerComparisons: Object.fromEntries(readerComparisons),
		fences: Object.fromEntries([...fences].sort(([a], [b]) => (a < b ? -1 : 1))),
		peakRss,
		maxRssKiB: process.resourceUsage().maxRSS,
	};
	console.log(JSON.stringify(summary));
	if (process.env.REDUCER_REPORT) await Bun.write(process.env.REDUCER_REPORT, `${JSON.stringify(summary, null, 2)}\n`);
	expect(readerComparisons.size, "independent reader comparisons must run").toBeGreaterThan(0);
	for (const [key, coverage] of readerComparisons) {
		expect(coverage.full, `${key}: full-history oracle coverage`).toBeGreaterThan(0);
		expect(coverage.resumed + coverage.fenced, `${key}: record answer or typed fence coverage`).toBeGreaterThan(0);
	}
	expect(comparisons.compactions, "this file's own comparisons must run").toBeGreaterThan(0);
});

function observeMemory(): void {
	peakRss = Math.max(peakRss, process.memoryUsage.rss());
	if (peakRss > 1536 * 1024 * 1024) throw new Error(`Reducer comparison exceeded 1.5 GiB RSS: ${peakRss}`);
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

/**
 * The seeds of `name`'s corpus in order, one at a time: the range `REDUCER_FIRST`/`REDUCER_LAST` name, else 1-25 and
 * `COVERING_SEEDS`. A range of any width holds no list of its own.
 */
function* seedsOf(name: GeneratorName): IterableIterator<number> {
	for (let seed = first; seed <= last; seed++) yield seed;
	if (range) return;
	for (const seed of COVERING_SEEDS[name]) if (seed < first || seed > last) yield seed;
}

/** How many seeds `name`'s corpus holds, for its timeout. */
function seedCount(name: GeneratorName): number {
	const covering = range ? 0 : COVERING_SEEDS[name].filter(seed => seed < first || seed > last).length;
	return last - first + 1 + covering;
}

/** The counts a generator's test adds to: typed refusals, non-empty call-site answers, placements, compactions. */
interface CoverageCounts {
	readonly fences: ReadonlyMap<string, number>;
	readonly answers: Readonly<Record<string, number>>;
	readonly dateCwd: number;
	readonly compactions: number;
}

function coverageCounts(): CoverageCounts {
	return {
		fences: new Map(fences),
		answers: { ...callSites.nonEmpty },
		dateCwd: comparisons.dateCwdAnswered,
		compactions: comparisons.compactions,
	};
}

/**
 * The floor of what `name`'s corpus must reach, as the run of seeds 1-1000 measured it: every typed refusal from both
 * records, every call-site answer seeds 1-1000 find not empty, and a compaction holding a date and cwd placement. A
 * corpus that stops reaching one of these stops checking it, and would pass in silence. A named seed range claims no
 * floor; every test must compare compactions of its own.
 */
function checkCoverage(name: GeneratorName, before: CoverageCounts): void {
	expect(comparisons.compactions - before.compactions, `${name}: compactions this test compared`).toBeGreaterThan(0);
	if (range) return;
	const wanted = REFUSALS[name].flatMap(reason => RECORD_MODES.map(mode => `${reason} / ${mode}`));
	const refusals = wanted.filter(key => (fences.get(key) ?? 0) === (before.fences.get(key) ?? 0));
	expect(refusals, `${name}: typed refusals its corpus no longer reaches`).toEqual([]);
	const answers = CALL_SITE_ANSWERS.filter(key => (callSites.nonEmpty[key] ?? 0) === (before.answers[key] ?? 0));
	expect(answers, `${name}: call-site answers its corpus no longer reaches`).toEqual([]);
	expect(comparisons.dateCwdAnswered - before.dateCwd, `${name}: compactions holding a placement`).toBeGreaterThan(0);
}

function compareSeeds(generator: Generator, name: GeneratorName): void {
	const counts = { seeds: 0, covering: [] as number[] };
	ran.set(name, counts);
	const before = coverageCounts();
	for (const seed of seedsOf(name)) {
		counts.seeds++;
		if (seed < first || seed > last) counts.covering.push(seed);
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
	console.log(JSON.stringify({ generator: name, seeds: counts.seeds, ...comparisons, peakRss }));
	checkCoverage(name, before);
}

describe("session reducers against the readers they replace", () => {
	it("on the r3 generator", () => compareSeeds(r3, "r3"), timeoutOf("r3"));
	it("on the fable generator", () => compareSeeds(r2, "fable"), timeoutOf("fable"));
});
