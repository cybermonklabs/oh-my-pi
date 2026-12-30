import { expect, it } from "bun:test";
import { snapshotEntryDraft } from "@oh-my-pi/pi-coding-agent/session/entry-ownership";
import { buildResumeRecord, MASK_WALK_RUN } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** A span of more than two walk runs before a compaction. */
const SPAN = 2 * MASK_WALK_RUN + 100;

function compactedSession() {
	const session = SessionManager.inMemory();
	for (let turn = 0; turn < SPAN - 1; turn++) {
		session.appendMessage({ role: "user", content: `turn ${turn}`, timestamp: turn });
	}
	const keep = session.appendMessage({ role: "user", content: "kept", timestamp: SPAN });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const entries = session.getEntries();
	const span = entries.slice(
		0,
		entries.findIndex(entry => entry.id === keep),
	);
	return { session, compaction, entries: entries.slice(0, -1), span };
}

/** Build the record, with the entry `changed` picks changed under the store mask; `events` holds each ask and copy in order. */
function build(changed: (span: readonly SessionEntry[]) => SessionEntry | undefined) {
	const { session, compaction, entries, span } = compactedSession();
	const changedId = changed(span)?.id;
	const events: string[] = [];
	const record = buildResumeRecord({
		sessionId: session.getSessionId(),
		entries,
		path: session.getBranch(compaction.parentId!),
		compaction,
		copy: (entry: SessionEntry) => {
			events.push(`copy ${entry.id}`);
			return snapshotEntryDraft(entry) as SessionEntry;
		},
		maskChanged: entry => {
			events.push(`ask ${entry.id}`);
			return entry.id === changedId;
		},
		// More than two walk runs: a span past the span limit.
		maxSpanEntries: Number.POSITIVE_INFINITY,
	});
	const asked = events.filter(event => event.startsWith("ask ")).map(event => event.slice(4));
	const copied = events.filter(event => event.startsWith("copy ")).map(event => event.slice(5));
	return { record, events, asked, copied, span: span.map(entry => entry.id) };
}

/** The span's ids in the order the walk asks them: runs of {@link MASK_WALK_RUN}, newest run first, from both ends. */
function walkOrder(span: readonly string[]): string[] {
	const order: string[] = [];
	for (let newer = span.length, older = 0; older < newer;) {
		const newerRunStart = Math.max(older, newer - MASK_WALK_RUN);
		for (let index = newer - 1; index >= newerRunStart; index--) order.push(span[index]!);
		newer = newerRunStart;
		const olderRunEnd = Math.min(newer, older + MASK_WALK_RUN);
		for (let index = older; index < olderRunEnd; index++) order.push(span[index]!);
		older = olderRunEnd;
	}
	return order;
}

it("asks the newest entry of the span first and copies no entry when it changed under the store mask", () => {
	const { record, asked, copied, span } = build(span => span.at(-1));
	expect(record).toBeUndefined();
	expect(asked).toEqual(span.slice(-1));
	expect(copied).toEqual([]);
});

it("asks the oldest entry of the span right after the newest run and copies no entry when it changed", () => {
	const { record, asked, copied, span } = build(span => span[0]);
	expect(record).toBeUndefined();
	expect(asked).toEqual(walkOrder(span).slice(0, MASK_WALK_RUN + 1));
	expect(asked.at(-1)).toBe(span[0]!);
	expect(copied).toEqual([]);
});

it("copies no entry when only an entry in the middle of the span changed", () => {
	const { record, asked, copied, span } = build(span => span[Math.floor(span.length / 2)]);
	expect(record).toBeUndefined();
	expect(asked.at(-1)).toBe(span[Math.floor(span.length / 2)]!);
	expect(copied).toEqual([]);
});

it("asks every entry of the span, in runs from both ends, before it copies any, then copies them in file order", () => {
	const { record, events, asked, copied, span } = build(() => undefined);
	expect(record).toBeDefined();
	expect(asked).toEqual(walkOrder(span));
	expect(new Set(asked)).toEqual(new Set(span));
	const firstCopy = events.findIndex(event => event.startsWith("copy "));
	const lastSpanAsk = events.findLastIndex(event => event.startsWith("ask ") && span.includes(event.slice(4)));
	expect(firstCopy).toBeGreaterThan(lastSpanAsk);
	expect(copied).toEqual(span);
});
