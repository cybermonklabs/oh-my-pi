/**
 * A running turn in which another entry is appended directly before each tool result, as an extension's card is. Such an
 * entry moves the leaf without the session's own message append. If this regresses, each result of a long session is
 * checked against the whole loaded branch again before it is stored, or it is stored twice.
 */
import { expect, it } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const CALLS = 50;
const h = useSessionHarness();

/** Six turns, the last three kept by a compaction. */
function sessionWithHistory(): SessionManager {
	const sessionManager = SessionManager.inMemory(h.dir.path());
	let keptId = "";
	for (let turn = 0; turn < 6; turn++) {
		const at = 10 * turn;
		const requestId = sessionManager.appendMessage({ role: "user", content: `request ${turn}`, timestamp: at + 1 });
		if (turn === 3) keptId = requestId;
		const answer = assistantMessage(sonnet(), [{ type: "text", text: `answer ${turn}` }], { timestamp: at + 2 });
		sessionManager.appendMessage(answer);
	}
	sessionManager.appendCompaction("Earlier requests.", undefined, keptId, 100);
	return sessionManager;
}

/** Counts each time anyone takes one of `entries` from `lists`. */
function countTakes(lists: readonly (readonly SessionEntry[])[], entries: ReadonlySet<SessionEntry>): () => number {
	let taken = 0;
	for (const list of lists) {
		// From the second entry on: the manager looks at the first one each time it hands out the branch.
		for (let at = 1; at < list.length; at++) {
			const entry = list[at]!;
			if (!entries.has(entry)) continue;
			Object.defineProperty(list, at, {
				configurable: true,
				enumerable: true,
				get: () => {
					taken++;
					return entry;
				},
			});
		}
	}
	return () => taken;
}

/** The lists from which a reader of the whole session takes its entries. */
function listsOf(sessionManager: SessionManager): readonly (readonly SessionEntry[])[] {
	return [sessionManager.getEntriesView(), sessionManager.getBranchView(), sessionManager.getBranchFromCut()];
}

it("stores each of a turn's 50 results once, after its card, and takes no older entry to do so", async () => {
	const sessionManager = sessionWithHistory();
	const history = new Set(sessionManager.getEntriesView());
	const stored: ToolResultMessage[] = [];
	const takenWhenStored: number[] = [];
	const resultStored = Array.from({ length: CALLS }, () => Promise.withResolvers<void>());
	let taken = (): number => Number.NaN;
	let counted: readonly (readonly SessionEntry[])[] = [];
	const sameLists: boolean[] = [];
	sessionManager.onEntryAppended = entry => {
		if (entry.type !== "message" || entry.message.role !== "toolResult") return;
		takenWhenStored.push(taken());
		stored.push(entry.message);
		resultStored[stored.length - 1]?.resolve();
		if (stored.length !== CALLS) return;
		const [entries, branch] = listsOf(sessionManager);
		sameLists.push(entries === counted[0], branch === counted[1]);
	};
	// The calls of one reply start together: each waits for the result before it, so cards and results alternate.
	const step = stubTool("step", async toolCallId => {
		const at = Number(toolCallId.slice("call-".length));
		if (at > 0) await resultStored[at - 1]!.promise;
		else {
			counted = listsOf(sessionManager);
			taken = countTakes(counted, history);
		}
		sessionManager.appendCustomMessageEntry("card", `card ${at}`, true);
		return { content: [{ type: "text", text: `result ${at}` }] };
	});
	const calls = Array.from({ length: CALLS }, (_, at) => ({
		type: "toolCall" as const,
		id: `call-${at}`,
		name: "step",
		arguments: {},
	}));
	const { session } = h.create({
		sessionManager,
		tools: [step],
		mock: { responses: [{ content: calls }, { content: ["Done"] }] },
	});

	await session.prompt("Run every step");
	await session.waitForIdle();

	const written = sessionManager.getBranch().flatMap(entry => {
		if (entry.type === "custom_message" && entry.customType === "card") return [entry.content];
		if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
		return entry.message.content.map(block => (block.type === "text" ? block.text : block.type));
	});
	expect(written).toEqual(calls.flatMap((_, at) => [`card ${at}`, `result ${at}`]));
	expect(takenWhenStored).toEqual(calls.map(() => 0));
	// A list built anew in the turn would have left its takes uncounted.
	expect(sameLists).toEqual([true, true]);

	// Offered again, as a compaction within a run offers the turn's messages, each result is known.
	const nextStored = Promise.withResolvers<void>();
	sessionManager.onEntryAppended = () => nextStored.resolve();
	for (const message of stored) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({
		type: "message_end",
		message: { role: "user", content: "next request", timestamp: Date.now() },
	});
	await nextStored.promise;
	const results = sessionManager
		.getEntries()
		.filter(entry => entry.type === "message" && entry.message.role === "toolResult");
	expect(results).toHaveLength(CALLS);
});
