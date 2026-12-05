/**
 * Session reducers the generated-session tests' extensions declare for the readers whose carry rules took a `fold` or
 * a `limit` before reducers: the newest results of a tool on the path, a sequence folded over a kind's entries, and a
 * fallback restore walk back through the model changes. Each mirrors the test's reader.
 */
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";

/** The ids of the newest `keep` entries on the path that `matches`, oldest first; a record keeps only those. */
export function newestOnPathReducer(
	id: string,
	matches: (entry: SessionEntry) => boolean,
	keep: number,
): SessionReducer<{ ids: string[] }, string[]> {
	return {
		id,
		version: 1,
		scope: "path",
		retains: `the ids of the newest ${keep} matching entries on the path`,
		init: () => ({ ids: [] }),
		step(state, entry) {
			if (matches(entry)) state.ids.push(entry.id);
		},
		bound: state => ({ ids: state.ids.slice(-keep) }),
		read: state => state.ids.slice(-keep),
		validate: (state): state is { ids: string[] } => isRecord(state) && Array.isArray(state.ids),
	};
}

/**
 * The numbers `seqOf` gives each entry of `kind`, concatenated in order: of every entry of the file (`file`) or of the
 * path. The reader reads them all, so the state keeps them all.
 */
export function sequenceReducer(
	id: string,
	kind: string,
	scope: "file" | "path",
	seqOf: (data: unknown) => number[],
): SessionReducer<{ seq: number[] }, number[]> {
	return {
		id,
		version: 1,
		scope,
		retains: "every number the kind's entries hold",
		init: () => ({ seq: [] }),
		step(state, entry) {
			if (entry.type === "custom" && entry.customType === kind) state.seq.push(...seqOf(entry.data));
		},
		read: state => [...state.seq],
		validate: (state): state is { seq: number[] } => isRecord(state) && Array.isArray(state.seq),
	};
}

/** The model changes and thinking level changes on the path, which a fallback restore walk reads. */
interface FallbackState {
	changes: SessionEntry[];
}

/**
 * An extension's fallback restore walk (`restore`, over the model and thinking level changes of the path) as a
 * reducer. A record keeps the changes from the model change before the newest run of fallback hops on, and the newest
 * thinking level change before them: a later walk stops at that model change or after it, so it reads nothing older.
 */
export function fallbackRestoreReducer<Answer>(
	id: string,
	restore: (changes: readonly SessionEntry[]) => Answer,
): SessionReducer<FallbackState, Answer> {
	const isModelChange = (entry: SessionEntry | undefined) => entry?.type === "model_change";
	return {
		id,
		version: 1,
		scope: "path",
		retains:
			"the model changes from the one before the newest run of fallback hops, and the thinking level before them",
		init: () => ({ changes: [] }),
		step(state, entry) {
			if (entry.type === "model_change" || entry.type === "thinking_level_change") state.changes.push(entry);
		},
		bound(state) {
			const { changes } = state;
			const changeBefore = (end: number) =>
				changes.findLastIndex((entry, index) => index < end && isModelChange(entry));
			const at = changeBefore(changes.length);
			if (at < 0) {
				const level = changes.findLast(entry => entry.type === "thinking_level_change");
				return { changes: level ? [level] : [] };
			}
			let start = at;
			for (let index = changeBefore(at); index >= 0; index = changeBefore(index)) {
				const entry = changes[index]!;
				if (entry.type !== "model_change" || entry.role !== "fallback" || entry.resolvedModelIsFallback !== true)
					break;
				start = index;
			}
			const from = Math.max(changeBefore(start), 0);
			const level = changes.slice(0, from).findLast(entry => entry.type === "thinking_level_change");
			return { changes: [...(level ? [level] : []), ...changes.slice(from)] };
		},
		read: state => restore(state.changes),
		validate: (state): state is FallbackState => isRecord(state) && Array.isArray(state.changes),
	};
}
