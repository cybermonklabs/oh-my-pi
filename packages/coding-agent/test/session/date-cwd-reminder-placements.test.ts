/**
 * The placements a date and working-directory reminder journal loads (`dateCwdPlacementsReducer`): a state keeps the
 * placements of the 8 conversations placed in most recently, a conversation pushed out leaving at the placement that
 * pushes it, and a filter of the names and first-turn digests of those that left. A record built on the previous record
 * equals, byte for byte, one built from every entry, and a read from it answers as the full read or throws past the
 * bound.
 */
import { describe, expect, it } from "bun:test";
import {
	DATE_CWD_REMINDER_CUSTOM_TYPE,
	type DateCwdConversationQuery,
	type DateCwdPlacementsState,
	type DateCwdReminderPlacement,
	dateCwdPlacementsReducer,
	placementOfEntry,
	selectDateCwdConversation,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { entriesAfterLatestReset, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeEncodedJson,
	encodeReducerState,
	fullReadSessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { readFromRecord } from "./reducer-readers";

const reducer = dateCwdPlacementsReducer;

/** A conversation's first-turn placement: named after its first turn's key, with that turn's digest. */
function opening(conversation: string, digest = `digest of ${conversation}`): DateCwdReminderPlacement {
	return {
		conversation,
		turn: conversation,
		reminder: `reminder of ${conversation}`,
		placement: "prefix",
		firstTurn: digest,
	};
}

/** A developer reminder placed in `conversation` after its turn `turn`. */
function later(conversation: string, turn: string): DateCwdReminderPlacement {
	return { conversation, turn, reminder: `later reminder of ${conversation} at ${turn}`, placement: "control" };
}

/** What a test appends to the branch: a placement, or a `/clear`. */
type Step = DateCwdReminderPlacement | "clear";

/** The branch entries of `steps`, in order. */
function entries(steps: readonly Step[]): SessionEntry[] {
	return steps.map((step, index) => {
		const base = {
			id: `e${index}`,
			parentId: index === 0 ? null : `e${index - 1}`,
			timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, index)).toISOString(),
		};
		return (
			step === "clear"
				? { ...base, type: "reset_boundary" }
				: { ...base, type: "custom", customType: DATE_CWD_REMINDER_CUSTOM_TYPE, data: step }
		) as SessionEntry;
	});
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);

function fold(state: DateCwdPlacementsState, list: readonly SessionEntry[]): DateCwdPlacementsState {
	for (const entry of list) reducer.step(state, entry, { onPath: true });
	return state;
}

/** Every query a journal can ask of `list`: each conversation by its name, each first-turn digest, and neither. */
function queries(list: readonly SessionEntry[]): Record<string, DateCwdConversationQuery> {
	const asked: Record<string, DateCwdConversationQuery> = { none: { root: "never", digest: "never" } };
	for (const entry of list) {
		const placement = placementOfEntry(entry);
		if (!placement) continue;
		asked[`root:${placement.conversation}`] = { root: placement.conversation, digest: "never" };
		if (placement.firstTurn !== undefined) {
			asked[`digest:${placement.firstTurn}`] = { root: "never", digest: placement.firstTurn };
		}
	}
	return asked;
}

/**
 * Records built at each of `cuts` (entry counts, rising) as compactions build them, each on the previous record:
 * bounded, encoded, decoded and folded on. `mismatches` names each whose bytes differ from the bound of a fold from
 * every entry before its cut, and `refusals` each that `exact` refused. At each, every query of `asked` is read from the
 * state folded on from the previous record (`onward`), from the new record (`record`) and from the fold from every
 * entry (`full`): `wrong` names each read that answers otherwise than the full read of the entries before the cut,
 * and each read of `full` that throws; `fenced` each other read that throws past the bound.
 */
function chain(
	list: readonly SessionEntry[],
	cuts: readonly number[],
	asked: Record<string, DateCwdConversationQuery> = queries(list),
) {
	const mismatches: number[] = [];
	const refusals: number[] = [];
	const wrong: string[] = [];
	const fenced: string[] = [];
	let record: string | undefined;
	let from = 0;
	for (const cut of cuts) {
		const stored = record === undefined ? reducer.init() : decodeEncodedJson(record);
		if (!reducer.validate(stored)) throw new Error(`the record before entry ${from} is not valid`);
		let onward = fold(stored, list.slice(from, cut));
		const before = list.slice(0, cut);
		if (record !== undefined && reducer.exact?.(onward) === false) {
			refusals.push(cut);
			onward = fold(reducer.init(), before);
		}
		const full = fold(reducer.init(), before);
		const encoded = encodeReducerState(reducer.bound!(onward, 0));
		if (encoded !== encodeReducerState(reducer.bound!(full, 0))) mismatches.push(cut);
		const states = { onward, record: decodeEncodedJson(encoded) as DateCwdPlacementsState, full };
		const sinceClear = entriesAfterLatestReset(before).flatMap(entry => placementOfEntry(entry) ?? []);
		for (const [name, query] of Object.entries(asked)) {
			const reference = selectDateCwdConversation(sinceClear, query);
			for (const [source, state] of Object.entries(states)) {
				try {
					if (!Bun.deepEquals(reducer.read(state, 0, query), reference)) wrong.push(`${cut}/${source}/${name}`);
				} catch (error) {
					if (!(error instanceof SessionHistoryNotLoadedError) || !error.pastBound) throw error;
					(source === "full" ? wrong : fenced).push(`${cut}/${source}/${name}`);
				}
			}
		}
		record = encoded;
		from = cut;
	}
	return { mismatches, refusals, wrong, fenced };
}

/** A uniform draw in [0, 1) from `seed` on (mulberry32). */
function draws(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** `busy` opened, then placed in again after each of 100 conversations that push older ones out. */
function busyBetween(): Step[] {
	return [opening("busy"), ...range(0, 100).flatMap(n => [opening(`c${n}`), later("busy", `busy#${n}`)])];
}

describe("the date and working-directory placements folded on from a record", () => {
	it("keep a conversation placed in between each of 100 conversations that push others out, and read it from every record", () => {
		const list = entries(busyBetween());
		const state = reducer.init();
		const left: number[] = [];
		for (const [index, entry] of list.entries()) {
			reducer.step(state, entry, { onPath: true });
			if (!state.placements.some(({ placement }) => placement.conversation === "busy")) left.push(index);
		}
		expect(left).toEqual([]);
		expect(state.placements.filter(({ placement }) => placement.conversation === "busy")).toHaveLength(101);
		const cuts = [...range(1, 34).map(n => n * 6), list.length];
		const asked = { busy: { root: "busy", digest: "never" }, digest: { root: "never", digest: "digest of busy" } };
		expect(chain(list, cuts, asked)).toEqual({ mismatches: [], refusals: [], wrong: [], fenced: [] });
	});

	it("read a conversation in use from each compaction's record, without the history, as the full read does", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const compactions: string[] = [];
		for (const [index, step] of busyBetween().entries()) {
			s.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, step);
			if (index % 40 === 39) {
				const kept = s.appendMessage({ role: "user", content: `kept ${index}`, timestamp: index });
				compactions.push(s.appendCompaction(`summary ${index}`, undefined, kept, 10));
			}
		}
		const query = { root: "busy", digest: "digest of busy" };
		const full = fullReadSessionReducer(reducer, s.getEntries(), s.getBranch(), Date.now(), query);
		expect(full?.placements).toHaveLength(101);
		expect(compactions).toHaveLength(5);
		for (const compaction of compactions) expect(readFromRecord(s, compaction, reducer, query)).toEqual(full);
	});

	it("build every record of a chain across conversations that leave and come back, and /clear, as from every entry", () => {
		const draw = draws(7923);
		const steps: Step[] = [];
		let turns = new Map<string, number>();
		for (let index = 0; index < 900; index++) {
			if (draw() < 0.015) {
				steps.push("clear");
				turns = new Map();
				continue;
			}
			const n = Math.floor(draw() ** 2 * 24);
			const conversation = `user:${n}`;
			const turn = turns.get(conversation) ?? 0;
			turns.set(conversation, turn + 1);
			const kind = draw();
			// Conversations 15 apart share a first-turn digest; a context hook re-creates a first turn under a new key.
			if (turn === 0 || kind < 0.03) steps.push(opening(conversation, `digest ${n % 15}`));
			else if (kind < 0.08) steps.push(opening(`${conversation}/again${index}`, `digest ${n % 15}`));
			else if (kind < 0.15)
				steps.push({ ...later(conversation, `${conversation}#${turn}`), movedFrom: `#${turn - 1}` });
			else steps.push(later(conversation, `${conversation}#${turn}`));
		}
		const list = entries(steps);
		const cuts: number[] = [];
		for (let cut = 0; cut < list.length;) {
			cut = Math.min(list.length, cut + 1 + Math.floor(draw() * 30));
			cuts.push(cut);
		}
		const { mismatches, refusals, wrong, fenced } = chain(list, cuts);
		expect({ mismatches, refusals, wrong }).toEqual({ mismatches: [], refusals: [], wrong: [] });
		expect(fenced.length).toBeGreaterThan(0);
		// Conversations placed in again after they left: the chain crosses many returns.
		const state = reducer.init();
		let returns = 0;
		for (const entry of list) {
			const conversation = placementOfEntry(entry)?.conversation;
			if (
				!state.placements.some(({ placement }) => placement.conversation === conversation) &&
				state.all?.some(placement => placement.conversation === conversation)
			) {
				returns++;
			}
			reducer.step(state, entry, { onPath: true });
		}
		expect(returns).toBeGreaterThan(50);
	});

	it("heal at a /clear, refusing nothing: a conversation that left before it reads from the record once placed in after it", () => {
		// `user:a` leaves at the eighth conversation opened after it, and is placed in again: a read of it then fences.
		const steps: Step[] = [opening("user:a"), ...range(0, 8).map(n => opening(`user:${n}`))];
		steps.push(later("user:a", "user:a#1"), "clear", opening("user:a"), later("user:a", "user:a#2"));
		const list = entries(steps);
		const asked = { a: { root: "user:a", digest: "never" }, digest: { root: "never", digest: "digest of user:a" } };
		const { mismatches, refusals, wrong, fenced } = chain(list, [9, 10, list.length], asked);
		expect({ mismatches, refusals, wrong }).toEqual({ mismatches: [], refusals: [], wrong: [] });
		expect(fenced).toEqual([
			"9/record/a",
			"9/record/digest",
			"10/onward/a",
			"10/record/a",
			"10/onward/digest",
			"10/record/digest",
		]);
	});
});
