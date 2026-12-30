/**
 * A session stored before run ids: its failed turns record no run id and no stamp from outside the runs. A reopen
 * rebuilds them by the rules from before run ids: of two failed attempts in a row with no durable replacement note,
 * the next prompt sends only the latest, unless the older one records that a later turn continued from it.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { convertToLlm, restoreLeftOutTurns } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIRST = "Partial content from the replaced attempt.";
const SECOND = "Partial content from the latest attempt.";

/**
 * The assistant texts the next prompt sends after a reopen of a stored prompt and two failed attempts with no run
 * id, the first stamped `continued` when `continued` is set.
 */
async function replay(continued: boolean): Promise<string[]> {
	using dir = TempDir.createSync("@pi-legacy-retry-replay-");
	const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
	const mock = createMockModel({ responses: [{ content: ["Third answer."] }] });
	const failed = (text: string, timestamp: number): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: mock.model.api,
		provider: mock.model.provider,
		model: mock.model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: "Provider stream failed.",
		timestamp,
	});
	manager.appendMessage({ role: "user", content: "Write the draft.", timestamp: 100 });
	manager.appendMessage({ ...failed(FIRST, 200), ...(continued ? { continued: true } : {}) });
	manager.appendMessage(failed(SECOND, 300));
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const directory = manager.getSessionDir();
	await manager.close();

	const reopened = await SessionManager.open(file, directory, undefined, { suppressBreadcrumb: true });
	try {
		const stored = reopened.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(stored).toHaveLength(3);
		expect(stored.some(message => "runId" in message || "outsideRuns" in message)).toBe(false);
		const messages: AgentMessage[] = reopened.buildSessionContext().messages;
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], messages, tools: [] },
			streamFn: mock.stream,
			convertToLlm,
			transformContext: async current => restoreLeftOutTurns(current),
		});
		await agent.prompt("Keep working on the draft.");
		expect(mock.calls).toHaveLength(1);
		return mock.calls[0]!.context.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
				: [],
		);
	} finally {
		await reopened.close();
	}
}

// Regression: the rebuild held each failed turn with no run id as one from outside the runs, so the next prompt sent
// the replaced attempt's partial reply again.
test("reopening a retry stored before run ids that also failed sends only the latest attempt on the next prompt", async () => {
	expect(await replay(false)).toEqual([SECOND]);
});

test("a continued stamp stored before run ids keeps the earlier partial reply too", async () => {
	expect(await replay(true)).toEqual([FIRST, SECOND]);
});
