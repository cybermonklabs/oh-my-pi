import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { journalPlace, TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

function input(content: string): UserMessage {
	return { role: "user", content, timestamp: Date.now() };
}

function failedTurn(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Partial output before the old failure" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: "Old overflow",
		timestamp: Date.now(),
	};
}

// A recovery compaction takes the failed turn out, compacts, and puts the turn back when nothing was compacted. It
// puts it back at its end's own place, read as the end began: a newer turn's input stored while the turn's
// persistence or the compaction is awaited leaves the old failure out of the journal and out of the live context.
describe("recovery compaction with rollback", () => {
	for (const arrival of ["no new input", "during message persistence", "during compaction"] as const) {
		it(`keeps the old outcome off newer input (${arrival})`, async () => {
			const first = input("First task");
			const next = input("Newer task");
			const failure = failedTurn();
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage(first);
			const failedId = sessionManager.appendMessage(failure);
			const state = { messages: [first, failure] as AgentMessage[] };
			const persistenceHeld = Promise.withResolvers<void>();
			const persistence = Promise.withResolvers<void>();
			const compactionHeld = Promise.withResolvers<void>();
			const compaction = Promise.withResolvers<void>();
			const recovery = new TurnRecovery(
				{
					agent: {
						state,
						replaceMessages(messages: AgentMessage[]) {
							state.messages = messages;
						},
						appendMessage(message: AgentMessage) {
							state.messages.push(message);
						},
					},
					sessionManager,
					persistedAssistantEntryId: () => failedId,
					waitForSessionMessagePersistence: async () => {
						persistenceHeld.resolve();
						await persistence.promise;
					},
					runAutoCompaction: async () => {
						compactionHeld.resolve();
						await compaction.promise;
						return { continuationScheduled: false };
					},
					withBashBranchTransition: <T>(operation: () => T): T => operation(),
				} as unknown as TurnRecoveryHost,
				{ deferFallbackChainValidation: true },
				sessionManager,
			);
			const appendInput = () => {
				sessionManager.appendMessage(next);
				state.messages.push(next);
			};
			// The end's place, read as the end begins: the branch ends at the failed turn.
			const place = journalPlace(recovery.storedBranchEnd());
			const running = recovery.runRecoveryCompactionWithRollback("overflow", failure, {
				autoContinue: false,
				place,
			});
			await persistenceHeld.promise;
			if (arrival === "during message persistence") appendInput();
			persistence.resolve();
			await compactionHeld.promise;
			if (arrival === "during compaction") appendInput();
			compaction.resolve();
			await running;
			const branch = sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			const order = (messages: readonly AgentMessage[]) => messages.map(message => message.role);
			if (arrival === "no new input") {
				expect({ stored: order(branch), live: order(state.messages) }).toEqual({
					stored: ["user", "assistant"],
					live: ["user", "assistant"],
				});
			} else {
				expect({ stored: order(branch), live: order(state.messages) }).toEqual({
					stored: ["user", "user"],
					live: ["user", "user"],
				});
			}
		});
	}
});
