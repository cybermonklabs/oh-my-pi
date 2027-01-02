import { isRecord } from "@oh-my-pi/pi-utils";
import { isEncryptedReasoningTrace } from "./reasoning-source";
import {
	codePointCount,
	compactJsonWhitespaceOutsideStrings,
	REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH,
} from "./tool-call-arguments";

/**
 * Longest strings a request may carry, in code points. One longer string fails the whole request with
 * `string_above_max_length`, so a session whose history holds one can never continue.
 */
export interface OpenAIStringLimits {
	/**
	 * Every string `text` does not name, wherever it is: tool call arguments and input, instructions, tool
	 * declarations, metadata, search queries, URLs, file names, MCP, computer and code interpreter strings.
	 */
	readonly string: number;
	/**
	 * Strings at these replay positions only: message text and refusals (also the text of a Chat Completions
	 * thinking part, of a Responses agent message, and in a `scoped_content` part), Responses reasoning and summary
	 * text, function, custom tool and Chat Completions tool results, shell call stdout and stderr, patches and patch
	 * output.
	 * The same keys anywhere else, such as in a tool's parameter schema, have the `string` limit.
	 */
	readonly text: number;
}

/**
 * The limits OpenAI's Responses API enforces. It counts code points, not UTF-16 units. Chat Completions through a
 * gateway that serves it from the Responses API has the same limits.
 */
export const OPENAI_STRING_LIMITS: OpenAIStringLimits = {
	string: REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH,
	text: 10_485_760,
};

/** No limits: every string goes out as it is. */
export const NO_STRING_LIMITS: OpenAIStringLimits = {
	string: Number.POSITIVE_INFINITY,
	text: Number.POSITIVE_INFINITY,
};

/** How the route that built a request encodes what it replays. */
export interface OpenAIReplayEncoding {
	/**
	 * The route replays encrypted reasoning traces on a Chat Completions reasoning field (`encryptedReasoningTrace`
	 * compat). Only then does a trace-shaped string there go out whole; on other routes it is reasoning text.
	 */
	readonly encryptedReasoningTraces?: boolean;
}

/** Limits of one fit, with the encoding of the route that built the request. */
interface FitLimits extends OpenAIStringLimits {
	readonly encryptedReasoningTraces: boolean;
}

/** Option of the OpenAI request builders. */
export interface OpenAIStringLimitsOptions {
	/**
	 * Longest strings the request may carry; a string over its limit goes out shortened, and stored history keeps
	 * it whole. Defaults to {@link OPENAI_STRING_LIMITS}; {@link NO_STRING_LIMITS} sends every string as it is.
	 * Each limit must be a whole number of at least 256. The builder fits the request it builds: a payload that
	 * `onPayload` returns is not fitted again, so keeping its strings within the limits is the caller's job.
	 */
	stringLimits?: OpenAIStringLimits;
}

/**
 * Shortest limit. From 256 code points on, every shortened string keeps a head and the whole note, and the short
 * strings a request needs whole (roles, item types, tool names) are never cut.
 */
const MIN_STRING_LIMIT = 256;
const ARGUMENTS_SCOPE = "the arguments of one tool call";
const INPUT_SCOPE = "the input of one tool call";
const STRING_SCOPE = "one string";
/** Key of the object sent for JSON that cannot be shortened in its string values; it holds the head of the text. */
const TRUNCATED_JSON_KEY = "__truncatedJson";

/**
 * Returns the finished request `body` with each string over its limit in `limits` shortened, so the provider
 * accepts it. `body` is a Responses, Chat Completions or remote compaction request, or the input items of a steering
 * request. Every string in the body is checked, and how it is fitted comes from its position, read from the root
 * down, never from its key alone or what it holds: strings at the replay positions {@link OpenAIStringLimits.text}
 * names have the `text` limit, and every other string has the `string` limit.
 *
 * A cut would corrupt opaque state, signed text and inline media, so these go out whole at their replay positions,
 * and only there:
 * - the ids of an input item (`id` and `*_id`), of a Chat Completions tool call and its result, the
 *   `previous_response_id`, and the `file_id` of a Responses image or file part or a Chat Completions file part;
 * - the encrypted content of reasoning and compaction items and of a Responses `encrypted_content` part, the
 *   signature of a reasoning item and its summary and reasoning text (OpenRouter replays the upstream reasoning from
 *   the signature, which covers the text), and image generation results;
 * - a `data:` URL as the URL of a Responses image or audio part, of a computer screenshot, of a frame or the
 *   soundtrack of a video read output (`output.frames[].image_url`, `output.audio.audio_url`), or of a Chat
 *   Completions image or video part; the data of a file part and of a Chat Completions audio part (a Responses
 *   input part may also be an input item of its own, and a `scoped_content` part holds parts of its own);
 * - in a Chat Completions assistant message: Copilot's `reasoning_opaque` and the `reasoning_text` beside it, an
 *   encrypted reasoning trace on a reasoning field (`reasoning_content`, `reasoning`, `reasoning_text`), the Gemini
 *   signatures (`thought_signature`, `thinking_signature`, `reasoning_signature`), the ids, data and signatures of
 *   its reasoning details and its thinking blocks and the text of a signed one, and the thought signature of each
 *   tool call (in its `function`, or in `extra_content.google` or `extra_content.vertex`).
 *
 * OpenAI decodes inline media whole and sets it no such limit. The same keys anywhere else, such as in a tool's
 * parameter schema or in client metadata, hold strings like any other.
 *
 * A shortened string keeps its head and ends with a note that says how long it was and why the rest is left out.
 * Tool call arguments, and tool output that parses as JSON (also a text part of tool output), stay valid JSON. A
 * shortened assistant text keeps only the citations inside the head it keeps. An image, audio, video or file part
 * whose URL is over the `string` limit becomes a text part that says it was left out: the provider would fetch a
 * shortened URL and fail. A file URL is never inline media, as the provider cannot fetch a data URL there.
 *
 * `body` is not changed: a changed object or array is copied, and `body` itself is returned when no string changes.
 * With no finite limit, `body` is returned unread. Call ids and item order are kept, so each call keeps its output.
 *
 * @throws RangeError when a limit is not a whole number of at least 256.
 */
export function fitOpenAIRequestStrings<T>(body: T, limits: OpenAIStringLimits, replay: OpenAIReplayEncoding = {}): T {
	if (!isValidLimit(limits.string) || !isValidLimit(limits.text)) {
		throw new RangeError(
			`OpenAI string limits must be whole numbers of at least ${MIN_STRING_LIMIT}; got ${limits.string} and ${limits.text}`,
		);
	}
	if (limits.string === Number.POSITIVE_INFINITY && limits.text === Number.POSITIVE_INFINITY) return body;
	const fit: FitLimits = {
		string: limits.string,
		text: limits.text,
		encryptedReasoningTraces: replay.encryptedReasoningTraces === true,
	};
	if (Array.isArray(body)) return fitInputItems(body, fit) as T;
	return (isRecord(body) ? fitFields(body, REQUEST_FIELDS, fit) : body) as T;
}

function isValidLimit(limit: number): boolean {
	return limit === Number.POSITIVE_INFINITY || (Number.isInteger(limit) && limit >= MIN_STRING_LIMIT);
}

/** How a string over its limit is shortened. */
interface Rule {
	readonly limit: keyof OpenAIStringLimits;
	readonly cut: (value: string, limit: number) => string;
}

const TEXT: Rule = { limit: "text", cut: (value, limit) => shortenText(value, limit, STRING_SCOPE) };
const STRING: Rule = { limit: "string", cut: (value, limit) => shortenText(value, limit, STRING_SCOPE) };
const INPUT: Rule = { limit: "string", cut: (value, limit) => shortenText(value, limit, INPUT_SCOPE) };
const ARGUMENTS: Rule = { limit: "string", cut: shortenArguments };
// A tool result may be JSON text, such as the `{"output": …}` envelope some providers are sent.
const TOOL_OUTPUT: Rule = {
	limit: "text",
	cut: (value, limit) => shortenJsonText(value, limit) ?? shortenText(value, limit, STRING_SCOPE),
};

/** Fits the value at one position of a request. */
type Fit = (value: unknown, limits: FitLimits) => unknown;

/** How each named field of an object is fitted; every other field is {@link fitFree}. */
type Fields = Readonly<Record<string, Fit>>;

/**
 * Fits a value outside the replay positions, and everything it holds: each string has the `string` limit and is cut
 * as text, and nothing is sent whole for its key or its content.
 */
function fitFree(value: unknown, limits: FitLimits): unknown {
	if (typeof value === "string") return fitString(value, STRING, limits);
	if (Array.isArray(value)) return mapChanged(value, entry => fitFree(entry, limits));
	return isRecord(value) ? mapFields(value, field => fitFree(field, limits)) : value;
}

/** Sends a string whole: an id or opaque state. Any other value there is fitted as free. */
function keep(value: unknown, limits: FitLimits): unknown {
	return typeof value === "string" ? value : fitFree(value, limits);
}

/** Sends a `data:` URL whole: at a media URL's position it is inline media. Any other value is fitted as free. */
function inlineMedia(value: unknown, limits: FitLimits): unknown {
	return typeof value === "string" && isDataUrl(value) ? value : fitFree(value, limits);
}

/** Fits a string by `rule`; any other value there is fitted as free. */
function stringBy(rule: Rule): Fit {
	return (value, limits) => (typeof value === "string" ? fitString(value, rule, limits) : fitFree(value, limits));
}

/** Fits an object by `fields`; any other value there is fitted as free. */
function objectOf(fields: Fields): Fit {
	return (value, limits) => (isRecord(value) ? fitFields(value, fields, limits) : fitFree(value, limits));
}

/** Fits each entry of an array by `fit`; any other value there is fitted as free. */
function arrayOf(fit: Fit): Fit {
	return (value, limits) =>
		Array.isArray(value) ? mapChanged(value, entry => fit(entry, limits)) : fitFree(value, limits);
}

function fitFields(object: Record<string, unknown>, fields: Fields, limits: FitLimits): Record<string, unknown> {
	return mapFields(object, (value, key) => fieldFit(fields, key)(value, limits));
}

function fieldFit(fields: Fields, key: string): Fit {
	return Object.hasOwn(fields, key) ? (fields[key] as Fit) : fitFree;
}

function fitString(value: string, rule: Rule, limits: FitLimits): string {
	const limit = limits[rule.limit];
	// A string has at most as many code points as UTF-16 units.
	if (value.length <= limit || codePointCount(value) <= limit) return value;
	return rule.cut(value, limit);
}

const NO_FIELDS: Fields = {};
const TEXT_FIELD = stringBy(TEXT);
const ARGUMENTS_FIELD = stringBy(ARGUMENTS);
const INPUT_FIELD = stringBy(INPUT);

const TEXT_PART_TYPES: Record<string, true> = {
	input_text: true,
	output_text: true,
	summary_text: true,
	reasoning_text: true,
	text: true,
};
const TEXT_PART: Fields = { text: TEXT_FIELD };
const TOOL_TEXT_PART: Fields = { text: stringBy(TOOL_OUTPUT) };
const REFUSAL_PART: Fields = { refusal: TEXT_FIELD };

function isTextPart(part: Record<string, unknown>): boolean {
	return typeof part.type === "string" && TEXT_PART_TYPES[part.type] === true;
}

// Responses content parts, of a message or of the output of a function or custom tool call.
const RESPONSES_PARTS: Readonly<Record<string, Fields>> = {
	refusal: REFUSAL_PART,
	input_image: { image_url: inlineMedia, file_id: keep },
	input_audio: { audio_url: inlineMedia },
	input_file: { file_data: keep, file_id: keep },
	// Content the provider encrypted, which it decrypts back into the prompt.
	encrypted_content: { encrypted_content: keep },
};
// A `scoped_content` part holds text, image and file parts of its own, at the positions of the message or tool output
// it is in. The provider does not read a `scoped_content` part inside another one as one.
const SCOPED_CONTENT: Fields = { content: arrayOf((part, limits) => fitResponsesPart(part, false, limits, true)) };
const TOOL_SCOPED_CONTENT: Fields = { content: arrayOf((part, limits) => fitResponsesPart(part, true, limits, true)) };

function fitResponsesPart(part: unknown, tool: boolean, limits: FitLimits, scoped = false): unknown {
	if (!isRecord(part)) return fitFree(part, limits);
	const note = leftOutMediaNote(fetchedResponsesMedia(part), limits.string);
	if (note !== undefined) return { type: "input_text", text: note };
	const fields = isTextPart(part)
		? tool
			? TOOL_TEXT_PART
			: TEXT_PART
		: part.type === "scoped_content" && !scoped
			? tool
				? TOOL_SCOPED_CONTENT
				: SCOPED_CONTENT
			: typedFields(RESPONSES_PARTS, part);
	const next = fitFields(part, fields, limits);
	if (
		part.type === "output_text" &&
		typeof part.text === "string" &&
		typeof next.text === "string" &&
		next.text !== part.text &&
		Array.isArray(next.annotations)
	) {
		next.annotations = annotationsWithin(next.annotations, sharedHeadCodePoints(part.text, next.text));
	}
	return next;
}

/** The content of a Responses message, or (`tool`) the output of a function or custom tool call. */
function fitResponsesContent(value: unknown, tool: boolean, limits: FitLimits): unknown {
	if (typeof value === "string") return fitString(value, tool ? TOOL_OUTPUT : TEXT, limits);
	if (Array.isArray(value)) return mapChanged(value, part => fitResponsesPart(part, tool, limits));
	return fitFree(value, limits);
}

const TOOL_RESULT: Fit = (value, limits) => fitResponsesContent(value, true, limits);
const MESSAGE_ITEM: Fields = { content: (value, limits) => fitResponsesContent(value, false, limits) };
/** A text part of reasoning, or of a Mistral `thinking` part; anything else there is free. */
const TEXT_CHUNKS = arrayOf((part, limits) =>
	isRecord(part) && isTextPart(part) ? fitFields(part, TEXT_PART, limits) : fitFree(part, limits),
);
/** Signed reasoning text: the signature covers the text, so a cut one would no longer match it. */
const WHOLE_TEXT_PART: Fields = { text: keep };
const SIGNED_TEXT_CHUNKS = arrayOf((part, limits) =>
	isRecord(part) && isTextPart(part) ? fitFields(part, WHOLE_TEXT_PART, limits) : fitFree(part, limits),
);
const SCREENSHOT: Fields = { image_url: inlineMedia };

/** The fields of each input item type that has fields other than free ones, besides its ids and `arguments`. */
const INPUT_ITEMS: Readonly<Record<string, Fields>> = {
	reasoning: { encrypted_content: keep, summary: TEXT_CHUNKS, content: TEXT_CHUNKS },
	compaction: { encrypted_content: keep },
	compaction_summary: { encrypted_content: keep },
	// `{ author, recipient, content }`: its content parts are a message's.
	agent_message: MESSAGE_ITEM,
	custom_tool_call: { input: INPUT_FIELD },
	function_call_output: { output: TOOL_RESULT },
	custom_tool_call_output: { output: TOOL_RESULT },
	apply_patch_call: { operation: objectOf({ diff: TEXT_FIELD }) },
	apply_patch_call_output: { output: TEXT_FIELD },
	shell_call_output: { output: arrayOf(objectOf({ stdout: TEXT_FIELD, stderr: TEXT_FIELD })) },
	computer_call_output: {
		output: (value, limits) =>
			isRecord(value) && value.type === "computer_screenshot"
				? fitFields(value, SCREENSHOT, limits)
				: fitFree(value, limits),
	},
	image_generation_call: { result: keep },
	// `{ output: { frames: [{ timestamp_seconds, image_url }], audio: { start_seconds, audio_url } } }`
	video_read_call_output: {
		output: objectOf({
			frames: arrayOf(objectOf({ image_url: inlineMedia })),
			audio: objectOf({ audio_url: inlineMedia }),
		}),
	},
};
/**
 * A reasoning item with a `signature`: OpenRouter replays the upstream reasoning from the signature (and the item's
 * `id` and `format`), and the signature covers the reasoning text.
 */
const SIGNED_REASONING_ITEM: Fields = {
	encrypted_content: keep,
	signature: keep,
	summary: SIGNED_TEXT_CHUNKS,
	content: SIGNED_TEXT_CHUNKS,
};

/** User input parts that stored history may hold as items of their own, outside a message. */
const INPUT_PART_ITEMS: Record<string, true> = {
	input_text: true,
	input_image: true,
	input_file: true,
	input_audio: true,
};

function fitInputItems(items: unknown[], limits: FitLimits): unknown[] {
	return mapChanged(items, item => fitInputItem(item, limits));
}

/**
 * One input item. Its own ids (`id` and `*_id`, such as `call_id`) go out whole, as they pair each call with its
 * output; tool call `arguments` stay valid JSON.
 */
function fitInputItem(item: unknown, limits: FitLimits): unknown {
	if (!isRecord(item)) return fitFree(item, limits);
	// A message has a role, and `message` or no type.
	const message = typeof item.role === "string" && (item.type === undefined || item.type === "message");
	if (!message && typeof item.type === "string" && INPUT_PART_ITEMS[item.type] === true) {
		return fitResponsesPart(item, false, limits);
	}
	const fields = message
		? MESSAGE_ITEM
		: item.type === "reasoning" && isProof(item.signature)
			? SIGNED_REASONING_ITEM
			: typedFields(INPUT_ITEMS, item);
	return mapFields(item, (value, key) => {
		if (key === "id" || key.endsWith("_id")) return keep(value, limits);
		if (key === "arguments" && !message) return ARGUMENTS_FIELD(value, limits);
		return fieldFit(fields, key)(value, limits);
	});
}

/** The fields `table` has for the `type` of `object`; none when it has no entry for it. */
function typedFields(table: Readonly<Record<string, Fields>>, object: Record<string, unknown>): Fields {
	return typeof object.type === "string" && Object.hasOwn(table, object.type)
		? (table[object.type] as Fields)
		: NO_FIELDS;
}

// Chat Completions content parts, of a message or of a tool message.
const MEDIA_URL: Fields = { url: inlineMedia };
const CHAT_PARTS: Readonly<Record<string, Fields>> = {
	refusal: REFUSAL_PART,
	// The builders write an image URL as `{ url }`, and some callers as a string.
	image_url: {
		image_url: (value, limits) =>
			isRecord(value) ? fitFields(value, MEDIA_URL, limits) : inlineMedia(value, limits),
	},
	video_url: { video_url: objectOf(MEDIA_URL) },
	input_audio: { input_audio: objectOf({ data: keep }) },
	file: { file: objectOf({ file_data: keep, file_id: keep }) },
	// Mistral reads an assistant's reasoning from a leading `thinking` part of text chunks.
	thinking: { thinking: TEXT_CHUNKS },
};

function fitChatPart(part: unknown, tool: boolean, limits: FitLimits): unknown {
	if (!isRecord(part)) return fitFree(part, limits);
	const note = leftOutMediaNote(fetchedChatMedia(part), limits.string);
	if (note !== undefined) return { type: "text", text: note };
	const fields = isTextPart(part) ? (tool ? TOOL_TEXT_PART : TEXT_PART) : typedFields(CHAT_PARTS, part);
	return fitFields(part, fields, limits);
}

/** The content of a Chat Completions message, or (`tool`) of a tool message. */
function fitChatContent(value: unknown, tool: boolean, limits: FitLimits): unknown {
	if (typeof value === "string") return fitString(value, tool ? TOOL_OUTPUT : TEXT, limits);
	if (Array.isArray(value)) return mapChanged(value, part => fitChatPart(part, tool, limits));
	return fitFree(value, limits);
}

const CHAT_CONTENT: Fit = (value, limits) => fitChatContent(value, false, limits);
const GEMINI_SIGNATURE = objectOf({ thought_signature: keep });
/**
 * A reasoning field of an assistant message. On a route that encodes traces, an encrypted reasoning trace there
 * (SubQ's `rt1.…`, which the builder replays from redacted thinking) is opaque: the provider decrypts it back into
 * the prompt. Any other value there, and the same text on any other route, is free.
 */
const REASONING_FIELD: Fit = (value, limits) =>
	limits.encryptedReasoningTraces && typeof value === "string" && isEncryptedReasoningTrace(value)
		? value
		: fitFree(value, limits);
/** A reasoning detail or thinking block, fitted by `signed` when it carries a signature or encrypted data. */
/** A signature or encrypted data that proves something: a nonempty string. An empty one signs nothing. */
function isProof(value: unknown): boolean {
	return typeof value === "string" && value.length > 0;
}
function signedOrNot(signed: Fields, unsigned: Fields): Fit {
	return (value, limits) =>
		isRecord(value)
			? fitFields(value, isProof(value.signature) || isProof(value.data) ? signed : unsigned, limits)
			: fitFree(value, limits);
}
const REASONING_DETAIL: Fields = { id: keep, data: keep, signature: keep };
const THINKING_BLOCK: Fields = { data: keep, signature: keep };
const ASSISTANT_MESSAGE: Fields = {
	content: CHAT_CONTENT,
	refusal: TEXT_FIELD,
	tool_calls: arrayOf(
		objectOf({
			id: keep,
			function: objectOf({ arguments: ARGUMENTS_FIELD, thought_signature: keep }),
			extra_content: objectOf({ google: GEMINI_SIGNATURE, vertex: GEMINI_SIGNATURE }),
			custom: objectOf({ input: INPUT_FIELD }),
		}),
	),
	reasoning_content: REASONING_FIELD,
	reasoning: REASONING_FIELD,
	reasoning_text: REASONING_FIELD,
	reasoning_opaque: keep,
	thought_signature: keep,
	thinking_signature: keep,
	reasoning_signature: keep,
	// The signature of a signed reasoning detail or thinking block covers its text: a cut text would not match it.
	reasoning_details: arrayOf(signedOrNot({ ...REASONING_DETAIL, text: keep, summary: keep }, REASONING_DETAIL)),
	thinking_blocks: arrayOf(signedOrNot({ ...THINKING_BLOCK, thinking: keep }, THINKING_BLOCK)),
};
/** An assistant message with Copilot's opaque reasoning state, whose reasoning text replays with it as received. */
const OPAQUE_ASSISTANT_MESSAGE: Fields = { ...ASSISTANT_MESSAGE, reasoning_text: keep };
const CHAT_MESSAGES: Readonly<Record<string, Fields>> = {
	assistant: ASSISTANT_MESSAGE,
	tool: { content: (value, limits) => fitChatContent(value, true, limits), tool_call_id: keep },
	system: { content: CHAT_CONTENT },
	developer: { content: CHAT_CONTENT },
	user: { content: CHAT_CONTENT },
};

function fitChatMessage(message: unknown, limits: FitLimits): unknown {
	if (!isRecord(message)) return fitFree(message, limits);
	if (message.role === "assistant" && typeof message.reasoning_opaque === "string") {
		return fitFields(message, OPAQUE_ASSISTANT_MESSAGE, limits);
	}
	const fields =
		typeof message.role === "string" && Object.hasOwn(CHAT_MESSAGES, message.role)
			? (CHAT_MESSAGES[message.role] as Fields)
			: NO_FIELDS;
	return fitFields(message, fields, limits);
}

/** The root of a request: Responses `input` items, or Chat Completions `messages`. */
const REQUEST_FIELDS: Fields = {
	input: (value, limits) => (Array.isArray(value) ? fitInputItems(value, limits) : fitFree(value, limits)),
	messages: arrayOf(fitChatMessage),
	previous_response_id: keep,
};

/**
 * The URL an image, audio, video or file part has the provider fetch, what the part holds, and whether a `data:`
 * URL there is inline media.
 */
interface FetchedMedia {
	readonly url: unknown;
	readonly media: string;
	readonly inline: boolean;
}

function fetchedResponsesMedia(part: Record<string, unknown>): FetchedMedia | undefined {
	switch (part.type) {
		case "input_image":
			return { url: part.image_url, media: "An image", inline: true };
		case "input_audio":
			return { url: part.audio_url, media: "An audio clip", inline: true };
		case "input_file":
			return { url: part.file_url, media: "A file", inline: false };
		default:
			return undefined;
	}
}

function fetchedChatMedia(part: Record<string, unknown>): FetchedMedia | undefined {
	switch (part.type) {
		case "image_url":
			return {
				url: isRecord(part.image_url) ? part.image_url.url : part.image_url,
				media: "An image",
				inline: true,
			};
		case "video_url":
			return { url: isRecord(part.video_url) ? part.video_url.url : undefined, media: "A video", inline: true };
		default:
			return undefined;
	}
}

/**
 * The note sent in place of a media part whose fetched URL is over `limit`: the provider would fetch a shortened URL
 * and fail. A data URL where it is inline media goes out whole. `undefined` when the part goes out as it is.
 */
function leftOutMediaNote(fetched: FetchedMedia | undefined, limit: number): string | undefined {
	if (!fetched || typeof fetched.url !== "string" || fetched.url.length <= limit) return undefined;
	if (fetched.inline && isDataUrl(fetched.url)) return undefined;
	const length = codePointCount(fetched.url);
	if (length <= limit) return undefined;
	return `[${fetched.media} left out here: its URL holds ${length} characters, and the provider accepts at most ${limit} characters in one string]`;
}

/**
 * `data:` URL header (RFC 2397) up to the comma, in any case: an optional media type with parameters, then an
 * optional `;base64`. Media type tokens are RFC 2045 tokens; a parameter value may also be a quoted string.
 */
const DATA_URL_HEADER =
	/^data:(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?(?:;[!#$%&'*+.^_`|~0-9A-Za-z-]+=(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+|"[^"\\]*"))*(?:;base64)?,$/i;

/**
 * Whether `value` starts with a valid `data:` URL header; the scheme may be in any case. Only the header is read:
 * the provider decodes the payload whole, and one it cannot decode fails as it would uncut.
 */
function isDataUrl(value: string): boolean {
	if (value.slice(0, 5).toLowerCase() !== "data:") return false;
	const comma = value.indexOf(",");
	return comma >= 0 && DATA_URL_HEADER.test(value.slice(0, comma + 1));
}

/** `values` with `map` applied to each entry, copied only when an entry changes. */
function mapChanged(values: unknown[], map: (value: unknown) => unknown): unknown[] {
	let changed: unknown[] | undefined;
	for (let index = 0; index < values.length; index++) {
		const next = map(values[index]);
		if (Object.is(next, values[index])) continue;
		changed ??= values.slice();
		changed[index] = next;
	}
	return changed ?? values;
}

/** `object` with `map` applied to each field, copied (in the same key order) only when a field changes. */
function mapFields(
	object: Record<string, unknown>,
	map: (value: unknown, key: string) => unknown,
): Record<string, unknown> {
	let changed: Record<string, unknown> | undefined;
	for (const key of Object.keys(object)) {
		const next = map(object[key], key);
		if (Object.is(next, object[key])) continue;
		changed ??= { ...object };
		changed[key] = next;
	}
	return changed ?? object;
}

/** Citations whose positions (`start_index`, `end_index`, `index`) are all at or before `end`. */
function annotationsWithin(annotations: unknown[], end: number): unknown[] {
	const within = annotations.filter(
		annotation =>
			!isRecord(annotation) ||
			[annotation.start_index, annotation.end_index, annotation.index].every(
				position => typeof position !== "number" || position <= end,
			),
	);
	return within.length === annotations.length ? annotations : within;
}

/** Code points of the head `original` and its shortened form `sent` share. */
function sharedHeadCodePoints(original: string, sent: string): number {
	const max = Math.min(original.length, sent.length);
	let end = 0;
	while (end < max && original.charCodeAt(end) === sent.charCodeAt(end)) end++;
	return codePointCount(original, 0, end);
}

/**
 * The head of `value`, which is over `limit`, and a note that says how much of it was left out and why. Every limit
 * is at least 256, which leaves room for the note.
 */
function shortenText(value: string, limit: number, scope: string): string {
	const total = codePointCount(value);
	// The note's count of left-out code points is at most the whole length, so this note is never shorter.
	const kept = limit - leftOutNote(total, total, limit, scope).length;
	return value.slice(0, codePointEnd(value, 0, kept)) + leftOutNote(total - kept, total, limit, scope);
}

/** The note is ASCII but for `…`, so its length in UTF-16 units is also its length in code points. */
function leftOutNote(leftOut: number, total: number, limit: number, scope: string): string {
	return `… [${leftOut} of ${total} characters left out here: the provider accepts at most ${limit} characters in ${scope}]`;
}

function shortenArguments(value: string, limit: number): string {
	let json: string;
	try {
		JSON.parse(value);
		json = compactJsonWhitespaceOutsideStrings(value);
	} catch {
		return wrapJsonHead(value, limit, ARGUMENTS_SCOPE);
	}
	if (codePointCount(json) <= limit) return json;
	return shortenJsonStringValues(json, limit, ARGUMENTS_SCOPE) ?? wrapJsonHead(json, limit, ARGUMENTS_SCOPE);
}

/**
 * Text that parses as JSON, shortened as arguments are so it stays valid JSON; `undefined` for other text. JSON
 * whose length is not in its string values (long keys or numbers) goes out wrapped, as arguments that do not parse.
 */
function shortenJsonText(value: string, limit: number): string | undefined {
	try {
		JSON.parse(value);
	} catch {
		return undefined;
	}
	const json = compactJsonWhitespaceOutsideStrings(value);
	if (codePointCount(json) <= limit) return json;
	return shortenJsonStringValues(json, limit, STRING_SCOPE) ?? wrapJsonHead(json, limit, STRING_SCOPE);
}

/**
 * Shortens the longest string values of valid, compact `json` in place until it fits `limit`, longest first, so
 * every key, number and shorter string stays as written. Lengths are code points of the text as written, escapes
 * included. Returns `undefined` when its string values cannot give up enough (the length is in keys, numbers or
 * short strings).
 */
function shortenJsonStringValues(json: string, limit: number, scope: string): string | undefined {
	let excess = codePointCount(json) - limit;
	const values = stringValueSpans(json)
		.map(span => ({ ...span, length: codePointCount(json, span.start, span.end) }))
		.sort((a, b) => b.length - a.length);
	const cuts: Array<{ start: number; end: number; text: string }> = [];
	for (const { start, end, length } of values) {
		if (excess <= 0) break;
		const longestNote = leftOutNote(length, length, limit, scope).length;
		if (length <= longestNote) break;
		const target = codePointEnd(json, start, Math.max(0, length - excess - longestNote));
		const keepEnd = wholeCharactersEnd(json, start, target);
		const kept = codePointCount(json, start, keepEnd);
		const note = leftOutNote(length - kept, length, limit, scope);
		cuts.push({ start, end, text: json.slice(start, keepEnd) + note });
		excess -= length - kept - note.length;
	}
	if (excess > 0) return undefined;
	cuts.sort((a, b) => a.start - b.start);
	let result = "";
	let position = 0;
	for (const cut of cuts) {
		result += json.slice(position, cut.start) + cut.text;
		position = cut.end;
	}
	return result + json.slice(position);
}

/**
 * Contents of the string values of valid, compact `json`, from after the opening quote to the closing quote. Keys
 * are left out: without whitespace, a key's closing quote is followed by its colon.
 */
function stringValueSpans(json: string): Array<{ start: number; end: number }> {
	const spans: Array<{ start: number; end: number }> = [];
	for (let index = 0; index < json.length; index++) {
		if (json.charCodeAt(index) !== QUOTE) continue;
		const start = index + 1;
		let end = start;
		while (json.charCodeAt(end) !== QUOTE) end += json.charCodeAt(end) === BACKSLASH ? 2 : 1;
		if (json.charCodeAt(end + 1) !== COLON) spans.push({ start, end });
		index = end;
	}
	return spans;
}

/**
 * The last position at or before `target` where the JSON string contents starting at `start` end on a whole escape
 * sequence and a whole character: never after a lone `\`, inside `\uXXXX`, or between the two halves of a surrogate
 * pair, each half written raw or as an escape.
 */
function wholeCharactersEnd(json: string, start: number, target: number): number {
	let position = start;
	while (position < target) {
		const first = escapedUnitAt(json, position);
		let width = first.width;
		if (isHighSurrogate(first.code)) {
			const second = escapedUnitAt(json, position + width);
			if (isLowSurrogate(second.code)) width += second.width;
		}
		if (position + width > target) break;
		position += width;
	}
	return position;
}

/** The UTF-16 unit that JSON string contents hold at `position`, and how many units of text write it. */
function escapedUnitAt(json: string, position: number): { code: number; width: number } {
	const code = json.charCodeAt(position);
	if (code !== BACKSLASH) return { code, width: 1 };
	if (json.charCodeAt(position + 1) !== LOWER_U) return { code: json.charCodeAt(position + 1), width: 2 };
	return { code: Number.parseInt(json.slice(position + 2, position + 6), 16), width: 6 };
}

/**
 * Arguments that do not parse, and JSON whose length is not in string values, go out as an object whose one string
 * value holds the head of their text and the note. The head is as long as its JSON escapes allow, and ends on a
 * whole escape sequence and character of the text. Every limit is at least 256, which leaves room for the object
 * and the note.
 */
function wrapJsonHead(text: string, limit: number, scope: string): string {
	const total = codePointCount(text);
	// The note needs no escapes, and the longest one counts every code point as left out.
	const longestNote = leftOutNote(total, total, limit, scope).length;
	let budget = limit - JSON.stringify({ [TRUNCATED_JSON_KEY]: "" }).length - longestNote;
	let keep = 0;
	while (keep < text.length) {
		const code = text.charCodeAt(keep);
		const pair = isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(keep + 1));
		// `JSON.stringify` writes a whole surrogate pair as it is: one code point.
		const width = pair ? 1 : jsonEscapedWidth(code);
		if (width > budget) break;
		budget -= width;
		keep += pair ? 2 : 1;
	}
	// JSON text has backslashes only in its strings' escapes, so the head can be read as string contents.
	keep = wholeCharactersEnd(text, 0, keep);
	const head = text.slice(0, keep) + leftOutNote(total - codePointCount(text, 0, keep), total, limit, scope);
	return JSON.stringify({ [TRUNCATED_JSON_KEY]: head });
}

/** Length of one UTF-16 unit (not half of a surrogate pair) in the text `JSON.stringify` writes for it. */
function jsonEscapedWidth(code: number): number {
	if (code === QUOTE || code === BACKSLASH || code === 0x08 || code === 0x09 || code === 0x0a) return 2;
	if (code === 0x0c || code === 0x0d) return 2;
	// Other control characters and lone surrogates become `\uXXXX`.
	if (code < 0x20 || isHighSurrogate(code) || isLowSurrogate(code)) return 6;
	return 1;
}

/** The UTF-16 position `count` code points after `start` in `text`, never between the halves of a surrogate pair. */
function codePointEnd(text: string, start: number, count: number): number {
	let position = start;
	for (let taken = 0; taken < count && position < text.length; taken++) {
		const pair = isHighSurrogate(text.charCodeAt(position)) && isLowSurrogate(text.charCodeAt(position + 1));
		position += pair ? 2 : 1;
	}
	return position;
}

const QUOTE = 0x22;
const COLON = 0x3a;
const BACKSLASH = 0x5c;
const LOWER_U = 0x75;

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}
