/**
 * `omp --resume` opens the session before it loads the SDK, and so before the session maintenance module that reads
 * a compaction's archive views: what that module needs of a session, a session opened without it must have.
 */
import { afterEach, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type * as HarnessModule from "../helpers/t-agent-session-7";

let harness: typeof HarnessModule | undefined;

afterEach(async () => {
	await harness?.disposeTestSessions();
});

it("reads an archive's text view on a session opened before the session maintenance module loaded", async () => {
	const sessionManager = SessionManager.inMemory();
	const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
	const text = "archived history line: OPENED-FIRST\n";
	sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
		method: "snapcompact",
		preserveData: {
			snapcompact: {
				frames: [{ data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 }],
				text,
				totalChars: text.length + 8,
				truncatedChars: 0,
			},
		},
	});

	// The harness imports the agent session, and with it the session maintenance module: only once the session is open.
	harness = await import("../helpers/t-agent-session-7");
	const registry = harness.createTestRegistry();
	registry.authStorage.keys.setRuntime("fireworks", "test-key");
	const { session } = harness.createTestSession({
		model: getBundledModel("openai", "gpt-5.4")!,
		sessionManager,
		registry,
		mock: { handler: { content: ["ok"] } },
	});
	const summary = session.messages.find(message => message.role === "compactionSummary");
	if (!summary) throw new Error("Expected a compaction summary in the live context");

	const sent = await session.convertMessagesToLlm(
		[summary],
		undefined,
		getBundledModel("fireworks", "deepseek-v4-flash")!,
	);

	expect(JSON.stringify(sent)).toContain("OPENED-FIRST");
});
