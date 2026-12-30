import { isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { isRecord } from "@oh-my-pi/pi-utils";
import { snapshotEntryValue } from "../session/entry-ownership";
import type { SessionEntryDraft } from "../session/session-entries";
import type { CollabFrame } from "./protocol";

export interface ParsedGuestEntry {
	readonly t: "entry";
	readonly entryType: SessionEntryDraft["type"];
	readonly patch: boolean;
}

const wireEntries = new WeakMap<ParsedGuestEntry, SessionEntryDraft>();
const parseJson = JSON.parse;

/** The decoded journal body stays private until the session manager takes it. */
export function decodeGuestFrame(text: string): CollabFrame | ParsedGuestEntry {
	const frame = parseJson(text) as CollabFrame;
	if (frame.t !== "entry" || !isRecord(frame.entry)) return frame;
	const entry = frame.entry as SessionEntryDraft;
	const incoming: ParsedGuestEntry = { t: "entry", entryType: entry.type, patch: isEntryPatchRecord(entry) };
	wireEntries.set(incoming, entry);
	return incoming;
}

export function isParsedGuestEntry(frame: CollabFrame | ParsedGuestEntry): frame is ParsedGuestEntry {
	return wireEntries.has(frame as ParsedGuestEntry);
}

function guestEntry(frame: ParsedGuestEntry): SessionEntryDraft {
	const entry = wireEntries.get(frame);
	if (!entry) throw new Error("Expected an unconsumed guest journal entry");
	return entry;
}

/** The live agent view and the managed journal each own their message. */
export function snapshotGuestMessage(frame: ParsedGuestEntry) {
	const entry = guestEntry(frame);
	return entry.type === "message" ? snapshotEntryValue(entry.message) : undefined;
}

export function takeGuestEntry(frame: ParsedGuestEntry): SessionEntryDraft {
	const entry = guestEntry(frame);
	wireEntries.delete(frame);
	return entry;
}
