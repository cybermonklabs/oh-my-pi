/**
 * A compaction whose span, the entries from the previous usable record's cut (or the session's start) to its own cut,
 * passes RESUME_RECORD_MAX_SPAN_ENTRIES is written without a resume record, with a warning, without reading the
 * entries further back than the limit. A span at the limit gets the record the build always wrote.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	buildResumeRecord,
	RESUME_RECORD_MAX_SPAN_ENTRIES,
	type ResumeRecordSource,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { logger, stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";
import { deterministic, generateEveryKindSession, REOPEN_IDS, registerFoldedCards, user } from "./resume-tail-fixture";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

const START = Date.parse("2026-12-01T00:00:00.000Z");
afterAll(() => setSystemTime());

/** A custom type no carry rule keeps and no reducer folds: its entries only lengthen a span. */
const PAD = "test.span-limit.pad";
registerCarryRule(PAD, "none");

const text = (value: unknown) => stringifyDeepJson(value) ?? "";
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** An in-memory session at the fixed start time, written by `write`, then a kept user message. */
function sessionOf(write: (session: SessionManager) => void): { session: SessionManager; kept: string } {
	setSystemTime(new Date(START));
	const session = SessionManager.inMemory();
	write(session);
	const kept = session.appendMessage({ role: "user", content: "kept", timestamp: START });
	return { session, kept };
}

/** What the writer reads for a compaction about to be appended at `session`'s leaf, keeping `kept`. */
function sourceAt(session: SessionManager, kept: string): ResumeRecordSource {
	const compaction: CompactionEntry = {
		type: "compaction",
		id: `cut-${kept}`,
		parentId: session.getLeafId(),
		timestamp: new Date(START).toISOString(),
		summary: "summary",
		firstKeptEntryId: kept,
		tokensBefore: 1,
	};
	return {
		sessionId: session.getSessionId(),
		entries: session.getEntries(),
		path: session.getBranch(),
		compaction,
		copy: clone,
		now: START,
	};
}

/** The file index of `id` in `session`. */
const indexOf = (session: SessionManager, id: string) => session.getEntries().findIndex(entry => entry.id === id);

let warn: Mock<typeof logger.warn>;
beforeEach(() => {
	warn = spyOn(logger, "warn");
});
afterEach(() => warn.mockRestore());
const recordWarnings = () =>
	warn.mock.calls.filter(([message]) => String(message).startsWith("Compaction written without its resume record"));

describe("a span past the limit", () => {
	it("leaves the record out with a warning, and neither copies nor asks the store mask about any entry", () => {
		const { session, kept } = sessionOf(session => {
			for (let index = 0; index < 50; index++) session.appendCustomEntry(PAD, { n: index });
		});
		const span = indexOf(session, kept);
		let copies = 0;
		let asked = 0;
		const source: ResumeRecordSource = {
			...sourceAt(session, kept),
			copy: entry => {
				copies++;
				return clone(entry);
			},
			maskChanged: () => {
				asked++;
				return false;
			},
			maxSpanEntries: span - 1,
		};

		const record = buildResumeRecord(source);

		expect({ record, copies, asked }).toEqual({ record: undefined, copies: 0, asked: 0 });
		expect(recordWarnings()).toEqual([
			[
				`Compaction written without its resume record: its span of ${span} entries passes the limit of ${span - 1}`,
				{ spanEntries: span, limitEntries: span - 1, compactionId: source.compaction.id },
			],
		]);
	});
});

describe("a span at the limit", () => {
	it("gets the record a build without the limit writes, byte for byte", () => {
		const { session, kept } = sessionOf(session => {
			for (let index = 0; index < 50; index++) session.appendCustomEntry(PAD, { n: index });
			session.appendCustomEntry("test.span-limit.carried", { carried: true });
		});
		const span = indexOf(session, kept);
		const source = sourceAt(session, kept);

		const record = buildResumeRecord({ ...source, maxSpanEntries: span });
		const unlimited = buildResumeRecord({ ...source, maxSpanEntries: Number.POSITIVE_INFINITY });

		expect(record).toBeDefined();
		expect(record?.carried.map(({ entry }) => entry.id)).toHaveLength(1);
		expect(text(record)).toBe(text(unlimited));
		expect(recordWarnings()).toEqual([]);
	});
});

describe("a session with a usable earlier record", () => {
	it("gets its record for a short new span, though the whole session is far past the limit", () => {
		const limit = 20;
		const { session, kept } = sessionOf(session => {
			for (let round = 0; round < 10; round++) {
				for (let index = 0; index < 10; index++) session.appendCustomEntry(PAD, { round, n: index });
				const cut = session.appendMessage({ role: "user", content: `round ${round}`, timestamp: START });
				const id = session.appendCompaction(`summary ${round}`, undefined, cut, 1);
				expect((session.getEntry(id) as CompactionEntry).resume).toBeDefined();
			}
			for (let index = 0; index < 10; index++) session.appendCustomEntry(PAD, { n: index });
		});
		const source = sourceAt(session, kept);
		expect(indexOf(session, kept)).toBeGreaterThan(5 * limit);

		const record = buildResumeRecord({ ...source, maxSpanEntries: limit });

		expect(record).toBeDefined();
		expect(text(record)).toBe(text(buildResumeRecord({ ...source, maxSpanEntries: Number.POSITIVE_INFINITY })));
		expect(recordWarnings()).toEqual([]);
	});

	it("leaves the record out for a long new span without reading the earlier record or any entry body in it", () => {
		let earlierCut = "";
		const { session, kept } = sessionOf(session => {
			earlierCut = session.appendMessage({ role: "user", content: "earlier", timestamp: START });
			const id = session.appendCompaction("earlier summary", undefined, earlierCut, 1);
			expect((session.getEntry(id) as CompactionEntry).resume).toBeDefined();
			for (let index = 0; index <= RESUME_RECORD_MAX_SPAN_ENTRIES; index++)
				session.appendCustomEntry(PAD, { n: index });
		});
		const reads = { body: 0, record: 0 };
		const counted = new Map<SessionEntry, SessionEntry>();
		const count = (entry: SessionEntry): SessionEntry => {
			const key =
				entry.type === "compaction"
					? "record"
					: entry.type === "custom" && entry.customType === PAD
						? "body"
						: undefined;
			if (!key) return entry;
			const field = key === "record" ? "resume" : "data";
			let wrapped = counted.get(entry);
			if (!wrapped) {
				const { [field]: value, ...rest } = entry as unknown as Record<string, unknown>;
				wrapped = Object.defineProperty({ ...rest }, field, {
					enumerable: true,
					get: () => {
						reads[key]++;
						return value;
					},
				}) as unknown as SessionEntry;
				counted.set(entry, wrapped);
			}
			return wrapped;
		};
		const plain = sourceAt(session, kept);
		const source = { ...plain, entries: plain.entries.map(count), path: plain.path.map(count) };
		const span = indexOf(session, kept) - indexOf(session, earlierCut);

		const record = buildResumeRecord(source);

		expect(record).toBeUndefined();
		expect(recordWarnings()).toEqual([
			[
				`Compaction written without its resume record: its span of ${span} entries passes the limit of ${RESUME_RECORD_MAX_SPAN_ENTRIES}`,
				{ spanEntries: span, limitEntries: RESUME_RECORD_MAX_SPAN_ENTRIES, compactionId: source.compaction.id },
			],
		]);
		expect(reads).toEqual({ body: 0, record: 0 });
	});

	it("passes over an earlier record past the limit unchecked and builds on a nearer usable one", () => {
		const limit = 20;
		const { session, kept } = sessionOf(session => {
			const zero = session.appendMessage({ role: "user", content: "zero", timestamp: START });
			const early = session.appendMessage({ role: "user", content: "early", timestamp: START });
			// Changes an entry before `early`, so a record cut at `early` is not usable.
			session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, { results: [{ entryId: zero }] });
			for (let index = 0; index < 30; index++) session.appendCustomEntry(PAD, { n: index });
			const near = session.appendMessage({ role: "user", content: "near", timestamp: START });
			const nearId = session.appendCompaction("near summary", undefined, near, 1);
			const farId = session.appendCompaction("far summary", undefined, early, 1);
			for (const id of [nearId, farId]) expect((session.getEntry(id) as CompactionEntry).resume).toBeDefined();
			for (let index = 0; index < 5; index++) session.appendCustomEntry(PAD, { n: index });
		});
		const source = sourceAt(session, kept);

		const record = buildResumeRecord({ ...source, maxSpanEntries: limit });

		expect(record).toBeDefined();
		expect(text(record)).toBe(text(buildResumeRecord({ ...source, maxSpanEntries: Number.POSITIVE_INFINITY })));
		expect(recordWarnings()).toEqual([]);
	});
});

describe("a partial manager past the limit", () => {
	it("writes the compaction without a record, does not throw, and loads no more history", async () => {
		// Every production open reads the whole session (INFRA-9191): only an open pinned to the cut leaves it partial.
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-span-limit-");
		registerFoldedCards();
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		undo();
		const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const reset = deterministic(REOPEN_IDS);
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			for (let index = 0; index <= RESUME_RECORD_MAX_SPAN_ENTRIES; index++)
				manager.appendCustomEntry(PAD, { n: index });
			const kept = manager.appendMessage(user("kept"));
			let id = "";
			expect(() => {
				id = manager.appendCompaction("summary", undefined, kept, 1);
			}).not.toThrow();

			expect((manager.getEntry(id) as SessionEntry & { resume?: unknown }).resume).toBeUndefined();
			expect(manager.isHistoryLoaded()).toBe(false);
			const warnings = recordWarnings();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]![1]).toMatchObject({ limitEntries: RESUME_RECORD_MAX_SPAN_ENTRIES, compactionId: id });
			expect((warnings[0]![1] as { spanEntries: number }).spanEntries).toBeGreaterThan(
				RESUME_RECORD_MAX_SPAN_ENTRIES,
			);
		} finally {
			reset();
			await manager.close();
		}
	}, 120_000);
});

describe("a whole manager's compaction on a long session with no earlier record", () => {
	/** Pad entries past the default limit, about 2 KB each: the span a record from entry 0 would copy. */
	const PADS = RESUME_RECORD_MAX_SPAN_ENTRIES + 1_000;

	/**
	 * Appends a compaction keeping `kept`, and counts the pad entries it copies: each copy parses a stored line, so a
	 * `JSON.parse` of a pad line during the append is one copy made for a record.
	 */
	function compactCounting(session: SessionManager, kept: string): { id: string; copies: number; ms: number } {
		const parse = JSON.parse;
		let copies = 0;
		const spy = spyOn(JSON, "parse").mockImplementation((value: string, reviver?: Parameters<typeof parse>[1]) => {
			if (typeof value === "string" && value.includes(PAD)) copies++;
			return parse(value, reviver);
		});
		const start = performance.now();
		try {
			const id = session.appendCompaction("summary", undefined, kept, 1);
			return { id, copies, ms: performance.now() - start };
		} finally {
			spy.mockRestore();
		}
	}

	function longSession(): { session: SessionManager; kept: string } {
		return sessionOf(session => {
			for (let index = 0; index < PADS; index++)
				session.appendCustomEntry(PAD, { n: index, body: "x".repeat(2_000) });
		});
	}

	it("copies no entry from the first one, writes no record, warns with the span, and returns within a second", () => {
		const { session, kept } = longSession();
		const span = indexOf(session, kept);
		expect(span).toBeGreaterThan(RESUME_RECORD_MAX_SPAN_ENTRIES);

		const { id, copies, ms } = compactCounting(session, kept);

		expect(copies).toBe(0);
		expect((session.getEntry(id) as CompactionEntry).resume).toBeUndefined();
		expect(recordWarnings()).toEqual([
			[
				`Compaction written without its resume record: its span of ${span} entries passes the limit of ${RESUME_RECORD_MAX_SPAN_ENTRIES}`,
				{ spanEntries: span, limitEntries: RESUME_RECORD_MAX_SPAN_ENTRIES, compactionId: id },
			],
		]);
		expect(ms).toBeLessThan(1_000);
	});

	it("control: with the limit lifted, the same count sees every entry copied from the first one", () => {
		const { session, kept } = longSession();
		session.resumeRecordMaxSpanEntries = Number.POSITIVE_INFINITY;

		const { copies } = compactCounting(session, kept);

		expect(copies).toBeGreaterThanOrEqual(PADS);
	});
});

describe("the search for an earlier record on a long session with many stale records", () => {
	const STRIDE = 100;
	const RECORDS = 200;

	/**
	 * A chain of pad entries with a compaction after every STRIDE of them, each holding a record built under carry rules
	 * this build no longer has (as after an extension changed), so the search rejects every one; then a kept pad entry
	 * and the compaction about to be appended keeping it.
	 */
	function staleChain(): { entries: SessionEntry[]; compaction: CompactionEntry } {
		const timestamp = new Date(START).toISOString();
		const pad = (n: number, parentId: string | null) =>
			({ type: "custom", customType: PAD, data: { n }, id: `pad-${n}`, parentId, timestamp }) as SessionEntry;
		const summary = (id: string, firstKeptEntryId: string): CompactionEntry => ({
			type: "compaction",
			id,
			parentId: firstKeptEntryId,
			timestamp,
			summary: "summary",
			firstKeptEntryId,
			tokensBefore: 1,
		});
		const seedEntries = [pad(0, null), pad(1, "pad-0")];
		const seed = buildResumeRecord({
			sessionId: "session",
			entries: seedEntries,
			path: seedEntries,
			compaction: summary("seed", "pad-1"),
			copy: clone,
			now: START,
		});
		if (!seed) throw new Error("The seed record was not built");
		const entries: SessionEntry[] = [];
		for (let n = 0; n < RECORDS * STRIDE; n++) {
			const entry = pad(n, entries.at(-1)?.id ?? null);
			entries.push(entry);
			if ((n + 1) % STRIDE === 0) {
				const resume = { ...seed, cutEntryId: entry.id, rules: "carry rules before an extension changed" };
				entries.push({ ...summary(`compaction-${n}`, entry.id), resume });
			}
		}
		const kept = pad(RECORDS * STRIDE, entries.at(-1)!.id);
		entries.push(kept);
		return { entries, compaction: summary("next", kept.id) };
	}

	/** `entries` behind a proxy that counts each read of an element by its index, as a search of the file makes. */
	function countingReads(entries: SessionEntry[]): { entries: SessionEntry[]; reads: () => number } {
		let reads = 0;
		const proxy = new Proxy(entries, {
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			},
		});
		return { entries: proxy, reads: () => reads };
	}

	it("reads the file once to find this cut and scans back no further than the nearest record past the limit", () => {
		const { entries, compaction } = staleChain();
		const fileCut = entries.length - 1;
		const cuts = entries.flatMap((entry, index) => (entry.type === "compaction" ? [index - 1] : []));
		const nearestPast = Math.min(
			...cuts.map(cut => fileCut - cut).filter(span => span > RESUME_RECORD_MAX_SPAN_ENTRIES),
		);
		const counted = countingReads(entries);

		const record = buildResumeRecord({
			sessionId: "session",
			entries: counted.entries,
			path: entries,
			compaction,
			copy: clone,
			now: START,
		});

		expect(record).toBeUndefined();
		expect(recordWarnings()).toEqual([
			[
				`Compaction written without its resume record: its span of ${nearestPast} entries passes the limit of ${RESUME_RECORD_MAX_SPAN_ENTRIES}`,
				{ spanEntries: nearestPast, limitEntries: RESUME_RECORD_MAX_SPAN_ENTRIES, compactionId: compaction.id },
			],
		]);
		// Control in the same run: the count sees the one search of the file that finds this compaction's own cut.
		expect(counted.reads()).toBeGreaterThanOrEqual(fileCut);
		// A search of the file for each of the 200 records reads about two million elements.
		expect(counted.reads()).toBeLessThanOrEqual(fileCut + 1 + nearestPast + 1);
	});
});

describe("a whole manager whose earlier record the store mask refuses", () => {
	/**
	 * A persisted session with a record written while the store mask was off, reopened whole with the mask on and
	 * `limit` as the span limit, then a compaction a few entries after that record: the mask's rules refuse it as a
	 * base, so a record must come from the first entry, a span past the limit unless the limit is lifted.
	 */
	async function compactPastRefusedBase(limit: number) {
		using dir = TempDir.createSync("@omp-span-limit-mask-");
		const storage = new FileSessionStorage();
		const writer = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
		writer.setStoreMasking({ enabled: () => false, agentDir: dir.path() });
		for (let index = 0; index < 40; index++) writer.appendCustomEntry(PAD, { n: index });
		const earlierCut = writer.appendMessage(user("earlier"));
		const earlier = writer.appendCompaction("earlier summary", undefined, earlierCut, 1);
		expect((writer.getEntry(earlier) as CompactionEntry).resume?.storeMaskRules).toBe("off");
		await writer.ensureOnDisk();
		const file = writer.getSessionFile()!;
		await writer.close();

		const reader = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		reader.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		reader.resumeRecordMaxSpanEntries = limit;
		const info = spyOn(logger, "info");
		try {
			expect(reader.isHistoryLoaded()).toBe(true);
			for (let index = 0; index < 20; index++) reader.appendCustomEntry(PAD, { n: index });
			const kept = reader.appendMessage(user("kept"));
			const spanFromStart = indexOf(reader, kept);
			const sinceEarlier = spanFromStart - indexOf(reader, earlierCut);
			const before = SessionManager.storeMaskRecordFallbacks["base-rule-changed"];
			const id = reader.appendCompaction("summary", undefined, kept, 1);
			return {
				spanFromStart,
				sinceEarlier,
				id,
				written: (reader.getEntry(id) as CompactionEntry).resume !== undefined,
				fallbacks: SessionManager.storeMaskRecordFallbacks["base-rule-changed"] - before,
				rebuiltLogs: info.mock.calls.filter(([message]) =>
					String(message).startsWith("Compaction resume record rebuilt from complete history"),
				).length,
			};
		} finally {
			info.mockRestore();
			await reader.close();
		}
	}

	it("neither counts nor logs a rebuild from complete history when the span limit leaves the record out", async () => {
		const limit = 50;
		const result = await compactPastRefusedBase(limit);

		expect(result.sinceEarlier).toBeLessThanOrEqual(limit);
		expect(result.spanFromStart).toBeGreaterThan(limit);
		expect({ written: result.written, fallbacks: result.fallbacks, rebuiltLogs: result.rebuiltLogs }).toEqual({
			written: false,
			fallbacks: 0,
			rebuiltLogs: 0,
		});
		expect(recordWarnings()).toEqual([
			[
				`Compaction written without its resume record: its span of ${result.spanFromStart} entries passes the limit of ${limit}`,
				{ spanEntries: result.spanFromStart, limitEntries: limit, compactionId: result.id },
			],
		]);
	});

	it("control: with the limit lifted, the same compaction rebuilds its record and counts and logs it once", async () => {
		const result = await compactPastRefusedBase(Number.POSITIVE_INFINITY);

		expect({ written: result.written, fallbacks: result.fallbacks, rebuiltLogs: result.rebuiltLogs }).toEqual({
			written: true,
			fallbacks: 1,
			rebuiltLogs: 1,
		});
	});
});
