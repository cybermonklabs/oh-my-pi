/**
 * An extension, as a fixture, that declares the reducer of a relay extension's branch-time reader: the time each
 * event's card was written on the branch, the event's first ledger record winning over its first card's position (the
 * running newest message time). The reader's consumer takes the times of the last 72 hours, so the reducer keeps
 * those: a record stores the times of the 72 hours before its build, with the events it dropped in a filter
 * (`evicted-filter.ts`), and a read that needs a dropped time throws the typed error.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { pastReducerBound, type SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mayHaveDropped, withDropped } from "./evicted-filter";

const cardKinds = ["relay-message", "relay-free-message", "fuzz-relay-message"];
const ledgerKinds = ["relay-replay-delivered", "relay-free-replay-delivered", "fuzz-relay-replay-delivered"];
/** The window the reader's consumer takes times of. */
export const BRANCH_TIME_WINDOW_MS = 72 * 3_600_000;

/** Neutral fixture of the branch-time reader: first ledger time wins over first card position. */
export function branchTimesFullRead(entries: readonly SessionEntry[]): Map<string, number> {
	const ledger = new Map<string, number>();
	const positions = new Map<string, number>();
	let newest = Number.NEGATIVE_INFINITY;
	for (const entry of entries) {
		if (entry.type === "message" || entry.type === "custom_message") {
			const stamp = Date.parse(entry.timestamp);
			if (!Number.isNaN(stamp)) newest = Math.max(newest, stamp);
		}
		if (entry.type === "custom_message") {
			if (!cardKinds.includes(entry.customType)) continue;
			const event = cardEvent(entry);
			if (event !== undefined && !positions.has(event) && Number.isFinite(newest)) positions.set(event, newest);
			continue;
		}
		if (entry.type !== "custom" || !ledgerKinds.includes(entry.customType) || !isRecord(entry.data)) continue;
		const data = entry.data;
		if (typeof data.event_id === "string" && typeof data.at === "number" && !ledger.has(data.event_id)) {
			ledger.set(data.event_id, data.at);
		}
	}
	for (const [event, at] of positions) if (!ledger.has(event)) ledger.set(event, at);
	return ledger;
}

/** What the reader's consumer reads at `now`: the times of the last 72 hours. */
export function branchTimesInWindow(times: ReadonlyMap<string, number>, now: number): Map<string, number> {
	return new Map([...times].filter(([, at]) => at > now - BRANCH_TIME_WINDOW_MS));
}

/** The details identity wins; legacy text cards carry their event id in a structured card block. */
function cardEvent(entry: SessionEntry): string | undefined {
	if (entry.type !== "custom_message") return undefined;
	if (isRecord(entry.details)) {
		if (typeof entry.details.event_id === "string" && entry.details.event_id !== "") return entry.details.event_id;
		if (typeof entry.details.dedupe_key === "string" && entry.details.dedupe_key !== "") return undefined;
	}
	const text =
		typeof entry.content === "string"
			? entry.content
			: entry.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("\n");
	const lines = text.split("\n");
	if (lines[0] !== "relay:") return undefined;
	for (const line of lines.slice(1)) {
		const raw = /^ {2}(id|event_id): (.+)$/.exec(line)?.[2];
		if (raw === undefined) continue;
		let value: unknown = raw;
		if (raw.startsWith('"')) {
			try {
				value = JSON.parse(raw);
			} catch {
				return undefined;
			}
		}
		return typeof value === "string" && value !== "" && value !== "unknown" ? value : undefined;
	}
	return undefined;
}

type StoredTime = number | "NaN" | "Infinity" | "-Infinity" | "-0";
interface FirstTimes {
	order: string[];
	times: Record<string, StoredTime>;
}

export interface BranchTimeState {
	newest?: number;
	ledger: FirstTimes;
	positions: FirstTimes;
	/** The events whose times the bound dropped, as a filter: a later record or card of one may not be its first. */
	dropped: string;
	/** Events met again after the bound may have dropped them, by when. */
	uncertain: [string, number][];
}

function stored(at: number): StoredTime {
	return Object.is(at, -0) ? "-0" : Number.isFinite(at) ? at : (String(at) as "NaN" | "Infinity" | "-Infinity");
}

function keepFirst(state: BranchTimeState, target: FirstTimes, event: string, at: number): void {
	if (Object.hasOwn(target.times, event)) return;
	if (mayHaveDropped(state.dropped, event)) {
		const uncertain = state.uncertain.findIndex(([key]) => key === event);
		if (uncertain === -1) state.uncertain.push([event, at]);
		else if (at > state.uncertain[uncertain]![1] || Number.isNaN(state.uncertain[uncertain]![1]))
			state.uncertain[uncertain] = [event, at];
		return;
	}
	target.order.push(event);
	Object.defineProperty(target.times, event, {
		value: stored(at),
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

function recentTimes(source: FirstTimes, after: number, dropped: string[]): FirstTimes {
	const times: Record<string, StoredTime> = {};
	const order = source.order.filter(event => {
		const value = source.times[event]!;
		if (Number(value) > after) {
			Object.defineProperty(times, event, { value, enumerable: true, writable: true, configurable: true });
			return true;
		}
		dropped.push(event);
		return false;
	});
	return { order, times };
}

export const branchTimeReducer: SessionReducer<BranchTimeState, Map<string, number>> = {
	id: "fixture.branch-time",
	version: 2,
	scope: "path",
	retains: "the first ledger time and first card position of each event of the last 72 hours on the path",
	init: () => ({ ledger: { order: [], times: {} }, positions: { order: [], times: {} }, dropped: "", uncertain: [] }),
	step(state, entry) {
		if (entry.type === "message" || entry.type === "custom_message") {
			const stamp = Date.parse(entry.timestamp);
			if (!Number.isNaN(stamp)) state.newest = Math.max(state.newest ?? -Infinity, stamp);
		}
		if (entry.type === "custom_message" && cardKinds.includes(entry.customType)) {
			const event = cardEvent(entry);
			if (event !== undefined && state.newest !== undefined) keepFirst(state, state.positions, event, state.newest);
		} else if (entry.type === "custom" && ledgerKinds.includes(entry.customType) && isRecord(entry.data)) {
			const data = entry.data;
			if (typeof data.event_id === "string" && typeof data.at === "number") {
				keepFirst(state, state.ledger, data.event_id, data.at);
			}
		}
	},
	bound(state, builtAt) {
		const after = builtAt - BRANCH_TIME_WINDOW_MS;
		const dropped: string[] = [];
		const ledger = recentTimes(state.ledger, after, dropped);
		const positions = recentTimes(state.positions, after, dropped);
		return {
			...state,
			ledger,
			positions,
			dropped: withDropped(state.dropped, dropped),
			uncertain: state.uncertain.filter(([, at]) => at > after),
		};
	},
	read(state, now) {
		const after = now - BRANCH_TIME_WINDOW_MS;
		const uncertain = state.uncertain.find(([, at]) => at > after);
		if (uncertain) throw pastReducerBound(branchTimeReducer, `the first time of event ${uncertain[0]}`);
		const times = new Map<string, number>();
		for (const event of state.ledger.order) times.set(event, Number(state.ledger.times[event]!));
		for (const event of state.positions.order) {
			if (times.has(event)) continue;
			const at = Number(state.positions.times[event]!);
			if (at > after && mayHaveDropped(state.dropped, event)) {
				throw pastReducerBound(
					branchTimeReducer,
					`whether event ${event} has a ledger time from before the window`,
				);
			}
			times.set(event, at);
		}
		return branchTimesInWindow(times, now);
	},
	validate: (state): state is BranchTimeState =>
		isRecord(state) &&
		isRecord(state.ledger) &&
		isRecord(state.positions) &&
		Array.isArray(state.ledger.order) &&
		isRecord(state.ledger.times) &&
		Array.isArray(state.positions.order) &&
		isRecord(state.positions.times) &&
		typeof state.dropped === "string" &&
		Array.isArray(state.uncertain),
};

export default function registerBranchTime(api: ExtensionAPI): void {
	api.registerSessionReducer(branchTimeReducer, { cardKinds, ledgerKinds });
}
