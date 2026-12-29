/**
 * A resumed transcript's ASCII-only lines keep their timestamps at one byte a character beside lines that hold
 * non-ASCII text. When the content of a `Bun.JSONL.parseChunk` input that remains after its leading byte-order mark is
 * non-ASCII, parseChunk decodes the input as UTF-16 and can widen the timestamps of nearby ASCII-only lines to 64 B in
 * place of 40, for as long as the session holds the entry. The stream parse a resume runs gives, for each input, the
 * values, errors and offsets of one parseChunk call over it; these fixtures also compare the streamed entries and
 * reducer states with those of whole-text loads.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { estimateShallowMemoryUsageOf } from "bun:jsc";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { coreReducers } from "@oh-my-pi/pi-coding-agent/session/core-reducers";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { storedSessionLine } from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => vi.restoreAllMocks());

const KiB = 1024;
const MiB = 1024 * KiB;
const STARTED = Date.parse("2026-12-01T08:00:00.000Z");
const NOW = STARTED + 24 * 3_600_000;
const TIMEOUT = 60_000;
const FILLER = "lorem ipsum dolor sit amet ".repeat(16);
const NARROW_TIMESTAMP_BYTES = estimateShallowMemoryUsageOf(new Date(STARTED).toISOString());
const WIDTH_ENTRIES = 24_000;
/**
 * Where the first reads of a file-stored transcript end: 64 KiB, doubling to 1 MiB (`STREAM_FIRST_READ_BYTES` and
 * `STREAM_READ_BYTES` in session-loader.ts).
 */
const READ_ENDS = [64 * KiB, 192 * KiB, 448 * KiB, 960 * KiB];
const BOM = [0xef, 0xbb, 0xbf];

interface TimestampWidths {
	/** Ids of the entries whose timestamp is UTF-16. */
	wide: Set<string>;
	/** The heap's bytes for all the timestamps. */
	bytes: number;
	count: number;
}

/** The widths of the timestamps of `entries`, the session header left out, by the size a heap snapshot gives each. */
function timestampWidths(entries: Iterable<unknown>): TimestampWidths {
	const widths: TimestampWidths = { wide: new Set(), bytes: 0, count: 0 };
	for (const entry of entries as Iterable<{ type: string; id: string; timestamp: string }>) {
		if (entry.type === "session") continue;
		const bytes = estimateShallowMemoryUsageOf(entry.timestamp);
		widths.bytes += bytes;
		widths.count++;
		if (bytes > NARROW_TIMESTAMP_BYTES) widths.wide.add(entry.id);
	}
	return widths;
}

interface WidthFixture {
	name: string;
	/** Whether the entry at `index` holds U+00B7, as a long session's answers lines do. */
	wide: (index: number) => boolean;
	/**
	 * Whether the entries are turns that a compaction after them sends cold, as most of a long session's are; if not,
	 * they are of a custom type no cold rule names, which stays whole.
	 */
	cold: boolean;
}

interface WidthSession {
	bytes: Uint8Array;
	/** Ids of the entries whose line holds U+00B7. */
	wideIds: Set<string>;
	entries: number;
}

/** The entry at `index` of a run of turns: a prompt, a reply with one call, the call's start marker and its result. */
function turnEntry(index: number, text: string): object {
	const callId = `call_${index >> 2}`;
	switch (index % 4) {
		case 0:
			return user(text);
		case 1:
			return reply(callId, text, "src/notes.md");
		case 2:
			return {
				type: "custom",
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data: {
					toolCallId: callId,
					toolName: "read",
					args: { path: "src/notes.md" },
					intent: text,
					startedAt: new Date(STARTED).toISOString(),
				},
			};
		default:
			return result(callId, text);
	}
}

/**
 * A session of {@link WIDTH_ENTRIES} entries in one chain, each with its own timestamp, of which those `fixture.wide`
 * picks hold U+00B7. Turns are followed by a prompt and a compaction that keeps the context from that prompt on,
 * written without a resume record, so the resume reads the session whole and the turns before the cut go cold.
 */
function widthSession(cwd: string, fixture: WidthFixture): WidthSession {
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "string-width",
		timestamp: new Date(STARTED).toISOString(),
		cwd,
	};
	const lines = [JSON.stringify(header)];
	const wideIds = new Set<string>();
	const add = (fields: object): void => {
		const index = lines.length - 1;
		const parentId = index === 0 ? null : `e${index - 1}`;
		const timestamp = new Date(STARTED + (index + 1) * 400).toISOString();
		lines.push(JSON.stringify({ ...fields, id: `e${index}`, parentId, timestamp }));
	};
	for (let index = 0; index < WIDTH_ENTRIES; index++) {
		if (fixture.wide(index)) wideIds.add(`e${index}`);
		const text = fixture.wide(index) ? `answers · ${FILLER}` : FILLER;
		const step = { type: "custom", customType: "test.string-width.step", data: { text } };
		add(fixture.cold ? turnEntry(index, text) : step);
	}
	if (fixture.cold) {
		add(user("go on"));
		add({
			type: "compaction",
			summary: "Read every file before this point.",
			firstKeptEntryId: `e${WIDTH_ENTRIES}`,
			tokensBefore: 1000,
		});
	}
	return { bytes: new TextEncoder().encode(`${lines.join("\n")}\n`), wideIds, entries: lines.length - 1 };
}

/**
 * The values a parse of `bytes` gives in the inputs the earlier release parsed a resumed transcript in: the chunks of
 * `Bun.file().stream()`, 256 KiB twice and then 512 KiB, each input running to the last line break read.
 */
function earlierReleaseValues(bytes: Uint8Array): unknown[] {
	const values: unknown[] = [];
	let start = 0;
	let read = 0;
	for (let chunk = 0; read < bytes.length; chunk++) {
		read = Math.min(bytes.length, read + (chunk < 2 ? 256 : 512) * KiB);
		const end = bytes.lastIndexOf(0x0a, read - 1) + 1;
		if (end <= start) continue;
		for (const value of Bun.JSONL.parseChunk(bytes.subarray(start, end)).values) values.push(value);
		start = end;
	}
	return values;
}

describe("a resumed transcript's timestamps", () => {
	const fixtures: WidthFixture[] = [
		// About 290 KB apart: sparse, as the live replay's answers lines are, yet closer than a 1 MiB read, so nearly
		// every input of the stream parse holds one.
		{ name: "one line in 500", wide: index => index % 500 === 499, cold: false },
		{ name: "one line in 10", wide: index => index % 10 === 9, cold: false },
		// 499 apart, so the lines that hold U+00B7 fall on each kind of turn entry in turn.
		{ name: "one line in 499, in turns that go cold", wide: index => index % 499 === 498, cold: true },
	];
	// A parse that widens every line of an input holding a non-ASCII byte keeps nearly all of these timestamps at 64 B,
	// in each fixture. The bound: exactly the entries whose own line holds U+00B7 (48, 2,400 and 48), whose strings no
	// split of the input can keep narrow; and fewer timestamp bytes per entry than the earlier release's 512 KiB inputs
	// give the same bytes.
	for (const fixture of fixtures) {
		it(
			`are UTF-16 only on the lines that hold a non-ASCII byte, ${fixture.name}`,
			async () => {
				using dir = TempDir.createSync("@omp-string-width-");
				const file = dir.join("session.jsonl");
				const { bytes, wideIds, entries } = widthSession(dir.path(), fixture);
				expect(bytes.length).toBeGreaterThan(8 * MiB);
				await Bun.write(file, bytes);
				const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					const resumed = timestampWidths(manager.getEntries());
					const earlier = timestampWidths(earlierReleaseValues(bytes));
					expect(resumed.count).toBe(entries);
					// UTF-16 under any split, so the measure tells the two widths apart.
					expect([...wideIds].filter(id => !resumed.wide.has(id))).toEqual([]);
					expect(resumed.wide.size).toBe(wideIds.size);
					expect(resumed.bytes / resumed.count).toBeLessThan(earlier.bytes / earlier.count);
					if (fixture.cold) {
						// A cold entry keeps its timestamp in memory; every entry whose line holds U+00B7 is one.
						expect(manager.coldStoreStats().coldEntries).toBeGreaterThan(0);
						const cold = timestampWidths(manager.getEntries().filter(entry => isColdEntry(entry)));
						expect(cold.wide.size).toBe(wideIds.size);
					}
				} finally {
					await manager.close();
				}
			},
			TIMEOUT,
		);
	}
});

function utf8(...parts: (string | readonly number[])[]): Buffer {
	return Buffer.concat(
		parts.map(part => (typeof part === "string" ? Buffer.from(part, "utf8") : Uint8Array.from(part))),
	);
}

/**
 * Lines of one input, each a case where the lines of an input must parse as one call over it parses them; ASCII lines
 * and lines that hold a non-ASCII byte alternate, so a parse that keeps ASCII lines narrow parses them in many runs.
 */
const INPUT_LINES: readonly Buffer[] = [
	utf8(JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-01T08:00:00.000Z", cwd: "/w" })),
	utf8(
		JSON.stringify({
			type: "message",
			id: "m1",
			message: { role: "user", content: [{ type: "text", text: "naïve café · 日本語" }], timestamp: 1 },
			clé: { 名前: ["é", { ü: "ß" }] },
		}),
	),
	utf8(JSON.stringify({ type: "custom", id: "c1", data: { lone: "\ud800 x \udfff" } })),
	utf8(JSON.stringify({ type: "custom", id: "c2", data: { text: "🚀 𝄞" } })),
	utf8(`${JSON.stringify({ type: "custom", id: "c3" })}\r`),
	utf8(`${JSON.stringify({ type: "custom", id: "c4", data: { text: "é" } })}\r`),
	utf8(""),
	utf8("  \t"),
	utf8("42"),
	// A line that starts with a byte-order mark: the whole input's parse fails on it unless it starts the input.
	utf8(BOM, JSON.stringify({ type: "custom", id: "b1" })),
	utf8(JSON.stringify("str ·")),
	utf8(JSON.stringify({ type: "custom", id: "c5" })),
	utf8(BOM, JSON.stringify({ type: "custom", id: "b2", data: { text: "é" } })),
	utf8(JSON.stringify({ type: "custom", id: "c6" })),
	// One value over three lines, the last of which holds a non-ASCII byte.
	utf8("{"),
	utf8('"type":"custom","id":"p1",'),
	utf8('"data":{"text":"·"}}'),
	utf8("{ not json"),
	// Not UTF-8: parseChunk counts its replacement character's three bytes in `read`.
	utf8('{"type":"custom","id":"u1","data":{"text":"', [0xff], '"}}'),
	utf8("garbage · line"),
	utf8(JSON.stringify({ type: "custom", id: "t1", data: { text: "tail ·" } })),
	utf8('{"type":"custom","id":'),
];

function outcome(parsed: Bun.JSONL.ParseChunkResult) {
	const { values, read, done, error } = parsed;
	return { values, read, done, error: error && { name: error.name, message: error.message } };
}

/** The control: each line parsed as an input of its own, the split a parse line by line makes. */
function lineByLine(input: Uint8Array): Bun.JSONL.ParseChunkResult {
	const values: unknown[] = [];
	let read = 0;
	for (let start = 0; start < input.length;) {
		const end = input.indexOf(0x0a, start) + 1;
		const parsed = Bun.JSONL.parseChunk(input.subarray(start, end));
		values.push(...parsed.values);
		if (parsed.values.length > 0) read = start + parsed.read;
		if (!parsed.done) return { values, read, done: false, error: parsed.error };
		start = end;
	}
	return { values, read, done: true, error: null };
}

describe("the stream parse of one input", () => {
	// The drain reads `read`, `done` and the error to skip malformed lines, hold a torn record and count marked lines;
	// an answer other than one call's would change the entries, the malformed count or the line ranges a resume reads.
	it("answers as one parseChunk call over it, for every run of whole lines of the input", () => {
		const joined = Buffer.concat(INPUT_LINES.flatMap(line => [line, Buffer.from("\n")]));
		const starts = [0];
		for (const line of INPUT_LINES) starts.push(starts[starts.length - 1] + line.length + 1);
		const mismatched: string[] = [];
		const controlMismatched: string[] = [];
		for (let first = 0; first < INPUT_LINES.length; first++) {
			for (let end = first + 1; end <= INPUT_LINES.length; end++) {
				const input = joined.subarray(starts[first], starts[end]);
				const whole = outcome(Bun.JSONL.parseChunk(input));
				if (!Bun.deepEquals(outcome(sessionLoader.parseTranscriptInput(input)), whole, true)) {
					mismatched.push(`${first}-${end}`);
				}
				if (!Bun.deepEquals(outcome(lineByLine(input)), whole, true)) controlMismatched.push(`${first}-${end}`);
			}
		}
		expect(mismatched).toEqual([]);
		// The comparison catches a wrong split: a parse of each line alone reads the marked line the whole input's
		// parse fails on.
		expect(controlMismatched).toContain(`0-${INPUT_LINES.length}`);
	});

	it.each([
		// The first run reads past the mark and finds no value, so the input's `read` at its error is 3.
		[
			"a leading byte-order mark followed only by whitespace",
			utf8(BOM, " \t\r\n", "\n", "{ not json\n", '{"id":"a"}\n'),
		],
		["a whitespace-only prefix", utf8("\n \t\r\n", '{"id":"é"}\n', "garbage\n")],
		// The drain ends each input with a line feed; here the last line, which holds a non-ASCII byte, has none.
		["a final value without a line feed", utf8('{"id":"a"}\n', '{"id":"é"}')],
		[
			"one non-ASCII line longer than a read",
			utf8('{"id":"a"}\n', JSON.stringify({ id: "long", text: "é · 日本語 ".repeat(80 * KiB) }), '\n{"id":"b"}\n'),
		],
	])("answers as one parseChunk call over %s", (_name, input) => {
		expect(outcome(sessionLoader.parseTranscriptInput(input))).toEqual(outcome(Bun.JSONL.parseChunk(input)));
	});
});

function note(text: string) {
	return { type: "custom", customType: "test.string-width.note", data: { text } };
}

function user(text: string) {
	return { type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } };
}

function reply(callId: string, text: string, path: string) {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text },
				{ type: "toolCall", id: callId, name: "read", arguments: { path } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		},
	};
}

function result(callId: string, text: string) {
	return {
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 3,
		},
	};
}

/**
 * A transcript built line by line, its entries in one chain. Ids have one width, so the length of an entry's line
 * does not depend on where it falls, and a line can be placed to end at a given byte.
 */
class TranscriptText {
	readonly lines: string[] = [];
	bytes = 0;
	entries = 0;

	constructor(cwd: string) {
		const header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "string-width-parity",
			timestamp: new Date(STARTED).toISOString(),
			cwd,
		};
		this.raw(`${JSON.stringify(header)}\n`);
	}

	line(fields: object, end = "\n"): string {
		const id = `e${String(this.entries).padStart(6, "0")}`;
		const parentId = this.entries === 0 ? null : `e${String(this.entries - 1).padStart(6, "0")}`;
		const timestamp = new Date(STARTED + (this.entries + 1) * 1_000).toISOString();
		return `${JSON.stringify({ ...fields, id, parentId, timestamp })}${end}`;
	}

	add(fields: object, end = "\n"): void {
		this.raw(this.line(fields, end));
		this.entries++;
	}

	raw(text: string): void {
		this.lines.push(text);
		this.bytes += Buffer.byteLength(text);
	}

	/** Append a note padded so that the transcript ends at byte `at`. */
	padTo(at: number): void {
		const pad = at - this.bytes - Buffer.byteLength(this.line(note("")));
		this.add(note("x".repeat(pad)));
	}
}

/**
 * A transcript of more than 8 MiB, so that a resume streams it: non-ASCII text in many fields, surrogate pairs, lone
 * surrogates escaped in JSON, CRLF line ends, two malformed lines, a line longer than a read, lines that end and start
 * exactly where reads end, a character that a read's end cuts, and a torn last line.
 */
function parityTranscript(cwd: string): { text: string; entries: number } {
	const transcript = new TranscriptText(cwd);
	transcript.add(user("first question"));
	// A line ends where the first read ends, and the next line, which holds a non-ASCII byte, starts there.
	transcript.padTo(READ_ENDS[0]);
	transcript.add(user("naïve café · 日本語"));
	// A line that holds a non-ASCII byte ends where the second read ends.
	const edge = reply("call_edge", "réponse · 🚀", "docs/résumé.md");
	transcript.padTo(READ_ENDS[1] - Buffer.byteLength(transcript.line(edge)));
	transcript.add(edge);
	transcript.add(result("call_edge", "a pair 🚀 𝄞"));
	// The third read ends between the two bytes of `é`, whose line is ASCII before it.
	const cut = user("é cut by a read");
	transcript.padTo(READ_ENDS[2] - 1 - transcript.line(cut).indexOf("é"));
	transcript.add(cut);
	transcript.add(note("lone \ud800 and \udfff"));
	transcript.add(note("crlf"), "\r\n");
	transcript.add(user("crlf ü"), "\r\n");
	transcript.raw("{ not json\n");
	transcript.raw("garbage · line\n");
	// Longer than a read, then a line that holds a non-ASCII byte.
	transcript.add(user("x".repeat(MiB + 256 * KiB)));
	transcript.add(user("after the long line ·"));
	for (let turn = 0; transcript.bytes < 9 * MiB; turn++) {
		transcript.add(user(`question ${turn}: où est le café · ${FILLER}`));
		transcript.add(reply(`call_${turn}`, `réponse ${turn} 日本語 🚀`, `docs/résumé-${turn}.md`));
		transcript.add(result(`call_${turn}`, `${FILLER} 𝄞 ${turn}`));
		for (let step = 0; step < 4; step++) transcript.add(note(FILLER));
	}
	transcript.raw(transcript.line(note("torn")).slice(0, 40));
	return { text: transcript.lines.join(""), entries: transcript.entries };
}

/** Each core reducer's state as `manager` reads it at {@link NOW}, serialized. */
function reducerAnswers(manager: SessionManager): Record<string, unknown> {
	for (const reducer of coreReducers()) {
		vi.spyOn(reducer, "read").mockImplementation(state => stringifyDeepJson(state));
	}
	try {
		return Object.fromEntries(
			coreReducers().map(reducer => [reducer.id, manager.readReducer(reducer, undefined as never, NOW)]),
		);
	} finally {
		vi.restoreAllMocks();
	}
}

describe("a resume that parses each input in runs of lines", () => {
	// The whole-text parse never splits an input, and a file under 8 MiB or a storage without chunked reads loads
	// through it; the stream parse must read what it reads.
	it(
		"reads the entries, malformed records and line ranges of the whole-text parse",
		async () => {
			using dir = TempDir.createSync("@omp-string-width-");
			const file = dir.join("session.jsonl");
			const { text, entries } = parityTranscript(dir.path());
			await Bun.write(file, text);
			const streamed = await sessionLoader.loadEntriesFromFileStream(file, { storage: new FileSessionStorage() });
			const whole = sessionLoader.parseSessionContent(text);
			expect(streamed.entries).toHaveLength(entries + 1);
			expect(streamed.malformedRecords).toBe(3);
			expect(streamed.malformedRecords).toBe(whole.malformedRecords);
			expect(streamed.entries).toEqual(whole.entries);
			expect(streamed.entries.map(entry => storedSessionLine(entry))).toEqual(
				whole.entries.map(entry => storedSessionLine(entry)),
			);
		},
		TIMEOUT,
	);

	it(
		"resumes to the entries and reducer answers of a resume that parses the whole text",
		async () => {
			using dir = TempDir.createSync("@omp-string-width-");
			const file = dir.join("session.jsonl");
			const { text, entries } = parityTranscript(dir.path());
			await Bun.write(file, text);
			const memory = new MemorySessionStorage();
			memory.writeTextSync(file, text);
			const options = { suppressBreadcrumb: true, coldStore: false };
			const streamed = await SessionManager.open(file, dir.path(), new FileSessionStorage(), options);
			const whole = await SessionManager.open(file, dir.path(), memory, options);
			try {
				expect(streamed.getEntries()).toHaveLength(entries);
				expect(streamed.getEntries()).toEqual(whole.getEntries());
				expect(reducerAnswers(streamed)).toEqual(reducerAnswers(whole));
			} finally {
				await streamed.close();
				await whole.close();
			}
		},
		TIMEOUT,
	);
});
