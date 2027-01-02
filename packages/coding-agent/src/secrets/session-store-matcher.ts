/**
 * The matcher of a session-store mask: finds every held value in a text and replaces what it finds
 * with markers.
 *
 * One pass over a text:
 * 1. finds the exact markers of this matcher that the text already holds;
 * 2. finds every occurrence of every held literal in the whole text, overlapping occurrences too,
 *    and every run of {@link MIN_CUT_CHARS} characters or more outside those markers that is part of
 *    a cut literal (a held token or key): a cut of such a value (its start, its end, any part of it)
 *    is masked as the whole value is. An occurrence that lies wholly inside one of those markers is
 *    marker text and is left out; one that overlaps a marker otherwise takes the whole marker, so a
 *    marker is never cut. A cut literal that holds no bracket is found by its runs alone: a marker
 *    opens and closes with a bracket, so each occurrence of it outside the markers is such a run;
 * 3. finds every non-empty match of every held regex in the text between those markers;
 * 4. takes the ranges a caller found in the same text ({@link FoundRanges}), such as every form of a
 *    held bearer, each with the whole of every marker it overlaps in part;
 * 5. replaces each maximal run of ranges that overlap or touch with one marker: that of a held
 *    match rather than a found range, and among those, of the match that starts first, of the
 *    longer one when two start together, of a literal rather than a regex when both match the same
 *    text, and of the regex held first when two regexes do.
 *
 * So every range of one pass is found in the same text and replaced once: no kind of match reads
 * the output of another. `mask` repeats the pass until the text no longer changes, so its result is
 * a fixed point and masking is idempotent. One changing pass is enough unless a regex depends on
 * what surrounds its match (an anchor, a lookaround), a held literal holds marker text, or a found
 * range forms across a marker. With no regex, no literal that holds a bracket and no found ranges,
 * `mask` runs one pass only: its result is the fixed point.
 *
 * No pattern grows with the size of a held value: a literal is found with `indexOf`, starting only
 * within the reach of its key that the {@link LiteralIndex} of the held literals gives, and a cut
 * with one rolling hash of each window of the text, looked up in the {@link CutIndex} of the
 * windows of the cut literals.
 */

import { type KeyReach, LiteralIndex } from "./literal-index";

/** The start of every marker. */
export const MARKER_PREFIX = "[REDACTED:";

/** A marker: the prefix, a label that holds no bracket, and the closing bracket. */
const MARKER_SHAPE = /^\[REDACTED:[^[\]]*\]$/;

/** The fewest characters of a held literal that the mask takes wherever they occur, as it takes the whole literal. */
export const MIN_CUT_CHARS = 24;

/** A held regex, compiled with the global flag, and the marker its matches become. */
export interface MarkedRegex {
	readonly regex: RegExp;
	readonly marker: string;
}

/** Ranges a caller finds in a text itself, such as the encoded forms of a held bearer, and the marker they become. */
export interface FoundRanges {
	readonly marker: string;
	find(text: string): ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

/** Replaces held values in a text with their markers. */
export interface SessionStoreMatcher {
	/**
	 * `text` with every held value, and every range `found` finds, replaced by a marker, until no pass finds one.
	 * Throws rather than return text that may hold one.
	 */
	mask(text: string, found?: FoundRanges): string;
}

interface Span {
	readonly start: number;
	readonly end: number;
}

/** What a match takes of a text; for a literal, a run of its occurrences that overlap or touch. */
interface MatchRange {
	/** Where the match, the first of a run, starts, and how long it is: these rank the ranges. */
	readonly at: number;
	readonly length: number;
	/** What is replaced: the match or the run, with every exact marker it overlaps taken whole. */
	readonly start: number;
	end: number;
	readonly marker: string;
	/** A range a caller found ({@link FoundRanges}): its marker names a run only when no held match is in it. */
	readonly found?: true;
}

const NO_SPANS: readonly Span[] = [];

/** For each prefix of `literal`, the length of its longest proper prefix that is also its suffix. */
function borderLengths(literal: string): Int32Array {
	const borders = new Int32Array(literal.length);
	let matched = 0;
	for (let index = 1; index < literal.length; index++) {
		const code = literal.charCodeAt(index);
		while (matched > 0 && literal.charCodeAt(matched) !== code) matched = borders[matched - 1];
		if (literal.charCodeAt(matched) === code) matched++;
		borders[index] = matched;
	}
	return borders;
}

/** The first of `markers`, which are in text order and apart, that ends after the character at `index`. */
function markerAfter(markers: readonly Span[], index: number): Span | undefined {
	let low = 0;
	let high = markers.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (markers[middle].end <= index) low = middle + 1;
		else high = middle;
	}
	return markers[low];
}

/** The one of `markers`, which are in text order and apart, that holds the character at `index`. */
function markerAt(markers: readonly Span[], index: number): Span | undefined {
	const marker = markerAfter(markers, index);
	return marker !== undefined && marker.start <= index ? marker : undefined;
}

/**
 * Adds the match of `length` characters at `at` to `run`, the range that ends last so far, when it
 * overlaps or touches it, or else as a new range of `ranges` that `marker` replaces. A match that lies
 * wholly inside one of `markers` is marker text, not a value, and is left out; one that overlaps a
 * marker otherwise takes the whole marker, so a marker is never cut. Returns the range that ends last.
 */
function addMatch(
	at: number,
	length: number,
	marker: string,
	markers: readonly Span[],
	run: MatchRange | undefined,
	ranges: MatchRange[],
): MatchRange | undefined {
	let start = at;
	let end = at + length;
	if (markers.length > 0) {
		const first = markerAt(markers, start);
		if (first !== undefined) {
			if (end <= first.end) return run;
			start = first.start;
		}
		end = markerAt(markers, end - 1)?.end ?? end;
	}
	if (run !== undefined && start <= run.end) {
		run.end = Math.max(run.end, end);
		return run;
	}
	const range: MatchRange = { at, length, start, end, marker };
	ranges.push(range);
	return range;
}

/** The base of the polynomial hash of a window or a gram. */
const HASH_BASE = 0x01000193;

/** The weight of a window's first character in its hash: {@link HASH_BASE} to the power of one less than the window. */
function weightOf(chars: number): number {
	let weight = 1;
	for (let power = 1; power < chars; power++) weight = Math.imul(weight, HASH_BASE);
	return weight;
}
const HASH_FIRST = weightOf(MIN_CUT_CHARS);

/**
 * A gram is a run of {@link GRAM_CHARS} characters. Of any {@link GRAM_STRIDE} consecutive positions,
 * one is a multiple of {@link GRAM_STRIDE}, so a window of {@link MIN_CUT_CHARS} characters holds the
 * gram at such a multiple whole: a scan that reads the grams at those multiples only passes no window.
 */
const GRAM_CHARS = 12;
const GRAM_STRIDE = MIN_CUT_CHARS - GRAM_CHARS + 1;
const GRAM_FIRST = weightOf(GRAM_CHARS);

/** The most grams a {@link CutIndex} holds: its bit table of 32 bits a gram stays within 2^30 bits. */
const MAX_CUT_GRAMS = 2 ** 25;

/** Spreads a hash over the 32 bits whose top bits index a table. */
const HASH_SPREAD = 0x9e3779b1;

/** The hash of the `length` characters of `text` that start at `at`. */
function hashOf(text: string, at: number, length: number): number {
	let hash = 0;
	for (let index = at; index < at + length; index++) {
		hash = (Math.imul(hash, HASH_BASE) + text.charCodeAt(index)) | 0;
	}
	return hash;
}

/** The hash of the window one character on from the window of `hash`, whose first character is `first`; `next` follows that window. */
function rollHash(hash: number, first: number, next: number, weight: number): number {
	return (Math.imul(hash - Math.imul(first, weight), HASH_BASE) + next) | 0;
}

/**
 * Each window of {@link MIN_CUT_CHARS} characters of each cut literal at least that long, kept once,
 * and a bit for the hash of each gram of those literals. A text's run of that many characters or
 * more that is part of a cut literal is made of the text's windows that are held. A scan reads the
 * text's grams at multiples of {@link GRAM_STRIDE} only, and where a gram's bit is set it looks up
 * the windows that hold that gram whole: every held window holds one such gram. A window found by
 * its hash is compared character by character with the held one.
 */
class CutIndex {
	/** The cut literals at least {@link MIN_CUT_CHARS} long, one after another. */
	readonly #held: string;
	/** Where each of those literals starts in {@link #held}, then the length of {@link #held}. */
	readonly #starts: Int32Array;
	/** The marker of each of those literals. */
	readonly #markers: string[] = [];
	/** Open addressing, two slots a window or more: where in {@link #held} a held window starts, plus one, or 0 while free. */
	readonly #slots: Int32Array;
	readonly #slotMask: number;
	readonly #slotShift: number;
	/** 32 bits a gram, so the bit of a gram that no held literal holds is mostly clear. */
	readonly #gramBits: Int32Array;
	readonly #gramShift: number;
	#size = 0;

	/**
	 * Holds the windows of each of `literals` that `cuts` names, with the marker `literals` gives it.
	 * Throws when those literals hold more than {@link MAX_CUT_GRAMS} grams.
	 */
	constructor(literals: ReadonlyMap<string, string>, cuts: ReadonlySet<string>) {
		const parts: string[] = [];
		const starts: number[] = [];
		let grams = 0;
		let length = 0;
		for (const [literal, marker] of literals) {
			if (literal.length < MIN_CUT_CHARS || !cuts.has(literal)) continue;
			parts.push(literal);
			starts.push(length);
			this.#markers.push(marker);
			length += literal.length;
			grams += literal.length - GRAM_CHARS + 1;
		}
		if (grams > MAX_CUT_GRAMS) throw new Error("The held session store values are too long to index");
		starts.push(length);
		this.#held = parts.join("");
		this.#starts = Int32Array.from(starts);
		const windows = grams - parts.length * (MIN_CUT_CHARS - GRAM_CHARS);
		let slotBits = 4;
		while (2 ** slotBits < windows * 2) slotBits++;
		this.#slots = new Int32Array(2 ** slotBits);
		this.#slotMask = 2 ** slotBits - 1;
		this.#slotShift = 32 - slotBits;
		let gramBits = 10;
		while (2 ** gramBits < grams * 32) gramBits++;
		this.#gramBits = new Int32Array(2 ** (gramBits - 5));
		this.#gramShift = 32 - gramBits;
		const held = this.#held;
		for (let source = 0; source < parts.length; source++) {
			const start = this.#starts[source];
			const end = this.#starts[source + 1];
			let gram = hashOf(held, start, GRAM_CHARS);
			for (let at = start; ; at++) {
				const bit = Math.imul(gram, HASH_SPREAD) >>> this.#gramShift;
				this.#gramBits[bit >>> 5] |= 1 << (bit & 31);
				if (at + GRAM_CHARS >= end) break;
				gram = rollHash(gram, held.charCodeAt(at), held.charCodeAt(at + GRAM_CHARS), GRAM_FIRST);
			}
			let hash = hashOf(held, start, MIN_CUT_CHARS);
			for (let at = start; ; at++) {
				this.#hold(at, hash);
				if (at + MIN_CUT_CHARS >= end) break;
				hash = rollHash(hash, held.charCodeAt(at), held.charCodeAt(at + MIN_CUT_CHARS), HASH_FIRST);
			}
		}
	}

	/**
	 * The first multiple of {@link GRAM_STRIDE} at or after `from` where `text` holds a gram whose bit
	 * is set, or -1 when there is none: then the text holds no held window that starts at `from` or
	 * later.
	 */
	nextGramIn(text: string, from: number): number {
		if (this.#size === 0) return -1;
		for (let at = from; at + GRAM_CHARS <= text.length; at += GRAM_STRIDE) {
			const bit = Math.imul(hashOf(text, at, GRAM_CHARS), HASH_SPREAD) >>> this.#gramShift;
			if ((this.#gramBits[bit >>> 5] & (1 << (bit & 31))) !== 0) return at;
		}
		return -1;
	}

	/**
	 * Adds each held window of `text` that holds the gram at `from`, which {@link nextGramIn} gave, or
	 * a later gram whose bit is set, to `ranges` as {@link addMatch} adds a match: each run of held
	 * windows that overlap or touch is one range, which the marker of its first window replaces. A
	 * window takes the marker of the first cut literal it is part of. A window that overlaps one of
	 * `markers` is left out: marker text is no part of a cut.
	 */
	addRanges(text: string, from: number, markers: readonly Span[], ranges: MatchRange[]): void {
		let run: MatchRange | undefined;
		for (let gram = from; gram !== -1; gram = this.nextGramIn(text, gram + GRAM_STRIDE)) {
			const first = Math.max(0, gram + GRAM_CHARS - MIN_CUT_CHARS);
			const last = Math.min(gram, text.length - MIN_CUT_CHARS);
			if (first > last) continue;
			let hash = hashOf(text, first, MIN_CUT_CHARS);
			for (let at = first; ; at++) {
				const held = this.#find(text, at, hash);
				if (held !== -1 && (markerAfter(markers, at)?.start ?? text.length) >= at + MIN_CUT_CHARS) {
					run = addMatch(at, MIN_CUT_CHARS, this.#markerAt(held), markers, run, ranges);
				}
				if (at === last) break;
				hash = rollHash(hash, text.charCodeAt(at), text.charCodeAt(at + MIN_CUT_CHARS), HASH_FIRST);
			}
		}
	}

	/** The marker of the cut literal that holds the character of {@link #held} at `index`. */
	#markerAt(index: number): string {
		let low = 0;
		let high = this.#markers.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >>> 1;
			if (this.#starts[middle] <= index) low = middle;
			else high = middle - 1;
		}
		return this.#markers[low];
	}

	/** Where in {@link #held} the held window that `text` holds at `at` starts, or -1; `hash` is the hash of the text's window. */
	#find(text: string, at: number, hash: number): number {
		for (let slot = Math.imul(hash, HASH_SPREAD) >>> this.#slotShift; ; slot = (slot + 1) & this.#slotMask) {
			const held = this.#slots[slot];
			if (held === 0) return -1;
			if (this.#same(text, at, held - 1)) return held - 1;
		}
	}

	/** Holds the window of {@link #held} that starts at `at`, whose hash is `hash`, unless an equal window is held. */
	#hold(at: number, hash: number): void {
		for (let slot = Math.imul(hash, HASH_SPREAD) >>> this.#slotShift; ; slot = (slot + 1) & this.#slotMask) {
			const held = this.#slots[slot];
			if (held === 0) {
				this.#slots[slot] = at + 1;
				this.#size++;
				return;
			}
			if (this.#same(this.#held, at, held - 1)) return;
		}
	}

	/** Whether `text` holds at `at` the window of {@link #held} that starts at `held`. */
	#same(text: string, at: number, held: number): boolean {
		for (let index = 0; index < MIN_CUT_CHARS; index++) {
			if (text.charCodeAt(at + index) !== this.#held.charCodeAt(held + index)) return false;
		}
		return true;
	}
}

/**
 * Adds every occurrence of `literal` in `text` to `ranges` as {@link addMatch} adds a match, each run
 * of occurrences that overlap or touch as one range. The literal's key occurs in the text within
 * `reach`, so the literal starts nowhere else.
 *
 * `indexOf` finds each occurrence. Where the literal overlaps itself (a value that repeats a short
 * unit), a search that resumed one character after each start would compare the whole literal at
 * every character, so those occurrences are walked with the literal's border table instead, which
 * reads each character of the text once.
 */
function addOccurrences(
	text: string,
	literal: string,
	reach: KeyReach,
	marker: string,
	markers: readonly Span[],
	ranges: MatchRange[],
): void {
	const length = literal.length;
	let run: MatchRange | undefined;
	const add = (at: number): void => {
		run = addMatch(at, length, marker, markers, run, ranges);
	};
	let borders: Int32Array | undefined;
	let at = text.indexOf(literal, reach.first);
	while (at !== -1) {
		add(at);
		if (at >= reach.last) break;
		let next = text.indexOf(literal, at + 1);
		if (next !== -1 && next < at + length) {
			borders ??= borderLengths(literal);
			// `matched` characters of the literal end at `index`, so no occurrence that is not yet
			// added starts before `index - matched`; the walk ends once that is past the last one.
			let matched = borders[length - 1];
			let index = at + length;
			let end = index;
			while (index < text.length && index - matched < end) {
				const code = text.charCodeAt(index);
				while (matched > 0 && literal.charCodeAt(matched) !== code) matched = borders[matched - 1];
				if (literal.charCodeAt(matched) === code) matched++;
				index++;
				if (matched === length) {
					add(index - length);
					end = index;
					matched = borders[length - 1];
				}
			}
			next = text.indexOf(literal, index - matched);
		}
		at = next;
	}
}

/**
 * Adds each of `spans`, ranges a caller found, to `ranges` as a range that `marker` replaces. A span that overlaps a
 * marker in part takes the whole marker, so the marker is not cut; one that lies wholly inside a marker, such as a
 * held bearer that is part of the marker's text, is replaced there.
 */
function addFoundRanges(
	spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
	marker: string,
	markers: readonly Span[],
	ranges: MatchRange[],
): void {
	for (const span of spans) {
		let { start, end } = span;
		const first = markerAt(markers, start);
		const last = markerAt(markers, end - 1);
		if (first === undefined || first !== last) {
			start = first?.start ?? start;
			end = last?.end ?? end;
		}
		ranges.push({ at: span.start, length: span.end - span.start, start, end, marker, found: true });
	}
}

class UnionMatcher implements SessionStoreMatcher {
	readonly #markers = new Set<string>();
	readonly #longestMarker: number;
	/** The marker of each held literal. */
	readonly #markerOf: ReadonlyMap<string, string>;
	readonly #literals: LiteralIndex;
	readonly #cuts: CutIndex;
	readonly #regexes: readonly MarkedRegex[];
	/** No regex is held and no held literal holds a bracket, so one pass reaches the fixed point. */
	readonly #onePass: boolean;

	constructor(literals: ReadonlyMap<string, string>, regexes: readonly MarkedRegex[], cuts: ReadonlySet<string>) {
		for (const marker of literals.values()) this.#markers.add(marker);
		for (const { marker } of regexes) this.#markers.add(marker);
		let longestMarker = 0;
		for (const marker of this.#markers) {
			// The scan for exact markers relies on this shape: no marker overlaps another.
			if (!MARKER_SHAPE.test(marker)) throw new Error("A session store marker has an unexpected shape");
			longestMarker = Math.max(longestMarker, marker.length);
		}
		this.#longestMarker = longestMarker;

		let bracketed = false;
		for (const literal of literals.keys()) bracketed ||= literal.includes("[") || literal.includes("]");
		this.#markerOf = literals;
		// The index leaves out an empty literal.
		this.#literals = new LiteralIndex(
			Array.from(literals.keys()).filter(
				literal => literal.length < MIN_CUT_CHARS || !cuts.has(literal) || /[[\]]/.test(literal),
			),
		);
		this.#cuts = new CutIndex(literals, cuts);

		for (const { regex } of regexes) {
			// `matchAll` refuses a regex without the global flag: refused here, the build fails, not a write.
			if (!regex.global) throw new Error("A held session store regex is not global");
		}
		this.#regexes = regexes;
		this.#onePass = regexes.length === 0 && !bracketed;
	}

	mask(text: string, found?: FoundRanges): string {
		// A bracket-free literal, and so each window of one, cannot partly overlap a marker, so a match
		// in the first pass's result lies wholly inside a marker, which is no value, or in text the pass
		// left as it was, where the pass would have found it: with no regex, that result is the fixed point.
		if (this.#onePass && found === undefined) return this.#pass(text, undefined);
		// A range is whole exact markers and characters outside them, and one marker replaces it. So a
		// pass that changes the text leaves fewer characters outside the exact markers, or as many and
		// fewer markers: the text settles within `text.length` changing passes. Should it not, the
		// throw fails the write.
		let current = text;
		for (let pass = 0; pass <= text.length; pass++) {
			const next = this.#pass(current, found);
			if (next === current) return current;
			current = next;
		}
		throw new Error("Session store masking did not settle");
	}

	/**
	 * One pass over `text` (see the module comment). The ranges `found` finds in `text` join the held matches, and a
	 * run that holds a held match takes the marker of the first held match in it. With no key, gram or regex to run
	 * and nothing found, `text` is returned as it is.
	 */
	#pass(text: string, found: FoundRanges | undefined): string {
		const reaches = this.#literals.reachesIn(text);
		const firstGram = this.#cuts.nextGramIn(text, 0);
		const spans = found?.find(text) ?? NO_SPANS;
		// The common case: no key of a held literal occurs, no gram of one does, and there is no regex to run.
		if (reaches === undefined && firstGram === -1 && this.#regexes.length === 0 && spans.length === 0) return text;
		const markers = this.#markersIn(text);
		const ranges: MatchRange[] = [];
		if (reaches !== undefined) this.#addLiteralRanges(text, reaches, markers, ranges);
		if (firstGram !== -1) this.#cuts.addRanges(text, firstGram, markers, ranges);
		this.#addRegexRanges(text, markers, ranges);
		if (found !== undefined) addFoundRanges(spans, found.marker, markers, ranges);
		if (ranges.length === 0) return text;
		// The match that starts first names a merged range, the longer one when two start together.
		// The sort is stable: matches of one start and one length keep the order they were found in,
		// a whole literal's before a cut's, and a cut's before a regex's. In this order the ranges
		// start in text order too.
		ranges.sort((a, b) => a.at - b.at || b.length - a.length);
		const parts: string[] = [];
		let from = 0;
		for (let index = 0; index < ranges.length;) {
			const { start } = ranges[index];
			let { marker, found: unnamed } = ranges[index];
			let end = ranges[index].end;
			for (index++; index < ranges.length && ranges[index].start <= end; index++) {
				end = Math.max(end, ranges[index].end);
				if (unnamed && ranges[index].found !== true) ({ marker, found: unnamed } = ranges[index]);
			}
			parts.push(text.slice(from, start), marker);
			from = end;
		}
		parts.push(text.slice(from));
		return parts.join("");
	}

	/** The exact markers of this matcher in `text`, in order. A marker holds no bracket inside, so no two overlap. */
	#markersIn(text: string): readonly Span[] {
		let at = text.indexOf(MARKER_PREFIX);
		if (at === -1) return NO_SPANS;
		const spans: Span[] = [];
		let close = -1;
		while (at !== -1) {
			// The first closing bracket after the prefix; the last one found still is while it lies ahead.
			if (close < at + MARKER_PREFIX.length) {
				close = text.indexOf("]", at + MARKER_PREFIX.length);
				if (close === -1) break;
			}
			const end = close + 1;
			if (end - at <= this.#longestMarker && this.#markers.has(text.slice(at, end))) {
				spans.push({ start: at, end });
				at = text.indexOf(MARKER_PREFIX, end);
			} else {
				at = text.indexOf(MARKER_PREFIX, at + 1);
			}
		}
		return spans;
	}

	#addLiteralRanges(text: string, reaches: Iterable<KeyReach>, markers: readonly Span[], ranges: MatchRange[]): void {
		// Every literal of a reach is one of `#markerOf`'s: the index holds no other.
		for (const reach of reaches) {
			for (const literal of reach.literals) {
				addOccurrences(text, literal, reach, this.#markerOf.get(literal)!, markers, ranges);
			}
		}
	}

	#addRegexRanges(text: string, markers: readonly Span[], ranges: MatchRange[]): void {
		if (this.#regexes.length === 0) return;
		if (markers.length === 0) {
			this.#addRegexMatches(text, 0, ranges);
			return;
		}
		let from = 0;
		for (const marker of markers) {
			if (marker.start > from) this.#addRegexMatches(text.slice(from, marker.start), from, ranges);
			from = marker.end;
		}
		if (from < text.length) this.#addRegexMatches(text.slice(from), from, ranges);
	}

	/** Adds each non-empty regex match in `segment`, the text that starts at `offset` between two markers. */
	#addRegexMatches(segment: string, offset: number, ranges: MatchRange[]): void {
		for (const { regex, marker } of this.#regexes) {
			// `matchAll` starts at the regex's `lastIndex` and steps over an empty match, as `replace` does.
			regex.lastIndex = 0;
			for (const match of segment.matchAll(regex)) {
				const length = match[0].length;
				// An empty match masks nothing.
				if (length === 0) continue;
				const at = offset + match.index;
				ranges.push({ at, length, start: at, end: at + length, marker });
			}
		}
	}
}

/**
 * Builds the matcher for `literals` (each held value and its marker) and `regexes`. `cuts` names the
 * literals of which a run of {@link MIN_CUT_CHARS} characters or more is masked too, as the whole
 * literal is. Throws when it cannot build one; nothing of a matcher that failed to build is kept.
 */
export function buildSessionStoreMatcher(
	literals: ReadonlyMap<string, string>,
	regexes: readonly MarkedRegex[],
	cuts: ReadonlySet<string>,
): SessionStoreMatcher {
	return new UnionMatcher(literals, regexes, cuts);
}
