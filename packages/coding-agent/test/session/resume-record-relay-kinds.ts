/**
 * The entry kinds of a message relay extension and of a phase-tracking extension, as two extensions a long role
 * session runs write them, with replays of the readers those extensions run at session start and on the first
 * request, the carry rules (`registerCarryRule`) they declare for the kinds a reader takes the newest of, and the
 * session reducer (`registerSessionReducer`) they declare for the readers that fold many entries. Each name is under
 * a prefix, so a test file can use the kinds with rules and another without.
 *
 * The readers, per kind:
 * - the managed-session marker: whether a valid one lies on the branch;
 * - the role claim: the newest valid one on the branch;
 * - handled attempts: each `message_id#attempt` first handled in the replay's 72 hours, and their `message_id`s, of
 *   every branch; and for each attempt a request names, whether it was handled at any time;
 * - command receipts: of the session's own, the newest per `message_id#attempt`, of every branch;
 * - card deliveries: the newest valid delivery per event on the branch;
 * - the replay ledger: the first `at` of each event recorded on any branch, with each card no record names dated by
 *   its entry, then only those of the last 72 hours; on the branch, the first `at` of each event, else the running
 *   newest message time up to the event's first card;
 * - the replay state: the newest that parses, on any branch;
 * - replay notices: those held and not handed, in the order first held, with the first hold's content;
 * - the consumer state: of the session's own, the newest `resume` and, apart, the newest `follows`;
 * - the phase stall: the newest on the branch whose state a reader knows;
 * - answers sent: the records on the branch that name a message of the request.
 *
 * The reducer ({@link relayReducer}) serves the handled attempts, the ledger, the card times, the held notices and the
 * answers sent; it keeps what the readers' 72-hour window holds and the newest four answers sent.
 */
import type { CarryRuleSpec } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { pastReducerBound, type SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mayHaveDropped, withDropped } from "./evicted-filter";

export const HOUR = 3_600_000;
/** How long the replay ledger keeps a delivery. */
export const LEDGER_MS = 72 * HOUR;
/** The answers-sent records the relay's reducer keeps from before a record's cut, the newest. */
export const ANSWERS_KEPT = 4;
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

/** The payload of a `custom` entry or a `custom_message` of `customType`. */
function payloadOf(entry: SessionEntry, customType: string): Data | undefined {
	if (entry.type === "custom" && entry.customType === customType) return isRecord(entry.data) ? entry.data : undefined;
	if (entry.type === "custom_message" && entry.customType === customType) {
		return isRecord(entry.details) ? entry.details : undefined;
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

type Delivery = { at: number; clock_offset?: number };

/** What the two extensions read at session start and on the first request. */
export interface RelayReads {
	/** The `message_id#attempt` keys first handled in the replay's 72 hours, and their message ids. */
	handledAttempts: string[];
	handledMessages: string[];
	/** For each attempt {@link RelayAsk.attempts} names: whether any branch handled it, at any time. */
	attemptsHandled: boolean[];
	receipts: [string, Data][];
	ledger: string[];
	replayState: Data | undefined;
	heldNotices: [string, string][];
	consumer: { resume: unknown; follows: unknown } | undefined;
	roleClaim: Data | undefined;
	managed: boolean;
	phaseStall: Data | undefined;
	/** Per event of the request: its newest delivery on the branch, and its first record or card position there. */
	cardTimes: [string, Delivery | null, number | null][];
	/** The answers-sent records on the branch that name a message of the request ({@link RelayAsk.anchors}). */
	answers: { after: string; blocks: unknown[] }[];
}

/** What a request asks the relay's readers beside its cards: the messages it holds, and the attempts it checks. */
export interface RelayAsk {
	/** The request's messages, as `role\ntimestamp`: the answers-sent records naming one of them are read. */
	readonly anchors?: readonly string[];
	/** Redelivered `message_id#attempt` keys, each checked for whether it was handled. */
	readonly attempts?: readonly string[];
}

/** The `timestamp` of an answers-sent anchor (`role\ntimestamp`). */
function anchorTime(anchor: string): number {
	return Number(anchor.slice(anchor.lastIndexOf("\n") + 1));
}

/** An answers-sent record as the reader takes it. */
function answerOf(entry: SessionEntry, kinds: RelayKinds): { after: string; blocks: unknown[] } | undefined {
	if (entry.type !== "custom" || entry.customType !== kinds.answers || !isRecord(entry.data)) return undefined;
	const { after, blocks } = entry.data;
	return typeof after === "string" && Array.isArray(blocks) ? { after, blocks } : undefined;
}

/** The `message_id#attempt` a handled-attempt record names. */
function handledKey(entry: SessionEntry, kinds: RelayKinds): string | undefined {
	const data = payloadOf(entry, kinds.handled);
	return data && typeof data.message_id === "string" && typeof data.attempt === "number"
		? `${data.message_id}#${data.attempt}`
		: undefined;
}

/** What the two extensions read at session start and on the first request, over `entries` and `branch`. */
export function relayReads(
	kinds: RelayKinds,
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	now: number,
	sessionId: string,
	/** The events of the cards a request holds, whose delivery times the first request reads. */
	events: readonly string[],
	ask: RelayAsk = {},
): RelayReads {
	const window = now - LEDGER_MS;
	const handled = new Map<string, number>();
	const receipts = new Map<string, Data>();
	const recorded = new Map<string, number>();
	const cards = new Map<string, number>();
	let replayState: Data | undefined;
	const held = new Map<string, string>();
	const handed = new Set<string>();
	let resume: unknown;
	let follows: unknown;
	let consumerFound = false;
	for (const entry of entries) {
		const key = handledKey(entry, kinds);
		if (key !== undefined && !handled.has(key)) handled.set(key, Date.parse(entry.timestamp));
		// The accept check looks a receipt up only for a command the stream can still redeliver: within 72 hours.
		const receipt = payloadOf(entry, kinds.receipt);
		if (receipt && isReceipt(receipt) && receipt.session_id === sessionId && Date.parse(entry.timestamp) > window) {
			receipts.set(`${receipt.message_id}#${receipt.attempt}`, receipt);
		}
		const replay = payloadOf(entry, kinds.replayDelivered);
		if (replay && typeof replay.event_id === "string" && typeof replay.at === "number") {
			if (!recorded.has(replay.event_id)) recorded.set(replay.event_id, replay.at);
		}
		const card = payloadOf(entry, kinds.message);
		if (card && typeof card.event_id === "string" && !cards.has(card.event_id)) {
			cards.set(card.event_id, Date.parse(entry.timestamp));
		}
		const state = payloadOf(entry, kinds.replayState);
		if (state && Array.isArray(state.topics)) replayState = state;
		const notice = payloadOf(entry, kinds.replayNotice);
		if (notice && typeof notice.id === "string") {
			if (notice.handed === true) handed.add(notice.id);
			else if (typeof notice.content === "string" && !held.has(notice.id)) held.set(notice.id, notice.content);
		}
	}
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
	for (const [event, at] of cards) if (!recorded.has(event) && !ledger.has(event)) ledger.set(event, at);
	const kept = [...ledger].filter(([, at]) => at > window).map(([event, at]) => `${event}@${at}`);
	// The handled attempts of the replay's 72 hours, by when each was first handled.
	const attempts = [...handled].filter(([, at]) => at > window).map(([key]) => key);

	// On the branch: the newest valid delivery per event, and the first replay record or the card's position.
	const deliveries = new Map<string, Delivery>();
	const pathFirst = new Map<string, number>();
	const positions = new Map<string, number>();
	let newest = Number.NEGATIVE_INFINITY;
	let roleClaim: Data | undefined;
	let managed = false;
	let phaseStall: Data | undefined;
	const anchors = new Set(ask.anchors ?? []);
	const answers: { after: string; blocks: unknown[] }[] = [];
	for (const entry of branch) {
		if (entry.type === "message" || entry.type === "custom_message") {
			const stamp = Date.parse(entry.timestamp);
			if (!Number.isNaN(stamp)) newest = Math.max(newest, stamp);
		}
		const delivered = payloadOf(entry, kinds.cardDelivered);
		if (delivered && isDelivery(delivered)) deliveries.set(delivered.event_id as string, deliveryOf(delivered));
		const replay = payloadOf(entry, kinds.replayDelivered);
		if (replay && typeof replay.event_id === "string" && typeof replay.at === "number") {
			if (!pathFirst.has(replay.event_id)) pathFirst.set(replay.event_id, replay.at);
		}
		const card = payloadOf(entry, kinds.message);
		if (card && typeof card.event_id === "string" && !positions.has(card.event_id)) {
			if (Number.isFinite(newest)) positions.set(card.event_id, newest);
		}
		const claim = payloadOf(entry, kinds.roleClaim);
		if (claim && isClaim(claim)) roleClaim = claim;
		const marker = payloadOf(entry, kinds.managed);
		if (marker && typeof marker.session_id === "string") managed = true;
		const stall = payloadOf(entry, kinds.phaseStall);
		if (stall && isStall(stall)) phaseStall = stall;
		const answer = answerOf(entry, kinds);
		if (answer && anchors.has(answer.after)) answers.push(answer);
	}
	return {
		handledAttempts: attempts.sort(),
		handledMessages: [...new Set(attempts.map(key => key.slice(0, key.lastIndexOf("#"))))].sort(),
		attemptsHandled: (ask.attempts ?? []).map(key => handled.has(key)),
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
		answers,
	};
}

function deliveryOf(data: Data): Delivery {
	const delivery: Delivery = { at: data.at as number };
	if (typeof data.clock_offset === "number") delivery.clock_offset = data.clock_offset;
	return delivery;
}

/**
 * The carry rules the two extensions declare for the kinds a reader takes the newest of: newest valid records,
 * per-session filters and computed keys where a reader keys so, and nothing for the kinds no reader reads and for
 * those the extensions' reducer ({@link relayReducer}) serves.
 */
export function relayRules(kinds: RelayKinds): [string, CarryRuleSpec][] {
	const at = (entry: SessionEntry, customType: string) => payloadOf(entry, customType);
	return [
		[kinds.managed, { rule: "newest-on-path", accepts: e => typeof at(e, kinds.managed)?.session_id === "string" }],
		[
			kinds.roleClaim,
			{ rule: "newest-on-path", accepts: e => isRecord(at(e, kinds.roleClaim)) && isClaim(at(e, kinds.roleClaim)!) },
		],
		[
			kinds.receipt,
			{
				rule: "newest",
				accepts: (e, context) => {
					const data = at(e, kinds.receipt);
					return isRecord(data) && isReceipt(data) && data.session_id === context.sessionId;
				},
				key: e => {
					const data = at(e, kinds.receipt)!;
					return `${data.message_id}#${data.attempt}`;
				},
				// The accept check reads a receipt only for a command the stream can still redeliver.
				maxAgeMs: LEDGER_MS,
			},
		],
		[kinds.replayState, { rule: "newest", accepts: e => Array.isArray(at(e, kinds.replayState)?.topics) }],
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
		[
			kinds.phaseStall,
			{
				rule: "newest-on-path",
				accepts: e => isRecord(at(e, kinds.phaseStall)) && isStall(at(e, kinds.phaseStall)!),
			},
		],
		[kinds.handled, { rule: "none" }],
		[kinds.cardDelivered, { rule: "none" }],
		[kinds.replayDelivered, { rule: "none" }],
		[kinds.replayNotice, { rule: "none" }],
		[kinds.answers, { rule: "none" }],
		[kinds.message, { rule: "none" }],
		[kinds.askReminder, { rule: "none" }],
		[kinds.gate, { rule: "none" }],
		[kinds.gateRecord, { rule: "none" }],
		[kinds.phaseReminder, { rule: "none" }],
	];
}

/** `[key, value]` pairs in the order first set, so keys of any text keep their order through JSON. */
type Pairs<T> = [string, T][];

function getPair<T>(pairs: Pairs<T>, key: string): T | undefined {
	return pairs.find(pair => pair[0] === key)?.[1];
}

function setFirst<T>(pairs: Pairs<T>, key: string, value: T): void {
	if (!pairs.some(pair => pair[0] === key)) pairs.push([key, value]);
}

function setNewest<T>(pairs: Pairs<T>, key: string, value: T): void {
	const index = pairs.findIndex(pair => pair[0] === key);
	if (index === -1) pairs.push([key, value]);
	else pairs[index] = [key, value];
}

/** State of {@link relayReducer}. Times are Unix ms; a key is an event id, an attempt or a notice id. */
export interface RelayState {
	/** Each `message_id#attempt` handled, of every branch, by when it was first handled. */
	handled: Pairs<number>;
	/** The first `at` of each event recorded, of every branch. */
	recorded: Pairs<number>;
	/** The time of each event's first card, of every branch. */
	cards: Pairs<number>;
	/** Notices held, with the first hold's content, and the notices handed, by when each was first handed. */
	held: Pairs<string>;
	handed: Pairs<number>;
	/** On the branch: the newest valid delivery per event. */
	deliveries: Pairs<Delivery>;
	/** On the branch: the running newest message time. */
	newest: number | null;
	/** On the branch: the first replay record of each event, and each event's first card position. */
	pathFirst: Pairs<number>;
	positions: Pairs<number>;
	/** On the branch: the answers-sent records. */
	answers: SessionEntry[];
	/** The newest anchor time an answers-sent record the bound dropped names. */
	answersDroppedThrough: number | null;
	/**
	 * The keys the bound dropped (`event:`, `path:`, `handled:` or `handed:` and the key), as a filter
	 * (`evicted-filter.ts`): an entry of a key there may not be its key's first.
	 */
	dropped: string;
	/** Keys met again after the bound may have dropped them, by when: a read that depends on one throws. */
	uncertain: Pairs<number>;
}

/** What a read of {@link relayReducer} names: the events of the request's cards, and what else it asks. */
export interface RelayQuery extends RelayAsk {
	readonly events: readonly string[];
}

export type RelayReducerAnswer = Pick<
	RelayReads,
	"handledAttempts" | "handledMessages" | "attemptsHandled" | "ledger" | "heldNotices" | "cardTimes" | "answers"
>;

/**
 * The relay's readers that fold many entries, as one session reducer of `kinds`: handled attempts, the replay ledger,
 * the card times, held notices and answers sent. A record stores it bounded by the readers' window, the 72 hours
 * before the record's build: handled attempts, ledger records and cards, deliveries and first times on the branch of
 * those hours, the notices still held, and the newest {@link ANSWERS_KEPT} answers sent. What the bound drops goes
 * into a filter of keys, so that a later entry of a dropped key is known not to be new; a read that would need what the
 * bound dropped (an attempt, a card or a record arriving after the window, a fifth answer the request names) throws
 * the typed error, never answers from the shorter history.
 */
export function relayReducer(kinds: RelayKinds): SessionReducer<RelayState, RelayReducerAnswer, RelayQuery> {
	/** The key's first time is the one in `pairs`; a key met again after the bound dropped it is uncertain. */
	const meet = (state: RelayState, pairs: Pairs<number>, prefix: string, key: string, at: number) => {
		if (getPair(pairs, key) !== undefined) return;
		if (mayHaveDropped(state.dropped, `${prefix}:${key}`)) {
			const uncertainKey = `${prefix}:${key}`;
			const previous = getPair(state.uncertain, uncertainKey);
			if (previous === undefined || at > previous || Number.isNaN(previous))
				setNewest(state.uncertain, uncertainKey, at);
		} else pairs.push([key, at]);
	};
	const uncertainSince = (state: RelayState, prefix: string, after: number) =>
		state.uncertain.find(([key, at]) => key.startsWith(`${prefix}:`) && at > after)?.[0];
	const reducer: SessionReducer<RelayState, RelayReducerAnswer, RelayQuery> = {
		id: `fixture.relay.${kinds.message}`,
		version: 2,
		scope: "file",
		retains: `the handled attempts, ledger, deliveries and card positions of the last ${LEDGER_MS / HOUR} hours, the notices still held, and the newest ${ANSWERS_KEPT} answers sent on the path`,
		init: () => ({
			handled: [],
			recorded: [],
			cards: [],
			held: [],
			handed: [],
			deliveries: [],
			newest: null,
			pathFirst: [],
			positions: [],
			answers: [],
			answersDroppedThrough: null,
			dropped: "",
			uncertain: [],
		}),
		step(state, entry, { onPath }) {
			const stamp = Date.parse(entry.timestamp);
			const key = handledKey(entry, kinds);
			if (key !== undefined) meet(state, state.handled, "handled", key, stamp);
			const replay = payloadOf(entry, kinds.replayDelivered);
			const replayed = replay && typeof replay.event_id === "string" && typeof replay.at === "number";
			if (replayed) meet(state, state.recorded, "event", replay.event_id as string, replay.at as number);
			const card = payloadOf(entry, kinds.message);
			const carded = card && typeof card.event_id === "string";
			if (carded) meet(state, state.cards, "event", card.event_id as string, stamp);
			const notice = payloadOf(entry, kinds.replayNotice);
			if (notice && typeof notice.id === "string") {
				if (notice.handed === true) setFirst(state.handed, notice.id, stamp);
				else if (typeof notice.content === "string") {
					if (mayHaveDropped(state.dropped, `handed:${notice.id}`)) {
						setFirst(state.uncertain, `handed:${notice.id}`, stamp);
					}
					setFirst(state.held, notice.id, notice.content);
				}
			}
			if (!onPath) return;
			if ((entry.type === "message" || entry.type === "custom_message") && !Number.isNaN(stamp)) {
				state.newest = Math.max(state.newest ?? Number.NEGATIVE_INFINITY, stamp);
			}
			const delivered = payloadOf(entry, kinds.cardDelivered);
			if (delivered && isDelivery(delivered)) {
				setNewest(state.deliveries, delivered.event_id as string, deliveryOf(delivered));
			}
			if (replayed) meet(state, state.pathFirst, "path", replay.event_id as string, replay.at as number);
			if (carded && state.newest !== null)
				meet(state, state.positions, "path", card.event_id as string, state.newest);
			if (entry.type === "custom" && entry.customType === kinds.answers) state.answers.push(entry);
		},
		bound(state, builtAt) {
			const after = builtAt - LEDGER_MS;
			const dropped: string[] = [];
			const recent = <T>(pairs: Pairs<T>, time: (value: T) => number, prefix: string) =>
				pairs.filter(([key, value]) => {
					if (time(value) > after) return true;
					dropped.push(`${prefix}:${key}`);
					return false;
				});
			const handedIds = new Set(state.handed.map(([id]) => id));
			let answersDroppedThrough = state.answersDroppedThrough;
			for (const entry of state.answers.slice(0, Math.max(state.answers.length - ANSWERS_KEPT, 0))) {
				const answer = answerOf(entry, kinds);
				if (answer) {
					answersDroppedThrough = Math.max(
						answersDroppedThrough ?? Number.NEGATIVE_INFINITY,
						anchorTime(answer.after),
					);
				}
			}
			const next: RelayState = {
				...state,
				handled: recent(state.handled, at => at, "handled"),
				recorded: recent(state.recorded, at => at, "event"),
				cards: recent(state.cards, at => at, "event"),
				held: state.held.filter(([id]) => !handedIds.has(id)),
				handed: recent(state.handed, at => at, "handed"),
				deliveries: recent(state.deliveries, delivery => delivery.at, "path"),
				pathFirst: recent(state.pathFirst, at => at, "path"),
				positions: recent(state.positions, at => at, "path"),
				answers: state.answers.slice(-ANSWERS_KEPT),
				answersDroppedThrough,
				// A notice met again after its hand was dropped stays uncertain: no window ends it.
				uncertain: state.uncertain.filter(([key, at]) => key.startsWith("handed:") || at > after),
			};
			next.dropped = withDropped(state.dropped, dropped);
			return next;
		},
		read(state, now, query) {
			const window = now - LEDGER_MS;
			const past = (what: string) => pastReducerBound(reducer, what);
			const uncertainAttempt = uncertainSince(state, "handled", window);
			if (uncertainAttempt) throw past(`whether ${uncertainAttempt} was first handled within the window`);
			const attempts = state.handled.filter(([, at]) => at > window).map(([key]) => key);
			const uncertainEvent = uncertainSince(state, "event", window);
			if (uncertainEvent) throw past(`the first record or card of ${uncertainEvent}`);
			const ledger = new Map<string, number>(state.recorded);
			for (const [event, at] of state.cards) {
				if (ledger.has(event)) continue;
				if (at > window && mayHaveDropped(state.dropped, `event:${event}`)) {
					throw past(`whether event ${event} was recorded before the window`);
				}
				ledger.set(event, at);
			}
			const handedIds = new Set(state.handed.map(([id]) => id));
			const uncertainNotice = state.uncertain.find(([key]) => key.startsWith("handed:"))?.[0];
			if (uncertainNotice) throw past(`whether notice ${uncertainNotice} was handed before the window`);
			const anchors = new Set(query.anchors ?? []);
			if (state.answersDroppedThrough !== null) {
				for (const anchor of anchors) {
					if (anchorTime(anchor) <= state.answersDroppedThrough) throw past(`the answers sent for ${anchor}`);
				}
			}
			return {
				handledAttempts: attempts.sort(),
				handledMessages: [...new Set(attempts.map(key => key.slice(0, key.lastIndexOf("#"))))].sort(),
				attemptsHandled: (query.attempts ?? []).map(key => {
					if (
						getPair(state.handled, key) !== undefined ||
						getPair(state.uncertain, `handled:${key}`) !== undefined
					) {
						return true;
					}
					if (mayHaveDropped(state.dropped, `handled:${key}`))
						throw past(`whether ${key} was handled before the window`);
					return false;
				}),
				ledger: [...ledger]
					.filter(([, at]) => at > window)
					.map(([event, at]) => `${event}@${at}`)
					.sort(),
				heldNotices: state.held.filter(([id]) => !handedIds.has(id)),
				cardTimes: query.events.map((event): [string, Delivery | null, number | null] => {
					const maybeDropped =
						mayHaveDropped(state.dropped, `path:${event}`) ||
						getPair(state.uncertain, `path:${event}`) !== undefined;
					const delivery = getPair(state.deliveries, event);
					const first = getPair(state.pathFirst, event);
					if (maybeDropped && (delivery === undefined || first === undefined)) {
						throw past(`the card times of event ${event}, from before the window`);
					}
					return [event, delivery ?? null, first ?? getPair(state.positions, event) ?? null];
				}),
				answers: state.answers.flatMap(entry => {
					const answer = answerOf(entry, kinds);
					return answer && anchors.has(answer.after) ? [answer] : [];
				}),
			};
		},
		validate: (state): state is RelayState =>
			isRecord(state) &&
			Array.isArray(state.handled) &&
			Array.isArray(state.recorded) &&
			Array.isArray(state.cards) &&
			Array.isArray(state.held) &&
			Array.isArray(state.handed) &&
			Array.isArray(state.deliveries) &&
			(state.newest === null || typeof state.newest === "number") &&
			Array.isArray(state.pathFirst) &&
			Array.isArray(state.positions) &&
			Array.isArray(state.answers) &&
			(state.answersDroppedThrough === null || typeof state.answersDroppedThrough === "number") &&
			typeof state.dropped === "string" &&
			Array.isArray(state.uncertain),
	};
	return reducer;
}

/** The relay's readers over a resume: the rules' kinds from the record's copies plus the tail, the rest from `reduced`. */
export function withRelayReducer(rules: RelayReads, reduced: RelayReducerAnswer): RelayReads {
	return { ...rules, ...reduced };
}
