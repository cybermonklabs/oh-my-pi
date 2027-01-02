export const ARTIFACT_ID_PATTERN = String.raw`\d+|[0-9a-z]{9}-[0-9a-z]{13}`;
const ARTIFACT_ID_RE = new RegExp(`^(?:${ARTIFACT_ID_PATTERN})$`);
const ARTIFACT_FILE_RE = new RegExp(`^(${ARTIFACT_ID_PATTERN})\\.log$`);
const ARTIFACT_URL_RE = new RegExp(`artifact://(${ARTIFACT_ID_PATTERN})(?![0-9A-Za-z_%-])`, "gi");
const NUMBERED_ARTIFACT_ID = /^\d+$/;

const ARTIFACT_ID_TIME_DIGITS = 9;
const ARTIFACT_ID_RANDOM_DIGITS = 13;
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const UNBIASED_BYTE_LIMIT = 256 - (256 % BASE36.length);

export const ARTIFACT_ID_TIME_RANGE: readonly [start: number, end: number] = [
	Date.UTC(2020, 0, 1),
	Date.UTC(2200, 0, 1),
];

export const ARTIFACT_ID_RANDOM_SPACE = BigInt(BASE36.length) ** BigInt(ARTIFACT_ID_RANDOM_DIGITS);

export type RandomBytes = (bytes: Uint8Array) => void;

const defaultRandom: RandomBytes = bytes => {
	crypto.getRandomValues(bytes);
};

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

function hasIdTime(id: string): boolean {
	const time = Number.parseInt(id.slice(0, ARTIFACT_ID_TIME_DIGITS), 36);
	return time >= ARTIFACT_ID_TIME_RANGE[0] && time < ARTIFACT_ID_TIME_RANGE[1];
}

export function isArtifactId(text: string): boolean {
	return ARTIFACT_ID_RE.test(text) && (NUMBERED_ARTIFACT_ID.test(text) || hasIdTime(text));
}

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

export function artifactIdOfFileName(name: string): string | undefined {
	const id = ARTIFACT_FILE_RE.exec(name)?.[1];
	return id !== undefined && isArtifactId(id) ? id : undefined;
}

export function artifactUrlIds(text: string): string[] {
	if (!/artifact:\/\//i.test(text)) return [];
	const ids = new Set<string>();
	for (const match of text.matchAll(ARTIFACT_URL_RE)) {
		const id = match[1]!.toLowerCase();
		if (isArtifactId(id)) ids.add(id);
	}
	return [...ids].sort(compareArtifactIds);
}
