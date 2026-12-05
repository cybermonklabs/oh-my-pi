/**
 * The entry kinds of a message relay extension and of a phase-tracking extension, as two extensions a long role
 * session runs write them, with replays of the readers those extensions run at session start and on the first
 * request, and the carry rules (`registerCarryRule`) that keep their records bounded. Each name is under a prefix,
 * so a test file can use the kinds with rules and another without.
 *
 * The readers, per kind:
 * - the managed-session marker: whether a valid one lies on the branch;
 * - the role claim: the newest valid one on the branch;
 * - handled attempts: every `message_id#attempt`, and every `message_id`, of every branch;
 * - command receipts: of the session's own, the newest per `message_id#attempt`, of every branch;
 * - card deliveries: the newest valid delivery per event on the branch;
 * - the replay ledger: the first `at` of each event recorded on any branch, with each card no record names dated by
 *   its entry, then only those of the last 72 hours; on the branch, the first `at` of each event, else the running
 *   newest message time up to the event's first card;
 * - the replay state: the newest that parses, on any branch;
 * - replay notices: those held and not handed, in the order first held, with the first hold's content;
 * - the consumer state: of the session's own, the newest `resume` and, apart, the newest `follows`;
 * - the phase stall: the newest on the branch whose state a reader knows.
 *
 * Under the rules, the ledger, the card times and the handled attempts are folded into one entry each, which the
 * readers read as the extension's own readers would.
 */
import type { CarryContext, CarryRuleSpec } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

export const HOUR = 3_600_000;
/** How long the replay ledger keeps a delivery. */
export const LEDGER_MS = 72 * HOUR;
const STALL_STATES = new Set(["active", "waiting", "open", "closed", "quiet", "text-call"]);

export interface RelayKinds {
	readonly managed: string;
	readonly roleClaim: string;
	readonly handled: string;
	readonly receipt: string;
	readonly cardDelivered: string;
	readonly replayDelivered: string;
	readonly replayState: string;
	readonly replayNotice: string;
	readonly consumer: string;
	readonly answers: string;
	readonly message: string;
	readonly askReminder: string;
	readonly gate: string;
	readonly gateRecord: string;
	readonly phaseStall: string;
	readonly phaseReminder: string;
}

export function relayKinds(prefix: string): RelayKinds {
	return {
		managed: `${prefix}managed-session`,
		roleClaim: `${prefix}role-claim`,
		handled: `${prefix}handled-attempt`,
		receipt: `${prefix}command-receipt`,
		cardDelivered: `${prefix}card-delivered`,
		replayDelivered: `${prefix}replay-delivered`,
		replayState: `${prefix}replay-state`,
		replayNotice: `${prefix}replay-notice`,
		consumer: `${prefix}consumer-state`,
		answers: `${prefix}answers-sent`,
		message: `${prefix}message`,
		askReminder: `${prefix}ask-reminder`,
		gate: `${prefix}gate`,
		gateRecord: `${prefix}gate-record`,
		phaseStall: `${prefix}phase-stall`,
		phaseReminder: `${prefix}phase-reminder`,
	};
}

type Data = Record<string, unknown>;
const isObject = (value: unknown): value is Data =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The payload of a `custom` entry or a `custom_message` of `customType`. */
function payloadOf(entry: SessionEntry, customType: string): Data | undefined {
	if (entry.type === "custom" && entry.customType === customType) return isObject(entry.data) ? entry.data : undefined;
	if (entry.type === "custom_message" && entry.customType === customType) {
		return isObject(entry.details) ? entry.details : undefined;
	}
	return undefined;
}

const isClaim = (data: Data) =>
	(data.role === null || typeof data.role === "string") &&
	(data.session_id === undefined || typeof data.session_id === "string") &&
	(data.client_instance_id === undefined || typeof data.client_instance_id === "string");
const isReceipt = (data: Data) =>
	typeof data.session_id === "string" &&
	typeof data.message_id === "string" &&
	typeof data.attempt === "number" &&
	typeof data.state === "string";
const isDelivery = (data: Data) =>
	typeof data.event_id === "string" &&
	data.event_id !== "" &&
	typeof data.at === "number" &&
	(data.clock_offset === undefined || typeof data.clock_offset === "number");
const isStall = (data: Data) => typeof data.state === "string" && STALL_STATES.has(data.state);

/** The folded handled attempts, ledger, card times and notices an entry holds, where the rules folded them. */
interface Folded {
	handled?: string[];
	deliveries?: Record<string, { at: number; clock_offset?: number }>;
	ledger?: Record<string, number>;
	/** Events whose record left the ledger, by the record's time, while a card of theirs can still come. */
	seen?: Record<string, number>;
	pathFirst?: Record<string, number>;
	cards?: Record<string, number>;
	/** Events whose first card left `cards`, by its time, while a later card of theirs can still come. */
	pruned?: Record<string, number>;
	positions?: Record<string, number>;
	held?: Record<string, string>;
}
const foldedOf = (data: Data | undefined): Folded | undefined =>
	data && isObject(data.folded) ? (data.folded as Folded) : undefined;

/** What the two extensions read at session start and on the first request, over `entries` and `branch`. */
export function relayReads(
	kinds: RelayKinds,
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	now: number,
	sessionId: string,
	/** The events of the cards a request holds, whose delivery times the first request reads. */
	events: readonly string[],
) {
	const handled = new Set<string>();
	const handledMessages = new Set<string>();
	const receipts = new Map<string, Data>();
	const recorded = new Map<string, number>();
	const seen = new Set<string>();
	const cards = new Map<string, number>();
	let replayState: Data | undefined;
	const held = new Map<string, string>();
	const handed = new Set<string>();
	let resume: unknown;
	let follows: unknown;
	let consumerFound = false;
	// The first replay record and the card position of each event on the branch: a fold, which may lie on another
	// branch than its newest entry's, holds those of the branch's entries it folded.
	const pathFirst = new Map<string, number>();
	const positions = new Map<string, number>();
	for (const entry of entries) {
		const handledData = payloadOf(entry, kinds.handled);
		const folded = foldedOf(handledData);
		if (folded?.handled) for (const key of folded.handled) handled.add(key);
		else if (handledData && typeof handledData.message_id === "string" && typeof handledData.attempt === "number") {
			handled.add(`${handledData.message_id}#${handledData.attempt}`);
		}
		// The accept check looks a receipt up only for a command the stream can still redeliver: within 72 hours.
		const receipt = payloadOf(entry, kinds.receipt);
		if (
			receipt &&
			isReceipt(receipt) &&
			receipt.session_id === sessionId &&
			Date.parse(entry.timestamp) > now - LEDGER_MS
		) {
			receipts.set(`${receipt.message_id}#${receipt.attempt}`, receipt);
		}
		const replay = payloadOf(entry, kinds.replayDelivered);
		const ledger = foldedOf(replay);
		if (ledger?.ledger) {
			for (const [event, at] of Object.entries(ledger.ledger)) if (!recorded.has(event)) recorded.set(event, at);
			for (const event of Object.keys(ledger.seen ?? {})) seen.add(event);
			for (const [event, at] of Object.entries(ledger.pathFirst ?? {}))
				if (!pathFirst.has(event)) pathFirst.set(event, at);
		} else if (replay && typeof replay.event_id === "string" && typeof replay.at === "number") {
			if (!recorded.has(replay.event_id)) recorded.set(replay.event_id, replay.at);
		}
		const card = payloadOf(entry, kinds.message);
		const cardFold = foldedOf(card);
		if (cardFold?.cards) {
			for (const [event, at] of Object.entries(cardFold.cards)) if (!cards.has(event)) cards.set(event, at);
			for (const [event, at] of Object.entries(cardFold.positions ?? {})) {
				if (!positions.has(event)) positions.set(event, at);
			}
		} else if (card && typeof card.event_id === "string" && !cards.has(card.event_id)) {
			cards.set(card.event_id, Date.parse(entry.timestamp));
		}
		const state = payloadOf(entry, kinds.replayState);
		if (state && Array.isArray(state.topics)) replayState = state;
		const notice = payloadOf(entry, kinds.replayNotice);
		const notices = foldedOf(notice)?.held;
		if (notices) {
			for (const [id, content] of Object.entries(notices)) if (!held.has(id)) held.set(id, content);
		} else if (notice && typeof notice.id === "string") {
			if (notice.handed === true) handed.add(notice.id);
			else if (typeof notice.content === "string" && !held.has(notice.id)) held.set(notice.id, notice.content);
		}
	}
	for (const key of handled) handledMessages.add(key.slice(0, key.lastIndexOf("#")));
	for (let index = entries.length - 1; index >= 0; index--) {
		const state = payloadOf(entries[index]!, kinds.consumer);
		if (!state || state.session_id !== sessionId) continue;
		consumerFound = true;
		resume ??= state.resume;
		if (follows === undefined && "follows" in state) follows = state.follows;
		if (resume !== undefined && follows !== undefined) break;
	}
	// The ledger: each event recorded first, each card no record of any age names, of the last 72 hours.
	const ledger = new Map<string, number>(recorded);
	for (const [event, at] of cards)
		if (!recorded.has(event) && !seen.has(event) && !ledger.has(event)) ledger.set(event, at);
	const kept = [...ledger].filter(([, at]) => at > now - LEDGER_MS).map(([event, at]) => `${event}@${at}`);

	// On the branch: the newest valid delivery per event, and the first replay record or the card's position.
	const deliveries = new Map<string, { at: number; clock_offset?: number }>();
	let newest = Number.NEGATIVE_INFINITY;
	let roleClaim: Data | undefined;
	let managed = false;
	let phaseStall: Data | undefined;
	for (const entry of branch) {
		if (entry.type === "message" || entry.type === "custom_message") {
			const stamp = Date.parse(entry.timestamp);
			if (!Number.isNaN(stamp)) newest = Math.max(newest, stamp);
		}
		const delivered = payloadOf(entry, kinds.cardDelivered);
		const deliveredFold = foldedOf(delivered);
		if (deliveredFold?.deliveries) {
			for (const [event, delivery] of Object.entries(deliveredFold.deliveries)) deliveries.set(event, delivery);
		} else if (delivered && isDelivery(delivered)) {
			const delivery: { at: number; clock_offset?: number } = { at: delivered.at as number };
			if (typeof delivered.clock_offset === "number") delivery.clock_offset = delivered.clock_offset;
			deliveries.set(delivered.event_id as string, delivery);
		}
		const replay = payloadOf(entry, kinds.replayDelivered);
		if (replay && !foldedOf(replay) && typeof replay.event_id === "string" && typeof replay.at === "number") {
			if (!pathFirst.has(replay.event_id)) pathFirst.set(replay.event_id, replay.at);
		}
		const card = payloadOf(entry, kinds.message);
		if (card && !foldedOf(card) && typeof card.event_id === "string" && !positions.has(card.event_id)) {
			if (Number.isFinite(newest)) positions.set(card.event_id, newest);
		}
		const claim = payloadOf(entry, kinds.roleClaim);
		if (claim && isClaim(claim)) roleClaim = claim;
		const marker = payloadOf(entry, kinds.managed);
		if (marker && typeof marker.session_id === "string") managed = true;
		const stall = payloadOf(entry, kinds.phaseStall);
		if (stall && isStall(stall)) phaseStall = stall;
	}
	return {
		handledAttempts: [...handled].sort(),
		handledMessages: [...handledMessages].sort(),
		receipts: [...receipts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		ledger: kept.sort(),
		replayState,
		heldNotices: [...held].filter(([id]) => !handed.has(id)),
		consumer: consumerFound ? { resume, follows: follows ?? {} } : undefined,
		roleClaim,
		managed,
		phaseStall,
		cardTimes: events.map(event => [
			event,
			deliveries.get(event) ?? null,
			pathFirst.get(event) ?? positions.get(event) ?? null,
		]),
	};
}

/** `entry`'s payload with `folded` set: a fold's result keeps the frame of the newest entry it folded. */
function withFolded(entry: SessionEntry, folded: Folded): SessionEntry {
	if (entry.type === "custom") return { ...entry, data: { folded } };
	if (entry.type === "custom_message") return { ...entry, content: "", details: { folded } };
	return entry;
}

/** The entries of a map whose values hold times later than `after`. */
function recent<T>(map: Record<string, T>, time: (value: T) => number, after: number): Record<string, T> {
	return Object.fromEntries(Object.entries(map).filter(([, value]) => time(value) > after));
}

/**
 * The carry rules the two extensions declare for their kinds: newest valid records where a reader takes the newest
 * valid one, per-session filters and computed keys where a reader keys so, nothing for kinds no reader reads, and
 * folds of the 72-hour ledger, the card times and the handled attempts into one entry each.
 */
export function relayRules(kinds: RelayKinds): [string, CarryRuleSpec][] {
	const at = (entry: SessionEntry, customType: string) => payloadOf(entry, customType);
	return [
		[kinds.managed, { rule: "newest-on-path", accepts: e => typeof at(e, kinds.managed)?.session_id === "string" }],
		[
			kinds.roleClaim,
			{ rule: "newest-on-path", accepts: e => isObject(at(e, kinds.roleClaim)) && isClaim(at(e, kinds.roleClaim)!) },
		],
		[
			kinds.handled,
			{
				rule: "newest",
				accepts: e => {
					const data = at(e, kinds.handled);
					return (
						foldedOf(data) !== undefined ||
						(typeof data?.message_id === "string" && typeof data.attempt === "number")
					);
				},
				fold: (kept, entry) => {
					const handled = new Set(foldedOf(kept && at(kept, kinds.handled))?.handled ?? []);
					const data = at(entry, kinds.handled)!;
					handled.add(`${data.message_id}#${data.attempt}`);
					return withFolded(entry, { handled: [...handled] });
				},
			},
		],
		[
			kinds.receipt,
			{
				rule: "newest",
				accepts: (e, context) => {
					const data = at(e, kinds.receipt);
					return isObject(data) && isReceipt(data) && data.session_id === context.sessionId;
				},
				key: e => {
					const data = at(e, kinds.receipt)!;
					return `${data.message_id}#${data.attempt}`;
				},
				// The accept check reads a receipt only for a command the stream can still redeliver.
				maxAgeMs: LEDGER_MS,
			},
		],
		[
			kinds.cardDelivered,
			{
				rule: "newest-on-path",
				accepts: e => {
					const data = at(e, kinds.cardDelivered);
					return foldedOf(data) !== undefined || (isObject(data) && isDelivery(data));
				},
				fold: (kept, entry, context: CarryContext) => {
					const deliveries = { ...foldedOf(kept && at(kept, kinds.cardDelivered))?.deliveries };
					const data = at(entry, kinds.cardDelivered)!;
					deliveries[data.event_id as string] = {
						at: data.at as number,
						...(typeof data.clock_offset === "number" && { clock_offset: data.clock_offset }),
					};
					return withFolded(entry, { deliveries: recent(deliveries, d => d.at, context.now - LEDGER_MS) });
				},
			},
		],
		[
			kinds.replayDelivered,
			{
				rule: "newest",
				accepts: e => {
					const data = at(e, kinds.replayDelivered);
					return (
						foldedOf(data) !== undefined || (typeof data?.event_id === "string" && typeof data.at === "number")
					);
				},
				fold: (kept, entry, context) => {
					const previous = foldedOf(kept && at(kept, kinds.replayDelivered));
					const ledger = { ...previous?.ledger };
					const pathFirst = { ...previous?.pathFirst };
					const seen = { ...previous?.seen };
					const data = at(entry, kinds.replayDelivered)!;
					const event = data.event_id as string;
					if (!(event in ledger) && !(event in seen)) ledger[event] = data.at as number;
					if (context.onPath && !(event in pathFirst)) pathFirst[event] = data.at as number;
					const after = context.now - LEDGER_MS;
					for (const [old, time] of Object.entries(ledger)) {
						if (time > after) continue;
						delete ledger[old];
						seen[old] = time;
					}
					// A card of an event comes within the stream's 72 hours of its record, and the ledger keeps 72 hours of
					// cards: an event whose record is 144 hours old has no card the ledger could add.
					return withFolded(entry, {
						ledger,
						seen: recent(seen, t => t, after - LEDGER_MS),
						pathFirst: recent(pathFirst, t => t, after),
					});
				},
			},
		],
		[kinds.replayState, { rule: "newest", accepts: e => Array.isArray(at(e, kinds.replayState)?.topics) }],
		[
			kinds.replayNotice,
			{
				// The notices still held, in the order first held: the writer holds a notice once and hands it at most once.
				rule: "newest",
				accepts: e => {
					const data = at(e, kinds.replayNotice);
					return foldedOf(data) !== undefined || typeof data?.id === "string";
				},
				fold: (kept, entry) => {
					const held = { ...foldedOf(kept && at(kept, kinds.replayNotice))?.held };
					const data = at(entry, kinds.replayNotice)!;
					const id = data.id as string;
					if (data.handed === true) delete held[id];
					else if (typeof data.content === "string" && !(id in held)) held[id] = data.content;
					return withFolded(entry, { held });
				},
			},
		],
		[
			kinds.consumer,
			{
				rule: "newest",
				accepts: (e, context) => at(e, kinds.consumer)?.session_id === context.sessionId,
				key: e => {
					const data = at(e, kinds.consumer)!;
					return [...(data.resume !== undefined ? ["resume"] : []), ...("follows" in data ? ["follows"] : [])];
				},
			},
		],
		[kinds.answers, { rule: "all-on-path", limit: 4 }],
		[
			kinds.message,
			{
				rule: "newest",
				accepts: e => {
					const data = at(e, kinds.message);
					return foldedOf(data) !== undefined || typeof data?.event_id === "string";
				},
				fold: (kept, entry, context) => {
					const previous = foldedOf(kept && at(kept, kinds.message));
					const cards = { ...previous?.cards };
					const positions = { ...previous?.positions };
					const seen = { ...previous?.pruned };
					const event = at(entry, kinds.message)!.event_id as string;
					if (!(event in cards) && !(event in seen)) cards[event] = Date.parse(entry.timestamp);
					if (context.onPath && context.pathTime !== undefined && !(event in positions)) {
						positions[event] = context.pathTime;
					}
					const after = context.now - LEDGER_MS;
					for (const [old, time] of Object.entries(cards)) {
						if (time > after) continue;
						delete cards[old];
						seen[old] = time;
					}
					// A later card of an event comes within 72 hours of its first: one 144 hours old has none to come.
					return withFolded(entry, {
						cards,
						pruned: recent(seen, t => t, after - LEDGER_MS),
						positions: recent(positions, t => t, after),
					});
				},
			},
		],
		[kinds.askReminder, { rule: "none" }],
		[kinds.gate, { rule: "none" }],
		[kinds.gateRecord, { rule: "none" }],
		[
			kinds.phaseStall,
			{
				rule: "newest-on-path",
				accepts: e => isObject(at(e, kinds.phaseStall)) && isStall(at(e, kinds.phaseStall)!),
			},
		],
		[kinds.phaseReminder, { rule: "none" }],
	];
}
