/**
 * A first-turn memory recall asks with the last `recallContextTurns` user turns, cut to `recallMaxQueryChars`. It
 * reads those turns from the end of the transcript, and no further back than the query keeps: a long session's older
 * bodies lie in the cold store, and reading them all back held the main thread for seconds before the first request.
 * The query is the one every message gave before.
 */
import { afterEach, beforeAll, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as content from "@oh-my-pi/pi-coding-agent/hindsight/content";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { MEMORY_RECALL_CHANGES_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

beforeAll(async () => {
	await Promise.all([loadMnemopi(), loadMnemopiCore()]);
});

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const PROMPT = "what is the espresso rollout status";
const truncate = content.truncateRecallQuery;
const compose = content.composeRecallQuery;

/** Thrown by the spied truncation once it has the query, so no recall runs. */
class QueryTaken extends Error {}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	resetMemoryForTests();
});

type Entries = () => readonly SessionEntry[];

function mnemopiConfig(dir: TempDir, turns: number, maxChars: number): MnemopiBackendConfig {
	return {
		dbPath: dir.join("mnemopi.db"),
		bank: "project-alpha",
		scoping: "per-project-tagged",
		globalBank: "default",
		autoRecall: true,
		autoRetain: false,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: false,
		retainEveryNTurns: 2,
		recallLimit: 10,
		recallContextTurns: turns,
		recallMaxQueryChars: maxChars,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: {
			noEmbeddings: true,
			embeddingModel: undefined,
			embeddingApiUrl: undefined,
			embeddingApiKey: undefined,
			llm: false,
		},
		llmMode: "none",
		llmBaseUrl: undefined,
		llmApiKey: undefined,
		llmModel: undefined,
	};
}

function hindsightConfig(turns: number, maxChars: number): HindsightConfig {
	return {
		hindsightApiUrl: "http://localhost:8888",
		hindsightApiToken: null,
		bankId: null,
		bankIdPrefix: "",
		scoping: "global",
		globalScope: false,
		bankMission: "",
		retainMission: null,
		autoRecall: true,
		autoRetain: false,
		retainMode: "full-session",
		retainEveryNTurns: 3,
		retainOverlapTurns: 2,
		retainContext: "omp",
		conversationTags: [],
		recallBudget: "mid",
		recallMaxTokens: 1024,
		recallTypes: [],
		recallContextTurns: turns,
		recallMaxQueryChars: maxChars,
		recallPromptPreamble: "preamble",
		recallCooldownMs: 60_000,
		debug: false,
		requestTimeoutMs: 30_000,
		reflectTimeoutMs: 30_000,
		recallTimeoutMs: 30_000,
		retainTimeoutMs: 30_000,
		mentalModelsEnabled: false,
		mentalModelAutoSeed: false,
		mentalModelMaxRenderChars: 16_000,
	};
}

/** The query each first-turn path gives recall, and the cold records each read to make it. */
interface Asked {
	query: string | undefined;
	reads: number;
}

/**
 * Runs `ask` with truncation spied: the query it gives recall is taken and the run stops there. `reads` counts the
 * records `coldReads` reports read meanwhile.
 */
async function take(ask: () => Promise<unknown>, coldReads: () => number): Promise<Asked> {
	let query: string | undefined;
	const spy = spyOn(content, "truncateRecallQuery").mockImplementation((...args: Parameters<typeof truncate>) => {
		query = truncate(...args);
		throw new QueryTaken();
	});
	const before = coldReads();
	try {
		await ask();
	} catch (error) {
		if (!(error instanceof QueryTaken)) throw error;
	} finally {
		spy.mockRestore();
	}
	return { query, reads: coldReads() - before };
}

/** The three first-turn paths over `entries` with `turns` and `maxChars`, each in a state of its own. */
async function askAll(entries: Entries, turns: number, maxChars: number, coldReads: () => number = () => 0) {
	const dir = TempDir.createSync("@omp-recall-tail-");
	cleanups.push(() => dir.remove());
	const sessionManager = {
		getEntries: entries,
		getBranch: entries,
		appendCustomEntry: () => "unused",
		getCwd: () => "/work/project-alpha",
		getSessionId: () => "recall-tail",
	};
	// Neither path adopts a recall before its query is taken, so one state asks both first-turn paths.
	const mnemopi = new MnemopiSessionState({
		sessionId: "recall-tail",
		config: mnemopiConfig(dir, turns, maxChars),
		session: {
			sessionId: "recall-tail",
			settings: Settings.isolated({ "memory.backend": "mnemopi", "mnemopi.noEmbeddings": true }),
			sessionManager,
			emitNotice: () => {},
			subscribe: () => () => {},
		} as never,
	});
	cleanups.push(() => mnemopi.dispose());
	const hindsight = new HindsightSessionState({
		sessionId: "recall-tail",
		client: {} as never,
		bankId: "b",
		config: hindsightConfig(turns, maxChars),
		session: { sessionId: "recall-tail", sessionManager, emitNotice: () => {} } as object as AgentSession,
		banksSet: new Set(),
	});
	cleanups.push(() => hindsight.dispose());
	return {
		mnemopiPrompt: await take(() => mnemopi.beforeAgentStartPrompt(PROMPT), coldReads),
		mnemopiAgentStart: await take(() => mnemopi.maybeRecallOnAgentStart(), coldReads),
		hindsightPrompt: await take(() => hindsight.beforeAgentStartPrompt(PROMPT), coldReads),
	};
}

/** The queries 0aa790cc composed from every message of the transcript. */
function everyMessageQueries(entries: readonly SessionEntry[], turns: number, maxChars: number) {
	const all = extractMessages(entries);
	const withPrompt = [...all, { role: "user" as const, content: PROMPT }];
	const lastUser = all.findLast(message => message.role === "user");
	return {
		mnemopiPrompt: truncate(compose(PROMPT, withPrompt, turns), PROMPT, maxChars),
		mnemopiAgentStart: lastUser && truncate(compose(lastUser.content, all, turns), lastUser.content, maxChars),
		hindsightPrompt: truncate(
			compose(PROMPT, withPrompt, turns),
			PROMPT,
			maxChars,
			content.HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
		),
	};
}

let nextId = 0;
function entry(fields: Record<string, unknown>): SessionEntry {
	return { id: `e${++nextId}`, parentId: null, timestamp: TIMESTAMP, ...fields } as unknown as SessionEntry;
}
const user = (text: string) => entry({ type: "message", message: { role: "user", content: text, timestamp: 1 } });
const assistant = (text: string) => entry({ type: "message", message: createAssistantMessage(text) });
const customMessage = (text: string) =>
	entry({
		type: "message",
		message: { role: "custom", customType: "irc:incoming", content: text, display: true, timestamp: 1 },
	});
const card = (text: string) =>
	entry({ type: "custom_message", customType: "envoy-message", content: text, display: true });

const TRANSCRIPTS: Record<string, SessionEntry[]> = {
	"no user turn": [assistant("the build finished"), card("a card arrived"), assistant("."), customMessage("ping")],
	"one user turn": [
		user("deploy the espresso service"),
		assistant("deployed version 2"),
		card("ci passed"),
		assistant("..."),
	],
	"turns with placeholders and custom messages between": [
		user("plan the espresso rollout"),
		assistant("rollout plan:\nassistant: three stages"),
		customMessage("irc: the canary is green"),
		user("..."),
		assistant("<memories>older memory text</memories> stage one is live"),
		card("envoy: a reviewer approved"),
		user("?!"),
		user("start stage two\nuser: and watch the error rate"),
		assistant("stage two is live"),
		user("   "),
		assistant("."),
		user(PROMPT),
		assistant("stage three waits for your go"),
		customMessage("irc: error rate flat"),
		user("what else is left"),
		assistant("only the announcement"),
	],
	"one user turn and many replies": [
		user("carry on with the release work"),
		...Array.from({ length: 300 }, (_, i) =>
			assistant(i % 7 === 0 ? "." : `step ${i}: ${"read the next row ".repeat(5)}`),
		),
	],
};

it("asks every first-turn recall the query every message gave, for any turn count and query bound", async () => {
	let compared = 0;
	for (const [name, entries] of Object.entries(TRANSCRIPTS)) {
		for (const turns of [0, 1, 2, 3, 5]) {
			for (const maxChars of [0, 256, 800, 4000]) {
				const expected = everyMessageQueries(entries, turns, maxChars);
				const asked = await askAll(() => entries, turns, maxChars);
				const label = `${name}, ${turns} turns, ${maxChars} characters`;
				expect({ label, query: asked.mnemopiPrompt.query }).toEqual({ label, query: expected.mnemopiPrompt });
				expect({ label, query: asked.mnemopiAgentStart.query }).toEqual({
					label,
					query: expected.mnemopiAgentStart,
				});
				expect({ label, query: asked.hindsightPrompt.query }).toEqual({ label, query: expected.hindsightPrompt });
				compared++;
			}
		}
	}
	expect(compared).toBe(80);
	// The bound is in play: these queries were cut, and the agent-start path asks with no user turn too.
	expect(
		everyMessageQueries(TRANSCRIPTS["one user turn and many replies"]!, 3, 800).mnemopiPrompt.length,
	).toBeLessThan(800);
	expect(everyMessageQueries(TRANSCRIPTS["no user turn"]!, 3, 800).mnemopiAgentStart).toBeUndefined();
});

/** Larger than any value a cold entry keeps in memory, and small enough that turns fit a 4,000-character query. */
const BODY = "the canary error rate stayed flat across the rollout window ".repeat(5);
const OLDER_TURNS = 20;

type AddRow = (id: string, fields: Record<string, unknown>) => void;
const userRow = (add: AddRow, n: number) =>
	add(`u${n}`, { type: "message", message: { role: "user", content: `question ${n}: ${BODY}`, timestamp: 1 } });
const assistantRow = (add: AddRow, n: number) =>
	add(`a${n}`, { type: "message", message: createAssistantMessage(`answer ${n}: ${BODY}`) });
/** A reply that only calls a tool: it gives a recall query nothing, which takes reading its body to know. */
const toolCallRow = (add: AddRow, n: number) =>
	add(`a${n}`, {
		type: "message",
		message: {
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: `call_${n}`, name: "bash", arguments: { command: `echo ${BODY}` } }],
			stopReason: "toolUse",
		},
	});
const compactionRow = (add: AddRow, firstKeptEntryId: string) =>
	add("compaction", { type: "compaction", summary: BODY, firstKeptEntryId, tokensBefore: 1000 });

/** A session of the rows `build` adds, opened with its entries before the compaction's cut cold, and whole. */
async function openSession(build: (add: AddRow) => void) {
	const dir = TempDir.createSync("@omp-recall-tail-cold-");
	cleanups.push(() => dir.remove());
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir.path()),
		timestamp: TIMESTAMP,
		cwd: dir.path(),
	};
	const rows: Record<string, unknown>[] = [];
	build((id, fields) => rows.push({ id, parentId: rows.at(-1)?.id ?? null, timestamp: TIMESTAMP, ...fields }));
	const file = dir.join("session.jsonl");
	await Bun.write(file, [header, ...rows].map(row => `${JSON.stringify(row)}\n`).join(""));
	const open = (coldStore: boolean) =>
		SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore });
	const cold = await open(true);
	const whole = await open(false);
	cleanups.push(
		() => cold.close(),
		() => whole.close(),
	);
	return { cold, whole, coldReads: () => cold.coldStoreStats().materializations };
}

it("reads no cold body before the turns a first-turn recall asks with, nor past what its query keeps", async () => {
	// `OLDER_TURNS` turns before the cut, each with a recall change report of another scope, then the turn the
	// compaction keeps and two more after it.
	const { cold, whole, coldReads } = await openSession(add => {
		for (let n = 1; n <= OLDER_TURNS; n++) {
			userRow(add, n);
			assistantRow(add, n);
			add(`r${n}`, {
				type: "custom_message",
				customType: MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
				content: `memories changed ${n}`,
				display: false,
				details: { scope: "another-scope", memories: [{ id: `m${n}`, text: BODY }] },
			});
		}
		userRow(add, OLDER_TURNS + 1);
		compactionRow(add, `u${OLDER_TURNS + 1}`);
		for (let n = OLDER_TURNS + 1; n <= OLDER_TURNS + 3; n++) {
			if (n > OLDER_TURNS + 1) userRow(add, n);
			assistantRow(add, n);
		}
	});
	expect(cold.coldStoreStats().coldEntries).toBe(OLDER_TURNS * 3);

	// The last three turns lie after the cut, so the query reads nothing back, the recall lookup included.
	const recent = await askAll(() => cold.getEntries(), 3, 100_000, coldReads);
	const recentExpected = everyMessageQueries(whole.getEntries(), 3, 100_000);
	expect(recent.mnemopiPrompt).toEqual({ query: recentExpected.mnemopiPrompt, reads: 0 });
	expect(recent.mnemopiAgentStart).toEqual({ query: recentExpected.mnemopiAgentStart, reads: 0 });
	expect(recent.hindsightPrompt).toEqual({ query: recentExpected.hindsightPrompt, reads: 0 });

	// Asking with more turns than the session holds reaches before the cut, but a 4,000-character query keeps only its
	// newest turns: about twelve of these messages fit, read in steps of doubling count, so at most ten of the forty
	// older bodies are read, not all of them.
	const all = await askAll(() => cold.getEntries(), 50, 4000, coldReads);
	const allExpected = everyMessageQueries(whole.getEntries(), 50, 4000);
	expect(all.mnemopiPrompt.query).toBe(allExpected.mnemopiPrompt);
	expect(all.mnemopiAgentStart.query).toBe(allExpected.mnemopiAgentStart);
	expect(all.hindsightPrompt.query).toBe(allExpected.hindsightPrompt);
	expect(allExpected.mnemopiPrompt.length).toBeGreaterThan(3000);
	expect(all.mnemopiPrompt.reads).toBeGreaterThan(0);
	expect(all.mnemopiPrompt.reads).toBeLessThanOrEqual(10);
	expect(all.mnemopiAgentStart.reads).toBeLessThanOrEqual(10);
	expect(all.hindsightPrompt.reads).toBeLessThanOrEqual(10);
});

for (const [replies, row] of [
	["text", assistantRow],
	["tool calls only", toolCallRow],
] as const) {
	it(`reads at most one cold body to recall one turn at agent start after one request and many replies with ${replies}`, async () => {
		// An agent's session: one request, then replies, all but the last two before the cut.
		const REPLIES = 40;
		const { cold, whole, coldReads } = await openSession(add => {
			userRow(add, 1);
			for (let n = 1; n <= REPLIES; n++) {
				row(add, n);
				if (n === REPLIES - 1) compactionRow(add, `a${n}`);
			}
		});
		expect(cold.coldStoreStats().coldEntries).toBe(REPLIES - 1);

		// With one turn the query is the request alone, so at most the request's body is read back.
		const one = await askAll(() => cold.getEntries(), 1, 4000, coldReads);
		expect(one.mnemopiAgentStart.query).toBe(everyMessageQueries(whole.getEntries(), 1, 4000).mnemopiAgentStart);
		expect(one.mnemopiAgentStart.reads).toBeLessThanOrEqual(1);
		// With three, the replies the 4,000-character query keeps, and the request; a reply that only calls a tool
		// fills none of it, so all of those are read.
		const three = await askAll(() => cold.getEntries(), 3, 4000, coldReads);
		expect(three.mnemopiAgentStart.query).toBe(everyMessageQueries(whole.getEntries(), 3, 4000).mnemopiAgentStart);
		if (replies === "text") {
			expect(three.mnemopiAgentStart.reads).toBeLessThanOrEqual(16);
			expect(three.mnemopiPrompt.reads).toBeLessThanOrEqual(16);
		}
	});
}
