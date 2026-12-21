/**
 * The bounds of the session reducers' stored states. A read past what a record's state retains throws
 * `SessionHistoryNotLoadedError` from the reducer read, and the same read folded from `init()` over every entry gives
 * the full reader's answer: for the model context (a model that cannot replay the newest compaction, a compaction that
 * names an entry before the bound, a rollover compaction whose request the state keeps as a stub), the usage window
 * (one that starts before the retained side calls), the session facts' tip, the prompt-cache reply, the to-do
 * snapshot, the date and working-directory placements (a conversation the bound dropped), and the bounded fixture
 * reducers of a relay extension (a card, a record or a redelivered attempt after their window) and of its branch-time
 * reader. Then the record's size at every compaction of the 10-day relay fixture at 2, 6 and 12 cards an hour, and
 * with Hindsight's position 25, 50 and 125 turns behind (`-t 'record sizes'`; with `REDUCER_SIZES_REPORT` naming a
 * file, the rows are written there as JSON).
 */
import { afterAll, describe, expect, it, setSystemTime } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { persistRetainedThrough } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { requestedModelId } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import {
	MEMORY_RECALL_MESSAGE_TYPE,
	persistRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	DATE_CWD_REMINDER_CUSTOM_TYPE,
	type DateCwdReminderPlacement,
	dateCwdPlacementsReducer,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { branchFactsReducer, sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { observePromptCache, promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { buildResumeRecord, RESUME_RECORD_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext, modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { conversationTip, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	foldSessionReducers,
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import {
	createTodoHudStateData,
	getLatestTodoPhasesFromEntries,
	getTodoHudVisibility,
	todoReducer,
} from "@oh-my-pi/pi-coding-agent/tools/todo";
import { activeModelUsage, readFromRecord, resumedReaderDifferences } from "./reducer-readers";
import { BOUNDED, longSession } from "./resume-record-relay-fixture";
import { HOUR, relayKinds, relayReads, relayReducer, relayRules } from "./resume-record-relay-kinds";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
/** An OpenAI remote compaction: only an OpenAI Responses model replays it (`canReplayRemoteCompaction`). */
const REMOTE = {
	openaiRemoteCompaction: {
		provider: "openai",
		replacementHistory: [],
		compactionItem: { type: "compaction_summary" },
	},
};
const OPENAI = { provider: "openai", api: "openai-responses" } as Model;
const ANTHROPIC = { provider: "anthropic", api: "anthropic-messages" } as Model;
afterAll(() => setSystemTime());

const user = (text: string, timestamp = NOW) => ({ role: "user" as const, content: text, timestamp });
function assistant(text: string, provider = "anthropic"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider,
		model: `${provider}-model`,
		stopReason: "stop",
		timestamp: NOW,
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
		},
	};
}
function sideCall(session: SessionManager, input: number) {
	session.appendModelUsage(
		{
			purpose: "side",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: { ...assistant("").usage, input },
			stopReason: "stop",
		},
		{ sessionId: session.getSessionId(), parentId: session.getLeafId() },
	);
}

/** The read `read` from the record throws the typed error; the same read over every entry gives `full`. */
function expectFencedThenFull<State, Answer, Query>(
	session: SessionManager,
	compactionId: string,
	reducer: SessionReducer<State, Answer, Query>,
	query: Query,
	full: Answer,
	now = Date.now(),
) {
	expect(() => readFromRecord(session, compactionId, reducer, query, now)).toThrow(SessionHistoryNotLoadedError);
	expect(fullReadSessionReducer(reducer, session.getEntries(), session.getBranch(), now, query)).toEqual(full);
}

/** `compactionId`'s record with every later compaction's left out: what a resume from it reads. */
function onlyThisRecord(session: SessionManager, compactionId: string) {
	for (const entry of session.getEntries()) {
		if (entry.type === "compaction" && entry.id !== compactionId) delete (entry as Partial<CompactionEntry>).resume;
	}
}

describe("the model context's bound", () => {
	it("throws the typed error for a model that cannot replay the newest compaction, and a full fold gives the full context", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first task"));
		s.appendMessage(assistant("first answer"));
		s.appendCompaction("local summary", undefined, s.appendMessage(user("second task")), 10);
		s.appendMessage(assistant("second answer"));
		const remote = s.appendCompaction("remote summary", undefined, s.appendMessage(user("third task")), 10, {
			preserveData: REMOTE,
		});
		s.appendMessage(user("after the remote summary"));
		onlyThisRecord(s, remote);
		const path = s.getBranch();
		const full = buildSessionContext([...path], path.at(-1)!.id, undefined, { model: ANTHROPIC });
		// An Anthropic model reads the older compaction, whose kept entry lies before the remote record's cut.
		expect(full.messages.some(message => message.role === "user" && message.content === "second task")).toBe(true);
		expectFencedThenFull(s, remote, modelContextReducer, { model: ANTHROPIC }, full);
		// The model that can replay it reads from the record.
		expect(readFromRecord(s, remote, modelContextReducer, { model: OPENAI })).toEqual(
			buildSessionContext([...path], path.at(-1)!.id, undefined, { model: OPENAI }),
		);
	});

	it("throws the typed error for a later compaction that keeps an entry from before the cut, and a full fold gives the full context", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const early = s.appendMessage(user("an early request"));
		s.appendMessage(assistant("an early answer"));
		s.appendMessage(user("a middle request"));
		const first = s.appendCompaction("one", undefined, s.appendMessage(user("kept one")), 10);
		s.appendMessage(assistant("after the first"));
		// A compaction written from another view of the session: it keeps from an entry before the first's cut.
		const second = s.appendCompaction("two", undefined, early, 10);
		s.appendMessage(user("next"));
		onlyThisRecord(s, first);
		const path = s.getBranch();
		expect(path.some(entry => entry.id === second)).toBe(true);
		expectFencedThenFull(s, first, modelContextReducer, undefined, buildSessionContext([...path], path.at(-1)!.id));
	});
});

describe("the usage window's bound", () => {
	it("throws the typed error for a window that starts before the retained side calls, and a full fold gives the full window", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const early = s.appendMessage(user("an early request"));
		sideCall(s, 100);
		s.appendMessage(assistant("an early answer"));
		sideCall(s, 200);
		const kept = s.appendMessage(user("kept"));
		const first = s.appendCompaction("one", undefined, kept, 10);
		sideCall(s, 300);
		// The window of this compaction starts at `early`, before the side calls the first record retains.
		s.appendCompaction("two", undefined, early, 10);
		sideCall(s, 400);
		onlyThisRecord(s, first);
		const path = s.getBranch();
		const index = s.getEntries();
		const totals = fullReadSessionReducer(usageReducer, index, path, Date.now(), undefined).totals;
		expect(activeModelUsage(path).map(usage => usage.input)).toEqual([100, 200, 300, 400]);
		expectFencedThenFull(s, first, usageReducer, undefined, { totals, activeModelUsage: activeModelUsage(path) });
	});

	it("reads a window that starts inside the retained side calls from the record", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("an early request"));
		sideCall(s, 100);
		const kept = s.appendMessage(user("kept"));
		sideCall(s, 200);
		const first = s.appendCompaction("one", undefined, kept, 10);
		sideCall(s, 300);
		const { differences, fenced } = resumedReaderDifferences(s, first);
		expect(differences).toEqual([]);
		expect(fenced.filter(line => line.startsWith(`${usageReducer.id}/`))).toEqual([]);
		expect(readFromRecord(s, first, usageReducer, undefined).activeModelUsage).toEqual(
			activeModelUsage(s.getBranch()),
		);
	});
});

/** Base64 of `bytes` random bytes: text zstd cannot shrink, so a stored state that holds it shows its size. */
const noise = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64");

/** Bytes of reducer `id`'s state in compaction `compactionId`'s record, as the record stores it. */
function storedBytes(session: SessionManager, compactionId: string, id: string): number {
	return (session.getEntry(compactionId) as CompactionEntry).resume!.reducers.states[id]!.length;
}

/** `compaction`'s record built from every entry before it, none built on the previous record. */
function builtAnew(session: SessionManager, compaction: CompactionEntry) {
	const all = session.getEntries();
	const before = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(before.map(entry => [entry.id, entry]));
	const record = buildResumeRecord({
		sessionId: session.getSessionId(),
		entries: before,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		copy: value => JSON.parse(JSON.stringify(value)),
		now: compaction.resume?.builtAt,
	});
	if (!record) throw new Error(`compaction ${compaction.id} has no record built from every entry`);
	return record;
}

describe("the model context's rollover request", () => {
	const REQUEST = `the long task ${noise(60_000)}`;
	const ROLLOVER = { details: { kind: "experimental-context-rollover" } };
	const recovers = (context: { messages: { role: string; content?: unknown }[] }, request = REQUEST) =>
		context.messages.some(message => message.role === "user" && message.content === request);

	/**
	 * `request`, a compaction (a rollover compaction with `firstRollover`) that keeps a later step, then a rollover
	 * compaction that keeps a later step still and recovers the request from before both cuts.
	 */
	function rolloverSession(firstRollover: boolean, request = REQUEST) {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user(request));
		s.appendMessage(assistant("step 1"));
		const first = s.appendCompaction(
			"one",
			undefined,
			s.appendMessage(assistant("step 2")),
			10,
			firstRollover ? ROLLOVER : undefined,
		);
		s.appendMessage(assistant("step 3"));
		const rollover = s.appendCompaction("two", undefined, s.appendMessage(assistant("step 4")), 10, ROLLOVER);
		s.appendMessage(user("next"));
		return { s, first, rollover };
	}

	it("keeps a request past ROLLOVER_REQUEST_KEPT_BYTES as a stub, and throws where a rollover compaction recovers it", () => {
		const { s, rollover } = rolloverSession(false);
		const path = s.getBranch();
		const full = buildSessionContext([...path], path.at(-1)!.id);
		expect(recovers(full)).toBe(true);
		expectFencedThenFull(s, rollover, modelContextReducer, undefined, full);
		expect(storedBytes(s, rollover, modelContextReducer.id)).toBeLessThan(4096);
	});

	it("keeps a request of at most ROLLOVER_REQUEST_KEPT_BYTES whole, which a rollover compaction reads from the record", () => {
		const request = "the short task";
		const { s, rollover } = rolloverSession(false, request);
		const path = s.getBranch();
		const context = readFromRecord(s, rollover, modelContextReducer, undefined);
		expect(recovers(context, request)).toBe(true);
		expect(context).toEqual(buildSessionContext([...path], path.at(-1)!.id));
	});

	it("builds the record after a rollover compaction on the previous record's stub, as from every entry", () => {
		const { s, first, rollover } = rolloverSession(true);
		expect(storedBytes(s, first, modelContextReducer.id)).toBeLessThan(4096);
		const compaction = s.getEntry(rollover) as CompactionEntry;
		expect(compaction.resume!.reducers.states[modelContextReducer.id]).toBe(
			builtAnew(s, compaction).reducers.states[modelContextReducer.id],
		);
		const path = s.getBranch();
		expectFencedThenFull(
			s,
			rollover,
			modelContextReducer,
			undefined,
			buildSessionContext([...path], path.at(-1)!.id),
		);
	});
});

describe("a record built on the previous record stores the bytes a build from every entry stores", () => {
	/**
	 * A session with its first compaction, `beforeCut`'s entries before its cut and `afterCut`'s after it, then a second
	 * compaction, whose record is built on the first: reducer `id`'s stored state in it, and in the second's record built
	 * from every entry.
	 */
	function storedBothWays(
		id: string,
		beforeCut: (s: SessionManager) => void,
		afterCut: (s: SessionManager) => void,
	): [string, string] {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		beforeCut(s);
		s.appendCompaction("one", undefined, s.appendMessage(user("kept one")), 10);
		afterCut(s);
		const second = s.getEntry(
			s.appendCompaction("two", undefined, s.appendMessage(user("kept two")), 10),
		) as CompactionEntry;
		return [second.resume!.reducers.states[id]!, builtAnew(s, second).reducers.states[id]!];
	}

	it("for the session facts, where a record first recorded after the cut follows the build time", () => {
		const [composed, anew] = storedBothWays(
			sessionFactsReducer.id,
			s => s.appendMessage(assistant("answer")),
			s => s.appendCustomEntry("provider-fallbacks", { version: 1, fallbacks: [] }),
		);
		expect(composed).toBe(anew);
	});

	it("for the prompt cache, where a digest first recorded after the cut follows the observation", () => {
		const [composed, anew] = storedBothWays(
			promptCacheReducer.id,
			s => s.appendMessage({ ...assistant("cached"), usage: { ...assistant("").usage, cacheRead: 50 } }),
			s => s.appendCustomEntry("system-prompt-digest", "digest after the cut"),
		);
		expect(composed).toBe(anew);
	});

	it("for the memory recalls, where a text the bound dropped is recorded again and a hidden recall follows it", () => {
		const recall = (s: SessionManager, text: string) => {
			persistRecall(s, "bank", { text, memories: [] });
			s.appendMessage(user(`after ${text}`));
		};
		const [composed, anew] = storedBothWays(
			recallReducer.id,
			s => {
				for (const text of ["recall a", "recall b", "recall c"]) recall(s, text);
			},
			s => {
				recall(s, "recall a");
				s.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, "a recall no entry recorded", false);
			},
		);
		expect(composed).toBe(anew);
	});

	it("for the branch facts, where model candidates no record held before the cut follow a plan approval", () => {
		const [composed, anew] = storedBothWays(
			branchFactsReducer.id,
			s => {
				s.appendCustomEntry("model-candidates", { selector: "not a candidates record" });
				s.appendModeChange("none", { approvedPlanFilePath: "/plans/one.md" });
			},
			s => s.appendCustomEntry("model-candidates", { role: "default", primary: "anthropic/x", chain: [] }),
		);
		expect(composed).toBe(anew);
	});
});

describe("the branch facts' Responses reasoning boundaries", () => {
	it("are kept by the record, so a read from it answers a boundary recorded before the cut as the full read does", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("openai/gpt-5.2");
		s.appendMessage(user("before the replacement"));
		s.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, {
			modelKey: "openai/gpt-5.2",
			digest: "replaced",
			blocks: ["policy"],
			reasoningBoundary: { through: NOW, epoch: "epoch-one" },
		});
		const compactionId = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 10);

		const read = readFromRecord(s, compactionId, branchFactsReducer, undefined);

		expect(read.responsesReasoningBoundaries).toEqual({ "openai/gpt-5.2": { through: NOW, epoch: "epoch-one" } });
		expect(read).toEqual(
			fullReadSessionReducer(branchFactsReducer, s.getEntries(), s.getBranch(), Date.now(), undefined),
		);
	});
});

describe("the session facts' conversation tip", () => {
	it("is kept by its id and time, whatever the size of the entry, and answers the full read's tip", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("run it"));
		const tip = s.appendMessage(assistant(noise(60_000)));
		// The cut is an entry that does not move the conversation: the record's tip is the tip.
		const compaction = s.appendCompaction("one", undefined, s.appendThinkingLevelChange("high"), 10);
		const answer = readFromRecord(s, compaction, sessionFactsReducer, undefined).conversationTip;
		expect(answer).toEqual({ id: tip, timestamp: s.getEntry(tip)!.timestamp });
		expect(answer).toEqual(conversationTip(s.getEntries(), s.getBranch()));
		expect(storedBytes(s, compaction, sessionFactsReducer.id)).toBeLessThan(4096);
	});
});

describe("the prompt cache observation's reply", () => {
	it("keeps the requested model and the whole usage, not the content, and answers the full read's observation", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("go"));
		const base = assistant("");
		const reply: AssistantMessage = {
			...base,
			model: "served-model",
			content: [
				{ type: "fallback", from: { model: "requested-model" }, to: { model: "served-model" } },
				{ type: "text", text: noise(60_000) },
			],
			usage: { ...base.usage, cacheRead: 50, cacheWrite: 10, cttl: { ephemeral1h: 10 } },
		};
		s.appendMessage(reply);
		const compaction = s.appendCompaction("one", undefined, s.appendThinkingLevelChange("high"), 10);
		const observation = readFromRecord(s, compaction, promptCacheReducer, undefined);
		expect(observation?.reply.requestedModel).toBe(requestedModelId(reply));
		expect(observation?.reply.requestedModel).toBe("requested-model");
		expect(observation?.reply.usage).toEqual(reply.usage);
		expect(observation).toEqual(observePromptCache(s.getBranch()));
		expect(storedBytes(s, compaction, promptCacheReducer.id)).toBeLessThan(4096);
	});
});

describe("the to-do snapshot", () => {
	// Each task carries `details`, which the snapshot's fingerprint leaves out: a HUD choice names that fingerprint.
	const phases = [
		{
			name: "work",
			tasks: Array.from({ length: 200 }, (_, n) => ({
				content: `task ${n}`,
				status: "pending" as const,
				details: `details ${n}`,
			})),
		},
	];

	it("is kept once, and a HUD choice before or after the cut answers for it as the full read does", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry("user_todo_edit", { phases });
		const first = s.appendCompaction("one", undefined, s.appendThinkingLevelChange("high"), 10);
		s.appendCustomEntry("todo_hud_state", createTodoHudStateData(s.getBranch(), phases, "dismissed"));
		const path = s.getBranch();
		const full = { phases: getLatestTodoPhasesFromEntries(path), hud: getTodoHudVisibility(path, phases) };
		expect(full.hud).toBe("dismissed");
		expect(readFromRecord(s, first, todoReducer, undefined)).toEqual(full);
		expect(readFromRecord(s, first, todoReducer, [])).toEqual({ ...full, hud: undefined });
		const second = s.appendCompaction("two", undefined, s.appendThinkingLevelChange("low"), 10);
		expect(readFromRecord(s, second, todoReducer, undefined)).toEqual(full);
		const stored = JSON.stringify(
			decodeReducerState((s.getEntry(second) as CompactionEntry).resume!.reducers, todoReducer.id),
		);
		expect(stored.length).toBeLessThan(JSON.stringify(phases).length * 1.2);
	});
});

describe("the date and working-directory placements", () => {
	/** A conversation's first-turn placement: named after its first turn's key, with that turn's digest. */
	const opening = (conversation: string, digest: string): DateCwdReminderPlacement => ({
		conversation,
		turn: conversation,
		reminder: `reminder of ${conversation}`,
		placement: "prefix",
		firstTurn: digest,
	});
	const later = (conversation: string, turn: string): DateCwdReminderPlacement => ({
		conversation,
		turn,
		reminder: `later reminder of ${conversation}`,
		placement: "control",
	});
	const fenced = (lines: string[]) =>
		lines.filter(line => line.startsWith(dateCwdPlacementsReducer.id)).map(line => line.split(": ")[0]!);

	/**
	 * Eleven conversations before the cut. `kept` opens first and is placed in again before it would leave the newest
	 * eight, so it stays though its digest, `shared`, is older than `dropped`'s; `dropped` and two more leave the newest
	 * eight.
	 */
	function placements() {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const place = (placement: DateCwdReminderPlacement) =>
			s.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement);
		place(opening("user:kept", "shared"));
		place(opening("user:dropped", "shared"));
		for (let n = 1; n <= 9; n++) {
			place(opening(`user:${n}`, `digest ${n}`));
			if (n === 5) place(later("user:kept", "user:kept#1"));
		}
		const compaction = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 10);
		return { s, place, compaction };
	}

	it("answers a kept conversation as the full read does, and throws for one the bound may have dropped", () => {
		const { s, compaction } = placements();
		const { differences, fenced: lines } = resumedReaderDifferences(s, compaction);
		expect(differences).toEqual([]);
		expect(fenced(lines).sort()).toEqual(
			["root:user:dropped", "root:user:1", "root:user:2", "digest:shared", "digest:digest 1", "digest:digest 2"]
				.map(name => `${dateCwdPlacementsReducer.id}/${name}`)
				.sort(),
		);
	});

	it("throws for a dropped conversation placed in again, and builds the next record as one from every entry", () => {
		const { s, place, compaction } = placements();
		place({ ...opening("user:dropped", "shared"), reminder: "the dropped conversation's next reminder" });
		expect(() =>
			readFromRecord(s, compaction, dateCwdPlacementsReducer, { root: "user:dropped", digest: "shared" }),
		).toThrow(SessionHistoryNotLoadedError);
		const second = s.getEntry(
			s.appendCompaction("two", undefined, s.appendMessage(user("kept two")), 10),
		) as CompactionEntry;
		expect(decodeReducerState(second.resume!.reducers, dateCwdPlacementsReducer.id)).toEqual(
			decodeReducerState(builtAnew(s, second).reducers, dateCwdPlacementsReducer.id),
		);
		const { differences } = resumedReaderDifferences(s, second.id);
		expect(differences).toEqual([]);
	});
});

describe("the bounded fixture reducers of a relay extension", () => {
	const KINDS = relayKinds("bounds-relay-");
	for (const [name, spec] of relayRules(KINDS)) registerCarryRule(name, spec);
	const RELAY = relayReducer(KINDS);
	registerSessionReducer(RELAY);
	const START = Date.parse("2026-12-01T00:00:00.000Z");

	/** A session with a card and its records at hour 0, compacted at hour 100: the record's bound drops them. */
	function aged() {
		setSystemTime(new Date(START));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomMessageEntry(KINDS.message, "relay:\n  card", true, { event_id: "old" });
		s.appendCustomEntry(KINDS.cardDelivered, { event_id: "old", at: START });
		s.appendCustomEntry(KINDS.replayDelivered, { event_id: "old", at: START });
		s.appendCustomEntry(KINDS.handled, { message_id: "msg-old", attempt: 1 });
		setSystemTime(new Date(START + 100 * HOUR));
		const id = s.appendCompaction("summary", undefined, s.appendMessage(user("kept", START + 100 * HOUR)), 10);
		return { s, id };
	}

	it("throws the typed error for a card of an event arriving after the window, and a full fold gives the full read", () => {
		const { s, id } = aged();
		s.appendCustomMessageEntry(KINDS.message, "relay:\n  the card again", true, { event_id: "old" });
		const now = START + 101 * HOUR;
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), ["old"]);
		const query = { events: ["old"] };
		expect(() => readFromRecord(s, id, RELAY, query, now)).toThrow(SessionHistoryNotLoadedError);
		const folded = fullReadSessionReducer(RELAY, s.getEntries(), s.getBranch(), now, query);
		expect(folded.cardTimes).toEqual(full.cardTimes);
		expect(folded.ledger).toEqual(full.ledger);
	});

	it("throws the typed error for a replay record of an event arriving after the window, and a full fold gives the full ledger", () => {
		const { s, id } = aged();
		s.appendCustomEntry(KINDS.replayDelivered, { event_id: "old", at: START + 100 * HOUR });
		const now = START + 101 * HOUR;
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), []);
		expect(full.ledger).toEqual([]);
		expect(() => readFromRecord(s, id, RELAY, { events: [] }, now)).toThrow(SessionHistoryNotLoadedError);
		expect(fullReadSessionReducer(RELAY, s.getEntries(), s.getBranch(), now, { events: [] }).ledger).toEqual(
			full.ledger,
		);
	});

	it("throws the typed error for a redelivered attempt handled before the window, and a full fold says it was handled", () => {
		const { s, id } = aged();
		const now = START + 101 * HOUR;
		const query = { events: [], attempts: ["msg-old#1", "msg-new#1"] };
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), [], query);
		expect(full.attemptsHandled).toEqual([true, false]);
		expect(full.handledAttempts).toEqual([]);
		expect(() => readFromRecord(s, id, RELAY, query, now)).toThrow(SessionHistoryNotLoadedError);
		expect(fullReadSessionReducer(RELAY, s.getEntries(), s.getBranch(), now, query).attemptsHandled).toEqual(
			full.attemptsHandled,
		);
		// Inside the window the record answers.
		expect(readFromRecord(s, id, RELAY, { events: [] }, now).handledAttempts).toEqual(full.handledAttempts);
	});

	it("reads what the window holds from the record, as a full read does", () => {
		const { s, id } = aged();
		setSystemTime(new Date(START + 100 * HOUR + 1000));
		s.appendCustomMessageEntry(KINDS.message, "relay:\n  a new card", true, { event_id: "new" });
		s.appendCustomEntry(KINDS.cardDelivered, { event_id: "new", at: START + 100 * HOUR });
		s.appendCustomEntry(KINDS.replayDelivered, { event_id: "new", at: START + 100 * HOUR });
		const now = START + 101 * HOUR;
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), ["new"]);
		const resumed = readFromRecord(s, id, RELAY, { events: ["new"] }, now);
		expect(resumed.cardTimes).toEqual(full.cardTimes);
		expect(resumed.ledger).toEqual(full.ledger);
	});
});

describe("the branch-time fixture's bound", () => {
	registerSessionReducer(branchTimeReducer, { owner: `${import.meta.dir}/session-reducers-extension.ts` });

	it("throws the typed error for a card of an event whose time the bound dropped, and a full fold gives the windowed read", () => {
		const START = Date.parse("2026-12-01T00:00:00.000Z");
		setSystemTime(new Date(START));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomMessageEntry("relay-message", "card", true, { event_id: "old" });
		setSystemTime(new Date(START + 100 * HOUR));
		const id = s.appendCompaction("summary", undefined, s.appendMessage(user("kept", START + 100 * HOUR)), 10);
		const now = START + 101 * HOUR;
		// A card of an event in the window reads from the record.
		s.appendCustomMessageEntry("relay-message", "a new card", true, { event_id: "new" });
		expect(readFromRecord(s, id, branchTimeReducer, undefined, now)).toEqual(
			branchTimesInWindow(branchTimesFullRead(s.getBranch()), now),
		);
		// The old event's card arrives again after the window the reader takes: its first time is gone from the record.
		s.appendCustomMessageEntry("relay-message", "the card again", true, { event_id: "old" });
		const full = branchTimesInWindow(branchTimesFullRead(s.getBranch()), now);
		expect([...full.keys()]).toEqual(["new"]);
		expectFencedThenFull(s, id, branchTimeReducer, undefined, full, now);
	});
});

interface SizeRow {
	rate: number;
	hour: number;
	/** The record as its compaction holds it, in bytes of JSON text; null where it was left out. */
	storedBytes: number | null;
	/** Each reducer's stored state, base64 of its compressed JSON, in bytes. */
	states: Record<string, number>;
	carriedBytes: number;
	idsBytes: number;
	fenced: string[];
}

describe("record sizes", () => {
	it("on the 10-day relay fixture at 2, 6 and 12 cards an hour, and with Hindsight 25, 50 and 125 turns behind", async () => {
		const rows: SizeRow[] = [];
		const lags: unknown[] = [];
		for (const rate of [2, 6, 12]) {
			const rateRows: SizeRow[] = [];
			// longSession compares every reducer's reads from each record with its reader (`compareRecordReads`).
			const { session, sizes } = longSession(BOUNDED, rate, 240, (s, id, hour) => {
				const record = (s.getEntry(id) as CompactionEntry).resume;
				const states = Object.fromEntries(
					Object.entries(record?.reducers.states ?? {}).map(([key, value]) => [key, Buffer.byteLength(value)]),
				);
				rateRows.push({
					rate,
					hour,
					storedBytes: record ? Buffer.byteLength(JSON.stringify(record)) : null,
					states,
					carriedBytes: Buffer.byteLength(JSON.stringify(record?.carried ?? [])),
					idsBytes: Buffer.byteLength(JSON.stringify(record?.ids ?? null)),
					fenced: [],
				});
			});
			expect(sizes).toHaveLength(60);
			expect(sizes.flatMap(size => size.differences)).toEqual([]);
			for (const size of sizes) expect(size.reads).toBeGreaterThan(0);
			for (const row of rateRows) {
				row.fenced = sizes.find(size => size.hour === row.hour)?.fences ?? [];
				console.log(JSON.stringify(row));
			}
			rows.push(...rateRows);
			// Hindsight `lag` user turns behind: a retain marker naming that turn, written right after it, as a Hindsight
			// that stopped there leaves it. Every record from then on carries the messages since that position forward, so
			// the state is folded from `init()` over the entries before the last record's cut (which a record built on the
			// previous one equals, by the comparisons), and measured alone and in that record.
			const last = session.getEntries().findLast(entry => entry.type === "compaction") as CompactionEntry;
			const record = last.resume!;
			const entries = session.getEntries();
			const cut = entries.findIndex(entry => entry.id === record.cutEntryId);
			const pathIds = new Set(session.getBranch().map(entry => entry.id));
			const turns = entries
				.slice(0, cut)
				.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.id] : []));
			for (const lag of [25, 50, 125]) {
				const target = turns.at(-lag)!;
				persistRetainedThrough(session, `bank-lag-${lag}`, target);
				const marker = session.getEntries().at(-1)!;
				const at = entries.findIndex(entry => entry.id === target);
				const lagged = [...entries.slice(0, at + 1), marker, ...entries.slice(at + 1, cut)];
				const states = foldSessionReducers(lagged, new Set([...pathIds, marker.id]), record.builtAt);
				const transcript = states.states["core.memory-transcript"]!;
				const recordBytes = Buffer.byteLength(JSON.stringify({ ...record, reducers: states }));
				const row = {
					rate,
					lag,
					memoryTranscriptBytes: Buffer.byteLength(transcript),
					memoryTranscriptRawBytes: Buffer.byteLength(
						JSON.stringify(decodeReducerState(states, "core.memory-transcript")),
					),
					recordBytes,
					underCap: recordBytes <= RESUME_RECORD_MAX_BYTES,
				};
				lags.push(row);
				console.log(JSON.stringify(row));
			}
			Bun.gc(true);
		}
		if (process.env.REDUCER_SIZES_REPORT) {
			await Bun.write(
				process.env.REDUCER_SIZES_REPORT,
				`${JSON.stringify({ cap: RESUME_RECORD_MAX_BYTES, rows, lags }, null, 1)}\n`,
			);
		}
		for (const row of rows) expect(row.storedBytes).not.toBeNull();
	}, 1_800_000);
});
