/**
 * What the generated sessions of `resume-record-composition.test.ts` read of the bounded reducers' own states, by the
 * fields each one's fold from every entry keeps in memory and a bound leaves out: the keys a state dropped before a
 * cut, the keys a later entry touches, whether a fenced read asked for a key the state dropped or one it only answers
 * as possibly dropped, and the cause of each read `core.memory-transcript` makes past its bound.
 */
import { createHash } from "node:crypto";
import {
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import {
	MEMORY_ACCEPTED_UNSURE,
	MEMORY_ENTITIES_BEFORE_UNION,
	MEMORY_ENTITIES_REFUSED,
	MEMORY_ENTITIES_UNSETTLED,
	MEMORY_FIRST_APPEND,
	MEMORY_REFUSED_DROPPED,
	type MemoryTranscriptQuery,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { fromCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import {
	MEMORY_RECALL_ENTRY_TYPE,
	MEMORY_RECALL_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { DATE_CWD_REMINDER_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { AnySessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	entryUsage,
	type PackedOrigins,
	USAGE_ORIGIN_BUCKET,
	unpackOrigins,
} from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { IRC_ROSTER_ENTRY } from "@oh-my-pi/pi-coding-agent/task/irc-roster-records";
import { VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { isRecord } from "@oh-my-pi/pi-utils";
import { cardEventKey, cardTimesRows, KEPT_TODO_BYTES } from "./plugin-states";
import type { ReplayDoubtOracle } from "./resume-replay/doubt-oracle";
import type { ReplayPositionOracle } from "./resume-replay/position-oracle";

/**
 * The reducers whose keys leave their state one by one, and come back: for each, a key it dropped must be touched again
 * in the generated sessions.
 */
export const TOUCHED_AGAIN_REDUCERS = [
	"core.date-cwd-placements",
	"core.subagent-irc-rosters",
	"core.vibe-lifecycle",
	"core.memory-transcript",
	"core.memory-recall",
	"core.usage",
	"core.model-context",
	"pi-envoy.card-times",
	"pi-envoy.held-notices",
	"pi-legion.workspace-notices",
] as const;

/** Of {@link TOUCHED_AGAIN_REDUCERS}, those whose keys only a memory backend's records name. */
export const MEMORY_REDUCERS: readonly string[] = ["core.memory-transcript", "core.memory-recall"];

/**
 * The most bytes of JSON the record's state of a reducer without a `bound` may hold, for one whose code keeps a state
 * within a fixed size: no bound trims such a state, so a fold that keeps more shows only here.
 * `pi-envoy.todo-plan` keeps {@link KEPT_TODO_BYTES} of a to-do list's tasks and three facts of it,
 * `pi-legion.vendor-base-record` one SHA-256 in hex, or null, and `pi-legion.first-task` one flag.
 */
export const FIXED_STATE_MAX_BYTES: Readonly<Record<string, number>> = {
	"pi-envoy.todo-plan":
		KEPT_TODO_BYTES +
		Buffer.byteLength(
			JSON.stringify({
				plan: { entries: [], omitted: Number.MAX_SAFE_INTEGER, finished: false },
				followed: false,
			}),
		),
	"pi-legion.vendor-base-record": Buffer.byteLength(JSON.stringify({ key: "0".repeat(64) })),
	"pi-legion.first-task": Buffer.byteLength(JSON.stringify({ given: false })),
};

const stringsOf = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const keysOf = (value: unknown): string[] =>
	value instanceof Map ? [...value.keys()].filter((key): key is string => typeof key === "string") : [];

const customData = (entry: SessionEntry, type: string): Record<string, unknown> | undefined =>
	entry.type === "custom" && entry.customType === type && isRecord(entry.data) ? entry.data : undefined;

const messageDetails = (entry: SessionEntry, type: string): Record<string, unknown> | undefined =>
	entry.type === "custom_message" && entry.customType === type && isRecord(entry.details) ? entry.details : undefined;

/**
 * The seven bits `key` sets in a Bloom filter of `size` bits: the first seven big-endian words of the SHA-256 of its
 * UTF-8 bytes, of `wordBytes` bytes each, each modulo `size`. The plugins' filters and `core.subagent-irc-rosters`'
 * take 32-bit words; `core.memory-recall`'s and `core.date-cwd-placements`' 16-bit words.
 */
function filterBits(key: string, size: number, wordBytes: 2 | 4): number[] {
	const digest = createHash("sha256").update(key, "utf8").digest();
	return Array.from({ length: 7 }, (_, word) =>
		wordBytes === 4 ? digest.readUInt32BE(word * 4) % size : digest.readUInt16BE(word * 2) % size,
	);
}

/**
 * Whether the Bloom filter `filter` (base64; its size is its byte length) holds `key`, read from its bits by the test
 * rather than by the reducer that fenced: the hit a fence of a key no bound dropped needs.
 */
function filterHolds(filter: unknown, key: string, wordBytes: 2 | 4): boolean {
	if (typeof filter !== "string" || filter === "") return false;
	const bytes = Buffer.from(filter, "base64");
	return filterBits(key, bytes.length * 8, wordBytes).every(bit => ((bytes[bit >> 3] ?? 0) & (1 << (bit & 7))) !== 0);
}

/** Whether a slice of `slices` (`[through, count, filter]` each, as pi-envoy's card readers keep them) holds `key`. */
const slicesHold = (slices: unknown, key: string): boolean =>
	Array.isArray(slices) && slices.some(slice => Array.isArray(slice) && filterHolds(slice[2], key, 4));

/** The key `core.memory-transcript` keeps a refused operation by: its document and its operation id. */
const operationKey = (documentCodes: unknown, operationCodes: unknown): string | undefined =>
	Array.isArray(documentCodes) && Array.isArray(operationCodes)
		? `${fromCodes(documentCodes as number[])}\u0000${fromCodes(operationCodes as number[])}`
		: undefined;

/** The origins a usage state counted, packed as a record stores them or decoded as a fold holds them. */
export function usageOrigins(state: unknown): Set<string> {
	if (!isRecord(state) || !isRecord(state.origins)) return new Set();
	const { origins } = state;
	if (isRecord(origins.older) && isRecord(origins.newer)) {
		// A stored state's two buckets, which `unpackOrigins` validates as it reads them.
		const buckets = [origins.older, origins.newer] as unknown as PackedOrigins[];
		return new Set(buckets.flatMap(packed => Object.keys(unpackOrigins(packed) ?? {})));
	}
	return new Set(Object.keys(origins));
}

/**
 * The keys `reducer`'s state `full`, folded from `init()` over `entries` (those before a cut), shows dropped: those a
 * step moved out of what its bound keeps, by the in-memory field the fold keeps of them. `core.model-context` has none
 * here: its dropped key is a rollover request a record keeps as a stub.
 */
export function droppedKeys(reducer: string, full: unknown, entries: readonly SessionEntry[]): string[] {
	if (!isRecord(full)) return [];
	switch (reducer) {
		case "core.date-cwd-placements": {
			const kept = new Set(
				(Array.isArray(full.placements) ? full.placements : []).flatMap(item =>
					isRecord(item) && isRecord(item.placement) ? [String(item.placement.conversation)] : [],
				),
			);
			const all = (Array.isArray(full.all) ? full.all : []).flatMap(placement =>
				isRecord(placement) ? [String(placement.conversation)] : [],
			);
			return [...new Set(all)].filter(conversation => !kept.has(conversation));
		}
		case "core.subagent-irc-rosters":
			return keysOf(full.displaced);
		case "core.vibe-lifecycle":
			return stringsOf(full.dropped);
		case "core.memory-transcript": {
			const kept = new Set<string>();
			for (const document of Array.isArray(full.documents) ? full.documents : []) {
				if (!isRecord(document)) continue;
				for (const operation of stringsOf(document.refused)) kept.add(`${document.documentId}\u0000${operation}`);
			}
			const refused = new Set<string>();
			for (const entry of entries) {
				const data = customData(entry, HINDSIGHT_APPEND_ENTRY_TYPE);
				const key = data?.refused === true && operationKey(data.documentCodes, data.lastOperationCodes);
				if (key && !kept.has(key)) refused.add(key);
			}
			return [...refused];
		}
		case "core.memory-recall": {
			const displaced = isRecord(full.displaced) && isRecord(full.displaced.scopes) ? full.displaced.scopes : {};
			const texts = isRecord(full.texts) ? full.texts : {};
			return Object.keys(displaced).filter(text => !Object.hasOwn(texts, text));
		}
		case "core.usage": {
			const counted = typeof full.counted === "number" ? full.counted : 0;
			const oldestKept = Math.floor(counted / USAGE_ORIGIN_BUCKET) - 1;
			const origins = isRecord(full.origins) ? full.origins : {};
			return Object.entries(origins).flatMap(([origin, bucket]) =>
				typeof bucket === "number" && bucket < oldestKept ? [origin] : [],
			);
		}
		case "pi-envoy.card-times": {
			const rows = cardTimesRows(full.rows)!;
			const whole = isRecord(full.whole) ? full.whole : {};
			const named = new Set([...keysOf(whole.deliveries), ...keysOf(whole.ledger), ...keysOf(whole.positions)]);
			return [...named].filter(event => !rows.has(cardEventKey(event)));
		}
		case "pi-envoy.held-notices": {
			const handed = new Set(stringsOf(full.handed));
			return stringsOf(full.displaced).filter(id => !handed.has(id));
		}
		case "pi-legion.workspace-notices": {
			const ids = new Set(stringsOf(full.ids));
			return stringsOf(full.displaced).filter(id => !ids.has(id));
		}
		default:
			return [];
	}
}

/** The keys of `reducer` that `entry` names, as {@link droppedKeys} names them. */
export function touchedKeys(reducer: string, entry: SessionEntry): string[] {
	switch (reducer) {
		case "core.date-cwd-placements": {
			const conversation = customData(entry, DATE_CWD_REMINDER_CUSTOM_TYPE)?.conversation;
			return typeof conversation === "string" ? [conversation] : [];
		}
		case "core.subagent-irc-rosters": {
			const block = customData(entry, IRC_ROSTER_ENTRY)?.block;
			return typeof block === "string" ? [block] : [];
		}
		case "core.vibe-lifecycle": {
			const data = customData(entry, VIBE_LIFECYCLE_CUSTOM_TYPE);
			return typeof data?.ownerId === "string" && typeof data.parentSessionId === "string"
				? [`${data.ownerId}\u0000${data.parentSessionId}`]
				: [];
		}
		case "core.memory-transcript": {
			const claim = customData(entry, HINDSIGHT_APPEND_PENDING_ENTRY_TYPE);
			const marker = customData(entry, HINDSIGHT_APPEND_ENTRY_TYPE);
			const key = claim
				? operationKey(claim.documentCodes, claim.operationCodes)
				: marker && operationKey(marker.documentCodes, marker.lastOperationCodes);
			return key ? [key] : [];
		}
		case "core.memory-recall": {
			const text =
				customData(entry, MEMORY_RECALL_ENTRY_TYPE)?.text ??
				(entry.type === "custom_message" && entry.customType === MEMORY_RECALL_MESSAGE_TYPE
					? entry.content
					: undefined);
			return typeof text === "string" ? [text] : [];
		}
		case "core.usage":
			return entry.copyOf !== undefined && entryUsage(entry) !== undefined ? [entry.copyOf] : [];
		case "pi-envoy.card-times": {
			const event =
				messageDetails(entry, "envoy-message")?.event_id ??
				customData(entry, "envoy-card-delivered")?.event_id ??
				customData(entry, "envoy-replay-delivered")?.event_id;
			return typeof event === "string" ? [event] : [];
		}
		case "pi-envoy.held-notices": {
			const id = customData(entry, "envoy-replay-notice")?.id;
			return typeof id === "string" ? [id] : [];
		}
		case "pi-legion.workspace-notices": {
			const id = messageDetails(entry, "legion-workspace-recreated")?.id;
			return typeof id === "string" ? [id] : [];
		}
		default:
			return [];
	}
}

/** Whether a fenced read asked for a key its state dropped, or one it only answers as possibly dropped. */
export type DroppedOrMaybe = "dropped" | "maybe dropped";

/** What {@link classifyFence} reads. */
export interface FencedRead {
	readonly reducer: AnySessionReducer;
	/** The fence's operation: `read <reducer> (<what>)`. */
	readonly operation: string;
	readonly query: unknown;
	/** The reducer's state at the read: the record's state folded over the entries from its cut on. */
	readonly bounded: unknown;
	/** Its state folded from `init()` over every entry, with what its fold keeps in memory of the keys it dropped. */
	readonly full: unknown;
	readonly now: number;
	/** The entries before the record's cut, and from it on. */
	readonly beforeCut: readonly SessionEntry[];
	readonly tail: readonly SessionEntry[];
}

/**
 * Whether the fenced read `read` asked for a key or query that its state at the read dropped ("dropped": the fold from
 * every entry holds what it needs and the state does not), or one the state answers as possibly dropped though it did
 * not drop it ("maybe dropped": a hit, read from the state's bits by {@link filterHolds}, in its filter of dropped keys
 * or slices, or for `core.usage` a copy at or after the record's cut of an origin no entry before the cut counted,
 * where the state holds fewer origins than it counted); undefined for a fence of no key a bound dropped, which the
 * check fails.
 */
export function classifyFence(read: FencedRead): DroppedOrMaybe | undefined {
	const { reducer, operation, query, bounded, full, now, beforeCut, tail } = read;
	if (!isRecord(full) || !isRecord(bounded)) return undefined;
	const named = (pattern: RegExp) => pattern.exec(operation)?.[1];
	switch (reducer.id) {
		case "core.model-context":
			// Each of its fences reads an entry from before the cut, which its bound keeps by its place only or not at all.
			return "dropped";
		case "core.vibe-lifecycle":
			// A scope the state lists as dropped, by its key: no filter.
			return operation.includes("a scope the state dropped") ? "dropped" : undefined;
		case "core.usage": {
			if (!operation.includes("a copy names an origin")) return "dropped";
			// A copy fences only where the record kept fewer origins than it had counted, by the state's own counts.
			if (typeof bounded.counted !== "number" || usageOrigins(bounded).size >= bounded.counted) return undefined;
			const before = new Set(
				beforeCut.flatMap(entry => (entryUsage(entry) === undefined ? [] : [entry.copyOf ?? entry.id])),
			);
			const held = usageOrigins(bounded);
			const copies = tail.filter(
				entry => entry.copyOf !== undefined && entryUsage(entry) !== undefined && !held.has(entry.copyOf),
			);
			if (copies.some(entry => before.has(entry.copyOf!))) return "dropped";
			return copies.length > 0 ? "maybe dropped" : undefined;
		}
		case "core.subagent-irc-rosters": {
			const block = named(/the roster of block (\S+), which/);
			if (block === undefined) return undefined;
			if (full.displaced instanceof Map && full.displaced.has(block)) return "dropped";
			return filterHolds(bounded.filter, block, 4) ? "maybe dropped" : undefined;
		}
		case "core.memory-recall": {
			if (operation.includes("a hidden recall message repeats")) {
				// A hidden message whose text no recall the record dropped recorded: its text is the filter's false hit.
				const displaced = isRecord(full.displaced) ? full.displaced : {};
				const unresolved = isRecord(displaced.unresolved) ? displaced.unresolved : undefined;
				if (unresolved === undefined || unresolved.at !== full.unknown) return "dropped";
				return typeof unresolved.text === "string" && filterHolds(bounded.seen, unresolved.text, 2)
					? "maybe dropped"
					: undefined;
			}
			if (!operation.includes("a recall text from before the cut") || !isRecord(query)) return undefined;
			const texts = isRecord(bounded.texts) ? bounded.texts : {};
			const displaced = isRecord(full.displaced) && isRecord(full.displaced.scopes) ? full.displaced.scopes : {};
			// The text the read fenced at: the first one the state's own filter may hold, asked alone.
			for (const text of stringsOf(query.texts)) {
				if (Object.hasOwn(texts, text)) continue;
				try {
					reducer.read(bounded, now, { ...query, texts: [text] } as never);
				} catch {
					if (Object.hasOwn(displaced, text)) return "dropped";
					return filterHolds(bounded.seen, text, 2) ? "maybe dropped" : undefined;
				}
			}
			return undefined;
		}
		case "core.date-cwd-placements": {
			if (!isRecord(query)) return undefined;
			const kept = (Array.isArray(bounded.placements) ? bounded.placements : []).flatMap(item =>
				isRecord(item) && isRecord(item.placement) ? [item.placement] : [],
			);
			const all = (Array.isArray(full.all) ? full.all : []).filter(isRecord);
			let field: "conversation" | "firstTurn";
			let value: unknown;
			if (operation.includes("a first-turn digest the bound may have dropped")) {
				[field, value] = ["firstTurn", query.digest];
			} else if (operation.includes("a conversation the bound may have dropped")) {
				[field, value] = ["conversation", query.root];
			} else if (operation.includes("a conversation whose older placements may have left")) {
				// The conversation the read resolved: the root's own, or that of the newest kept placement of the digest.
				field = "conversation";
				value = kept.some(placement => placement.conversation === query.root && placement.turn === query.root)
					? query.root
					: kept.findLast(placement => placement.firstTurn === query.digest)?.conversation;
			} else return undefined;
			const count = (placements: readonly Record<string, unknown>[]) =>
				placements.filter(placement => placement[field] === value).length;
			if (count(all) > count(kept)) return "dropped";
			const key = `${field === "firstTurn" ? "digest" : "conversation"}\u0000${String(value)}`;
			return filterHolds(bounded.dropped, key, 2) ? "maybe dropped" : undefined;
		}
		case "pi-envoy.card-times": {
			const event = named(/card event (\S+), displaced/);
			if (event === undefined) return undefined;
			const key = cardEventKey(event);
			// A row the state started again after a slice held its event: the entries before it are dropped.
			if (cardTimesRows(bounded.rows)?.get(key) === true) return "dropped";
			const whole = isRecord(full.whole) ? full.whole : {};
			if ([whole.deliveries, whole.ledger, whole.positions].some(map => map instanceof Map && map.has(event))) {
				return "dropped";
			}
			return slicesHold(bounded.slices, key) ? "maybe dropped" : undefined;
		}
		case "pi-envoy.card-reads": {
			const card = named(/card (\S+) before its retained ids/);
			if (card === undefined) return undefined;
			if (beforeCut.some(entry => messageDetails(entry, "envoy-message")?.envoyCard === card)) return "dropped";
			return slicesHold(bounded.slices, card) ? "maybe dropped" : undefined;
		}
		case "pi-envoy.held-notices": {
			const id = named(/whether notice (\S+) was handed/);
			if (id === undefined) return undefined;
			if (stringsOf(full.displaced).includes(id)) return "dropped";
			return filterHolds(bounded.dropped, id, 4) ? "maybe dropped" : undefined;
		}
		case "pi-legion.workspace-notices": {
			const id = named(/whether notice (\S+) is among/);
			if (id === undefined) return undefined;
			if (stringsOf(full.displaced).includes(id) && !stringsOf(bounded.ids).includes(id)) return "dropped";
			return filterHolds(bounded.dropped, id, 4) ? "maybe dropped" : undefined;
		}
		case "pi-legion.trial-journal": {
			const key = named(/whether trial record (\S+) is among/);
			if (key === undefined) return undefined;
			if (stringsOf(full.displaced).includes(key) && !stringsOf(bounded.keys).includes(key)) return "dropped";
			return filterHolds(bounded.dropped, key, 4) ? "maybe dropped" : undefined;
		}
		default:
			return undefined;
	}
}

/**
 * The cause, among those the check allows, of a read `core.memory-transcript` made past its bound with `operation`
 * for `query`, decided from the recorded markers and pending records by the replay's oracles stepped over every entry
 * up to the read; undefined where none of them holds, which the check fails.
 */
export function memoryFenceCause(
	operation: string,
	query: MemoryTranscriptQuery | undefined,
	doubts: ReplayDoubtOracle,
	positions: ReplayPositionOracle,
): string | undefined {
	const scope = query?.scope;
	if (scope === undefined) return undefined;
	const position = positions.snapshot(scope);
	if (operation.includes(MEMORY_FIRST_APPEND)) {
		return position.rawPosition.kind === "none" ? "a scope's first append with no position" : undefined;
	}
	if (
		operation.includes(`a marker of ${scope} names an entry from before the cut`) ||
		operation.includes(`a pending record of ${scope} names an entry from before the cut`)
	) {
		return position.markerUnknown || position.pendingUnknown
			? "an unknown position or pending entry, by the per-role hold"
			: undefined;
	}
	if (query?.documentId === undefined) return undefined;
	const { causes } = doubts.assess(query);
	const snapshot = doubts.snapshot(scope, query.documentId);
	const sure = snapshot.pending.some(claim => !claim.doubtful) || (snapshot.accepted && !snapshot.acceptedUnsure);
	if (operation.includes(MEMORY_REFUSED_DROPPED)) {
		return snapshot.pending.some(claim => claim.doubtful) && (!sure || causes.includes("pending-doubt"))
			? "a pending doubtful claim, until a marker of its own operation settles it"
			: undefined;
	}
	if (operation.includes(MEMORY_ACCEPTED_UNSURE)) {
		return snapshot.acceptedDoubt > 0 && (!sure || causes.includes("accepted-doubt"))
			? "an accepted doubt, until a later union covers a later claim"
			: undefined;
	}
	if (operation.includes("whether an append document holds a claim the bank kept")) {
		return causes.includes("written-doubt")
			? "the written-claim read, while no sure pending claim or sure acceptance answers it"
			: undefined;
	}
	if (operation.includes(MEMORY_ENTITIES_UNSETTLED)) {
		return causes.includes("unsettled-claims") ? "a marker without an entity union" : undefined;
	}
	if (operation.includes(MEMORY_ENTITIES_REFUSED)) {
		return causes.includes("refused-covered") ? "a marker refusing an operation already in a union" : undefined;
	}
	if (operation.includes(MEMORY_ENTITIES_BEFORE_UNION)) {
		return causes.includes("request-before-union") ? "a document request older than the covered claims" : undefined;
	}
	return undefined;
}
