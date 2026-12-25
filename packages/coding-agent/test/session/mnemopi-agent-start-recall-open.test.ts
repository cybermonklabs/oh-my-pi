/**
 * Mnemopi's agent-start recall reads the transcript as the turn found it, on a full open as on a partial open of the
 * same session: the turn appends its prompt beside the recall, and neither open's query carries it.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../hindsight-retain-harness";
import { openFullReference } from "./resume-tail-fixture";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const MEMORY_SETTINGS = { "mnemopi.recallContextTurns": 2, "mnemopi.recallMaxQueryChars": 100_000 };
const PADDING = "test.mnemopi-agent-start-recall-open.padding";
registerCarryRule(PADDING, "none");
const cleanup: Array<() => void | Promise<void>> = [];

function directory(): TempDir {
	const dir = TempDir.createSync("@omp-mnemopi-agent-start-open-");
	cleanup.push(() => dir.remove());
	return dir;
}

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ agentDir: directory().path(), inMemory: true, overrides: MEMORY_SETTINGS });
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of cleanup.splice(0).reverse()) await close();
	resetSettingsForTest();
});

/** A stored session of five answered turns, compacted to keep turn five on, and large enough to open from its tail. */
async function storedSession(dir: TempDir): Promise<string> {
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: [] });
	for (let n = 0; n < 4; n++) manager.appendCustomEntry(PADDING, { value: "x".repeat(400_000) });
	let fifth = "";
	for (let turn = 1; turn <= 5; turn++) {
		fifth = manager.appendMessage({ role: "user", content: `question ${turn}`, timestamp: Date.now() });
		manager.appendMessage(assistantMessage([{ type: "text", text: `answer ${turn}` }], "stop"));
	}
	manager.appendCompaction("summary before turn five", undefined, fifth, 100);
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected the session to be stored");
	await manager.close();
	return file;
}

/**
 * The queries a turn's agent-start recall sends on `manager`, where the turn appends its prompt right after it starts
 * the recall. A transcript read the recall awaits is held until that append, as a sliced fold on a busy event loop is.
 */
async function agentStartQueries(manager: SessionManager): Promise<string[]> {
	const dir = directory();
	const settings = Settings.isolated({
		...MEMORY_SETTINGS,
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("memory.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
	});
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
	});
	setMnemopiSessionState(session, state);
	cleanup.push(() => state.dispose({ consolidate: false }));
	const queries: string[] = [];
	vi.spyOn(state.memory, "recallEnhanced").mockImplementation(async query => {
		queries.push(query);
		return [];
	});
	const recalls: Promise<void>[] = [];
	const startRecall = state.maybeRecallOnAgentStart.bind(state);
	let starting = false;
	vi.spyOn(state, "maybeRecallOnAgentStart").mockImplementation(() => {
		starting = true;
		try {
			const recall = startRecall();
			recalls.push(recall);
			return recall;
		} finally {
			starting = false;
		}
	});
	const appended = Promise.withResolvers<void>();
	const read = manager.readReducerAsync.bind(manager);
	vi.spyOn(manager, "readReducerAsync").mockImplementation(((...args: Parameters<typeof read>) =>
		starting ? appended.promise.then(() => read(...args)) : read(...args)) as typeof read);
	state.attachSessionListeners();

	for (const listener of listeners) listener({ type: "agent_start" });
	manager.appendMessage({ role: "user", content: "question 6", timestamp: Date.now() });
	appended.resolve();
	await Promise.all(recalls);
	return queries;
}

it("sends the same agent-start recall query from a full open as from a partial open of the session", async () => {
	const dir = directory();
	const file = await storedSession(dir);
	const partial = await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	cleanup.push(() => partial.close());
	const full = await openFullReference(file, dir.path(), await Bun.file(file).text());
	cleanup.push(() => full.close());
	expect(partial.isHistoryLoaded()).toBe(false);
	expect(full.isHistoryLoaded()).toBe(true);

	const fromPartial = await agentStartQueries(partial);
	const fromFull = await agentStartQueries(full);

	expect(fromPartial).toEqual([
		"Prior context:\n\nuser: question 4\nassistant: answer 4\nassistant: answer 5\n\nquestion 5",
	]);
	expect(fromFull).toEqual(fromPartial);
});
