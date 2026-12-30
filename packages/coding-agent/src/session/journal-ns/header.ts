/**
 * The session ID a journal's header line names, read from a pinned descriptor by the stores' own rule
 * (`session-storage.ts`, the id row rule): the header is the first line, or the second when the first is a title slot
 * (`parseTitleSlotLine`, any length), and its newline lies within the first `HEADER_LIMIT` bytes. Publication reads a
 * sealed stage with it; binding, first installation and backup admission read a live file with it.
 */
import * as fs from "node:fs";
import { parseTitleSlotLine } from "../session-title-slot";
import type { NsRefusal } from "./errors";

/**
 * The first bytes read for the header line: the stores' `SESSION_HEADER_PREFIX_BYTES` (64 KiB). Kept here so the
 * module never imports `session-storage.ts`; the publish rows pin it to that constant by behaviour.
 */
export const HEADER_LIMIT = 65_536;
const NEWLINE = 0x0a;

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

/**
 * The session ID of the header in the first `length` bytes of `fd` (positioned reads; the descriptor's offset is not
 * used). `file` names the refusal and `what` the file in its reason ("stage", "journal"). A missing, malformed or
 * late header is `changed`.
 */
export function headerSessionId(fd: number, length: number, file: string, what: string): string | NsRefusal {
	const buffer = new Uint8Array(Math.min(HEADER_LIMIT, length));
	let read = 0;
	while (read < buffer.length) {
		const got = fs.readSync(fd, buffer, read, buffer.length - read, read);
		if (got === 0) break;
		read += got;
	}
	const head = buffer.subarray(0, read);
	const decoder = new TextDecoder();
	const first = head.indexOf(NEWLINE);
	if (first < 0) return changed(file, `the ${what} has no header line within its first bytes`);
	const slot = parseTitleSlotLine(decoder.decode(head.subarray(0, first)));
	const start = slot ? first + 1 : 0;
	const end = slot ? head.indexOf(NEWLINE, start) : first;
	if (end < 0) return changed(file, `the ${what} has no header line within its first bytes`);
	let header: unknown;
	try {
		header = JSON.parse(decoder.decode(head.subarray(start, end)));
	} catch {
		return changed(file, `the ${what} header is not JSON`);
	}
	if (typeof header !== "object" || header === null || !("type" in header) || header.type !== "session") {
		return changed(file, `the ${what} does not start with a session header`);
	}
	return "id" in header && typeof header.id === "string" ? header.id : changed(file, "the header names no ID");
}
