/**
 * A committed prune blanks tool results in place and appends its record. The core reducers fold that record and read
 * no field a prune changes, so their states carry on over the appended entries; a state started from a resume record
 * whose cut lies after a pruned result is folded again, as a fresh read would; any other reducer, an extension's or an
 * ownerless one outside the core set, always is.
 */
import { afterEach, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { blankToolResult, USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	toToolResultPruneData,
} from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { turnPersistenceReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";
import { userMsg as user } from "./utilities";

const BIG_CALL_ID = "call-big-useless";
const HISTORY_TURNS = 300;
const model = sonnet();

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
}, 50_000);

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		...createAssistantMessage(""),
		content,
		model: model.id,
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
	};
}

const say = (text: string) => assistantMessage([{ type: "text", text }]);

function toolResult(toolCallId: string, toolName: string, text: string, useless = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		useless,
		timestamp: Date.now(),
	};
}

/** A long session whose newest turn left a useless result the end-of-turn prune pass blanks. */
function sessionWithUselessResult(): { session: AgentSession; sessionManager: SessionManager } {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	onDispose(() => sessionManager.close());
	for (let turn = 0; turn < HISTORY_TURNS; turn++) {
		sessionManager.appendMessage(user(`history ${turn}`));
		sessionManager.appendMessage(say(`noted ${turn}`));
	}
	sessionManager.appendMessage(user("Investigate every module of the project."));
	sessionManager.appendMessage(
		assistantMessage([{ type: "toolCall", id: BIG_CALL_ID, name: "grep", arguments: { pattern: "TODO" } }]),
	);
	sessionManager.appendMessage(toolResult(BIG_CALL_ID, "grep", "match line\n".repeat(20000), true));
	sessionManager.appendMessage(say("Nothing relevant found; moving on."));
	const { session } = createTestSession({
		sessionManager,
		messages: [],
		mock: { provider: "anthropic", handler: { content: ["Primary step done."] } },
		settings: { "compaction.dropUseless": true, "compaction.supersedeReads": true },
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	return { session, sessionManager };
}

/** Commits a turn outside the agent loop; its agent end runs the prune pass. */
async function commitTurn(session: AgentSession): Promise<void> {
	const messages: AgentMessage[] = [say("Continuing.")];
	for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages });
	await session.waitForIdle();
}

function liveResultText(session: AgentSession): string | undefined {
	const message = session.agent.state.messages.find(
		candidate => candidate.role === "toolResult" && candidate.toolCallId === BIG_CALL_ID,
	);
	const block = message?.role === "toolResult" ? message.content.find(part => part.type === "text") : undefined;
	return block?.type === "text" ? block.text : undefined;
}

it("folds a core reducer over only the entries a committed prune appended", async () => {
	const { session, sessionManager } = sessionWithUselessResult();
	sessionManager.readReducer(sessionFactsReducer);
	const steps = vi.spyOn(sessionFactsReducer, "step");
	const before = sessionManager.getEntries().length;

	await commitTurn(session);
	expect(liveResultText(session)).toBe(USELESS_NOTICE);
	const appended = sessionManager.getEntries().length - before;
	steps.mockClear();
	sessionManager.readReducer(sessionFactsReducer);

	expect(steps.mock.calls.length).toBeLessThanOrEqual(appended);
});

it("folds an extension's reducer again after a committed prune", async () => {
	const kind = "prune-reads.extension";
	const reducer: SessionReducer<{ count: number }, number> = {
		id: kind,
		version: 1,
		scope: "path",
		retains: "the count of entries on the branch",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
	};
	registerSessionReducer(reducer, { owner: "prune-reads-extension.ts" });
	const { session, sessionManager } = sessionWithUselessResult();
	sessionManager.readReducer(reducer);
	const steps = vi.spyOn(reducer, "step");

	await commitTurn(session);
	steps.mockClear();
	expect(sessionManager.readReducer(reducer)).toBe(sessionManager.getLoadedBranch().length);

	expect(steps.mock.calls.length).toBe(sessionManager.getLoadedBranch().length);
});

// Only the core reducers were checked to read no field a prune changes; an ownerless reducer outside that set may.
it("folds an ownerless reducer outside the core set again after a committed prune", async () => {
	const reducer: SessionReducer<{ chars: number }, number> = {
		id: "prune-reads.ownerless",
		version: 1,
		scope: "path",
		retains: "the characters of the tool results on the branch",
		init: () => ({ chars: 0 }),
		step(state, entry) {
			if (entry.type !== "message" || entry.message.role !== "toolResult") return;
			for (const block of entry.message.content) if (block.type === "text") state.chars += block.text.length;
		},
		read: state => state.chars,
		validate: (state): state is { chars: number } => isRecord(state) && typeof state.chars === "number",
	};
	registerSessionReducer(reducer);
	const { session, sessionManager } = sessionWithUselessResult();
	const before = sessionManager.readReducer(reducer);

	await commitTurn(session);
	expect(liveResultText(session)).toBe(USELESS_NOTICE);
	const fresh = fullReadSessionReducer(
		reducer,
		sessionManager.getEntries(),
		sessionManager.getLoadedBranch(),
		Date.now(),
		undefined,
	);
	expect(fresh).toBeLessThan(before);
	expect(sessionManager.readReducer(reducer)).toBe(fresh);
});

it("reads a prune before a resume record's cut as a fresh fold does", () => {
	const session = SessionManager.inMemory();
	session.appendMessage(user("Read the notes."));
	session.appendMessage(
		assistantMessage([{ type: "toolCall", id: "call-notes", name: "read", arguments: { path: "notes.md" } }]),
	);
	const resultId = session.appendMessage(toolResult("call-notes", "read", "lexer notes\n".repeat(200)));
	session.appendMessage(say("Read them."));
	let kept = "";
	for (let turn = 0; turn < 4; turn++) {
		const id = session.appendMessage(user(`request ${turn}`));
		if (turn === 2) kept = id;
		session.appendMessage(say(`answer ${turn}`));
	}
	const compaction = session.appendCompaction("Summary of the notes work", undefined, kept, 40_000);
	expect((session.getEntry(compaction) as CompactionEntry).resume).toBeDefined();
	for (let turn = 4; turn < 7; turn++) {
		session.appendMessage(user(`request ${turn}`));
		session.appendMessage(say(`answer ${turn}`));
	}
	const result = session.getEntry(resultId);
	if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("Expected the result");
	const query = { message: result.message };
	const fresh = () =>
		fullReadSessionReducer(
			turnPersistenceReducer,
			session.getEntries(),
			session.getLoadedBranch(),
			Date.now(),
			query,
		);
	// A query the record's state answers without fencing, so the state stays the one started from the record: it
	// steps the branch only from the record's cut, which lies after the result the prune blanks.
	const steps = vi.spyOn(turnPersistenceReducer, "step");
	session.readReducer(turnPersistenceReducer, { cutEntryId: kept });
	const branch = session.getLoadedBranch();
	expect(steps.mock.calls.length).toBeLessThan(branch.length - branch.findIndex(entry => entry.id === resultId));
	steps.mockRestore();

	const pruned = [{ entryId: resultId, notice: USELESS_NOTICE, prunedAt: Date.now() }];
	blankToolResult(result.message, USELESS_NOTICE, pruned[0]!.prunedAt);
	session.notifyPruned(pruned);
	session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, toToolResultPruneData(pruned));

	expect(session.readReducer(turnPersistenceReducer, query)).toEqual(fresh());
});

it("checks prune targets against a resume record's cut without searching the entries", () => {
	const session = SessionManager.inMemory();
	let kept = "";
	for (let turn = 0; turn < 6; turn++) {
		const id = session.appendMessage(user(`request ${turn}`));
		if (turn === 3) kept = id;
		session.appendMessage(say(`answer ${turn}`));
	}
	const compaction = session.appendCompaction("Summary of the first requests", undefined, kept, 40_000);
	expect((session.getEntry(compaction) as CompactionEntry).resume).toBeDefined();
	// Two targets after the cut but far from the newest entry: one on the branch, one on another branch.
	session.appendMessage(
		assistantMessage([{ type: "toolCall", id: "call-on", name: "read", arguments: { path: "a.md" } }]),
	);
	const onBranch = session.appendMessage(toolResult("call-on", "read", "notes a"));
	const offBranch = session.appendMessageToBranch(toolResult("call-off", "read", "notes b"), kept);
	for (let turn = 6; turn < 1006; turn++) {
		session.appendMessage(user(`request ${turn}`));
		session.appendMessage(say(`answer ${turn}`));
	}
	const steps = vi.spyOn(sessionFactsReducer, "step");
	session.readReducer(sessionFactsReducer);
	const folded = steps.mock.calls.length;
	expect(folded).toBeLessThan(session.getEntries().length);

	for (const target of [onBranch, offBranch]) {
		const pruned = [{ entryId: target, notice: USELESS_NOTICE, prunedAt: Date.now() }];
		session.notifyPruned(pruned);
		session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, toToolResultPruneData(pruned));
		const entries = session.getEntriesView() as SessionEntry[];
		let reads = 0;
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index]!;
			Object.defineProperty(entries, index, {
				get() {
					reads++;
					return entry;
				},
				configurable: true,
				enumerable: true,
			});
		}
		steps.mockClear();
		session.readReducer(sessionFactsReducer);
		expect({ target, steps: steps.mock.calls.length }).toEqual({ target, steps: 1 });
		expect({ target, reads: reads < 20 }).toEqual({ target, reads: true });
	}
});
