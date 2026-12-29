/**
 * A `last-turn` retain reads its window back from the session's newest entry, no further than
 * the window reaches, so an older body the session keeps out of memory is not read back in.
 * Over many generated sessions it sends what the window read forward over every entry sends,
 * and reads no message before the window (without a marker, before the user turn ahead of it).
 * The unfinished window a stopped retain left is found as a forward reading finds it, reading
 * no message and no record before it.
 */
import { describe, expect, it } from "bun:test";
import { HINDSIGHT_APPEND_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import type { HindsightMessage } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import {
	findRetainedThrough,
	findUnfinishedRecord,
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	nextRetainWindow,
	type RetainWindowOptions,
	unfinishedRetainOf,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { messageEntryAt } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

const SCOPE = "scope-a";
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

interface ForwardRecord {
	entryId: string;
	index: number;
	message: HindsightMessage;
}

/**
 * Index of the `turns`-th user message counted back from just before `end`, or 0 when fewer
 * user messages precede `end`; `end` itself when `turns` is 0.
 */
function startOfLastUserTurns(records: readonly ForwardRecord[], turns: number, end: number): number {
	if (turns <= 0) return end;
	let seen = 0;
	for (let index = end - 1; index >= 0; index--) {
		if (records[index]!.message.role === "user" && ++seen === turns) return index;
	}
	return 0;
}

/**
 * Largest index in `entries` named by a refused marker of `SCOPE`, of either type, that appears
 * after that entry, computed forward over every entry; -1 when there is none.
 */
function forwardRefusedThrough(entries: readonly SessionEntry[]): number {
	const indexById = new Map<string, number>();
	let floor = -1;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type === "custom") {
			if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE) {
				const data = entry.data as {
					scope: string;
					scopeCodes?: number[];
					lastEntryId: string;
					lastEntryCodes?: number[];
					refused?: boolean;
				};
				if (data.refused && generatedMarkerScope(data) === SCOPE) {
					const lastEntryId = data.lastEntryCodes ? String.fromCharCode(...data.lastEntryCodes) : data.lastEntryId;
					const target = indexById.get(lastEntryId);
					if (target !== undefined) floor = Math.max(floor, target);
				}
			} else if (entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE) {
				const data = entry.data as {
					scopeCodes: number[];
					lastEntryCodes: number[];
					refused?: boolean;
				};
				if (data.refused && String.fromCharCode(...data.scopeCodes) === SCOPE) {
					const target = indexById.get(String.fromCharCode(...data.lastEntryCodes));
					if (target !== undefined) floor = Math.max(floor, target);
				}
			}
		}
		indexById.set(entry.id, index);
	}
	return floor;
}

/** The window read forward over every entry, as the retain marker first computed it: the reference. */
function forwardWindow(entries: readonly SessionEntry[], options: RetainWindowOptions) {
	const records: ForwardRecord[] = [];
	for (let index = 0; index < entries.length; index++) {
		const record = messageEntryAt(entries, index);
		if (record) records.push({ ...record, index });
	}
	if (records.length === 0) return { window: undefined, floored: false };
	const retainedThrough = findRetainedThrough(entries, SCOPE);
	const lastTurnsStart = startOfLastUserTurns(records, options.everyNTurns + options.overlapTurns, records.length);
	let start: number;
	if (retainedThrough === -1) {
		const firstUser = records.findIndex(record => record.message.role === "user");
		start = lastTurnsStart <= firstUser ? 0 : lastTurnsStart;
	} else {
		let firstNew = records.findIndex(record => record.index > retainedThrough);
		if (firstNew === -1) firstNew = records.length;
		if (!options.forced && firstNew >= records.length) return { window: undefined, floored: false };
		start = startOfLastUserTurns(records, options.overlapTurns, firstNew);
		if (options.forced) start = Math.min(start, lastTurnsStart);
	}
	if (start >= records.length) return { window: undefined, floored: false };
	const beforeFloor = start;
	const floor = forwardRefusedThrough(entries);
	const floored = floor !== -1 && floor >= records[start]!.index;
	while (start < records.length && records[start]!.index <= floor) start++;
	if (start >= records.length) return { window: undefined, floored };
	return { window: { records, start, beforeFloor }, floored };
}

/** A deterministic generator (mulberry32), so a failing case is the same on every run. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A generated message: a user question, a user message of blanks, an answer with and without text, a tool result. */
function generatedMessage(roll: number, index: number): Record<string, unknown> {
	if (roll < 0.45) return { role: "user", content: `question ${index}`, timestamp: index };
	if (roll < 0.52) return { role: "user", content: "   ", timestamp: index };
	if (roll < 0.9) return { role: "assistant", content: [{ type: "text", text: `answer ${index}` }], timestamp: index };
	if (roll < 0.95) return { role: "assistant", content: [], timestamp: index };
	return { role: "toolResult", content: [], timestamp: index };
}

/** UTF-16 code units of `text`, the form in which a marker or a pending record keeps a scope or an entry id. */
function codesOf(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

/** A custom entry whose each read of `data` records `index` in `reads`. */
function customEntry(
	id: string,
	parentId: string | null,
	customType: string,
	data: Record<string, unknown>,
	index: number,
	reads: number[],
): SessionEntry {
	const entry = { type: "custom", id, parentId, timestamp: TIMESTAMP, customType } as Record<string, unknown>;
	Object.defineProperty(entry, "data", {
		enumerable: true,
		get() {
			reads.push(index);
			return data;
		},
	});
	return entry as unknown as SessionEntry;
}

/**
 * A session of `length` entries: user and assistant messages with and without text, tool
 * results, other custom entries, compactions, retain markers of this scope and another, each
 * naming an earlier entry or one the file no longer holds (some with their scope and entry as
 * code units and a document time, their strings sometimes masked, and some refused), and pending
 * records of this scope and another, each window ending at an earlier entry or at one the file no longer holds.
 * Each read of a message entry's body records its index in `reads`, each read of a custom
 * entry's data in `customReads`.
 */
function generateSession(
	next: () => number,
	length: number,
	reads: number[],
	customReads: number[] = [],
): SessionEntry[] {
	const entries: SessionEntry[] = [];
	for (let index = 0; index < length; index++) {
		const id = `e${index}`;
		const parentId = index === 0 ? null : `e${index - 1}`;
		const kind = next();
		if (kind < 0.55) {
			const message = generatedMessage(next(), index);
			const entry = { type: "message", id, parentId, timestamp: TIMESTAMP } as Record<string, unknown>;
			Object.defineProperty(entry, "message", {
				enumerable: true,
				get() {
					reads.push(index);
					return message;
				},
			});
			entries.push(entry as unknown as SessionEntry);
		} else if (kind < 0.7 && index > 0) {
			const lastEntryId = next() < 0.1 ? `gone-${index}` : `e${Math.floor(next() * index)}`;
			const scope = next() < 0.75 ? SCOPE : "scope-b";
			const data: Record<string, unknown> = { version: 1, scope, lastEntryId };
			if (next() < 0.5) {
				data.scopeCodes = codesOf(scope);
				data.lastEntryCodes = codesOf(lastEntryId);
				data.documentTime = index;
				if (next() < 0.3) {
					data.scope = "[masked]";
					data.lastEntryId = "[masked]";
				}
			}
			if (next() < 0.35) data.refused = true;
			entries.push(customEntry(id, parentId, HINDSIGHT_RETAIN_ENTRY_TYPE, data, index, customReads));
		} else if (kind < 0.8 && index > 0) {
			const first = Math.floor(next() * index);
			const lastEntryId = next() < 0.2 ? `gone-${index}` : `e${first + Math.floor(next() * (index - first))}`;
			const data = {
				version: 1,
				scopeCodes: codesOf(next() < 0.75 ? SCOPE : "scope-b"),
				firstEntryCodes: codesOf(`e${first}`),
				lastEntryCodes: codesOf(lastEntryId),
				transcriptParts: [`transcript ${index}`, ` part ${index}`],
				documentTime: 1000 + index,
				sourceTime: index,
				sessionIdCodes: codesOf(`session-${index % 3}`),
			};
			entries.push(customEntry(id, parentId, HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE, data, index, customReads));
		} else if (kind < 0.9) {
			entries.push({
				type: "custom",
				id,
				parentId,
				timestamp: TIMESTAMP,
				customType: "other",
				data: {},
			} as unknown as SessionEntry);
		} else {
			entries.push({
				type: "compaction",
				id,
				parentId,
				timestamp: TIMESTAMP,
				summary: "summary",
				firstKeptEntryId: id,
				tokensBefore: 0,
			} as unknown as SessionEntry);
		}
	}
	return entries;
}

/** A generated pending record's data. */
interface GeneratedPending {
	scopeCodes: number[];
	firstEntryCodes: number[];
	lastEntryCodes: number[];
	transcriptParts: string[];
	documentTime: number;
	sourceTime: number;
	sessionIdCodes: number[];
}

/** A generated marker's data: its scope as code units where it has them, else as its string. */
function generatedMarkerScope(data: { scope: string; scopeCodes?: number[] }): string {
	return data.scopeCodes ? String.fromCharCode(...data.scopeCodes) : data.scope;
}

/**
 * The unfinished window read forward over every entry, by the rules `findUnfinishedRecord` reads
 * back by: the newest pending record of this scope with no marker of this scope after it, whose
 * last entry the file holds. `stop` is the entry a reading back stops at: that record, else the
 * newest marker of this scope, else -1. `passedOver` tells whether a newer record of this scope,
 * whose last entry the file no longer holds, comes before it in a reading back.
 */
function forwardUnfinished(entries: readonly SessionEntry[]) {
	const ids = new Set(entries.map(entry => entry.id));
	let found: { index: number; data: GeneratedPending } | undefined;
	let stop = -1;
	let passedOver = false;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE) {
			if (generatedMarkerScope(entry.data as { scope: string; scopeCodes?: number[] }) !== SCOPE) continue;
			found = undefined;
			stop = index;
			passedOver = false;
		} else if (entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE) {
			const data = entry.data as GeneratedPending;
			if (String.fromCharCode(...data.scopeCodes) !== SCOPE) continue;
			if (ids.has(String.fromCharCode(...data.lastEntryCodes))) {
				found = { index, data };
				stop = index;
				passedOver = false;
			} else {
				passedOver = true;
			}
		}
	}
	if (!found) return { unfinished: undefined, stop, passedOver };
	const { data } = found;
	const sessionId = String.fromCharCode(...data.sessionIdCodes);
	const lastEntryId = String.fromCharCode(...data.lastEntryCodes);
	return {
		unfinished: {
			documentId: `${sessionId}-r-${data.documentTime}`,
			sessionId,
			transcript: data.transcriptParts.join(""),
			sourceTime: data.sourceTime,
			documentTime: data.documentTime,
			lastEntryId,
			firstEntryId: String.fromCharCode(...data.firstEntryCodes),
			pendingEntryId: entries[found.index]!.id,
		},
		stop,
		passedOver,
	};
}

describe("Hindsight last-turn retain window read back from the newest entry", () => {
	it("sends what the forward reading sends, reading no message before the window", () => {
		const next = random(0x239);
		let defined = 0;
		let bounded = 0;
		let floored = 0;
		for (let run = 0; run < 4000; run++) {
			const reads: number[] = [];
			const entries = generateSession(next, Math.floor(next() * 16), reads);
			const options: RetainWindowOptions = {
				everyNTurns: Math.floor(next() * 4),
				overlapTurns: Math.floor(next() * 3),
				forced: next() < 0.3,
			};
			const label = JSON.stringify({ run, options, entries });
			// The label read every body; count only what the window reads.
			reads.length = 0;
			const window = nextRetainWindow(entries, SCOPE, options);
			const windowReads = reads.splice(0);
			const reference = forwardWindow(entries, options);
			if (reference.floored) floored++;
			if (!reference.window) {
				expect(window, label).toBeUndefined();
				const retainedThrough = findRetainedThrough(entries, SCOPE);
				if (retainedThrough === -1 && options.everyNTurns + options.overlapTurns <= 0) {
					expect(windowReads, label).toEqual([]);
				} else if (retainedThrough !== -1 && options.overlapTurns <= 0 && !options.forced) {
					expect(Math.min(...windowReads), label).toBeGreaterThan(retainedThrough);
				}
				continue;
			}
			defined++;
			expect(window, label).toEqual({
				messages: reference.window.records.slice(reference.window.start).map(record => record.message),
				firstEntryId: reference.window.records[reference.window.start]!.entryId,
				lastEntryId: reference.window.records.at(-1)!.entryId,
			});
			if (reference.window.beforeFloor === 0) continue;
			// The window reaches back to its first message before the refusal floor; without a marker, to the user turn ahead of it.
			const retainedThrough = findRetainedThrough(entries, SCOPE);
			const first = reference.window.records[reference.window.beforeFloor]!;
			const bound =
				retainedThrough === -1
					? reference.window.records.findLast(
							(record, position) => position < reference.window.beforeFloor && record.message.role === "user",
						)!.index
					: Math.min(first.index, retainedThrough + 1);
			expect(Math.min(...windowReads), label).toBeGreaterThanOrEqual(bound);
			bounded++;
		}
		// The generated cases cover windows of every kind, including windows moved by a refusal floor.
		expect(defined).toBeGreaterThan(1000);
		expect(bounded).toBeGreaterThan(300);
		expect(floored).toBeGreaterThan(100);
	});

	it("finds the unfinished window that the forward reading finds, reading no message before it", () => {
		const next = random(0x2390);
		let found = 0;
		let stopped = 0;
		let passedOver = 0;
		for (let run = 0; run < 4000; run++) {
			const reads: number[] = [];
			const customReads: number[] = [];
			const entries = generateSession(next, Math.floor(next() * 16), reads, customReads);
			const label = JSON.stringify({ run, entries });
			// The label read every body and every record; count only what the reading back reads.
			reads.length = 0;
			customReads.length = 0;
			const record = findUnfinishedRecord(entries, SCOPE);
			const unfinished = record?.kind === "retain" ? unfinishedRetainOf(entries, record) : undefined;
			const messageReads = reads.splice(0);
			const recordReads = customReads.splice(0);
			const reference = forwardUnfinished(entries);
			expect(unfinished, label).toEqual(reference.unfinished);
			expect(messageReads, label).toEqual([]);
			if (reference.passedOver) passedOver++;
			if (reference.stop === -1) continue;
			// The reading back stops at the unfinished window's record, or at the marker that ends every older one.
			expect(Math.min(...recordReads), label).toBeGreaterThanOrEqual(reference.stop);
			if (reference.unfinished) found++;
			else stopped++;
		}
		// The generated cases cover a window found, a marker that ends the reading and a record passed over.
		expect(found).toBeGreaterThan(300);
		expect(stopped).toBeGreaterThan(300);
		expect(passedOver).toBeGreaterThan(100);
	});
});
