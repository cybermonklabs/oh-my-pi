/**
 * Artifact ids. New spills are files named `<id>.log` at the session's `local://` root.
 *
 * A tagged id ({@link newArtifactId}) has a time in 9 base36 digits, a hyphen and 13 random base36
 * characters (`0mjlwa3k2-q7z0x4m1p9b2c`). It cannot equal a numbered id from an older session.
 */

/**
 * An artifact id's shape, as a regular expression source: an older artifact's number, or a new id. A new-form match is
 * an id only when its time lies in {@link ARTIFACT_ID_TIME_RANGE} ({@link isArtifactId}).
 */
export const ARTIFACT_ID_PATTERN = String.raw`\d+|[0-9a-z]{9}-[0-9a-z]{13}`;
const ARTIFACT_ID_RE = new RegExp(`^(?:${ARTIFACT_ID_PATTERN})$`);
const ARTIFACT_FILE_RE = new RegExp(`^(${ARTIFACT_ID_PATTERN})\\.log$`);
/** Every `artifact://<id>` in free text; the id must not run on into a longer name. */
const ARTIFACT_URL_RE = new RegExp(`artifact://(${ARTIFACT_ID_PATTERN})(?![0-9A-Za-z_%-])`, "gi");
const NUMBERED_ARTIFACT_ID = /^\d+$/;

/** Base36 digits of the time a new id starts with. */
const ARTIFACT_ID_TIME_DIGITS = 9;
/** Random base36 characters after the hyphen. */
const ARTIFACT_ID_RANDOM_DIGITS = 13;
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
/** Bytes from here on are drawn again: 252 = 7 * 36, so the bytes kept map evenly onto the 36 characters. */
const UNBIASED_BYTE_LIMIT = 256 - (256 % BASE36.length);

/**
 * The times a new id can carry, `[start, end)` in milliseconds since the epoch: 2020-01-01 to 2200-01-01. Making an
 * id at a time outside is refused ({@link newArtifactId}), never folded into the range: two clock readings a fold
 * brings together would make one id twice. A new-form name whose time lies outside is no id, so an ordinary name
 * that happens to have the shape is not taken for one.
 */
export const ARTIFACT_ID_TIME_RANGE: readonly [start: number, end: number] = [
	Date.UTC(2020, 0, 1),
	Date.UTC(2200, 0, 1),
];

/**
 * The random parts one millisecond can give: 36^13, about 1.7e20, at least 2^64. Two ids made in the same encoded
 * millisecond (a clock set back, or another machine's clock) collide with probability at most 2^-64 for that pair;
 * ids of different milliseconds never collide. An allocation that redraws after a taken id has that many tries, so
 * its own chance is at most the number of tries times the per-pair bound. An id whose file exists is never
 * given: each file is created exclusively, and a fresh id is drawn.
 */
export const ARTIFACT_ID_RANDOM_SPACE = BigInt(BASE36.length) ** BigInt(ARTIFACT_ID_RANDOM_DIGITS);

/** A source of random bytes: fills `bytes`. */
export type RandomBytes = (bytes: Uint8Array) => void;

const defaultRandom: RandomBytes = bytes => {
	crypto.getRandomValues(bytes);
};

/**
 * A new artifact id, made at `now` (default: the current time, which must lie in {@link ARTIFACT_ID_TIME_RANGE};
 * outside it, making an id is refused) from
 * `random` (default: the platform's cryptographic source): the time in 9 base36 digits, a hyphen, then 13 base36
 * characters, each from one byte of a 16-byte pool, a byte from 252 on drawn again so that none is favored.
 */
export function newArtifactId(options: { now?: number; random?: RandomBytes } = {}): string {
	const random = options.random ?? defaultRandom;
	const [start, end] = ARTIFACT_ID_TIME_RANGE;
	const millisecond = Math.floor(options.now ?? Date.now());
	if (!(millisecond >= start && millisecond < end)) {
		throw new RangeError(
			`No artifact id can be made at ${new Date(millisecond).toISOString()}: the clock must read ${new Date(start).toISOString()} to ${new Date(end).toISOString()}`,
		);
	}
	const pool = new Uint8Array(16);
	let next = pool.length;
	let id = `${millisecond.toString(36).padStart(ARTIFACT_ID_TIME_DIGITS, "0")}-`;
	while (id.length < ARTIFACT_ID_TIME_DIGITS + 1 + ARTIFACT_ID_RANDOM_DIGITS) {
		if (next === pool.length) {
			random(pool);
			next = 0;
		}
		const byte = pool[next++]!;
		if (byte < UNBIASED_BYTE_LIMIT) id += BASE36[byte % BASE36.length];
	}
	return id;
}

/** Whether a new-form id's time lies in {@link ARTIFACT_ID_TIME_RANGE}. */
function hasIdTime(id: string): boolean {
	const time = Number.parseInt(id.slice(0, ARTIFACT_ID_TIME_DIGITS), 36);
	return time >= ARTIFACT_ID_TIME_RANGE[0] && time < ARTIFACT_ID_TIME_RANGE[1];
}

/** Whether `text` is an artifact id: an older artifact's number, or a new id whose time is in range. */
export function isArtifactId(text: string): boolean {
	return ARTIFACT_ID_RE.test(text) && (NUMBERED_ARTIFACT_ID.test(text) || hasIdTime(text));
}

/** The order of artifact ids: numbered ones by number, then new ones by their text, which is the order they were made. */
export function compareArtifactIds(a: string, b: string): number {
	const aNumbered = NUMBERED_ARTIFACT_ID.test(a);
	const bNumbered = NUMBERED_ARTIFACT_ID.test(b);
	if (aNumbered !== bNumbered) return aNumbered ? -1 : 1;
	if (aNumbered) {
		const difference = Number(a) - Number(b);
		if (difference !== 0) return difference;
	}
	return a < b ? -1 : a > b ? 1 : 0;
}

/** The id carried by a spill filename (`7.log` → "7"). */
export function artifactIdOfFileName(name: string): string | undefined {
	const id = ARTIFACT_FILE_RE.exec(name)?.[1];
	return id !== undefined && isArtifactId(id) ? id : undefined;
}

/** Distinct artifact ids that `text` names in `artifact://<id>` links, in {@link compareArtifactIds} order. */
export function artifactUrlIds(text: string): string[] {
	if (!/artifact:\/\//i.test(text)) return [];
	const ids = new Set<string>();
	for (const match of text.matchAll(ARTIFACT_URL_RE)) {
		const id = match[1]!.toLowerCase();
		if (isArtifactId(id)) ids.add(id);
	}
	return [...ids].sort(compareArtifactIds);
}
