import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

/**
 * The dead-end rescue after a threshold compaction: its image tier strips what the next request sends. An image in a
 * turn the new compaction covers frees no context, and stripping it is an edit of a covered entry, which invalidates
 * every summary covering it (design 4b, 5.4a): the compaction the pass just committed among them.
 */
const PNG_PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function usageWith(input: number): Usage {
	return {
		input,
		output: 8,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 8,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(text: string, input = 16): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: usageWith(input),
		timestamp: Date.now(),
	};
}

function hasImage(entry: SessionEntry | undefined): boolean {
	return (
		entry?.type === "message" &&
		entry.message.role === "user" &&
		Array.isArray(entry.message.content) &&
		entry.message.content.some(block => block.type === "image")
	);
}

describe("a dead-end rescue after a threshold compaction", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const cleanups: (() => unknown)[] = [];

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	it("keeps the images of the turns it covers, so the compaction stays valid and takes the dead-end warning", async () => {
		const dir = TempDir.createSync("@omp-fc4b-rescue-images-");
		cleanups.push(() => dir.remove());
		const manager = SessionManager.create(dir.path(), dir.path(), undefined, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const imageTurn = manager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "look at this" },
				{ type: "image", data: PNG_PIXEL, mimeType: "image/png" },
			],
			timestamp: Date.now() - 2_000,
		});
		manager.appendMessage(assistant("Seen."));
		manager.appendMessage({ role: "user", content: "next", timestamp: Date.now() - 1_000 });
		manager.appendMessage(assistant("Noted."));
		await manager.flush();

		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		// The hook supplies the summary, so the pass needs no model.
		const extensionRunner = {
			initialize: () => {},
			onError: () => {},
			hasHandlers: (type: string) => type === "session_before_compact",
			emit: async (event: { type: string; preparation?: { firstKeptEntryId: string; tokensBefore: number } }) => {
				if (event.type !== "session_before_compact" || !event.preparation) return undefined;
				return {
					compaction: {
						summary: "compacted",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			},
			emitBeforeAgentStart: async () => undefined,
		};
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: { ...bundled, contextWindow: 200_000, maxTokens: 64_000 },
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: manager,
			// A one-token keep budget cuts at the last turn, after the image turn.
			settings: Settings.isolated({ "compaction.autoContinue": true, "compaction.keepRecentTokens": 1 }),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		cleanups.push(() => session.dispose());
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		// The context stays full whatever the rescue frees: the pass dead-ends.
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190_000, contextWindow: 200_000, percent: 95 });
		const dropImages = vi.spyOn(session, "dropImages");
		const ended = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ended.resolve();
		});

		const turn = assistant("Done.", 190_000);
		session.agent.emitExternalEvent({ type: "message_end", message: turn });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [turn] });
		await withTimeout(ended.promise, 10_000, "auto_compaction_end never arrived");
		await session.waitForIdle();
		await manager.flush();

		// The rescue's image tier ran (the pass dead-ended past its elide tier).
		expect(dropImages).toHaveBeenCalledTimes(1);
		// The compaction the pass committed is valid, on the branch, and badged with the dead-end.
		expect([...manager.getInvalidCompactionIds()]).toEqual([]);
		const compaction = manager.getBranch().findLast((entry): entry is CompactionEntry => entry.type === "compaction");
		if (!compaction) throw new Error("The pass left no valid compaction on the branch");
		expect(compaction.warning).toContain("Compaction freed too little context");
		// The image turn is one the compaction covers, and it keeps its image.
		const branchIds = manager.getBranch().map(entry => entry.id);
		expect(branchIds.indexOf(imageTurn)).toBeGreaterThanOrEqual(0);
		expect(branchIds.indexOf(imageTurn)).toBeLessThan(branchIds.indexOf(compaction.firstKeptEntryId));
		expect(hasImage(manager.getEntry(imageTurn))).toBe(true);
	}, 30_000);
});
