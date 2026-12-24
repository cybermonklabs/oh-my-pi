import type {
	ComputerScreenshotRef,
	Context,
	DeveloperMessage,
	ImageContent,
	Message,
	Model,
	ProviderPayload,
	TextContent,
	ToolResultMessage,
	ToolResultProviderMetadata,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { reachesBudgetedHost } from "@oh-my-pi/pi-ai";
import { formatProviderImageOmission, PROVIDER_IMAGE_OMISSION_TEXT } from "@oh-my-pi/pi-ai/images/shared";
import { adoptFactoryReplay, toGeminiTools } from "@oh-my-pi/pi-ai/providers/factory-droid/gemini";
import { decodeDataUri } from "@oh-my-pi/pi-ai/providers/openai-data-uri";
import { resolveFactoryDroidPolicy } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { resolveInlineImageByteBudget, resolveRequestBodyByteLimit } from "@oh-my-pi/pi-catalog/compat/request-size";
import { isRecord, isStringList } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { capFrameDataBytes, frameDataBytesBudget, providerImageBudget } from "@oh-my-pi/snapcompact";
import { supportsRemoteImageUrls } from "../blob-broker/context-images";
import { declaredTools } from "../utils/tool-declarations";
import { imageDecodeFailureReason } from "../utils/image-input";
import { answersRequestTo } from "./cache-warmer";
import { setOwnField } from "./cold-entries";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import type { SessionReducer } from "./session-reducers";

const IMAGE_OMISSION: TextContent = {
	type: "text",
	text: PROVIDER_IMAGE_OMISSION_TEXT,
};

/** Says `count` images were dropped from a message that keeps other content. */
function omittedImages(count: number): TextContent {
	return { type: "text", text: formatProviderImageOmission(count) };
}

/**
 * Body bytes added after the clamp sees the context: injected reminders, the provider's own system prompt, and
 * request fields (model, limits, thinking, stream). Reserved before protecting images against a body limit.
 */
const REQUEST_ENVELOPE_BYTES = 64_000;

/**
 * Images the clamp below is actually able to remove, and therefore the only
 * ones worth charging against the provider budget.
 *
 * Assistant turns are excluded on purpose. An assistant `ImageContent` is a
 * model OUTPUT (the Responses image-generation tool appends one per
 * `image_generation_call`), and no serializer sends it back as an input image:
 * `convertResponsesAssistantMessage` skips every block that is not text,
 * thinking, or a tool call, and the Anthropic replay branch has no `image`
 * arm at all. So an assistant image never occupies an input-image slot, and
 * counting it inflates the drop budget until the clamp starts evicting user
 * and tool-result images the provider was perfectly happy to accept.
 *
 * A computer result on a route that sends its metadata screenshot counts as
 * that one image, whatever its content holds ({@link sentScreenshotBytes}).
 */
function countImages(context: Context, metadataWire: boolean): number {
	let count = 0;
	for (const message of context.messages) count += messageImageCount(message, metadataWire);
	return count;
}

/** The images of `message` that {@link countImages} counts. */
function messageImageCount(message: Message, metadataWire: boolean): number {
	if (message.role === "assistant") return 0;
	if (sentScreenshotBytes(message, metadataWire) !== undefined) return 1;
	if (!Array.isArray(message.content)) return 0;
	let count = 0;
	for (const part of message.content) {
		if (part.type === "image") count++;
	}
	return count;
}

/** The images the newest message that sends any sends, as {@link countImages} counts them. */
function newestMessageImageCount(context: Context, metadataWire: boolean): number {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const count = messageImageCount(context.messages[index], metadataWire);
		if (count > 0) return count;
	}
	return 0;
}

function inlineImageBytes(image: ImageContent, model: Model): number {
	// Match the reference/inline decision shared with the outbound image guard.
	if (!sendsInlineImageBytes(image, model)) return 0;
	return image.data.length; // Base64 is ASCII, so character count equals JSON byte count.
}

/**
 * Whether `model`'s request sends a computer result's `providerMetadata.screenshot` in place of its content image.
 * The Responses wire does (`appendResponsesToolResultMessages`: a `computer_call_output`, or an assistant note quoting
 * it on a model without native computer use), except Codex without native computer use, which unrolls the result to its
 * content. Every other wire sends only the content. Factory Droid sends each model over its registry wire.
 */
function sendsComputerScreenshotMetadata(model: Model): boolean {
	const api = model.api === "factory-droid-agent" ? resolveFactoryDroidPolicy(model)?.wire : model.api;
	switch (api) {
		case "openai-responses":
		case "azure-openai-responses":
			return true;
		case "openai-codex-responses":
			return model.supportsComputerUse === true;
		default:
			return false;
	}
}

/**
 * Inline bytes of a computer result's `providerMetadata.screenshot` on a route that sends it in place of the result's
 * content ({@link sendsComputerScreenshotMetadata}), or `undefined` where the route sends the content. On such a route
 * the result's content images never travel, and a `file_id` screenshot costs nothing.
 */
function sentScreenshotBytes(message: Message, metadataWire: boolean): number | undefined {
	if (!metadataWire || message.role !== "toolResult" || message.providerMetadata?.type !== "computer")
		return undefined;
	const imageUrl = message.providerMetadata.screenshot.image_url;
	return imageUrl?.slice(0, 5).toLowerCase() === "data:" ? imageUrl.length : 0;
}

/** Inline image bytes a user, developer or tool-result message puts on the wire. */
function sentImageBytes(message: Message, model: Model, metadataWire: boolean): number {
	const screenshot = sentScreenshotBytes(message, metadataWire);
	if (screenshot !== undefined) return screenshot;
	if (!Array.isArray(message.content)) return 0;
	let bytes = 0;
	for (const part of message.content) {
		if (part.type === "image") bytes += inlineImageBytes(part, model);
	}
	return bytes;
}

/** The count clamp's walk over the images it drops ({@link dropImagesAt}). */
interface CountDrops {
	/** Positions, in {@link countImages}' order and ascending, of the images it drops. */
	readonly positions: readonly number[];
	/** How many of `positions` the clamp has passed. */
	passed: number;
	/** Position, in {@link countImages}' order, of the next image the clamp meets. */
	position: number;
}

interface ImageBudgetState {
	/** The images the count clamp drops; unset for the byte clamp, which drops none by position. */
	countDrops?: CountDrops;
	inlineBytes: number;
	byteBudget: number;
	model: Model;
	/** {@link sendsComputerScreenshotMetadata} for `model`. */
	metadataWire: boolean;
	/** Messages whose images the byte clamp must not evict. Never set with `countDrops`: their images keep no position. */
	kept?: ReadonlySet<Message>;
	/** Where set, accrues the text bytes evicted computer screenshots send instead ({@link clampToolResultMessage}). */
	fallbackTextBytes?: number;
}

function needsImageDrop(state: ImageBudgetState): boolean {
	const drops = state.countDrops;
	return (drops !== undefined && drops.passed < drops.positions.length) || state.inlineBytes > state.byteBudget;
}

/** Whether the count clamp drops the image the clamp meets now; moves past it. */
function takesCountDrop(state: ImageBudgetState): boolean {
	const drops = state.countDrops;
	if (!drops) return false;
	const position = drops.position++;
	if (drops.positions[drops.passed] !== position) return false;
	drops.passed++;
	return true;
}

function clampContent(
	content: readonly (TextContent | ImageContent)[],
	state: ImageBudgetState,
): (TextContent | ImageContent)[] | undefined {
	let clamped: (TextContent | ImageContent)[] | undefined;
	let dropped = 0;
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (part.type === "image" && needsImageDrop(state)) {
			const countDrop = takesCountDrop(state);
			const bytes = state.byteBudget === Number.POSITIVE_INFINITY ? 0 : inlineImageBytes(part, state.model);
			if (countDrop || (state.inlineBytes > state.byteBudget && bytes > 0)) {
				clamped ??= content.slice(0, index);
				state.inlineBytes -= bytes;
				dropped++;
				continue;
			}
		}
		clamped?.push(part);
	}
	if (!clamped) return undefined;
	// An image-only message would otherwise go out empty; converters skip
	// zero-block messages, silently losing the turn (e.g. an oversized pasted image).
	if (clamped.length === 0) return [IMAGE_OMISSION];
	// Kept text must not read as the whole result: say images were there.
	clamped.push(omittedImages(dropped));
	return clamped;
}

function clampUserMessage(message: UserMessage, state: ImageBudgetState): UserMessage {
	if (!Array.isArray(message.content) || !needsImageDrop(state)) return message;
	const content = clampContent(message.content, state);
	return content ? { ...message, content, providerPayload: undefined } : message;
}

function clampDeveloperMessage(message: DeveloperMessage, state: ImageBudgetState): DeveloperMessage {
	if (!Array.isArray(message.content) || !needsImageDrop(state)) return message;
	const content = clampContent(message.content, state);
	return content ? { ...message, content, providerPayload: undefined } : message;
}

/**
 * Most characters of an evicted computer result's text a metadata-screenshot route sends: without its screenshot the
 * Responses wire folds the result into a note truncated to this length (`appendResponsesToolResultMessages`,
 * `repairOrphanResponsesToolOutputs` in openai-shared.ts).
 */
const COMPUTER_FALLBACK_TEXT_CHARS = 16_000;

/**
 * Where the route sends a computer result's metadata screenshot, the result is that one image, never its content:
 * evicting it drops the metadata (and the unsent content images), and the result goes out as its remaining text led by
 * the omission note, as for an unreadable screenshot in {@link dropUnreadableContextImages}; the bytes of that newly
 * sent text accrue to `state.fallbackTextBytes`. Elsewhere the content is what is sent and clamped, and the unsent
 * metadata stays.
 */
function clampToolResultMessage(message: ToolResultMessage, state: ImageBudgetState): ToolResultMessage {
	if (!needsImageDrop(state)) return message;
	const screenshot = sentScreenshotBytes(message, state.metadataWire);
	if (screenshot === undefined) {
		const content = clampContent(message.content, state);
		return content ? { ...message, content } : message;
	}
	const countDrop = takesCountDrop(state);
	const bytes = state.byteBudget === Number.POSITIVE_INFINITY ? 0 : screenshot;
	if (!countDrop && !(state.inlineBytes > state.byteBudget && bytes > 0)) return message;
	state.inlineBytes -= bytes;
	const text = message.content.filter(part => part.type === "text");
	// The note leads: the route sends this text truncated from the end.
	const content = text.length > 0 ? [omittedImages(1), ...text] : [IMAGE_OMISSION];
	if (state.fallbackTextBytes !== undefined) {
		const sent = content
			.map(part => part.text)
			.join("\n")
			.slice(0, COMPUTER_FALLBACK_TEXT_CHARS);
		// The note's prefix, call id and truncation marker.
		state.fallbackTextBytes += Buffer.byteLength(JSON.stringify(sent)) + 256;
	}
	return { ...message, content, providerMetadata: undefined };
}

function clampImages(context: Context, state: ImageBudgetState): Context {
	const messages = context.messages.map(message => {
		if (state.kept?.has(message)) return message;
		switch (message.role) {
			case "user":
				return clampUserMessage(message, state);
			case "developer":
				return clampDeveloperMessage(message, state);
			case "toolResult":
				return clampToolResultMessage(message, state);
			case "assistant":
				return message;
		}
		return message;
	});
	return { ...context, messages };
}

/** `context` without the images at `positions` ({@link CountDrops.positions}). */
function dropImagesAt(context: Context, model: Model, metadataWire: boolean, positions: readonly number[]): Context {
	if (positions.length === 0) return context;
	return clampImages(context, {
		countDrops: { positions, passed: 0, position: 0 },
		inlineBytes: 0,
		byteBudget: Number.POSITIVE_INFINITY,
		model,
		metadataWire,
	});
}

/**
 * Drops just enough of the oldest transient image blocks for outgoing vision requests to fit the active provider's
 * image cap. A conversation's transform drops through {@link ProviderImageClamp}, which keeps the same drops from one
 * request to the next.
 *
 * {@link countImages} counts exactly the roles {@link clampImages} can drop, so the
 * budget is always fully spendable and the clamp never evicts an input image
 * on behalf of a model output.
 */
export function clampProviderContextImages(context: Context, model: Model): Context {
	if (!model.input.includes("image")) return context;
	const metadataWire = sendsComputerScreenshotMetadata(model);
	const excess = countImages(context, metadataWire) - providerImageBudget(model);
	if (excess <= 0) return context;
	return dropImagesAt(
		context,
		model,
		metadataWire,
		Array.from({ length: excess }, (_, position) => position),
	);
}

/**
 * The hash {@link imageKeys} names each image by, by the object that carries the image's bytes: an image block, or a
 * computer screenshot reference. An entry holds while its object carries the same `data` (the block's bytes, the
 * reference's URL or file id): a conversation's requests send the same image objects again, and an object whose
 * bytes are replaced in place is hashed again.
 */
const imageHashes = new WeakMap<
	ImageContent | ComputerScreenshotRef,
	{ data: string | undefined; hash: number | bigint }
>();

/** `Bun.hash` of an image block's bytes, or of a screenshot reference's JSON, remembered in {@link imageHashes}. */
function imageHash(image: ImageContent | ComputerScreenshotRef): number | bigint {
	const data = image.type === "image" ? image.data : (image.image_url ?? image.file_id);
	const memo = imageHashes.get(image);
	if (memo !== undefined && memo.data === data) return memo.hash;
	const hash = Bun.hash(image.type === "image" ? image.data : JSON.stringify(image));
	imageHashes.set(image, { data, hash });
	return hash;
}

/**
 * The turn `message` is: its role and timestamp, and a tool result's call id (the results of one parallel batch can
 * finish in the same millisecond), which every copy of a stored turn keeps (a context hook can re-stamp only a turn it
 * builds itself), and which a prune that blanks its content leaves in place.
 */
function turnOf(message: Message): string {
	return message.role === "toolResult"
		? `${message.role}:${message.timestamp}:${message.toolCallId}`
		: `${message.role}:${message.timestamp}`;
}

/**
 * Names each image a request sends, in {@link countImages}' order, by the turn that carries it ({@link turnOf}) and
 * its bytes: equal for every request that continues the conversation, a side request's copy of it, or a branch of
 * it, and different once a compaction summarized that turn away, even where a later turn carries the same bytes. A
 * turn's later copies of the same bytes are numbered, so each copy keeps its own name.
 */
function* imageKeys(context: Context, metadataWire: boolean): Generator<string, void> {
	const copies = new Map<string, number>();
	const named = (key: string): string => {
		const copy = copies.get(key) ?? 0;
		copies.set(key, copy + 1);
		return copy === 0 ? key : `${key}#${copy}`;
	};
	for (const message of context.messages) {
		if (message.role === "assistant") continue;
		const turn = turnOf(message);
		// The one image a computer result counts as where the route sends its metadata screenshot (sentScreenshotBytes).
		if (metadataWire && message.role === "toolResult" && message.providerMetadata?.type === "computer") {
			yield named(`${turn}:${imageHash(message.providerMetadata.screenshot)}`);
			continue;
		}
		if (!Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type === "image") yield named(`${turn}:${imageHash(part)}`);
		}
	}
}

/** The turn ({@link turnOf}) of the oldest message that sends an image {@link countImages} counts. */
function oldestImageTurn(context: Context, metadataWire: boolean): string | undefined {
	const message = context.messages.find(candidate => messageImageCount(candidate, metadataWire) > 0);
	return message && turnOf(message);
}

/**
 * The oldest turn ({@link turnOf}) `context` carries, assistant turns aside, that `lookup` knows, with what it knows
 * of it; `lookup` is asked of each turn in order until one is known.
 */
function oldestKnownTurn<T>(
	context: Context,
	lookup: (turn: string) => T | undefined,
): { turn: string; value: T } | undefined {
	for (const message of context.messages) {
		if (message.role === "assistant") continue;
		const turn = turnOf(message);
		const value = lookup(turn);
		if (value) return { turn, value };
	}
	return undefined;
}

/**
 * The key a conversation's drops for an image budget are kept under: the turn that names the conversation
 * ({@link RecordedImageDrop.turn}) and the budget. A model with another budget keeps drops of its own, so a request
 * back on the first model finds that model's drops again.
 */
function conversationKey(turn: string, budget: number): string {
	return `${budget}:${turn}`;
}

/** The drops a clamp and its side-request clamps remember, with the read of the record they go with. */
interface RememberedImageDrops {
	/** {@link ImageDropRecord.loadRevision} when they were remembered; undefined for a clamp without a record. */
	loadRevision: number | undefined;
	/** The {@link imageKeys} of the images each conversation dropped for each budget, by {@link conversationKey}. */
	conversations: LRUCache<string, Set<string>>;
}

/**
 * Conversations whose drops one clamp remembers for an image budget, each by the turn that carried its oldest image at
 * its first forced drop for that budget: each compaction starts another, a branch switch can go back to the history
 * before it, and a model with another budget keeps its own. The oldest is forgotten first; a clamp with a record finds
 * it there again.
 */
const MAX_STICKY_IMAGE_CONVERSATIONS = 8;

/** A forced image drop, with the context as the clamp received it and as it sends it. */
export type ForcedImageDrop = (site: "image-count-clamp" | "image-byte-clamp", before: Context, after: Context) => void;

/**
 * Custom session entry holding a conversation's count-clamp drops as a forced drop left them, or as the last request of
 * a transcript without such entries left them ({@link ProviderImageClamp}).
 */
const IMAGE_DROP_ENTRY_TYPE = "provider-image-drop";

/** A conversation's count-clamp drops as a forced drop, or a transcript without a record, left them. */
export interface RecordedImageDrop {
	/** The turn ({@link turnOf}) that names the conversation. */
	turn: string;
	/** The image budget the images were dropped for. */
	budget: number;
	/** The {@link imageKeys} of the dropped images. */
	dropped: readonly string[];
}

/** Where a clamp keeps its conversations' drops beyond its process. */
export interface ImageDropRecord {
	/**
	 * The read of the session's entries the record holds ({@link SessionManager.loadRevision}): it changes when the
	 * session file is read again, and the drops read then, which another process may have added to, stand over the
	 * ones a clamp remembers.
	 */
	loadRevision(): number;
	/**
	 * The newest drop recorded for each conversation and image budget, by {@link conversationKey}, on every branch: the
	 * process that recorded them dropped the same images on every branch it went to.
	 */
	drops(): ReadonlyMap<string, RecordedImageDrop>;
	write(drop: RecordedImageDrop): void;
}

function isRecordedImageDrop(data: unknown): data is RecordedImageDrop & { version: 1 } {
	return (
		isRecord(data) &&
		data.version === 1 &&
		typeof data.turn === "string" &&
		typeof data.budget === "number" &&
		isStringList(data.dropped)
	);
}

/** The newest image-drop record for each conversation and budget, across every branch. */
interface ImageDropsState {
	drops: Record<string, RecordedImageDrop>;
}

/** {@link recordedImageDrops} as a file-wide fold, so the first request needs no older entry bodies. */
export const imageDropsReducer: SessionReducer<ImageDropsState, Map<string, RecordedImageDrop>> = {
	id: "core.provider-image-drops",
	version: 1,
	scope: "file",
	retains: "the newest image-drop record for every conversation and image budget on every branch",
	init: () => ({ drops: {} }),
	step(state, entry) {
		if (entry.type === "custom" && entry.customType === IMAGE_DROP_ENTRY_TYPE && isRecordedImageDrop(entry.data)) {
			setOwnField(state.drops, conversationKey(entry.data.turn, entry.data.budget), entry.data);
		}
	},
	read: state => new Map(Object.entries(state.drops)),
	validate: (state): state is ImageDropsState =>
		isRecord(state) &&
		isRecord(state.drops) &&
		Object.entries(state.drops).every(
			([key, drop]) => isRecordedImageDrop(drop) && key === conversationKey(drop.turn, drop.budget),
		),
};

/** Whether `recorded`, a recorded drop's image keys, names exactly `keys`. */
function sameImageKeys(recorded: readonly string[], keys: ReadonlySet<string>): boolean {
	return recorded.length === keys.size && recorded.every(name => keys.has(name));
}

/** Appends `drop` to the session as an {@link IMAGE_DROP_ENTRY_TYPE} entry, on the branch current then. */
function appendImageDrop(sessionManager: Pick<SessionManager, "appendCustomEntry">, drop: RecordedImageDrop): void {
	sessionManager.appendCustomEntry(IMAGE_DROP_ENTRY_TYPE, {
		version: 1,
		turn: drop.turn,
		budget: drop.budget,
		dropped: drop.dropped,
	});
}

/**
 * The newest drop `entries` record for each conversation and image budget, by {@link conversationKey}, on every
 * branch ({@link IMAGE_DROP_ENTRY_TYPE}).
 */
export function recordedImageDrops(entries: readonly SessionEntry[]): Map<string, RecordedImageDrop> {
	const drops = new Map<string, RecordedImageDrop>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === IMAGE_DROP_ENTRY_TYPE && isRecordedImageDrop(entry.data)) {
			drops.set(conversationKey(entry.data.turn, entry.data.budget), entry.data);
		}
	}
	return drops;
}

/**
 * The {@link ImageDropRecord} of the session `sessionManager` holds: an {@link IMAGE_DROP_ENTRY_TYPE} entry, on the
 * branch current then, at each drop the clamp keeps. A process that resumes the session reads their reducer over
 * every branch, as the process that wrote them remembered them on every branch: a `/tree` move to a branch that went
 * on from before a forced drop still drops that drop's images. They are read once for each session the manager holds
 * and each time it reads the session's file ({@link SessionManager.loadRevision}: a switch back to a session another
 * process continued meanwhile); the record's own writes keep them current. A copy of a branch into another file
 * carries the drops of the conversations it holds ({@link carryImageDrops}).
 */
export function sessionImageDropRecord(
	sessionManager: Pick<SessionManager, "readReducer" | "getSessionId" | "appendCustomEntry" | "loadRevision">,
): ImageDropRecord {
	let session: string | undefined;
	let loadRevision: number | undefined;
	let drops = new Map<string, RecordedImageDrop>();
	const read = (): ReadonlyMap<string, RecordedImageDrop> => {
		const id = sessionManager.getSessionId();
		if (id === session && sessionManager.loadRevision === loadRevision) return drops;
		session = id;
		loadRevision = sessionManager.loadRevision;
		drops = sessionManager.readReducer(imageDropsReducer);
		return drops;
	};
	return {
		loadRevision: () => sessionManager.loadRevision,
		drops: read,
		write(drop) {
			read();
			appendImageDrop(sessionManager, drop);
			drops.set(conversationKey(drop.turn, drop.budget), drop);
		},
	};
}

/**
 * Writes into a copy of a branch of the session, just made (a fork or branch at an entry, a `/btw` branch), each drop
 * `source` held before the copy ({@link recordedImageDrops} of the session's entries then) whose turn `messages`, the
 * copy's context, carries, where the copy records other drops for that conversation or none. Such a record may sit on
 * another branch than the copied one, after the copy point, or in a file this process read and has sent nothing from
 * yet; with it, the copy's requests, and those of a process that resumes it, drop what the session's requests
 * dropped instead of sending those images again or making a forced drop of another set.
 */
export function carryImageDrops(
	sessionManager: Pick<SessionManager, "getEntries" | "appendCustomEntry">,
	source: ReadonlyMap<string, RecordedImageDrop>,
	messages: readonly Message[],
): void {
	if (source.size === 0) return;
	const copied = recordedImageDrops(sessionManager.getEntries());
	const turns = new Set(messages.map(turnOf));
	for (const [key, drop] of source) {
		if (!turns.has(drop.turn)) continue;
		const held = copied.get(key);
		if (held && sameImageKeys(held.dropped, new Set(drop.dropped))) continue;
		appendImageDrop(sessionManager, drop);
	}
}

/**
 * The provider image clamps of one conversation, held by its provider-context transform so that each request drops
 * what the previous one dropped.
 *
 * The count clamp is sticky: it remembers which images it dropped ({@link imageKeys}). While the other images a
 * request sends fit the budget, it drops exactly those again, so the prompt prefix keeps its bytes and the next
 * request reads it from the cache. When a new image would exceed the budget, the request cannot be served without a
 * drop: it drops the oldest images down to half the budget (rounded up) in one step, so the
 * next forced drop is at least half the budget of new images away. It keeps more where the newest message that sends
 * images sends more: as many of them as the budget carries. The images dropped beyond the one the budget needed sit
 * after it, so they add no cache write to the rewrite the forced drop already causes, and they shrink what is
 * written. A dropped image keeps the clamp's placement: an image-only message still gets the omission text.
 *
 * A request that sends part of the history already sent (a side request's prefix, a prune, a branch switch) drops
 * the dropped images it still sends and keeps its other images: its shared prefix keeps its bytes, and an image the
 * budget carries is never dropped for one the request no longer sends. The clamp finds such a request's drops by the
 * turn that carried the conversation's oldest image, which the request still carries even where a prune blanked that
 * turn's images. A compaction replaces that turn, so the history it leaves is another conversation whose drops are
 * recomputed from its own images. A model whose budget differs keeps drops of its own beside the first model's, so a
 * request back on the first model drops what that model's requests dropped and reads its cached prompt.
 *
 * Each drop the clamp keeps is written to its record as well ({@link sessionImageDropRecord}: an entry on the
 * session's branch current then), and a conversation the clamp does not remember is looked up there, among the drops
 * of every branch, before its images are counted: a process that resumes the session drops the images the previous
 * one dropped, on a branch that went on from before a forced drop and once a prune brought the images under the
 * budget too, instead of sending them again or making another forced drop of a different set. A session that holds
 * no record was written by a process that recorded none (the base release, whose clamp dropped in each request the
 * oldest images past the budget, {@link clampProviderContextImages}): a conversation of it takes the drops that
 * clamp made in its last request, the history before the newest reply of the same model, and keeps and records them,
 * so the first request after the resume sends what that request sent. A copy of part of the session carries the drops
 * of the conversations it holds as it is made ({@link carryImageDrops}); where the session file still lacks drops the
 * clamp remembers, the next request that uses them records them there. When the
 * session's file is read again (a `/resume` back to a session another process continued meanwhile), the clamp
 * forgets what it remembers and follows the record read then, as a process that resumed the session does: the other
 * process's drops are the ones its last request sent.
 *
 * A side request ({@link sideRequestClamp}: a `/btw` question, a compaction summary, a handoff, an auto-learn
 * capture) is no part of the conversation's history. It drops what the conversation drops, so its shared prefix
 * reads the conversation's cache, but a forced drop it makes is its own: it remembers, records and reports nothing.
 *
 * The byte clamp ({@link clampProviderContextImageBytes}) keeps the newest user message and the newest image tool
 * result past the byte budget while they fit the body limit, and which messages those are moves with every turn: a
 * message it protected becomes the oldest one it may evict once a newer one arrives, ahead of images it already
 * dropped. Dropping a remembered number of oldest images would then evict a different set, so it is not sticky; each
 * drop that evicts more than the previous request is reported as forced.
 */
export class ProviderImageClamp {
	/** The drops this clamp's conversations left, shared with its side-request clamps ({@link #drops}). */
	#memory: RememberedImageDrops = {
		loadRevision: undefined,
		conversations: new LRUCache<string, Set<string>>({ max: MAX_STICKY_IMAGE_CONVERSATIONS }),
	};
	readonly #onForcedDrop: ForcedImageDrop | undefined;
	/** Where each drop the clamp keeps is kept for a later process; none keeps them in memory only. */
	readonly #record: ImageDropRecord | undefined;
	/** Whether the clamp serves side requests ({@link sideRequestClamp}): it reads the drops and changes none. */
	#side = false;
	/** Images the byte clamp evicted from the previous request. */
	#byteDrops = 0;

	constructor(onForcedDrop?: ForcedImageDrop, record?: ImageDropRecord) {
		this.#onForcedDrop = onForcedDrop;
		this.#record = record;
	}

	/**
	 * A clamp for a side request of this conversation: it reads the count clamp's drops and their record, so it sends
	 * the images this conversation sends, but a side request is no part of the conversation's history, so it keeps
	 * the drops of a forced drop to itself, counts its own byte drops and reports no forced drop.
	 */
	sideRequestClamp(): ProviderImageClamp {
		const side = new ProviderImageClamp(undefined, this.#record);
		side.#memory = this.#memory;
		side.#side = true;
		return side;
	}

	/**
	 * The drops this clamp remembers, by the turn that names each conversation and the image budget
	 * ({@link conversationKey}). They are forgotten once the session's file is read again
	 * ({@link ImageDropRecord.loadRevision}): the record read then holds the drops of every process that continued the
	 * session, and those stand over this process's.
	 */
	get #drops(): LRUCache<string, Set<string>> {
		const memory = this.#memory;
		const loadRevision = this.#record?.loadRevision();
		if (memory.loadRevision !== loadRevision) {
			memory.loadRevision = loadRevision;
			memory.conversations.clear();
		}
		return memory.conversations;
	}

	/**
	 * The conversation `context` continues for `budget` among those whose drops this clamp remembers or its record
	 * holds (a previous process's, on a resumed session): the one named by the oldest turn `context` carries that names
	 * one for that budget, whether or not that turn still carries its images.
	 */
	#conversationOf(context: Context, budget: number): { turn: string; dropped: Set<string> } | undefined {
		const recorded = this.#record?.drops();
		const drops = this.#drops;
		if (drops.size === 0 && !recorded?.size) return undefined;
		const known = oldestKnownTurn(context, turn => {
			const key = conversationKey(turn, budget);
			return drops.get(key) ?? this.#adopt(key, recorded?.get(key));
		});
		return known && { turn: known.turn, dropped: known.value };
	}

	/** `recorded` as the clamp remembers drops, remembered under `key` from now on unless the clamp serves side requests. */
	#adopt(key: string, recorded: RecordedImageDrop | undefined): Set<string> | undefined {
		if (!recorded) return undefined;
		const dropped = new Set(recorded.dropped);
		if (!this.#side) this.#drops.set(key, dropped);
		return dropped;
	}

	/**
	 * The drops of a conversation of a session that holds no record: a process that recorded none wrote it (the base
	 * release, which dropped the oldest images past the budget in each request, {@link clampProviderContextImages}), so
	 * its last request, the history before the newest reply, dropped the oldest of `names` past the budget. Undefined
	 * where the clamp has no record, that request fit the budget, or another model gave the reply: its drops were for
	 * another budget, and this model reads none of its cache. A reply the provider retagged answers `model` still
	 * ({@link answersRequestTo}: a server-side fallback's, GitLab Duo's under the upstream id).
	 */
	#unrecordedDrops(
		context: Context,
		model: Model,
		metadataWire: boolean,
		budget: number,
		names: readonly string[],
	): Set<string> | undefined {
		if (!this.#record || this.#record.drops().size > 0) return undefined;
		const reply = context.messages.findLastIndex(message => message.role === "assistant");
		const answered = context.messages[reply];
		if (answered?.role !== "assistant" || !answersRequestTo(answered, model)) return undefined;
		let sent = 0;
		for (let index = 0; index < reply; index++) sent += messageImageCount(context.messages[index], metadataWire);
		return sent > budget ? new Set(names.slice(0, sent - budget)) : undefined;
	}

	/** Whether the record, where the clamp has one, holds `dropped` under `key` ({@link conversationKey}). */
	#recordHolds(key: string, dropped: Set<string>): boolean {
		if (!this.#record) return true;
		const recorded = this.#record.drops().get(key);
		return recorded !== undefined && sameImageKeys(recorded.dropped, dropped);
	}

	/**
	 * The live count clamp of this conversation's requests: `context` without the images past `model`'s image budget,
	 * dropping what this conversation's previous requests dropped while the rest fit, else the oldest images down to
	 * half the budget, which it reports as a forced drop and records.
	 */
	clampImageCount(context: Context, model: Model): Context {
		if (!model.input.includes("image")) return context;
		const metadataWire = sendsComputerScreenshotMetadata(model);
		const budget = providerImageBudget(model);
		// Looked up before the images are counted: once a prune brought them under the budget, the drops still go.
		const conversation = this.#conversationOf(context, budget);
		if (!conversation && countImages(context, metadataWire) <= budget) return context;
		const names = [...imageKeys(context, metadataWire)];
		const inherited = conversation ? undefined : this.#unrecordedDrops(context, model, metadataWire, budget, names);
		const known = conversation?.dropped ?? inherited ?? new Set<string>();
		let sent = 0;
		for (const name of names) {
			if (!known.has(name)) sent++;
		}
		const forced = sent > budget;
		// A forced drop adds to a copy: the conversation's drops change only where the clamp keeps them.
		const dropped = forced ? new Set(known) : known;
		// A forced drop keeps half the budget, or as many of the newest message's images as the budget carries if more.
		let excess = forced
			? sent - Math.min(budget, Math.max(Math.ceil(budget / 2), newestMessageImageCount(context, metadataWire)))
			: 0;
		const positions: number[] = [];
		for (let position = 0; position < names.length; position++) {
			if (!dropped.has(names[position])) {
				if (excess === 0) continue;
				excess--;
				dropped.add(names[position]);
			}
			positions.push(position);
		}
		const clamped = dropImagesAt(context, model, metadataWire, positions);
		// A side request's drops are its own.
		if (this.#side) return clamped;
		// The record holds the drops each of the conversation's requests leaves: a forced drop's, those a transcript
		// without a record carried, and remembered ones the session file lacks (a branch copied into another one).
		const turn = conversation?.turn ?? oldestImageTurn(context, metadataWire);
		if (turn !== undefined) {
			const key = conversationKey(turn, budget);
			if (forced || inherited || (conversation && !this.#recordHolds(key, conversation.dropped))) {
				this.#drops.set(key, dropped);
				this.#record?.write({ turn, budget, dropped: [...dropped] });
			}
		}
		if (forced) this.#onForcedDrop?.("image-count-clamp", context, clamped);
		return clamped;
	}

	/** {@link clampProviderContextImageBytes}, reporting each drop that evicts more images than the last. */
	clampImageBytes(context: Context, model: Model): Context {
		const clamped = clampProviderContextImageBytes(context, model);
		const metadataWire = sendsComputerScreenshotMetadata(model);
		const dropped = clamped === context ? 0 : countImages(context, metadataWire) - countImages(clamped, metadataWire);
		if (dropped > this.#byteDrops) this.#onForcedDrop?.("image-byte-clamp", context, clamped);
		this.#byteDrops = dropped;
		return clamped;
	}
}

/**
 * Messages whose inline images a host with a `request-body-byte-limit` keeps past the byte budget: the newest user
 * message (summary archives excluded) and the newest tool result carrying inline image bytes, newest first, each only
 * while the kept images still fit `imageRoom`, the limit less the request's other serialized bytes. The clamp evicts
 * everything else oldest-first, as on other hosts.
 */
function newestImageMessages(
	context: Context,
	model: Model,
	metadataWire: boolean,
	imageRoom: number | undefined,
): Set<Message> {
	const kept = new Set<Message>();
	if (imageRoom === undefined || imageRoom <= 0) return kept;
	let user: Message | undefined;
	let toolResult: Message | undefined;
	let bytes = 0;
	for (let index = context.messages.length - 1; index >= 0 && !(user && toolResult); index--) {
		const message = context.messages[index];
		if (!Array.isArray(message.content)) continue;
		const isUser = !user && message.role === "user" && message.historyRewriteAt === undefined;
		if (!isUser && (toolResult || message.role !== "toolResult")) continue;
		const messageBytes = sentImageBytes(message, model, metadataWire);
		if (isUser) user = message;
		else if (messageBytes > 0) toolResult = message;
		else continue;
		if (messageBytes === 0 || bytes + messageBytes > imageRoom) continue;
		bytes += messageBytes;
		kept.add(message);
	}
	return kept;
}

/**
 * `content` as measured for the request bytes around its images: each image's base64 emptied and, where
 * `stringArguments` (the Responses and Chat Completions wires), each tool call's arguments as the JSON string that
 * wire sends, whose quotes and backslashes the body escapes again. The Anthropic and Gemini wires send an object.
 */
function measuredContent<T extends { type: string }>(content: readonly T[], stringArguments: boolean): readonly T[] {
	if (!content.some(part => part.type === "image" || (stringArguments && part.type === "toolCall"))) return content;
	return content.map(part => {
		if (part.type === "image") return { ...part, data: "" };
		if (stringArguments && part.type === "toolCall" && "arguments" in part)
			return { ...part, arguments: JSON.stringify(part.arguments) };
		return part;
	});
}

/**
 * UTF-8 bytes `context` puts in the request body around its inline images. Text, tools and the system prompt ride in
 * the same body as the images; they are measured with every image's base64 emptied, so the cost follows the text
 * rather than the images. Never sent: tool-result `details` (UI-only), another provider's native payload (assistant
 * turns, compaction summaries), an assistant's Responses or Cursor history from another model, which those wires
 * replay only on the model that produced it, and inactive tool definitions anywhere but the Anthropic wire, the only
 * one that re-declares them. A same-model Responses turn, or a Factory Gemini turn kept for native replay, goes out
 * as its native content or as its rebuilt content, never both: the larger is charged. Factory's Gemini wire is
 * measured as it sends: tool schemas dereferenced, and replay reasoning and native content settled by
 * {@link adoptFactoryReplay}. A computer result carries its screenshot twice and sends one copy
 * (sentScreenshotBytes); where that is the metadata copy, none of its content is sent.
 */
function otherRequestBytes(context: Context, model: Model, metadataWire: boolean): number {
	// Factory Droid replays a turn on its upstream wire, and records the turn under that wire's api.
	const factory = model.api === "factory-droid-agent" ? (model as Model<"factory-droid-agent">) : undefined;
	const replayApi = factory ? resolveFactoryDroidPolicy(factory)?.wire : model.api;
	const gemini = replayApi === "google-generate" ? factory : undefined;
	const nativeReplay = gemini !== undefined && resolveModelPolicy(gemini).request.googleNativeReplay === true;
	const stringArguments =
		replayApi === "openai-responses" ||
		replayApi === "azure-openai-responses" ||
		replayApi === "openai-codex-responses" ||
		replayApi === "openai-completions";
	const messages = context.messages.map(original => {
		const message = gemini ? adoptFactoryReplay(original, gemini, nativeReplay) : original;
		if (message.role === "toolResult") {
			const metadata = message.providerMetadata;
			if (!metadata || sentScreenshotBytes(message, metadataWire) === undefined) {
				return {
					...message,
					content: measuredContent(message.content, stringArguments),
					details: undefined,
					providerMetadata: undefined,
				};
			}
			const screenshot =
				metadata.screenshot.image_url === undefined
					? metadata.screenshot
					: { ...metadata.screenshot, image_url: "" };
			return { ...message, details: undefined, content: [], providerMetadata: { ...metadata, screenshot } };
		}
		const content = Array.isArray(message.content)
			? measuredContent(message.content, stringArguments)
			: message.content;
		const payload = message.providerPayload;
		if (!payload) return { ...message, content };
		const owner =
			message.role === "assistant" ? message.provider : "provider" in payload ? payload.provider : undefined;
		if (owner !== undefined && owner !== model.provider) return { ...message, content, providerPayload: undefined };
		if (message.role !== "assistant") return { ...message, content };
		if (payload.type === "openaiResponsesHistory" || payload.type === "cursorHistory") {
			if (message.api !== replayApi || message.model !== model.id) {
				return { ...message, content, providerPayload: undefined };
			}
			if (payload.type === "cursorHistory") return { ...message, content };
		} else if (payload.type !== "geminiNativeContent") {
			return { ...message, content };
		} else if (!gemini) {
			// Only Factory's Gemini wire replays it, and adoptFactoryReplay kept it only where it does.
			return { ...message, content, providerPayload: undefined };
		}
		return Buffer.byteLength(JSON.stringify(payload)) > Buffer.byteLength(JSON.stringify(content))
			? { ...message, content: [] }
			: { ...message, content, providerPayload: undefined };
	});
	return Buffer.byteLength(
		JSON.stringify({
			...context,
			messages,
			tools: gemini ? toGeminiTools(context.tools) : declaredTools(context.tools),
			inactiveTools: replayApi === "anthropic-messages" ? declaredTools(context.inactiveTools) : undefined,
		}),
	);
}

/**
 * Drops oldest inline image blocks so their base64 fits the deployment's request-body budget: its inline-image byte
 * budget and, where the host sets a `request-body-byte-limit`, what the request's other bytes leave of that limit.
 * Runs after URL/provider-file decoration: blocks the provider receives as references carry no inline bytes.
 */
export function clampProviderContextImageBytes(context: Context, model: Model): Context {
	if (!model.input.includes("image")) return context;
	const budgetedHost = reachesBudgetedHost(model);
	const byteBudget = resolveInlineImageByteBudget(model, budgetedHost);
	if (byteBudget === undefined) return context;
	const metadataWire = sendsComputerScreenshotMetadata(model);
	let inlineBytes = 0;
	// Assistant images are model outputs no serializer replays (see countImages): never charged.
	for (const message of context.messages) {
		if (message.role !== "assistant") inlineBytes += sentImageBytes(message, model, metadataWire);
	}
	if (inlineBytes === 0) return context;
	const bodyLimit = resolveRequestBodyByteLimit(model, budgetedHost);
	if (bodyLimit === undefined) {
		if (inlineBytes <= byteBudget) return context;
		return clampImages(context, {
			inlineBytes,
			byteBudget,
			model,
			metadataWire,
		});
	}
	// Only what the other bytes leave of the body limit may hold images, whatever the image budget allows.
	let imageRoom = bodyLimit - REQUEST_ENVELOPE_BYTES - otherRequestBytes(context, model, metadataWire);
	let clamped = context;
	for (;;) {
		const budget = Math.min(byteBudget, imageRoom);
		if (inlineBytes <= budget) return clamped;
		const kept = newestImageMessages(clamped, model, metadataWire, imageRoom);
		const state: ImageBudgetState = {
			inlineBytes,
			byteBudget: budget,
			model,
			metadataWire,
			kept,
			fallbackTextBytes: 0,
		};
		clamped = clampImages(clamped, state);
		// Text that evicted computer screenshots send instead shrinks the room: evict again while it crowds the rest.
		if (!state.fallbackTextBytes) return clamped;
		imageRoom -= state.fallbackTextBytes;
		inlineBytes = state.inlineBytes;
	}
}

/**
 * Caps snapcompact archive frames at `model`'s frame payload budget.
 *
 * The archive is sized when the agent context is built, for the model active then. A later switch to a host with a
 * smaller budget (`/model`, cycling, retry and role fallbacks, prewalk hand-offs, context promotion, an advisor on
 * another host) would otherwise resend the larger archive, and hosts without an inline byte budget have no other clamp.
 * Archive frames are the images of summary (rewritten-history) user messages.
 */
export function capArchiveFrameBytes(context: Context, model: Model): Context {
	const budget = frameDataBytesBudget(model);
	let messages: Message[] | undefined;
	for (let index = 0; index < context.messages.length; index++) {
		const message = context.messages[index];
		if (message.role !== "user" || message.historyRewriteAt === undefined || !Array.isArray(message.content)) {
			continue;
		}
		const content = capFrameDataBytes(message.content, budget);
		if (content === message.content) continue;
		messages ??= context.messages.slice();
		messages[index] = { ...message, content };
	}
	return messages ? { ...context, messages } : context;
}

/**
 * Decode verdicts keyed by payload hash: the same historical images ride along
 * on every turn of a session, and decoding all of them per request would be a
 * real cost. `null` means the image decodes.
 */
const IMAGE_DECODE_CACHE_MAX_ENTRIES = 512;
const imageDecodeFailures = new LRUCache<string, string | null>({ max: IMAGE_DECODE_CACHE_MAX_ENTRIES });

async function unreadableImageReason(image: ImageContent): Promise<string | null> {
	// Fast-path unresolved blob references before the cache-key hash: decoding
	// their text payload is meaningless, and the reason must say what the block
	// actually is.
	if (isUnresolvedBlobRef(image.data)) return "unresolved blob reference";
	const key = `${image.mimeType}:${image.data.length}:${String(Bun.hash(image.data))}`;
	const cached = imageDecodeFailures.get(key);
	if (cached !== undefined) return cached;
	const reason = await imageDecodeFailureReason(image);
	imageDecodeFailures.set(key, reason);
	return reason;
}

/**
 * True when this block's inline `data` is what actually travels on the wire.
 *
 * An `ImageContent` may legitimately carry EMPTY `data` beside an external
 * reference, and it is the reference — never those bytes — that the provider
 * receives. Provider-file references displace inline bytes only on an API that
 * understands that provider's reference shape; another API falls back to data.
 * Two producers make the empty reference-backed shape:
 *   - `openai-responses-server.ts` `functionOutputContent()` represents a
 *     native `input_image` URL / file id as `{ data: "", url }` or
 *     `{ data: "", providerFile }`;
 *   - `blob-broker/service.ts` `frameSink` publishes lazy snapcompact frames as
 *     `{ data: "", url }` whose PNG renders only when a provider fetches it —
 *     and `SnapcompactInlineTransformer` runs BEFORE this guard in `sdk.ts`, so
 *     those placeholders are already reference-shaped when we see them.
 * `openai-shared.ts` `convertResponsesInputImage()` prefers `providerFile`, then
 * `url`, and only falls back to `data:<mime>;base64,<data>`. Decoding a
 * reference-backed block would therefore destroy a perfectly good image over
 * bytes the provider is never sent.
 */
function sendsInlineImageBytes(image: ImageContent, model: Model): boolean {
	const reference = image.providerFile;
	if (reference) {
		switch (reference.provider) {
			case "openai":
				if (
					reference.id &&
					(model.api === "openai-responses" ||
						model.api === "openai-codex-responses" ||
						model.api === "azure-openai-responses")
				) {
					return false;
				}
				break;
			case "anthropic":
				if (reference.id && model.api === "anthropic-messages") return false;
				break;
			case "google":
				if (reference.uri && (model.api === "google-generative-ai" || model.api === "google-vertex")) {
					return false;
				}
				break;
		}
	}
	if (image.url && supportsRemoteImageUrls(model)) return false;
	return true;
}

/**
 * Inline image bytes carried by a native `image_url`, or `undefined` when there
 * is nothing local to decode. An `https:` URL or a `file_id` is a reference the
 * provider resolves itself — the same rule as {@link sendsInlineImageBytes}.
 */
function inlineImageFromDataUri(imageUrl: unknown): ImageContent | undefined {
	if (typeof imageUrl !== "string") return undefined;
	try {
		const decoded = decodeDataUri(imageUrl);
		return decoded ? { type: "image", data: decoded.data, mimeType: decoded.mimeType } : undefined;
	} catch {
		// A malformed percent escape is itself unreadable inline data. Return an
		// empty probe so the caller degrades it instead of wedging on URI decoding.
		return imageUrl.slice(0, 5).toLowerCase() === "data:"
			? { type: "image", data: "", mimeType: "application/octet-stream" }
			: undefined;
	}
}

/** `undefined` when every image decodes, so callers can keep the original array. */
async function replaceUnreadableContent(
	content: readonly (TextContent | ImageContent)[],
	model: Model,
): Promise<(TextContent | ImageContent)[] | undefined> {
	let replaced: (TextContent | ImageContent)[] | undefined;
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (part.type !== "image" || !sendsInlineImageBytes(part, model)) continue;
		const reason = await unreadableImageReason(part);
		if (reason === null) continue;
		replaced ??= [...content];
		replaced[index] = {
			type: "text",
			text: `[image omitted: undecodable ${part.mimeType ?? "image"} data (${reason})]`,
		};
	}
	return replaced;
}

/**
 * `undefined` when the native part needs no rewrite. A replayed `input_image`
 * degrades to the `input_text` part the Responses input schema accepts in the
 * same position, so the surrounding item keeps its shape, its ids, and its
 * ordering.
 */
async function replaceUnreadableNativePart(part: unknown): Promise<Record<string, unknown> | undefined> {
	if (!isRecord(part) || part.type !== "input_image") return undefined;
	// `resolveImageDataUrl` leaves a bare `blob:sha256:` ref when the blob is
	// missing. `inlineImageFromDataUri` only decodes `data:` URLs, so that
	// replayed `image_url` would otherwise go to the provider unchanged.
	if (typeof part.image_url === "string" && isUnresolvedBlobRef(part.image_url)) {
		return { type: "input_text", text: `[image omitted: undecodable image data (unresolved blob reference)]` };
	}
	const image = inlineImageFromDataUri(part.image_url);
	if (!image) return undefined;
	const reason = await unreadableImageReason(image);
	if (reason === null) return undefined;
	return { type: "input_text", text: `[image omitted: undecodable ${image.mimeType} data (${reason})]` };
}

/** `undefined` when the item needs no rewrite. */
async function replaceUnreadableNativeItem(
	item: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
	const rewrittenItem = await replaceUnreadableNativePart(item);
	if (rewrittenItem) return rewrittenItem;
	if (!Array.isArray(item.content)) return undefined;

	let content: unknown[] | undefined;
	for (let index = 0; index < item.content.length; index++) {
		const rewritten = await replaceUnreadableNativePart(item.content[index]);
		if (!rewritten) continue;
		content ??= [...item.content];
		content[index] = rewritten;
	}
	return content ? { ...item, content } : undefined;
}

/**
 * `undefined` when no replayed item carries an undecodable image.
 *
 * A corrupt image can bypass the generic `content` view entirely:
 * `openai-responses-server.ts` `inputContentParts()` retains only text for the
 * generic view and keeps the raw native item on `providerPayload`, which
 * `openai-shared.ts` `convertConversationMessages()` then replays verbatim in
 * place of that content. So the payload has to be walked in its own right.
 *
 * Rewriting the offending part in place — rather than dropping the payload — is
 * what keeps this safe: payload items also carry `compaction` /
 * `compaction_summary` markers and native call ids that the generic content does
 * NOT reproduce, so clearing the payload would trade one broken request for
 * silent history loss. A valid image is never touched: every level returns
 * `undefined` when nothing changed, so the original objects survive by identity.
 */
async function replaceUnreadableNativePayload(
	payload: ProviderPayload | undefined,
): Promise<ProviderPayload | undefined> {
	if (payload?.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) return undefined;
	let items: Array<Record<string, unknown>> | undefined;
	for (let index = 0; index < payload.items.length; index++) {
		const rewritten = await replaceUnreadableNativeItem(payload.items[index]!);
		if (!rewritten) continue;
		items ??= [...payload.items];
		items[index] = rewritten;
	}
	return items ? { ...payload, items } : undefined;
}

/**
 * Why a computer screenshot cannot be decoded, or `null` when there is nothing
 * wrong (or nothing inline to check).
 *
 * `openai-shared.ts` `appendResponsesToolResultMessages()` replays
 * `providerMetadata.screenshot` verbatim into `computer_call_output.output`,
 * which accepts only a `computer_screenshot` ref — there is no text part to
 * degrade it to in place, so the caller clears the metadata instead.
 */
async function unreadableComputerScreenshotReason(
	metadata: ToolResultProviderMetadata | undefined,
): Promise<string | null> {
	if (metadata?.type !== "computer") return null;
	if (typeof metadata.screenshot.image_url === "string" && isUnresolvedBlobRef(metadata.screenshot.image_url)) {
		return "unresolved blob reference";
	}
	const image = inlineImageFromDataUri(metadata.screenshot.image_url);
	return image ? await unreadableImageReason(image) : null;
}

/** `undefined` when the message needs no rewrite. */
async function dropUnreadableFromMessage(message: Message, model: Model): Promise<Message | undefined> {
	switch (message.role) {
		case "user":
		case "developer": {
			// Both views matter, and they can disagree: a native input image is
			// stripped out of generic content and survives only on the payload.
			const content = Array.isArray(message.content)
				? await replaceUnreadableContent(message.content, model)
				: undefined;
			const providerPayload = await replaceUnreadableNativePayload(message.providerPayload);
			if (!content && !providerPayload) return undefined;
			return { ...message, ...(content ? { content } : {}), ...(providerPayload ? { providerPayload } : {}) };
		}
		case "toolResult": {
			const content = await replaceUnreadableContent(message.content, model);
			const screenshotReason = await unreadableComputerScreenshotReason(message.providerMetadata);
			if (!content && screenshotReason === null) return undefined;
			// Dropping the computer metadata is safe here specifically because the
			// provider layer then takes its `computerCallIds` fallback and emits an
			// assistant note built from this result's generic `content`, so the model
			// still learns the call ran and what it reported — the screenshot bytes
			// were the only thing lost, and they were unreadable anyway.
			return {
				...message,
				...(content ? { content } : {}),
				...(screenshotReason === null ? {} : { providerMetadata: undefined }),
			};
		}
		case "assistant":
			// Assistant payloads replay model OUTPUT items (reasoning, tool calls,
			// output text); input images never live there.
			return undefined;
	}
}

/**
 * Last line of defence before the wire: an undecodable image makes the provider
 * reject the entire request rather than the offending block, so one bad payload
 * anywhere in history leaves the session permanently unable to send. Degrades
 * those blocks to text and leaves everything else — including the `context`
 * object itself — untouched.
 *
 * Covers all three places outbound image bytes can hide: generic `content`, the
 * native `providerPayload` items that get replayed in place of that content, and
 * a computer result's `providerMetadata.screenshot`. Only bytes that actually
 * travel are checked — see {@link sendsInlineImageBytes}.
 */
export async function dropUnreadableContextImages(context: Context, model: Model): Promise<Context> {
	let messages: Message[] | undefined;
	for (let index = 0; index < context.messages.length; index++) {
		const rewritten = await dropUnreadableFromMessage(context.messages[index], model);
		if (!rewritten) continue;
		messages ??= [...context.messages];
		messages[index] = rewritten;
	}
	return messages ? { ...context, messages } : context;
}
