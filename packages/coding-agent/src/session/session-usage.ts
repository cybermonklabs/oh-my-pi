/**
 * The session's usage totals, as its entry index (`SessionEntryIndex`) sums them, and the usage reducer that folds
 * them with the side calls of the context's usage window; a record stores the origins the totals counted packed
 * ({@link packOrigins}).
 */
import type { Usage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { setOwnField } from "./cold-entries";
import type { SessionEntry, UsageStatistics } from "./session-entries";
import { pastReducerBound, type SessionReducer } from "./session-reducers";

export function emptyUsageStatistics(): UsageStatistics {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		orchestrationInput: 0,
		orchestrationOutput: 0,
		orchestrationCacheRead: 0,
		premiumRequests: 0,
		cost: 0,
		subagentCost: 0,
	};
}

/** The child's usage a completed `task` result's details hold. */
export function taskUsageFrom(details: unknown): Usage | undefined {
	if (details === null || typeof details !== "object") return undefined;
	const maybeUsage = (details as Record<string, unknown>).usage;
	return maybeUsage !== null && typeof maybeUsage === "object" ? (maybeUsage as Usage) : undefined;
}

/** The usage `entry` counts toward the session's totals: a side call's, an assistant reply's, a `task` result's. */
export function entryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "model_usage") return entry.usage;
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (message.role === "assistant") return message.usage;
	if (message.role === "toolResult" && message.toolName === "task") return taskUsageFrom(message.details);
	return undefined;
}

function addUsage(target: UsageStatistics, usage: Usage | undefined): void {
	if (!usage) return;
	target.input += usage.input;
	target.output += usage.output;
	target.cacheRead += usage.cacheRead;
	target.cacheWrite += usage.cacheWrite;
	target.totalTokens += usage.totalTokens;
	target.orchestrationInput += usage.orchestration?.input ?? 0;
	target.orchestrationOutput += usage.orchestration?.output ?? 0;
	target.orchestrationCacheRead += usage.orchestration?.cacheRead ?? 0;
	target.premiumRequests += usage.premiumRequests ?? 0;
	target.cost += usage.cost.total;
}

/**
 * Add `entry`'s usage to `totals`, as the session's entry index (`SessionEntryIndex`) sums it. With `counted`, the
 * origins already counted, a recovery copy's usage (`copyOf`, which `SessionManager.appendEntryCopies` writes) counts
 * once per origin, `copyOf ?? id`, as journal-wide totals count it: the first entry of each origin is counted, and
 * its origin added to `counted`.
 */
export function addEntryUsage(totals: UsageStatistics, entry: SessionEntry, counted?: Record<string, true>): void {
	const usage = entryUsage(entry);
	if (!usage) return;
	if (counted) {
		const origin = entry.copyOf ?? entry.id;
		if (Object.hasOwn(counted, origin)) return;
		setOwnField(counted, origin, true);
	}
	addUsage(totals, usage);
	// Completed `task` results carry the child's spend; tracked apart so the
	// status line can split the session's own cost from its subagents'.
	if (entry.type === "message" && entry.message.role === "toolResult") {
		totals.subagentCost += usage.cost.total;
	}
}

/** Whether `entry` bounds the model calls a context's usage window counts before its first kept entry. */
export function isUsageWindowBoundary(entry: SessionEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "custom_message" ||
		entry.type === "branch_summary" ||
		entry.type === "compaction" ||
		entry.type === "reset_boundary"
	);
}

/**
 * Most bytes a record stores for each usage origin at 10,000 origins, counted as the record stores
 * {@link usageReducer}'s state (zstd, then base64). An origin is an entry id, 32 random bits
 * (`crypto.randomUUID().slice(-8)`, from `generateId`), so an exact set of 10,000 of them needs at least about 20.2
 * bits each. {@link packOrigins} spends about that (20.2 bits each at 10,000, 21.2 at 5,000); zstd stores their base64
 * text in about as many bytes (its literal code gives a base64 character about 6 bits), and the record's base64 adds a
 * third: about 3.4 bytes.
 */
export const USAGE_ORIGIN_STORED_BYTES = 4;

/** An origin as `generateId` mints entry ids: 8 lowercase hex digits, which pack as one 32-bit value. */
const HEX_ORIGIN = /^[0-9a-f]{8}$/;

/**
 * {@link UsageReducerState.origins} as a bounded state stores them ({@link packOrigins}): every origin, exactly, in
 * the same bytes for the same set whatever order they were counted in.
 */
export interface PackedOrigins {
	/** How many origins {@link bits} holds. */
	count: number;
	/**
	 * The origins of 8 lowercase hex digits as 32-bit values in ascending order, in base64: each value's gap from the
	 * one before it, less one (the first value's gap is from zero), Rice-coded with `k` bits, the most for which
	 * `count * 2^k` is at most 2^32: the gap's quotient by 2^k as that many 1 bits and a 0 bit, then its remainder in
	 * `k` bits, the highest first. The bits fill each byte from its highest bit on; the last byte is padded with 0 bits.
	 */
	bits: string;
	/** Every other origin, sorted. */
	other: string[];
}

/** The remainder bits of {@link PackedOrigins.bits} for `count` values: the most `k` with `count * 2^k <= 2^32`. */
function riceBits(count: number): number {
	let k = 32;
	while (k > 0 && count * 2 ** k > 2 ** 32) k--;
	return k;
}

/**
 * `origins`, each once, packed as {@link PackedOrigins} says. The gaps of `count` values sum to under 2^32, so with
 * `k` from {@link riceBits} their quotients take under `2 * count` 1 bits: at most `count * (k + 3)` bits in all, 21
 * bits each at 10,000 origins (20.2 on average for random ids).
 */
export function packOrigins(origins: Iterable<string>): PackedOrigins {
	const hex = new Set<number>();
	const other = new Set<string>();
	for (const origin of origins) {
		if (HEX_ORIGIN.test(origin)) hex.add(Number.parseInt(origin, 16));
		else other.add(origin);
	}
	const values = [...hex].sort((a, b) => a - b);
	const k = riceBits(values.length);
	const step = 2 ** k;
	let total = 0;
	let previous = -1;
	for (const value of values) {
		total += Math.floor((value - previous - 1) / step) + 1 + k;
		previous = value;
	}
	const bytes = new Uint8Array(Math.ceil(total / 8));
	let at = 0;
	previous = -1;
	for (const value of values) {
		const gap = value - previous - 1;
		previous = value;
		for (let ones = Math.floor(gap / step); ones > 0; ones--, at++) {
			bytes[at >> 3] = bytes[at >> 3]! | (0x80 >> (at & 7));
		}
		// The quotient's closing 0 bit.
		at++;
		for (let bit = k - 1; bit >= 0; bit--, at++) {
			if ((gap >>> bit) & 1) bytes[at >> 3] = bytes[at >> 3]! | (0x80 >> (at & 7));
		}
	}
	return { count: values.length, bits: Buffer.from(bytes).toString("base64"), other: [...other].sort() };
}

/**
 * The origins `packed` holds, or undefined where they are not as {@link packOrigins} packs them: bits that end before
 * `count` values, or that go on past the last value's byte or pad it with a 1 bit; a value past 2^32 - 1; base64 that
 * `Buffer` would not write; or other origins out of order, repeated or of 8 lowercase hex digits.
 */
export function unpackOrigins(packed: PackedOrigins): Record<string, true> | undefined {
	const bytes = Buffer.from(packed.bits, "base64");
	if (bytes.toString("base64") !== packed.bits) return undefined;
	const k = riceBits(packed.count);
	const step = 2 ** k;
	const end = bytes.length * 8;
	const bitAt = (at: number): number => (bytes[at >> 3]! >> (7 - (at & 7))) & 1;
	const origins: Record<string, true> = {};
	let at = 0;
	let previous = -1;
	for (let n = 0; n < packed.count; n++) {
		let quotient = 0;
		for (;;) {
			if (at >= end) return undefined;
			if (bitAt(at++) === 0) break;
			quotient++;
		}
		if (at + k > end) return undefined;
		let remainder = 0;
		for (let bit = 0; bit < k; bit++) remainder = remainder * 2 + bitAt(at++);
		const value = previous + 1 + quotient * step + remainder;
		if (value > 0xffff_ffff) return undefined;
		previous = value;
		setOwnField(origins, value.toString(16).padStart(8, "0"), true);
	}
	if (bytes.length !== Math.ceil(at / 8)) return undefined;
	for (; at < end; at++) if (bitAt(at) !== 0) return undefined;
	let before: string | undefined;
	for (const origin of packed.other) {
		if (typeof origin !== "string" || HEX_ORIGIN.test(origin) || (before !== undefined && origin <= before)) {
			return undefined;
		}
		before = origin;
		setOwnField(origins, origin, true);
	}
	return origins;
}

function isPackedOrigins(origins: unknown): origins is PackedOrigins {
	return (
		isRecord(origins) &&
		Number.isSafeInteger(origins.count) &&
		(origins.count as number) >= 0 &&
		typeof origins.bits === "string" &&
		Array.isArray(origins.other)
	);
}

/**
 * The origins a stored {@link usageReducer} state counted (a resume record's state, decoded), unpacked; undefined
 * when `state` holds none in a form this build reads.
 */
export function storedUsageOrigins(state: unknown): Record<string, true> | undefined {
	if (!isRecord(state)) return undefined;
	const { origins } = state;
	if (isPackedOrigins(origins)) return unpackOrigins(origins);
	return isRecord(origins) ? (origins as Record<string, true>) : undefined;
}

/**
 * The direct spend a stored {@link usageReducer} state holds (a resume record's, decoded): its own totals' `cost`
 * less `subagentCost`, which is the spend of everything before the cut the record was written at. Undefined when
 * the state holds no totals this build reads.
 */
export function storedUsageDirectSpend(state: unknown): number | undefined {
	if (!isRecord(state)) return undefined;
	const { totals } = state;
	if (!isRecord(totals)) return undefined;
	const { cost, subagentCost } = totals;
	if (typeof cost !== "number" || typeof subagentCost !== "number") return undefined;
	if (!Number.isFinite(cost) || !Number.isFinite(subagentCost)) return undefined;
	return Math.max(0, cost - subagentCost);
}

/** Packed origins a validation decoded, kept for the fold that steps the same stored state. */
const decodedOrigins = new WeakMap<PackedOrigins, Record<string, true>>();

function decodeOrigins(packed: PackedOrigins): Record<string, true> | undefined {
	let origins = decodedOrigins.get(packed);
	if (!origins) {
		origins = unpackOrigins(packed);
		if (origins) decodedOrigins.set(packed, origins);
	}
	return origins;
}

/**
 * The origins `state` counted, as the set its fold adds to: a bounded state's packed origins are decoded at its first
 * entry with usage, and the set is the state's own from then on (another state that holds the same packed origins
 * decodes its own).
 */
function countedOrigins(state: UsageReducerState): Record<string, true> {
	const { origins } = state;
	if (!isPackedOrigins(origins)) return origins;
	const decoded = decodeOrigins(origins);
	if (!decoded) throw new Error(`${usageReducer.id}: its stored origins are not packed as packOrigins packs them`);
	decodedOrigins.delete(origins);
	state.origins = decoded;
	return decoded;
}

/**
 * State of {@link usageReducer}. Side-call counts are absolute: the number of side calls on the path before a place,
 * counting those a bounded state dropped ({@link offset}).
 */
export interface UsageReducerState {
	totals: UsageStatistics;
	/**
	 * The origins {@link totals} counted ({@link addEntryUsage}): every one, as a later copy may name any of them. A
	 * bounded state holds them packed ({@link PackedOrigins}), and a fold decodes them at its first entry with usage.
	 */
	origins: Record<string, true> | PackedOrigins;
	/** Side calls on the path from {@link offset} on, in path order, as the window's reader adds them. */
	calls: Usage[];
	/** Side calls on the path before `calls[0]`, which a bounded state dropped. */
	offset: number;
	/** By entry on the path: side calls before its window boundary. A bounded state drops every prior position. */
	positions: Record<string, number>;
	/** The side calls before the newest window boundary. */
	boundary: number;
	/** The side calls before the current window. */
	start: number;
	/** Whether a bounded state dropped entry positions before its cut. */
	trimmed: boolean;
	/** A compaction whose first kept entry this state cannot place: its window is not known here. */
	lost?: string;
}

export interface UsageReducerAnswer {
	totals: UsageStatistics;
	activeModelUsage: Usage[];
}

/**
 * The session's usage totals ({@link SessionManager.getUsageStatistics}) and the side calls of the context's usage window
 * (`forEachActiveModelUsage` in session-stats.ts) as a fold: totals over every entry, side calls on the path.
 */
export const usageReducer: SessionReducer<UsageReducerState, UsageReducerAnswer> = {
	id: "core.usage",
	version: 4,
	scope: "file",
	retains:
		"the usage totals with the origins they counted, packed, and the side calls from the newest usage window " +
		"boundary, without older entry positions",
	init: () => ({
		totals: emptyUsageStatistics(),
		origins: {},
		calls: [],
		offset: 0,
		positions: {},
		boundary: 0,
		start: 0,
		trimmed: false,
	}),
	step(state, entry, { onPath }) {
		if (entryUsage(entry) !== undefined) addEntryUsage(state.totals, entry, countedOrigins(state));
		if (!onPath) return;
		setOwnField(state.positions, entry.id, state.boundary);
		if (entry.type === "model_usage") state.calls.push(entry.usage);
		const count = state.offset + state.calls.length;
		if (entry.type === "compaction") {
			const kept = entry.firstKeptEntryId;
			if (Object.hasOwn(state.positions, kept)) {
				state.start = state.positions[kept]!;
				delete state.lost;
			} else if (state.trimmed && kept !== "") {
				// The kept entry may lie before this state's window, or nowhere on the path: only the older entries tell.
				state.lost = entry.id;
			} else {
				state.start = count;
				delete state.lost;
			}
		} else if (entry.type === "reset_boundary") {
			state.start = count;
			delete state.lost;
		}
		if (isUsageWindowBoundary(entry)) state.boundary = count;
	},
	/**
	 * A record's compaction keeps the first entry from its cut, so its usage window starts at the newest window
	 * boundary before the cut: the side calls from there on are kept, and no entry's position (a later compaction that
	 * keeps an entry from before the cut throws the typed error). The origins are kept whole, packed.
	 */
	bound(state) {
		const from = state.boundary;
		const trimmed = state.trimmed || Object.keys(state.positions).length > 0;
		return {
			...state,
			origins: isPackedOrigins(state.origins) ? state.origins : packOrigins(Object.keys(state.origins)),
			calls: state.calls.slice(Math.max(from - state.offset, 0)),
			offset: Math.max(from, state.offset),
			positions: {},
			trimmed,
		};
	},
	read(state) {
		if (state.lost !== undefined) {
			throw pastReducerBound(usageReducer, `compaction ${state.lost} keeps an entry from before the usage window`);
		}
		if (state.start < state.offset) {
			throw pastReducerBound(usageReducer, "the usage window starts before the retained side calls");
		}
		return { totals: { ...state.totals }, activeModelUsage: state.calls.slice(state.start - state.offset) };
	},
	validate: (state): state is UsageReducerState =>
		isRecord(state) &&
		isRecord(state.totals) &&
		isRecord(state.origins) &&
		(!isPackedOrigins(state.origins) || decodeOrigins(state.origins) !== undefined) &&
		Array.isArray(state.calls) &&
		Number.isSafeInteger(state.offset) &&
		isRecord(state.positions) &&
		Number.isSafeInteger(state.boundary) &&
		Number.isSafeInteger(state.start) &&
		typeof state.trimmed === "boolean" &&
		(state.lost === undefined || typeof state.lost === "string"),
};
