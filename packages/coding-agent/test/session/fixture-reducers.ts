/** Fixture reducers for tool-result windows, sequence folds and fallback restoration, with independent full-history readers. */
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
/**
 * An extension's fallback restore walk over `branch`: the newest model change on the branch, the one before it, the
 * change a run of live fallbacks before it started from, the thinking level in force before that run (`"auto"` with
 * none), and the newest thinking level.
 */
export function fallbackRestoreView(branch: readonly SessionEntry[]) {
	const changeBefore = (end: number) =>
		branch.findLastIndex((entry, index) => index < end && entry.type === "model_change");
	const levelBefore = (end: number) => {
		const at = branch.findLastIndex((entry, index) => index < end && entry.type === "thinking_level_change");
		if (at < 0) return "auto";
		const entry = branch[at]!;
		const level = entry.type === "thinking_level_change" ? (entry.configured ?? entry.thinkingLevel) : undefined;
		return typeof level === "string" && level !== "" ? level : undefined;
	};
	const isLiveFallback = (entry: SessionEntry) =>
		entry.type === "model_change" && entry.role === "fallback" && entry.resolvedModelIsFallback === true;
	const at = changeBefore(branch.length);
	if (at < 0) return undefined;
	let start = at;
	for (let index = changeBefore(at); index >= 0 && isLiveFallback(branch[index]!); index = changeBefore(index)) {
		start = index;
	}
	return {
		entry: branch[at]!.id,
		previous: branch[changeBefore(at)]?.id,
		walkedFrom: branch[changeBefore(start)]?.id,
		walkedFromLevel: levelBefore(start),
		currentLevel: levelBefore(branch.length),
	};
}
