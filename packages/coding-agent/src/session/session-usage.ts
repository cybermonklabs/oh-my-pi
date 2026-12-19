/**
 * The session's usage totals, as its entry index (`SessionEntryIndex`) sums them, and the usage reducer that folds
 * them with the side calls of the context's usage window; a record stores the newest origins the totals counted,
 * packed ({@link packOrigins}), and a Bloom filter of the older ones.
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
	addCountedUsage(totals, entry, usage);
}

/** Add `usage`, which `entry` holds, to `totals`, as the first entry of its origin. */
function addCountedUsage(totals: UsageStatistics, entry: SessionEntry, usage: Usage): void {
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
 * How many origins a bucket of {@link UsageReducerState.origins} holds: the origins are numbered in the order the totals
 * counted them, and a bucket holds those of one run of this many numbers. A fold keeps the newest two buckets.
 */
export const USAGE_ORIGIN_BUCKET = 1024;

/**
 * Most bytes a record stores for each usage origin it keeps, counted as the record stores {@link usageReducer}'s
 * state (zstd, then base64). An origin is an entry id, 32 random bits (`crypto.randomUUID().slice(-8)`, from
 * `generateId`). {@link packOrigins} spends about 24 bits on each of a bucket's 1,024 random ids; zstd stores their
 * base64 text in about as many bytes (its literal code gives a base64 character about 6 bits), and the record's base64
 * adds a third. Measured: about 4.03 bytes each, the 1,808 origins kept of 10,000 counted.
 */
export const USAGE_ORIGIN_STORED_BYTES = 5;

/** An origin as `generateId` mints entry ids: 8 lowercase hex digits, which pack as one 32-bit value. */
const HEX_ORIGIN = /^[0-9a-f]{8}$/;

/** A set of origins as a bounded state stores one bucket: exactly, in the same bytes whatever their order. */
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
 * {@link UsageReducerState.origins} as a bounded state stores them: the newest two buckets ({@link USAGE_ORIGIN_BUCKET}),
 * each packed. Which bucket an origin is in is part of what it stores: a packed set is sorted, and the order the
 * origins were counted in, which decides what a later bound drops, survives only as the bucket.
 */
export interface PackedOriginBuckets {
	/** The bucket before {@link newer}; empty while no bucket was filled. */
	older: PackedOrigins;
	/** The bucket the next origin counted goes to. */
	newer: PackedOrigins;
}

function isPackedBuckets(origins: unknown): origins is PackedOriginBuckets {
	return isRecord(origins) && isPackedOrigins(origins.older) && isPackedOrigins(origins.newer);
}

/** The bucket the next of `counted` origins goes to: a fold keeps it and the one before it. */
function newestBucket(counted: number): number {
	return Math.floor(counted / USAGE_ORIGIN_BUCKET);
}

/** `origins` of a state that counted `counted` origins, by bucket, packed as a bounded state stores them. */
function packBuckets(origins: Record<string, number>, counted: number): PackedOriginBuckets {
	const newest = newestBucket(counted);
	const older: string[] = [];
	const newer: string[] = [];
	for (const [origin, bucket] of Object.entries(origins)) {
		if (bucket === newest) newer.push(origin);
		else if (bucket === newest - 1) older.push(origin);
	}
	return { older: packOrigins(older), newer: packOrigins(newer) };
}

/**
 * The origins `packed` holds, each with its bucket, for a state that counted `counted` origins; undefined where either
 * bucket is not packed as {@link packOrigins} packs it, or holds other than the origins its numbers give it: a full
 * bucket before the newest, and the rest of `counted` in the newest.
 */
function unpackBuckets(packed: PackedOriginBuckets, counted: number): Record<string, number> | undefined {
	const newest = newestBucket(counted);
	const older = unpackOrigins(packed.older);
	const newer = unpackOrigins(packed.newer);
	if (!older || !newer) return undefined;
	const olderCount = Object.keys(older).length;
	const newerCount = Object.keys(newer).length;
	if (olderCount !== (newest > 0 ? USAGE_ORIGIN_BUCKET : 0) || newerCount !== counted - newest * USAGE_ORIGIN_BUCKET) {
		return undefined;
	}
	const origins: Record<string, number> = {};
	for (const origin of Object.keys(older)) setOwnField(origins, origin, newest - 1);
	for (const origin of Object.keys(newer)) setOwnField(origins, origin, newest);
	return Object.keys(origins).length === olderCount + newerCount ? origins : undefined;
}

/** Packed origins a validation decoded, with the count they were decoded for, kept for the fold of that state. */
const decodedOrigins = new WeakMap<PackedOriginBuckets, { counted: number; origins: Record<string, number> }>();

function decodeOrigins(packed: PackedOriginBuckets, counted: number): Record<string, number> | undefined {
	const decoded = decodedOrigins.get(packed);
	if (decoded?.counted === counted) return decoded.origins;
	const origins = unpackBuckets(packed, counted);
	if (origins) decodedOrigins.set(packed, { counted, origins });
	return origins;
}

/**
 * The origins `state` counted, each with its bucket, as the set its fold adds to: a bounded state's packed origins are
 * decoded at its first entry with usage, and the set is the state's own from then on (another state that holds the
 * same packed origins decodes its own).
 */
function countedOrigins(state: UsageReducerState): Record<string, number> {
	const { origins } = state;
	if (!isPackedBuckets(origins)) return origins;
	const decoded = decodeOrigins(origins, state.counted);
	if (!decoded) throw new Error(`${usageReducer.id}: its stored origins are not packed as packOrigins packs them`);
	decodedOrigins.delete(origins);
	state.origins = decoded;
	return decoded;
}

/**
 * Bits of {@link UsageReducerState.evicted}: each position is one 16-bit word of an origin's SHA-256. A fresh origin
 * reads as held at about `(1 - e^(-5n/65536))^5` with `n` evicted: 0.00024% at 1,024, 2.2% at 8,192, 31% at 20,480.
 */
export const USAGE_EVICTED_BITS = 65_536;
/** The bits each origin sets in {@link UsageReducerState.evicted}. */
export const USAGE_EVICTED_HASHES = 5;
/**
 * Most bytes a record stores for {@link UsageReducerState.evicted} (zstd, then base64): a fixed allowance, not a cost
 * per origin. Measured: 5,992 at 1,024 evicted origins, at most 10,972 at 9,216 (half its bits set), and less as more
 * bits are set.
 */
export const USAGE_EVICTED_STORED_MAX_BYTES = 11 * 1024;

/** The {@link USAGE_EVICTED_HASHES} bits of `origin` in {@link UsageReducerState.evicted}. */
function evictedBits(origin: string): number[] {
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(origin).digest());
	const bits: number[] = [];
	for (let index = 0; index < USAGE_EVICTED_HASHES; index++)
		bits.push((digest[index * 2]! << 8) | digest[index * 2 + 1]!);
	return bits;
}

/** Whether `evicted` may hold `origin`: false only for an origin never evicted. */
function mayBeEvicted(evicted: string | undefined, origin: string): boolean {
	if (evicted === undefined) return false;
	const filter = Buffer.from(evicted, "base64");
	return evictedBits(origin).every(bit => (filter[bit >> 3]! & (1 << (bit & 7))) !== 0);
}

function isEvictedFilter(evicted: unknown): evicted is string {
	if (typeof evicted !== "string") return false;
	const filter = Buffer.from(evicted, "base64");
	return filter.length === USAGE_EVICTED_BITS / 8 && filter.toString("base64") === evicted;
}

/** Moves the origins of `bucket` from `origins`, `state`'s own, to its filter of evicted origins. */
function evictBucket(state: UsageReducerState, origins: Record<string, number>, bucket: number): void {
	const filter =
		state.evicted === undefined ? new Uint8Array(USAGE_EVICTED_BITS / 8) : Buffer.from(state.evicted, "base64");
	for (const [origin, at] of Object.entries(origins)) {
		if (at !== bucket) continue;
		delete origins[origin];
		for (const bit of evictedBits(origin)) filter[bit >> 3]! |= 1 << (bit & 7);
	}
	state.evicted = Buffer.from(filter).toString("base64");
}

/**
 * Count `entry`'s `usage` once per origin, `copyOf ?? id`, as {@link addEntryUsage} does, and number each new origin
 * into its bucket; the step that fills a bucket evicts the one two before it. A copy whose origin the filter of
 * evicted origins may hold counts as a copy of an origin already counted ({@link UsageReducerState.evicted}).
 */
function countUsage(state: UsageReducerState, entry: SessionEntry, usage: Usage): void {
	const origins = countedOrigins(state);
	const origin = entry.copyOf ?? entry.id;
	if (Object.hasOwn(origins, origin)) return;
	if (entry.copyOf !== undefined && mayBeEvicted(state.evicted, origin)) return;
	setOwnField(origins, origin, newestBucket(state.counted));
	state.counted++;
	const newest = newestBucket(state.counted);
	if (newest >= 2 && state.counted === newest * USAGE_ORIGIN_BUCKET) evictBucket(state, origins, newest - 2);
	addCountedUsage(state.totals, entry, usage);
}

/**
 * State of {@link usageReducer}. Side-call counts are absolute: the number of side calls on the path before a place,
 * counting those a bounded state dropped ({@link offset}).
 */
export interface UsageReducerState {
	totals: UsageStatistics;
	/** How many origins {@link totals} counted: the number the next one takes. */
	counted: number;
	/**
	 * The origins of the newest two buckets {@link totals} counted ({@link addEntryUsage}), each with its bucket: its
	 * number divided by {@link USAGE_ORIGIN_BUCKET}. A bounded state stores them packed ({@link PackedOriginBuckets}),
	 * and a fold decodes them at its first entry with usage.
	 */
	origins: Record<string, number> | PackedOriginBuckets;
	/**
	 * A Bloom filter, base64, of the origins of every bucket before the newest two, which the step that filled a bucket
	 * evicted: absent until it first did. A copy whose origin it may hold counts as a copy of an origin already counted,
	 * in every fold alike: where a false hit names an origin never counted (a fork's first copy of an entry the fork
	 * does not hold), the totals leave out that copy's usage, which the entry index counts.
	 */
	evicted?: string;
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
	version: 6,
	scope: "file",
	retains:
		"the usage totals with the newest two buckets of 1,024 origins they counted, packed, and a " +
		`${USAGE_EVICTED_BITS}-bit Bloom filter of the older origins, and the side calls from the newest usage window ` +
		"boundary, without older entry positions",
	init: () => ({
		totals: emptyUsageStatistics(),
		counted: 0,
		origins: {},
		calls: [],
		offset: 0,
		positions: {},
		boundary: 0,
		start: 0,
		trimmed: false,
	}),
	step(state, entry, { onPath }) {
		const usage = entryUsage(entry);
		if (usage !== undefined) countUsage(state, entry, usage);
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
	 * keeps an entry from before the cut throws the typed error). The origins of the newest two buckets are kept,
	 * packed, and the filter of the older ones: both follow the count alone, so a record built on the previous record
	 * keeps what a record built from every entry keeps. The window is stored as starting there too, with no compaction
	 * lost: a resume, and the next record, step the record's own compaction before any read, and it sets the window
	 * again. So the window an earlier compaction set leaves no trace, and a record built on the previous record stores
	 * what a record built from every entry stores. The filter goes last whatever step added it.
	 */
	bound(state) {
		const from = state.boundary;
		const offset = Math.max(from, state.offset);
		const { lost: _lost, evicted, ...rest } = state;
		return {
			...rest,
			origins: isPackedBuckets(state.origins) ? state.origins : packBuckets(state.origins, state.counted),
			calls: state.calls.slice(Math.max(from - state.offset, 0)),
			offset,
			positions: {},
			start: offset,
			trimmed: state.trimmed || Object.keys(state.positions).length > 0,
			...(evicted !== undefined && { evicted }),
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
		Number.isSafeInteger(state.counted) &&
		(state.counted as number) >= 0 &&
		isRecord(state.origins) &&
		(!isPackedBuckets(state.origins) || decodeOrigins(state.origins, state.counted as number) !== undefined) &&
		(newestBucket(state.counted as number) < 2 ? state.evicted === undefined : isEvictedFilter(state.evicted)) &&
		Array.isArray(state.calls) &&
		Number.isSafeInteger(state.offset) &&
		isRecord(state.positions) &&
		Number.isSafeInteger(state.boundary) &&
		Number.isSafeInteger(state.start) &&
		typeof state.trimmed === "boolean" &&
		(state.lost === undefined || typeof state.lost === "string"),
};
