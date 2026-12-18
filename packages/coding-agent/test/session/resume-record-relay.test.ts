import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { RESUME_RECORD_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { FREE, BOUNDED, longSession, readsOf, report } from "./resume-record-relay-fixture";

afterEach(() => setSystemTime());

describe("a long role session's record, with no rule declared for its extensions' kinds", () => {
	it("gives the extensions' readers a full read's answers", () => {
		const { sizes } = longSession(FREE, 4, 8);
		expect(sizes.every(size => size.bytes !== undefined)).toBe(true);
		expect(sizes.flatMap(size => size.differences)).toEqual([]);
	});

	for (const framesPerHour of [2, 6, 12]) {
		it(`at ${framesPerHour} cards an hour over 5 days, past the cap leaves the record out with a warning naming the kinds, builds none after it, and the resume reads in full`, () => {
			const warn = spyOn(logger, "warn");
			try {
				const { sizes } = longSession(FREE, framesPerHour, 120);
				report(`no rules, ${framesPerHour}/h`, sizes);
				const leftOut = sizes.filter(size => size.bytes === undefined);
				expect(leftOut.length).toBeGreaterThan(0);
				const warnings = warn.mock.calls.filter(([message]) =>
					String(message).startsWith("Compaction written without its resume record"),
				);
				expect(warnings.length).toBe(leftOut.length);
				const [[, first], ...later] = warnings;
				if (!isRecord(first) || !Array.isArray(first.kinds)) throw new Error("Overflow warning omitted its kinds");
				const named: string[] = first.kinds.map(String);
				expect(named.some(kind => kind.includes(FREE.message) || kind.includes(FREE.gate))).toBe(true);
				// Each later compaction builds nothing and names the one whose record passed the cap.
				expect(later.map(([, meta]) => isRecord(meta) && meta.leftOutAt)).toEqual(later.map(() => leftOut[0]!.id));
				expect(sizes.flatMap(size => size.differences)).toEqual([]);
			} finally {
				warn.mockRestore();
			}
		}, 900_000);
	}
});

describe("a long role session's record, under the extensions' declared rules", () => {
	it("gives the consumer state's follows of a full read through a per-session key on resume and follows", () => {
		const { session, sizes } = longSession(BOUNDED, 4, 8);
		for (const size of sizes) {
			const { full, resumed } = readsOf(session, BOUNDED, size.id);
			expect(resumed.consumer).toEqual(full.consumer);
		}
		expect(sizes.flatMap(size => size.differences)).toEqual([]);
	});

	for (const framesPerHour of [2, 6, 12]) {
		it(`stays under the cap at every compaction over 10 days at ${framesPerHour} cards an hour, with a full read's answers`, () => {
			const { sizes } = longSession(BOUNDED, framesPerHour, 240);
			expect(report(`declared rules, ${framesPerHour}/h`, sizes)).toBeUndefined();
			for (const size of sizes) expect(size.bytes!).toBeLessThan(RESUME_RECORD_MAX_BYTES);
			expect(sizes.flatMap(size => size.differences)).toEqual([]);
		}, 900_000);
	}

	it("leaves a compaction usable without a record when an unruled entry alone exceeds 256 KiB", () => {
		const s = SessionManager.inMemory();
		s.appendCustomEntry("relay-cap-control", { body: "x".repeat(262_144) });
		const keep = s.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		const id = s.appendCompaction("summary survives", undefined, keep, 100);
		const compaction = s.getEntry(id) as CompactionEntry;
		expect(compaction.resume).toBeUndefined();
		expect(
			s.buildSessionContext().messages.some(message => message.role === "user" && message.content === "kept"),
		).toBe(true);
	});
});
