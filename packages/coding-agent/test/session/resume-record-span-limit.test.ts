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
		// Pinned (INFRA-9191): the subject is the partial manager, which only a read from the newest compaction's cut
		// makes. Without the limit such a manager throws where it has no usable base record (resume-record.ts).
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
