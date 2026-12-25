/** Real partial opens exercise the memory readers, exact stored ranges, refusal/retry, and concurrent appends. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	appendClaimCount,
	appendDocumentEntities,
	appendDocumentId,
	persistAppendClaim,
	persistAppendMarker,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { hindsightRecallScope } from "@oh-my-pi/pi-coding-agent/hindsight/bank";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import {
	MEMORY_ENTITIES_BEFORE_UNION,
	MEMORY_ENTITIES_REFUSED,
	MEMORY_ENTITIES_UNSETTLED,
	MEMORY_FIRST_APPEND,
	MEMORY_TRANSCRIPT_RANGE_LIMIT,
	memoryTranscriptReducer,
	memoryTranscriptSettings,
	memoryTranscriptWindow,
	readMemoryTranscript,
	type MemoryTranscriptState,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import type { AppendExtractOptions } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { persistRetainedThrough, toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import type { HindsightConversationTracking } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	firstTurnRecallPastBound,
	MEMORY_RECALL_MESSAGE_TYPE,
	persistRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	getMnemopiRecallScope,
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	encodeReducerState,
	entriesStreamReader,
	fullReadSessionReducer,
	pastReducerBound,
	readSessionReducer,
	registerSessionReducer,
	SessionReducerWindowCache,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { loadSessionReducers } from "@oh-my-pi/pi-coding-agent/session/session-reducer-loaders";
import type { SessionStorageChunk } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	addStoredLineTerm,
	hashedStoredLine,
	storedLineHash,
	storedLineTerm,
} from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import {
	assistantMessage,
	FakeBank,
	makeConfig,
	Process,
	retainScope,
	startClock,
	stopClock,
	transcriptOf,
} from "../hindsight-retain-harness";
import { withoutCacheControl } from "../helpers/anthropic-gateway";
import {
	installMemoryTranscript,
	MEMORY_STORES,
	memoryWindowStore,
	type MemoryWindowStore,
} from "../helpers/memory-window-store";
import { entriesReader, memoryTranscriptBoundsOnRecord, recordTail } from "./reducer-readers";
import { openAgentSession, openFullReference } from "./resume-tail-fixture";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);
registerCarryRule("test.memory-window-padding", "none");

type Engine = "hindsight-last-turn" | "hindsight-append" | "hindsight-full-session" | "mnemopi";
type Mutation = "patch-u4" | "patch-u5" | "patch-u4-twice" | "prune-u4" | "forward-u5";
const ENGINES: readonly Engine[] = ["hindsight-last-turn", "hindsight-append", "hindsight-full-session", "mnemopi"];
const cleanup: Array<() => void | Promise<void>> = [];
const TARGET = "__MEMORY_WINDOW_TARGET__";
/** The text of the older of `patch-u4-twice`'s two patches of U4's content, which the newer one replaces. */
const OLDER_U4_PATCH = "older U4 patch";
const PROMPT = "question 6: use the earlier conversation";
const admissions = { generated: 0, rejected: 0 };
const requireAllStores = process.env.OMP_TEST_MEMORY_REQUIRE_ALL_STORES === "1";
beforeAll(() => {
	if (!requireAllStores) return;
	const present = {
		postgres: Boolean(process.env.OMP_TEST_SQL_POSTGRES_URL?.trim()),
		mysql: Boolean(process.env.OMP_TEST_SQL_MYSQL_URL?.trim()),
		redis: Boolean(process.env.OMP_TEST_REDIS_URL?.trim()),
	};
	console.log(`MEMORY_REQUIRED_STORES_POST_SCRUB ${JSON.stringify(present)}`);
	if (!present.postgres || !present.mysql || !present.redis) {
		throw new Error(
			"All-store verification requires isolated OMP_TEST_SQL_POSTGRES_URL, OMP_TEST_SQL_MYSQL_URL and OMP_TEST_REDIS_URL in the test process after the runner scrub",
		);
	}
});
afterAll(() => {
	console.log(`MEMORY_RANGE_ADMISSION ${JSON.stringify(admissions)}`);
	expect(admissions.rejected).toBe(0);
});

function directory(): TempDir {
	const dir = TempDir.createSync("@omp-real-memory-reader-");
	cleanup.push(() => dir.remove());
	return dir;
}

beforeEach(startClock);
afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of cleanup.splice(0).reverse()) await close();
	resetSettingsForTest();
	stopClock();
});

function settingsFor(engine: Engine): Record<string, unknown> {
	return {
		"memory.backend": engine === "mnemopi" ? "mnemopi" : "hindsight",
		"hindsight.retainMode":
			engine === "hindsight-full-session" ? "full-session" : engine === "hindsight-append" ? "append" : "last-turn",
		"hindsight.retainEveryNTurns": 2,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.recallContextTurns": 3,
		"hindsight.recallMaxQueryChars": 100_000,
		"mnemopi.recallContextTurns": 3,
		"mnemopi.recallMaxQueryChars": 100_000,
		"mnemopi.retainEveryNTurns": 2,
	};
}

async function initSettings(engine: Engine): Promise<void> {
	resetSettingsForTest();
	await Settings.init({ agentDir: directory().path(), inMemory: true, overrides: settingsFor(engine) });
}

function question(turn: number): string {
	return `question ${turn}: ${`stored-user-${turn} `.repeat(80)}`;
}

function turn(manager: SessionManager, number: number): { user: string; result: string; answer: string } {
	const user = manager.appendMessage({ role: "user", content: question(number), timestamp: Date.now() });
	manager.appendMessage(
		assistantMessage(
			[{ type: "toolCall", id: `read-${number}`, name: "read", arguments: { path: `file-${number}.txt` } }],
			"toolUse",
		),
	);
	const result = manager.appendMessage({
		role: "toolResult",
		toolCallId: `read-${number}`,
		toolName: "read",
		content: [{ type: "text", text: `tool result ${number}` }],
		details: {},
		isError: false,
		timestamp: Date.now(),
	});
	const answer = manager.appendMessage(assistantMessage([{ type: "text", text: `answer ${number}` }], "stop"));
	return { user, result, answer };
}

interface Fixture {
	dir: TempDir;
	file: string;
	bytes: Uint8Array;
	compaction: CompactionEntry;
	turns: Array<{ user: string; result: string; answer: string }>;
	seedText: string;
	scope: string;
}

/**
 * Five turns of `engine`'s session and a compaction that keeps turn 5 on. In `append` mode turn 2's append writes its
 * claim and marker; the marker carries the document's entity union as this release's writer computes it, or with
 * `olderMarker` none, as markers written before the union existed.
 */
async function fixture(engine: Engine, mutation?: Mutation, olderMarker = false): Promise<Fixture> {
	await initSettings(engine);
	const dir = directory();
	const storage = new FileSessionStorage();
	let manager = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
	manager.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read"] });
	manager.appendModelChange("anthropic/claude-sonnet-4-6");
	const scope = retainScope();
	if (mutation && mutation !== "patch-u5") {
		// A session's first write is whole, and a whole write folds each `entry_patch` into its target's line: this
		// placeholder names no entry yet, so the record would be stored empty. On disk first, it is appended as is.
		await manager.ensureOnDisk();
		manager.appendCustomEntry(
			mutation === "prune-u4" ? "tool_result_prune" : "entry_patch",
			mutation === "prune-u4"
				? { results: [{ entryId: TARGET, notice: "U4 result pruned before the cut", prunedAt: Date.now() }] }
				: {
						patches: [
							{
								entryId: TARGET,
								message: {
									content: [
										{
											type: "text",
											text:
												mutation === "forward-u5"
													? "forward U5 target"
													: mutation === "patch-u4-twice"
														? OLDER_U4_PATCH
														: "patched U4 target",
										},
									],
								},
							},
						],
					},
		);
	}
	// These bytes precede every window. A range reader must skip them, including on SQL append-part stores.
	for (let index = 0; index < 4; index++)
		manager.appendCustomEntry("test.memory-window-padding", { value: "x".repeat(400_000) });
	const turns: Fixture["turns"] = [];
	let seedText = "";
	for (let number = 1; number <= 5; number++) {
		turns.push(turn(manager, number));
		if (number === 4 && (mutation === "patch-u5" || mutation === "patch-u4-twice")) {
			manager.appendCustomEntry("entry_patch", {
				patches: [{ entryId: TARGET, message: { content: [{ type: "text", text: "patched U4 target" }] } }],
			});
		}
		if (number !== 2) continue;
		seedText = transcriptOf([
			["user", question(1)],
			["assistant", "answer 1"],
			["user", question(2)],
			["assistant", "answer 2"],
		]);
		if (engine === "hindsight-last-turn") persistRetainedThrough(manager, scope, turns[1]!.answer, Date.now());
		if (engine === "hindsight-append") {
			const document = appendDocumentId(manager.getSessionId(), scope);
			const operation = crypto.randomUUID();
			persistAppendClaim(manager, {
				version: 1,
				scopeCodes: toCodes(scope),
				documentCodes: toCodes(document),
				operationCodes: toCodes(operation),
				lastEntryCodes: toCodes(turns[1]!.answer),
				firstEntryCodes: toCodes(turns[0]!.user),
				replace: false,
				parts: [seedText],
				sourceTime: Date.now(),
				sessionIdCodes: toCodes(manager.getSessionId()),
				metadata: {},
				entities: [],
			});
			persistAppendMarker(manager, {
				version: 1,
				scopeCodes: toCodes(scope),
				documentCodes: toCodes(document),
				lastEntryCodes: toCodes(turns[1]!.answer),
				lastOperationCodes: toCodes(operation),
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
				...(!olderMarker && {
					entities: appendDocumentEntities(manager.getEntries(), scope, document, []),
					entityClaims: appendClaimCount(manager.getEntries(), scope, document),
				}),
			});
		}
	}
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected the source session to be stored");
	if (mutation) {
		await manager.close();
		const target =
			mutation === "prune-u4" ? turns[3]!.result : mutation === "forward-u5" ? turns[4]!.user : turns[3]!.user;
		const stored = await Bun.file(file).text();
		await storage.writeText(file, stored.replaceAll(TARGET, target));
		manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		await manager.loadHistory();
	}
	const id = manager.appendCompaction("summary before turn five", undefined, turns[4]!.user, 100);
	await manager.flush();
	const compaction = manager.getEntry(id);
	if (compaction?.type !== "compaction") throw new Error("Expected the source compaction");
	const bytes = await Bun.file(file).bytes();
	await manager.close();
	if (mutation === undefined) {
		admissions.generated++;
		if (!compaction.resume) admissions.rejected++;
	}
	return {
		dir,
		file,
		bytes,
		compaction: JSON.parse(JSON.stringify(compaction)) as CompactionEntry,
		turns,
		seedText,
		scope,
	};
}

async function pair(
	data: Pick<Fixture, "dir" | "file" | "bytes">,
	store: MemoryWindowStore,
): Promise<{ partial: SessionManager; full: SessionManager }> {
	await installMemoryTranscript(store, data.bytes);
	const partial = await SessionManager.open(store.target, undefined, store.storage, { suppressBreadcrumb: true });
	cleanup.push(() => partial.close());
	// The reference is a full open: every entry, no record, no bound. On memory storage it claims no session id, so it
	// does not move the partial session's next write to a sibling, as a file-backed writer of the same id would.
	const full = await openFullReference(data.file, data.dir.path(), await Bun.file(data.file).text());
	cleanup.push(() => full.close());
	expect(partial.isHistoryLoaded()).toBe(false);
	return { partial, full };
}

async function newStore(kind: (typeof MEMORY_STORES)[number]): Promise<MemoryWindowStore> {
	const store = await memoryWindowStore(kind.kind, kind.url);
	cleanup.push(() => store.close());
	return store;
}

/** The warning a memory operation's whole read logs where the record disagrees with the transcript: a defect. */
const DISAGREEMENT = "Session memory window disagrees with transcript";
/** What a memory operation's whole read logs at info where its window reached past the record's bound, as planned. */
const PLANNED_WHOLE_READ = "Session memory window past the record's bound: planned whole read";

/** The reasons of the memory-transcript whole reads that `calls`, a logger spy's, logged under `message`. */
function memoryReadReasons(calls: readonly (readonly unknown[])[], message?: string): unknown[] {
	return calls.flatMap(([logged, detail]) =>
		(message === undefined || logged === message) && isRecord(detail) && detail.reducer === memoryTranscriptReducer.id
			? [detail.reason]
			: [],
	);
}

/** The record/transcript disagreements `calls`, a `logger.warn` spy's, logged: defects only. */
function defectCount(calls: readonly (readonly unknown[])[]): number {
	return memoryReadReasons(calls, DISAGREEMENT).length;
}

interface MnemopiProcess {
	state: MnemopiSessionState;
	start(): Promise<void>;
	end(): Promise<void>;
}

/** The settings of a {@link mnemopi} state whose store is in `dir`. */
function mnemopiSettings(dir: TempDir): Settings {
	return Settings.isolated({
		...settingsFor("mnemopi"),
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("memory.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
	});
}

function mnemopi(manager: SessionManager, dir = directory()): MnemopiProcess {
	const settings = mnemopiSettings(dir);
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const session = {
		sessionId: manager.getSessionId(),
		settings,
		sessionManager: manager,
		modelRegistry: { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined },
		getXdevToolEntries: () => [],
		getHindsightSessionState: () => undefined,
		emitNotice: () => {},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		refreshBaseSystemPrompt: async () => {},
		isDisposed: false,
		addDisposer: () => {},
	} as unknown as AgentSession;
	const state = new MnemopiSessionState({
		sessionId: manager.getSessionId(),
		config: loadMnemopiConfig(settings, dir.path()),
		session,
		lastRetainedTurn: 2,
	});
	setMnemopiSessionState(session, state);
	const started = vi.spyOn(state, "maybeRecallOnAgentStart");
	const ended = vi.spyOn(state, "maybeRetainOnAgentEnd");
	state.attachSessionListeners();
	cleanup.push(() => state.dispose({ consolidate: false }));
	return {
		state,
		start: async () => {
			const index = started.mock.calls.length;
			for (const listener of listeners) listener({ type: "agent_start" });
			const call = started.mock.results[index];
			if (!call || call.type !== "return") throw new Error("Expected the agent-start listener to start a recall");
			// The production listener handles and reports the rejection before this observer settles.
			await call.value.catch(() => {});
		},
		end: async () => {
			const index = ended.mock.calls.length;
			for (const listener of listeners) listener({ type: "agent_end", messages: [] });
			const call = ended.mock.results[index];
			if (!call || call.type !== "return") throw new Error("Expected the agent-end listener to start retention");
			await call.value.catch(() => {});
		},
	};
}

async function reader(engine: Engine, manager: SessionManager, data: Fixture) {
	if (engine === "mnemopi") {
		const binding = mnemopi(manager);
		const { state } = binding;
		const query = vi.spyOn(state, "collectScopedRecallResults");
		const retain = vi.spyOn(state, "rememberInScope");
		return {
			state,
			recall: (prompt: string) => state.beforeAgentStartPrompt(prompt),
			retain: () => binding.end(),
			position: () => state.lastRetainedTurn,
			force: () => state.forceRetainCurrentSession({ extract: false }),
			queries: () => query.mock.calls.map(([text]) => text),
			transcripts: () =>
				retain.mock.calls
					.filter(([, options]) => options?.source === "coding-agent-transcript")
					.map(([text]) => (typeof text === "string" ? text : text.content)),
		};
	}
	return hindsightReader(engine, manager, data);
}

/** The Hindsight state of `engine`'s retain mode over `manager` ({@link reader}), with the bank it retains to. */
function hindsightReader(engine: Exclude<Engine, "mnemopi">, manager: SessionManager, data: Fixture) {
	const bank = new FakeBank();
	if (engine === "hindsight-append")
		bank.documents.set(appendDocumentId(manager.getSessionId(), data.scope), data.seedText);
	// The harness config leaves recall off; these readers recall on the first turn, as `hindsight.autoRecall` does.
	const process = new Process(manager, bank, {
		autoRecall: true,
		retainMode: engine.slice("hindsight-".length) as "last-turn" | "append" | "full-session",
		retainEveryNTurns: 2,
		retainOverlapTurns: 0,
		recallContextTurns: 3,
		recallMaxQueryChars: 100_000,
	});
	process.state.lastRetainedTurn = 2;
	const query = vi.spyOn(bank, "recall");
	cleanup.push(() => process.state.dispose());
	return {
		state: process.state,
		bank,
		recall: (prompt: string) => process.state.beforeAgentStartPrompt(prompt),
		retain: () => process.state.maybeRetainOnAgentEnd(),
		position: () => process.state.lastRetainedTurn,
		force: () => process.state.forceRetainCurrentSession(),
		queries: () => query.mock.calls.map(([, text]) => text),
		transcripts: () => bank.retains.map(request => request.transcript),
	};
}

/** What a first-turn recall finds in each Hindsight bank and Mnemopi store a test fills. */
const MEMORY = "The earlier conversation kept every stored-user question.";
/** The text of the recall of the reader's scope in a {@link recallFenceFixture} that holds one. */
const OWN_RECALL = "<memories>\nthe recall a full open reuses\n</memories>";
/** The backend each engine's first-turn recall names in its counted reason ({@link firstTurnRecallPastBound}). */
const RECALL_BACKEND = { "hindsight-last-turn": "Hindsight", mnemopi: "Mnemopi" } as const;

/** {@link reader} of `engine` over `manager`, whose recall finds {@link MEMORY}. */
async function remembering(engine: keyof typeof RECALL_BACKEND, manager: SessionManager, data: Fixture) {
	const recalling = await reader(engine, manager, data);
	if ("bank" in recalling) recalling.bank.recallResponse = { results: [{ id: "m", text: MEMORY }] };
	else recalling.state.rememberScoped(MEMORY);
	return recalling;
}

/**
 * Five turns of `engine`'s session and a compaction that keeps turn 5 on, whose recall state fences the read of every
 * scope on a partial open: before the cut, a third recall of another scope moves its first recall's text out of the
 * texts a bounded state keeps, and a hidden recall message repeats that text, which only a fold from every entry
 * places. With `ownScope`, a recall of that scope comes first, which turn 1 follows: the recall a full open reuses.
 */
async function recallFenceFixture(engine: Engine, ownScope?: string): Promise<Fixture> {
	await initSettings(engine);
	const dir = directory();
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read"] });
	manager.appendModelChange("anthropic/claude-sonnet-4-6");
	for (let index = 0; index < 4; index++)
		manager.appendCustomEntry("test.memory-window-padding", { value: "x".repeat(400_000) });
	if (ownScope) persistRecall(manager, ownScope, { text: OWN_RECALL, memories: [] });
	const turns: Fixture["turns"] = [];
	for (const text of ["pushed out", "second", "third"]) {
		persistRecall(manager, "another scope", { text, memories: [] });
		turns.push(turn(manager, turns.length + 1));
	}
	manager.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, "pushed out", false);
	for (const number of [4, 5]) turns.push(turn(manager, number));
	await manager.flush();
	const id = manager.appendCompaction("summary before turn five", undefined, turns[4]!.user, 100);
	await manager.flush();
	const file = manager.getSessionFile();
	const compaction = manager.getEntry(id);
	if (!file || compaction?.type !== "compaction") throw new Error("Expected the stored session and its compaction");
	const bytes = await Bun.file(file).bytes();
	await manager.close();
	return {
		dir,
		file,
		bytes,
		compaction: JSON.parse(JSON.stringify(compaction)) as CompactionEntry,
		turns,
		seedText: "",
		scope: retainScope(),
	};
}

/**
 * Seven turns in `append` mode, with no retain yet, and a compaction that keeps turn 7 on. Turns 1 and 2 each `write`
 * a file, under the call ids `call-a` and `call-b`, whose results name `out-a.ts` and `out-b.ts`. Turn 4 calls `call-b`
 * again and turn 6 calls `call-a` again, neither with a result, as an interrupted call leaves it, so a whole read gives
 * each of them its call's earlier result: a first append reads its window's results from the session's start.
 */
async function reusedCallFixture(): Promise<Pick<Fixture, "dir" | "file" | "bytes" | "compaction">> {
	resetSettingsForTest();
	await Settings.init({ agentDir: directory().path(), inMemory: true, overrides: settingsFor("hindsight-append") });
	const dir = directory();
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
	manager.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read", "write"] });
	manager.appendModelChange("anthropic/claude-sonnet-4-6");
	// These bytes precede every window: a whole read reads them, a range read never does.
	for (let index = 0; index < 4; index++)
		manager.appendCustomEntry("test.memory-window-padding", { value: "x".repeat(400_000) });
	/**
	 * Turn `number`: its question and a `write` of `target` under `callId`; with `resolvedPath`, the call's result,
	 * which names that file, and the answer; without it neither, as an interrupted call leaves it.
	 */
	const writeTurn = (number: number, callId: string, target: string, resolvedPath?: string) => {
		manager.appendMessage({ role: "user", content: question(number), timestamp: Date.now() });
		manager.appendMessage(
			assistantMessage([{ type: "toolCall", id: callId, name: "write", arguments: { path: target } }], "toolUse"),
		);
		if (resolvedPath === undefined) return;
		manager.appendMessage({
			role: "toolResult",
			toolCallId: callId,
			toolName: "write",
			content: [{ type: "text", text: "written" }],
			details: { resolvedPath },
			isError: false,
			timestamp: Date.now(),
		});
		manager.appendMessage(assistantMessage([{ type: "text", text: `answer ${number}` }], "stop"));
	};
	writeTurn(1, "call-a", "/work/first-a.ts", "/work/out-a.ts");
	writeTurn(2, "call-b", "/work/first-b.ts", "/work/out-b.ts");
	turn(manager, 3);
	writeTurn(4, "call-b", "/work/again-b.ts");
	turn(manager, 5);
	writeTurn(6, "call-a", "/work/again-a.ts");
	const kept = turn(manager, 7);
	await manager.flush();
	const id = manager.appendCompaction("summary before turn seven", undefined, kept.user, 100);
	await manager.flush();
	const compaction = manager.getEntry(id);
	const file = manager.getSessionFile();
	if (compaction?.type !== "compaction" || !file) throw new Error("Expected the reused-call session");
	const bytes = await Bun.file(file).bytes();
	await manager.close();
	return { dir, file, bytes, compaction: JSON.parse(JSON.stringify(compaction)) as CompactionEntry };
}

/** A Hindsight `append` state over `manager` that retains to bank `bankId`, a scope no record names, every `everyNTurns` turns. */
function appendProcess(manager: SessionManager, bankId: string, everyNTurns: number) {
	const bank = new FakeBank();
	const omp = new Process(
		manager,
		bank,
		{
			retainMode: "append",
			retainEveryNTurns: everyNTurns,
			retainOverlapTurns: 0,
			recallContextTurns: 4,
			recallMaxQueryChars: 100_000,
		},
		{ bankId },
	);
	cleanup.push(() => omp.state.dispose());
	return {
		retain: () => omp.state.maybeRetainOnAgentEnd(),
		transcripts: () => bank.retains.map(request => request.transcript),
	};
}

/** The memory operations' whole reads since `before` ({@link SessionManager.historyFallbacks}), by reason. */
function fallbacksSince(before: Readonly<Record<string, number>>): Record<string, number> {
	const since: Record<string, number> = {};
	for (const [reason, count] of Object.entries(SessionManager.historyFallbacks)) {
		if (count !== (before[reason] ?? 0)) since[reason] = count - (before[reason] ?? 0);
	}
	return since;
}

/** The stored-line streams memory reads made since `before` ({@link SessionManager.reducerStreams}). */
function streamsSince(before: Readonly<typeof SessionManager.reducerStreams>): typeof SessionManager.reducerStreams {
	const now = SessionManager.reducerStreams;
	return {
		reads: now.reads - before.reads,
		entries: now.entries - before.entries,
		bytes: now.bytes - before.bytes,
		windows: now.windows - before.windows,
		milliseconds: now.milliseconds - before.milliseconds,
		mismatches: now.mismatches - before.mismatches,
		reuses: now.reuses - before.reuses,
		heldBytes: now.heldBytes,
	};
}

/** The whole reads among `calls`, a `readChunks` spy's: chunked reads from the session's first byte. */
function wholeReads(calls: readonly (readonly unknown[])[]): number {
	return calls.filter(([, from]) => (from ?? 0) === 0).length;
}

/**
 * Each stored-line stream of `storage` (a chunked read from past the session's first byte) as `around` gives it, from
 * the chunks the storage gives; the spy records every chunked read.
 */
function aroundStreams(
	storage: SessionStorage,
	around: (chunks: AsyncIterable<SessionStorageChunk>) => AsyncIterable<SessionStorageChunk>,
) {
	const original = storage.readChunks!.bind(storage) as (
		file: string,
		from?: number,
		view?: "stored",
		maxBytes?: number,
	) => AsyncIterable<SessionStorageChunk>;
	return vi.spyOn(storage, "readChunks").mockImplementation(((
		file: string,
		from = 0,
		view?: "stored",
		maxBytes?: number,
	) => {
		const chunks = original(file, from, view, maxBytes);
		return from > 0 ? around(chunks) : chunks;
	}) as never);
}

for (const kind of MEMORY_STORES) {
	const available = kind.kind === "file" || kind.kind === "sqlite" || kind.url !== undefined;
	// Redis refreshes on read, so it resumes by a whole read and has no range read ("Resume from the newest
	// compaction" in docs/session.md). The partial-open, byte-count and pre-cut patch cases run on the other stores.
	if (kind.kind === "redis") {
		describe.skipIf(!available && !requireAllStores)(`${kind.kind}: memory readers after a whole open`, () => {
			for (const engine of ENGINES) {
				it(`${engine} opens whole despite a usable record and answers as the full open does, with no range read`, async () => {
					const data = await fixture(engine);
					expect(data.compaction.resume).toBeDefined();
					const store = await newStore(kind);
					await installMemoryTranscript(store, data.bytes);
					const opened = await SessionManager.open(store.target, undefined, store.storage, {
						suppressBreadcrumb: true,
					});
					cleanup.push(() => opened.close());
					expect(opened.isHistoryLoaded()).toBe(true);
					// No backend range read, so indexed storage exposes none: no memory window can read a range.
					expect(store.storage.readBytesRange).toBeUndefined();
					const actual = await reader(engine, opened, data);
					const full = await openFullReference(data.file, data.dir.path(), data.bytes);
					cleanup.push(() => full.close());
					const reference = await reader(engine, full, data);
					await reference.recall(PROMPT);
					await reference.retain();
					await actual.recall(PROMPT);
					await actual.retain();
					expect(actual.queries()).toEqual(reference.queries());
					expect(actual.queries().join("\n")).toContain("question 4:");
					expect(actual.transcripts()).toEqual(reference.transcripts());
					expect(actual.transcripts().join("\n")).toContain("answer 5");
					expect(actual.position()).toBe(reference.position());
				});
			}
		});
		continue;
	}
	describe.skipIf(!available && !requireAllStores)(`${kind.kind}: memory readers after a real partial open`, () => {
		for (const engine of ENGINES) {
			it(`${engine} recalls the full open's older messages and preserves the open's own reads`, async () => {
				const data = await fixture(engine);
				expect(data.compaction.resume).toBeDefined();
				const store = await newStore(kind);
				await installMemoryTranscript(store, data.bytes);
				store.counter.start();
				const baseline = await SessionManager.open(store.target, undefined, store.storage, {
					suppressBreadcrumb: true,
				});
				const baselineReads = store.counter.stop();
				expect(baseline.isHistoryLoaded()).toBe(false);
				await baseline.close();
				store.counter.start();
				const partial = await SessionManager.open(store.target, undefined, store.storage, {
					suppressBreadcrumb: true,
				});
				cleanup.push(() => partial.close());
				const actual = await reader(engine, partial, data);
				expect(store.counter.stop()).toEqual(baselineReads);
				const full = await openFullReference(data.file, data.dir.path(), data.bytes);
				cleanup.push(() => full.close());
				const reference = await reader(engine, full, data);
				await reference.recall(PROMPT);
				const ranges = vi.spyOn(store.storage, "readBytesRange");
				const load = vi.spyOn(partial, "loadHistory");
				const chunks = vi.spyOn(store.storage, "readChunks");
				const warn = vi.spyOn(logger, "warn");
				const streams = { ...SessionManager.reducerStreams };
				await actual.recall(PROMPT);
				const streamed = streamsSince(streams);
				expect(actual.queries()).toEqual(reference.queries());
				expect(actual.queries().join("\n")).toContain("question 4:");
				expect(actual.queries().join("\n")).toContain("answer 5");
				// One stream of the stored lines from the window's first user turn to the cut, in windows of at most the
				// range limit; no line read by id, no whole read, and none of the bytes before the window.
				expect(streamed.reads).toBe(1);
				expect(streamed.mismatches).toBe(0);
				expect(streamed.bytes).toBeGreaterThan(0);
				expect(streamed.bytes).toBeLessThanOrEqual(streamed.windows * MEMORY_TRANSCRIPT_RANGE_LIMIT);
				expect(streamed.bytes).toBeLessThan(data.bytes.byteLength - 1_600_000);
				expect(ranges).not.toHaveBeenCalled();
				expect(wholeReads(chunks.mock.calls)).toBe(0);
				expect(load).not.toHaveBeenCalled();
				expect(defectCount(warn.mock.calls)).toBe(0);
				expect(partial.isHistoryLoaded()).toBe(false);
			});
		}

		for (const engine of ["hindsight-last-turn", "hindsight-append", "mnemopi"] as const) {
			it(`${engine} retains the full open's window and user-turn cadence without loading history`, async () => {
				const data = await fixture(engine);
				const store = await newStore(kind);
				const { partial, full } = await pair(data, store);
				const actual = await reader(engine, partial, data);
				const reference = await reader(engine, full, data);
				await reference.retain();
				const load = vi.spyOn(partial, "loadHistory");
				const warn = vi.spyOn(logger, "warn");
				const chunks = vi.spyOn(store.storage, "readChunks");
				const fallbacks = { ...SessionManager.historyFallbacks };
				const streams = { ...SessionManager.reducerStreams };
				await actual.retain();
				const streamed = streamsSince(streams);
				expect(actual.transcripts()).toEqual(reference.transcripts());
				expect(actual.transcripts().join("\n")).toContain("question 3:");
				expect(actual.transcripts().join("\n")).toContain("answer 5");
				expect(actual.position()).toBe(5);
				expect(streamed.reads).toBeGreaterThan(0);
				expect(streamed.mismatches).toBe(0);
				expect(streamed.bytes / streamed.reads).toBeLessThan(data.bytes.byteLength - 1_600_000);
				expect(wholeReads(chunks.mock.calls)).toBe(0);
				expect(load).not.toHaveBeenCalled();
				expect(defectCount(warn.mock.calls)).toBe(0);
				expect(fallbacksSince(fallbacks)).toEqual({});
				expect(partial.isHistoryLoaded()).toBe(false);
			});
		}

		it("hindsight-append over a marker written before markers carried their union reads the whole transcript once, then no byte before the cut", async () => {
			const data = await fixture("hindsight-append", undefined, true);
			const store = await newStore(kind);
			const { partial, full } = await pair(data, store);
			const actual = await reader("hindsight-append", partial, data);
			const reference = await reader("hindsight-append", full, data);
			await reference.retain();
			const chunks = vi.spyOn(store.storage, "readChunks");
			const info = vi.spyOn(logger, "info");
			const warn = vi.spyOn(logger, "warn");
			const fallbacks = { ...SessionManager.historyFallbacks };
			await actual.retain();
			const reason = pastReducerBound(memoryTranscriptReducer, MEMORY_ENTITIES_UNSETTLED).message;
			expect(actual.transcripts()).toEqual(reference.transcripts());
			// The append's entities need the claims the older marker settled: one planned whole read, under its own reason.
			expect(fallbacksSince(fallbacks)).toEqual({ [reason]: 1 });
			expect(wholeReads(chunks.mock.calls)).toBe(1);
			expect(memoryReadReasons(info.mock.calls, PLANNED_WHOLE_READ)).toEqual([reason]);
			expect(defectCount(warn.mock.calls)).toBe(0);
			// Its marker carries the union: the next append reads its entities without that read.
			turn(partial, 6);
			turn(full, 6);
			await reference.retain();
			chunks.mockClear();
			const before = { ...SessionManager.historyFallbacks };
			await actual.retain();
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(fallbacksSince(before)).toEqual({});
			expect(wholeReads(chunks.mock.calls)).toBe(0);
			expect(partial.isHistoryLoaded()).toBe(false);
		});

		it("Mnemopi's unawaited agent-start recall keeps its captured answer while a turn appends", async () => {
			const data = await fixture("mnemopi");
			const store = await newStore(kind);
			const { partial, full } = await pair(data, store);
			const actual = mnemopi(partial);
			const reference = mnemopi(full);
			const expectedQuery = vi.spyOn(reference.state, "collectScopedRecallResults");
			await reference.start();
			const query = vi.spyOn(actual.state, "collectScopedRecallResults");
			const arrived = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let held = false;
			const chunks = aroundStreams(store.storage, async function* (stored) {
				if (!held) {
					held = true;
					arrived.resolve();
					await release.promise;
				}
				yield* stored;
			});
			const load = vi.spyOn(partial, "loadHistory");
			const warn = vi.spyOn(logger, "warn");
			const pending = actual.start();
			try {
				expect(await Promise.race([arrived.promise.then(() => "reading"), pending.then(() => "settled")])).toBe(
					"reading",
				);
				turn(partial, 6);
				await partial.flush();
			} finally {
				release.resolve();
				await pending;
			}
			expect(query.mock.calls.map(([text]) => text)).toEqual(expectedQuery.mock.calls.map(([text]) => text));
			expect(query.mock.calls[0]?.[0]).toContain("question 3:");
			expect(query.mock.calls[0]?.[0]).not.toContain("question 6:");
			expect(partial.readReducer(memoryTranscriptReducer, {}).userTurns).toBe(6);
			expect(load).not.toHaveBeenCalled();
			expect(wholeReads(chunks.mock.calls)).toBe(0);
			expect(defectCount(warn.mock.calls)).toBe(0);
			expect(partial.isHistoryLoaded()).toBe(false);
		});

		for (const engine of ["hindsight-last-turn", "hindsight-append", "mnemopi"] as const) {
			it(`${engine} forced retain reads the same older suffix as a full open`, async () => {
				const data = await fixture(engine);
				const store = await newStore(kind);
				const { partial, full } = await pair(data, store);
				const actual = await reader(engine, partial, data);
				const reference = await reader(engine, full, data);
				const load = vi.spyOn(partial, "loadHistory");
				const warn = vi.spyOn(logger, "warn");
				await reference.force();
				const fallbacks = { ...SessionManager.historyFallbacks };
				await actual.force();
				expect(actual.transcripts()).toEqual(reference.transcripts());
				expect(actual.transcripts().join("\n")).toContain("question 3:");
				expect(actual.position()).toBe(5);
				expect(load).not.toHaveBeenCalled();
				expect(defectCount(warn.mock.calls)).toBe(0);
				expect(fallbacksSince(fallbacks)).toEqual({});
				expect(partial.isHistoryLoaded()).toBe(false);
			});
		}

		for (const mutation of ["patch-u4", "patch-u5", "prune-u4"] as const) {
			it(`${mutation} replays a genuine pre-cut mutation on the streamed window, as a full open does`, async () => {
				const data = await fixture("hindsight-append", mutation);
				expect(data.compaction.resume).toBeDefined();
				const store = await newStore(kind);
				const { partial, full } = await pair(data, store);
				const query = {
					scope: data.scope,
					append: {
						everyNTurns: 2,
						options: { cwd: data.dir.path(), excludePatterns: [], editMode: "replace" as never },
					},
					documentId: appendDocumentId(partial.getSessionId(), data.scope),
				};
				const expected = fullReadSessionReducer(
					memoryTranscriptReducer,
					full.getEntries(),
					full.getBranch(),
					Date.now(),
					query,
				);
				const warn = vi.spyOn(logger, "warn");
				const ranges = vi.spyOn(store.storage, "readBytesRange");
				const chunks = vi.spyOn(store.storage, "readChunks");
				const streams = { ...SessionManager.reducerStreams };
				const answer = await readMemoryTranscript(partial, query, undefined, "caller");
				const streamed = streamsSince(streams);
				expect(answer.appendWindow).toEqual(expected.appendWindow);
				if (mutation === "prune-u4") {
					const result = full.getEntry(data.turns[3]!.result);
					expect(JSON.stringify(result)).toContain("U4 result pruned before the cut");
				} else {
					const named = answer.appendWindow!.find(entry => entry.entryId === data.turns[3]!.user);
					expect(JSON.stringify(named)).toContain("patched U4 target");
				}
				// A record written ahead of its target, before the stream, is read by its own range; one inside the stream
				// comes with it. Either way the stream reads its target's line again and applies the record to it.
				expect(ranges.mock.calls.length).toBe(mutation === "patch-u5" ? 0 : 1);
				expect(streamed.reads).toBe(1);
				expect(streamed.mismatches).toBe(0);
				expect(streamed.bytes).toBeLessThan(data.bytes.byteLength - 1_600_000);
				expect(wholeReads(chunks.mock.calls)).toBe(0);
				expect(defectCount(warn.mock.calls)).toBe(0);
			});
		}

		it("patch-u4-twice applies a patch written ahead of its target and a streamed one in file order, as a full open does", async () => {
			const data = await fixture("hindsight-append", "patch-u4-twice");
			expect(data.compaction.resume).toBeDefined();
			const target = data.turns[3]!.user;
			const state = decodeReducerState(
				data.compaction.resume!.reducers,
				memoryTranscriptReducer.id,
			) as MemoryTranscriptState;
			// The older patch names U4 before U4 is written: the record keeps it. The newer one lies inside the window.
			expect(state.mutations.filter(item => item.targets.includes(target))).toHaveLength(1);
			const store = await newStore(kind);
			const { partial, full } = await pair(data, store);
			// A full open applies the records in file order: the newer patch's content stands.
			expect(JSON.stringify(full.getEntry(target))).toContain("patched U4 target");
			expect(JSON.stringify(full.getEntry(target))).not.toContain(OLDER_U4_PATCH);
			const query = {
				scope: data.scope,
				append: {
					everyNTurns: 2,
					options: { cwd: data.dir.path(), excludePatterns: [], editMode: "replace" as never },
				},
				documentId: appendDocumentId(partial.getSessionId(), data.scope),
			};
			const expected = fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				Date.now(),
				query,
			);
			const warn = vi.spyOn(logger, "warn");
			const chunks = vi.spyOn(store.storage, "readChunks");
			const answer = await readMemoryTranscript(partial, query, undefined, "caller");
			expect(defectCount(warn.mock.calls)).toBe(0);
			expect(wholeReads(chunks.mock.calls)).toBe(0);
			expect(answer.appendWindow).toEqual(expected.appendWindow);
			const named = answer.appendWindow!.find(entry => entry.entryId === target);
			expect(JSON.stringify(named)).toContain("patched U4 target");
			expect(JSON.stringify(named)).not.toContain(OLDER_U4_PATCH);
		});

		it("full-session Hindsight reads the prefix once into its own cache, then extends it without splicing manager history", async () => {
			const data = await fixture("hindsight-full-session");
			const store = await newStore(kind);
			const { partial, full } = await pair(data, store);
			const actual = await reader("hindsight-full-session", partial, data);
			const reference = await reader("hindsight-full-session", full, data);
			const chunks = vi.spyOn(store.storage, "readChunks");
			const ranges = vi.spyOn(store.storage, "readBytesRange");
			const load = vi.spyOn(partial, "loadHistory");
			await reference.retain();
			await actual.retain();
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.transcripts()[0]).toContain("question 1:");
			expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(1);
			chunks.mockClear();
			ranges.mockClear();
			for (const number of [6, 7]) {
				turn(partial, number);
				turn(full, number);
			}
			await reference.retain();
			await actual.retain();
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.transcripts()[1]).toContain("question 1:");
			expect(actual.transcripts()[1]).toContain("answer 7");
			expect(chunks).not.toHaveBeenCalled();
			expect(ranges).not.toHaveBeenCalled();
			expect(load).not.toHaveBeenCalled();
			expect(partial.isHistoryLoaded()).toBe(false);
		});

		it("full-session Hindsight extends its cache across a compaction written between two retains, reading no byte before the cut", async () => {
			const data = await fixture("hindsight-full-session");
			const store = await newStore(kind);
			const { partial, full } = await pair(data, store);
			const actual = await reader("hindsight-full-session", partial, data);
			const reference = await reader("hindsight-full-session", full, data);
			await reference.retain();
			await actual.retain();
			expect(actual.transcripts()).toEqual(reference.transcripts());
			turn(partial, 6);
			turn(full, 6);
			const seven = { partial: turn(partial, 7), full: turn(full, 7) };
			await partial.flush();
			await full.flush();
			// A compaction in this process keeps from turn 7, as an auto-compaction does: its cut moves past the entry the
			// first retain's cache covers through, and past turn 6, which no retain sent yet.
			const compaction = partial.appendCompaction("summary before turn seven", undefined, seven.partial.user, 100);
			full.appendCompaction("summary before turn seven", undefined, seven.full.user, 100);
			await partial.flush();
			await full.flush();
			const written = partial.getEntry(compaction);
			expect(written?.type === "compaction" ? written.resume?.cutEntryId : undefined).toBe(seven.partial.user);
			turn(partial, 8);
			turn(full, 8);
			await partial.flush();
			await full.flush();
			const chunks = vi.spyOn(store.storage, "readChunks");
			const ranges = vi.spyOn(store.storage, "readBytesRange");
			const load = vi.spyOn(partial, "loadHistory");
			await reference.retain();
			await actual.retain();
			expect(actual.transcripts()).toHaveLength(2);
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.transcripts()[1]).toContain("question 1:");
			expect(actual.transcripts()[1]).toContain("answer 6");
			expect(actual.transcripts()[1]).toContain("answer 8");
			// Only the first retain after a partial resume reads the whole transcript; a later one extends that cache
			// from the entries the manager holds, and reads no stored byte before the cut.
			expect(chunks).not.toHaveBeenCalled();
			expect(ranges).not.toHaveBeenCalled();
			expect(load).not.toHaveBeenCalled();
			expect(partial.isHistoryLoaded()).toBe(false);
		});

		for (const patched of ["answer", "result"] as const) {
			it(`full-session Hindsight sends the full open's transcript after a covered ${patched} is patched before a same-process compaction`, async () => {
				const data = await fixture("hindsight-full-session");
				const store = await newStore(kind);
				const { partial, full } = await pair(data, store);
				const actual = await reader("hindsight-full-session", partial, data);
				const reference = await reader("hindsight-full-session", full, data);
				await reference.retain();
				await actual.retain();
				expect(actual.transcripts()).toEqual(reference.transcripts());
				expect(actual.transcripts()[0]).toContain("answer 5");
				const patchedText = `patched covered ${patched} before compaction`;
				for (const manager of [partial, full]) {
					await manager.patchEntries([
						{ entryId: data.turns[4]![patched], message: { content: [{ type: "text", text: patchedText }] } },
					]);
				}
				turn(partial, 6);
				turn(full, 6);
				const seven = { partial: turn(partial, 7), full: turn(full, 7) };
				await partial.flush();
				await full.flush();
				// The cut passes both the patched message and the last entry the first retain covered.
				const compaction = partial.appendCompaction(
					"summary before turn seven",
					undefined,
					seven.partial.user,
					100,
				);
				full.appendCompaction("summary before turn seven", undefined, seven.full.user, 100);
				await partial.flush();
				await full.flush();
				const written = partial.getEntry(compaction);
				expect(written?.type === "compaction" ? written.resume?.cutEntryId : undefined).toBe(seven.partial.user);
				turn(partial, 8);
				turn(full, 8);
				await partial.flush();
				await full.flush();
				const chunks = vi.spyOn(store.storage, "readChunks");
				const ranges = vi.spyOn(store.storage, "readBytesRange");
				const load = vi.spyOn(partial, "loadHistory");
				await reference.retain();
				await actual.retain();
				expect(actual.transcripts()).toHaveLength(2);
				expect(actual.transcripts()).toEqual(reference.transcripts());
				expect(actual.transcripts()[1]).toContain("question 1:");
				expect(actual.transcripts()[1]).toContain("answer 8");
				if (patched === "answer") {
					expect(actual.transcripts()[1]).toContain(patchedText);
					expect(actual.transcripts()[1]).not.toContain("answer 5");
					// The changed covered text requires the existing operation-local full read, not stale cache reuse.
					expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(1);
				} else {
					// Tool-result text is not retained in full-session mode: its body revision leaves this cache valid.
					expect(actual.transcripts()[1]).toContain("answer 5");
					expect(actual.transcripts()[1]).not.toContain(patchedText);
					expect(chunks).not.toHaveBeenCalled();
				}
				expect(ranges).not.toHaveBeenCalled();
				expect(load).not.toHaveBeenCalled();
				expect(partial.isHistoryLoaded()).toBe(false);
			});
		}

		it("full-session Hindsight's first forced retain sends the full open's whole transcript from one read, then a forced retain extends that cache with no stored read", async () => {
			const data = await fixture("hindsight-full-session");
			const store = await newStore(kind);
			const { partial, full } = await pair(data, store);
			const actual = await reader("hindsight-full-session", partial, data);
			const reference = await reader("hindsight-full-session", full, data);
			const chunks = vi.spyOn(store.storage, "readChunks");
			const load = vi.spyOn(partial, "loadHistory");
			const warn = vi.spyOn(logger, "warn");
			await reference.force();
			await actual.force();
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.transcripts()[0]).toContain("question 1:");
			expect(actual.transcripts()[0]).toContain("answer 5");
			expect(actual.position()).toBe(5);
			expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(1);
			chunks.mockClear();
			const ranges = vi.spyOn(store.storage, "readBytesRange");
			turn(partial, 6);
			turn(full, 6);
			// `/memory enqueue` sends the whole document again: the cache it built, then the turn after it.
			await reference.force();
			await actual.force();
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.transcripts()[1]).toContain("question 1:");
			expect(actual.transcripts()[1]).toContain("answer 6");
			expect(actual.position()).toBe(6);
			expect(chunks).not.toHaveBeenCalled();
			expect(ranges).not.toHaveBeenCalled();
			expect(load).not.toHaveBeenCalled();
			expect(defectCount(warn.mock.calls)).toBe(0);
			expect(partial.isHistoryLoaded()).toBe(false);
		});

		it("omits a record whose pre-cut patch names a post-cut target, instead of admitting an incorrect range plan", async () => {
			const data = await fixture("hindsight-append", "forward-u5");
			expect(data.compaction.resume).toBeUndefined();
			const store = await newStore(kind);
			await installMemoryTranscript(store, data.bytes);
			const opened = await SessionManager.open(store.target, undefined, store.storage, { suppressBreadcrumb: true });
			cleanup.push(() => opened.close());
			expect(opened.isHistoryLoaded()).toBe(true);
			const answer = await readMemoryTranscript(opened, { recallTurns: 3 }, undefined, "caller");
			expect(
				answer.recallMessages!.find(message => message.role === "user" && message.content === "forward U5 target"),
			).toBeDefined();
		});

		it("a new scope's first append reads the whole transcript once past the record's bound, then its next append no byte before the cut", async () => {
			const data = await reusedCallFixture();
			expect(data.compaction.resume).toBeDefined();
			const store = await newStore(kind);
			const { partial, full } = await pair(data, store);
			// Another bank: a scope no record names, whose first append reads the last 4 turns, from turn 4, and their
			// tool results from the session's start.
			const actual = appendProcess(partial, "bank-c", 4);
			const reference = appendProcess(full, "bank-c", 4);
			await reference.retain();
			const reason = pastReducerBound(memoryTranscriptReducer, MEMORY_FIRST_APPEND).message;
			const fallbacks = { ...SessionManager.historyFallbacks };
			const warn = vi.spyOn(logger, "warn");
			const info = vi.spyOn(logger, "info");
			const chunks = vi.spyOn(store.storage, "readChunks");
			const load = vi.spyOn(partial, "loadHistory");
			await actual.retain();
			// Exactly one whole read, in this one append, reported under its own reason.
			expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(1);
			expect(fallbacksSince(fallbacks)).toEqual({ [reason]: 1 });
			// A refusal past the record's bound, as planned: logged at info with its reason, and no warning at all.
			expect(memoryReadReasons(info.mock.calls, PLANNED_WHOLE_READ)).toEqual([reason]);
			expect(memoryReadReasons(warn.mock.calls)).toEqual([]);
			// The document a full open gives: turn 4's call takes its result from turn 2.
			expect(actual.transcripts()).toHaveLength(1);
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.transcripts()[0]).toContain("out-b.ts");
			expect(load).not.toHaveBeenCalled();
			expect(partial.isHistoryLoaded()).toBe(false);
			// The append left the scope its position: the next append reads no byte before the cut.
			for (const number of [8, 9, 10, 11]) {
				turn(partial, number);
				turn(full, number);
			}
			await partial.flush();
			await full.flush();
			await reference.retain();
			chunks.mockClear();
			const ranges = vi.spyOn(store.storage, "readBytesRange");
			const before = { ...SessionManager.historyFallbacks };
			await actual.retain();
			expect(actual.transcripts()).toHaveLength(2);
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.transcripts()[1]).toContain("answer 11");
			expect(chunks).not.toHaveBeenCalled();
			expect(ranges).not.toHaveBeenCalled();
			expect(load).not.toHaveBeenCalled();
			expect(fallbacksSince(before)).toEqual({});
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	});
}

describe("memory refusal and later delivery", () => {
	for (const engine of ["hindsight-last-turn", "hindsight-append", "mnemopi"] as const) {
		it(`${engine} keeps its position on a real stored-line read failure and later delivers each owed turn once`, async () => {
			const data = await fixture(engine);
			const store = await newStore({ kind: "file" });
			const { partial } = await pair(data, store);
			const actual = await reader(engine, partial, data);
			const before = await store.storage.readText(store.target);
			const warn = vi.spyOn(logger, "warn");
			let failed = false;
			aroundStreams(store.storage, async function* (chunks) {
				if (!failed) {
					failed = true;
					throw new Error("record-named body is temporarily unavailable");
				}
				yield* chunks;
			});
			await actual.retain();
			expect(actual.position()).toBe(2);
			expect(actual.transcripts()).toEqual([]);
			expect(await store.storage.readText(store.target)).toBe(before);
			expect(
				warn.mock.calls.some(
					([, detail]) =>
						isRecord(detail) &&
						typeof detail.error === "string" &&
						detail.error.includes("record-named body is temporarily unavailable"),
				),
			).toBe(true);
			turn(partial, 6);
			await actual.retain();
			expect(actual.position()).toBe(6);
			const delivered = actual.transcripts().join("\n");
			for (const number of [3, 4, 5, 6]) {
				expect(delivered.split(`question ${number}:`).length - 1).toBe(1);
				expect(delivered.split(`answer ${number}`).length - 1).toBe(1);
			}
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}

	for (const engine of ["hindsight-last-turn", "mnemopi"] as const) {
		it(`${engine} loads the history for a recall whose stream read fails, and recalls as the full open does, counted once`, async () => {
			const data = await fixture(engine);
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const reference = await remembering(engine, full, data);
			const expected = await reference.recall(PROMPT);
			const actual = await remembering(engine, partial, data);
			const before = await store.storage.readText(store.target);
			aroundStreams(store.storage, () => ({
				[Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("recall body temporarily absent")) }),
			}));
			const fallbacks = { ...SessionManager.historyFallbacks };
			const prepared = await actual.recall(PROMPT);
			expect(actual.queries()).toEqual(reference.queries());
			expect(actual.queries()).toHaveLength(1);
			expect(prepared?.context).toBe(expected?.context);
			expect(prepared?.context).toContain(MEMORY);
			expect(fallbacksSince(fallbacks)).toEqual({
				[firstTurnRecallPastBound(RECALL_BACKEND[engine], memoryTranscriptReducer).message]: 1,
			});
			expect(partial.isHistoryLoaded()).toBe(true);
			expect(actual.position()).toBe(2);
			// The recall is written only when its turn commits it.
			expect(await store.storage.readText(store.target)).toBe(before);
		});
	}

	it("a queued Mnemopi retain stays with the session that queued it", async () => {
		const data = await fixture("mnemopi");
		const store = await newStore({ kind: "file" });
		const { partial } = await pair(data, store);
		const actual = mnemopi(partial);
		const remembered = vi.spyOn(actual.state, "rememberInScope");
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = false;
		aroundStreams(store.storage, async function* (chunks) {
			if (!held) {
				held = true;
				arrived.resolve();
				await release.promise;
			}
			yield* chunks;
		});
		const current = SessionManager.inMemory(data.dir.path());
		cleanup.push(() => current.close());
		turn(current, 1);
		turn(current, 2);
		const first = actual.end();
		let queued: Promise<void> | undefined;
		try {
			expect(await Promise.race([arrived.promise.then(() => "reading"), first.then(() => "settled")])).toBe(
				"reading",
			);
			queued = actual.end();
			Object.defineProperty(actual.state.session, "sessionManager", { value: current, configurable: true });
			actual.state.setSessionId(current.getSessionId());
		} finally {
			release.resolve();
			await first;
			await queued;
		}
		expect(remembered).not.toHaveBeenCalled();
		await actual.end();
		expect(remembered.mock.calls).toHaveLength(1);
		expect(remembered.mock.calls[0]?.[1]?.metadata).toMatchObject({
			session_id: current.getSessionId(),
			retained_through_user_turn: 2,
		});
	});

	for (const damage of ["cut-order", "line-start", "line-size", "entry-id"] as const) {
		it(`${damage} disagreement reports one defect and uses one operation-local full read, never a persistent refusal`, async () => {
			const data = await fixture("mnemopi");
			const record = data.compaction.resume;
			if (!record) throw new Error("Expected a valid source record");
			const state = decodeReducerState(record.reducers, memoryTranscriptReducer.id) as MemoryTranscriptState;
			// The recall's 3 turns start at turn 3's question, a kept user turn: the stream starts at its stored line.
			const id = data.turns[2]!.user;
			expect(state.userTurnIds).toContain(id);
			if (damage === "cut-order") state.cutOrder = state.cutOrder! + 1;
			if (damage === "line-start")
				state.items[id]!.line = { ...state.items[id]!.line!, start: state.items[id]!.line!.start + 1 };
			if (damage === "line-size")
				state.items[id]!.line = { ...state.items[id]!.line!, bytes: state.items[id]!.line!.bytes - 1 };
			if (damage === "entry-id") {
				const replacement = "not-the-stored-entry";
				state.userTurnIds = state.userTurnIds.map(turn => (turn === id ? replacement : turn));
				state.items[replacement] = state.items[id]!;
				delete state.items[id];
			}
			record.reducers.states[memoryTranscriptReducer.id] = encodeReducerState(state);
			const rows = new TextDecoder().decode(data.bytes).split("\n");
			const at = rows.findIndex(line => {
				try {
					return JSON.parse(line).id === data.compaction.id;
				} catch {
					return false;
				}
			});
			rows[at] = JSON.stringify(data.compaction);
			data.bytes = new TextEncoder().encode(rows.join("\n"));
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const query = { recallTurns: 3 };
			const expected = fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				Date.now(),
				query,
			);
			const warn = vi.spyOn(logger, "warn");
			const info = vi.spyOn(logger, "info");
			const chunks = vi.spyOn(store.storage, "readChunks");
			const before = await store.storage.readText(store.target);
			const actual = await readMemoryTranscript(partial, query, undefined, "caller");
			expect(actual.recallMessages).toEqual(expected.recallMessages);
			// A defect: the disagreement warning, once, and no planned whole read at info.
			expect(defectCount(warn.mock.calls)).toBe(1);
			expect(memoryReadReasons(info.mock.calls, PLANNED_WHOLE_READ)).toEqual([]);
			expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(1);
			expect(await store.storage.readText(store.target)).toBe(before);
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}

	for (const refusal of [
		{
			kind: "admission",
			message: "Session memory record admission changed: whole read",
			reason: "record admission changed",
		},
		{
			kind: "capability",
			message: "Session memory range reader unavailable: whole read",
			reason: "storage lacks a chunked read from an offset",
		},
		{
			kind: "byte-limit",
			message: "Session memory ranges exceed read-byte limit: whole read",
			reason: "memory ranges exceed byte limit",
		},
	] as const) {
		it(`${refusal.kind} refusal logs its whole-read reason at info without reporting a transcript defect`, async () => {
			const data = await fixture("mnemopi");
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			// A store without a chunked read from an offset: the stream refuses at its read, and the operation reads the
			// whole transcript once, as with a store without exact ranges.
			if (refusal.kind === "capability") {
				Object.defineProperty(store.storage, "readChunks", { value: undefined, configurable: true });
			}
			const now = refusal.kind === "admission" ? data.compaction.resume!.builtAt - 1 : Date.now();
			const query = { recallTurns: 3 };
			const expected = fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				now,
				query,
			);
			const before = { ...SessionManager.historyFallbacks };
			const info = vi.spyOn(logger, "info");
			const warn = vi.spyOn(logger, "warn");
			const actual = await partial.readReducerWindow(
				memoryTranscriptReducer,
				query,
				(state, asked) => {
					const plan = memoryTranscriptWindow(state, asked);
					return refusal.kind === "byte-limit" ? { ...plan, byteLimit: 0 } : plan;
				},
				now,
			);
			expect(actual.recallMessages).toEqual(expected.recallMessages);
			expect(memoryReadReasons(info.mock.calls, refusal.message)).toEqual([refusal.reason]);
			expect(memoryReadReasons(warn.mock.calls)).toEqual([]);
			expect(fallbacksSince(before)).toEqual({ [refusal.reason]: 1 });
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}
});

describe("first-turn recall over a recall state that fences on a partial open", () => {
	for (const engine of ["hindsight-last-turn", "mnemopi"] as const) {
		it(`${engine} loads the history and recalls as the full open does, counted once`, async () => {
			const data = await recallFenceFixture(engine);
			expect(data.compaction.resume).toBeDefined();
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const reference = await remembering(engine, full, data);
			const expected = await reference.recall(PROMPT);
			const actual = await remembering(engine, partial, data);
			expect(() => partial.readReducer(recallReducer, { scope: "a scope no recall names" })).toThrow(
				SessionHistoryNotLoadedError,
			);
			const fallbacks = { ...SessionManager.historyFallbacks };
			const prepared = await actual.recall(PROMPT);
			expect(prepared?.context).toBe(expected?.context);
			expect(prepared?.context).toContain(MEMORY);
			expect(prepared?.reused).toBeUndefined();
			expect(actual.queries()).toEqual(reference.queries());
			expect(actual.queries()).toHaveLength(1);
			expect(fallbacksSince(fallbacks)).toEqual({
				[firstTurnRecallPastBound(RECALL_BACKEND[engine], recallReducer).message]: 1,
			});
			expect(partial.isHistoryLoaded()).toBe(true);
		});
	}

	it("hindsight-last-turn loads the history and reuses the recall the full open reuses, counted once", async () => {
		const scope = hindsightRecallScope(makeConfig(), { bankId: "bank" });
		const data = await recallFenceFixture("hindsight-last-turn", scope);
		expect(data.compaction.resume).toBeDefined();
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const reference = hindsightReader("hindsight-last-turn", full, data);
		expect(hindsightRecallScope(reference.state.config, reference.state)).toBe(scope);
		expect(await reference.recall(PROMPT)).toMatchObject({ context: OWN_RECALL, reused: true });
		const actual = hindsightReader("hindsight-last-turn", partial, data);
		expect(() => partial.readReducer(recallReducer, { scope })).toThrow(SessionHistoryNotLoadedError);
		const fallbacks = { ...SessionManager.historyFallbacks };
		expect(await actual.recall(PROMPT)).toMatchObject({ context: OWN_RECALL, reused: true });
		expect(actual.queries()).toEqual([]);
		expect(fallbacksSince(fallbacks)).toEqual({ [firstTurnRecallPastBound("Hindsight", recallReducer).message]: 1 });
		expect(partial.isHistoryLoaded()).toBe(true);
	});

	it("mnemopi loads the history and reuses the recall the full open reuses, counted once", async () => {
		const memoryDir = directory();
		const scope = getMnemopiRecallScope(loadMnemopiConfig(mnemopiSettings(memoryDir), memoryDir.path()));
		const data = await recallFenceFixture("mnemopi", scope);
		expect(data.compaction.resume).toBeDefined();
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const reference = mnemopi(full, memoryDir).state;
		expect(getMnemopiRecallScope(reference.config)).toBe(scope);
		const expected = await reference.beforeAgentStartPrompt(PROMPT);
		expect(expected).toMatchObject({ context: OWN_RECALL, reused: true });
		const actual = mnemopi(partial, memoryDir).state;
		const queries = vi.spyOn(actual, "collectScopedRecallResults");
		expect(() => partial.readReducer(recallReducer, { scope })).toThrow(SessionHistoryNotLoadedError);
		const fallbacks = { ...SessionManager.historyFallbacks };
		const prepared = await actual.beforeAgentStartPrompt(PROMPT);
		expect(prepared).toMatchObject({ context: OWN_RECALL, reused: true });
		expect(prepared?.notice).toEqual(expected?.notice);
		expect(queries).not.toHaveBeenCalled();
		expect(fallbacksSince(fallbacks)).toEqual({ [firstTurnRecallPastBound("Mnemopi", recallReducer).message]: 1 });
		expect(partial.isHistoryLoaded()).toBe(true);
	});

	it("Mnemopi's agent-start recall reuses from its snapshot the recall the full open reuses, counted once", async () => {
		const memoryDir = directory();
		const scope = getMnemopiRecallScope(loadMnemopiConfig(mnemopiSettings(memoryDir), memoryDir.path()));
		const data = await recallFenceFixture("mnemopi", scope);
		expect(data.compaction.resume).toBeDefined();
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const reference = mnemopi(full, memoryDir);
		await reference.start();
		expect(reference.state.lastRecallSnippet).toBe(OWN_RECALL);
		const actual = mnemopi(partial, memoryDir);
		const queries = vi.spyOn(actual.state, "collectScopedRecallResults");
		expect(() => partial.readReducer(recallReducer, { scope })).toThrow(SessionHistoryNotLoadedError);
		const fallbacks = { ...SessionManager.historyFallbacks };
		await actual.start();
		expect(actual.state.hasRecalledForFirstTurn).toBe(true);
		expect(actual.state.lastRecallSnippet).toBe(OWN_RECALL);
		expect(queries).not.toHaveBeenCalled();
		expect(fallbacksSince(fallbacks)).toEqual({ [firstTurnRecallPastBound("Mnemopi", recallReducer).message]: 1 });
		expect(partial.isHistoryLoaded()).toBe(false);
	});

	for (const engine of ["hindsight-last-turn", "mnemopi"] as const) {
		it(`${engine} reports a history load that fails, and recalls nothing`, async () => {
			const data = await recallFenceFixture(engine);
			const store = await newStore({ kind: "file" });
			const { partial } = await pair(data, store);
			const actual = await remembering(engine, partial, data);
			const notices = vi.spyOn(actual.state.session, "emitNotice");
			const warn = vi.spyOn(logger, "warn");
			const load = vi.spyOn(partial, "loadHistory").mockRejectedValue(new Error("older entries unreadable"));
			expect(await actual.recall(PROMPT)).toBeUndefined();
			expect(load.mock.calls).toEqual([[firstTurnRecallPastBound(RECALL_BACKEND[engine], recallReducer).message]]);
			expect(actual.queries()).toEqual([]);
			expect(actual.state.hasRecalledForFirstTurn).toBe(false);
			expect(partial.isHistoryLoaded()).toBe(false);
			const failures = warn.mock.calls.flatMap(([message, detail]) =>
				isRecord(detail) && detail.error === "older entries unreadable" ? [message] : [],
			);
			if (engine === "mnemopi") {
				expect(failures).toEqual(["Mnemopi: lifecycle hook failed"]);
				expect(notices).not.toHaveBeenCalled();
			} else {
				expect(failures).toEqual(["Hindsight: recall failed to read the session's older entries"]);
				expect(notices.mock.calls).toEqual([
					[
						"warning",
						"Memory recall failed to read the session's older entries: older entries unreadable",
						"Hindsight",
					],
				]);
			}
		});
	}

	for (const cause of ["recall state fence", "stream read failure"] as const) {
		it(`Mnemopi's agent-start recall on a ${cause} reads the session as it was when the recall started, as the full open does`, async () => {
			const data = cause === "recall state fence" ? await recallFenceFixture("mnemopi") : await fixture("mnemopi");
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const started = async (manager: SessionManager) => {
				const binding = mnemopi(manager);
				binding.state.rememberScoped(MEMORY);
				const query = vi.spyOn(binding.state, "collectScopedRecallResults");
				await binding.start();
				return { state: binding.state, queries: query.mock.calls.map(([text]) => text) };
			};
			const reference = await started(full);
			expect(reference.state.lastRecallSnippet).toContain(MEMORY);
			if (cause === "stream read failure") {
				// The turn the recall goes on beside appends its question while the recall reads.
				aroundStreams(store.storage, () => {
					turn(partial, 6);
					return {
						[Symbol.asyncIterator]: () => ({
							next: () => Promise.reject(new Error("recall body temporarily absent")),
						}),
					};
				});
			}
			const warn = vi.spyOn(logger, "warn");
			const fallbacks = { ...SessionManager.historyFallbacks };
			const actual = await started(partial);
			expect(actual.queries).toEqual(reference.queries);
			expect(actual.queries).toHaveLength(1);
			expect(actual.queries.join("\n")).not.toContain("question 6:");
			expect(actual.state.hasRecalledForFirstTurn).toBe(true);
			expect(actual.state.lastRecallSnippet).toBe(reference.state.lastRecallSnippet);
			const transcript = firstTurnRecallPastBound("Mnemopi", memoryTranscriptReducer).message;
			expect(fallbacksSince(fallbacks)).toEqual(
				cause === "recall state fence"
					? { [firstTurnRecallPastBound("Mnemopi", recallReducer).message]: 1, [transcript]: 1 }
					: { [transcript]: 1 },
			);
			expect(warn.mock.calls.filter(([message]) => message === "Mnemopi: lifecycle hook failed")).toEqual([]);
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}
});

describe("Hindsight full-session retain on a real partial open: failures, a queued retain and a reset", () => {
	/** The warning a failed retain logs, by who asked for it, as on a manager that holds every entry. */
	const FAILED = { auto: "Hindsight: auto-retain failed", forced: "Hindsight: forced retain failed" } as const;

	/** Whether `calls`, a `logger.warn` spy's, logged `message` with an error that names `cause`. */
	function loggedFailure(calls: readonly (readonly unknown[])[], message: string, cause: string): boolean {
		return calls.some(([logged, detail]) => {
			if (logged !== message || !isRecord(detail)) return false;
			return typeof detail.error === "string" && detail.error.includes(cause);
		});
	}

	for (const consumer of ["auto", "forced"] as const) {
		for (const failure of ["read", "send"] as const) {
			it(`a ${consumer} retain whose ${failure} of the whole transcript fails is logged, moves neither cache nor position, and a later retain sends the full open's transcript`, async () => {
				const data = await fixture("hindsight-full-session");
				const store = await newStore({ kind: "file" });
				const { partial, full } = await pair(data, store);
				const actual = hindsightReader("hindsight-full-session", partial, data);
				const reference = hindsightReader("hindsight-full-session", full, data);
				const run = consumer === "forced" ? actual.force : actual.retain;
				const runReference = consumer === "forced" ? reference.force : reference.retain;
				const cause = failure === "read" ? "whole transcript temporarily unavailable" : "HTTP 503";
				const before = actual.state.conversationTracking();
				const stored = await store.storage.readText(store.target);
				const warn = vi.spyOn(logger, "warn");
				const load = vi.spyOn(partial, "loadHistory");
				const chunks = vi.spyOn(store.storage, "readChunks");
				if (failure === "read") {
					chunks.mockImplementationOnce(() => {
						throw new Error(cause);
					});
				} else {
					actual.bank.next("status:503");
				}
				await run();
				expect(actual.position()).toBe(2);
				expect(actual.transcripts()).toEqual([]);
				expect(actual.state.conversationTracking()).toEqual(before);
				expect(loggedFailure(warn.mock.calls, FAILED[consumer], cause)).toBe(true);
				expect(await store.storage.readText(store.target)).toBe(stored);
				// The next retain reads the whole transcript again and sends what a full open sends.
				await runReference();
				await run();
				expect(actual.transcripts()).toEqual(reference.transcripts());
				expect(actual.transcripts()[0]).toContain("question 1:");
				expect(actual.position()).toBe(5);
				expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(2);
				// The retain after it extends that cache and reads no stored byte before the cut.
				chunks.mockClear();
				const ranges = vi.spyOn(store.storage, "readBytesRange");
				for (const number of [6, 7]) {
					turn(partial, number);
					turn(full, number);
				}
				await runReference();
				await run();
				expect(actual.transcripts()).toEqual(reference.transcripts());
				expect(actual.transcripts()[1]).toContain("answer 7");
				expect(actual.position()).toBe(7);
				expect(chunks).not.toHaveBeenCalled();
				expect(ranges).not.toHaveBeenCalled();
				expect(load).not.toHaveBeenCalled();
				expect(partial.isHistoryLoaded()).toBe(false);
			});
		}
	}

	// The first retain fails where it is held; a turn end and a `/memory enqueue` queued behind it coalesce into one
	// forced retain.
	for (const [consumer, held] of [
		["auto", "read"],
		["forced", "send"],
	] as const) {
		it(`a ${consumer} retain whose held ${held} fails lets the retain queued behind it run, and every waiter settles`, async () => {
			const data = await fixture("hindsight-full-session");
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const actual = hindsightReader("hindsight-full-session", partial, data);
			const reference = hindsightReader("hindsight-full-session", full, data);
			await reference.force();
			const cause = `held ${held} failed`;
			const arrived = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const readChunks = store.storage.readChunks!;
			let holdRead = held === "read";
			const chunks = vi.spyOn(store.storage, "readChunks");
			chunks.mockImplementation((path: string, ...rest: unknown[]) =>
				(async function* () {
					if (holdRead) {
						holdRead = false;
						arrived.resolve();
						await release.promise;
						throw new Error(cause);
					}
					yield* Reflect.apply(readChunks, store.storage, [path, ...rest]);
				})(),
			);
			const bank = actual.bank;
			if (held === "send") {
				bank.onRequest = async () => {
					bank.onRequest = undefined;
					arrived.resolve();
					await release.promise;
					throw new Error(cause);
				};
			}
			const warn = vi.spyOn(logger, "warn");
			const load = vi.spyOn(partial, "loadHistory");
			const first = consumer === "forced" ? actual.force() : actual.retain();
			const waiters = [first];
			try {
				const reached = await Promise.race([arrived.promise.then(() => "held"), first.then(() => "settled")]);
				expect(reached).toBe("held");
				waiters.push(actual.retain(), actual.force());
			} finally {
				release.resolve();
			}
			const settled = await Promise.allSettled(waiters);
			expect(settled.map(result => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
			expect(loggedFailure(warn.mock.calls, FAILED[consumer], cause)).toBe(true);
			// The coalesced forced retain read the whole transcript again and sent what a full open sends.
			expect(actual.transcripts()).toEqual(reference.transcripts());
			expect(actual.position()).toBe(5);
			expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(2);
			expect(load).not.toHaveBeenCalled();
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}

	for (const [consumer, held] of [
		["forced", "send"],
		["auto", "read"],
	] as const) {
		it(`a conversation reset during a ${consumer} retain's held ${held} keeps the tracking it set, and the next retain reads the whole transcript again`, async () => {
			const data = await fixture("hindsight-full-session");
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const actual = hindsightReader("hindsight-full-session", partial, data);
			const reference = hindsightReader("hindsight-full-session", full, data);
			await reference.retain();
			const arrived = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const readChunks = store.storage.readChunks!;
			let holdRead = held === "read";
			const chunks = vi.spyOn(store.storage, "readChunks");
			chunks.mockImplementation((path: string, ...rest: unknown[]) =>
				(async function* () {
					if (holdRead) {
						holdRead = false;
						arrived.resolve();
						await release.promise;
					}
					yield* Reflect.apply(readChunks, store.storage, [path, ...rest]);
				})(),
			);
			const bank = actual.bank;
			if (held === "send") {
				bank.onRequest = async () => {
					bank.onRequest = undefined;
					arrived.resolve();
					await release.promise;
				};
			}
			const load = vi.spyOn(partial, "loadHistory");
			const first = consumer === "forced" ? actual.force() : actual.retain();
			let reset: HindsightConversationTracking | undefined;
			try {
				const reached = await Promise.race([arrived.promise.then(() => "held"), first.then(() => "settled")]);
				expect(reached).toBe("held");
				// The same session's conversation starts again: its session id, and so its document id, stay.
				actual.state.resetConversationTracking();
				reset = actual.state.conversationTracking();
			} finally {
				release.resolve();
			}
			await first;
			expect(actual.state.conversationTracking()).toEqual(reset);
			// A send under way goes out as it was built; a read the reset overtook sends nothing.
			const documents = bank.requests.map(request => request.documentId);
			expect(documents).toEqual(held === "send" ? [actual.state.sessionId] : []);
			expect(actual.transcripts()).toEqual(held === "send" ? reference.transcripts() : []);
			// No turn is retained now: the next turn end is due at once, and reads the whole transcript again.
			await actual.retain();
			expect(actual.transcripts().at(-1)).toBe(reference.transcripts()[0]);
			expect(actual.position()).toBe(5);
			expect(chunks.mock.calls.filter(([, from, view]) => from === 0 && view === "stored")).toHaveLength(2);
			expect(load).not.toHaveBeenCalled();
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}

	it("tracking a failed session switch puts back during an auto retain's held read stays as put back, and its cache still serves the next retain", async () => {
		const data = await fixture("hindsight-full-session");
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const actual = hindsightReader("hindsight-full-session", partial, data);
		const reference = hindsightReader("hindsight-full-session", full, data);
		await reference.retain();
		await actual.retain();
		// What a session switch takes before it resets the tracking, and puts back when it fails.
		const restored = actual.state.conversationTracking();
		actual.state.resetConversationTracking();
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const readChunks = store.storage.readChunks!;
		let holdRead = true;
		const chunks = vi.spyOn(store.storage, "readChunks");
		chunks.mockImplementation((path: string, ...rest: unknown[]) =>
			(async function* () {
				if (holdRead) {
					holdRead = false;
					arrived.resolve();
					await release.promise;
				}
				yield* Reflect.apply(readChunks, store.storage, [path, ...rest]);
			})(),
		);
		// With no turn retained after the reset, this retain reads the whole transcript again.
		const second = actual.retain();
		try {
			const reached = await Promise.race([arrived.promise.then(() => "held"), second.then(() => "settled")]);
			expect(reached).toBe("held");
			actual.state.restoreConversationTracking(restored);
		} finally {
			release.resolve();
		}
		await second;
		expect(actual.state.conversationTracking()).toEqual(restored);
		expect(actual.transcripts()).toEqual(reference.transcripts());
		// The put-back cache covers turns 1 to 5: the next due retain extends it and reads no stored byte.
		chunks.mockClear();
		const ranges = vi.spyOn(store.storage, "readBytesRange");
		const load = vi.spyOn(partial, "loadHistory");
		for (const number of [6, 7]) {
			turn(partial, number);
			turn(full, number);
		}
		await reference.retain();
		await actual.retain();
		expect(actual.transcripts()).toEqual(reference.transcripts());
		expect(actual.transcripts()[1]).toContain("answer 7");
		expect(actual.position()).toBe(7);
		expect(chunks).not.toHaveBeenCalled();
		expect(ranges).not.toHaveBeenCalled();
		expect(load).not.toHaveBeenCalled();
		expect(partial.isHistoryLoaded()).toBe(false);
	});
});

describe("SDK memory readers and range admission", () => {
	for (const engine of ["hindsight-last-turn", "mnemopi"] as const) {
		it(`${engine} answers a turn's recall whose stream read fails as the full open does, and sends the full open's first request`, async () => {
			const data = await fixture(engine);
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			// Both opens read one Mnemopi store, one after the other: the same recall scope and the same memory.
			const memoryDir = directory();
			if (engine === "mnemopi") mnemopi(full, memoryDir).state.rememberScoped(MEMORY);
			const hindsightRecall = vi
				.spyOn(HindsightApi.prototype, "recall")
				.mockResolvedValue({ results: [{ id: "m", text: MEMORY }] } as never);
			const mnemopiRecall = vi.spyOn(MnemopiSessionState.prototype, "collectScopedRecallResults");
			const queries = () => [
				...hindsightRecall.mock.calls.map(([, query]) => query),
				...mnemopiRecall.mock.calls.map(([query]) => query),
			];
			const agentStartRecalls = vi.spyOn(MnemopiSessionState.prototype, "maybeRecallOnAgentStart");
			const firstRequest = async (manager: SessionManager) => {
				const opened = await openAgentSession(store.target, data.dir.path(), store.storage, {
					sessionManager: manager,
					settings: Settings.isolated({
						...settingsFor(engine),
						"compaction.enabled": false,
						"retry.enabled": false,
						"hindsight.autoRetain": false,
						"hindsight.mentalModelsEnabled": false,
						"hindsight.mentalModelAutoSeed": false,
						"mnemopi.autoRetain": false,
						"mnemopi.scoping": "global",
						"mnemopi.dbPath": memoryDir.join("memory.db"),
						"mnemopi.noEmbeddings": true,
						"mnemopi.llmMode": "none",
					}),
				});
				try {
					await opened.session.prompt(PROMPT);
					await opened.session.waitForIdle();
					// Mnemopi's first-turn recall here runs from its `agent_start` listener, beside the turn: it settles
					// before the session closes.
					await Promise.all(agentStartRecalls.mock.results.map(result => result.value));
					expect(opened.requests).toHaveLength(1);
					const [request] = opened.requests;
					const state = opened.session.getHindsightSessionState() ?? opened.session.getMnemopiSessionState();
					return {
						// The session's disposal drops its entries, so whether it read them all is taken here.
						historyLoaded: manager.isHistoryLoaded(),
						answer: {
							recall: state?.lastRecallSnippet,
							request: {
								system: withoutCacheControl(request!.system),
								tools: withoutCacheControl(request!.tools),
								messages: withoutCacheControl(request!.messages),
							},
						},
					};
				} finally {
					await opened.close();
				}
			};
			const { answer: expected } = await firstRequest(full);
			const expectedQueries = queries();
			expect(expectedQueries).toHaveLength(1);
			expect(expected.recall).toContain(MEMORY);
			// Mnemopi's `agent_start` recall lands after the first request, in a full open as in a partial one.
			if (engine !== "mnemopi") expect(`${expected.request.system}${expected.request.messages}`).toContain(MEMORY);
			hindsightRecall.mockClear();
			mnemopiRecall.mockClear();
			agentStartRecalls.mockClear();
			aroundStreams(store.storage, () => ({
				[Symbol.asyncIterator]: () => ({
					next: () => Promise.reject(new Error("SDK recall body temporarily absent")),
				}),
			}));
			const fallbacks = { ...SessionManager.historyFallbacks };
			const actual = await firstRequest(partial);
			expect(actual.answer).toEqual(expected);
			expect(queries()).toEqual(expectedQueries);
			expect(fallbacksSince(fallbacks)).toEqual({
				[firstTurnRecallPastBound(RECALL_BACKEND[engine], memoryTranscriptReducer).message]: 1,
			});
			// Hindsight's recall, which the turn waits for, loads the older entries; Mnemopi's `agent_start` recall, which
			// goes on beside the turn, reads them into its own snapshot.
			expect(actual.historyLoaded).toBe(engine !== "mnemopi");
		}, 120_000);
	}

	it("admits the same custom-backend consumer only after it supplies the exact-range capability", async () => {
		const data = await fixture("mnemopi");
		const store = await newStore({ kind: "file" });
		await installMemoryTranscript(store, data.bytes);
		const readBytesRange = store.storage.readBytesRange;
		Object.defineProperty(store.storage, "readBytesRange", { value: undefined, configurable: true, writable: true });
		const run = async () => {
			const manager = await SessionManager.open(store.target, undefined, store.storage, {
				suppressBreadcrumb: true,
			});
			try {
				const state = await reader("mnemopi", manager, data);
				await state.recall(PROMPT);
				return { full: manager.isHistoryLoaded(), queries: state.queries() };
			} finally {
				await manager.close();
			}
		};
		const oldBackend = await run();
		expect(oldBackend.full).toBe(true);
		expect(oldBackend.queries.join("\n")).toContain("question 4:");
		Object.defineProperty(store.storage, "readBytesRange", {
			value: readBytesRange,
			configurable: true,
			writable: true,
		});
		const capableBackend = await run();
		expect(capableBackend.full).toBe(false);
		expect(capableBackend.queries).toEqual(oldBackend.queries);
		const full = await openFullReference(data.file, data.dir.path(), await Bun.file(data.file).text());
		cleanup.push(() => full.close());
		const reference = await reader("mnemopi", full, data);
		await reference.recall(PROMPT);
		expect(oldBackend.queries).toEqual(reference.queries());
		expect(capableBackend.queries).toEqual(reference.queries());
	});

	it("refuses version 3 by version alone and opens the complete transcript for the new reader", async () => {
		await initSettings("mnemopi");
		loadSessionReducers();
		registerSessionReducer({ ...memoryTranscriptReducer, version: 3 }, { settings: memoryTranscriptSettings });
		let data: Fixture;
		try {
			data = await fixture("mnemopi");
		} finally {
			registerSessionReducer(memoryTranscriptReducer, { settings: memoryTranscriptSettings });
		}
		const opened = await SessionManager.open(data.file, data.dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanup.push(() => opened.close());
		await opened.admitHistory();
		expect(opened.isHistoryLoaded()).toBe(true);
		const query = { recallTurns: 3 };
		const { all, tail, tailPath } = recordTail(opened, data.compaction.id);
		expect(() =>
			readSessionReducer(
				memoryTranscriptReducer,
				tail,
				tailPath,
				Date.now(),
				query,
				opened.getSessionId(),
				entriesReader(all),
			),
		).toThrow(SessionHistoryNotLoadedError);
		const expected = fullReadSessionReducer(
			memoryTranscriptReducer,
			opened.getEntries(),
			opened.getBranch(),
			Date.now(),
			query,
		);
		expect((await readMemoryTranscript(opened, query, undefined, "caller")).recallMessages).toEqual(
			expected.recallMessages,
		);
	});

	it("refuses an older memory-transcript record at the SDK's own start, so a resumed role's first memory read answers as a full open", async () => {
		// Without this refusal, a role resuming an older record would answer from a state it cannot read.
		await initSettings("mnemopi");
		loadSessionReducers();
		registerSessionReducer({ ...memoryTranscriptReducer, version: 3 }, { settings: memoryTranscriptSettings });
		let data: Fixture;
		try {
			data = await fixture("mnemopi");
		} finally {
			registerSessionReducer(memoryTranscriptReducer, { settings: memoryTranscriptSettings });
		}
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const opened = await openAgentSession(store.target, data.dir.path(), store.storage, { sessionManager: partial });
		cleanup.push(() => opened.close());
		expect(partial.isHistoryLoaded()).toBe(true);
		const warn = vi.spyOn(logger, "warn");
		const query = { recallTurns: 3 };
		const expected = fullReadSessionReducer(
			memoryTranscriptReducer,
			full.getEntries(),
			full.getBranch(),
			Date.now(),
			query,
		);
		expect((await readMemoryTranscript(partial, query, undefined, "caller")).recallMessages).toEqual(
			expected.recallMessages,
		);
		expect(defectCount(warn.mock.calls)).toBe(0);
	});

	it("keeps the record of a session whose stored lines pass the range limit, and recalls across them by one stream in windows of at most that limit", async () => {
		resetSettingsForTest();
		await Settings.init({
			agentDir: directory().path(),
			inMemory: true,
			overrides: { ...settingsFor("mnemopi"), "mnemopi.recallContextTurns": 24 },
		});
		const dir = directory();
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
		let cut = "";
		// Persistence shortens any one string past 500,000 characters (`MAX_PERSIST_CHARS`, session-persistence.ts), so
		// each turn's 800,000 characters go in two text blocks that the writer stores whole.
		for (let number = 1; number <= 24; number++) {
			cut = manager.appendMessage({
				role: "user",
				content: [
					{ type: "text", text: `oversized window turn ${number}: ${"x".repeat(400_000)}` },
					{ type: "text", text: "x".repeat(400_000) },
				],
				timestamp: Date.now(),
			});
			manager.appendMessage(assistantMessage([{ type: "text", text: `answer ${number}` }], "stop"));
		}
		const compactionId = manager.appendCompaction("large-window summary", undefined, cut, 100);
		await manager.flush();
		const compaction = manager.getEntry(compactionId);
		const file = manager.getSessionFile();
		if (compaction?.type !== "compaction" || !file) throw new Error("Expected the generated session");
		expect(storage.statSync(file).size).toBeGreaterThan(MEMORY_TRANSCRIPT_RANGE_LIMIT);
		// The record names the recall window's first user turn by position, never its body.
		expect(compaction.resume).toBeDefined();
		await manager.close();
		const opened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		cleanup.push(() => opened.close());
		expect(opened.isHistoryLoaded()).toBe(false);
		const chunks = vi.spyOn(storage, "readChunks");
		const streams = { ...SessionManager.reducerStreams };
		const recalled = (
			await readMemoryTranscript(opened, { recallTurns: 24 }, undefined, "caller")
		).recallMessages!.map(message => message.content.split(":")[0]);
		expect(recalled).toEqual(
			Array.from({ length: 24 }, (_, index) => [`oversized window turn ${index + 1}`, `answer ${index + 1}`]).flat(),
		);
		const streamed = streamsSince(streams);
		// The stretch from turn 1 to the cut passes the limit: no single read of it, two windows or more.
		expect(streamed).toMatchObject({ reads: 1, mismatches: 0 });
		expect(streamed.bytes).toBeGreaterThan(MEMORY_TRANSCRIPT_RANGE_LIMIT);
		expect(streamed.windows).toBeGreaterThanOrEqual(2);
		expect(wholeReads(chunks.mock.calls)).toBe(0);
		expect(opened.isHistoryLoaded()).toBe(false);
	}, 120_000);
});

describe("streamed memory reads after a real partial open", () => {
	const SCOPE = retainScope();
	const OPTIONS: AppendExtractOptions = { cwd: "/work", excludePatterns: [], editMode: "replace" as never };

	async function useSettings(mode: "append" | "last-turn", overlapTurns: number, recallContextTurns: number) {
		resetSettingsForTest();
		await Settings.init({
			agentDir: directory().path(),
			inMemory: true,
			overrides: {
				"memory.backend": "hindsight",
				"hindsight.retainMode": mode,
				"hindsight.retainEveryNTurns": 1,
				"hindsight.retainOverlapTurns": overlapTurns,
				"hindsight.recallContextTurns": recallContextTurns,
			},
		});
	}

	/**
	 * A session on file storage, behind 1.6 MB of padding no window reads, that `write` writes: it calls `compact` with
	 * the entry the compaction keeps from. The stored bytes and the compaction, whose record a partial open reads.
	 */
	async function storedSession(
		write: (manager: SessionManager, compact: (keptId: string) => Promise<void>) => Promise<void>,
	): Promise<Pick<Fixture, "dir" | "file" | "bytes" | "compaction">> {
		const dir = directory();
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		manager.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read", "write"] });
		manager.appendModelChange("anthropic/claude-sonnet-4-6");
		// On disk first, so a patch is appended as a record of its own rather than folded into its target's line.
		await manager.ensureOnDisk();
		for (let index = 0; index < 4; index++)
			manager.appendCustomEntry("test.memory-window-padding", { value: "x".repeat(400_000) });
		let compactionId = "";
		await write(manager, async kept => {
			await manager.flush();
			compactionId = manager.appendCompaction("summary", undefined, kept, 100);
			await manager.flush();
		});
		await manager.flush();
		const file = manager.getSessionFile();
		const compaction = manager.getEntry(compactionId);
		if (compaction?.type !== "compaction" || !compaction.resume || !file) {
			throw new Error("Expected a stored compaction with its record");
		}
		const bytes = await Bun.file(file).bytes();
		await manager.close();
		return { dir, file, bytes, compaction: JSON.parse(JSON.stringify(compaction)) as CompactionEntry };
	}

	const user = (manager: SessionManager, text: string) =>
		manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	const reply = (manager: SessionManager, text: string) =>
		manager.appendMessage(assistantMessage([{ type: "text", text }], "stop"));
	/** A reply that calls `write` on `path` under the call id `id`. */
	const call = (manager: SessionManager, id: string, path: string) =>
		manager.appendMessage(
			assistantMessage([{ type: "toolCall", id, name: "write", arguments: { path } }], "toolUse"),
		);
	/** The result of the `write` call `id`: it wrote `resolvedPath`. */
	const result = (manager: SessionManager, id: string, resolvedPath: string) =>
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "write",
			content: [{ type: "text", text: "written" }],
			details: { resolvedPath },
			isError: false,
			timestamp: Date.now(),
		});
	/** An append claim of the scope's document, its window ending at `last`, with `files` as its entities. */
	const claim = (manager: SessionManager, last: string, operation: string, files: string[]) =>
		persistAppendClaim(manager, {
			version: 1,
			scopeCodes: toCodes(SCOPE),
			lastEntryCodes: toCodes(last),
			documentCodes: toCodes(appendDocumentId(manager.getSessionId(), SCOPE)),
			operationCodes: toCodes(operation),
			replace: false,
			parts: [`the window of ${operation}`],
			sourceTime: Date.now(),
			sessionIdCodes: toCodes(manager.getSessionId()),
			metadata: {},
			entities: files.map(file => ({ text: file, type: "file" })),
		});
	/**
	 * The marker of `operation`'s claim, with the document's entity union through `union[1]` claims where given, and the
	 * operations `open` names as not yet final.
	 */
	const marker = (
		manager: SessionManager,
		last: string,
		operation: string,
		settled: { refused?: boolean; union?: [files: string[], claims: number]; open?: string[] },
	) =>
		persistAppendMarker(manager, {
			version: 1,
			scopeCodes: toCodes(SCOPE),
			lastEntryCodes: toCodes(last),
			documentCodes: toCodes(appendDocumentId(manager.getSessionId(), SCOPE)),
			lastOperationCodes: toCodes(operation),
			openOperationCodes: (settled.open ?? []).map(toCodes),
			replaceNext: false,
			refused: settled.refused ?? false,
			...(settled.union && {
				entities: settled.union[0].map(file => ({ text: file, type: "file" })),
				entityClaims: settled.union[1],
			}),
		});
	/** The ids each stream a memory-transcript read takes starts at, from now on. */
	const streamStarts = (): string[] => {
		const read = memoryTranscriptReducer.read;
		const starts: string[] = [];
		vi.spyOn(memoryTranscriptReducer, "read").mockImplementation((state, now, query, history, stream) =>
			read.call(
				memoryTranscriptReducer,
				state,
				now,
				query,
				history,
				stream &&
					(request => {
						starts.push(request.firstId);
						return stream(request);
					}),
			),
		);
		return starts;
	};

	it("streams an append window from the scope's position in windows, joining each call with its newest result, as a full open does", async () => {
		await useSettings("append", 0, 1);
		const data = await storedSession(async (manager, compact) => {
			user(manager, "question 1");
			const position = reply(manager, "answer 1");
			claim(manager, position, "op-1", []);
			marker(manager, position, "op-1", { union: [[], 1] });
			call(manager, "c-1", "/work/a.ts");
			// Its result lies windows after the call.
			for (let n = 0; n < 12; n++) reply(manager, `filler ${n} ${"f".repeat(1_000)}`);
			result(manager, "c-1", "/work/out-a.ts");
			call(manager, "c-2", "/work/b.ts");
			result(manager, "c-2", "/work/out-b1.ts");
			const patched = reply(manager, "reply before its patch");
			call(manager, "c-3", "/work/c.ts");
			const pruned = result(manager, "c-3", "/work/out-c.ts");
			await manager.patchEntries([
				{ entryId: patched, message: { content: [{ type: "text", text: "patched reply" }] } },
			]);
			manager.appendCustomEntry("tool_result_prune", {
				results: [{ entryId: pruned, notice: "pruned in the window", prunedAt: Date.now() }],
			});
			// Another branch inside the range: the reader is file-scoped, so a full read's window holds it too.
			const main = manager.getLeafId()!;
			manager.branch(patched);
			reply(manager, "a reply on another branch");
			manager.branch(main);
			// The call id again: a full read joins both calls with this, its newest result.
			call(manager, "c-2", "/work/b2.ts");
			result(manager, "c-2", "/work/out-b2.ts");
			// A call before the cut whose result lies in the tail.
			call(manager, "c-tail", "/work/t.ts");
			await compact(user(manager, "question 2"));
			result(manager, "c-tail", "/work/out-t.ts");
			reply(manager, "answer 2");
		});
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const query = { scope: SCOPE, append: { everyNTurns: 1, options: OPTIONS } };
		const now = Date.now();
		const expected = fullReadSessionReducer(memoryTranscriptReducer, full.getEntries(), full.getBranch(), now, query);
		const actions = expected.appendWindow!.flatMap(record =>
			record.messages.filter(message => message.role === "action").map(message => message.content),
		);
		expect(actions).toEqual([
			"write out-a.ts",
			"write out-b2.ts",
			"write out-c.ts",
			"write out-b2.ts",
			"write out-t.ts",
		]);
		expect(JSON.stringify(expected.appendWindow)).toContain("patched reply");
		expect(JSON.stringify(expected.appendWindow)).toContain("a reply on another branch");
		const chunks = vi.spyOn(store.storage, "readChunks");
		const warn = vi.spyOn(logger, "warn");
		const streams = { ...SessionManager.reducerStreams };
		// Windows of 4 KiB, so the stretch since the position takes several.
		const answer = await partial.readReducerWindow(
			memoryTranscriptReducer,
			query,
			(state, asked) => ({ ...memoryTranscriptWindow(state, asked), byteLimit: 4096 }),
			now,
		);
		const streamed = streamsSince(streams);
		expect(answer.appendWindow).toEqual(expected.appendWindow);
		expect(streamed).toMatchObject({ reads: 1, mismatches: 0 });
		expect(streamed.windows).toBeGreaterThan(3);
		expect(wholeReads(chunks.mock.calls)).toBe(0);
		expect(defectCount(warn.mock.calls)).toBe(0);
		expect(partial.isHistoryLoaded()).toBe(false);
		// A stream that does not give the entries the record names (one short here) is refused with the typed error.
		const stored = await SessionManager.open(data.file, data.dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanup.push(() => stored.close());
		await stored.loadHistory();
		const { all, tail, tailPath } = recordTail(stored, data.compaction.id);
		const stream = entriesStreamReader(all);
		expect(
			readSessionReducer(memoryTranscriptReducer, tail, tailPath, now, query, full.getSessionId(), undefined, stream)
				.appendWindow,
		).toEqual(expected.appendWindow);
		expect(() =>
			readSessionReducer(
				memoryTranscriptReducer,
				tail,
				tailPath,
				now,
				query,
				full.getSessionId(),
				undefined,
				request => stream(request).slice(1),
			),
		).toThrow(SessionHistoryNotLoadedError);
	});

	it("streams a window that starts before the scope's position from that window's own first user turn", async () => {
		await useSettings("last-turn", 1, 3);
		const questions: string[] = [];
		const data = await storedSession(async (manager, compact) => {
			for (let n = 1; n <= 4; n++) {
				questions.push(user(manager, `question ${n}`));
				const answer = reply(manager, `answer ${n}`);
				if (n === 4) persistRetainedThrough(manager, SCOPE, answer, Date.now());
			}
			await compact(user(manager, "question 5"));
			reply(manager, "answer 5");
		});
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const retain = { everyNTurns: 1, overlapTurns: 1 };
		const queries = [
			// The position is answer 4: its overlap turn is question 4, before it.
			{ scope: SCOPE, retain },
			// A forced retain's 2 turns: question 5 after the cut, and question 4.
			{ scope: SCOPE, retain: { ...retain, forced: true } },
			// A recall of 3 turns, and the first retain of a scope with no position, read back to question 3.
			{ recallTurns: 3 },
			{ scope: "another-bank", retain },
		];
		const starts = streamStarts();
		const fallbacks = { ...SessionManager.historyFallbacks };
		for (const query of queries) {
			const expected = fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				Date.now(),
				query,
			);
			const answer = await readMemoryTranscript(partial, query, undefined, "caller");
			expect([answer.retainWindow, answer.recallMessages]).toEqual([expected.retainWindow, expected.recallMessages]);
		}
		expect(starts).toEqual([questions[3], questions[3], questions[2], questions[2]]);
		expect(fallbacksSince(fallbacks)).toEqual({});
		expect(partial.isHistoryLoaded()).toBe(false);
	});

	/** Three turns before the cut and one after, which a recall of 3 turns reads from the first on. */
	async function recallSession() {
		await useSettings("last-turn", 0, 3);
		return storedSession(async (manager, compact) => {
			user(manager, "original-text-one");
			reply(manager, "answer-one");
			user(manager, "original-text-two");
			reply(manager, "answer-two");
			await compact(user(manager, "original-text-three"));
			reply(manager, "answer-three");
		});
	}
	const recalled = async (manager: SessionManager, turns = 3) =>
		(await readMemoryTranscript(manager, { recallTurns: turns }, undefined, "caller")).recallMessages!.map(
			message => message.content,
		);

	// What another writer can leave in the stored lines a partial open streams: lines of the same lengths with other
	// bytes, or two lines of one length in each other's place. The stream refuses them as a disagreement, which a
	// whole read of the file as it is now answers, and reports.
	const REWRITES = {
		"one line's bytes changed, its length kept": (text: string) =>
			text.replace("original-text-one", "rewritten-text-01"),
		"two lines of one length traded places": (text: string) => {
			const lines = text.split("\n");
			const one = lines.findIndex(line => line.includes('"answer-one"'));
			const two = lines.findIndex(line => line.includes('"answer-two"'));
			expect(Buffer.byteLength(lines[one]!)).toBe(Buffer.byteLength(lines[two]!));
			[lines[one], lines[two]] = [lines[two]!, lines[one]!];
			return lines.join("\n");
		},
	};
	for (const [shape, rewrite] of Object.entries(REWRITES)) {
		it(`refuses a stream after the open where ${shape}`, async () => {
			const data = await recallSession();
			const store = await newStore({ kind: "file" });
			const { partial } = await pair(data, store);
			const text = rewrite(await Bun.file(store.target).text());
			expect(Buffer.byteLength(text)).toBe(data.bytes.byteLength);
			await Bun.write(store.target, text);
			const now = await openFullReference(data.file, data.dir.path(), text);
			cleanup.push(() => now.close());
			const warn = vi.spyOn(logger, "warn");
			const streams = { ...SessionManager.reducerStreams };
			expect(await recalled(partial)).toEqual(await recalled(now));
			expect(streamsSince(streams)).toMatchObject({ reads: 1, mismatches: 1 });
			expect(defectCount(warn.mock.calls)).toBe(1);
		});
	}

	it("refuses a stream across a whole rewrite by a clone that shares the session's journal", async () => {
		const data = await recallSession();
		const store = await newStore({ kind: "file" });
		const { partial } = await pair(data, store);
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = false;
		aroundStreams(store.storage, async function* (stored) {
			if (!held) {
				held = true;
				arrived.resolve();
				await release.promise;
			}
			yield* stored;
		});
		const pending = recalled(partial);
		await arrived.promise;
		const clone = partial.cloneCurrentSession();
		cleanup.push(() => clone.close());
		await clone.loadHistory();
		await clone.rewriteEntries();
		release.resolve();
		await expect(pending).rejects.toThrow(SessionHistoryNotLoadedError);
	});

	it("accepts a stream after the session grew by appends past the cut", async () => {
		const data = await recallSession();
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		for (const manager of [partial, full]) {
			user(manager, "original-text-four");
			reply(manager, "answer-four");
		}
		await partial.flush();
		const chunks = vi.spyOn(store.storage, "readChunks");
		const streams = { ...SessionManager.reducerStreams };
		expect(await recalled(partial, 4)).toEqual(await recalled(full, 4));
		expect(await recalled(partial, 4)).toContain("original-text-one");
		expect(streamsSince(streams)).toMatchObject({ mismatches: 0 });
		expect(wholeReads(chunks.mock.calls)).toBe(0);
		expect(partial.isHistoryLoaded()).toBe(false);
	});

	it("streams to the open's cut after this process writes a compaction past it", async () => {
		const data = await recallSession();
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const four = { partial: user(partial, "original-text-four"), full: user(full, "original-text-four") };
		for (const manager of [partial, full]) reply(manager, "answer-four");
		await partial.flush();
		await full.flush();
		// As a threshold compaction in this process does: it keeps from an entry the manager holds, past the open's cut.
		const compaction = partial.appendCompaction("summary before four", undefined, four.partial, 100);
		full.appendCompaction("summary before four", undefined, four.full, 100);
		await partial.flush();
		await full.flush();
		const written = partial.getEntry(compaction);
		expect(written?.type === "compaction" ? written.resume?.cutEntryId : undefined).toBe(four.partial);
		const chunks = vi.spyOn(store.storage, "readChunks");
		const warn = vi.spyOn(logger, "warn");
		const streams = { ...SessionManager.reducerStreams };
		const answer = await recalled(partial);
		expect(answer).toEqual(await recalled(full));
		expect(answer).toContain("original-text-two");
		expect(streamsSince(streams)).toMatchObject({ reads: 1, mismatches: 0 });
		expect(wholeReads(chunks.mock.calls)).toBe(0);
		expect(defectCount(warn.mock.calls)).toBe(0);
		expect(partial.isHistoryLoaded()).toBe(false);
	});

	it("seals each stream start's proof of the stored lines to the cut, and extends it on the next record to the proof made from every line", async () => {
		await useSettings("last-turn", 0, 3);
		const dir = directory();
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanup.push(() => manager.close());
		await manager.ensureOnDisk();
		for (let turn = 1; turn <= 2; turn++) {
			user(manager, `question ${turn}`);
			reply(manager, `answer ${turn}`);
		}
		await manager.flush();
		const first = manager.appendCompaction("summary 1", undefined, user(manager, "question 3"), 100);
		reply(manager, "answer 3");
		user(manager, "question 4");
		reply(manager, "answer 4");
		await manager.flush();
		// The second record folds on the first's state.
		const { value: second, onRecord } = memoryTranscriptBoundsOnRecord(() =>
			manager.appendCompaction("summary 2", undefined, user(manager, "question 5"), 100),
		);
		expect(onRecord).toEqual([true]);
		await manager.flush();
		const bytes = await Bun.file(manager.getSessionFile()!).bytes();
		/** The proof of the stored lines from byte `from` to byte `to`, made from every line the file holds. */
		const proofOf = (from: number, to: number): number => {
			let proof = 0;
			for (let start = 0; start < to;) {
				const newline = bytes.indexOf(0x0a, start);
				const end = newline === -1 ? bytes.length : newline + 1;
				if (start >= from) {
					const hash = storedLineHash(hashedStoredLine(start, end - start, bytes.subarray(start, end - 1)))!;
					proof = addStoredLineTerm(proof, storedLineTerm(start, end - start, hash));
				}
				start = end;
			}
			return proof;
		};
		const written = new TextDecoder()
			.decode(bytes)
			.split("\n")
			.filter(line => line.includes('"type":"compaction"'))
			.map(line => JSON.parse(line) as CompactionEntry);
		for (const id of [first, second]) {
			const record = written.find(entry => entry.id === id)!.resume!;
			const state = decodeReducerState(record.reducers, memoryTranscriptReducer.id) as MemoryTranscriptState;
			const proven = Object.values(state.items).filter(item => item.proof !== undefined);
			expect(proven.length).toBeGreaterThan(0);
			for (const item of proven) expect(item.proof).toBe(proofOf(item.line!.start, state.proofEnd!));
			// Where the bound writes it, whether the record was built from every entry or on the previous one: records
			// compare as their stored text, so the two must encode alike.
			const keys = Object.keys(state);
			expect(keys[keys.indexOf("items") + 1]).toBe("proofEnd");
		}
	});

	// One prune record naming every result, or a patch record of its own for each that replaces its text whole.
	for (const mutation of ["pruned", "patched"] as const) {
		it(`holds one stored chunk and one entry with its records at a time while it reads again adjacent ${mutation} results longer than its window`, async () => {
			await useSettings("append", 0, 1);
			const WINDOW = 64 * 1024;
			const RESULT_CHARS = 40_000;
			const RESULTS = 20;
			const data = await storedSession(async (manager, compact) => {
				user(manager, "question 1");
				const position = reply(manager, "answer 1");
				claim(manager, position, "op-1", []);
				marker(manager, position, "op-1", { union: [[], 1] });
				// One reply that calls `write` 20 times, then its results: adjacent stored lines of about 40 KB each.
				manager.appendMessage(
					assistantMessage(
						Array.from({ length: RESULTS }, (_, n) => ({
							type: "toolCall" as const,
							id: `c-${n}`,
							name: "write",
							arguments: { path: `/work/f-${n}.ts` },
						})),
						"toolUse",
					),
				);
				const results = Array.from({ length: RESULTS }, (_, n) =>
					manager.appendMessage({
						role: "toolResult",
						toolCallId: `c-${n}`,
						toolName: "write",
						content: [{ type: "text", text: "r".repeat(RESULT_CHARS) }],
						details: { resolvedPath: `/work/out-${n}.ts` },
						isError: false,
						timestamp: Date.now(),
					}),
				);
				if (mutation === "pruned") {
					manager.appendCustomEntry("tool_result_prune", {
						results: results.map(entryId => ({ entryId, notice: "pruned", prunedAt: Date.now() })),
					});
				} else {
					// Each result elided four times over, the last text winning: four large records name each one.
					for (const text of ["p", "q", "s", "t"]) {
						for (const entryId of results) {
							await manager.patchEntries([
								{ entryId, message: { content: [{ type: "text", text: text.repeat(RESULT_CHARS) }] } },
							]);
						}
					}
				}
				await compact(user(manager, "question 2"));
				reply(manager, "answer 2");
			});
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const query = { scope: SCOPE, append: { everyNTurns: 1, options: OPTIONS } };
			const now = Date.now();
			const expected = fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				now,
				query,
			);
			expect(expected.appendWindow!.flatMap(record => record.files)).toHaveLength(RESULTS);
			SessionManager.reducerStreams.heldBytes = 0;
			const streams = { ...SessionManager.reducerStreams };
			const answer = await partial.readReducerWindow(
				memoryTranscriptReducer,
				query,
				(state, asked) => ({ ...memoryTranscriptWindow(state, asked), byteLimit: WINDOW }),
				now,
			);
			expect(answer.appendWindow).toEqual(expected.appendWindow);
			expect(streamsSince(streams)).toMatchObject({ reads: 1, mismatches: 0 });
			// The results the records name, read again, pass the window many times over; held one chunk and one result with
			// its records at a time, the stream stays within the window, its longest line and that line's records.
			expect(RESULTS * RESULT_CHARS).toBeGreaterThan(10 * WINDOW);
			const records = mutation === "patched" ? RESULT_CHARS + 1_024 : 4_096;
			expect(SessionManager.reducerStreams.heldBytes).toBeLessThanOrEqual(WINDOW + RESULT_CHARS + 1_024 + records);
		});
	}

	it("reads a replace's document text from the claims streamed from the document's first claim, as a full open does", async () => {
		await useSettings("append", 0, 1);
		let first = "";
		const data = await storedSession(async (manager, compact) => {
			user(manager, "question 1");
			const a1 = reply(manager, "answer 1");
			first = claim(manager, a1, "op-1", ["one.ts"]);
			marker(manager, a1, "op-1", { union: [["one.ts"], 1] });
			user(manager, "question 2");
			const a2 = reply(manager, "answer 2");
			claim(manager, a2, "op-2", ["two.ts"]);
			// The bank refused the second window: a replace sends the text of every other claim.
			marker(manager, a2, "op-2", { refused: true, union: [["one.ts"], 2] });
			user(manager, "question 3");
			const a3 = reply(manager, "answer 3");
			claim(manager, a3, "op-3", ["three.ts"]);
			marker(manager, a3, "op-3", { union: [["one.ts", "three.ts"], 3] });
			await compact(user(manager, "question 4"));
			reply(manager, "answer 4");
		});
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const query = { scope: SCOPE, documentId: appendDocumentId(partial.getSessionId(), SCOPE), documentText: true };
		const expected = fullReadSessionReducer(
			memoryTranscriptReducer,
			full.getEntries(),
			full.getBranch(),
			Date.now(),
			query,
		);
		expect(expected.documentText).toBe(["the window of op-1", "the window of op-3"].join("\n\n"));
		const starts = streamStarts();
		const streams = { ...SessionManager.reducerStreams };
		const answer = await readMemoryTranscript(partial, query, undefined, "caller");
		expect([answer.documentText, answer.documentEntities]).toEqual([
			expected.documentText,
			expected.documentEntities,
		]);
		expect(starts).toEqual([first]);
		expect(streamsSince(streams)).toMatchObject({ reads: 1, mismatches: 0 });
		expect(partial.isHistoryLoaded()).toBe(false);
	});

	// A process stopped between the second claim and its marker, then made a third claim, whose union covers the second.
	const ENTITY_CASES: [shape: string, fallback?: string][] = [
		["an open claim a newer union covers"],
		["an open claim a union covers, later refused", MEMORY_ENTITIES_REFUSED],
		["an open claim a union covers, later accepted"],
		["a claim a marker without its union settled", MEMORY_ENTITIES_UNSETTLED],
		["an open claim past the newest union"],
	];
	for (const [shape, fallback] of ENTITY_CASES) {
		it(`sends after a partial open the entities a full open's append sends: ${shape}`, async () => {
			await useSettings("append", 0, 1);
			const data = await storedSession(async (manager, compact) => {
				user(manager, "question 1");
				const a1 = reply(manager, "answer 1");
				claim(manager, a1, "op-1", ["one.ts"]);
				marker(manager, a1, "op-1", { union: [["one.ts"], 1] });
				claim(manager, a1, "op-2", ["two.ts"]);
				claim(manager, a1, "op-3", ["three.ts", "one.ts"]);
				marker(manager, a1, "op-3", { union: [["one.ts", "two.ts", "three.ts"], 3] });
				if (shape === "an open claim a union covers, later refused") marker(manager, a1, "op-2", { refused: true });
				if (shape === "an open claim a union covers, later accepted") marker(manager, a1, "op-2", {});
				if (shape === "a claim a marker without its union settled") {
					claim(manager, a1, "op-4", ["four.ts"]);
					marker(manager, a1, "op-4", {});
				}
				if (shape === "an open claim past the newest union") claim(manager, a1, "op-4", ["four.ts", "two.ts"]);
				await compact(user(manager, "question 2"));
				call(manager, "c-2", "/work/five.ts");
				result(manager, "c-2", "/work/five.ts");
				reply(manager, "answer 2");
			});
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const appending = (manager: SessionManager) => {
				const bank = new FakeBank();
				const omp = new Process(manager, bank, {
					retainMode: "append",
					retainEveryNTurns: 1,
					retainOverlapTurns: 0,
					recallContextTurns: 1,
				});
				omp.state.lastRetainedTurn = 1;
				cleanup.push(() => omp.state.dispose());
				return { retain: () => omp.state.maybeRetainOnAgentEnd(), bank };
			};
			const reference = appending(full);
			await reference.retain();
			const actual = appending(partial);
			const fallbacks = { ...SessionManager.historyFallbacks };
			await actual.retain();
			const sent = (bank: FakeBank) => bank.requests.map(request => request.entities?.map(entity => entity.text));
			expect(sent(reference.bank).length).toBeGreaterThan(0);
			expect(sent(actual.bank)).toEqual(sent(reference.bank));
			expect(fallbacksSince(fallbacks)).toEqual(
				fallback === undefined ? {} : { [pastReducerBound(memoryTranscriptReducer, fallback).message]: 1 },
			);
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}

	/** The byte offset of the stored line of entry `id` in `bytes`, a session file's. */
	const lineStart = (bytes: Uint8Array, id: string): number => {
		const stored = Buffer.from(bytes);
		const at = stored.indexOf(`"id":"${id}"`);
		expect(at).toBeGreaterThan(-1);
		return stored.lastIndexOf(0x0a, at) + 1;
	};

	it("streams the stretch from the scope's position to the cut once in an append operation that reads its window twice and its entities, and sends what a full open sends", async () => {
		await useSettings("append", 0, 1);
		let position = "";
		let cut = "";
		const data = await storedSession(async (manager, compact) => {
			user(manager, "question 1");
			position = reply(manager, "answer 1");
			claim(manager, position, "op-1", ["one.ts"]);
			marker(manager, position, "op-1", { union: [["one.ts"], 1] });
			for (let n = 2; n <= 6; n++) {
				user(manager, `question ${n}`);
				call(manager, `c-${n}`, `/work/file-${n}.ts`);
				result(manager, `c-${n}`, `/work/out-${n}.ts`);
				reply(manager, `answer ${n} ${"r".repeat(2_000)}`);
			}
			cut = user(manager, "question 7");
			await compact(cut);
			call(manager, "c-7", "/work/file-7.ts");
			result(manager, "c-7", "/work/out-7.ts");
			reply(manager, "answer 7");
		});
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		// A running agent's session holds its writer lease from the agent's start (createAgentSession claims it).
		partial.claimForWriting();
		const appending = (manager: SessionManager) => {
			const bank = new FakeBank();
			const omp = new Process(manager, bank, {
				retainMode: "append",
				retainEveryNTurns: 1,
				retainOverlapTurns: 0,
				recallContextTurns: 1,
			});
			omp.state.lastRetainedTurn = 1;
			cleanup.push(() => omp.state.dispose());
			return { retain: () => omp.state.maybeRetainOnAgentEnd(), bank };
		};
		const reference = appending(full);
		await reference.retain();
		const actual = appending(partial);
		const starts = streamStarts();
		const fallbacks = { ...SessionManager.historyFallbacks };
		const streams = { ...SessionManager.reducerStreams };
		await actual.retain();
		const streamed = streamsSince(streams);
		const sent = (bank: FakeBank) =>
			bank.requests.map(request => [
				request.updateMode,
				request.transcript,
				request.entities?.map(entity => entity.text),
			]);
		expect(sent(reference.bank)).toHaveLength(1);
		expect(sent(actual.bank)).toEqual(sent(reference.bank));
		expect(JSON.stringify(sent(actual.bank))).toContain("out-2.ts");
		// The window's read and its read again after the bank's answers both take the stream from the position; the
		// storage gives its stored lines once, and none before the position.
		expect(starts).toEqual([position, position]);
		expect(streamed).toMatchObject({ reads: 1, reuses: 1, mismatches: 0 });
		expect(streamed.bytes).toBe(lineStart(data.bytes, cut) - lineStart(data.bytes, position));
		expect(fallbacksSince(fallbacks)).toEqual({});
		expect(partial.isHistoryLoaded()).toBe(false);
	});

	it("reuses an operation's stream for the same stream kept the same way over the same stored lines, also after appends past the cut", async () => {
		await useSettings("append", 0, 1);
		const data = await storedSession(async (manager, compact) => {
			user(manager, "question 1");
			const position = reply(manager, "answer 1");
			claim(manager, position, "op-1", []);
			marker(manager, position, "op-1", { union: [[], 1] });
			user(manager, "question 2");
			reply(manager, "answer 2");
			call(manager, "c-2", "/work/b.ts");
			result(manager, "c-2", "/work/out-b.ts");
			await compact(user(manager, "question 3"));
			reply(manager, "answer 3");
		});
		const store = await newStore({ kind: "file" });
		const { partial } = await pair(data, store);
		partial.claimForWriting();
		const query = (options: AppendExtractOptions) => ({ scope: SCOPE, append: { everyNTurns: 1, options } });
		/** The window a full open of the session as stored now reads. */
		const expected = async (options: AppendExtractOptions) => {
			await partial.flush();
			const full = await openFullReference(data.file, data.dir.path(), await Bun.file(store.target).text());
			cleanup.push(() => full.close());
			return fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				Date.now(),
				query(options),
			).appendWindow!;
		};
		const streams = { ...SessionManager.reducerStreams };
		const counted = () => {
			const since = streamsSince(streams);
			return { reads: since.reads, reuses: since.reuses, mismatches: since.mismatches };
		};
		const operation = new SessionReducerWindowCache();
		const read = async (options: AppendExtractOptions, cache = operation) =>
			(await readMemoryTranscript(partial, query(options), cache, "caller")).appendWindow;
		let want = await expected(OPTIONS);
		expect(await read(OPTIONS)).toEqual(want);
		expect(counted()).toEqual({ reads: 1, reuses: 0, mismatches: 0 });
		expect(await read(OPTIONS)).toEqual(want);
		expect(counted()).toEqual({ reads: 1, reuses: 1, mismatches: 0 });
		// Appends past the cut leave the stored lines and the stream as they were.
		user(partial, "question 4");
		reply(partial, "answer 4");
		want = await expected(OPTIONS);
		expect(JSON.stringify(want)).toContain("answer 4");
		expect(await read(OPTIONS)).toEqual(want);
		expect(counted()).toEqual({ reads: 1, reuses: 2, mismatches: 0 });
		// The same stream kept under other append options, whose paths are relative to another directory.
		const elsewhere = { ...OPTIONS, cwd: "/" };
		want = await expected(elsewhere);
		expect(want).not.toEqual(await expected(OPTIONS));
		expect(await read(elsewhere)).toEqual(want);
		expect(counted()).toEqual({ reads: 2, reuses: 2, mismatches: 0 });
		// Another operation's.
		expect(await read(elsewhere, new SessionReducerWindowCache())).toEqual(want);
		expect(counted()).toEqual({ reads: 3, reuses: 2, mismatches: 0 });
		// A whole rewrite by a clone that shares the session's journal moves every stored line.
		const clone = partial.cloneCurrentSession();
		cleanup.push(() => clone.close());
		await clone.loadHistory();
		await clone.rewriteEntries();
		want = await expected(elsewhere);
		expect(await read(elsewhere)).toEqual(want);
		expect(counted()).toEqual({ reads: 4, reuses: 2, mismatches: 0 });
	});

	it("reads an operation's stream again for a plan that applies other records to it", async () => {
		const data = await fixture("hindsight-append", "patch-u4");
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		partial.claimForWriting();
		const query = { scope: data.scope, append: { everyNTurns: 2, options: OPTIONS } };
		const now = Date.now();
		const expected = fullReadSessionReducer(memoryTranscriptReducer, full.getEntries(), full.getBranch(), now, query);
		expect(JSON.stringify(expected.appendWindow)).toContain("patched U4 target");
		const operation = new SessionReducerWindowCache();
		const streams = { ...SessionManager.reducerStreams };
		// A plan that leaves the pre-cut patch of U4 out: its stream holds U4 as stored.
		const unpatched = await partial.readReducerWindow(
			memoryTranscriptReducer,
			query,
			(state, asked) => {
				const plan = memoryTranscriptWindow(state, asked);
				return { ...plan, entries: plan.entries.filter(item => item.customType === undefined) };
			},
			now,
			operation,
		);
		expect(JSON.stringify(unpatched.appendWindow)).not.toContain("patched U4 target");
		const answer = await partial.readReducerWindow(
			memoryTranscriptReducer,
			query,
			memoryTranscriptWindow,
			now,
			operation,
		);
		expect(answer.appendWindow).toEqual(expected.appendWindow);
		expect(streamsSince(streams)).toMatchObject({ reads: 2, reuses: 0, mismatches: 0 });
	});

	/** A session whose append window streams from the scope's position, before the cut, to the cut. */
	const positionBeforeCut = () =>
		storedSession(async (manager, compact) => {
			user(manager, "question 1");
			const position = reply(manager, "answer 1");
			claim(manager, position, "op-1", []);
			marker(manager, position, "op-1", { union: [[], 1] });
			user(manager, "question 2");
			reply(manager, "answer 2");
			await compact(user(manager, "question 3"));
			reply(manager, "answer 3");
		});
	const APPEND_QUERY = { scope: SCOPE, append: { everyNTurns: 1, options: OPTIONS } };

	it("proves the stretch again in each operation, though this process holds the session's writer lease", async () => {
		await useSettings("append", 0, 1);
		const data = await positionBeforeCut();
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		partial.claimForWriting();
		const expected = fullReadSessionReducer(
			memoryTranscriptReducer,
			full.getEntries(),
			full.getBranch(),
			Date.now(),
			APPEND_QUERY,
		).appendWindow;
		const window = async (cache?: SessionReducerWindowCache) =>
			(await readMemoryTranscript(partial, APPEND_QUERY, cache, "caller")).appendWindow;
		const streams = { ...SessionManager.reducerStreams };
		const operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		expect(await window(operation)).toEqual(expected);
		// A read given no operation's cache is an operation of its own, as is one given another operation's.
		expect(await window()).toEqual(expected);
		expect(await window(new SessionReducerWindowCache())).toEqual(expected);
		expect(streamsSince(streams)).toMatchObject({ reads: 3, reuses: 1, mismatches: 0 });
	});

	it("proves the stretch again within an operation while this process holds no writer lease on the session", async () => {
		await useSettings("append", 0, 1);
		const data = await positionBeforeCut();
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const expected = fullReadSessionReducer(
			memoryTranscriptReducer,
			full.getEntries(),
			full.getBranch(),
			Date.now(),
			APPEND_QUERY,
		).appendWindow;
		const window = async (cache: SessionReducerWindowCache) =>
			(await readMemoryTranscript(partial, APPEND_QUERY, cache, "caller")).appendWindow;
		const streams = { ...SessionManager.reducerStreams };
		const counted = () => {
			const since = streamsSince(streams);
			return { reads: since.reads, reuses: since.reuses, mismatches: since.mismatches };
		};
		// Opened and read, never written: reading takes no lease.
		let operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		expect(await window(operation)).toEqual(expected);
		expect(counted()).toEqual({ reads: 2, reuses: 0, mismatches: 0 });
		// The lease taken, then given back between the operation's reads.
		const giveBack = partial.claimForWriting();
		operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		giveBack();
		expect(await window(operation)).toEqual(expected);
		expect(counted()).toEqual({ reads: 4, reuses: 0, mismatches: 0 });
		// The lease taken again, but not confirmed held, as a SQL claim is before its statement answers, while its
		// heartbeat has lapsed, and once lost: first during the operation's first read, then at its second.
		partial.claimForWriting();
		const confirmed = store.storage.sessionClaimConfirmed!.bind(store.storage);
		const unconfirmed = () => false;
		operation = new SessionReducerWindowCache();
		store.storage.sessionClaimConfirmed = unconfirmed;
		expect(await window(operation)).toEqual(expected);
		store.storage.sessionClaimConfirmed = confirmed;
		expect(await window(operation)).toEqual(expected);
		operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		store.storage.sessionClaimConfirmed = unconfirmed;
		expect(await window(operation)).toEqual(expected);
		// A storage that gives a claim's release but confirms no claim.
		store.storage.sessionClaimConfirmed = undefined;
		operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		expect(await window(operation)).toEqual(expected);
		store.storage.sessionClaimConfirmed = confirmed;
		expect(counted()).toEqual({ reads: 10, reuses: 0, mismatches: 0 });
		// Held and confirmed throughout an operation, the lease lets its second read answer from the first.
		operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		expect(await window(operation)).toEqual(expected);
		expect(counted()).toEqual({ reads: 11, reuses: 1, mismatches: 0 });
	});

	it("reuses on SQL storage only once the claim's statement has answered that it holds the lease", async () => {
		await useSettings("append", 0, 1);
		const data = await positionBeforeCut();
		const store = await memoryWindowStore("sqlite", "sqlite", { claims: true });
		cleanup.push(() => store.close());
		const { partial, full } = await pair(data, store);
		const expected = fullReadSessionReducer(
			memoryTranscriptReducer,
			full.getEntries(),
			full.getBranch(),
			Date.now(),
			APPEND_QUERY,
		).appendWindow;
		const window = async (cache: SessionReducerWindowCache) =>
			(await readMemoryTranscript(partial, APPEND_QUERY, cache, "caller")).appendWindow;
		const confirmed = () => store.storage.sessionClaimConfirmed!(partial.getSessionId(), store.target);
		const streams = { ...SessionManager.reducerStreams };
		const counted = () => {
			const since = streamsSince(streams);
			return { reads: since.reads, reuses: since.reuses, mismatches: since.mismatches };
		};
		partial.claimForWriting();
		// The claim's statement runs in the background: until it answers, the claim is pending and confirms nothing,
		// so the operation's first read holds nothing for its second.
		expect(confirmed()).toBe(false);
		let operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		expect(await window(operation)).toEqual(expected);
		expect(counted()).toEqual({ reads: 2, reuses: 0, mismatches: 0 });
		// A write waits for the claim's statement: once it landed, the claim is held.
		for (const manager of [partial, full])
			manager.appendCustomEntry("test.memory-window-padding", { value: "after" });
		await partial.flush();
		expect(confirmed()).toBe(true);
		operation = new SessionReducerWindowCache();
		expect(await window(operation)).toEqual(expected);
		expect(await window(operation)).toEqual(expected);
		expect(counted()).toEqual({ reads: 3, reuses: 1, mismatches: 0 });
	});

	// The newest marker leaves its operation open; a bank that has no record of it reports it lost.
	for (const open of [false, true]) {
		it(`takes after a partial open the full open's append state and update mode for a document with earlier settled claims${open ? ", its newest operation open" : ""}`, async () => {
			await useSettings("append", 0, 1);
			const data = await storedSession(async (manager, compact) => {
				user(manager, "question 1");
				const a1 = reply(manager, "answer 1");
				claim(manager, a1, "op-1", ["one.ts"]);
				marker(manager, a1, "op-1", { union: [["one.ts"], 1] });
				user(manager, "question 2");
				const a2 = reply(manager, "answer 2");
				claim(manager, a2, "op-2", ["two.ts"]);
				marker(manager, a2, "op-2", { union: [["one.ts", "two.ts"], 2], ...(open && { open: ["op-2"] }) });
				await compact(user(manager, "question 3"));
				reply(manager, "answer 3");
			});
			const store = await newStore({ kind: "file" });
			const { partial, full } = await pair(data, store);
			const query = {
				scope: SCOPE,
				documentId: appendDocumentId(partial.getSessionId(), SCOPE),
				metadataOnly: true,
			};
			const expected = fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				Date.now(),
				query,
			).appendState;
			expect(expected).toMatchObject({ written: true, replaceNext: false });
			expect(partial.readReducer(memoryTranscriptReducer, query).appendState).toEqual(expected);
			const appending = (manager: SessionManager) => {
				const bank = new FakeBank();
				const omp = new Process(manager, bank, {
					retainMode: "append",
					retainEveryNTurns: 1,
					retainOverlapTurns: 0,
					recallContextTurns: 1,
				});
				omp.state.lastRetainedTurn = 2;
				cleanup.push(() => omp.state.dispose());
				return { retain: () => omp.state.maybeRetainOnAgentEnd(), bank };
			};
			const reference = appending(full);
			await reference.retain();
			const actual = appending(partial);
			const fallbacks = { ...SessionManager.historyFallbacks };
			await actual.retain();
			const sent = (bank: FakeBank) => bank.requests.map(request => [request.updateMode, request.transcript]);
			expect(sent(reference.bank).map(([mode]) => mode)).toEqual([open ? "replace" : "append"]);
			expect(sent(actual.bank)).toEqual(sent(reference.bank));
			expect(fallbacksSince(fallbacks)).toEqual({});
			expect(partial.isHistoryLoaded()).toBe(false);
		});
	}

	it("refuses the entities of a claim before the claims the newest union covers, and reads every entry for them", async () => {
		await useSettings("append", 0, 1);
		let second = "";
		const data = await storedSession(async (manager, compact) => {
			user(manager, "question 1");
			const a1 = reply(manager, "answer 1");
			claim(manager, a1, "op-1", ["one.ts"]);
			marker(manager, a1, "op-1", { union: [["one.ts"], 1] });
			second = claim(manager, a1, "op-2", ["two.ts"]);
			claim(manager, a1, "op-3", ["three.ts"]);
			marker(manager, a1, "op-3", { union: [["one.ts", "two.ts", "three.ts"], 3] });
			await compact(user(manager, "question 2"));
			reply(manager, "answer 2");
		});
		const store = await newStore({ kind: "file" });
		const { partial, full } = await pair(data, store);
		const query = {
			scope: SCOPE,
			documentId: appendDocumentId(partial.getSessionId(), SCOPE),
			documentText: true,
			documentEntities: true,
			documentRequest: {
				replace: false,
				parts: ["own"],
				entities: [{ text: "own.ts", type: "file" }],
				before: second,
			},
		};
		const expected = fullReadSessionReducer(
			memoryTranscriptReducer,
			full.getEntries(),
			full.getBranch(),
			Date.now(),
			query,
		);
		expect(expected.documentEntities?.map(entity => entity.text)).toEqual(["one.ts", "own.ts"]);
		const fallbacks = { ...SessionManager.historyFallbacks };
		const answer = await readMemoryTranscript(partial, query, undefined, "caller");
		expect(answer.documentEntities).toEqual(expected.documentEntities);
		expect(fallbacksSince(fallbacks)).toEqual({
			[pastReducerBound(memoryTranscriptReducer, MEMORY_ENTITIES_BEFORE_UNION).message]: 1,
		});
	});
});
