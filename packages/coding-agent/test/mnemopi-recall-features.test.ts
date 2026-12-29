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
	const sessionManager = {
		getEntries: (): unknown[] => [],
		getEntriesView: (): unknown[] => sessionManager.getEntries(),
		getCwd: () => dir.path(),
		getBranchView: (): unknown[] => sessionManager.getEntries(),
		appendCustomEntry: () => "",
	};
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

function retainedTexts(writes: { mock: { calls: Parameters<MnemopiSessionState["retainMessages"]>[] } }): string[][] {
	return writes.mock.calls.map(([messages]) => messages.map(message => message.content));
}

it("a retain that cannot read the session leaves its turns owed, and the retain queued behind it sends them", async () => {
	const { state } = startSession({ "mnemopi.autoRetain": true, "mnemopi.retainEveryNTurns": 1 });
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	manager.appendMessage({ role: "user", content: "second", timestamp: 2 });
	vi.spyOn(state.session.sessionManager, "getEntries")
		.mockImplementation(() => manager.getEntries())
		.mockImplementationOnce(() => {
			throw new Error("older body unreadable");
		});
	vi.spyOn(state.memory, "retentionCursorRows").mockResolvedValue([]);
	const writes = vi.spyOn(state, "retainMessages").mockResolvedValue(undefined);

	const failed = state.maybeRetainOnAgentEnd([]);
	const queued = state.maybeRetainOnAgentEnd([]);
	await expect(failed).rejects.toThrow("older body unreadable");
	await queued;
	expect(retainedTexts(writes)).toEqual([["first", "second"]]);
	expect(state.lastRetainedTurn).toBe(2);
});

it("retains nothing for turn ends of a session the state has left, and the next turn end retains the session it holds", async () => {
	const { state } = startSession({ "mnemopi.autoRetain": true, "mnemopi.retainEveryNTurns": 1 });
	const left = SessionManager.inMemory();
	left.appendMessage({ role: "user", content: "turn of the session left", timestamp: 1 });
	const held = SessionManager.inMemory();
	held.appendMessage({ role: "user", content: "turn of the session held", timestamp: 2 });
	vi.spyOn(state.session.sessionManager, "getEntries").mockImplementation(() => left.getEntries());
	const cursorRows = Promise.withResolvers<never[]>();
	vi.spyOn(state.memory, "retentionCursorRows").mockResolvedValue([]).mockReturnValueOnce(cursorRows.promise);
	const writes = vi.spyOn(state, "retainMessages").mockResolvedValue(undefined);

	const running = state.maybeRetainOnAgentEnd([]);
	const queued = state.maybeRetainOnAgentEnd([]);
	Object.defineProperty(state.session, "sessionManager", { value: held });
	state.setSessionId(held.getSessionId());
	cursorRows.resolve([]);
	await Promise.all([running, queued]);
	expect(writes).not.toHaveBeenCalled();

	await state.maybeRetainOnAgentEnd([]);
	expect(retainedTexts(writes)).toEqual([["turn of the session held"]]);
	expect(writes.mock.calls[0]![1]).toStartWith(held.getSessionId());
});

it("an agent-start recall asks about the turns the session held as the run began", async () => {
	const { state } = startSession({ "mnemopi.autoRecall": true, "mnemopi.recallContextTurns": 2 });
	const manager = SessionManager.inMemory();
	for (const content of ["first question", "second question", "third question"]) {
		manager.appendMessage({ role: "user", content, timestamp: 1 });
	}
	vi.spyOn(state.session.sessionManager, "getEntries").mockImplementation(() => manager.getEntries());
	const recalls = vi.spyOn(state, "collectScopedRecallResults").mockResolvedValue([]);

	const recall = state.maybeRecallOnAgentStart();
	manager.appendMessage({ role: "user", content: "question while it recalls", timestamp: 2 });
	await recall;
	expect(recalls.mock.calls.map(([query]) => query)).toEqual([
		"Prior context:\n\nuser: second question\n\nthird question",
	]);
});
