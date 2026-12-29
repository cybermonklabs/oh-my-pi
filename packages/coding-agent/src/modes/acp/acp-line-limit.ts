/**
 * Keeps each line that `omp acp` writes within {@link ACP_LINE_BYTE_LIMIT}. The transport measures the lines and
 * asks here what to send in place of a longer one; what this module does not know how to shorten, the transport
 * refuses.
 */
import { escapeJsonLineBreakers, formatBytes, isRecord, nestsDeeperThan, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import type {
	AnyMessage,
	ContentBlock,
	RequestPermissionRequest,
	SessionNotification,
	SessionUpdate,
	TextContent,
	ToolCallContent,
	ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";

/**
 * Most bytes one line to the client may take, its newline included. ACP cannot split a message over lines, and a
 * client that bounds the line it reads closes the connection at a longer one. This holds several pictures at the
 * default resize budget (500 KiB, 682,668 bytes of base64, each).
 */
export const ACP_LINE_BYTE_LIMIT = 4 * 1024 * 1024;

/** The `_meta` key that names what was cut from a session update, or from the tool call of a permission request. */
export const WIRE_TRUNCATED_META_KEY = "omp/wireTruncated";

/** Room for what the connection puts around the params: JSON-RPC version, method, request ID and newline. */
const ENVELOPE_BYTES = 128;
/** Room for the list of cuts in `_meta`: at most {@link MAX_CUTS} for each part of a tool call, with paths of 200 characters. */
const CUT_LIST_BYTES = 192 * 1024;
/** Characters kept of a text that is cut. */
const TEXT_HEAD = 4_000;
/**
 * Most bytes a field may still take once its long strings are shortened, and most cuts named in it. A tool call has
 * four fields that are more than one string (`rawOutput`, `rawInput`, `locations`, `_meta`), and all four fit.
 */
const FIELD_BYTES = 768 * 1024;
const MAX_CUTS = 32;
/** A field nested deeper than this is dropped whole. */
const MAX_LEVELS = 100;

/** The parts of an update that are cut first, in this order: an editor shows them least. */
const CUT_FIRST = ["rawOutput", "rawInput"];
/** What is never cut: the ID a client finds the call by, and `content`, which has its own way. */
const NOT_CUT = new Set(["toolCallId", "content"]);

/** One cut: where it was, and the size of what stood there (a string's UTF-8 bytes, else its JSON's). */
interface WireCut {
	path: string;
	bytes: number;
}

/** Whether a request with these params goes out on one line within {@link ACP_LINE_BYTE_LIMIT}. */
export function fitsAcpLine(params: object): boolean {
	return jsonByteLength(params) + ENVELOPE_BYTES <= ACP_LINE_BYTE_LIMIT;
}

/**
 * What to send in place of a message longer than {@link ACP_LINE_BYTE_LIMIT}. Long message text goes out whole, as
 * several chunks of the same message. Other updates and permission requests are cut on a copy, because they share
 * their objects with the conversation. An error keeps its code, and the texts in its data are cut. Any other message
 * is returned as it is.
 */
export function shortenAcpMessage(message: AnyMessage): AnyMessage[] {
	if ("error" in message) {
		// The data of a failed prompt holds the provider's text next to what a client decides on.
		const { data } = message.error;
		if (!isRecord(data)) return [message];
		const parts: WireCut[] = [];
		const short = Object.entries(data).map(([key, value]) => [key, shortenStrings(value, key, parts)]);
		const _meta = {
			[WIRE_TRUNCATED_META_KEY]: { limit: ACP_LINE_BYTE_LIMIT, originalBytes: jsonByteLength(data), parts },
		};
		return [{ ...message, error: { ...message.error, data: { ...Object.fromEntries(short), _meta } } }];
	}
	if (!("method" in message)) return [message];
	if (message.method === "session/update") {
		const params = message.params as SessionNotification;
		const { update } = params;
		if (isTextChunk(update)) {
			return splitTextChunk(params, update).map(piece => ({ ...message, params: { ...params, update: piece } }));
		}
		return [{ ...message, params: { ...params, update: cutToFit(update, params) } }];
	}
	if (message.method === "session/request_permission") {
		const params = message.params as RequestPermissionRequest;
		return [{ ...message, params: { ...params, toolCall: cutToFit(params.toolCall, params) } }];
	}
	return [message];
}

type TextChunk = Extract<
	SessionUpdate,
	{ sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" }
> & { content: TextContent };

function isTextChunk(update: SessionUpdate): update is TextChunk {
	return (
		(update.sessionUpdate === "agent_message_chunk" ||
			update.sessionUpdate === "agent_thought_chunk" ||
			update.sessionUpdate === "user_message_chunk") &&
		update.content.type === "text"
	);
}

function splitTextChunk(params: SessionNotification, update: TextChunk): TextChunk[] {
	const { content } = update;
	const around = jsonByteLength(params) - jsonByteLength(content.text);
	// JSON writes one UTF-16 unit in at most six bytes, and a character takes at most two units.
	const step = Math.max(2, Math.floor((ACP_LINE_BYTE_LIMIT - ENVELOPE_BYTES - around) / 6));
	const pieces: TextChunk[] = [];
	for (let from = 0; from < content.text.length;) {
		const text = headOf(content.text.slice(from, from + step + 1), step);
		pieces.push({ ...update, content: { ...content, text } });
		from += text.length;
	}
	return pieces;
}

/**
 * A copy of `original`, a part of `params`, cut until the line fits, with the cuts named in its `_meta`. Every field
 * can be cut, so that no tool call is lost for one that is too long. `content` goes last: it is what an editor
 * shows, and what a user reads before approving a call.
 */
function cutToFit<T extends SessionUpdate | ToolCallUpdate>(original: T, params: object): T {
	const cuts: WireCut[] = [];
	const cut: Record<string, unknown> = { ...original };
	let over = jsonByteLength(params) + ENVELOPE_BYTES + CUT_LIST_BYTES - ACP_LINE_BYTE_LIMIT;
	for (const field of new Set([...CUT_FIRST, ...Object.keys(original)])) {
		if (over <= 0) break;
		const value = cut[field];
		if (value === undefined || value === null || NOT_CUT.has(field)) continue;
		cut[field] = cutField(value, field, cuts);
		over -= jsonByteLength(value) - jsonByteLength(cut[field]);
	}
	if (over > 0 && cut.content) cut.content = cutContent(cut.content as ToolCallContent[] | ContentBlock, over, cuts);
	const mark = { limit: ACP_LINE_BYTE_LIMIT, originalBytes: jsonByteLength(original), parts: cuts };
	cut._meta = { ...(cut as T)._meta, [WIRE_TRUNCATED_META_KEY]: mark };
	return cut as T;
}

/** `value` with its long strings shortened, or without its content when that leaves too much of it. */
function cutField(value: unknown, field: string, cuts: WireCut[]): unknown {
	if (!nestsDeeperThan(value, MAX_LEVELS)) {
		const fieldCuts: WireCut[] = [];
		const shortened = shortenStrings(JSON.parse(JSON.stringify(value)), field, fieldCuts);
		if (fieldCuts.length <= MAX_CUTS && jsonByteLength(shortened) <= FIELD_BYTES) {
			cuts.push(...fieldCuts);
			return shortened;
		}
	}
	cuts.push({ path: field, bytes: jsonByteLength(value) });
	// ACP requires the lists of the updates that carry one; the raw values are optional.
	return Array.isArray(value) ? [] : undefined;
}

function shortenStrings(value: unknown, path: string, cuts: WireCut[]): unknown {
	if (typeof value === "string") {
		if (value.length <= TEXT_HEAD) return value;
		// A path can hold a long key of the tool's.
		cuts.push({ path: headOf(path, 200), bytes: Buffer.byteLength(value) });
		return headOf(value, TEXT_HEAD);
	}
	if (Array.isArray(value)) return value.map((item, index) => shortenStrings(item, `${path}[${index}]`, cuts));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => {
			const short = shortenStrings(item, `${path}.${key}`, cuts);
			// The first part of a picture or of a file is not one.
			const binary = key === "blob" || (key === "data" && "mimeType" in value);
			return [key, binary && short !== item ? "" : short];
		}),
	);
}

/**
 * The content of a tool call with its long texts shortened and then its largest blocks left out, each with a text
 * in its place that says so, until `over` bytes are gone; or the text in place of the one block of a message.
 */
function cutContent(
	content: ToolCallContent[] | ContentBlock,
	over: number,
	cuts: WireCut[],
): ToolCallContent[] | ContentBlock {
	const bytes = jsonByteLength(content);
	if (!Array.isArray(content)) {
		cuts.push({ path: "content", bytes });
		return leftOut(content.type, bytes);
	}
	const blockCuts: WireCut[] = [];
	const blocks = content.map((block, index): ToolCallContent => {
		if (block.type !== "content" || block.content.type !== "text") return block;
		const { text } = block.content;
		if (text.length <= TEXT_HEAD) return block;
		blockCuts.push({ path: `content[${index}].content.text`, bytes: Buffer.byteLength(text) });
		const short = { ...block, content: { ...block.content, text: `${headOf(text, TEXT_HEAD - 1)}…` } };
		over -= jsonByteLength(block) - jsonByteLength(short);
		return short;
	});
	const largestFirst = blocks
		.map((block, index) => ({ block, index, bytes: jsonByteLength(block) }))
		.sort((a, b) => b.bytes - a.bytes);
	for (const { block, index, bytes } of largestFirst) {
		if (over <= 0 || blockCuts.length > MAX_CUTS) break;
		blockCuts.push({ path: `content[${index}]`, bytes });
		const note: ToolCallContent = {
			type: "content",
			content: leftOut(block.type === "content" ? block.content.type : block.type, bytes),
		};
		over -= bytes - jsonByteLength(note);
		blocks[index] = note;
	}
	if (over <= 0 && blockCuts.length <= MAX_CUTS) {
		cuts.push(...blockCuts);
		return blocks;
	}
	cuts.push({ path: "content", bytes });
	return [{ type: "content", content: leftOut(`${content.length} parts`, bytes) }];
}

function leftOut(what: string, bytes: number): TextContent {
	return { type: "text", text: `[${what} left out: ${formatBytes(bytes)}]` };
}

/** The first `length` UTF-16 units of `text`, one fewer where that would split a character in two. */
function headOf(text: string, length: number): string {
	const splits = text.length > length && (text.charCodeAt(length - 1) & 0xfc00) === 0xd800;
	return text.slice(0, splits ? length - 1 : length);
}

/** Bytes `value` takes in a line, written as the transport writes it. */
function jsonByteLength(value: unknown): number {
	return Buffer.byteLength(escapeJsonLineBreakers(stringifyDeepJson(value, { probeDepth: true }) ?? ""));
}
