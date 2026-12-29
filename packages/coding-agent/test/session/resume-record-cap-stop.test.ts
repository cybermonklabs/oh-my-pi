/**
 * The writer's size cap stops the build of a record that cannot fit: once the copies the record carries in any case
 * pass RESUME_RECORD_MAX_BYTES, the entries after them are neither copied nor folded, and the compaction is written
 * without a record, with the cap's warning, which names the bytes and kinds counted before the stop. A record that
 * fits, also one that fits only without its id set, is written as the build from every entry writes it. A carry rule
 * that throws runs once, and the record is left out with the warning naming the rule, also when the copies after its
 * entry pass the cap.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	buildResumeRecord,
	buildResumeRecordCandidate,
	MASK_WALK_RUN,
	RESUME_RECORD_MAX_BYTES,
	type ResumeRecordSource,
	recordWithinCap,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { logger, stringifyDeepJson } from "@oh-my-pi/pi-utils";

const START = Date.parse("2026-12-01T00:00:00.000Z");
afterAll(() => setSystemTime());

/** A custom type no rule names: every entry of it is carried, wherever it lies. */
const UNRULED = "test.cap-stop.unruled";
/** A custom type of which the newest entry of each slot is carried. */
const NEWEST = "test.cap-stop.newest";
registerCarryRule(NEWEST, { rule: "newest", key: "slot" });

/** Every step any build's fold takes, through a reducer that counts the entries it folds. */
let steps = 0;
registerSessionReducer<{ steps: number }, number, void>({
	id: "test.cap-stop.steps",
	version: 1,
	scope: "file",
	retains: "how many entries it folded",
	init: () => ({ steps: 0 }),
	step: state => {
		state.steps++;
		steps++;
	},
	read: state => state.steps,
	validate: (state): state is { steps: number } => typeof state === "object" && state !== null && "steps" in state,
});

/** The JSON text of `value` as the writer measures it. */
const text = (value: unknown) => stringifyDeepJson(value) ?? "";
const bytesOf = (value: unknown) => Buffer.byteLength(text(value), "utf8");
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/**
 * A session at the fixed start time, written by `write`, then a kept user message: the session and that message. Its
 * ids are the same every time: the record's compressed reducer states hold entry ids, and their stored size moves by
 * a base64 step or two with the ids.
 */
function sessionOf(write: (session: SessionManager) => void): { session: SessionManager; kept: string } {
	setSystemTime(new Date(START));
	let next = 0;
	const ids = spyOn(crypto, "randomUUID").mockImplementation(
		() => `00000000-0000-4000-8000-${(next++).toString(16).padStart(12, "0")}` as const,
	);
	try {
		const session = SessionManager.inMemory();
		write(session);
		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: START });
		return { session, kept };
	} finally {
		ids.mockRestore();
	}
}

/** What the writer reads for a compaction about to be appended at `session`'s leaf, keeping `kept`. */
function sourceAt(
	session: SessionManager,
	kept: string,
	copy: (entry: SessionEntry) => SessionEntry,
): ResumeRecordSource {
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
		copy,
		now: START,
	};
}

/** `source` with a `copy` that counts its calls. */
function counted(source: ResumeRecordSource): { source: ResumeRecordSource; copies: () => number } {
	let calls = 0;
	return {
		source: {
			...source,
			copy: entry => {
				calls++;
				return source.copy(entry);
			},
		},
		copies: () => calls,
	};
}

/** The record the writer built before this change for `source`: the whole record, then its size cap. */
function wholeThenCapped(source: ResumeRecordSource): ResumeRecord | undefined {
	const record = buildResumeRecordCandidate(source);
	return record && recordWithinCap(record);
}

let warn: Mock<typeof logger.warn>;
beforeEach(() => {
	warn = spyOn(logger, "warn");
	steps = 0;
});
afterEach(() => warn.mockRestore());
/** The warnings the writer gave for records past the cap, as `[message, details]`. */
const capWarnings = () => warn.mock.calls.filter(([message]) => String(message).startsWith("Compaction"));

describe("a record past its cap", () => {
	/** Entries before the cut, each carried and about 4 KiB: 2,000 of them are 32 times the cap. */
	const COUNT = 2000;
	const PAD = 4096;

	it("stops copying and never folds once the copies it carries pass the cap, and names what it counted", () => {
		const { session, kept } = sessionOf(session => {
			for (let index = 0; index < COUNT; index++)
				session.appendCustomEntry(UNRULED, { n: index, pad: "p".repeat(PAD) });
		});
		const { source, copies } = counted(sourceAt(session, kept, clone));
		const itemBytes = bytesOf({ entry: session.getEntries()[0], onPath: true });

		expect(buildResumeRecord(source)).toBeUndefined();

		// The build stops at the first copy past the cap: no more of the 2,000 are copied, and nothing is folded.
		const stopAt = Math.ceil((RESUME_RECORD_MAX_BYTES + 1) / itemBytes);
		expect(copies()).toBeLessThanOrEqual(stopAt);
		expect(steps).toBe(0);
		expect(capWarnings().map(([message]) => message)).toEqual([
			"Compaction written without its resume record: the record passes its size cap",
		]);
		const details = capWarnings()[0]![1] as {
			bytes: number;
			capBytes: number;
			kinds: string[];
			countedBeforeStop: true;
		};
		expect(details).toMatchObject({ capBytes: RESUME_RECORD_MAX_BYTES, countedBeforeStop: true });
		// A lower bound: the copies counted before the stop, past the cap by less than one more copy.
		expect(details.bytes).toBeGreaterThan(RESUME_RECORD_MAX_BYTES);
		expect(details.bytes).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES + itemBytes);
		expect(details.kinds).toEqual([`custom:${UNRULED} (${details.bytes} bytes)`]);
	});

	it("stops the store mask's walk too, after its newest run and the oldest entries up to the cap", () => {
		const { session, kept } = sessionOf(session => {
			for (let index = 0; index < 2 * MASK_WALK_RUN + 100; index++)
				session.appendCustomEntry(UNRULED, { n: index, pad: "p".repeat(PAD) });
		});
		const asked: string[] = [];
		const { source, copies } = counted({
			...sourceAt(session, kept, clone),
			maskChanged: entry => {
				asked.push(entry.id);
				return false;
			},
		});

		expect(buildResumeRecord(source)).toBeUndefined();

		const stopAt = Math.ceil(
			(RESUME_RECORD_MAX_BYTES + 1) / bytesOf({ entry: session.getEntries()[0], onPath: true }),
		);
		expect(copies()).toBeLessThanOrEqual(stopAt);
		expect(asked.length).toBeLessThanOrEqual(MASK_WALK_RUN + stopAt);
		expect(steps).toBe(0);
		expect(capWarnings()).toEqual([
			[
				"Compaction written without its resume record: the record passes its size cap",
				expect.objectContaining({ countedBeforeStop: true }),
			],
		]);
	});
});

describe("a record within its cap", () => {
	/**
	 * A session of `count` carried entries of about 4 KiB and one carried entry of `pad` characters, whose record
	 * without its id set is exactly `target` bytes: the pad found from the record's size at a first pad.
	 */
	function nearCap(count: number, target: number) {
		const write = (pad: number) =>
			sessionOf(session => {
				for (let index = 0; index < count; index++)
					session.appendCustomEntry(UNRULED, { n: index, pad: "p".repeat(4096) });
				session.appendCustomEntry(UNRULED, { pad: "q".repeat(pad) });
			});
		const withoutIds = (pad: number) => {
			const { session, kept } = write(pad);
			const { ids: _ids, ...rest } = buildResumeRecordCandidate(sourceAt(session, kept, clone))!;
			return bytesOf(rest);
		};
		const pad = 1000 + target - withoutIds(1000);
		expect(withoutIds(pad)).toBe(target);
		return write(pad);
	}

	it("is written without its id set when only the id set takes it past the cap, as the whole build writes it", () => {
		const { session, kept } = nearCap(55, RESUME_RECORD_MAX_BYTES);
		const whole = counted(sourceAt(session, kept, clone));
		const expected = wholeThenCapped(whole.source);
		warn.mockClear();
		const bounded = counted(sourceAt(session, kept, clone));

		const record = buildResumeRecord(bounded.source);

		expect(record).toBeDefined();
		expect(record!.ids).toBeUndefined();
		expect(bytesOf(record)).toBe(RESUME_RECORD_MAX_BYTES);
		expect(text(record)).toBe(text(expected));
		expect(bounded.copies()).toBe(whole.copies());
		expect(capWarnings().map(([message]) => message)).toEqual([
			"Compaction resume record written without its id set: the id set takes it past its size cap",
		]);
	});

	it("is written whole as the whole build writes it, on no record and on a previous one, on and off the path", () => {
		const { session, kept: firstKept } = sessionOf(session => {
			for (let index = 0; index < 40; index++) {
				session.appendMessage({ role: "user", content: `request ${index}`, timestamp: START + index });
				session.appendCustomEntry(UNRULED, { n: index, pad: "u".repeat(512) });
				session.appendCustomEntry(NEWEST, { slot: `s${index % 3}`, n: index });
				session.appendCustomMessageEntry(UNRULED, `note ${index}`, false, { n: index });
			}
			const fork = session.getLeafId()!;
			session.appendCustomEntry(UNRULED, { side: true });
			session.appendCustomEntry(NEWEST, { slot: "side", n: -1 });
			session.branch(fork);
		});
		const first = sourceAt(session, firstKept, clone);
		expect(buildResumeRecord(first)).toBeDefined();
		expect(text(buildResumeRecord(first))).toBe(text(wholeThenCapped(first)));

		// The first compaction, appended with its record; the second builds on that record.
		session.appendCompaction("one", undefined, firstKept, 1);
		for (let index = 40; index < 60; index++) {
			session.appendCustomEntry(UNRULED, { n: index, pad: "v".repeat(512) });
			session.appendCustomEntry(NEWEST, { slot: `s${index % 3}`, n: index });
		}
		const secondKept = session.appendMessage({ role: "user", content: "kept again", timestamp: START + 100 });
		const second = sourceAt(session, secondKept, clone);
		const record = buildResumeRecord(second);
		expect(record?.ids).toBeDefined();
		expect(record?.carried.some(item => !item.onPath)).toBe(true);
		expect(text(record)).toBe(text(wholeThenCapped(second)));
		// Under a store mask that changed nothing the entries are read in another order, and the record is the same.
		expect(text(buildResumeRecord({ ...second, maskChanged: () => false }))).toBe(text(record));
		expect(capWarnings()).toEqual([]);
	});

	it("asks each carry rule once, in file order, also when the store mask's walk reads from both ends", () => {
		const rule = "test.cap-stop.asked";
		const asked: string[] = [];
		registerCarryRule(rule, {
			rule: "newest",
			key: entry => {
				asked.push(entry.id);
				return "one";
			},
		});
		const { session, kept } = sessionOf(session => {
			for (let index = 0; index < 2 * MASK_WALK_RUN + 100; index++) session.appendCustomEntry(rule, { n: index });
		});
		const record = buildResumeRecord({ ...sourceAt(session, kept, clone), maskChanged: () => false });
		const span = session
			.getEntries()
			.slice(0, -1)
			.map(entry => entry.id);
		expect(asked).toEqual(span);
		expect(record?.carried.map(item => item.entry.id)).toEqual([span.at(-1)!]);
	});
});

describe("a carry rule that throws", () => {
	/** `session`'s compaction appended at its leaf by the session's writer, keeping `kept`. */
	const compactAt = (session: SessionManager, kept: string) =>
		session.getEntry(session.appendCompaction("summary", undefined, kept, 1)) as CompactionEntry;
	/** The warning a record left out for `rule`'s `part` throwing gives, as `[message, details]`. */
	const thrownBy = (rule: string, part: string): [string, Record<string, unknown>] => [
		`Compaction written without its resume record: the carry rule of "${rule}" threw in its \`${part}\``,
		{ rule, part, error: "Error: thrown by the test rule" },
	];

	it("runs once, and leaves the record out with its warning, though a second call would accept", () => {
		const rule = "test.cap-stop.throws-once";
		let calls = 0;
		registerCarryRule(rule, {
			rule: "all",
			accepts: () => {
				if (++calls === 1) throw new Error("thrown by the test rule");
				return true;
			},
		});
		const { session, kept } = sessionOf(session => session.appendCustomEntry(rule, { value: "small" }));

		const written = compactAt(session, kept).resume !== undefined;
		expect({ written, calls, warnings: capWarnings() }).toEqual({
			written: false,
			calls: 1,
			warnings: [thrownBy(rule, "accepts")],
		});
	});

	it("is reported, not the cap, when the copies after its entry pass the cap", () => {
		const rule = "test.cap-stop.key-throws";
		let calls = 0;
		registerCarryRule(rule, {
			rule: "newest",
			key: () => {
				calls++;
				throw new Error("thrown by the test rule");
			},
		});
		const { session, kept } = sessionOf(session => {
			session.appendCustomEntry(rule, { value: "small" });
			session.appendCustomEntry(UNRULED, { pad: "x".repeat(RESUME_RECORD_MAX_BYTES) });
		});

		const written = compactAt(session, kept).resume !== undefined;
		expect({ written, calls, warnings: capWarnings() }).toEqual({
			written: false,
			calls: 1,
			warnings: [thrownBy(rule, "key")],
		});
	});
});
