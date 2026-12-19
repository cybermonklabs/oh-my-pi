/**
 * A reducer folded as a session's records fold it: each record built on the one before (its state bounded, encoded,
 * decoded and folded on), checked at its cut against the record built from every entry before that cut.
 */
import { expect, spyOn } from "bun:test";
import { buildResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeEncodedJson,
	encodeReducerState,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { logger } from "@oh-my-pi/pi-utils";

/**
 * The reducers whose state a record build refused as not exact (the build then folded every entry), in build order,
 * from now until `restore` is called.
 */
export function watchRefusals(): { readonly refused: string[]; restore(): void } {
	const refused: string[] = [];
	const debug = logger.debug.bind(logger);
	const spy = spyOn(logger, "debug").mockImplementation((message, context) => {
		if (message.startsWith("Compaction resume record built from every entry")) {
			refused.push(String((context as { reducer?: unknown } | undefined)?.reducer));
		}
		debug(message, context);
	});
	return { refused, restore: () => spy.mockRestore() };
}

/** What {@link foldThroughRecords} saw. */
export interface ChainedRecords<State> {
	/** Each record's encoded state, in cut order. */
	readonly records: string[];
	/** The bounded state of each record, decoded. */
	readonly stored: State[];
}

/**
 * `reducer` folded over `entries` (file order; `onPath` tells a file-scope reducer which lie on the branch) with a
 * record at each of `cuts` (indexes into `entries`, ascending): at each, the state folded on from the previous record
 * must not be refused by `exact` and must encode, bounded, to the bytes of the state folded from `init()` over every
 * entry before the cut, bounded. The next entries are folded on from that record decoded. `visit` sees the state after
 * each entry, with the count of entries folded.
 */
export function foldThroughRecords<State>(
	reducer: SessionReducer<State, unknown, never>,
	entries: readonly SessionEntry[],
	cuts: readonly number[],
	visit?: (state: State, folded: number) => void,
	onPath: (entry: SessionEntry) => boolean = () => true,
): ChainedRecords<State> {
	const records: string[] = [];
	const stored: State[] = [];
	let state = reducer.init();
	let next = 0;
	for (let index = 0; index <= entries.length; index++) {
		if (next < cuts.length && cuts[next] === index) {
			next++;
			expect(reducer.exact?.(state) ?? true, `${reducer.id}: the state at entry ${index} is refused`).toBe(true);
			const onward = encodeReducerState(reducer.bound!(state, 0));
			const full = reducer.init();
			for (const entry of entries.slice(0, index)) reducer.step(full, entry, { onPath: onPath(entry) });
			expect(onward, `${reducer.id}: the record at entry ${index}`).toBe(
				encodeReducerState(reducer.bound!(full, 0)),
			);
			records.push(onward);
			const decoded = decodeEncodedJson(onward);
			expect(reducer.validate(decoded)).toBe(true);
			stored.push(decoded as State);
			state = structuredClone(decoded) as State;
		}
		if (index === entries.length) break;
		const entry = entries[index]!;
		reducer.step(state, entry, { onPath: onPath(entry) });
		visit?.(state, index + 1);
	}
	return { records, stored };
}

/**
 * Checks that `read` gives `expected`, or throws past the reducer's bound and `full`, the same read folded from `init()`
 * over every entry, gives `expected`. Returns whether `read` threw.
 */
export function expectReadOrFence<Answer>(read: () => Answer, full: () => Answer, expected: Answer, label: string) {
	let answer: Answer;
	try {
		answer = read();
	} catch (error) {
		if (!(error instanceof SessionHistoryNotLoadedError) || !error.pastBound) throw error;
		expect(full(), label).toEqual(expected);
		return true;
	}
	expect(answer, label).toEqual(expected);
	return false;
}

/** A seeded generator of numbers in [0, 1) (mulberry32): the same sequence for the same seed. */
export function seeded(seed: number): () => number {
	let value = seed >>> 0;
	return () => {
		value = (value + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(value ^ (value >>> 15), 1 | value);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** `compaction`'s record built from every entry before it, none built on the previous record. */
export function builtAnew(session: SessionManager, compaction: CompactionEntry) {
	const all = session.getEntries();
	const before = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(before.map(entry => [entry.id, entry]));
	const record = buildResumeRecord({
		sessionId: session.getSessionId(),
		entries: before,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		copy: value => JSON.parse(JSON.stringify(value)),
		now: compaction.resume?.builtAt,
	});
	if (!record) throw new Error(`compaction ${compaction.id} has no record built from every entry`);
	return record;
}
