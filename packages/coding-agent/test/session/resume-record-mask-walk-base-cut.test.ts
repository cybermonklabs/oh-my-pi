import { expect, it } from "bun:test";
import { buildResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Entries before the first compaction's cut: its record settled them, so the second compaction's walk asks none. */
const BEFORE_BASE_CUT = 40;

/**
 * The walk's run of adjacent entries, `MASK_WALK_RUN` of `session/resume-record`. Written out, not imported: a build
 * without that export then still loads this file and fails at its rows.
 */
const RUN = 1024;

/** The entries the second compaction's walk covers, from the first compaction's cut to its own: around run ends. */
const SPANS = [1, 2, RUN - 1, RUN, RUN + 1, 2 * RUN, 2 * RUN + 1, 3100];

/** Where the store mask reads a change: nowhere, at span entries, or at an entry the previous record's cut covers. */
const POSITIONS: Array<[string, (span: readonly string[], before: readonly string[]) => string[]]> = [
	["no change", () => []],
	["the oldest entry of the span, the previous record's own cut", span => [span[0]!]],
	["the newest entry of the span", span => [span.at(-1)!]],
	["the run boundary", span => [span[Math.max(0, span.length - 1 - RUN)]!]],
	["an entry before the previous record's cut", (_span, before) => [before[5]!]],
	[
		"the oldest and the middle span entries, and one before the cut",
		(span, before) => [before[3]!, span[0]!, span[span.length >> 1]!],
	],
];

/** A session compacted twice, and the second compaction, about to be written, with the entries around its walk. */
interface CompactedTwice {
	session: SessionManager;
	compaction: CompactionEntry;
	/** The session's entries in file order, the second compaction not among them. */
	entries: SessionEntry[];
	/** The ids before the first compaction's cut. */
	before: string[];
	/** The ids from the first compaction's cut to the second's: the span the second build walks. */
	span: string[];
	/** The second compaction's time: both builds of a row use it, so their records compare whole. */
	now: number;
}

/**
 * `BEFORE_BASE_CUT` entries, then the `span` entries the second compaction's walk covers (the entry the first
 * compaction keeps, the first compaction, which carries its own resume record, then messages), then the entry the
 * second compaction keeps. With a span of 1 the walk covers the first compaction's kept entry alone: the second
 * compaction keeps the first one.
 */
function compactedTwice(span: number): CompactedTwice {
	const session = SessionManager.inMemory();
	let turn = 0;
	const append = () => session.appendMessage({ role: "user", content: `turn ${turn}`, timestamp: turn++ });
	for (let before = 0; before < BEFORE_BASE_CUT; before++) append();
	const baseKeep = append();
	const first = session.appendCompaction("first summary", undefined, baseKeep, 100);
	for (let inSpan = 2; inSpan < span; inSpan++) append();
	const keep = span === 1 ? first : append();
	const second = session.appendCompaction("second summary", undefined, keep, 100);
	const entries = session.getEntries().slice(0, -1);
	const baseCut = entries.findIndex(entry => entry.id === baseKeep);
	const cut = entries.findIndex(entry => entry.id === keep);
	return {
		session,
		compaction: session.getEntry(second) as CompactionEntry,
		entries,
		before: entries.slice(0, baseCut).map(entry => entry.id),
		span: entries.slice(baseCut, cut).map(entry => entry.id),
		now: Date.now(),
	};
}

/**
 * The second compaction's record, built with the entries `changed` names changed under the store mask (no store mask
 * when it is undefined). `walk` holds the asks before the first copy: the walk's own, since a copy the previous record
 * carried on is read again only after the span's copies.
 */
function build(fixture: CompactedTwice, changed: ReadonlySet<string> | undefined) {
	const events: string[] = [];
	const record = buildResumeRecord({
		sessionId: fixture.session.getSessionId(),
		entries: fixture.entries,
		path: fixture.session.getBranch(fixture.compaction.parentId!),
		compaction: fixture.compaction,
		now: fixture.now,
		copy: (entry: SessionEntry) => {
			events.push(`copy ${entry.id}`);
			return structuredClone(entry);
		},
		maskChanged:
			changed === undefined
				? undefined
				: entry => {
						events.push(`ask ${entry.id}`);
						return changed.has(entry.id);
					},
	});
	const firstCopy = events.findIndex(event => event.startsWith("copy "));
	const walk = (firstCopy === -1 ? events : events.slice(0, firstCopy)).map(event => event.slice(4));
	const copied = events.filter(event => event.startsWith("copy ")).map(event => event.slice(5));
	return { record, walk, copied };
}

for (const span of SPANS) {
	it(`walks from the previous record's cut, and no entry before it, before it copies any (span ${span})`, () => {
		const fixture = compactedTwice(span);
		// The walk covers exactly the span the row names, so a span of one or two runs ends on a run boundary.
		expect(fixture.span.length).toBe(span);
		const before = new Set(fixture.before);
		const spanIds = new Set(fixture.span);
		const unmasked = build(fixture, undefined);
		expect(unmasked.record).toBeDefined();
		// The record carries no entry from before the cut it starts at, so every ask of one would be the walk's own.
		expect(unmasked.record!.carried.map(carried => carried.entry.id).filter(id => before.has(id))).toEqual([]);
		for (const [name, changedAt] of POSITIONS) {
			const changed = changedAt(fixture.span, fixture.before);
			const { record, walk, copied } = build(fixture, new Set(changed));
			const walked = {
				name,
				beforeTheCut: walk.filter(id => before.has(id)),
				eachAskedOnce: new Set(walk).size === walk.length,
			};
			expect(walked).toEqual({ name, beforeTheCut: [], eachAskedOnce: true });
			if (changed.some(id => spanIds.has(id))) {
				const stopped = { name, record, stoppedAtAChange: changed.includes(walk.at(-1)!), copied };
				expect(stopped).toEqual({ name, record: undefined, stoppedAtAChange: true, copied: [] });
			} else {
				expect({ name, walk: [...walk].sort() }).toEqual({ name, walk: [...fixture.span].sort() });
				expect({ name, copied }).toEqual({ name, copied: fixture.span });
				expect({ name, record: JSON.stringify(record) }).toEqual({
					name,
					record: JSON.stringify(unmasked.record),
				});
			}
		}
	});
}
