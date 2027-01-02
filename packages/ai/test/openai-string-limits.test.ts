import { describe, expect, it } from "bun:test";
import { convertResponsesInputAudio, encodeResponsesToolResultOutput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import {
	fitOpenAIRequestStrings,
	NO_STRING_LIMITS,
	OPENAI_STRING_LIMITS,
	type OpenAIStringLimits,
} from "@oh-my-pi/pi-ai/utils/openai-string-limits";
import { responsesModel } from "./helpers/tai4";

// Small limits keep the cutting logic cheap to test; one request builder test uses the real ones.
const LIMITS = { string: 400, text: 1_000 } as const;
const call = (args: string) => ({ type: "function_call", call_id: "call_1", name: "write", arguments: args });

/** Every string inside `value`, keys excluded. */
function allStrings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (!value || typeof value !== "object") return [];
	return Object.values(value).flatMap(allStrings);
}

/** Freeze `value` and everything it holds, as a caller that owns stored history may. */
function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

/** The Responses input a request with `items` sends under `limits`. */
function fitInput<T>(items: T[], limits: OpenAIStringLimits = LIMITS): T[] {
	return fitOpenAIRequestStrings({ input: items }, limits).input;
}

function sentArguments(args: string, limits: OpenAIStringLimits = LIMITS): string {
	const [item] = fitInput([call(args)], limits);
	return String(item?.arguments);
}

/** The value at `path` inside `value`, or undefined where the path leaves the structure. */
function at(value: unknown, ...path: Array<string | number>): unknown {
	let current = value;
	for (const key of path) {
		if (!current || typeof current !== "object") return undefined;
		current = (current as Record<string | number, unknown>)[key];
	}
	return current;
}

/** The text before the note a shortened string ends with. */
function headOf(text: string): string {
	return text.slice(0, text.lastIndexOf("… ["));
}

/** Length as OpenAI counts it: code points. */
function codePoints(text: string): number {
	return [...text].length;
}

// A run of escapes and surrogate pairs (raw, escaped, and half raw, half escaped), written as JSON string contents.
const ESCAPE_RUN = `${String.raw`\u00e9\"\\`}😀${String.raw`\ud83d\ude00`}\ud83d${String.raw`\ude00\ud83d`}\ude00a`;

describe("OPENAI_STRING_LIMITS", () => {
	it("holds the limits OpenAI's Responses API enforces", () => {
		expect(OPENAI_STRING_LIMITS).toEqual({ string: 1_048_576, text: 10_485_760 });
	});

	it("leaves every string as it is under NO_STRING_LIMITS", () => {
		const body = { instructions: "i".repeat(2_000), input: [call(JSON.stringify({ v: "v".repeat(2_000) }))] };

		expect(fitOpenAIRequestStrings(body, NO_STRING_LIMITS)).toBe(body);
	});

	// A builder that fits its final body once serializes intermediate bodies under NO_STRING_LIMITS: that costs no
	// walk of the body. One finite limit is enough for the body to be read.
	it("returns the body unread when no limit is finite", () => {
		let reads = 0;
		const message = {
			role: "assistant",
			get content() {
				reads++;
				return "ok";
			},
		};
		const body = { input: [message] };

		expect(fitOpenAIRequestStrings(body, NO_STRING_LIMITS)).toBe(body);
		expect(reads).toBe(0);
		expect(fitOpenAIRequestStrings(body, { string: 400, text: Number.POSITIVE_INFINITY })).toBe(body);
		expect(reads).toBeGreaterThan(0);
	});
});

describe("fitOpenAIRequestStrings", () => {
	it("treats quotes after odd and even backslash runs differently", () => {
		const raw = `{${" ".repeat(LIMITS.string)}${String.raw`"odd" : "a\\\"  b", "even" : "c\\", "next" : 1`}}`;

		expect(sentArguments(raw)).toBe(String.raw`{"odd":"a\\\"  b","even":"c\\","next":1}`);
	});

	it("keeps non-ASCII string text and never takes non-ASCII whitespace for JSON whitespace", () => {
		const padding = " ".repeat(LIMITS.string);
		const valid = call(`{${padding}"é": "雪\u00a0☃"}`);
		// A no-break space outside strings makes the text invalid JSON: it is not compacted, but shortened
		// to the head of its text inside a JSON object.
		const invalid = call(`{${padding}\u00a0"é": "雪\u00a0☃"}`);

		const [compacted, wrapped] = fitInput([valid, invalid]);

		expect(compacted?.arguments).toBe('{"é":"雪\u00a0☃"}');
		const sent = String(wrapped?.arguments);
		expect(sent.length).toBeLessThanOrEqual(400);
		const text: string = JSON.parse(sent).__truncatedJson;
		expect(text.startsWith(`{${" ".repeat(200)}`)).toBe(true);
		expect(text).toContain(`of ${invalid.arguments.length} characters left out`);
	});

	it("leaves arguments at the exact limit byte for byte and compacts one character over", () => {
		const atLimit = `{${" ".repeat(398)}}`;
		const overLimit = `{${" ".repeat(399)}}`;
		expect(atLimit.length).toBe(400);
		expect(overLimit.length).toBe(401);
		const atLimitItems = [call(atLimit)];
		expect(fitInput(atLimitItems)).toBe(atLimitItems);
		expect(atLimitItems[0]?.arguments).toBe(atLimit);

		const oversized = Object.freeze(call(overLimit));
		const input = [atLimitItems[0]!, oversized];
		const compacted = fitInput(input);
		expect(compacted).not.toBe(input);
		expect(compacted[0]).toBe(atLimitItems[0]);
		expect(compacted[1]?.arguments).toBe("{}");
		expect(input[1]).toBe(oversized);
	});

	it("shortens the longest string values first and keeps keys, numbers and shorter strings as written", () => {
		const raw = `{"path": "a.txt", "limit": 1.50, "big": "${"b".repeat(150)}", "bigger": "${"c".repeat(300)}"}`;

		const sent = sentArguments(raw);

		expect(sent.length).toBeLessThanOrEqual(400);
		expect(sent.startsWith(`{"path":"a.txt","limit":1.50,"big":"${"b".repeat(150)}","bigger":"cc`)).toBe(true);
		const args = JSON.parse(sent);
		expect(args.bigger.startsWith("c".repeat(80))).toBe(true);
		expect(args.bigger).toContain("of 300 characters left out here");
		expect(args.bigger).toContain("at most 400 characters");
	});

	it("sends arguments whose length is not in string values as an object holding the head of their text", () => {
		const numbers = `[${Array.from({ length: 200 }, (_, index) => index).join(",")}]`;
		expect(numbers.length).toBeGreaterThan(400);

		const sent = sentArguments(numbers);

		expect(sent.length).toBeLessThanOrEqual(400);
		const text: string = JSON.parse(sent).__truncatedJson;
		expect(text.startsWith("[0,1,2,3,")).toBe(true);
		expect(text).toContain(`of ${numbers.length} characters left out`);
	});

	it("sends arguments that do not parse as valid JSON within the limit, also when escaping lengthens them", () => {
		const raw = `{"text": "${'"\n'.repeat(300)}`;

		const sent = sentArguments(raw);

		expect(sent.length).toBeLessThanOrEqual(400);
		const head = headOf(JSON.parse(sent).__truncatedJson);
		expect(raw.startsWith(head)).toBe(true);
		expect(head.length).toBeGreaterThan(100);
	});

	// The cut lands on every offset of the run: the kept text must end on a whole character, so the
	// arguments still parse and hold no lone surrogate.
	it("cuts shortened arguments between whole escapes and characters", () => {
		const value = ESCAPE_RUN.repeat(Math.ceil(500 / ESCAPE_RUN.length));
		for (let offset = 0; offset < ESCAPE_RUN.length; offset++) {
			const args = `{"text":"${"b".repeat(offset)}${value}"}`;
			const original: string = JSON.parse(args).text;

			const sent = sentArguments(args);

			expect(codePoints(sent), `offset ${offset}`).toBeLessThanOrEqual(400);
			const text: string = JSON.parse(sent).text;
			expect(text.isWellFormed(), `offset ${offset}`).toBe(true);
			const head = headOf(text);
			expect(head.length, `offset ${offset}`).toBeGreaterThan(50);
			expect(original.startsWith(head), `offset ${offset}`).toBe(true);
		}
	});

	// Arguments whose length is in a key go out wrapped, as the head of their text. The head is cut on every
	// offset of the run, inside a key: it must end on a whole escape and character of that text, so the head
	// read back as a key still parses and holds no lone surrogate.
	it("cuts the head of wrapped arguments between whole escapes and characters of their text", () => {
		const key = ESCAPE_RUN.repeat(Math.ceil(500 / ESCAPE_RUN.length));
		// One offset per character of the head as the wrapper writes it, so the cut lands on each of them.
		const runWidth = JSON.stringify(ESCAPE_RUN).length - 2;
		for (let offset = 0; offset < runWidth; offset++) {
			const args = `{"${"k".repeat(offset)}${key}":0}`;

			const sent = sentArguments(args);

			expect(codePoints(sent), `offset ${offset}`).toBeLessThanOrEqual(400);
			const head = headOf(JSON.parse(sent).__truncatedJson);
			expect(head.length, `offset ${offset}`).toBeGreaterThan(100);
			expect(args.startsWith(head), `offset ${offset}`).toBe(true);
			const keptKey = Object.keys(JSON.parse(`${head}":0}`))[0] ?? "";
			expect(keptKey.isWellFormed(), `offset ${offset}`).toBe(true);
		}
	});

	// OpenAI counts code points: a character outside the Basic Multilingual Plane is one, though it takes two
	// UTF-16 units. A string at the limit in code points goes out as it is, one over goes out shortened.
	it("counts code points, so text of astral characters at the limit goes out as it is", () => {
		const astral = (count: number) => "😀".repeat(count);
		const args = (count: number) => JSON.stringify({ v: astral(count - '{"v":""}'.length) });
		expect(codePoints(args(400))).toBe(400);
		expect(args(400).length).toBeGreaterThan(780);
		const stored = deepFreeze([
			call(args(400)),
			{ role: "user", content: astral(1_000) },
			{ type: "function_call_output", call_id: "call_1", output: astral(1_000) },
		]);
		expect(fitInput(stored)).toBe(stored);

		const over = fitInput([call(args(401)), { role: "user", content: astral(1_001) }]);

		const sentArgs = String(at(over, 0, "arguments"));
		expect(codePoints(sentArgs)).toBeLessThanOrEqual(400);
		expect(String(JSON.parse(sentArgs).v).startsWith(astral(200))).toBe(true);
		const sentText = String(at(over, 1, "content"));
		expect(codePoints(sentText)).toBeLessThanOrEqual(1_000);
		expect(sentText.isWellFormed()).toBe(true);
		expect(sentText).toContain("of 1001 characters left out here");
	});

	it("shortens message text, refusals, reasoning text and tool outputs over the text limit, and keeps pairs whole", () => {
		const over = "t".repeat(1_001);
		const exact = "e".repeat(1_000);
		// Two lengths of pairs, so the cut would fall inside a pair in one of them if it counted UTF-16 units.
		const pairs = "😀".repeat(1_001);
		const oddPairs = `z${pairs}`;
		const items = deepFreeze([
			{ role: "user", content: over },
			{ type: "message", role: "developer", content: [{ type: "input_text", text: over }] },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: over, annotations: [] }] },
			{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: over }] },
			{
				type: "reasoning",
				summary: [{ type: "summary_text", text: over }],
				content: [{ type: "reasoning_text", text: over }],
			},
			{ type: "custom_tool_call_output", call_id: "call_1", output: over },
			{ type: "function_call_output", call_id: "call_2", output: [{ type: "input_text", text: over }] },
			{ type: "function_call_output", call_id: "call_3", output: over },
			{ role: "user", content: pairs },
			{ role: "user", content: oddPairs },
			{ type: "function_call_output", call_id: "call_4", output: exact },
			{ type: "input_text", text: over },
		]);

		const fitted = fitInput(items);

		const strings = allStrings(fitted);
		expect(Math.max(...strings.map(codePoints))).toBeLessThanOrEqual(1_000);
		expect(strings.every(text => text.isWellFormed())).toBe(true);
		const shortened = strings.filter(text => text.startsWith("t".repeat(800)));
		expect(shortened).toHaveLength(10);
		for (const text of shortened) expect(text).toContain("of 1001 characters left out here");
		expect(strings.filter(text => text.startsWith("😀".repeat(800)))).toHaveLength(1);
		expect(strings.filter(text => text.startsWith(`z${"😀".repeat(800)}`))).toHaveLength(1);
		expect(fitted.map(item => at(item, "call_id"))).toEqual(items.map(item => at(item, "call_id")));
		expect(fitted[10]).toBe(items[10]);
	});

	it("fits every string of the finished request: instructions, developer text and tool declarations", () => {
		const body = deepFreeze({
			model: "gpt-5",
			instructions: "i".repeat(401),
			input: [
				{ role: "developer", content: "d".repeat(1_001) },
				{ role: "user", content: "hi" },
			],
			tools: [{ type: "function", name: "read", description: "r".repeat(401), parameters: { type: "object" } }],
		});

		const fitted = fitOpenAIRequestStrings(body, LIMITS);

		expect(fitted.instructions.length).toBeLessThanOrEqual(400);
		expect(fitted.instructions).toContain("of 401 characters left out here");
		expect(String(at(fitted, "input", 0, "content")).length).toBeLessThanOrEqual(1_000);
		expect(String(at(fitted, "tools", 0, "description")).length).toBeLessThanOrEqual(400);
		expect(fitted.input[1]).toBe(body.input[1]);
		expect(fitted.model).toBe("gpt-5");
	});

	// A citation gives positions in its text. One into the part that is left out would point into the note
	// or past the end, so a shortened text goes out with only the citations inside the head it keeps.
	it("keeps only the citations inside the kept head of a shortened text", () => {
		const text = `${"a".repeat(977)}https://example.invalid/`;
		expect(text.length).toBe(1_001);
		const inHead = {
			type: "url_citation",
			start_index: 0,
			end_index: 10,
			url: "https://example.invalid/a",
			title: "a",
		};
		const pastHead = {
			type: "url_citation",
			start_index: 977,
			end_index: 1_001,
			url: "https://example.invalid/",
			title: "b",
		};
		const fileAtEnd = { type: "file_citation", index: 1_001, file_id: "file_b", filename: "b.txt" };
		const underText = "u".repeat(100);
		const underAnnotations = [{ ...pastHead, start_index: 90, end_index: 100 }];
		const items = deepFreeze([
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text, annotations: [inHead, pastHead, fileAtEnd] }],
			},
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: underText, annotations: underAnnotations }],
			},
		]);

		const [shortened, under] = fitInput(items);

		const part = shortened!.content[0]!;
		expect(part.text.length).toBeLessThanOrEqual(1_000);
		expect(part.annotations).toEqual([inHead]);
		expect(under).toBe(items[1]);
	});

	// Cutting these would corrupt them: ids, encrypted content, signatures (Gemini's thought signatures too), Copilot's
	// opaque reasoning state, encoded `data`, and inline media in the fields the request builders put it in. OpenAI sets
	// inline media no length limit there (it takes data URLs of over 10 MB), so a request sends it as it is whatever
	// its length. Only a data URL's header is read: the provider decodes the payload, and one it cannot decode fails as
	// it would uncut.
	it("never cuts encrypted content, ids, signatures, encoded data, or inline media in a media field", () => {
		const long = "A".repeat(2_000);
		const png = `data:image/png;base64,${long}`;
		const audio = convertResponsesInputAudio({ type: "audio", data: long, mimeType: "audio/wav" });
		const wav = `data:audio/wav;base64,${long}`;
		const items = deepFreeze([
			{ type: "reasoning", id: `rs_${long}`, summary: [], encrypted_content: long },
			{ type: "reasoning", id: "rs_or", format: "openai-responses-v1", summary: [], signature: long },
			{ type: "input_image", detail: "auto", image_url: png },
			{ type: "input_file", filename: "a.pdf", file_data: `data:application/pdf;base64,${long}` },
			{ type: "input_audio", audio_url: wav },
			{ type: "compaction", encrypted_content: long },
			{
				role: "user",
				content: [
					{ type: "input_image", detail: "auto", image_url: png },
					{ type: "input_image", detail: "auto", image_url: `data:image/png;base64,%41${long}!` },
					{ type: "input_image", detail: "auto", image_url: png.replace("data:", "DATA:") },
					audio,
					{ type: "input_file", filename: "a.pdf", file_data: `data:application/pdf;base64,${long}` },
				],
			},
			{ type: "image_generation_call", id: "ig_1", status: "completed", result: long },
			{ type: "computer_call", call_id: "call_c", actions: [{ type: "screenshot" }], status: "completed" },
			{ type: "computer_call_output", call_id: "call_c", output: { type: "computer_screenshot", image_url: png } },
			{ type: "function_call", call_id: `call_${long}`, name: "read", arguments: "{}" },
			{
				type: "function_call_output",
				call_id: `call_${long}`,
				output: [{ type: "input_image", detail: "auto", image_url: png }],
			},
			{
				type: "video_read_call",
				id: "vrc_1",
				call_id: "call_v",
				execution: "client",
				status: "completed",
				video_id: "vid_1",
				modalities: ["frames", "audio"],
			},
			{
				type: "video_read_call_output",
				execution: "client",
				call_id: "call_v",
				status: "completed",
				output: {
					frames: [
						{ timestamp_seconds: 0, image_url: "data:image/png;base64,AAAA" },
						{ timestamp_seconds: 1, image_url: png },
					],
					audio: { start_seconds: 0, audio_url: wav },
				},
			},
		]);
		const messages = deepFreeze([
			{
				role: "user",
				content: [
					{ type: "image_url", image_url: { url: png } },
					{ type: "image_url", image_url: png },
					{ type: "video_url", video_url: { url: `data:video/mp4;base64,${long}` } },
					{ type: "input_audio", input_audio: { data: long, format: "wav" } },
					{ type: "file", file: { filename: "a.pdf", file_data: `data:application/pdf;base64,${long}` } },
				],
			},
			{ role: "assistant", content: "ok", reasoning_details: [{ type: "reasoning.encrypted", data: long }] },
			{
				role: "assistant",
				content: "ok",
				reasoning_details: [{ type: "reasoning.text", text: "t", signature: long }],
			},
			{ role: "assistant", content: "ok", reasoning_opaque: long, reasoning_text: "t" },
			{
				role: "assistant",
				content: null,
				thought_signature: long,
				thinking_signature: long,
				reasoning_signature: long,
				tool_calls: [
					{
						id: "call_g",
						type: "function",
						function: { name: "read", arguments: "{}", thought_signature: long },
						extra_content: { google: { thought_signature: long } },
					},
				],
			},
		]);

		expect(fitInput(items)).toBe(items);
		const chat = { messages };
		expect(fitOpenAIRequestStrings(chat, LIMITS)).toBe(chat);
	});

	// A URL the provider fetches cannot be shortened: the cut URL would fail the fetch. The part goes out as a text
	// part that says what was left out. A data URL is inline media and stays as it is, but not as a file URL, which
	// the provider only fetches, and not with a header that is not a data URL's.
	it("sends an image, audio, video or file part whose fetched URL is over the limit as a text part", () => {
		const url = `https://example.invalid/${"a".repeat(400)}`;
		const dataFile = `data:text/plain;base64,${"cXFx".repeat(200)}`;
		const badHeader = `data:image png;base64,${"A".repeat(400)}`;
		const items = deepFreeze([
			{
				role: "user",
				content: [
					{ type: "input_text", text: "see" },
					{ type: "input_image", detail: "auto", image_url: url },
					{ type: "input_file", filename: "a.pdf", file_url: url },
					{ type: "input_audio", audio_url: url },
					{ type: "input_file", filename: "a.txt", file_url: dataFile },
					{ type: "input_image", detail: "auto", image_url: badHeader },
				],
			},
			{ type: "input_image", detail: "auto", image_url: url },
		]);
		const messages = deepFreeze([
			{
				role: "user",
				content: [
					{ type: "text", text: "see" },
					{ type: "image_url", image_url: { url } },
					{ type: "video_url", video_url: { url } },
				],
			},
		]);

		const [user, image] = fitInput(items);
		const [chatUser] = fitOpenAIRequestStrings({ messages }, LIMITS).messages;

		expect(at(user, "content", 0)).toBe(at(items, 0, "content", 0));
		const notes = [1, 2, 3, 4, 5].map(index => String(at(user, "content", index, "text")));
		expect([1, 2, 3, 4, 5].map(index => at(user, "content", index, "type"))).toEqual(Array(5).fill("input_text"));
		expect(notes[0]).toStartWith(`[An image left out here: its URL holds ${url.length}`);
		expect(notes[1]).toStartWith("[A file left out here");
		expect(notes[2]).toStartWith("[An audio clip left out here");
		expect(notes[3]).toStartWith(`[A file left out here: its URL holds ${dataFile.length}`);
		expect(notes[4]).toStartWith(`[An image left out here: its URL holds ${badHeader.length}`);
		expect(at(image, "type")).toBe("input_text");
		expect(String(at(image, "text"))).toStartWith(`[An image left out here: its URL holds ${url.length}`);
		for (const index of [1, 2]) {
			expect(at(chatUser, "content", index, "type")).toBe("text");
			expect(String(at(chatUser, "content", index, "text"))).toContain("at most 400 characters in one string");
		}
		expect(String(at(chatUser, "content", 2, "text"))).toStartWith("[A video left out here");
	});

	// Some providers get each tool result as a JSON envelope (`{"output": …}`); shortening must not break it.
	it("shortens tool output that parses as JSON inside its string values, so it stays valid JSON", () => {
		const envelope = JSON.stringify({ output: "o".repeat(1_100) });
		const error = JSON.stringify({ error: "e".repeat(1_100) });
		const items = deepFreeze([
			{ type: "function_call_output", call_id: "call_1", output: envelope },
			{ type: "custom_tool_call_output", call_id: "call_2", output: error },
			{ type: "function_call_output", call_id: "call_3", output: `{not json${"x".repeat(1_100)}` },
		]);
		const messages = deepFreeze([{ role: "tool", tool_call_id: "call_1", content: envelope }]);

		const fitted = fitInput(items);
		const [tool] = fitOpenAIRequestStrings({ messages }, LIMITS).messages;

		for (const [sent, key] of [
			[at(fitted, 0, "output"), "output"],
			[at(fitted, 1, "output"), "error"],
			[at(tool, "content"), "output"],
		] as const) {
			const text = String(sent);
			expect(text.length).toBeLessThanOrEqual(1_000);
			const value = String(JSON.parse(text)[key]);
			expect(value.startsWith(key[0]!.repeat(800))).toBe(true);
			expect(value).toContain("of 1100 characters left out here");
		}
		const plain = String(at(fitted, 2, "output"));
		expect(plain.length).toBeLessThanOrEqual(1_000);
		expect(plain.startsWith("{not json")).toBe(true);
	});

	// From 256 code points on, a shortened string keeps a head and the whole note, and roles, item types and tool
	// names are never cut. A smaller limit, or one that is not a whole number, is refused, also when nothing is cut.
	it("refuses a limit under 256 or not whole, and keeps protocol strings and the whole note at 256", () => {
		const body = { input: [call(JSON.stringify({ v: "v".repeat(10) }))] };
		for (const limits of [
			{ string: 255, text: 1_000 },
			{ string: 400, text: 255 },
			{ string: 2, text: 2 },
			{ string: 400.5, text: 1_000 },
			{ string: Number.NaN, text: 1_000 },
		]) {
			expect(() => fitOpenAIRequestStrings(body, limits), JSON.stringify(limits)).toThrow(RangeError);
			expect(() => fitOpenAIRequestStrings({}, limits), JSON.stringify(limits)).toThrow(RangeError);
		}
		const items = deepFreeze([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "a".repeat(257) }] },
			call(JSON.stringify({ v: "v".repeat(300) })),
			call("x".repeat(300)),
			{ type: "custom_tool_call_output", call_id: "call_1", output: JSON.stringify({ ["k".repeat(300)]: 1 }) },
		]);

		const fitted = fitInput(items, { string: 256, text: 256 });

		expect(at(fitted, 0, "role")).toBe("user");
		expect(at(fitted, 0, "type")).toBe("message");
		expect(at(fitted, 0, "content", 0, "type")).toBe("input_text");
		expect(at(fitted, 1, "name")).toBe("write");
		expect(at(fitted, 3, "type")).toBe("custom_tool_call_output");
		const sent = [
			at(fitted, 0, "content", 0, "text"),
			at(fitted, 1, "arguments"),
			at(fitted, 2, "arguments"),
			at(fitted, 3, "output"),
		];
		for (const [index, value] of sent.entries()) {
			const text = String(value);
			expect(codePoints(text), String(index)).toBeLessThanOrEqual(256);
			expect(text, String(index)).toMatch(
				/… \[\d+ of \d+ characters left out here: the provider accepts at most 256/,
			);
			if (index > 0) expect(() => JSON.parse(text), String(index)).not.toThrow();
		}
	});

	// OpenAI limits a field by the field, not by what it holds: a data URL outside the fields that carry inline media
	// is a string like any. Live, OpenAI refused one over 1,048,576 characters in instructions, a citation URL, MCP
	// output and a file URL; in text the model reads, it counts against the text limit.
	it("cuts a data URL in any field that does not carry inline media, named or not", () => {
		const payload = Buffer.alloc(1_500, 7).toString("base64");
		const dataUrl = `data:text/plain;base64,${payload}`;
		const escaped = `data:image/png;base64,%41${payload}`;
		const citation = { type: "url_citation", start_index: 0, end_index: 2, title: "ok", url: dataUrl };
		const body = deepFreeze({
			instructions: dataUrl,
			input: [
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "ok", annotations: [citation] }],
				},
				{ type: "mcp_call", id: "mcp_1", server_label: "s", name: "inspect", arguments: "{}", output: dataUrl },
				{
					role: "user",
					content: [
						{ type: "input_video", video_url: dataUrl },
						{ type: "input_document", document_url: escaped },
					],
				},
				{ type: "video_metadata_call_output", call_id: "call_m", output: { frames: [{ image_url: dataUrl }] } },
				// Only a frame's image and the soundtrack's audio are inline media in a video read output.
				{
					type: "video_read_call_output",
					call_id: "call_v",
					status: "completed",
					output: {
						frames: [
							{
								timestamp_seconds: 0,
								image_url: "data:image/png;base64,AAAA",
								audio_url: dataUrl,
								preview: { image_url: dataUrl },
							},
						],
						audio: {
							start_seconds: 0,
							audio_url: "data:audio/wav;base64,AAAA",
							image_url: dataUrl,
							source: { audio_url: dataUrl },
						},
					},
				},
			],
		});
		// Only the part's own member is inline media, not a `url` or `file_data` nested deeper in it.
		const chat = deepFreeze({
			messages: [
				{
					role: "user",
					content: [
						{ type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA", source: { url: dataUrl } } },
						{
							type: "file",
							file: {
								filename: "a.txt",
								file_data: "data:text/plain;base64,AAAA",
								meta: { file_data: dataUrl },
							},
						},
					],
				},
			],
		});
		const inText = `data:text/plain,${"x".repeat(1_100)}`;
		const textItems = deepFreeze([
			{ role: "user", content: [{ type: "input_text", text: inText }] },
			{ role: "user", content: inText },
			{ type: "function_call_output", call_id: "call_1", output: inText },
		]);

		const sent = fitOpenAIRequestStrings(body, LIMITS);
		const sentChat = fitOpenAIRequestStrings(chat, LIMITS);
		const fields = [
			sent.instructions,
			at(sent, "input", 0, "content", 0, "annotations", 0, "url"),
			at(sent, "input", 1, "output"),
			at(sent, "input", 2, "content", 0, "video_url"),
			at(sent, "input", 2, "content", 1, "document_url"),
			at(sentChat, "messages", 0, "content", 0, "video_url", "source", "url"),
			at(sentChat, "messages", 0, "content", 1, "file", "meta", "file_data"),
			at(sent, "input", 3, "output", "frames", 0, "image_url"),
			at(sent, "input", 4, "output", "frames", 0, "audio_url"),
			at(sent, "input", 4, "output", "frames", 0, "preview", "image_url"),
			at(sent, "input", 4, "output", "audio", "image_url"),
			at(sent, "input", 4, "output", "audio", "source", "audio_url"),
		];
		const originals = [dataUrl, dataUrl, dataUrl, dataUrl, escaped, ...Array<string>(7).fill(dataUrl)];
		fields.forEach((field, index) => {
			expect(String(field).length, String(index)).toBeLessThanOrEqual(400);
			expect(String(field), String(index)).toContain(`of ${originals[index]!.length} characters left out here`);
		});
		const text = fitInput(textItems);
		for (const sentText of [at(text, 0, "content", 0, "text"), at(text, 1, "content"), at(text, 2, "output")]) {
			expect(String(sentText).length).toBeLessThanOrEqual(1_000);
			expect(String(sentText)).toContain(`of ${inText.length} characters left out here`);
		}
	});

	// Opaque state and inline media go out whole at the positions the request builders replay them in, and only there.
	// The same keys and shapes anywhere else hold strings like any other, each with the `string` limit, also where its
	// key names text: in a tool's parameter schema, in client metadata, or below a real item, one level deeper than
	// the builders write them.
	describe("replay positions", () => {
		const long = "A".repeat(2_000);
		const png = `data:image/png;base64,${long}`;
		const wav = `data:audio/wav;base64,${long}`;
		const signatures = {
			thought_signature: long,
			thinking_signature: long,
			reasoning_signature: long,
			reasoning_opaque: long,
		};
		/** A look-alike of each replay position where a string goes out whole or with the `text` limit. */
		const lookalikes = {
			...signatures,
			signature: long,
			encrypted_content: long,
			data: long,
			result: long,
			file_data: png,
			image_url: png,
			id: long,
			call_id: long,
			file_id: long,
			previous_response_id: long,
			role: "user",
			content: "c".repeat(900),
			items: [
				{
					type: "video_read_call_output",
					call_id: "call_v",
					output: {
						frames: [{ timestamp_seconds: 0, image_url: png }],
						audio: { start_seconds: 0, audio_url: wav },
					},
				},
				{
					type: "reasoning",
					id: long,
					encrypted_content: long,
					summary: [{ type: "summary_text", text: "s".repeat(900) }],
				},
				{ type: "compaction", encrypted_content: long },
				{ type: "reasoning", id: "rs_or", signature: long, summary: [{ type: "summary_text", text: long }] },
				{ type: "agent_message", author: "a", recipient: "b", content: [{ type: "input_image", image_url: png }] },
				{ type: "image_generation_call", id: long, result: long },
				{ type: "computer_call_output", call_id: long, output: { type: "computer_screenshot", image_url: png } },
				{ type: "function_call_output", call_id: long, output: "o".repeat(900) },
				{ role: "tool", tool_call_id: long, content: "t".repeat(900) },
				{
					role: "assistant",
					content: "a".repeat(900),
					...signatures,
					reasoning: `rt1.0.${long}`,
					reasoning_text: long,
					reasoning_details: [
						{ type: "reasoning.encrypted", id: long, data: long, signature: long },
						{ type: "reasoning.text", text: long, signature: long },
					],
					thinking_blocks: [
						{ type: "redacted_thinking", data: long },
						{ type: "thinking", thinking: long, signature: long },
					],
					tool_calls: [
						{
							id: long,
							type: "function",
							function: { name: "f", arguments: "{}", thought_signature: long },
							extra_content: { google: { thought_signature: long } },
						},
					],
				},
			],
			parts: [
				{ type: "input_text", text: "p".repeat(900) },
				{ type: "input_image", image_url: png, file_id: long },
				{ type: "input_image", image_url: `https://example.invalid/${long}` },
				{ type: "input_audio", audio_url: wav },
				{ type: "input_file", file_data: png, file_id: long },
				{ type: "image_url", image_url: { url: png } },
				{ type: "video_url", video_url: { url: png } },
				{ type: "input_audio", input_audio: { data: long } },
				{ type: "file", file: { file_data: png, file_id: long } },
				{ type: "scoped_content", content: [{ type: "input_image", image_url: png }] },
				{ type: "encrypted_content", encrypted_content: long },
			],
		};
		const schemaWith = (value: unknown) => ({
			type: "object",
			properties: { options: { type: "object", default: value } },
		});
		/** The longest string inside `value`, in code points. */
		const longest = (value: unknown) => Math.max(0, ...allStrings(value).map(codePoints));

		it("sends Responses opaque state and inline media whole at their replay positions only", () => {
			const frame = { timestamp_seconds: 1, image_url: png };
			const body = deepFreeze({
				previous_response_id: `resp_${long}`,
				input: [
					{
						type: "video_read_call_output",
						call_id: "call_v",
						status: "completed",
						// The same frame object under a member that is not a frame.
						output: { frames: [frame], audio: { start_seconds: 0, audio_url: wav }, preview: frame },
					},
					{
						type: "reasoning",
						id: "rs_1",
						encrypted_content: long,
						summary: [{ type: "summary_text", text: "s", encrypted_content: long, id: long }],
					},
					{ role: "user", ...signatures, content: [{ type: "input_text", text: "hi", ...signatures }] },
					{
						type: "function_call_output",
						call_id: "call_1",
						output: [{ type: "input_text", text: "ok", signature: long, data: long, id: long }],
					},
				],
				tools: [{ type: "function", name: "pick", strict: false, parameters: schemaWith(lookalikes) }],
				client_metadata: { ...signatures, session_id: long },
			});

			const sent = fitOpenAIRequestStrings(body, LIMITS);

			expect(at(sent, "input", 0, "output", "frames", 0)).toBe(frame);
			expect(at(sent, "input", 0, "output", "audio")).toBe(at(body, "input", 0, "output", "audio"));
			expect(at(sent, "input", 1, "encrypted_content")).toBe(long);
			expect(at(sent, "input", 1, "id")).toBe("rs_1");
			expect(sent.previous_response_id).toBe(body.previous_response_id);
			for (const [name, elsewhere] of [
				["a frame under another member", at(sent, "input", 0, "output", "preview")],
				["a reasoning summary part", at(sent, "input", 1, "summary")],
				["a user message", at(sent, "input", 2)],
				["a tool output part", at(sent, "input", 3, "output")],
				["a tool schema", sent.tools],
				["client metadata", sent.client_metadata],
			] as const) {
				expect(longest(elsewhere), name).toBeLessThanOrEqual(400);
			}
			// Nothing in a schema is a media part: a long URL there is cut as a string, not sent as a note.
			const part = at(sent, "tools", 0, "parameters", "properties", "options", "default", "parts", 2);
			expect(at(part, "type")).toBe("input_image");
			expect(String(at(part, "image_url"))).toStartWith("https://example.invalid/AAAA");
		});

		it("sends Chat Completions opaque state and inline media whole at their replay positions only", () => {
			const body = deepFreeze({
				messages: [
					{ role: "user", ...signatures, content: [{ type: "text", text: "hi", ...signatures }] },
					{ role: "user", content: [{ type: "image_url", image_url: { url: png, detail: png } }] },
					{
						role: "assistant",
						content: "ok",
						...signatures,
						reasoning_details: [
							{ type: "reasoning.encrypted", id: "rd_1", data: long, signature: long, text: long },
							{ type: "reasoning.text", id: long, text: long },
						],
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "f", arguments: "{}", thought_signature: long, meta: signatures },
								extra_content: { google: { thought_signature: long }, other: { thought_signature: long } },
							},
						],
					},
					{
						role: "tool",
						tool_call_id: "call_1",
						...signatures,
						content: [{ type: "text", text: "done", data: long }],
					},
				],
				tools: [{ type: "function", function: { name: "pick", parameters: schemaWith(lookalikes) } }],
				response_format: { type: "json_schema", json_schema: { name: "r", schema: schemaWith(lookalikes) } },
			});

			const sent = fitOpenAIRequestStrings(body, LIMITS);

			const assistant = at(sent, "messages", 2);
			for (const key of Object.keys(signatures)) expect(at(assistant, key), key).toBe(long);
			expect(at(assistant, "reasoning_details", 0)).toBe(at(body, "messages", 2, "reasoning_details", 0));
			expect(at(assistant, "reasoning_details", 1, "id")).toBe(long);
			expect(at(assistant, "tool_calls", 0, "function", "thought_signature")).toBe(long);
			expect(at(assistant, "tool_calls", 0, "extra_content", "google", "thought_signature")).toBe(long);
			expect(at(sent, "messages", 1, "content", 0, "image_url", "url")).toBe(png);
			for (const [name, elsewhere] of [
				["a user message", at(sent, "messages", 0)],
				["a member of an image URL", at(sent, "messages", 1, "content", 0, "image_url", "detail")],
				["unsigned reasoning detail text", at(assistant, "reasoning_details", 1, "text")],
				["a member of a tool call function", at(assistant, "tool_calls", 0, "function", "meta")],
				["other extra content", at(assistant, "tool_calls", 0, "extra_content", "other")],
				["a tool message", at(sent, "messages", 3)],
				["a tool schema", sent.tools],
				["a response format", sent.response_format],
			] as const) {
				expect(longest(elsewhere), name).toBeLessThanOrEqual(400);
			}
		});

		// A `scoped_content` part holds parts of its own, and an agent message holds parts as a message does: each
		// part there has its position in the message or tool output around it. Anything else in them is free.
		it("fits the parts of a scoped content part and of an agent message at their positions", () => {
			const image = { type: "input_image", detail: "low", image_url: png };
			const text = "t".repeat(1_001);
			const body = deepFreeze({
				input: [
					{
						role: "user",
						content: [
							{ type: "scoped_content", content: [image, { type: "input_text", text }], arguments: long },
							{ type: "encrypted_content", encrypted_content: long },
						],
					},
					{
						type: "function_call_output",
						call_id: "call_1",
						output: [
							{ type: "scoped_content", content: [image, { type: "input_text", text: JSON.stringify([text]) }] },
							{ type: "encrypted_content", encrypted_content: long },
						],
					},
					{
						type: "agent_message",
						author: "helper",
						recipient: long,
						content: [image, { type: "input_text", text }],
					},
					// The provider reads no `scoped_content` part inside another one as one.
					{
						role: "user",
						content: [{ type: "scoped_content", content: [{ type: "scoped_content", content: [image] }] }],
					},
				],
			});

			const sent = fitOpenAIRequestStrings(body, LIMITS);

			for (const path of [
				["input", 0, "content", 0, "content", 0],
				["input", 0, "content", 1],
				["input", 1, "output", 0, "content", 0],
				["input", 1, "output", 1],
				["input", 2, "content", 0],
			]) {
				expect(at(sent, ...path), path.join(".")).toBe(at(body, ...path));
			}
			for (const path of [
				["input", 0, "content", 0, "content", 1, "text"],
				["input", 1, "output", 0, "content", 1, "text"],
				["input", 2, "content", 1, "text"],
			]) {
				const value = String(at(sent, ...path));
				expect(codePoints(value), path.join(".")).toBeGreaterThan(400);
				expect(codePoints(value), path.join(".")).toBeLessThanOrEqual(1_000);
				expect(value, path.join(".")).toContain("characters left out here");
			}
			expect(JSON.parse(String(at(sent, "input", 1, "output", 0, "content", 1, "text")))).toHaveLength(1);
			for (const [name, elsewhere] of [
				["a member of a scoped content part", at(sent, "input", 0, "content", 0, "arguments")],
				["an agent message's recipient", at(sent, "input", 2, "recipient")],
				["a scoped content part inside another one", at(sent, "input", 3)],
			] as const) {
				expect(longest(elsewhere), name).toBeLessThanOrEqual(400);
			}
		});

		// A signed reasoning text must match its signature, and an encrypted reasoning trace decrypts back into the
		// prompt only whole. Tool call arguments beside them are still shortened.
		it("sends signed reasoning text and encrypted reasoning traces whole, and shortens the arguments beside them", () => {
			const trace = `rt1.0.${long}`;
			const text = "r".repeat(1_001);
			const args = JSON.stringify({ path: "a.txt", content: "x".repeat(500) });
			const toolCalls = [{ id: "call_1", type: "function", function: { name: "write", arguments: args } }];
			const chunks = [{ type: "summary_text", text }];
			const body = deepFreeze({
				input: [
					{ type: "reasoning", id: "rs_or", format: "anthropic-claude-v1", signature: long, summary: chunks },
					{ type: "reasoning", id: "rs_1", encrypted_content: long, summary: chunks, content: chunks },
					{ type: "function_call", call_id: "call_1", name: "write", arguments: args },
					{ type: "reasoning", id: "rs_empty", format: "anthropic-claude-v1", signature: "", summary: chunks },
				],
				messages: [
					{ role: "assistant", content: "", reasoning: trace, tool_calls: toolCalls },
					{
						role: "assistant",
						content: "",
						reasoning_content: trace,
						thinking_blocks: [
							{ type: "thinking", thinking: text, signature: "signature" },
							{ type: "redacted_thinking", data: long },
						],
						tool_calls: toolCalls,
					},
					{
						role: "assistant",
						content: "",
						reasoning_details: [
							{ type: "reasoning.text", text, signature: "signature", format: "anthropic-claude-v1", index: 0 },
							{ type: "reasoning.summary", summary: text, data: long },
						],
						tool_calls: toolCalls,
					},
					{ role: "assistant", content: "", reasoning_opaque: long, reasoning_text: text, tool_calls: toolCalls },
					{
						role: "assistant",
						content: "",
						reasoning: text,
						reasoning_text: `${trace} `,
						thinking_blocks: [{ type: "thinking", thinking: text }],
						reasoning_details: [{ type: "reasoning.text", text }],
						tool_calls: toolCalls,
					},
					{
						role: "assistant",
						content: "",
						thinking_blocks: [{ type: "thinking", thinking: text, signature: "" }],
						reasoning_details: [{ type: "reasoning.text", text, signature: "", data: "" }],
						tool_calls: toolCalls,
					},
				],
			});

			const sent = fitOpenAIRequestStrings(body, LIMITS, { encryptedReasoningTraces: true });

			expect(at(sent, "input", 0, "summary")).toBe(chunks);
			expect(codePoints(String(at(sent, "input", 1, "summary", 0, "text")))).toBeLessThanOrEqual(1_000);
			expect(codePoints(String(at(sent, "input", 1, "content", 0, "text")))).toBeLessThanOrEqual(1_000);
			expect(at(sent, "messages", 0, "reasoning")).toBe(trace);
			expect(at(sent, "messages", 1, "reasoning_content")).toBe(trace);
			expect(at(sent, "messages", 1, "thinking_blocks")).toBe(body.messages[1]!.thinking_blocks);
			expect(at(sent, "messages", 2, "reasoning_details")).toBe(body.messages[2]!.reasoning_details);
			expect(at(sent, "messages", 3, "reasoning_text")).toBe(text);
			expect(longest(at(sent, "messages", 4)), "unsigned reasoning").toBeLessThanOrEqual(400);
			// An empty signature or empty data signs nothing.
			expect(codePoints(String(at(sent, "input", 3, "summary", 0, "text")))).toBeLessThanOrEqual(1_000);
			expect(longest(at(sent, "messages", 5)), "empty signatures").toBeLessThanOrEqual(400);
			// On a route that encodes no traces, text shaped like a trace is reasoning text.
			const plain = fitOpenAIRequestStrings(body, LIMITS);
			expect(codePoints(String(at(plain, "messages", 0, "reasoning")))).toBeLessThanOrEqual(400);
			expect(codePoints(String(at(plain, "messages", 1, "reasoning_content")))).toBeLessThanOrEqual(400);
			const sentArgs = [
				at(sent, "input", 2, "arguments"),
				...sent.messages.map(message => at(message, "tool_calls", 0, "function", "arguments")),
			];
			expect(sentArgs).toHaveLength(7);
			for (const value of sentArgs) {
				expect(codePoints(String(value))).toBeLessThanOrEqual(400);
				expect(JSON.parse(String(value))).toMatchObject({ path: "a.txt" });
			}
		});
	});

	// A request holds JSON of any shape, such as a tool's parameter schema: a `type` or `role` that is not a string
	// names no item, part or message, and must not stop the request.
	it("fits a string beside a `type` or `role` that is not a string as any other string", () => {
		const odd = () => JSON.parse(`{"toString":null}`);
		const text = "t".repeat(500);
		const kind = { enum: [{ type: odd(), text }] };
		const body = deepFreeze({
			tools: [
				{ type: "function", function: { name: "pick", parameters: { type: "object", properties: { kind } } } },
			],
			input: [
				{ type: odd(), text },
				{ role: "user", content: [{ type: odd(), text }] },
				{ type: "function_call_output", call_id: "call_1", output: [{ type: odd(), text }] },
			],
			messages: [
				{ role: odd(), content: text },
				{ role: "user", content: [{ type: odd(), text }] },
			],
		});

		const sent = fitOpenAIRequestStrings(body, LIMITS);

		const texts = [
			at(sent, "tools", 0, "function", "parameters", "properties", "kind", "enum", 0, "text"),
			at(sent, "input", 0, "text"),
			at(sent, "input", 1, "content", 0, "text"),
			at(sent, "input", 2, "output", 0, "text"),
			at(sent, "messages", 0, "content"),
			at(sent, "messages", 1, "content", 0, "text"),
		];
		for (const [index, value] of texts.entries()) {
			expect(String(value).length, String(index)).toBeLessThanOrEqual(400);
			expect(String(value), String(index)).toContain("of 500 characters left out here");
		}
	});

	// A provider that gets each tool result as a JSON envelope also gets each text part of a result beside an image
	// as one, so a shortened text part must stay valid JSON, in a Responses tool output and a Chat tool message.
	it("keeps a JSON text part of a tool result valid JSON when it is shortened", () => {
		const base = responsesModel();
		const model = {
			...base,
			input: ["text" as const, "image" as const],
			compat: { ...base.compat, wrapToolResultJson: true },
		};
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "view",
			isError: false,
			timestamp: 0,
			content: [
				{ type: "text", text: "o".repeat(1_100) },
				{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
			],
		};
		const { output } = encodeResponsesToolResultOutput(result, model, false);
		expect(Array.isArray(output)).toBe(true);
		const envelope = JSON.stringify({ output: "o".repeat(1_100) });
		const items = deepFreeze([{ type: "function_call_output", call_id: "call_1", output }]);
		const messages = deepFreeze([
			{ role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: envelope }] },
		]);

		const [fitted] = fitInput(items);
		const [tool] = fitOpenAIRequestStrings({ messages }, LIMITS).messages;

		expect(at(fitted, "output", 0, "text")).not.toBe(envelope);
		for (const sent of [at(fitted, "output", 0, "text"), at(tool, "content", 0, "text")]) {
			const text = String(sent);
			expect(text.length).toBeLessThanOrEqual(1_000);
			const value = String(JSON.parse(text).output);
			expect(value.startsWith("o".repeat(800))).toBe(true);
			expect(value).toContain("of 1100 characters left out here");
		}
		expect(at(fitted, "output", 1)).toBe(items[0]!.output[1]);
	});

	// JSON whose length is in a key or a number cannot be shortened in its string values; it goes out as an object
	// holding the head of its text and the note, so it stays valid JSON within the limit.
	it("sends JSON tool output whose length is in a key as valid JSON within the limit", () => {
		const longKey = JSON.stringify({ ["k".repeat(1_500)]: 1 });
		const numbers = JSON.stringify(Array.from({ length: 400 }, (_, index) => index));
		const items = deepFreeze([
			{ type: "function_call_output", call_id: "call_1", output: longKey },
			{ type: "custom_tool_call_output", call_id: "call_2", output: numbers },
		]);

		const fitted = fitInput(items);

		for (const [index, original] of [longKey, numbers].entries()) {
			const text = String(at(fitted, index, "output"));
			expect(text.length).toBeLessThanOrEqual(1_000);
			const head = String(JSON.parse(text).__truncatedJson);
			expect(head.startsWith(original.slice(0, 800))).toBe(true);
			expect(head).toContain(`of ${original.length} characters left out here`);
		}
	});

	// Hosted and local tool items: each string over its limit is shortened, one at the limit goes out as it is.
	const kinds: Array<{
		name: string;
		limit: number;
		item: (value: string) => Record<string, unknown>;
		path: Array<string | number>;
	}> = [
		{
			name: "shell_call.action.commands[]",
			limit: LIMITS.string,
			item: value => ({
				type: "shell_call",
				id: "sh_1",
				call_id: "call_sh",
				status: "completed",
				action: { commands: ["ls", value] },
			}),
			path: ["action", "commands", 1],
		},
		...(["stdout", "stderr"] as const).map(stream => ({
			name: `shell_call_output.output[].${stream}`,
			limit: LIMITS.text,
			item: (value: string) => ({
				type: "shell_call_output",
				call_id: "call_sh",
				output: [{ stdout: "ok", stderr: "", outcome: { type: "exit", exit_code: 0 }, [stream]: value }],
			}),
			path: ["output", 0, stream],
		})),
		{
			name: "apply_patch_call.operation.diff",
			limit: LIMITS.text,
			item: value => ({
				type: "apply_patch_call",
				call_id: "call_ap",
				status: "completed",
				operation: { type: "update_file", path: "a.txt", diff: value },
			}),
			path: ["operation", "diff"],
		},
		{
			name: "apply_patch_call_output.output",
			limit: LIMITS.text,
			item: value => ({ type: "apply_patch_call_output", call_id: "call_ap", status: "completed", output: value }),
			path: ["output"],
		},
		{
			name: "mcp_call.arguments",
			limit: LIMITS.string,
			item: value => ({
				type: "mcp_call",
				id: "mcp_1",
				server_label: "docs",
				name: "t",
				arguments: JSON.stringify({ q: value }),
				output: "ok",
			}),
			path: ["arguments"],
		},
		{
			name: "mcp_call.output",
			limit: LIMITS.string,
			item: value => ({
				type: "mcp_call",
				id: "mcp_1",
				server_label: "docs",
				name: "t",
				arguments: "{}",
				output: value,
			}),
			path: ["output"],
		},
		{
			name: "mcp_call.error.message",
			limit: LIMITS.string,
			item: value => ({
				type: "mcp_call",
				id: "mcp_1",
				server_label: "docs",
				name: "t",
				arguments: "{}",
				error: { type: "mcp_protocol_error", code: 1, message: value },
			}),
			path: ["error", "message"],
		},
		{
			name: "mcp_approval_request.arguments",
			limit: LIMITS.string,
			item: value => ({
				type: "mcp_approval_request",
				id: "mcpr_1",
				server_label: "docs",
				name: "t",
				arguments: JSON.stringify({ q: value }),
			}),
			path: ["arguments"],
		},
		{
			name: "mcp_approval_response.reason",
			limit: LIMITS.string,
			item: value => ({
				type: "mcp_approval_response",
				approval_request_id: "mcpr_1",
				approve: false,
				reason: value,
			}),
			path: ["reason"],
		},
		...(["mcp_list_tools", "tool_search_output", "additional_tools"] as const).map(type => ({
			name: `${type}.tools[].description`,
			limit: LIMITS.string,
			item: (value: string) => ({
				type,
				id: `${type}_1`,
				tools: [
					{ name: "a", description: "short" },
					{ name: "b", description: value },
				],
			}),
			path: ["tools", 1, "description"],
		})),
		{
			name: "additional_tools.tools[].tools[].description",
			limit: LIMITS.string,
			item: value => ({
				type: "additional_tools",
				role: "developer",
				tools: [
					{
						type: "namespace",
						name: "docs",
						description: "Docs tools",
						tools: [{ type: "function", name: "search", description: value, parameters: { type: "object" } }],
					},
				],
			}),
			path: ["tools", 0, "tools", 0, "description"],
		},
		{
			name: "code_interpreter_call.code",
			limit: LIMITS.string,
			item: value => ({
				type: "code_interpreter_call",
				id: "ci_1",
				container_id: "cntr_1",
				status: "completed",
				code: value,
				outputs: [],
			}),
			path: ["code"],
		},
		{
			name: "code_interpreter_call.outputs[].logs",
			limit: LIMITS.string,
			item: value => ({
				type: "code_interpreter_call",
				id: "ci_1",
				container_id: "cntr_1",
				status: "completed",
				code: "1",
				outputs: [{ type: "logs", logs: value }],
			}),
			path: ["outputs", 0, "logs"],
		},
		...(
			[
				["query", { type: "search", query: "" }, ["action", "query"]],
				["queries[]", { type: "search", query: "q", queries: ["a", ""] }, ["action", "queries", 1]],
				[
					"sources[].url",
					{ type: "search", query: "q", sources: [{ type: "url", url: "" }] },
					["action", "sources", 0, "url"],
				],
				["pattern", { type: "find_in_page", url: "https://example.invalid/", pattern: "" }, ["action", "pattern"]],
				["url", { type: "open_page", url: "" }, ["action", "url"]],
			] as const
		).map(([field, action, path]) => ({
			name: `web_search_call.action.${field}`,
			limit: LIMITS.string,
			item: (value: string) => {
				const item = { type: "web_search_call", id: "ws_1", status: "completed", action: structuredClone(action) };
				const holder = at(item, ...path.slice(0, -1)) as Record<string | number, unknown>;
				holder[path.at(-1)!] = value;
				return item;
			},
			path: [...path],
		})),
		{
			name: "file_search_call.queries[]",
			limit: LIMITS.string,
			item: value => ({
				type: "file_search_call",
				id: "fs_1",
				status: "completed",
				queries: ["notes", value],
				results: [],
			}),
			path: ["queries", 1],
		},
		{
			name: "file_search_call.results[].text",
			limit: LIMITS.string,
			item: value => ({
				type: "file_search_call",
				id: "fs_1",
				status: "completed",
				queries: ["notes"],
				results: [{ file_id: "f", text: value }],
			}),
			path: ["results", 0, "text"],
		},
		{
			name: "computer_call.actions[].text",
			limit: LIMITS.string,
			item: value => ({
				type: "computer_call",
				id: "cu_1",
				call_id: "call_cu",
				status: "completed",
				pending_safety_checks: [],
				actions: [{ type: "type", text: value }],
			}),
			path: ["actions", 0, "text"],
		},
		...(["title", "url"] as const).map(field => ({
			name: `url_citation.${field}`,
			limit: LIMITS.string,
			item: (value: string) => ({
				type: "message",
				role: "assistant",
				content: [
					{
						type: "output_text",
						text: "hi",
						annotations: [
							{
								type: "url_citation",
								start_index: 0,
								end_index: 2,
								title: "t",
								url: "https://a.invalid/",
								[field]: value,
							},
						],
					},
				],
			}),
			path: ["content", 0, "annotations", 0, field],
		})),
		{
			name: "function_call_output.output[].filename",
			limit: LIMITS.string,
			item: value => ({
				type: "function_call_output",
				call_id: "call_1",
				output: [{ type: "input_file", filename: value, file_data: "data:application/pdf;base64,JVBERg==" }],
			}),
			path: ["output", 0, "filename"],
		},
	];
	it.each(kinds)("shortens $name over its limit and sends it at the limit as stored", ({ limit, item, path }) => {
		const stored = deepFreeze([item("k".repeat(limit + 100))]);
		// Arguments wrap the value in a small JSON object, so the string at the limit holds fewer `k`s.
		const overhead = String(at(item(""), ...path)).length;
		const atLimit = [item("k".repeat(limit - overhead))];

		const [fitted] = fitInput(stored);

		const sent = String(at(fitted, ...path));
		expect(sent.length).toBeLessThanOrEqual(limit);
		// Arguments stay valid JSON: the shortened text is the value of their one key.
		const text = sent.startsWith("{") ? String(JSON.parse(sent).q) : sent;
		expect(text.startsWith("k".repeat(limit / 2))).toBe(true);
		expect(text).toContain(`characters left out here: the provider accepts at most ${limit} characters`);
		expect(at(fitted, "id") ?? at(fitted, "call_id")).toBe(at(stored[0], "id") ?? at(stored[0], "call_id"));
		expect(at(atLimit[0], ...path)).toHaveLength(limit);
		expect(fitInput(atLimit)).toBe(atLimit);
	});

	it("shortens Chat Completions message text, refusals, tool call arguments, custom input and tool results", () => {
		const over = "t".repeat(1_001);
		const exact = "e".repeat(1_000);
		const args = JSON.stringify({ path: "a.txt", content: "x".repeat(500) });
		const messages = deepFreeze([
			{ role: "system", content: over },
			{
				role: "user",
				content: [
					{ type: "text", text: over },
					{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
				],
			},
			{
				role: "assistant",
				content: over,
				refusal: over,
				tool_calls: [
					{ id: "call_write", type: "function", function: { name: "write", arguments: args } },
					{ id: "call_patch", type: "custom", custom: { name: "apply_patch", input: "p".repeat(500) } },
				],
			},
			{ role: "tool", tool_call_id: "call_write", content: over },
			{ role: "tool", tool_call_id: "call_patch", content: [{ type: "text", text: over }] },
			{ role: "user", content: exact },
			{ role: "assistant", content: [{ type: "thinking", thinking: [{ type: "text", text: over }] }] },
		]);

		const fitted = fitOpenAIRequestStrings({ messages }, LIMITS).messages;

		const strings = allStrings(fitted);
		expect(Math.max(...strings.map(text => text.length))).toBeLessThanOrEqual(1_000);
		expect(
			strings.filter(text => text.startsWith("t".repeat(800)) && text.includes("of 1001 characters left out")),
		).toHaveLength(7);
		const sentArgs = String(at(fitted, 2, "tool_calls", 0, "function", "arguments"));
		expect(sentArgs.length).toBeLessThanOrEqual(400);
		expect(JSON.parse(sentArgs).path).toBe("a.txt");
		expect(JSON.parse(sentArgs).content).toContain("at most 400 characters in the arguments of one tool call");
		const input = String(at(fitted, 2, "tool_calls", 1, "custom", "input"));
		expect(input.length).toBeLessThanOrEqual(400);
		expect(input).toContain("at most 400 characters in the input of one tool call");
		expect(fitted.map(message => at(message, "tool_call_id"))).toEqual(
			messages.map(message => at(message, "tool_call_id")),
		);
		expect(at(fitted, 1, "content", 1)).toBe(at(messages, 1, "content", 1));
		expect(fitted[5]).toBe(messages[5]);
	});

	it("returns the body itself when every string fits", () => {
		const body = {
			messages: [
				{ role: "user", content: "e".repeat(1_000) },
				{ role: "assistant", content: null, refusal: null },
			],
		};

		expect(fitOpenAIRequestStrings(body, LIMITS)).toBe(body);
	});
});
