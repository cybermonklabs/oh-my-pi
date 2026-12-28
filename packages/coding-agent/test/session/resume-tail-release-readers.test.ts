/**
 * The readers the published release added after the session-store members' bases, after a resume that read a session
 * from its newest compaction on: each gives what it gives after a resume that read the session whole, without a
 * walk past the cut (the fence), and the readers that run at open or every turn read no entry before the cut. Ids and
 * the clock are fixed, and each open starts from the same bytes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
	type ThinkingContent,
	type Tool,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type MemoryTranscriptState,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import {
	type CustomMessage,
	convertToLlm,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { readResumeIdSet } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	addStoredLineTerm,
	hashedStoredLine,
	storedLineHash,
	storedLineTerm,
} from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import * as sessionMigrations from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { modelCooldownHoldMessage } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { unpackOrigins, usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { answer, copiesIn, toolCallAnswer } from "../helpers/anthropic-gateway";
import { MESSAGE_START_FRAME, OVERLOADED_FRAME, RATE_LIMIT_FRAME, TEXT_FRAMES } from "../helpers/kept-turn-session";
import { watchFullHistoryReads } from "./reducer-readers";
import {
	ANTHROPIC_NATIVE_KEPT_NONE,
	assistant,
	declareResumeExtensions,
	deterministic,
	FIXED_NOW,
	FullReadStorage,
	type OpenedSession,
	openAgentSession,
	recordsWithOffsets,
	REOPEN_IDS,
	rewriteCompaction,
	shapeOf,
	toolResult,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";

const KiB = 1024;

/** What {@link generateCompactedSession} wrote. */
interface Fixture {
	dir: string;
	file: string;
	bytes: Uint8Array<ArrayBuffer>;
}

/** Appends of {@link generateCompactedSession}, each at its place in the session. */
interface FixtureSteps {
	/** Before the compaction's cut. */
	beforeCut?: (manager: SessionManager) => void;
	/** After the cut and before the compaction: among the entries the compaction keeps. */
	kept?: (manager: SessionManager) => void;
	/**
	 * The compaction is an Anthropic-native one that summarized every message and keeps none: the cut is the
	 * compaction itself, and `kept` appends before the cut.
	 */
	keepsNone?: boolean;
	/** After the compaction. */
	afterCompaction?: (manager: SessionManager) => void;
}

/**
 * A compacted session of about 1.2 MB at a new file under `dir`, written through `SessionManager` on file storage
 * while {@link deterministic}: `beforeCut` appends at the start, about 1,200 KiB of requests and replies follow (a
 * resume reads a session of 1 MiB or more from its newest compaction's cut on), `kept` appends, then a compaction that
 * keeps the last 25 requests and replies and what `kept` appended (or keeps none), then `afterCompaction` appends.
 */
async function generateCompactedSession(dir: string, steps: FixtureSteps): Promise<Fixture> {
	await declareResumeExtensions(dir);
	const undo = deterministic();
	try {
		const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		manager.appendModelChange("anthropic/claude-opus-5-5");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		steps.beforeCut?.(manager);
		const storage = new FileSessionStorage();
		const until = storage.statSync(file).size + 1200 * KiB;
		const ids: string[] = [];
		for (let n = 0; storage.statSync(file).size < until; n++) {
			const text = `message ${n} `.repeat(320);
			ids.push(manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")));
		}
		steps.kept?.(manager);
		if (steps.keepsNone) {
			manager.appendCompaction("summary", undefined, "", 1000, { preserveData: ANTHROPIC_NATIVE_KEPT_NONE });
		} else {
			manager.appendCompaction("summary", undefined, ids.at(-25)!, 1000);
		}
		steps.afterCompaction?.(manager);
		await manager.close();
		return { dir, file, bytes: await Bun.file(file).bytes() };
	} finally {
		undo();
	}
}

/**
 * Fix the monotonic clock (`performance.now()`) for one run, as {@link deterministic} fixes the wall clock: it stands
 * still but for the waits the run sleeps through `scheduler.wait`, each of which still waits and then moves it on by
 * its delay, so a deadline on it (`sleepLong`, the retry's backoff) passes. A provider reply's `duration` and `ttft`
 * are read off this clock, and no reply's stream holds such a wait: both runs store the same replies, so a resume
 * record's stored ranges and digests of them agree. Returns the undo.
 */
function fixMonotonicClock(): () => void {
	const fixed = performance.now();
	let waited = 0;
	const wait = scheduler.wait.bind(scheduler);
	const now = vi.spyOn(performance, "now").mockImplementation(() => fixed + waited);
	const sleep = vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
		await wait(delay, options);
		waited += delay;
	});
	return () => {
		sleep.mockRestore();
		now.mockRestore();
	};
}

/** Where {@link deterministicEntryIds} counts the draws that mint no entry id from: past every id a run mints. */
const OTHER_DRAWS = 2 * REOPEN_IDS;

/**
 * {@link deterministic} for a run on the fixture: the wall clock fixed, and each draw of `crypto.randomUUID` the next
 * of a count, one that mints an entry id (`generateId`) from {@link REOPEN_IDS} and any other from {@link OTHER_DRAWS}.
 * The two runs of a feature make other draws at other times that mint no entry id: each names a cold store's file when
 * it first makes an entry cold, the full one as it reads the entries before the cut at open and the partial one later,
 * and the first binding of an inline extension in the process names its reducer owner. On one count those draws would
 * give the two runs' entries other ids, and so other stored lines and other proofs of them in a record. Returns the
 * undo.
 */
function deterministicEntryIds(): () => void {
	setSystemTime(new Date(FIXED_NOW));
	let entries = REOPEN_IDS;
	let others = OTHER_DRAWS;
	let minting = false;
	const generate = sessionMigrations.generateId;
	const mint = vi.spyOn(sessionMigrations, "generateId").mockImplementation(byId => {
		minting = true;
		try {
			return generate(byId);
		} finally {
			minting = false;
		}
	});
	const draw = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
		const next = minting ? ++entries : ++others;
		return `00000000-0000-4000-8000-${next.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
	});
	return () => {
		draw.mockRestore();
		mint.mockRestore();
		setSystemTime();
	};
}

/** The history reads of a run so far: the history fence hits during it, and whether the history is loaded. */
interface HistoryReads {
	fences: number;
	loaded: boolean;
}

/**
 * One run of a feature: its result, its history reads, and, when asked for, what a full open of the stored session
 * gives after the run's close.
 */
interface Run<T> extends HistoryReads {
	result: T;
	stored?: string;
}

/**
 * `feature` on an `AgentSession` over the fixture, once after a partial resume and once after a full one, each opened
 * with `open`'s SDK options and provider replies ({@link openAgentSession}), ids and both clocks fixed
 * ({@link deterministic}, {@link fixMonotonicClock}). A feature whose result reads every entry ({@link sessionOutcome})
 * takes its own `reads` before that.
 */
async function onBothPaths<T>(
	f: Fixture,
	feature: (opened: OpenedSession, reads: () => HistoryReads) => Promise<T>,
	open: {
		options?: Partial<CreateAgentSessionOptions>;
		reply?: (turn: number) => Response;
		/** After each run's close, read what a full open of the stored session gives ({@link reopenedOutcome}). */
		reopen?: boolean;
		/**
		 * The full run reads the stored bytes without their resume records ({@link withoutResumeRecords}), so no reader
		 * starts from a record: a full open. Off, it reads them with the records, as a feature whose stored session is
		 * compared entry by entry, records included, needs.
		 */
		fullOpen?: boolean;
	} = {},
): Promise<[Run<T>, Run<T>]> {
	const runs: Run<T>[] = [];
	for (const [storage, expected] of [
		[new FileSessionStorage(), "partial"],
		[new FullReadStorage(), "full"],
	] as const) {
		await Bun.write(f.file, expected === "full" && open.fullOpen ? withoutResumeRecords(f.bytes) : f.bytes);
		const undo = deterministicEntryIds();
		const unfixClock = fixMonotonicClock();
		const fences = SessionManager.historyFenceHits.total;
		const manager =
			expected === "full"
				? await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true })
				: undefined;
		const semantic = manager ? watchFullHistoryReads(manager) : undefined;
		let opened: OpenedSession | undefined;
		let run: Run<T>;
		try {
			opened = await openAgentSession(
				f.file,
				f.dir,
				storage,
				{ ...open.options, ...(manager && { sessionManager: manager }) },
				open.reply,
			);
			expect(opened.path).toBe(expected);
			expect(opened.manager.isHistoryLoaded()).toBe(expected === "full");
			const { manager: resumed } = opened;
			const reads = (): HistoryReads => ({
				fences: SessionManager.historyFenceHits.total - fences,
				loaded: resumed.isHistoryLoaded(),
			});
			const result = await feature(opened, reads);
			semantic?.check();
			run = { result, ...reads() };
		} finally {
			semantic?.restore();
			await opened?.close();
			unfixClock();
			undo();
		}
		if (open.reopen) run.stored = await reopenedOutcome(f);
		runs.push(run);
	}
	return [runs[0]!, runs[1]!];
}

/** A tool definition as a `tool-definitions` entry stores it. */
function definition(name: string, description: string): Tool {
	return { name, description, parameters: { type: "object", properties: { path: { type: "string" } } } };
}

/** A reply that failed after it streamed `text`. */
function failedTurn(text: string): AssistantMessage {
	return { ...assistant(text, "anthropic"), stopReason: "error", errorMessage: "stream failed" };
}

/** The wall-clock measures a stored reply carries, which no two runs share. */
const TIMINGS: Record<string, true> = { duration: true, ttft: true };

/**
 * What a recovery left of the stored session: the shape of every entry, the newest entries whole but for their
 * {@link TIMINGS}, and the leaf. It lists every entry, so it reads the entries before the cut first: a recovery reads
 * them only where it needs them.
 */
async function storedOutcome(manager: SessionManager): Promise<unknown> {
	await manager.loadHistory();
	const entries = manager.getEntries();
	const newest = JSON.parse(
		JSON.stringify(entries.slice(-6), (key, value) => (Object.hasOwn(TIMINGS, key) ? undefined : value)),
	);
	return { shape: shapeOf(entries), newest, leaf: manager.getLeafId() };
}

/**
 * `entry` as its JSON gives it, the reducer states of a compaction's resume record decoded from their compressed
 * text, so the replies those states hold are compared as the entries themselves are. Only {@link reopenedOutcome}
 * takes it. `core.usage`'s packed origin buckets that do not decode throw.
 */
function withRecordStatesDecoded(entry: SessionEntry): unknown {
	const plain = JSON.parse(JSON.stringify(entry));
	if (entry.type !== "compaction" || !entry.resume) return plain;
	const { reducers } = entry.resume;
	plain.resume.reducers.states = Object.fromEntries(
		Object.keys(reducers.states).map(id => [id, decodeReducerState(reducers, id)]),
	);
	const usage = plain.resume.reducers.states[usageReducer.id];
	for (const bucket of ["older", "newer"]) {
		if (!unpackOrigins(usage.origins[bucket])) {
			throw new Error(`${usageReducer.id}: the origins of compaction ${entry.id}'s record do not decode`);
		}
	}
	return plain;
}

/**
 * The ids of the entries before each compaction record's cut (`cutEntryId`, in file order) that the record's id
 * filter does not hold, by compaction id: a record's filter holds every entry it covers. A record without an id set
 * holds none of them, and one whose cut is not stored names the cut.
 */
function idsMissingFromRecords(entries: readonly SessionEntry[]): Record<string, string[]> {
	const missing: Record<string, string[]> = {};
	for (const entry of entries) {
		if (entry.type !== "compaction" || !entry.resume) continue;
		const { ids, cutEntryId } = entry.resume;
		const holds = ids ? readResumeIdSet(ids) : () => false;
		const cut = entries.findIndex(candidate => candidate.id === cutEntryId);
		const absent =
			cut < 0 ? [cutEntryId] : entries.slice(0, cut).flatMap(before => (holds(before.id) ? [] : [before.id]));
		if (absent.length > 0) missing[entry.id] = absent;
	}
	return missing;
}

/**
 * The ids of the items of each compaction record's `core.memory-transcript` state whose proof is not the sum of the
 * terms of the lines `bytes` stores from the item's line to the state's `proofEnd`, by compaction id: a stream from an
 * item checks the lines it reads against that sum.
 */
function proofsUnlikeStoredLines(entries: readonly SessionEntry[], bytes: Uint8Array): Record<string, string[]> {
	const terms = new Map<number, number>();
	for (let start = 0; start < bytes.length;) {
		const newline = bytes.indexOf(0x0a, start);
		const end = newline === -1 ? bytes.length : newline + 1;
		const line = hashedStoredLine(start, end - start, bytes.subarray(start, newline === -1 ? end : newline));
		terms.set(start, storedLineTerm(start, end - start, storedLineHash(line)!));
		start = end;
	}
	const unlike: Record<string, string[]> = {};
	for (const entry of entries) {
		if (entry.type !== "compaction" || !entry.resume) continue;
		const { reducers } = entry.resume;
		if (!Object.hasOwn(reducers.states, memoryTranscriptReducer.id)) continue;
		const state = decodeReducerState(reducers, memoryTranscriptReducer.id) as MemoryTranscriptState;
		const ids = Object.entries(state.items).flatMap(([id, item]) => {
			if (item.proof === undefined) return [];
			let proof = 0;
			for (const [start, term] of terms) {
				if (start >= item.line!.start && start < state.proofEnd!) proof = addStoredLineTerm(proof, term);
			}
			return proof === item.proof ? [] : [id];
		});
		if (ids.length > 0) unlike[entry.id] = ids;
	}
	return unlike;
}

/** {@link storedOutcome} and the model requests of a run on an `AgentSession`, as JSON. */
async function sessionOutcome(manager: SessionManager, requests: readonly unknown[]): Promise<string> {
	return JSON.stringify({ stored: await storedOutcome(manager), requests });
}

/**
 * What a later full open of the fixture's stored session gives, as JSON: a {@link storedOutcome}
 * whose newest entries are {@link withRecordStatesDecoded}, and the newest messages of the context it rebuilds for the
 * model, without their {@link TIMINGS}. Every compaction record's id filter holds each entry before its cut
 * ({@link idsMissingFromRecords}), and each of its memory-transcript proofs is the one its stored lines give
 * ({@link proofsUnlikeStoredLines}).
 */
async function reopenedOutcome(f: Fixture): Promise<string> {
	const bytes = await Bun.file(f.file).bytes();
	const reopened = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
	const semantic = watchFullHistoryReads(reopened);
	try {
		const entries = reopened.getEntries();
		expect(idsMissingFromRecords(entries)).toEqual({});
		expect(proofsUnlikeStoredLines(entries, bytes)).toEqual({});
		const withoutTimings = (value: unknown) =>
			JSON.parse(JSON.stringify(value, (key, field) => (Object.hasOwn(TIMINGS, key) ? undefined : field)));
		const stored = {
			shape: shapeOf(entries),
			newest: withoutTimings(entries.slice(-6).map(withRecordStatesDecoded)),
			leaf: reopened.getLeafId(),
		};
		const context = withoutTimings(reopened.buildSessionContext().messages.slice(-6));
		semantic.check();
		return JSON.stringify({ stored, context });
	} finally {
		semantic.restore();
		await reopened.close();
	}
}

/**
 * `feature` on a `SessionManager` over the fixture, once after a partial resume and once after a full one, ids and
 * clock fixed: each run's result, the partial run's first. A feature takes its `reads` before its result reads every
 * entry ({@link storedOutcome}).
 */
async function onBothManagers<T>(
	f: Fixture,
	feature: (manager: SessionManager, reads: () => HistoryReads) => Promise<T>,
): Promise<[T, T]> {
	const results: T[] = [];
	for (const [storage, full] of [
		[new FileSessionStorage(), false],
		[new FullReadStorage(), true],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministicEntryIds();
		const fences = SessionManager.historyFenceHits.total;
		const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
		const semantic = full ? watchFullHistoryReads(manager) : undefined;
		try {
			expect(manager.isHistoryLoaded()).toBe(full);
			results.push(
				await feature(manager, () => ({
					fences: SessionManager.historyFenceHits.total - fences,
					loaded: manager.isHistoryLoaded(),
				})),
			);
			semantic?.check();
		} finally {
			semantic?.restore();
			await manager.close();
			undo();
		}
	}
	return [results[0]!, results[1]!];
}

/**
 * A `TurnRecovery` over `manager` whose agent holds `messages`: the members the recoveries that drop a stored turn
 * read, every message already persisted.
 */
function recoveryOver(manager: SessionManager, messages: AgentMessage[]): TurnRecovery {
	const host = {
		agent: {
			state: { messages },
			replaceMessages: (next: AgentMessage[]) => messages.splice(0, messages.length, ...next),
			appendMessage: (message: AgentMessage) => messages.push(message),
		},
		sessionManager: manager,
		waitForSessionMessagePersistence: () => Promise.resolve(),
		persistedAssistantEntryId: () => undefined,
		withBashBranchTransition: (operation: () => void) => operation(),
		runAutoCompaction: () => Promise.resolve({ continuationScheduled: false }),
	} as unknown as TurnRecoveryHost;
	return new TurnRecovery(host, { deferFallbackChainValidation: true });
}

/** The stored message of the entry `id`. */
function storedMessage(manager: SessionManager, id: string): AgentMessage {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`No message entry ${id}`);
	return entry.message;
}

/** Session tails a Retry acts on, each through another branch of `TurnRecovery.retry`. */
const RETRY_TAILS: Record<string, (manager: SessionManager) => void> = {
	// A rebuild carries the failed turn on the request before it: Retry marks it replaced by its entry.
	"a failed turn the rebuild carries": manager => {
		manager.appendMessage(user("the last request"));
		manager.appendMessage(failedTurn("a partial answer"));
	},
	// A drop mark leaves the turn out of the live context: Retry reads the stored transcript for it.
	"a failed turn the live context dropped": manager => {
		manager.appendMessage(user("the last request"));
		const failed = manager.appendMessage(failedTurn("a partial answer"));
		manager.appendCustomEntry(RETRY_REPLACED_TURN_ENTRY_TYPE, { entryId: failed, dropped: true });
	},
	// Every call of the last reply failed, then an Esc cut the turn off: Retry moves the branch back to the reply
	// and runs the calls again.
	"a failed tool batch": manager => {
		manager.appendMessage(user("run the probe"));
		manager.appendMessage({
			...assistant("", "anthropic"),
			content: [{ type: "toolCall", id: "call-probe", name: "probe", arguments: {} }],
			stopReason: "toolUse",
		});
		manager.appendMessage({ ...toolResult("probe", undefined), toolCallId: "call-probe", isError: true });
		manager.appendMessage({ ...assistant("", "anthropic"), content: [], stopReason: "aborted" });
	},
};

/**
 * The recoveries that drop a stored failed turn, each called with the turn and the request before it, and whether the
 * drop copies the rows after the turn.
 */
const DROPS: Record<
	string,
	{
		copiesRows: boolean;
		drop: (manager: SessionManager, prompt: AgentMessage, turn: AssistantMessage) => Promise<unknown>;
	}
> = {
	dropPersistedAssistantTurn: {
		copiesRows: true,
		drop: (manager, prompt, turn) => recoveryOver(manager, [prompt, turn]).dropPersistedAssistantTurn(turn),
	},
	dropPersistedAssistantTurnDurably: {
		copiesRows: true,
		drop: (manager, prompt, turn) => recoveryOver(manager, [prompt, turn]).dropPersistedAssistantTurnDurably(turn),
	},
	// The live context no longer holds the turn: the drop is recorded by a mark.
	recordDroppedTurn: {
		copiesRows: false,
		drop: (manager, prompt, turn) => recoveryOver(manager, [prompt]).recordDroppedTurn(turn),
	},
	// No compaction runs: the turn is taken out, then restored.
	runRecoveryCompactionWithRollback: {
		copiesRows: true,
		drop: (manager, prompt, turn) =>
			recoveryOver(manager, [prompt, turn]).runRecoveryCompactionWithRollback("overflow", turn, {
				autoContinue: false,
				owner: "maintenance",
			}),
	},
};

/** A turn that started a checkpoint: the request, the reply that called `checkpoint`, and the call's result. */
function appendCheckpointTurn(manager: SessionManager): void {
	manager.appendMessage(user("explore behind a checkpoint"));
	manager.appendMessage({
		...assistant("", "anthropic"),
		content: [{ type: "toolCall", id: "call-checkpoint", name: "checkpoint", arguments: { goal: "explore" } }],
		stopReason: "toolUse",
	});
	manager.appendMessage({
		...toolResult("checkpoint", { startedAt: new Date(FIXED_NOW).toISOString() }),
		toolCallId: "call-checkpoint",
	});
}

/** Where the pending checkpoint a resume restores lies: before the newest compaction's cut, or after it. */
const CHECKPOINT_PLACES: Record<string, FixtureSteps> = {
	"before the cut": { beforeCut: appendCheckpointTurn },
	"after the cut": { afterCompaction: appendCheckpointTurn },
};

/** A request and its answer: the newest conversation entries of the branch. */
function appendLastTurn(manager: SessionManager): void {
	manager.appendMessage(user("the last request"));
	manager.appendMessage(assistant("the last answer", "anthropic"));
}

/**
 * Where the newest conversation entry of the branch lies, which a keyed `/btw` turn names as its base, and whether a
 * partial resume reads the entries before the cut for it.
 */
const BTW_BASES: Record<string, { steps: FixtureSteps; loadsHistory: boolean }> = {
	// The branch from the cut on holds conversation entries: the newest of them is the branch's.
	"after the cut": { steps: { afterCompaction: appendLastTurn }, loadsHistory: false },
	// A compaction that keeps none, then the exit record a stopped process wrote: the branch from the cut on holds no
	// conversation entry.
	"before the cut": {
		steps: {
			kept: appendLastTurn,
			keepsNone: true,
			afterCompaction: manager => {
				manager.appendCustomEntry("session_exit", {
					reason: "SIGTERM",
					kind: "signal",
					recordedAt: new Date(FIXED_NOW).toISOString(),
				});
			},
		},
		loadsHistory: true,
	},
};

/** A notice a `/btw` topic's first question sent, as the topic saved it. */
const SAVED_NOTICE: CustomMessage = {
	role: "custom",
	customType: "test.saved-notice",
	content: "a notice the topic's first question sent",
	display: false,
	timestamp: FIXED_NOW,
};

/** A reply's usage that bills nothing. */
const NO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * A Gemini reply that writes distinct planning headers and no tool call until the loop guard aborts it, as in
 * `agent-session-gemini-header-interrupt.test.ts`: the abort ends the stream with the reply `aborted`.
 */
function headerRunawayStream(model: Model<Api>, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const thinking: ThinkingContent = { type: "thinking", thinking: "" };
	const partial: AssistantMessage = {
		role: "assistant",
		content: [thinking],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: NO_USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
	};
	let aborted = false;
	options?.signal?.addEventListener(
		"abort",
		() => {
			if (aborted) return;
			aborted = true;
			stream.push({
				type: "error",
				reason: "aborted",
				error: { ...partial, content: [{ ...thinking }], stopReason: "aborted" },
			});
		},
		{ once: true },
	);
	void (async () => {
		stream.push({ type: "start", partial });
		stream.push({ type: "thinking_start", contentIndex: 0, partial });
		for (let i = 0; i < GEMINI_HEADER_RUNAWAY_THRESHOLD + 2; i++) {
			if (aborted) return;
			const delta = `**Refining Stage ${i}**\n\nReworking module_${i} so handler_${i} routes Stage${i}Result through render_${i}.\n\n`;
			thinking.thinking += delta;
			stream.push({ type: "thinking_delta", contentIndex: 0, delta, partial });
			// A zero-length yield, not a wait: the guard's abort lands between two deltas, as from a provider.
			await Bun.sleep(0);
		}
		if (aborted) return;
		stream.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
		stream.push({ type: "done", reason: "stop", message: partial });
	})();
	return stream;
}

/** A reply of `text`. */
function textStream(model: Model<Api>, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: NO_USAGE,
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

/** The mock API source of the refused-request routes. */
const REFUSAL_MOCK_API = "test/resume-tail-release-readers";

/** An OpenAI route, answered by a mock-API model, as in `agent-session-cyber-policy-refusal.test.ts`. */
const REFUSAL_MODELS_YML = `providers:
  gateway-openai:
    api: openai-responses
    baseUrl: http://127.0.0.1:1/v1
    auth: none
    models:
      - id: openai/gpt-6.1-sol
        name: gpt-6.1-sol
        contextWindow: 400000
        maxTokens: 128000
`;

/** A model-cooldown hold of the gateway's OpenAI route: the held turn is dropped and walks to another family. */
function heldOpenAiReply(route: string, modelRegistry: ModelRegistry): MockResponse {
	const untilMs = Date.now() + 60_000;
	modelRegistry.suppressSelector(route, untilMs, "cooldown");
	return { stopReason: "error", errorMessage: modelCooldownHoldMessage(route, untilMs, "cooldown") };
}

/** A streamed provider reply of `body`'s frames. */
function sse(body: string): Response {
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A reply that ends its turn with no content at all: an empty stop. */
const EMPTY_STOP_FRAMES =
	MESSAGE_START_FRAME +
	`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } })}\n\n` +
	`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;

/** The SDK options of a session whose automatic retry is on, as by default, with short waits. */
function retryOn(): Partial<CreateAgentSessionOptions> {
	return {
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.maxDelayMs": 10,
			"retry.maxRetries": 2,
			"retry.modelFallback": false,
		}),
	};
}

/**
 * The first reply of the turn after a resume, each one an automatic recovery answers, with retry on: the recovery and
 * the readers of the stored branch it reaches (`turn-recovery.ts`).
 */
const RECOVERED_REPLIES: Record<string, () => Response> = {
	// The reply is kept and continued (`#recordContinueReminder`, `#continuedStamps`).
	"an overload after visible text": () => sse(MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME),
	// The reply is retried: its error entry is pending (`#recordPendingRetryError`) until the saga closes and marks it
	// recovered (`#markPendingRetryErrors`).
	"a rate limit after visible text": () => sse(MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME),
};

/**
 * A compaction an embedder appends through the public `SessionManager` while a turn runs: the session event it is
 * appended at, the kind of entry appended right before it that it keeps from (so its cut lies past the turn), and
 * whether the live context is rebuilt from it.
 */
interface PublicCompaction {
	at: "turn_end" | "auto_retry_start";
	keptFrom: "custom" | "custom_message";
	rebuild: boolean;
}

/** Appends `compaction` on `manager` and, when it says so, rebuilds the live context of `session` from it. */
function appendPublicCompaction(compaction: PublicCompaction, session: AgentSession, manager: SessionManager): void {
	const cut =
		compaction.keptFrom === "custom"
			? manager.appendCustomEntry("test.cut", { note: "after the turn" })
			: manager.appendCustomMessageEntry("test.cut", "a note after the turn", false);
	manager.appendCompaction("a summary written while the turn runs", undefined, cut, 1000);
	if (compaction.rebuild) session.agent.replaceMessages(manager.buildSessionContext().messages);
}

/**
 * Public compactions during a turn whose reply a rate limit cut after visible text, each putting the newest cut past
 * an entry another recovery reads, and the stored mark that recovery writes (`turn-recovery.ts`).
 */
const RETRY_COMPACTIONS: Record<string, PublicCompaction & { mark: string }> = {
	// The saga's close marks the pending error recovered (`#markPendingRetryErrors`).
	"while the retry waits, kept from a hidden message": {
		at: "auto_retry_start",
		keptFrom: "custom_message",
		rebuild: true,
		mark: '"status":"recovered"',
	},
	// No message follows the failed turn, so the continue reminder still follows it (`#recordContinueReminder`).
	"while the retry waits, kept from a custom entry": {
		at: "auto_retry_start",
		keptFrom: "custom",
		rebuild: true,
		mark: '"customType":"continue-reminder"',
	},
	// The live context keeps the failed turn, which the saga's success marks continued (`#continuedStamps`).
	"while the retry waits, the live context kept": {
		at: "auto_retry_start",
		keptFrom: "custom_message",
		rebuild: false,
		mark: '"continued":true',
	},
	// The failed turn's error is found to be pending after the turn ended (`#recordPendingRetryError`).
	"at the failed turn's end": {
		at: "turn_end",
		keptFrom: "custom_message",
		rebuild: false,
		mark: '"status":"recovered"',
	},
};

describe("release readers after a partial resume", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const compactAt of ["before resume", "after resume"] as const) {
		it(`prunes the native replay across /clear when compacted ${compactAt}, without loading older history`, async () => {
			using dir = TempDir.createSync("@omp-resume-release-prune-");
			const body = "export const value = 1;\n".repeat(200);
			let targets: { snapshot: string; useless: string; read: string } | undefined;
			const appendRead = (manager: SessionManager, callId: string): string => {
				manager.appendMessage({
					...assistant("", "anthropic"),
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "src/replayed.ts" } }],
				});
				return manager.appendMessage({
					...toolResult("read", {}),
					toolCallId: callId,
					content: [{ type: "text", text: body }],
				});
			};
			const appendReplay = (manager: SessionManager): void => {
				const snapshot = manager.appendMessage(user("the native compaction snapshot"));
				manager.appendMessage({
					...assistant("", "anthropic"),
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "replayed-grep", name: "grep", arguments: { pattern: "value" } }],
				});
				const useless = manager.appendMessage({
					...toolResult("grep", {}),
					toolCallId: "replayed-grep",
					content: [{ type: "text", text: body }],
					useless: true,
				});
				manager.appendResetBoundary();
				const read = appendRead(manager, "replayed-read");
				manager.appendCompaction("native summary", undefined, "", 1000, {
					preserveData: ANTHROPIC_NATIVE_KEPT_NONE,
					providerReplayThroughEntryId: snapshot,
				});
				targets = { snapshot, useless, read };
			};
			const f = await generateCompactedSession(dir.path(), {
				afterCompaction: compactAt === "before resume" ? appendReplay : undefined,
			});
			const [partial, full] = await onBothPaths(
				f,
				async ({ session, manager, path }) => {
					if (compactAt === "after resume") appendReplay(manager);
					if (!targets) throw new Error("Expected the compaction's replayed results");
					const { snapshot, useless, read } = targets;
					if (path === "partial" && compactAt === "before resume") {
						expect(manager.getLoadedBranch().some(entry => entry.id === snapshot)).toBe(false);
					}
					const context = session.buildDisplaySessionContext();
					for (const toolCallId of ["replayed-grep", "replayed-read"]) {
						expect(
							context.messages.some(
								message => message.role === "toolResult" && message.toolCallId === toolCallId,
							),
						).toBe(true);
					}
					session.agent.replaceMessages(context.messages);
					appendRead(manager, "newer-read");
					const final = assistant("Read the newer contents.", "anthropic");
					// Prefix-bound thinking blocks warm-cache pruning with this assistant suffix. Age the final message
					// past maintenance's 90-minute idle threshold on each path before the turn ends.
					setSystemTime(new Date(final.timestamp + 91 * 60_000));
					session.agent.emitExternalEvent({ type: "message_end", message: final });
					session.agent.emitExternalEvent({ type: "agent_end", messages: [final] });
					await session.waitForIdle();
					return [useless, read].map(id => {
						const entry = manager.getEntry(id);
						if (entry?.type !== "message" || entry.message.role !== "toolResult") {
							throw new Error(`Expected replayed tool result ${id}`);
						}
						expect(entry.message.prunedAt).toBeDefined();
						return entry.message.content;
					});
				},
				{
					fullOpen: true,
					options: {
						settings: Settings.isolated({
							"compaction.enabled": false,
							"compaction.supersedeReads": true,
							"compaction.dropUseless": true,
							"retry.enabled": false,
						}),
					},
				},
			);
			expect(partial).toMatchObject({ fences: 0, loaded: false });
			expect(partial.result).toEqual(full.result);
		}, 120_000);
	}

	// The definitions a session stored for the tools its requests sent are given to the agent as sent at open
	// (`SessionTools.#restoreSentToolDefinitions`), so a tool withdrawn before a restart keeps its bytes. Read by a
	// whole-branch walk, a partial resume failed to open at all.
	it("gives the agent the tool definitions a full resume gives it, without reading the entries before the cut", async () => {
		using dir = TempDir.createSync("@omp-resume-release-tools-");
		const f = await generateCompactedSession(dir.path(), {
			beforeCut: manager => {
				manager.appendCustomEntry("tool-definitions", [
					definition("probe", "first probe"),
					definition("lint", "lint"),
				]);
			},
			afterCompaction: manager => {
				manager.appendCustomEntry("tool-definitions", [definition("probe", "second probe")]);
				manager.appendMessage(user("the last request"));
				manager.appendMessage(assistant("the last answer", "anthropic"));
			},
		});
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, requests }) => {
				const atOpen = {
					probe: session.agent.sentToolDefinition("probe") ?? null,
					lint: session.agent.sentToolDefinition("lint") ?? null,
				};
				await session.prompt("the next request");
				expect(requests).toHaveLength(1);
				return JSON.stringify({ atOpen, request: requests[0] });
			},
			{ fullOpen: true },
		);
		// The partial resume reads no entry before the cut, at open or for the first request.
		expect(partial).toMatchObject({ fences: 0, loaded: false });
		expect(partial.result).toBe(full.result);
		expect(JSON.parse(partial.result).atOpen).toEqual({
			probe: definition("probe", "second probe"),
			lint: definition("lint", "lint"),
		});
	}, 120_000);

	// The recoveries find a turn's entry, and the marks that name it, among the entries held, and copy the rows after a
	// dropped turn, a compaction among them: the copy of a compaction reads the whole branch, so a drop reads the history
	// first; the drop's mark (`recordDroppedTurn`) copies nothing and reads none.
	it.each(Object.keys(DROPS))(
		"%s changes the stored session as after a full resume",
		async name => {
			using dir = TempDir.createSync("@omp-resume-release-drop-");
			const { copiesRows, drop } = DROPS[name]!;
			let prompt = "";
			let failed = "";
			const f = await generateCompactedSession(dir.path(), {
				// The failed turn lies among the kept entries, so the rows after it hold the compaction.
				kept: manager => {
					prompt = manager.appendMessage(user("the failing request"));
					failed = manager.appendMessage(failedTurn("a partial answer"));
				},
				afterCompaction: manager => {
					manager.appendMessage(user("a request after the compaction"));
					manager.appendMessage(assistant("an answer after the compaction", "anthropic"));
				},
			});
			const [partial, full] = await onBothManagers(f, async (manager, reads) => {
				const turn = storedMessage(manager, failed) as AssistantMessage;
				await drop(manager, storedMessage(manager, prompt), turn);
				return { ...reads(), outcome: JSON.stringify(await storedOutcome(manager)) };
			});
			expect(partial.outcome).toBe(full.outcome);
			expect(partial.loaded).toBe(copiesRows);
		},
		120_000,
	);

	// Retry finds the failed turn's entry, its marks, or the reply whose calls it runs again, among the entries held,
	// where a full resume finds them on the whole stored branch.
	it.each(Object.keys(RETRY_TAILS))(
		"retries %s as after a full resume",
		async tail => {
			using dir = TempDir.createSync("@omp-resume-release-retry-");
			const f = await generateCompactedSession(dir.path(), { afterCompaction: RETRY_TAILS[tail] });
			const [partial, full] = await onBothPaths(f, async ({ session, manager, requests }, reads) => {
				const retried = await session.retry();
				await session.waitForIdle();
				return {
					...reads(),
					retried,
					requests: requests.length,
					outcome: await sessionOutcome(manager, requests),
				};
			});
			expect(partial.result.outcome).toBe(full.result.outcome);
			expect(partial.result).toMatchObject({ retried: true, requests: 1, fences: 0, loaded: false });
		},
		120_000,
	);

	// A resume of a turn cut off before any output marks the cut-off turn it drops by its entry, found among the entries
	// held, where a full resume finds it on the whole stored branch.
	it("resumes a cut-off turn as after a full resume", async () => {
		using dir = TempDir.createSync("@omp-resume-release-cut-off-");
		const f = await generateCompactedSession(dir.path(), {
			afterCompaction: manager => {
				manager.appendMessage(user("the last request"));
				manager.appendMessage({ ...assistant("", "anthropic"), content: [], stopReason: "aborted" });
			},
		});
		const [partial, full] = await onBothPaths(f, async ({ session, manager, requests }, reads) => {
			await session.resume();
			await session.waitForIdle();
			return { ...reads(), requests: requests.length, outcome: await sessionOutcome(manager, requests) };
		});
		expect(partial.result.outcome).toBe(full.result.outcome);
		expect(partial.result).toMatchObject({ requests: 1, fences: 0, loaded: false });
	}, 120_000);

	// A rewind reads the exploration branch whole and moves back to the checkpoint; it reads the history first, as the
	// whole-branch walk met the fence, and a checkpoint before the cut was not found and the branch fell back to root.
	it.each(Object.keys(CHECKPOINT_PLACES))(
		"rewinds to a checkpoint %s as after a full resume",
		async place => {
			using dir = TempDir.createSync("@omp-resume-release-rewind-");
			const f = await generateCompactedSession(dir.path(), CHECKPOINT_PLACES[place]!);
			const [partial, full] = await onBothPaths(
				f,
				async ({ session, manager, requests }) => {
					expect(session.getCheckpointState()).toBeDefined();
					await session.prompt("rewind with the findings");
					await session.waitForIdle();
					expect(session.getLastCompletedRewind()?.report).toBe("the findings");
					return { requests: requests.length, outcome: await sessionOutcome(manager, requests) };
				},
				{
					options: {
						toolNames: ["checkpoint", "rewind"],
						settings: Settings.isolated({
							"compaction.enabled": false,
							"retry.enabled": false,
							"checkpoint.enabled": true,
						}),
					},
					reply: turn => (turn === 1 ? toolCallAnswer(turn, "rewind", { report: "the findings" }) : answer(turn)),
				},
			);
			expect(partial.result.outcome).toBe(full.result.outcome);
			// With plugins loaded, both opens can take the rewind one turn later, after one checkpoint reminder more.
			expect(partial.result.requests).toBe(full.result.requests);
		},
		120_000,
	);

	// A keyed `/btw` turn names the branch's newest conversation entry as its base; a reopened session's saved notices
	// replay only on the same base. The entries held give that entry when they hold one, with no history read; when
	// they hold none, the history is read first. A whole-branch walk met the fence.
	it.each(Object.keys(BTW_BASES))(
		"bases a /btw topic on the newest conversation entry %s as a full resume does",
		async base => {
			using dir = TempDir.createSync("@omp-resume-release-btw-");
			const { steps, loadsHistory } = BTW_BASES[base]!;
			const f = await generateCompactedSession(dir.path(), steps);
			const [partial, full] = await onBothPaths(
				f,
				async ({ session, requests }) => {
					const first = await runBtwTurn(session, {
						question: "a side question",
						conversationKey: "btw:first-topic:0",
						topicId: "first-topic",
						onTextDelta: () => {},
						signal: new AbortController().signal,
					});
					// The same question as another topic's, whose saved notices a reopened session read from disk.
					const followUp = await runBtwTurn(session, {
						question: "a side question",
						conversationKey: "btw:saved-topic:0",
						topicId: "saved-topic",
						notices: { ...first.notices!, notices: [{ turn: 0, message: SAVED_NOTICE }] },
						onTextDelta: () => {},
						signal: new AbortController().signal,
					});
					return JSON.stringify({ base: first.notices, followUp: followUp.notices, requests });
				},
				{ fullOpen: true },
			);
			expect(partial.result).toBe(full.result);
			expect(partial).toMatchObject({ fences: 0, loaded: loadsHistory });
			const { base: named, followUp } = JSON.parse(partial.result);
			expect(typeof named.baseEntryId).toBe("string");
			expect(followUp.notices).toEqual([{ turn: 0, message: SAVED_NOTICE }]);
		},
		120_000,
	);

	// Vibe mode's note is never stored: the session keeps the entry it went out after, and a turn whose context lost
	// the note gets it again while the branch holds that entry. A compaction an embedder appends through the public
	// `SessionManager` reads no history, so after a partial resume it can put the cut past that entry while the session
	// still holds only the entries it read and appended. A walk of the branch from the cut then missed the entry, and
	// the turn after the compaction went without the note, where the same turn after a full resume carries it.
	it("sends the vibe mode note again after a public compaction as after a full resume", async () => {
		using dir = TempDir.createSync("@omp-resume-release-vibe-");
		const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				session.setVibeModeState({ enabled: true });
				await session.prompt("the next request");
				await session.waitForIdle();
				// Kept from a custom entry after the turn: the cut lies past the entry the note went out after, and the
				// live context, rebuilt from the compaction, holds no note.
				appendPublicCompaction({ at: "turn_end", keptFrom: "custom", rebuild: true }, session, manager);
				// A turn that no prompt starts, so it sends no note of its own.
				await session.sendCustomMessage(
					{
						customType: "test.wake",
						content: "a wake after the compaction",
						display: false,
						attribution: "agent",
					},
					{ deliverAs: "nextTurn", triggerTurn: true },
				);
				await session.waitForIdle();
				return requests.map(request =>
					copiesIn({ system: request.system, messages: request.messages }, "<vibe-mode>"),
				);
			},
			{ fullOpen: true },
		);
		// The prompt's request carries the note, and the request after the compaction carries it once again.
		expect(full.result).toEqual([1, 1]);
		expect(partial.result).toEqual(full.result);
		// The partial resume read no entry before its cut, so its walk ran on the entries it holds.
		expect(partial).toMatchObject({ fences: 0, loaded: false });
	}, 120_000);

	// The Gemini loop guard aborts a planning runaway and discards the aborted turn, finding its entry and the rows after
	// it among the entries held, where a full resume finds them on the whole stored branch, then sends a reminder.
	it("discards a Gemini planning runaway as after a full resume", async () => {
		using dir = TempDir.createSync("@omp-resume-release-gemini-");
		const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openrouter", "openrouter-test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
		try {
			const [partial, full] = await onBothManagers(f, async (manager, reads) => {
				const model = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" }).model;
				let calls = 0;
				const agent = new Agent({
					getApiKey: requested => `${requested.provider}-test-key`,
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
					streamFn: (streamModel, _context, options) =>
						++calls === 1
							? headerRunawayStream(streamModel, options)
							: textStream(streamModel, "Acted: called a tool."),
					convertToLlm,
				});
				const settings = Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"advisor.enabled": false,
					"model.loopGuard.enabled": true,
					"model.loopGuard.toolCallReminder": true,
				});
				settings.setModelRole("default", `${model.provider}/${model.id}`);
				const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
				try {
					await session.prompt("Do the task");
					await session.waitForIdle();
					// The runaway was interrupted, and the reminder's continuation answered.
					expect(calls).toBe(2);
					return { ...reads(), outcome: await sessionOutcome(manager, []) };
				} finally {
					await session.dispose();
				}
			});
			expect(partial.outcome).toBe(full.outcome);
			expect(partial).toMatchObject({ fences: 0, loaded: false });
		} finally {
			authStorage.close();
		}
	}, 120_000);

	// With retry on, an automatic recovery reads the newest entries of the stored branch on a normal turn: the cut
	// reply's entry, its pending error, the kept turns it continues. A whole-branch walk met the fence, so the
	// continued turn's reminder and `continued` mark, or the recovered error's mark, were never stored, and a later
	// open rebuilt another context. They read the branch from the cut, with no history read.
	it.each(Object.keys(RECOVERED_REPLIES))(
		"recovers from %s as after a full resume, retry on",
		async kind => {
			using dir = TempDir.createSync("@omp-resume-release-recovered-");
			const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
			const [partial, full] = await onBothPaths(
				f,
				async ({ session, requests }) => {
					await session.prompt("the next request");
					await session.waitForIdle();
					return JSON.stringify(requests);
				},
				{
					options: retryOn(),
					reply: turn => (turn === 1 ? RECOVERED_REPLIES[kind]!() : answer(turn)),
					reopen: true,
				},
			);
			expect(partial.stored).toBe(full.stored);
			expect(partial.result).toBe(full.result);
			expect(partial).toMatchObject({ fences: 0, loaded: false });
		},
		120_000,
	);

	// A compaction an embedder appends through the public `SessionManager` while a retried turn runs can move the newest
	// cut past an entry a recovery searches for: the failed turn's, its pending error's, a kept turn's. The session still
	// holds that entry, as it holds every entry this process appended: the recovery finds it there, as a full open finds
	// it on the whole branch, writes the same mark, and reads no history.
	it.each(Object.keys(RETRY_COMPACTIONS))(
		"marks the stored turns past a public compaction %s as after a full resume, retry on",
		async kind => {
			const { mark, ...compaction } = RETRY_COMPACTIONS[kind]!;
			using dir = TempDir.createSync("@omp-resume-release-public-compaction-");
			const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
			const compact = true;
			const [partial, full] = await onBothPaths(
				f,
				async ({ session, manager, requests }) => {
					let compacted = !compact;
					const unsubscribe = session.subscribe(event => {
						if (event.type !== compaction.at || compacted) return;
						compacted = true;
						appendPublicCompaction(compaction, session, manager);
					});
					try {
						await session.prompt("the next request");
						await session.waitForIdle();
					} finally {
						unsubscribe();
					}
					return JSON.stringify(requests);
				},
				{
					options: retryOn(),
					reply: turn => (turn === 1 ? RECOVERED_REPLIES["a rate limit after visible text"]!() : answer(turn)),
					reopen: true,
				},
			);
			expect(partial.stored).toBe(full.stored);
			expect(partial.result).toBe(full.result);
			expect(partial).toMatchObject({ fences: 0, loaded: false });
			expect(full.stored).toContain(mark);
		},
		120_000,
	);

	// An advisor message that accepts an empty stop discards the empty reply, moving the branch back past it and its
	// prompt; the reply's entry and its parent are the branch's newest. A whole-branch walk met the fence.
	it("discards an accepted empty stop as after a full resume, retry on", async () => {
		using dir = TempDir.createSync("@omp-resume-release-empty-stop-");
		const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, requests }) => {
				await session.sendCustomMessage(
					{ customType: "test.advisor", content: "an advisor's note", display: false, attribution: "agent" },
					{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
				);
				await session.waitForIdle();
				return JSON.stringify(requests);
			},
			{ options: retryOn(), reply: () => sse(EMPTY_STOP_FRAMES), reopen: true },
		);
		expect(partial.stored).toBe(full.stored);
		expect(partial.result).toBe(full.result);
		expect(partial).toMatchObject({ fences: 0, loaded: false });
		expect(partial.stored).toContain("accepted-terminal-empty-stop");
	}, 120_000);

	// A compaction appended at the empty reply's turn end, kept from an entry after it, puts the cut past the reply and
	// its prompt. The session still holds both, as it holds every entry this process appended: the discard finds them
	// there and moves the branch back past them, as a full open does on the whole branch, with no history read.
	it("discards an accepted empty stop past a public compaction as after a full resume, retry on", async () => {
		using dir = TempDir.createSync("@omp-resume-release-empty-stop-compaction-");
		const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
		const compact = true;
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				let compacted = !compact;
				const unsubscribe = session.subscribe(event => {
					if (event.type !== "turn_end" || compacted) return;
					compacted = true;
					appendPublicCompaction({ at: "turn_end", keptFrom: "custom", rebuild: false }, session, manager);
				});
				try {
					await session.sendCustomMessage(
						{ customType: "test.advisor", content: "an advisor's note", display: false, attribution: "agent" },
						{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
					);
					await session.waitForIdle();
				} finally {
					unsubscribe();
				}
				return JSON.stringify(requests);
			},
			{ options: retryOn(), reply: () => sse(EMPTY_STOP_FRAMES), reopen: true },
		);
		expect(partial.stored).toBe(full.stored);
		expect(partial.result).toBe(full.result);
		expect(partial).toMatchObject({ fences: 0, loaded: false });
		expect(full.stored).toContain("accepted-terminal-empty-stop");
	}, 120_000);

	// A public compaction whose cut is the accepted empty reply itself. The reply is then the first entry of the newest
	// part and its parent, the prompt, lies before that cut, where the case above cuts at a custom entry after the reply.
	// The prompt is still held, so the discard's check of the reply's parent (`#discardAcceptedTerminalEmptyStop`) finds
	// it and reads no history.
	it("discards an accepted empty stop that a public compaction keeps from, as after a full resume, retry on", async () => {
		using dir = TempDir.createSync("@omp-resume-release-empty-reply-cut-");
		const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
		const cutKinds: string[] = [];
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				let compacted = false;
				const unsubscribe = session.subscribe(event => {
					if (event.type !== "turn_end" || compacted) return;
					compacted = true;
					const reply = manager.getLeafId()!;
					const entry = manager.getEntry(reply);
					cutKinds.push(entry?.type === "message" ? entry.message.role : String(entry?.type));
					manager.appendCompaction("a summary written while the turn runs", undefined, reply, 1000);
				});
				try {
					await session.sendCustomMessage(
						{ customType: "test.advisor", content: "an advisor's note", display: false, attribution: "agent" },
						{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
					);
					await session.waitForIdle();
				} finally {
					unsubscribe();
				}
				return JSON.stringify(requests);
			},
			{ options: retryOn(), reply: () => sse(EMPTY_STOP_FRAMES), reopen: true },
		);
		// The cut was the empty reply, an assistant entry, in both runs.
		expect(cutKinds).toEqual(["assistant", "assistant"]);
		expect(partial.stored).toBe(full.stored);
		expect(partial.result).toBe(full.result);
		expect(partial).toMatchObject({ fences: 0, loaded: false });
		expect(full.stored).toContain("accepted-terminal-empty-stop");
	}, 120_000);

	/**
	 * Where a reply equal to the accepted empty one lands, after a request of its own, while
	 * `#discardAcceptedTerminalEmptyStop` waits on the stored branch it searches (`#storedBranchFor`): in the wait on
	 * the branch as far as the session holds it, also with another reader reading that branch again before the recovery
	 * goes on; in that wait of a session read whole; and as the history load resolves that a reply needs whose parent
	 * is not held. The branch the recovery searches must be the one it asked for, so it discards the reply it was
	 * asked about.
	 */
	const EMPTY_STOP_INTERLEAVINGS = {
		"as far as it is held": { storage: "partial", loads: false, rereads: false },
		"as far as it is held, read again by another reader": { storage: "partial", loads: false, rereads: true },
		"of a session read whole": { storage: "full", loads: false, rereads: false },
		"after the history load a reply with no parent held needs": { storage: "partial", loads: true, rereads: false },
	} as const;
	for (const [where, interleaving] of Object.entries(EMPTY_STOP_INTERLEAVINGS)) {
		it(`discards the accepted empty stop it was asked about when an equal reply lands as it reads the branch ${where}`, async () => {
			using dir = TempDir.createSync("@omp-resume-release-empty-stop-interleaved-");
			const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
			const reset = deterministic(REOPEN_IDS);
			try {
				const storage = interleaving.storage === "full" ? new FullReadStorage() : new FileSessionStorage();
				const opened = await openAgentSession(f.file, f.dir, storage, retryOn(), () => sse(EMPTY_STOP_FRAMES));
				try {
					expect(opened.path).toBe(interleaving.storage);
					const { manager, session } = opened;
					const readHeld = manager.getLoadedBranch.bind(manager);
					let originalId: string | undefined;
					let laterId: string | undefined;
					// Called from the recovery's own read of the stored branch, before it awaits.
					const fromRecovery = () => {
						const stack = new Error().stack ?? "";
						return (
							originalId === undefined &&
							stack.includes("storedBranchFor") &&
							stack.includes("discardAcceptedTerminalEmptyStop")
						);
					};
					// Before the recovery goes on, a request and a reply equal to the empty one land on the branch.
					const landLaterReply = (branch: readonly SessionEntry[]) => {
						const original = branch.findLast(
							entry => entry.type === "message" && entry.message.role === "assistant",
						);
						if (original?.type !== "message" || original.message.role !== "assistant") {
							throw new Error("Expected the accepted empty reply on the branch the recovery reads");
						}
						expect(original.message.content).toEqual([]);
						originalId = original.id;
						const reply = { ...original.message };
						queueMicrotask(() => {
							manager.appendMessage(user("a request written while the recovery waits"));
							laterId = manager.appendMessage(reply);
							if (interleaving.rereads) {
								readHeld();
								manager.getBranchFromCut();
							}
						});
					};
					const load = manager.loadHistory.bind(manager);
					vi.spyOn(manager, "loadHistory").mockImplementation(async (...args) => {
						const asked = fromRecovery();
						await load(...args);
						if (asked) landLaterReply(readHeld());
					});
					vi.spyOn(manager, "getLoadedBranch").mockImplementation(() => {
						const branch = readHeld();
						if (!fromRecovery()) return branch;
						// A session holds every entry its process appended, so only an answer that starts at the reply
						// makes the recovery load the history for the reply's parent.
						if (interleaving.loads) {
							return branch.slice(
								branch.findLastIndex(entry => entry.type === "message" && entry.message.role === "assistant"),
							);
						}
						landLaterReply(branch);
						return branch;
					});
					try {
						await session.sendCustomMessage(
							{ customType: "test.advisor", content: "an advisor's note", display: false, attribution: "agent" },
							{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
						);
						await session.waitForIdle();
					} finally {
						vi.restoreAllMocks();
					}
					expect(originalId).toBeDefined();
					expect(laterId).toBeDefined();
					expect(manager.getEntry(laterId!)).toBeDefined();
					expect(manager.isHistoryLoaded()).toBe(interleaving.storage === "full" || interleaving.loads);
					const active = manager.getLoadedBranch();
					expect(
						active.some(entry => entry.type === "custom" && entry.customType === "accepted-terminal-empty-stop"),
					).toBe(true);
					// The empty reply the recovery was asked about left the branch, with the request and reply after it.
					expect(active.some(entry => entry.id === originalId)).toBe(false);
					expect(active.some(entry => entry.id === laterId)).toBe(false);
				} finally {
					await opened.close();
				}
			} finally {
				reset();
			}
		}, 120_000);
	}

	// Two failed turns the live context keeps, a public compaction between them. The first lies before the cut, the
	// second after it: the newest part holds one of the two kept turns, and the entries held hold both, so
	// `#continuedStamps` stamps both with no history read. The cases above keep one failed turn.
	it("stamps two kept turns that a public compaction splits as after a full resume, retry on", async () => {
		using dir = TempDir.createSync("@omp-resume-release-split-kept-turns-");
		const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				let starts = 0;
				const unsubscribe = session.subscribe(event => {
					if (event.type !== "auto_retry_start") return;
					starts++;
					// Each failed turn gets a timestamp of its own, so that no persistence key matches another turn's.
					setSystemTime(new Date(FIXED_NOW + starts * 1000));
					if (starts !== 1) return;
					appendPublicCompaction(
						{ at: "auto_retry_start", keptFrom: "custom_message", rebuild: false },
						session,
						manager,
					);
				});
				try {
					await session.prompt("the next request");
					await session.waitForIdle();
				} finally {
					unsubscribe();
				}
				return JSON.stringify(requests);
			},
			{
				options: retryOn(),
				reply: turn => (turn <= 2 ? RECOVERED_REPLIES["a rate limit after visible text"]!() : answer(turn)),
				reopen: true,
			},
		);
		expect(partial.stored).toBe(full.stored);
		expect(partial.result).toBe(full.result);
		expect(partial).toMatchObject({ fences: 0, loaded: false });
		// Both failed turns were stamped continued and recovered in the full run (a stamp shows twice: in the entry the
		// reopen patched and in the `entry_patch` record that names it).
		expect((full.stored!.match(/"continued":true/g) ?? []).length).toBe(4);
		expect((full.stored!.match(/"status":"recovered"/g) ?? []).length).toBeGreaterThanOrEqual(2);
	}, 120_000);

	// A resume record as the build before `core.last-message` wrote it, without that reducer's state and under the
	// digest of that build's reducers. The open must read the session whole (the SDK's `admitHistory` refuses the
	// record), so that the reminder decision reads the branch and not a state the record lacks; the continue reminder
	// is then stored as after a full resume.
	it("opens a resume record from before core.last-message whole, and stores the reminder as after a full resume", async () => {
		using dir = TempDir.createSync("@omp-resume-release-older-record-");
		const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
		const compactions = (await recordsWithOffsets(f.file)).filter(record => record.entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		await rewriteCompaction(f.file, (compactions[0]!.entry as CompactionEntry).id, entry => {
			delete entry.resume!.reducers.states["core.last-message"];
			entry.resume!.reducers.digest = "the-digest-of-an-older-build";
		});
		f.bytes = await Bun.file(f.file).bytes();
		const runs: { path: string; loadedAtOpen: boolean; fences: number; requests: string; stored: string }[] = [];
		for (const storage of [new FileSessionStorage(), new FullReadStorage()]) {
			await Bun.write(f.file, f.bytes);
			const undo = deterministicEntryIds();
			const fences = SessionManager.historyFenceHits.total;
			const manager =
				storage instanceof FullReadStorage
					? await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true })
					: undefined;
			const semantic = manager ? watchFullHistoryReads(manager) : undefined;
			const opened = await openAgentSession(
				f.file,
				f.dir,
				storage,
				{ ...retryOn(), ...(manager && { sessionManager: manager }) },
				turn => (turn === 1 ? RECOVERED_REPLIES["a rate limit after visible text"]!() : answer(turn)),
			);
			try {
				const loadedAtOpen = opened.manager.isHistoryLoaded();
				await opened.session.prompt("the next request");
				await opened.session.waitForIdle();
				semantic?.check();
				runs.push({
					path: opened.path,
					loadedAtOpen,
					fences: SessionManager.historyFenceHits.total - fences,
					requests: JSON.stringify(opened.requests),
					stored: "",
				});
			} finally {
				semantic?.restore();
				await opened.close();
				undo();
			}
			runs.at(-1)!.stored = await reopenedOutcome(f);
		}
		const [partial, full] = runs as [(typeof runs)[0], (typeof runs)[0]];
		// The file storage tried the partial read; the record's refusal then read the session whole.
		expect(partial).toMatchObject({ path: "partial", loadedAtOpen: true, fences: 0 });
		expect(full).toMatchObject({ path: "full", loadedAtOpen: true });
		expect(partial.stored).toBe(full.stored);
		expect(partial.requests).toBe(full.requests);
		expect(full.stored).toContain('"customType":"continue-reminder"');
	}, 120_000);

	describe("after a refused request", () => {
		beforeAll(() => {
			registerMockApi(REFUSAL_MOCK_API);
		});

		afterAll(() => {
			unregisterCustomApis(REFUSAL_MOCK_API);
		});

		// A failed request walks the turn to a route of another family and drops the failed turn, finding its entry and
		// the rows after it among the entries held, where a full resume finds them on the whole stored branch.
		it("drops the failed turn and walks to the next route as after a full resume", async () => {
			using dir = TempDir.createSync("@omp-resume-release-refusal-");
			await Bun.write(path.join(dir.path(), "models.yml"), REFUSAL_MODELS_YML);
			const f = await generateCompactedSession(dir.path(), { afterCompaction: appendLastTurn });
			vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
			const modelRegistry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
			const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
			const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!gateway || !sonnet) throw new Error("Expected the gateway route and the bundled Sonnet");
			const gatewayRoute = `${gateway.provider}/${gateway.id}`;
			const sonnetRoute = `${sonnet.provider}/${sonnet.id}`;
			try {
				const [partial, full] = await onBothManagers(f, async (manager, reads) => {
					const requested: string[] = [];
					// Each run starts with no route cooling: the first request reaches the gateway, which holds it.
					modelRegistry.clearSuppressedSelectors();
					const mocks = new Map<string, MockModel>();
					const mockFor = (model: Model): MockModel => {
						const route = `${model.provider}/${model.id}`;
						let mock = mocks.get(route);
						if (!mock) {
							mock = createMockModel({
								provider: model.provider,
								id: model.id,
								handler: () => {
									requested.push(route);
									return model.identity.class === "openai"
										? heldOpenAiReply(route, modelRegistry)
										: { content: ["answered by Claude"] };
								},
							});
							mocks.set(route, mock);
						}
						return mock;
					};
					const agent = new Agent({
						getApiKey: model => `${model.provider}-test-key`,
						initialState: { model: gateway, systemPrompt: ["Test"], tools: [], messages: [] },
						streamFn: (model, context, options) => streamSimple(mockFor(model), context, options),
					});
					const settings = Settings.isolated({
						"compaction.enabled": false,
						"retry.baseDelayMs": 1,
						"retry.maxRetries": 3,
						"retry.modelFallback": true,
						"retry.fallbackChains": { [gatewayRoute]: [sonnetRoute] },
					});
					settings.setModelRole("default", gatewayRoute);
					const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
					try {
						await session.prompt("Review this change");
						await session.waitForIdle();
						expect(requested).toEqual([gatewayRoute, sonnetRoute]);
						return { ...reads(), outcome: await sessionOutcome(manager, requested) };
					} finally {
						await session.dispose();
					}
				});
				expect(partial.outcome).toBe(full.outcome);
				expect(partial).toMatchObject({ fences: 0, loaded: false });
			} finally {
				authStorage.close();
			}
		}, 120_000);
	});
});
