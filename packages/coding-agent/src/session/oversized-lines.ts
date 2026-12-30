/**
 * Which session lines hold {@link TRANSCRIPT_READ_CAP} bytes or more: a collab guest cannot fetch such a line, so
 * `SessionManager.patchEntries` rewrites the file rather than leave it whole under a patch record.
 */
import { isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import { TRANSCRIPT_READ_CAP } from "../collab/protocol";

/** Entries that lost a field of their stored line, whose line holds the cap or more. */
const oversizedAsStored = new WeakSet<object>();

/**
 * Whether the JSON of `value` may hold `bytes` bytes or more. Over-estimates:
 * a string's UTF-16 unit counts 6 bytes (`\uXXXX`), any other scalar 24; stops
 * once the estimate reaches `bytes`.
 */
function jsonMayReach(value: unknown, bytes: number): boolean {
	let estimate = 0;
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const next = pending.pop();
		if (typeof next === "string") {
			estimate += 2 + 6 * next.length;
		} else if (Array.isArray(next)) {
			estimate += 2 + next.length;
			for (const item of next) pending.push(item);
		} else if (isRecord(next)) {
			estimate += 2;
			for (const key in next) {
				estimate += 4 + 6 * key.length;
				pending.push(next[key]);
			}
		} else {
			estimate += 24;
		}
		if (estimate >= bytes) return true;
	}
	return false;
}

/**
 * Whether the line of `entry` holds {@link TRANSCRIPT_READ_CAP} bytes or more: as {@link keepStoredSize} was told, else
 * by the JSON of `entry`, as read from its file before a migration, record or blob changes it. Only an entry whose JSON
 * may reach that size is serialized to measure it.
 */
export function isOversizedEntry(entry: object): boolean {
	if (oversizedAsStored.has(entry)) return true;
	if (!jsonMayReach(entry, TRANSCRIPT_READ_CAP)) return false;
	const json = stringifyJson(entry);
	return json !== undefined && Buffer.byteLength(json, "utf8") >= TRANSCRIPT_READ_CAP;
}

/**
 * Keep whether `entry`'s line, `lineBytes` bytes long without its line break, holds the cap or more, before the caller
 * takes a field of the line off `entry`: the line keeps the field.
 */
export function keepStoredSize(entry: object, lineBytes: number): void {
	if (lineBytes >= TRANSCRIPT_READ_CAP) oversizedAsStored.add(entry);
}
