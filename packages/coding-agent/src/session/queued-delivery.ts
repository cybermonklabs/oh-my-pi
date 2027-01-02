/**
 * How much of the queued outside messages one request takes.
 *
 * While a run is active, messages from outside (IRC, Envoy asides, background job notices) queue without a limit.
 * A step that took them all could send a request far over the window: a compaction of some minutes, with
 * subscriptions to busy repositories, collects more than the window holds, and then every turn and every
 * compaction fails. {@link planQueuedDelivery} decides, for one batch, what goes into the request: what a person or
 * the parent wrote always, direct messages and job notices within the room left under the compaction threshold,
 * broadcast events within a quarter of it. The rest (the surplus) is stored whole in the session file, out of the
 * model's context, and one short digest in the request says how to read it.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { CustomMessage } from "./messages";

/** The custom type of the digest message a request gets in place of the surplus. */
export const QUEUED_DIGEST_CUSTOM_TYPE = "queued-digest";
/** The custom type of the stored index that lists a digest's entries, in order. */
export const QUEUED_INDEX_CUSTOM_TYPE = "queued-index";
/**
 * Queued records that together count no more than this many tokens pass as before, if they fit under the window:
 * a few normal messages never become a digest, also just before the threshold.
 */
export const QUEUED_FLOOR_TOKENS = 8_000;
/** A record cut to its beginning shows at least this many tokens of it, or none. */
const QUEUED_MIN_SHOWN_TOKENS = 500;
/** A conservative number of characters per token for the cut. */
const CHARS_PER_TOKEN = 3;
/** The senders and kinds a digest names, most frequent first. */
const DIGEST_TOP = 8;

/**
 * Who a queued record is from, for the budget:
 * - `person`: a person or the parent wrote it, or it is a tagged input; always delivered, cut only when it alone
 *   is larger than the window;
 * - `direct`: a message to this session or one of its own job notices; uses the room;
 * - `broadcast`: an event of a subscription (a repository, a topic) or a broadcast leg; at most a quarter of it.
 */
export type QueuedClass = "person" | "direct" | "broadcast";

export interface QueuedItem {
	record: AgentMessage;
	tokens: number;
	klass: QueuedClass;
	/** Never cut (a tagged input and its companions, which later steps find by identity). */
	whole?: boolean;
}

/** What one request may still take: tokens under the compaction threshold and under the window, and for broadcasts. */
export interface QueuedBudget {
	/** Tokens left under the compaction threshold; zero or less when none. */
	room: number;
	/** Tokens left under the window. */
	windowRoom: number;
	/** Tokens broadcast events may still take in this window (since the last compaction). */
	broadcastLeft: number;
}

export interface QueuedPlan {
	/** What the request takes, in order: persons and direct messages as they came, then broadcast events. A record
	 * with `cutTo` is shown with about that many tokens of its beginning; its whole text is in {@link surplus}. */
	deliver: { record: AgentMessage; cutTo?: number }[];
	/** What the session file stores out of the context, in the order the records came. */
	surplus: AgentMessage[];
	/** Broadcast tokens the request takes, cut ones included. */
	broadcastTokens: number;
}

/** The plain text of a record's content. */
export function queuedText(record: AgentMessage): string {
	const content = (record as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") text += part.text;
	}
	return text;
}

/** How many images a record's content holds. */
export function queuedImageCount(record: AgentMessage): number {
	const content = (record as { content?: unknown }).content;
	return Array.isArray(content) ? content.filter(part => isRecord(part) && part.type === "image").length : 0;
}

/**
 * The lines the Envoy plugin writes at the top of a card, before the text a sender chose (its `message`, `summary`,
 * `question` or `answer`, each of which may run over lines).
 */
function envoyHeader(text: string): string {
	const head = text.slice(0, 2_000);
	const body = /^ +(?:message|summary|question|answer|body|text):/m.exec(head);
	return body ? head.slice(0, body.index) : head;
}

/** The value of `key:` among the first lines of an Envoy card, or undefined. */
function envoyField(head: string, key: string): string | undefined {
	const match = new RegExp(`^\\s+${key}: ?"?([^"\\n]*)"?$`, "m").exec(head);
	return match?.[1]?.trim() || undefined;
}

/** What {@link QueuedClass} a record is in. `keep` holds the records that must go whole (tagged inputs). */
export function queuedClass(record: AgentMessage, keep: ReadonlySet<AgentMessage>): QueuedClass {
	if (keep.has(record) || record.role !== "custom") return "person";
	const details = isRecord(record.details) ? record.details : undefined;
	if (record.customType === QUEUED_DIGEST_CUSTOM_TYPE) return "person";
	if (record.customType === "irc:incoming") {
		if (details?.fromParent === true) return "person";
		return details?.broadcast === true || details?.progress === true ? "broadcast" : "direct";
	}
	if (record.customType === "envoy-message") {
		// A person's post the plugin addressed to this session. Who caused a repository's or a topic's event does not
		// make it a person's message: its text is anyone's, and a busy repository would bring the flood back.
		if (isRecord(details?.envoyIdentity) && isRecord(details.envoyIdentity.person)) return "person";
		const head = envoyHeader(queuedText(record));
		if (/^envoy:\n {2}to: you\b/.test(head)) return "direct";
		// A person's answer in Dispatch (an ask answered) is what a session may wait hours for: never a digest's. The
		// source is the card's own `from:` line and the actor its `dispatch:` block, both written by the plugin; only
		// Dispatch publishes as `dispatch`, and it proves the actor.
		if (
			/^ {2}from: "?dispatch"?$/m.test(head) &&
			/^ {2}dispatch:\n(?: {4}\S.*\n)*? {4}actor:\n {6}kind: user$/m.test(head)
		) {
			return "person";
		}
		return /^ {2}from: /m.test(head) ? "broadcast" : "direct";
	}
	return "direct";
}

/** Sender and kind of a record, for the digest and the headers of its document. */
export function queuedLabel(record: AgentMessage): { sender: string; kind: string } {
	if (record.role !== "custom") return { sender: record.role, kind: record.role };
	const details = isRecord(record.details) ? record.details : undefined;
	if (record.customType === "irc:incoming") {
		const from = typeof details?.from === "string" ? details.from : "unknown";
		return { sender: from, kind: details?.broadcast === true ? "irc broadcast" : "irc" };
	}
	if (record.customType === "envoy-message") {
		const head = queuedText(record).slice(0, 1200);
		const direct = /^envoy:\n\s+to: you\b/.test(head);
		const from = envoyField(head, "from") ?? "envoy";
		const repo = envoyField(head, "repo");
		const kind = direct ? "direct" : (envoyField(head, "kind") ?? envoyField(head, "type") ?? "event");
		return { sender: repo ? `${from} ${repo}` : from, kind };
	}
	return { sender: record.customType, kind: record.customType };
}

/** `record` with its text cut to about `tokens` tokens and a line that says where the rest is. */
export function cutQueuedRecord(record: AgentMessage, tokens: number, readUrl: string): AgentMessage {
	const text = queuedText(record);
	const shown = text.slice(0, Math.max(0, tokens) * CHARS_PER_TOKEN);
	const images = queuedImageCount(record);
	const held =
		images > 0 ? ` It held ${images} image${images === 1 ? "" : "s"}, kept in the session but not shown.` : "";
	const note = `\n\n[Cut: ${shown.length.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters shown.${held} The whole text: read ${readUrl}]`;
	return { ...record, content: shown + note } as AgentMessage;
}

/**
 * The records of one batch `items` (in the order they came) that a request takes within `budget`. Nothing changes
 * when everything fits under the window and broadcast events fit their share: below {@link QUEUED_FLOOR_TOKENS}, or
 * when direct messages and broadcasts fit the room. Otherwise a person's or the parent's record always goes (cut
 * only when it alone is larger than the window), direct messages take the room in order, broadcast events the least
 * of the room and their share. Then the first direct message left out shows its beginning in its place with the room
 * the whole records left, and the first broadcast event left out with what is left of that and of the share.
 */
export function planQueuedDelivery(items: readonly QueuedItem[], budget: QueuedBudget): QueuedPlan {
	const { room, windowRoom } = budget;
	const broadcastShare = Math.max(0, budget.broadcastLeft);
	let total = 0;
	let broadcastTotal = 0;
	let directTotal = 0;
	for (const item of items) {
		total += item.tokens;
		if (item.klass === "broadcast") broadcastTotal += item.tokens;
		else if (item.klass === "direct") directTotal += item.tokens;
	}
	if (
		total <= windowRoom &&
		broadcastTotal <= broadcastShare &&
		(total <= QUEUED_FLOOR_TOKENS || directTotal + broadcastTotal <= room)
	) {
		return { deliver: items.map(item => ({ record: item.record })), surplus: [], broadcastTokens: broadcastTotal };
	}
	const first: QueuedPlan["deliver"] = [];
	const later: QueuedPlan["deliver"] = [];
	const surplus: AgentMessage[] = [];
	let left = room;
	let broadcastLeft = broadcastShare;
	for (const item of items) {
		if (item.klass === "person") left -= item.tokens;
	}
	// Broadcast events keep their order: once one is left out, every later one is too. A direct message does not
	// wait for an earlier one that did not fit: a short correction after a long report is the one that matters.
	let broadcastClosed = false;
	// The first record of each class left out, held in its place for the beginning it may show.
	let directCut: QueuedPlan["deliver"][number] | undefined;
	let broadcastCut: QueuedPlan["deliver"][number] | undefined;
	for (const { record, tokens, klass, whole } of items) {
		if (klass === "person") {
			if (!whole && tokens > windowRoom && windowRoom >= QUEUED_MIN_SHOWN_TOKENS) {
				first.push({ record, cutTo: windowRoom });
				surplus.push(record);
			} else {
				first.push({ record });
			}
			continue;
		}
		const broadcast = klass === "broadcast";
		const allowance = broadcast ? (broadcastClosed ? 0 : Math.min(left, broadcastLeft)) : left;
		const into = broadcast ? later : first;
		if (tokens <= allowance) {
			into.push({ record });
			left -= tokens;
			if (broadcast) broadcastLeft -= tokens;
			continue;
		}
		surplus.push(record);
		if (broadcast) broadcastClosed = true;
		if (whole || (broadcast ? broadcastCut : directCut)) continue;
		const slot = { record };
		into.push(slot);
		if (broadcast) broadcastCut = slot;
		else directCut = slot;
	}
	// Only now, so that a long record's beginning takes no room a short one after it fits in whole.
	if (directCut && left >= QUEUED_MIN_SHOWN_TOKENS) {
		directCut.cutTo = left;
		left = 0;
	}
	const broadcastRoom = Math.min(left, broadcastLeft);
	if (broadcastCut && broadcastRoom >= QUEUED_MIN_SHOWN_TOKENS) {
		broadcastCut.cutTo = broadcastRoom;
		broadcastLeft -= broadcastRoom;
	}
	const shown = (entry: QueuedPlan["deliver"][number]) =>
		entry.cutTo !== undefined || (entry !== directCut && entry !== broadcastCut);
	return {
		deliver: [...first, ...later].filter(shown),
		surplus,
		broadcastTokens: broadcastShare - broadcastLeft,
	};
}

function isoTime(timestamp: number | undefined): string {
	return typeof timestamp === "number" && Number.isFinite(timestamp)
		? new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, "Z")
		: "unknown time";
}

function topCounts(values: readonly string[]): string {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	const sorted = [...counts].sort((a, b) => b[1] - a[1]);
	const shown = sorted.slice(0, DIGEST_TOP).map(([value, count]) => `${value} ${count}`);
	if (sorted.length > DIGEST_TOP) shown.push(`${sorted.length - DIGEST_TOP} more`);
	return shown.join("; ");
}

/** The digest a request gets for `surplus` (stored whole, listed by the index entry `indexId`). */
export function queuedDigestMessage(
	surplus: readonly AgentMessage[],
	cutCount: number,
	indexId: string | undefined,
	entryIds: readonly string[] = [],
): CustomMessage {
	const labels = surplus.map(queuedLabel);
	const times = surplus.map(record => record.timestamp).filter((time): time is number => typeof time === "number");
	const url = indexId === undefined ? undefined : queuedReadUrl(indexId);
	const whole = surplus.length - cutCount;
	const lines = [
		`${surplus.length.toLocaleString("en-US")} queued message${surplus.length === 1 ? "" : "s"} did not fit this request${cutCount > 0 ? ` (${cutCount} shown above cut to its beginning)` : ""}: ${whole > 0 ? "they are not in the context" : "their whole texts are not in the context"}, but stored whole in this session.`,
		`From: ${topCounts(labels.map(label => label.sender))}.`,
		`Kinds: ${topCounts(labels.map(label => label.kind))}.`,
		`Time: ${isoTime(Math.min(...times))} to ${isoTime(Math.max(...times))}.`,
		url
			? `Read them with \`read ${url}\`: one document, in order, with a header line per message (sender, kind, time, entry id). Line ranges (\`${url}:1-200\`) and grep work on it.`
			: `Read each with \`read ${queuedReadUrl("<entry id>")}\`; entries: ${entryIds.join(", ")}.`,
	];
	const images = surplus.filter(record => queuedImageCount(record) > 0).length;
	if (images > 0) {
		lines.push(
			`${images.toLocaleString("en-US")} of them held images: the session keeps them, but a read shows only the text.`,
		);
	}
	return {
		role: "custom",
		customType: QUEUED_DIGEST_CUSTOM_TYPE,
		content: lines.join("\n"),
		display: true,
		details: { index: indexId, count: surplus.length, ...(indexId === undefined && { entries: [...entryIds] }) },
		attribution: "agent",
		timestamp: Date.now(),
	};
}

/** The internal URL that reads the records the index entry `indexId` lists. */
export function queuedReadUrl(indexId: string): string {
	return `history://current/queued/${indexId}`;
}

/** The document `history://current/queued/<index id>` reads: each stored record with a header line, in order. */
export function renderQueuedDocument(entries: readonly { id: string; message: AgentMessage }[]): string {
	const parts: string[] = [];
	entries.forEach(({ id, message }, index) => {
		const { sender, kind } = queuedLabel(message);
		parts.push(
			`## ${index + 1}. ${sender} | ${kind} | ${isoTime(message.timestamp)} | entry ${id}`,
			"",
			queuedText(message),
			"",
		);
	});
	return parts.join("\n");
}
