/**
 * The reducers the extensions of `resume-record.test.ts` declare, registered when this module loads. The test and
 * the open probe it runs (`resume-record-open-probe.ts`) both import it, so both processes hold the same reducers and a
 * record one builds is read by the other under the same digest.
 */
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { registerSessionReducer, type SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";
import { fallbackRestoreReducer } from "./fixture-reducers";

/** A card an extension writes, whose first time on the branch its reader dates by the newest message time. */
export const CARD_TYPE = "test.resume-record.card";
/** A card an extension writes, whose values its reader folds. */
export const FOLDED_CARD_TYPE = "test.resume-record.folded-card";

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

/** The fallback restore walk, through the reducer its extension declares. */
export const FALLBACK_REDUCER = fallbackRestoreReducer("test.resume-record.fallback", fallbackRestoreView);

/** The event a card of {@link CARD_TYPE} or {@link FOLDED_CARD_TYPE} names, or its value. */
function cardData(entry: SessionEntry, customType: string): Record<string, unknown> | undefined {
	if (entry.type !== "custom_message" || entry.customType !== customType) return undefined;
	return isRecord(entry.details) ? entry.details : undefined;
}

interface CardTimesState {
	newest: number | null;
	times: [string, number][];
}

/** The card-time reader as its extension's reducer: the running newest message time, and each event's first card's. */
export const CARD_TIMES_REDUCER: SessionReducer<CardTimesState, number | undefined, string> = {
	id: "test.resume-record.card-times",
	version: 1,
	scope: "path",
	retains: "the running newest message time and the time of each event's first card",
	init: () => ({ newest: null, times: [] }),
	step(state, entry) {
		if (entry.type !== "message" && entry.type !== "custom_message") return;
		state.newest = Math.max(state.newest ?? Number.NEGATIVE_INFINITY, Date.parse(entry.timestamp));
		const event = cardData(entry, CARD_TYPE)?.event;
		if (typeof event === "string" && !state.times.some(([key]) => key === event))
			state.times.push([event, state.newest]);
	},
	read: (state, _now, event) => state.times.find(([key]) => key === event)?.[1],
	validate: (state): state is CardTimesState => isRecord(state) && Array.isArray(state.times),
};

interface FoldedCardState {
	seen: unknown[];
	newest: number | null;
}

/** The folded-card readers as their extension's reducer: each card's value in order, and the newest time on the path. */
export const FOLDED_CARD_REDUCER: SessionReducer<FoldedCardState, FoldedCardState> = {
	id: "test.resume-record.folded-card",
	version: 1,
	scope: "file",
	retains: "every card's value and the newest message time on the path",
	init: () => ({ seen: [], newest: null }),
	step(state, entry, { onPath }) {
		const card = cardData(entry, FOLDED_CARD_TYPE);
		if (card) state.seen.push(card.n);
		if (onPath && (entry.type === "message" || entry.type === "custom_message")) {
			state.newest = Math.max(state.newest ?? Number.NEGATIVE_INFINITY, Date.parse(entry.timestamp));
		}
	},
	read: state => ({ seen: [...state.seen], newest: state.newest }),
	validate: (state): state is FoldedCardState => isRecord(state) && Array.isArray(state.seen),
};

registerSessionReducer(FALLBACK_REDUCER);
registerSessionReducer(CARD_TIMES_REDUCER);
registerSessionReducer(FOLDED_CARD_REDUCER);
