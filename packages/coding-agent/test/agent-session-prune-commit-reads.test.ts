/**
 * A committed prune blanks the live copies of the tool results it pruned. It finds them from the pruned entries' ids,
 * so the commit reads no more of the loaded branch on a long session than on a short one. Results of different
 * content can share a persistence key; their live copies take the blanking of the newest of them on the branch, in
 * whatever order the pass lists its results.
 */
import { afterEach, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as pruning from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { SUPERSEDED_NOTICE, USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";
import { userMsg as user } from "./utilities";

const BIG_CALL_ID = "call-big-useless";
const TWICE_CALL_ID = "call-read-twice";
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

function toolResult(
	toolCallId: string,
	toolName: string,
	text: string,
	useless = false,
	timestamp = Date.now(),
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		useless,
		timestamp,
	};
}

/** Ends the turn outside the agent loop; its agent end runs the end-of-turn prune passes. */
async function endTurn(session: AgentSession): Promise<void> {
	const messages: AgentMessage[] = [say("Continuing.")];
	for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages });
	await session.waitForIdle();
}

function storedResult(sessionManager: SessionManager, id: string): ToolResultMessage {
	const entry = sessionManager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error(`Expected the result ${id}`);
	return entry.message;
}

interface CommittedPrune {
	/** Entries of the loaded branch read from the prune record's append until the re-cool that follows the commit. */
	readonly reads: number;
	readonly prunes: number;
	readonly live: AgentMessage | undefined;
	readonly stored: ToolResultMessage;
}

/**
 * Ends a turn of a session `turns` turns long whose newest result is useless, so the end-of-turn pass prunes it. The
 * agent holds copies of the stored messages, as after deobfuscation: the same persistence keys, other objects.
 */
async function commitPrune(turns: number): Promise<CommittedPrune> {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	onDispose(() => sessionManager.close());
	for (let turn = 0; turn < turns; turn++) {
		sessionManager.appendMessage(user(`history ${turn}`));
		sessionManager.appendMessage(say(`noted ${turn}`));
	}
	sessionManager.appendMessage(user("Investigate every module of the project."));
	sessionManager.appendMessage(
		assistantMessage([{ type: "toolCall", id: BIG_CALL_ID, name: "grep", arguments: { pattern: "TODO" } }]),
	);
	const resultId = sessionManager.appendMessage(toolResult(BIG_CALL_ID, "grep", "match line\n".repeat(20000), true));
	sessionManager.appendMessage(say("Nothing relevant found; moving on."));
	const { session } = createTestSession({
		sessionManager,
		messages: [],
		mock: { provider: "anthropic", handler: { content: ["Primary step done."] } },
		settings: { "compaction.dropUseless": true, "compaction.supersedeReads": true },
	});
	session.agent.replaceMessages(structuredClone(session.buildDisplaySessionContext().messages));

	let reads = 0;
	let prunes = 0;
	let counting = false;
	const counted = new WeakSet<readonly SessionEntry[]>();
	const appendCustomEntry = sessionManager.appendCustomEntry.bind(sessionManager);
	vi.spyOn(sessionManager, "appendCustomEntry").mockImplementation((customType, data) => {
		const id = appendCustomEntry(customType, data);
		if (customType !== TOOL_RESULT_PRUNE_CUSTOM_TYPE) return id;
		prunes++;
		const branch = sessionManager.getLoadedBranch();
		if (!counted.has(branch)) {
			counted.add(branch);
			branch.forEach((entry, index) => {
				Object.defineProperty(branch, index, {
					get() {
						if (counting) reads++;
						return entry;
					},
					configurable: true,
					enumerable: true,
				});
			});
		}
		counting = true;
		return id;
	});
	const recoolEntries = sessionManager.recoolEntries.bind(sessionManager);
	vi.spyOn(sessionManager, "recoolEntries").mockImplementation(() => {
		counting = false;
		recoolEntries();
	});

	await endTurn(session);

	const stored = storedResult(sessionManager, resultId);
	const live = session.agent.state.messages.find(
		message => message.role === "toolResult" && message.toolCallId === BIG_CALL_ID,
	);
	return { reads, prunes, live, stored };
}

interface CollidingPrune {
	readonly older: ToolResultMessage;
	readonly newer: ToolResultMessage;
	readonly live: readonly AgentMessage[];
}

/**
 * Ends a turn after two results of one `read` call id that share a persistence key (call id, tool and time) but not
 * their content: the older 300 lines long, the newer 900 lines long and flagged useless when `newerUseless`. The
 * agent holds copies of the stored messages.
 */
async function commitCollidingPrune(settings: Record<string, unknown>, newerUseless: boolean): Promise<CollidingPrune> {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	onDispose(() => sessionManager.close());
	const at = Date.now();
	const readCall = () =>
		assistantMessage([{ type: "toolCall", id: TWICE_CALL_ID, name: "read", arguments: { path: "notes.md" } }]);
	sessionManager.appendMessage(user("Read the notes twice."));
	sessionManager.appendMessage(readCall());
	const olderId = sessionManager.appendMessage(
		toolResult(TWICE_CALL_ID, "read", "older notes line\n".repeat(300), false, at),
	);
	sessionManager.appendMessage(readCall());
	const newerId = sessionManager.appendMessage(
		toolResult(TWICE_CALL_ID, "read", "newer notes line\n".repeat(900), newerUseless, at),
	);
	sessionManager.appendMessage(say("Read them both."));
	const { session } = createTestSession({
		sessionManager,
		messages: [],
		mock: { provider: "anthropic", handler: { content: ["Primary step done."] } },
		settings,
	});
	session.agent.replaceMessages(structuredClone(session.buildDisplaySessionContext().messages));

	await endTurn(session);

	const live = session.agent.state.messages.filter(
		message => message.role === "toolResult" && message.toolCallId === TWICE_CALL_ID,
	);
	return { older: storedResult(sessionManager, olderId), newer: storedResult(sessionManager, newerId), live };
}

function expectNewestBlanking({ older, newer, live }: CollidingPrune): void {
	expect(older.prunedAt).toBeGreaterThan(0);
	expect(older.content).not.toEqual(newer.content);
	expect(live.length).toBeGreaterThan(0);
	for (const message of live) {
		expect(message === older || message === newer).toBe(false);
		expect(message).toMatchObject({ content: newer.content, prunedAt: newer.prunedAt });
	}
}

it("blanks a pruned result's live copy reading as much of the loaded branch on a long session as on a short one", async () => {
	const short = await commitPrune(200);
	const long = await commitPrune(2000);

	for (const { prunes, live, stored } of [short, long]) {
		expect(prunes).toBe(1);
		expect(live).not.toBe(stored);
		expect(live).toMatchObject({ content: [{ type: "text", text: USELESS_NOTICE }], prunedAt: stored.prunedAt });
		expect(stored.prunedAt).toBeGreaterThan(0);
	}
	expect(long.reads).toBe(short.reads);
	expect(short.reads).toBeLessThan(200);
});

it("gives live copies of results that share a key the newest one's blanking from the output pass, which lists newest first", async () => {
	// The output pass runs with compaction on. It blanks old results past its protected window and leaves those the
	// warm prompt cache holds: these two are within both, so the pass is widened to reach them, keeping its own order
	// and notices.
	const pruneToolOutputs = pruning.pruneToolOutputs;
	vi.spyOn(pruning, "pruneToolOutputs").mockImplementation(
		(entries, tokenizer, { cacheWarmSuffixTokens: _warm, ...config } = pruning.DEFAULT_PRUNE_CONFIG) =>
			pruneToolOutputs(entries, tokenizer, { ...config, protectTokens: 0, minimumSavings: 0 }),
	);

	const committed = await commitCollidingPrune(
		{ "compaction.enabled": true, "compaction.dropUseless": false, "compaction.supersedeReads": false },
		false,
	);

	expect(committed.newer.content).toEqual([{ type: "text", text: expect.stringMatching(/^\[Output truncated - /) }]);
	expectNewestBlanking(committed);
});

it("gives live copies of results that share a key the newest one's blanking from the stale-result pass, which lists oldest first", async () => {
	const committed = await commitCollidingPrune(
		{ "compaction.dropUseless": true, "compaction.supersedeReads": true },
		true,
	);

	expect(committed.older.content).toEqual([{ type: "text", text: SUPERSEDED_NOTICE }]);
	expect(committed.newer.content).toEqual([{ type: "text", text: USELESS_NOTICE }]);
	expectNewestBlanking(committed);
});
