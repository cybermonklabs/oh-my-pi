/**
 * `core.memory-recall` moves a recall text no role holds (a scope's newest recall, or the newest one a message followed)
 * out of its kept texts into a filter at the step of each recall, so a record built on the previous record stores what
 * a record built from every entry stores, and none is refused. A hidden recall message repeating a text that moved out
 * marks the scope unknown in every fold: a stored state fences the reads it may answer, the fold from every entry
 * answers them, and `/clear` clears it.
 */
import { describe, expect, it } from "bun:test";
import {
	findConversationRecall,
	findDeliveredRecall,
	findDeliveredRecallChanges,
	findPersistedRecall,
	isRecordedRecall,
	MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
	MEMORY_RECALL_MESSAGE_TYPE,
	persistRecall,
	type RecallAnswer,
	type RecallState,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { foldSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { builtAnew, expectReadOrFence, foldThroughRecords, seeded, watchRefusals } from "./reducer-chain";
import { resumeRead } from "./reducer-readers";

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });

/** What the recall readers give over `path` for `scope` and `texts`: what the reducer's read must equal. */
function reference(path: readonly SessionEntry[], scope: string, texts: readonly string[]): RecallAnswer {
	return {
		persisted: findPersistedRecall({ getBranch: () => [...path] }, scope),
		conversation: findConversationRecall(path, () => scope),
		delivered: findDeliveredRecall(path, () => scope),
		newestDelivered: findDeliveredRecall(path),
		changes: findDeliveredRecallChanges(path, () => scope),
		recorded: texts.map(text => isRecordedRecall(path, text)),
	};
}

/** The reducer's read of `state`, or of the fold from `init()` over `path`, for `scope` and `texts`. */
function checkRead(state: RecallState, path: readonly SessionEntry[], scope: string, texts: readonly string[]) {
	const query = { scope, texts };
	return expectReadOrFence(
		() => recallReducer.read(state, 0, query),
		() => recallReducer.read(foldSessionReducer(recallReducer, path, path, undefined), 0, query),
		reference(path, scope, texts),
		`${scope} after entry ${path.length}`,
	);
}

describe("a recall text recorded again between each of 100 displacing recalls", () => {
	/** `in use`, then 100 times: another recall, a message, a hidden message repeating `in use`, `in use` again, a message. */
	function inUseSession(): SessionManager {
		const s = SessionManager.inMemory();
		persistRecall(s, "bank", { text: "in use", memories: [] });
		s.appendMessage(user("first"));
		for (let n = 0; n < 100; n++) {
			persistRecall(s, "bank", { text: `displacing ${n}`, memories: [] });
			s.appendMessage(user(`after displacing ${n}`));
			s.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, "in use", false);
			persistRecall(s, "bank", { text: "in use", memories: [] });
			s.appendMessage(user(`after in use ${n}`));
		}
		return s;
	}

	it("is never let go: every read of it after every entry answers without the history", () => {
		const path = inUseSession().getBranch();
		const cuts = path.map((_, index) => index).filter(index => index > 0 && index % 7 === 0);
		const { stored } = foldThroughRecords(recallReducer, path, cuts, (state, folded) => {
			const prefix = path.slice(0, folded);
			expect(recallReducer.read(state, 0, { scope: "bank", texts: ["in use"] })).toEqual(
				reference(prefix, "bank", ["in use"]),
			);
		});
		for (const state of stored.slice(1)) {
			expect(Object.hasOwn(state.texts, "in use")).toBe(true);
			expect(Object.keys(state.texts).length).toBeLessThanOrEqual(3);
		}
		// The displacing texts moved out: the oldest of them is read from every entry.
		const last = stored.at(-1)!;
		expect(last.seen).toBeDefined();
		expect(() => recallReducer.read(last, 0, { scope: "bank", texts: ["displacing 0"] })).toThrow(
			"read core.memory-recall (a recall text from before the cut)",
		);
	}, 60_000);

	it("reads from each compaction's record without the history, and no record is built from every entry", () => {
		const watch = watchRefusals();
		try {
			const s = SessionManager.inMemory();
			persistRecall(s, "bank", { text: "in use", memories: [] });
			s.appendMessage(user("first"));
			for (let n = 0; n < 100; n++) {
				persistRecall(s, "bank", { text: `displacing ${n}`, memories: [] });
				const kept = s.appendMessage(user(`after displacing ${n}`));
				s.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, "in use", false);
				persistRecall(s, "bank", { text: "in use", memories: [] });
				s.appendMessage(user(`after in use ${n}`));
				if (n % 10 !== 9) continue;
				const compaction = s.getEntry(s.appendCompaction(`summary ${n}`, undefined, kept, 10)) as CompactionEntry;
				expect(compaction.resume).toBeDefined();
				const read = resumeRead(s, compaction.id, recallReducer, { scope: "bank", texts: ["in use"] });
				expect(read).toEqual({ answer: reference(s.getBranch(), "bank", ["in use"]), fenced: false });
				expect(compaction.resume!.reducers.states[recallReducer.id]).toBe(
					builtAnew(s, compaction).reducers.states[recallReducer.id],
				);
			}
			expect(watch.refused).toEqual([]);
		} finally {
			watch.restore();
		}
	}, 60_000);
});

describe("recall states folded on from records", () => {
	const SCOPES = ["bank-a", "bank-b"];
	const TEXTS = Array.from({ length: 8 }, (_, n) => `recall ${n}`);
	const QUERIED = [...TEXTS, "never recorded"];

	/** A branch of `length` steps from seed `seed`: recalls, messages, hidden recalls, change reports and `/clear`. */
	function generated(seed: number, length: number): SessionEntry[] {
		const random = seeded(seed);
		const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
		const s = SessionManager.inMemory();
		for (let step = 0; step < length; step++) {
			const roll = random();
			if (roll < 0.35) persistRecall(s, pick(SCOPES), { text: pick(TEXTS), memories: [] });
			else if (roll < 0.65) s.appendMessage(user(`message ${step}`));
			else if (roll < 0.85) {
				s.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, pick(QUERIED), false);
			} else if (roll < 0.97) {
				s.appendCustomMessageEntry(MEMORY_RECALL_CHANGES_MESSAGE_TYPE, `report ${step % 3}`, false, {
					scope: pick(SCOPES),
					memories: [{ id: `m${step}`, text: "still current" }],
				});
			} else s.appendResetBoundary();
		}
		return s.getBranch();
	}

	it("store what a record built from every entry stores at every cut, and every read equals the full read or fences", () => {
		const seen = { moved: 0, returned: 0, unknown: 0, healed: 0, fenced: 0, reads: 0 };
		for (let seed = 1; seed <= 40; seed++) {
			const path = generated(seed, 240);
			const random = seeded(seed * 7919);
			const cuts = path.map((_, index) => index).filter(index => index > 0 && random() < 0.08);
			let unknown = false;
			let held = new Set<string>();
			let out = new Set<string>();
			foldThroughRecords(recallReducer, path, cuts, (state, folded) => {
				const now = new Set(Object.keys(state.texts));
				if (path[folded - 1]!.type === "reset_boundary") {
					if (unknown) seen.healed++;
					out = new Set();
				} else {
					for (const text of held) {
						if (now.has(text)) continue;
						seen.moved++;
						out.add(text);
					}
					for (const text of now) if (out.delete(text)) seen.returned++;
				}
				held = now;
				unknown = state.unknown !== undefined;
				if (unknown) seen.unknown++;
				const prefix = path.slice(0, folded);
				for (const scope of SCOPES) {
					seen.reads++;
					if (checkRead(state, prefix, scope, QUERIED)) seen.fenced++;
				}
			});
		}
		// Every case the rule names happened: texts moved out and came back, hidden recalls of them, and `/clear`.
		for (const count of Object.values(seen)) expect(count).toBeGreaterThan(0);
		console.log(`RECALL_CHAIN ${JSON.stringify(seen)}`);
	}, 60_000);

	it("fence a hidden recall of a text that moved out until /clear, which a record built on the previous one clears", () => {
		const s = SessionManager.inMemory();
		persistRecall(s, "bank", { text: "old", memories: [] });
		s.appendMessage(user("after old"));
		persistRecall(s, "bank", { text: "newer", memories: [] });
		s.appendMessage(user("after newer"));
		// This recall's step moves `old` out: no role holds it.
		persistRecall(s, "bank", { text: "newest", memories: [] });
		s.appendCompaction("one", undefined, s.appendMessage(user("kept one")), 10);
		s.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, "old", false);
		const kept = s.appendMessage(user("kept two"));
		const second = s.getEntry(s.appendCompaction("two", undefined, kept, 10)) as CompactionEntry;
		const query = { scope: "bank", texts: [] };
		const fenced = resumeRead(s, second.id, recallReducer, query);
		expect(fenced).toEqual({ answer: reference(s.getBranch(), "bank", []), fenced: true });
		expect(fenced.answer.delivered).toBe("old");
		expect(second.resume!.reducers.states[recallReducer.id]).toBe(
			builtAnew(s, second).reducers.states[recallReducer.id],
		);
		s.appendResetBoundary();
		persistRecall(s, "bank", { text: "after the clear", memories: [] });
		const third = s.getEntry(
			s.appendCompaction("three", undefined, s.appendMessage(user("kept three")), 10),
		) as CompactionEntry;
		expect(third.resume!.reducers.states[recallReducer.id]).toBe(
			builtAnew(s, third).reducers.states[recallReducer.id],
		);
		expect(resumeRead(s, third.id, recallReducer, query)).toEqual({
			answer: reference(s.getBranch(), "bank", []),
			fenced: false,
		});
	});
});
