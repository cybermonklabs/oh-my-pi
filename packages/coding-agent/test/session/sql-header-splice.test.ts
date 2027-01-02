/**
 * The header a project move writes for a session, and how that header replaces the stored header bytes among a
 * SQL-stored session's parts: a header that still fits is padded with spaces so no byte after it moves; a longer one
 * moves every later byte by the bytes it grew.
 */
import { describe, expect, it } from "bun:test";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	type HeaderPart,
	headerDelta,
	movedHeader,
	spliceHeader,
} from "@oh-my-pi/pi-coding-agent/session/sql-header-splice";

/** The store's part size on SQLite, MySQL and MariaDB (PART_BYTES in sql-session-storage.ts). */
const PART_BYTES = 1024 * 1024;
const ID = "0197a5c2-6b1e-7c3d-9f20-4a8b1c2d3e4f";
const PARENT = "0197a5c2-0000-7c3d-9f20-4a8b1c2d3e4f";
const OLD = "/work/old-project";
const NEW = "/work/new-project-with-a-longer-name";
const OLD_BUCKET = "/sessions/--work-old-project--";
const NEW_BUCKET = "/sessions/--work-new-project-with-a-longer-name--";

/** A path map that moves `from` and every path under it to `to`, and keeps every other path. */
function under(from: string, to: string): (value: string) => string {
	return value => (value === from || value.startsWith(`${from}/`) ? `${to}${value.slice(from.length)}` : value);
}

const rebase = under(OLD, NEW);
const moveFile = under(OLD_BUCKET, NEW_BUCKET);

function header(fields: Record<string, unknown> = {}): SessionHeader {
	return {
		type: "session",
		version: 3,
		id: ID,
		timestamp: "2027-01-02T00:00:00.000Z",
		cwd: OLD,
		...fields,
	} as SessionHeader;
}

function parsed(bytes: Buffer | undefined): Record<string, unknown> | undefined {
	return bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8"));
}

/** The header `movedHeader` gives for `stored` under `map`, or no bytes when it gives none. */
function moved(stored: SessionHeader, map: (value: string) => string): Buffer {
	return movedHeader(stored, map, moveFile) ?? Buffer.alloc(0);
}

/** One part per line, as an append on SQLite, MySQL and MariaDB stores lines that fit one part. */
function lineParts(lines: readonly string[]): HeaderPart[] {
	const parts: HeaderPart[] = [];
	let offset = 0;
	for (const line of lines) {
		const bytes = Buffer.from(line, "utf8");
		parts.push({ offset, bytes });
		offset += bytes.byteLength;
	}
	return parts;
}

/** `bytes` in parts of `size` bytes from `offset`, the last one shorter. */
function cutParts(bytes: Buffer, size: number, offset = 0): HeaderPart[] {
	const parts: HeaderPart[] = [];
	for (let at = 0; at < bytes.byteLength; at += size) {
		parts.push({ offset: offset + at, bytes: bytes.subarray(at, Math.min(at + size, bytes.byteLength)) });
	}
	return parts;
}

function joined(parts: readonly HeaderPart[]): Buffer {
	return Buffer.concat(parts.map(part => part.bytes));
}

function offsets(parts: readonly HeaderPart[]): number[] {
	return parts.map(part => part.offset);
}

function text(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("utf8");
}

/** The stored header's byte range in `content`, as a move reads it. */
function range(content: Buffer): { start: number; end: number } {
	const prefix = sessionHeaderFromPrefix(content);
	return { start: prefix?.start ?? -1, end: prefix?.end ?? -1 };
}

const ENTRY = `${JSON.stringify({ type: "message", id: "aa", message: { role: "user", content: "first turn" } })}\n`;
const REPLY = `${JSON.stringify({ type: "message", id: "bb", message: { role: "assistant", content: "a reply" } })}\n`;

describe("the header a project move writes", () => {
	it("U1: rebases a cwd at or under the moved tree and keeps every other field as it was", () => {
		const nested = header({ cwd: `${OLD}/packages/app`, title: "kept title", version: 3 });
		const root = header();
		expect({
			nested: movedHeader(nested, rebase, moveFile)?.toString("utf8"),
			root: movedHeader(root, rebase, moveFile)?.toString("utf8"),
		}).toEqual({
			nested: JSON.stringify({ ...nested, cwd: `${NEW}/packages/app` }),
			root: JSON.stringify({ ...root, cwd: NEW }),
		});
	});

	it("U2: rebases the string entries of additionalDirectories, keeps the other entries, and adds none when absent", () => {
		const listed = header({ additionalDirectories: [`${OLD}/lib`, "/elsewhere/tools", 7, null, OLD] });
		const onlyListed = header({ cwd: "/elsewhere", additionalDirectories: ["/elsewhere/a", `${OLD}/lib`] });
		const absent = parsed(movedHeader(header(), rebase, moveFile));
		expect({
			listed: parsed(movedHeader(listed, rebase, moveFile)),
			onlyListed: parsed(movedHeader(onlyListed, rebase, moveFile)),
			absent,
			absentKey: absent !== undefined && "additionalDirectories" in absent,
		}).toEqual({
			listed: { ...listed, cwd: NEW, additionalDirectories: [`${NEW}/lib`, "/elsewhere/tools", 7, null, NEW] },
			onlyListed: { ...onlyListed, additionalDirectories: ["/elsewhere/a", `${NEW}/lib`] },
			absent: { ...header(), cwd: NEW },
			absentKey: false,
		});
	});

	it("U3: maps a string parentSession by the session file map alone and keeps any other value", () => {
		const parentFile = `${OLD_BUCKET}/2027-01-01T00-00-00-000Z_${PARENT}.jsonl`;
		const child = header({ cwd: "/elsewhere", parentSession: parentFile });
		const nullParent = header({ parentSession: null });
		const numberParent = header({ parentSession: 5 });
		const outsideParent = header({ parentSession: "/other/sessions/p.jsonl" });
		// A parent path under the moved tree but outside the moved session buckets: only the file map applies to it.
		const treeParent = header({ cwd: "/elsewhere", parentSession: `${OLD}/custom.jsonl` });
		expect({
			child: parsed(movedHeader(child, rebase, moveFile)),
			nullParent: parsed(movedHeader(nullParent, rebase, moveFile)),
			numberParent: parsed(movedHeader(numberParent, rebase, moveFile)),
			outsideParent: parsed(movedHeader(outsideParent, rebase, moveFile)),
			treeParent: movedHeader(treeParent, rebase, moveFile),
		}).toEqual({
			child: { ...child, parentSession: `${NEW_BUCKET}/2027-01-01T00-00-00-000Z_${PARENT}.jsonl` },
			nullParent: { ...nullParent, cwd: NEW, parentSession: null },
			numberParent: { ...numberParent, cwd: NEW, parentSession: 5 },
			outsideParent: { ...outsideParent, cwd: NEW },
			treeParent: undefined,
		});
	});

	it("U4: gives no header when the move changes no field", () => {
		const untouched = header({
			cwd: "/elsewhere",
			additionalDirectories: ["/elsewhere/lib", 3],
			parentSession: "/other/sessions/p.jsonl",
		});
		expect({
			untouched: movedHeader(untouched, rebase, moveFile),
			bare: movedHeader(header({ cwd: "/elsewhere" }), rebase, moveFile),
		}).toEqual({ untouched: undefined, bare: undefined });
	});

	it("U5: gives no header when cwd is not a string, whatever else the move would change", () => {
		const moving = { additionalDirectories: [`${OLD}/lib`], parentSession: `${OLD_BUCKET}/p.jsonl` };
		const missing = header(moving) as unknown as Record<string, unknown>;
		delete missing.cwd;
		expect({
			number: movedHeader(header({ ...moving, cwd: 42 }), rebase, moveFile),
			nullCwd: movedHeader(header({ ...moving, cwd: null }), rebase, moveFile),
			missing: movedHeader(missing as unknown as SessionHeader, rebase, moveFile),
		}).toEqual({ number: undefined, nullCwd: undefined, missing: undefined });
	});
});

describe("the new header among a session's stored parts", () => {
	it("U6: a shorter or equal header moves no byte: delta 0, padded with spaces to the stored range, offsets unchanged", () => {
		const stored = header({ cwd: `${OLD}/a-fairly-long-subdirectory-name` });
		const lines = [`${JSON.stringify(stored)}\n`, ENTRY, REPLY];
		const parts = lineParts(lines);
		const { start, end } = range(joined(parts));
		const shorter = moved(stored, under(OLD, "/w"));
		// The same number of bytes: only the letters of the path change.
		const equal = moved(stored, under(OLD, "/work/moo-project"));
		const shortSplice = spliceHeader(parts, start, end, shorter);
		const equalSplice = spliceHeader(parts, start, end, equal);
		expect({
			deltas: [headerDelta(shorter, start, end), headerDelta(equal, start, end)],
			equalLength: equal.byteLength === end - start,
			shortOffsets: offsets(shortSplice),
			equalOffsets: offsets(equalSplice),
			shortHeader: text(shortSplice[0]?.bytes ?? Buffer.alloc(0)),
			equalHeader: text(equalSplice[0]?.bytes ?? Buffer.alloc(0)),
			rest: [shortSplice.slice(1).map(part => text(part.bytes)), equalSplice.slice(1).map(part => text(part.bytes))],
		}).toEqual({
			deltas: [0, 0],
			equalLength: true,
			shortOffsets: offsets(parts),
			equalOffsets: offsets(parts),
			shortHeader: `${shorter.toString("utf8")}${" ".repeat(end - start - shorter.byteLength)}\n`,
			equalHeader: `${equal.toString("utf8")}\n`,
			rest: [
				[ENTRY, REPLY],
				[ENTRY, REPLY],
			],
		});
	});

	it("U7: a longer header moves every later part by the bytes it grew, and the bytes after the header stay", () => {
		const stored = header();
		const lines = [`${JSON.stringify(stored)}\n`, ENTRY, REPLY];
		// Appended lines, one part each; and a full write, the whole content in one part.
		const appended = lineParts(lines);
		const whole = [{ offset: 0, bytes: Buffer.from(lines.join(""), "utf8") }];
		const content = joined(appended);
		const { start, end } = range(content);
		const updated = moved(stored, rebase);
		const delta = headerDelta(updated, start, end);
		const appendedSplice = spliceHeader(appended, start, end, updated);
		const wholeSplice = spliceHeader(whole, start, end, updated);
		const expected = Buffer.concat([content.subarray(0, start), updated, content.subarray(end)]);
		expect({
			delta,
			appendedOffsets: offsets(appendedSplice),
			appendedLater: appendedSplice.slice(1).map(part => text(part.bytes)),
			appendedBytes: text(joined(appendedSplice)),
			wholeOffsets: offsets(wholeSplice),
			wholeBytes: text(joined(wholeSplice)),
		}).toEqual({
			delta: Buffer.byteLength(NEW) - Buffer.byteLength(OLD),
			appendedOffsets: [0, ...offsets(appended.slice(1)).map(offset => offset + delta)],
			appendedLater: [ENTRY, REPLY],
			appendedBytes: text(expected),
			wholeOffsets: [0],
			wholeBytes: text(expected),
		});
	});

	it("U8: a header longer than one part rewrites both parts it spans and moves the later parts", () => {
		// The title follows the cwd, so the grown cwd moves bytes in the first part and in the second.
		const title = "0123456789abcdef".repeat((PART_BYTES + PART_BYTES / 2) / 16);
		const stored = header({ title });
		const headerLine = Buffer.from(`${JSON.stringify(stored)}\n`, "utf8");
		// The store cuts a line longer than one part into parts of PART_BYTES; the next line is a part of its own.
		const parts = [...cutParts(headerLine, PART_BYTES), { offset: headerLine.byteLength, bytes: Buffer.from(ENTRY) }];
		const content = joined(parts);
		const { start, end } = range(content);
		const updated = moved(stored, rebase);
		const delta = headerDelta(updated, start, end);
		const spliced = spliceHeader(parts, start, end, updated);
		expect({
			storedParts: parts.length,
			delta,
			offsets: offsets(spliced),
			sizes: spliced.map(part => part.bytes.byteLength),
			rewritten: [0, 1].map(
				i => Buffer.compare(Buffer.from(spliced[i]?.bytes ?? []), Buffer.from(parts[i].bytes)) !== 0,
			),
			later: text(spliced[2]?.bytes ?? Buffer.alloc(0)),
			bytes: Buffer.compare(joined(spliced), Buffer.concat([updated, content.subarray(end)])),
		}).toEqual({
			storedParts: 3,
			delta: Buffer.byteLength(NEW) - Buffer.byteLength(OLD),
			offsets: [0, PART_BYTES, headerLine.byteLength + delta],
			sizes: [PART_BYTES, headerLine.byteLength - PART_BYTES + delta, Buffer.byteLength(ENTRY)],
			rewritten: [true, true],
			later: ENTRY,
			bytes: 0,
		});
	});

	it("U9: a multi-byte UTF-8 path counts the delta in bytes, and no part ends inside a character", () => {
		const stored = header();
		const lines = [`${JSON.stringify(stored)}\n`, ENTRY, REPLY];
		const parts = lineParts(lines);
		const content = joined(parts);
		const { start, end } = range(content);
		const target = "/work/プロジェクト-ü";
		const updated = moved(stored, under(OLD, target));
		const delta = headerDelta(updated, start, end);
		const spliced = spliceHeader(parts, start, end, updated);
		// Parts of 64 bytes at most: the header's run of parts is cut where no character straddles two.
		const small = spliceHeader(cutParts(content, 64), start, end, updated, 64);
		const expected = Buffer.concat([updated, content.subarray(end)]);
		expect({
			delta,
			characters: target.length - OLD.length,
			offsets: offsets(spliced),
			bytes: Buffer.compare(joined(spliced), expected),
			smallBytes: Buffer.compare(joined(small), expected),
			smallLargest: Math.max(...small.map(part => part.bytes.byteLength)) <= 64,
			smallWhole: small.every(part => Buffer.from(text(part.bytes), "utf8").equals(Buffer.from(part.bytes))),
		}).toEqual({
			delta: Buffer.byteLength(target) - Buffer.byteLength(OLD),
			characters: target.length - OLD.length,
			offsets: [
				0,
				...offsets(parts.slice(1)).map(offset => offset + Buffer.byteLength(target) - Buffer.byteLength(OLD)),
			],
			bytes: 0,
			smallBytes: 0,
			smallLargest: true,
			smallWhole: true,
		});
		expect(delta).not.toBe(target.length - OLD.length);
	});

	it("U10: a header after a title slot keeps every byte before its start, in its own part and in an earlier one", () => {
		const slot = serializeTitleSlot({ title: "a kept title", source: "user", updatedAt: "2027-01-02T00:00:00.000Z" });
		const stored = header();
		const lines = [slot, `${JSON.stringify(stored)}\n`, ENTRY];
		// A full write: the slot and the header in one part. Appends: the slot in a part of its own before the header's.
		const whole = [{ offset: 0, bytes: Buffer.from(lines.join(""), "utf8") }];
		const appended = lineParts(lines);
		const content = joined(appended);
		const { start, end } = range(content);
		const grown = moved(stored, rebase);
		const shorter = moved(stored, under(OLD, "/w"));
		const wholeGrown = spliceHeader(whole, start, end, grown);
		const appendedGrown = spliceHeader(appended, start, end, grown);
		const appendedShorter = spliceHeader(appended, start, end, shorter);
		const delta = headerDelta(grown, start, end);
		expect({
			start,
			wholeBefore: text((wholeGrown[0]?.bytes ?? Buffer.alloc(0)).subarray(0, start)),
			wholeBytes: text(joined(wholeGrown)),
			slotPart: [appendedGrown[0], appendedShorter[0]].map(part => [part?.offset, text(part?.bytes ?? [])]),
			grownOffsets: offsets(appendedGrown),
			shorterOffsets: offsets(appendedShorter),
			shorterBytes: text(joined(appendedShorter)),
		}).toEqual({
			start: Buffer.byteLength(slot),
			wholeBefore: slot,
			wholeBytes: `${slot}${grown.toString("utf8")}\n${ENTRY}`,
			slotPart: [
				[0, slot],
				[0, slot],
			],
			grownOffsets: [0, start, appended[2].offset + delta],
			shorterOffsets: offsets(appended),
			shorterBytes: `${slot}${shorter.toString("utf8")}${" ".repeat(end - start - shorter.byteLength)}\n${ENTRY}`,
		});
	});
});
