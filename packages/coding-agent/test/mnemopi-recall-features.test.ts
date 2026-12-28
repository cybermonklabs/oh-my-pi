import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { TempDir } from "@oh-my-pi/pi-utils";
import { sessionReducerReader } from "./helpers/session-reducer-reader";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const SESSION_ID = "recall-features-session";
const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

function startSession(overrides: Record<string, unknown>): { state: MnemopiSessionState; tools: ToolSession } {
	const dir = TempDir.createSync("@mnemopi-recall-features-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		...overrides,
	});
	// Reducer reads go through `getEntries`, so a test that stubs it gives the reducers the same entries. A retain
	// records its cursor as a custom entry, which this double does not keep.
	const sessionManager = {
		getEntries: (): unknown[] => [],
		getCwd: () => dir.path(),
		appendCustomEntry: () => "",
	};
	Object.assign(
		sessionManager,
		sessionReducerReader(() => sessionManager.getEntries()),
	);
	const state = new MnemopiSessionState({
		sessionId: SESSION_ID,
		config: loadMnemopiConfig(settings, dir.path()),
		session: {
			sessionId: SESSION_ID,
			settings,
			modelRegistry: {
				getApiKeyForProvider: async () => undefined,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: sessionManager as never,
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			getToolByName: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
	setMnemopiSessionState(state.session as never, state);
	states.push(state);
	const tools = {
		cwd: dir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => SESSION_ID,
		getSessionSpawns: () => null,
		getHindsightSessionState: () => undefined,
		getMnemopiSessionState: () => state,
	} as unknown as ToolSession;
	return { state, tools };
}

async function retain(tools: ToolSession, ...contents: string[]): Promise<void> {
	await MemoryRetainTool.createIf(tools)!.execute("retain", { items: contents.map(content => ({ content })) });
}

async function recallText(tools: ToolSession, query: string): Promise<string> {
	const [block] = (await MemoryRecallTool.createIf(tools)!.execute("recall", { query })).content;
	if (block?.type !== "text") throw new Error("memory recall returned no text block");
	return block.text;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const state of states.splice(0)) await state.dispose();
	for (const dir of dirs.splice(0)) await dir.remove();
});

it.each([false, true])("follows graph-linked memories only with polyphonic recall (%s)", async polyphonicRecall => {
	const { tools } = startSession({ "mnemopi.polyphonicRecall": polyphonicRecall, "mnemopi.proactiveLinking": true });
	const owner = "Alice owns the durable launch checklist";
	const linked = "The durable launch checklist lives in the Notion workspace";
	await retain(tools, owner, linked);
	const text = await recallText(tools, "Alice");
	expect(text).toContain(owner);
	if (polyphonicRecall) expect(text).toContain(linked);
	else expect(text).not.toContain("Notion workspace");
});

it.each([false, true])("only enhanced recall uses the per-instance query cache (%s)", async enhancedRecall => {
	const { state, tools } = startSession({ "mnemopi.enhancedRecall": enhancedRecall });
	await retain(tools, "The deploy runbook lives in the ops wiki");
	const memory = state.getScopedRecallTargets()[0].memory;
	// Each recall bumps the row's recall count; a cache hit replays the first recall's
	// results, recorded before that bump, while a fresh ranking reads the bumped count.
	const counts: number[] = [];
	for (let i = 0; i < 2; i++) {
		const [hit] = await memory.recallEnhanced("deploy runbook", 5);
		counts.push(Number(hit?.recall_count));
	}
	expect(counts).toEqual(enhancedRecall ? [0, 0] : [0, 1]);
});

it("reloads the retained-turn cursor after restoring a conversation instead of duplicating retained turns", async () => {
	const { state } = startSession({ "mnemopi.autoRetain": true, "mnemopi.retainEveryNTurns": 1 });
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	manager.appendMessage({ role: "user", content: "second", timestamp: 2 });
	vi.spyOn(state.session.sessionManager, "getEntries").mockImplementation(() => manager.getEntries());
	vi.spyOn(state.memory, "retentionCursorRows")
		.mockResolvedValue([{ content: "", sourceId: SESSION_ID, retainedThroughUserTurn: 3 }])
		.mockResolvedValueOnce([{ content: "", sourceId: SESSION_ID, retainedThroughUserTurn: 1 }])
		.mockResolvedValueOnce([{ content: "", sourceId: SESSION_ID, retainedThroughUserTurn: 10 }]);
	const writes = vi.spyOn(state, "retainMessages").mockResolvedValue(undefined);

	await state.maybeRetainOnAgentEnd([]);
	const tracking = state.conversationTracking();
	state.resetConversationTracking();
	// The failed switch's target has its own cursor, which must not survive rollback.
	await state.maybeRetainOnAgentEnd([]);
	state.restoreConversationTracking(tracking);

	// Another process retained this turn while the switch was in progress.
	manager.appendMessage({ role: "user", content: "third", timestamp: 3 });
	await state.maybeRetainOnAgentEnd([]);
	manager.appendMessage({ role: "user", content: "fourth", timestamp: 4 });
	await state.maybeRetainOnAgentEnd([]);

	expect(
		writes.mock.calls.map(([messages]) =>
			messages.filter(message => message.role === "user").map(message => message.content),
		),
	).toEqual([["second"], ["fourth"]]);
	expect(state.lastRetainedTurn).toBe(4);
});
