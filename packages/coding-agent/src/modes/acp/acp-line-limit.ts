import type {
	AnyMessage,
	RequestPermissionRequest,
	SessionNotification,
	SessionUpdate,
	Stream,
	ToolCallContent,
	ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import { stringifyJsonLine } from "@oh-my-pi/pi-utils/json";

/**
 * Most bytes of one line from `omp acp` to the client. ACP sends each JSON-RPC message on one line, and a client
 * can stop at a long one: the Go ACP SDK reads at most 10 MiB. This holds several pictures at the default resize
 * budget (500 KiB, 682,668 bytes of base64, each).
 */
export const ACP_LINE_BYTE_LIMIT = 4 * 1024 * 1024;

/** The `_meta` key that names what was cut from an update, or from the tool call of a permission request. */
export const WIRE_TRUNCATED_META_KEY = "omp/wireTruncated";

/** What {@link WIRE_TRUNCATED_META_KEY} holds. */
export interface WireTruncation {
	/** {@link ACP_LINE_BYTE_LIMIT}. */
	limit: number;
	/** JSON bytes of the update or tool call before the cut. */
	originalBytes: number;
	/** Each cut, in the order it was made. */
	parts: WireCut[];
}

/** One cut: where it was, and the size of what stood there (a string's UTF-8 bytes, else its JSON's). */
export interface WireCut {
	path: string;
	bytes: number;
}

/** A string longer than this is shortened to its first characters. */
const CUT_TEXT_LENGTH = 4_000;
/** A field still longer than this once its long strings are shortened is left out. */
const CUT_FIELD_BYTES = 1024 * 1024;
/** A field with more long strings than this is left out. */
const CUT_FIELD_PARTS = 32;
/** The fields cut before `content`, in this order. */
const CUT_FIELDS = ["rawOutput", "rawInput", "title", "locations", "entries", "availableCommands", "configOptions"];

/** `transport` with each line to the client within {@link ACP_LINE_BYTE_LIMIT}; see {@link boundAcpMessage}. */
export function boundAcpTransport(transport: Stream): Stream {
	const writable = new WritableStream<AnyMessage>({
		async write(message) {
			const writer = transport.writable.getWriter();
			try {
				for (const piece of boundAcpMessage(message)) await writer.write(piece);
			} finally {
				writer.releaseLock();
			}
		},
		async close() {
			await transport.writable.close();
		},
		async abort(reason) {
			await transport.writable.abort(reason);
		},
	});
	return { writable, readable: transport.readable };
}

/**
 * The messages that carry `message` to the client in lines within {@link ACP_LINE_BYTE_LIMIT}. Only a
 * `session/update` or `session/request_permission` that is longer changes: long message text goes out whole,
 * in several chunks of the same message; anything else is cut on a copy, `rawOutput` and `rawInput` first and
 * `content` last, with the cuts named in `_meta["omp/wireTruncated"]`. The session and the model keep it all.
 */
export function boundAcpMessage(message: AnyMessage): AnyMessage[] {
	if (!("method" in message)) return [message];
	if (message.method !== "session/update" && message.method !== "session/request_permission") return [message];
	// The line ends with a newline.
	const bytes = jsonBytes(message) + 1;
	if (bytes <= ACP_LINE_BYTE_LIMIT) return [message];
	if (message.method === "session/request_permission") {
		// The method names the type of the params.
		const params = message.params as RequestPermissionRequest;
		const room = ACP_LINE_BYTE_LIMIT - (bytes - jsonBytes(params.toolCall));
		return [{ ...message, params: { ...params, toolCall: cutToFit(params.toolCall, room) } }];
	}
	// The method names the type of the params.
	const params = message.params as SessionNotification;
	const { update } = params;
	if (
		(update.sessionUpdate === "agent_message_chunk" ||
			update.sessionUpdate === "agent_thought_chunk" ||
			update.sessionUpdate === "user_message_chunk") &&
		update.content.type === "text"
	) {
		const { content } = update;
		// JSON writes one UTF-16 unit in at most six bytes; the quotes of the text take two.
		const step = Math.floor((ACP_LINE_BYTE_LIMIT - (bytes - jsonBytes(content.text)) - 2) / 6);
		// One unit cannot hold a pair of surrogates: then the other fields are too long, and are cut below.
		if (step >= 2) {
			const pieces: AnyMessage[] = [];
			for (let rest = content.text; rest.length > 0;) {
				const text = headOf(rest, step);
				pieces.push({ ...message, params: { ...params, update: { ...update, content: { ...content, text } } } });
				rest = rest.slice(text.length);
			}
			return pieces;
		}
	}
	const room = ACP_LINE_BYTE_LIMIT - (bytes - jsonBytes(update));
	return [{ ...message, params: { ...params, update: cutToFit(update, room) } }];
}

/**
 * A copy of `original` cut until its JSON takes at most `room` bytes, with the cuts named in its `_meta`. The
 * copy is deep: the update shares its objects with the session. `content` goes last, because it is what a
 * client shows, and what a user reads before approving a call.
 */
function cutToFit<T extends SessionUpdate | ToolCallUpdate>(original: T, room: number): T {
	const originalBytes = jsonBytes(original);
	const cut: Record<string, unknown> = JSON.parse(JSON.stringify(original));
	const parts: WireCut[] = [];
	const truncation: WireTruncation = { limit: ACP_LINE_BYTE_LIMIT, originalBytes, parts };
	cut._meta = { ...original._meta, [WIRE_TRUNCATED_META_KEY]: truncation };
	const tooLong = () => jsonBytes(cut) > room;
	for (const field of CUT_FIELDS) {
		if (tooLong()) cutField(cut, field, parts);
	}
	if (tooLong()) cutContent(cut, parts, tooLong);
	return cut as T;
}

/** Shortens the long strings of `update[field]`, or leaves the field out when too much of it is left. */
function cutField(update: Record<string, unknown>, field: string, parts: WireCut[]): void {
	const value = update[field];
	if (value === undefined) return;
	const cuts: WireCut[] = [];
	const shortened = shortenStrings(value, field, cuts);
	if (cuts.length > 0 && cuts.length <= CUT_FIELD_PARTS && jsonBytes(shortened) <= CUT_FIELD_BYTES) {
		update[field] = shortened;
		parts.push(...cuts);
		return;
	}
	parts.push({ path: field, bytes: jsonBytes(value) });
	// ACP requires the lists of the updates that hold one; the other fields are optional.
	if (Array.isArray(value)) update[field] = [];
	else delete update[field];
}

function shortenStrings(value: unknown, path: string, cuts: WireCut[]): unknown {
	if (typeof value === "string") {
		if (value.length <= CUT_TEXT_LENGTH) return value;
		cuts.push({ path, bytes: Buffer.byteLength(value) });
		return headOf(value, CUT_TEXT_LENGTH);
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

/** Shortens the long texts of a tool call's content, then leaves out its largest blocks until the line fits. */
function cutContent(update: Record<string, unknown>, parts: WireCut[], tooLong: () => boolean): void {
	const { content } = update;
	if (content === undefined) return;
	if (!Array.isArray(content)) {
		// A message chunk must have content, and part of a picture is not one.
		parts.push({ path: "content", bytes: jsonBytes(content) });
		update.content = { type: "text", text: "" };
		return;
	}
	const blocks = content.map((block: ToolCallContent, index): ToolCallContent => {
		if (block.type !== "content" || block.content.type !== "text") return block;
		const { text } = block.content;
		if (text.length <= CUT_TEXT_LENGTH) return block;
		parts.push({ path: `content[${index}].content.text`, bytes: Buffer.byteLength(text) });
		return { ...block, content: { ...block.content, text: headOf(text, CUT_TEXT_LENGTH) } };
	});
	update.content = blocks;
	const largestFirst = blocks
		.map((block, index) => ({ index, bytes: jsonBytes(block) }))
		.sort((left, right) => right.bytes - left.bytes);
	const dropped = new Set<number>();
	for (const { index, bytes } of largestFirst) {
		if (!tooLong()) return;
		dropped.add(index);
		parts.push({ path: `content[${index}]`, bytes });
		update.content = blocks.filter((_, position) => !dropped.has(position));
	}
}

/** The first `length` UTF-16 units of `text`, one fewer where that would split a character in two. */
function headOf(text: string, length: number): string {
	const splits = text.length > length && (text.charCodeAt(length - 1) & 0xfc00) === 0xd800;
	return text.slice(0, splits ? length - 1 : length);
}

/** Bytes of `value` as the transport writes it. */
function jsonBytes(value: unknown): number {
	return Buffer.byteLength(stringifyJsonLine(value));
}
