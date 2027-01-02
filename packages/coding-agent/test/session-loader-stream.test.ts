import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { isOversizedEntry } from "@oh-my-pi/pi-coding-agent/session/oversized-lines";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

// Parity contract for the ≥8MiB streaming loader: it must produce the SAME entries + titleSlot as
// parseSessionContent on identical content. loadEntriesFromFileStream works on any file size (8MiB is only
// the routing decision in loadEntriesFromFile), so small fixtures exercise the full code path.

const ISO = "2026-06-29T12:00:00.000Z";
const HEADER = { type: "session", version: 3, id: "s1", timestamp: ISO, cwd: "/tmp" };
const HEADER_LINE = JSON.stringify(HEADER);
const slot = (title: string) => serializeTitleSlot({ title, source: "user", updatedAt: ISO });
const msg = (id: string, parentId: string, text: string) =>
	JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: ISO,
		message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
	});
const ids = (entries: FileEntry[]) => entries.map(entry => entry.id);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-loader-test-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
let fileIndex = 0;
function writeTemp(content: string): string {
	const file = path.join(dir, `session-${fileIndex++}.jsonl`);
	fs.writeFileSync(file, content);
	return file;
}

async function visit(content: string, options?: sessionLoader.VisitEntriesFromFileStreamOptions) {
	const visited: FileEntry[] = [];
	let malformed = 0;
	const titleSlot = await sessionLoader.visitEntriesFromFileStream(
		writeTemp(content),
		entry => void visited.push(entry),
		{
			...options,
			onMalformedRecord: () => {
				malformed++;
			},
		},
	);
	return { visited, malformed, titleSlot };
}

const multibyte = "✓ checkmark, 🚀 emoji, こんにちは unicode ✓ ".repeat(20);
function multibyteJournal(): string {
	const lines = [HEADER_LINE];
	for (let i = 1; i <= 3_000; i++) lines.push(msg(`m${i}`, i === 1 ? "s1" : `m${i - 1}`, multibyte));
	return lines.join("\n");
}

describe("loadEntriesFromFileStream (Bun.JSONL parity)", () => {
	it.each([
		// title slot | header | valid | blank | malformed | valid, no trailing newline
		[
			"title slot + valid + malformed + blank lines",
			[slot("Hello world"), HEADER_LINE, msg("m1", "s1", "first"), "", "{ not json", msg("m2", "m1", "second")].join(
				"\n",
			),
			["s1", "m1", "m2"],
			1,
		],
		[
			"no title slot",
			[HEADER_LINE, msg("m1", "s1", "first"), "", msg("m2", "m1", "second")].join("\n"),
			["s1", "m1", "m2"],
			0,
		],
		[
			"an unfinished value across embedded newlines",
			`${HEADER_LINE}\n{\n"type":"message","id":"multiline","parentId":"s1","timestamp":"${ISO}","message":{"role":"user","content":"continued","timestamp":0}}`,
			["s1", "multiline"],
			0,
		],
		[
			"an unfinished malformed record across chunks before a valid trailing record",
			`${HEADER_LINE}\n{${" ".repeat(2 * 1024 * 1024)}\n${msg("tail", "s1", "x".repeat(128 * 1024))}\n`,
			["s1", "tail"],
			1,
		],
		// parseChunk reports "incomplete" rather than a syntax error; the fragment must still be counted.
		["a truncated header-only file", HEADER_LINE.slice(0, 30), [], 1],
		[
			"an unterminated truncated tail record",
			`${HEADER_LINE}\n${msg("tail", "s1", "cut short").slice(0, 40)}`,
			["s1"],
			1,
		],
	])("matches parseSessionContent on %s", async (_name, content, expectedIds, malformed) => {
		const stream = await sessionLoader.loadEntriesFromFileStream(writeTemp(content));
		expect(stream).toEqual(sessionLoader.parseSessionContent(content));
		expect(ids(stream.entries)).toEqual(expectedIds);
		expect(stream.malformedRecords).toBe(malformed);
	});

	it("matches parseSessionContent on multibyte UTF-8 spanning many stream chunks", async () => {
		// Regression: decoding per chunk split multibyte sequences into U+FFFD.
		const content = multibyteJournal();
		const stream = await sessionLoader.loadEntriesFromFileStream(writeTemp(content));
		expect(stream).toEqual(sessionLoader.parseSessionContent(content));
		expect(JSON.stringify(stream.entries)).not.toContain("\uFFFD");
	});

	it("preserves a large multibyte record and its signature around malformed records", async () => {
		const largeMessage: FileEntry = {
			type: "message",
			id: "large",
			parentId: "s1",
			timestamp: ISO,
			message: {
				role: "user",
				content: [{ type: "text", text: "✓🚀こんにちは".repeat(256 * 1024), textSignature: "signed" }],
				timestamp: 0,
			},
		};
		const content = [
			HEADER_LINE,
			JSON.stringify(largeMessage),
			`{ malformed ${"x".repeat(256 * 1024)}`,
			msg("tail", "large", "t"),
		].join("\n");
		const loaded = await sessionLoader.loadEntriesFromFileStream(writeTemp(content));
		expect(ids(loaded.entries)).toEqual(["s1", "large", "tail"]);
		expect(loaded.entries[1]).toEqual(largeMessage);
		expect(loaded.malformedRecords).toBe(1);
	});

	it("returns empty for a missing file (ENOENT)", async () => {
		const stream = await sessionLoader.loadEntriesFromFileStream(path.join(dir, "does-not-exist.jsonl"));
		expect(stream).toMatchObject({ entries: [], titleSlot: undefined, malformedRecords: 0 });
	});
});

describe("visitEntriesFromFileStream", () => {
	it("visits each entry once, skipping a chunk-spanning malformed line and folding the title slot into the header", async () => {
		const content = [
			slot("Visitor"),
			HEADER_LINE,
			msg("m1", "s1", "first"),
			`{ not json ${"x".repeat(2 * 1024 * 1024)}`,
			msg("m2", "m1", "second"),
		].join("\n");
		const { visited, malformed, titleSlot } = await visit(content);
		expect(titleSlot?.title).toBe("Visitor");
		expect(ids(visited)).toEqual(["s1", "m1", "m2"]);
		expect(visited[0]).toMatchObject({ title: "Visitor", titleSource: "user" });
		expect(malformed).toBe(1);
	});

	it("leaves records appended while visiting for the next load", async () => {
		const file = writeTemp(`${HEADER_LINE}\n${msg("m1", "s1", "first")}\n`);
		const visited: FileEntry[] = [];
		await sessionLoader.visitEntriesFromFileStream(file, entry => {
			visited.push(entry);
			if (entry.id === "m1") fs.appendFileSync(file, `${msg("m2", "m1", "appended")}\n`);
		});
		expect(ids(visited)).toEqual(["s1", "m1"]);
	});

	it("bounds visitor scans by physical records, including malformed lines", async () => {
		const content = [HEADER_LINE, "{ bad one", "{ bad two", "{ bad three", msg("after-bad", "s1", "x")].join("\n");
		expect(ids((await visit(content, { maxRecords: 2 })).visited)).toEqual(["s1"]);
	});

	it("counts non-object transcript records against the physical record cap", async () => {
		const content = [HEADER_LINE, "7", msg("outside", "s1", "past the cap"), ""].join("\n");
		const { visited, malformed } = await visit(content, { maxRecords: 2, chunks: [Buffer.from(content)] });
		expect(ids(visited)).toEqual(["s1"]);
		expect(malformed).toBe(1);
	});

	it.each([
		["an incomplete large record", msg("large", "s1", "🚀".repeat(256 * 1024)), 256 * 1024 + 1],
		["an incomplete small record", msg("tail", "s1", "cut short"), 40],
	])("counts %s left by the byte limit without visiting the tail", async (_name, record, cut) => {
		const prefix = `${HEADER_LINE}\n`;
		const { visited, malformed } = await visit(`${prefix}${record}\n${msg("tail2", "s1", "outside")}`, {
			maxBytes: Buffer.byteLength(prefix) + cut,
		});
		expect(ids(visited)).toEqual(["s1"]);
		expect(malformed).toBe(1);
	});

	it("ends at a byte limit well inside the file when no record completes before it", async () => {
		const file = writeTemp(`{\n  "results": [\n${'    "row",\n'.repeat(160_000)}    "end"\n  ]\n}\n`);
		let bytesRead = 0;
		await sessionLoader.visitEntriesFromFileStream(file, () => {}, {
			maxBytes: 1024 * 1024,
			onChunk: (chunk: Uint8Array) => {
				bytesRead += chunk.byteLength;
			},
		});
		expect(bytesRead).toBe(1024 * 1024);
		expect(await sessionLoader.readSessionHeaderId(file)).toBeUndefined();
	});

	it("propagates ENOENT errors thrown by the visitor", async () => {
		const failure = Object.assign(new Error("visitor failed"), { code: "ENOENT" });
		const run = sessionLoader.visitEntriesFromFileStream(writeTemp(`${HEADER_LINE}\n`), () => {
			throw failure;
		});
		await expect(run).rejects.toBe(failure);
	});

	it("stops after the first read of a delimiter-free file when the record cap is zero", async () => {
		// The delimiter-free fast path skips the parser, so the cap must be enforced before buffering.
		const content = `{"type":"session","version":3,"id":"s1","timestamp":"${ISO}","cwd":"/tmp","pad":"${"z".repeat(4 * 1024 * 1024)}"}`;
		let reads = 0;
		let bytesRead = 0;
		const visited: FileEntry[] = [];
		await sessionLoader.visitEntriesFromFileStream(writeTemp(content), entry => void visited.push(entry), {
			maxRecords: 0,
			onChunk: chunk => {
				reads++;
				bytesRead += chunk.byteLength;
			},
		});
		expect(visited).toEqual([]);
		expect(reads).toBe(1);
		expect(bytesRead).toBeLessThan(Buffer.byteLength(content));
	});

	/** Three newline-terminated chunks of a transcript; `pulls` counts the chunks a reader asked for. */
	function countedChunks() {
		const encoder = new TextEncoder();
		const lines = [HEADER_LINE, msg("m1", "s1", "one"), msg("m2", "m1", "two")].map(line =>
			encoder.encode(`${line}\n`),
		);
		const counter = { pulls: 0 };
		return {
			counter,
			sync: function* () {
				for (const line of lines) {
					counter.pulls++;
					yield line;
				}
			},
			async: async function* () {
				for (const line of lines) {
					counter.pulls++;
					yield line;
				}
			},
		};
	}

	it("pulls no further chunk once the visitor stops", async () => {
		const source = countedChunks();
		const visited: string[] = [];
		await sessionLoader.visitEntriesFromFileStream(
			"/nonexistent/session.jsonl",
			entry => {
				visited.push(entry.type === "session" ? entry.id : entry.type);
				return false;
			},
			{ chunks: source.async() },
		);

		expect(visited).toEqual(["s1"]);
		expect(source.counter.pulls).toBe(1);
	});

	it("pulls no further chunk once the visitor stops, synchronously", () => {
		const source = countedChunks();
		const visited: string[] = [];
		sessionLoader.visitEntriesFromChunksSync(source.sync(), entry => {
			visited.push(entry.type === "session" ? entry.id : entry.type);
			return false;
		});

		expect(visited).toEqual(["s1"]);
		expect(source.counter.pulls).toBe(1);
	});
});

describe("visitEntriesFromFile", () => {
	it("visits a large journal before reading its tail", async () => {
		const largeText = "x".repeat(1024 * 1024);
		const lines = [slot("Visitor"), JSON.stringify({ ...HEADER, title: "stale", titleSource: "generated" })];
		for (let i = 1; i <= 9; i++) lines.push(msg(`m${i}`, i === 1 ? "s1" : `m${i - 1}`, largeText));
		const file = writeTemp(`${lines.join("\n")}\n`);
		expect(fs.statSync(file).size).toBeGreaterThan(8 * 1024 * 1024);

		let visited = 0;
		let header: FileEntry | undefined;
		await sessionLoader.visitEntriesFromFile(file, entry => {
			if (entry.type === "session") header = entry;
			if (++visited === 1) fs.truncateSync(file, 0);
		});

		// A collecting load reads the tail before the first callback and would still visit every entry.
		expect(visited).toBeLessThan(10);
		expect(header).toMatchObject({ title: "Visitor", titleSource: "user" });
	});
});

describe("paced whole-text parsing", () => {
	const edge = 256 * 1024;
	const padding = `${HEADER_LINE}\n${msg("pad", "s1", "x".repeat(edge - HEADER_LINE.length - 100))}\n`;
	it.each([
		["a leading BOM", `\ufeff${HEADER_LINE}\n${msg("tail", "s1", "last")}`],
		[
			"a multibyte slice edge, malformed middle line and no final newline",
			`${padding}${msg("edge", "pad", "日本語🚀".repeat(64))}\n{ malformed\n${msg("tail", "edge", "last")}`,
		],
		[
			"a value unfinished across several slice edges",
			`${HEADER_LINE}\n{\n"type":"custom","id":"wide","parentId":null,\n"data":"${"x".repeat(3 * edge)}"\n}\n${msg("tail", "wide", "last")}`,
		],
		["a title slot and a torn tail", `${slot("Paced")}${padding}{"type":"message","id":`],
		["no valid header", `${" \n".repeat(edge)}{ malformed\n${msg("tail", "s1", "last")}`],
	])("keeps the whole-string result for %s", async (_name, content) => {
		const storage = new MemorySessionStorage();
		const file = "/whole-text-parity.jsonl";
		storage.writeTextSync(file, content);
		const parsed = sessionLoader.parseSessionContent(content);
		expect(await sessionLoader.loadSessionFile(file, storage)).toEqual(
			parsed.invalidHeader ? { ...parsed, entries: [] } : parsed,
		);
	});
});

describe("a compaction that loses an older build's resume record", () => {
	/** A line of `bytes` bytes, nearly all of them spaces, which no JSON of the parsed entry holds. */
	const compactionLine = (id: string, bytes: number): string => {
		const start = `{"type":"compaction","id":"${id}","parentId":"s1","timestamp":"${ISO}","summary":"é","resume":{"a":"copied"}`;
		return `${start}${" ".repeat(bytes - Buffer.byteLength(start) - 1)}}`;
	};
	const content = [
		HEADER_LINE,
		msg("m1", "s1", "日本語"),
		"{ malformed",
		compactionLine("under", TRANSCRIPT_READ_CAP - 1),
		msg("m2", "under", "between"),
		compactionLine("at", TRANSCRIPT_READ_CAP),
		msg("m3", "at", "after"),
	].join("\n");

	// If this regresses, a patch leaves a line that a collab guest cannot fetch whole on disk, or rewrites the file for
	// one that it can.
	it.each<[string, () => FileEntry[] | Promise<FileEntry[]>]>([
		["the whole text", () => sessionLoader.parseSessionContent(content).entries],
		["the file's chunks", async () => (await sessionLoader.loadEntriesFromFileStream(writeTemp(content))).entries],
		[
			"one chunk of all lines",
			() => {
				const visited: FileEntry[] = [];
				const chunk = new TextEncoder().encode(content);
				sessionLoader.visitEntriesFromChunksSync([chunk], entry => void visited.push(entry));
				return visited;
			},
		],
	])("is told by its raw line whether a guest can fetch it, parsed from %s", async (_name, parse) => {
		const compactions = (await parse()).filter(entry => entry.type === "compaction");
		expect(compactions.some(entry => "resume" in entry)).toBe(false);
		expect(compactions.map(entry => [entry.id, isOversizedEntry(entry)])).toEqual([
			["under", false],
			["at", true],
		]);
	});
});

describe("readSessionHeaderId", () => {
	const wideCwd = `/${"d".repeat(40 * 1024)}`;
	const trailing = `${msg("m1", "s1", "x".repeat(64 * 1024))}\n`;
	it.each([
		[
			"after a title slot and past the first read window",
			`${slot("Wide")}\n${JSON.stringify({ ...HEADER, cwd: wideCwd })}\n${trailing}`,
		],
		["with no trailing newline", HEADER_LINE],
		// Braces and escaped quotes inside a string value must not end the header early.
		["of a pretty-printed header", `${JSON.stringify({ ...HEADER, cwd: '/a}b"{' }, null, 2)}\n${trailing}`],
		[
			"of a pretty-printed header past the first read window",
			`${JSON.stringify({ ...HEADER, cwd: wideCwd }, null, 2)}\n${trailing}`,
		],
	])("reads the session id %s", async (_name, content) => {
		expect(await sessionLoader.readSessionHeaderId(writeTemp(content))).toBe("s1");
	});

	/** What each reader makes of `chunks`: the ids it visits and the malformed records it counts. */
	async function readBoth(chunks: Uint8Array[]) {
		const read = {
			waiting: { ids: [] as unknown[], malformed: 0 },
			synchronous: { ids: [] as unknown[], malformed: 0 },
		};
		const into = (result: { ids: unknown[]; malformed: number }) => ({
			visit: (entry: FileEntry) => void result.ids.push(entry.id),
			options: { onMalformedRecord: () => void result.malformed++ },
		});
		const waiting = into(read.waiting);
		await sessionLoader.visitEntriesFromFileStream("unread", waiting.visit, { ...waiting.options, chunks });
		const synchronous = into(read.synchronous);
		sessionLoader.visitEntriesFromChunksSync(chunks, synchronous.visit, synchronous.options);
		return read;
	}
	/** A line whose text holds bytes that are not UTF-8, enough of them to outweigh a short line after it. */
	const brokenLine = (id: string, parentId: string): Buffer => {
		const [head, tail] = msg(id, parentId, "BROKEN").split("BROKEN");
		return Buffer.concat([Buffer.from(head!), Buffer.alloc(300, 0xff), Buffer.from(`${tail}\n`)]);
	};

	it("both readers take a turn that another writer began with a byte order mark", async () => {
		const read = { ids: ["s1", "m1"], malformed: 0 };
		const chunks = [`${HEADER_LINE}\n`, `\uFEFF${msg("m1", "s1", "from another writer")}\n`].map(text =>
			Buffer.from(text),
		);
		expect(await readBoth(chunks)).toEqual({ waiting: read, synchronous: read });
	});

	it.each([
		[
			"a header over several lines before them",
			[Buffer.from(`${JSON.stringify(HEADER, null, 2)}\n`), brokenLine("m1", "s1")],
			0,
		],
		[
			"a malformed line after them",
			[Buffer.from(`${HEADER_LINE}\n`), brokenLine("m1", "s1"), Buffer.from('{"torn\n')],
			1,
		],
		[
			"their record over two lines",
			[
				Buffer.from(`${HEADER_LINE}\n`),
				Buffer.from(brokenLine("m1", "s1").toString("latin1").replace(',"message"', ',\n"message"'), "latin1"),
			],
			0,
		],
		[
			"a byte order mark before their record, whose second line comes after them",
			[
				Buffer.from(`${HEADER_LINE}\n\uFEFF`),
				Buffer.from(brokenLine("m1", "s1").toString("latin1").replace("}],", "}\n],"), "latin1"),
			],
			0,
		],
		[
			"a full parse window before them",
			[Buffer.from(`${HEADER_LINE}\n${" ".repeat(65_536)}\n`), brokenLine("m1", "s1")],
			0,
		],
	])("bytes that are not UTF-8 hide no later turn from either reader, with %s", async (_name, before, malformed) => {
		const later = ["m2", "m3", "m4"].map((id, at) =>
			Buffer.from(`${msg(id, `m${at + 1}`, "x".repeat(at * 70_000))}\n`),
		);
		const read = { ids: ["s1", "m1", "m2", "m3", "m4"], malformed };
		expect(await readBoth([Buffer.concat([...before, ...later])])).toEqual({ waiting: read, synchronous: read });
	});

	it("takes the lines around bytes that are not UTF-8 as it takes them around their replacement characters", async () => {
		const lines = (first: Buffer) => [
			Buffer.from(`${HEADER_LINE}\n`),
			Buffer.concat([
				first.subarray(0, -1),
				Buffer.from(`${msg("m2", "m1", "on the same line")}\n\r\n${msg("m3", "m1", "日本語")}\r\n{"torn\n`),
				Buffer.from(`${msg("m4", "m3", "later")}\n`),
			]),
		];
		const broken = brokenLine("m1", "s1");
		const read = await readBoth(lines(broken));
		expect(read).toEqual(await readBoth(lines(Buffer.from(broken.toString("utf8")))));
		expect(read.waiting.ids).toEqual(["s1", "m1", "m3", "m4"]);
	});

	it("reads the same entries from chunks split inside multibyte characters and CRLF breaks", async () => {
		const content = [
			`${slot("Split test")}${JSON.stringify(HEADER)}\r\n`,
			`  ${msg("m1", "s1", "café 🚀 line one")}  \r\n`,
			`${msg("m2", "m1", "日本語 𝄞 line two")}\n`,
			msg("m3", "m2", "unterminated tail 🎉"),
		].join("");
		const raw = Buffer.from(content, "utf8");
		const parsed = sessionLoader.parseSessionContent(content);
		expect(parsed.entries.map(entry => entry.id)).toEqual(["s1", "m1", "m2", "m3"]);

		const streamed: FileEntry[] = [];
		await sessionLoader.visitEntriesFromFileStream(writeTemp(content), entry => void streamed.push(entry), {
			chunks: (async function* () {
				for (let offset = 0; offset < raw.byteLength; offset += 11) yield raw.subarray(offset, offset + 11);
			})(),
		});
		expect(streamed).toEqual(parsed.entries);
	});
});
