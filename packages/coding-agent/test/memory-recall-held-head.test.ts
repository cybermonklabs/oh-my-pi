/**
 * A late memory recall goes out as a hidden message when the head is held (a warm cache), and the backend gives
 * it only once. When `/tree` moves back past the turn that delivered it, the held head does not hold the recall
 * and the history no longer has its message: the next request must still carry it.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as memoryBackendResolve from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

const MEMORY = "The deploy host is alpha-7.";

/** A memory backend whose first recall fails and whose second succeeds, as Hindsight's does after an outage. */
function lateRecallBackend(): MemoryBackend {
	let attempts = 0;
	let adopted: string | undefined;
	return {
		id: "hindsight",
		async start() {},
		async buildDeveloperInstructions() {
			return adopted ? `Memory instructions.\n\n${adopted}` : "Memory instructions.";
		},
		async clear() {},
		async enqueue() {},
		async beforeAgentStartPrompt() {
			if (adopted !== undefined || ++attempts <= 1) return undefined;
			const recall = `<memories>\nRelevant memories:\n\n- ${MEMORY}\n</memories>`;
			return {
				context: recall,
				commit: () => {
					adopted = recall;
					return true;
				},
			};
		},
	};
}

/** How many times `request` carries `text`, system prompt and messages together. */
function copies(request: MessagesRequest | undefined, text: string): number {
	if (!request) throw new Error("missing request");
	return withoutCacheControl({ system: request.system, messages: request.messages }).split(text).length - 1;
}

describe("a late memory recall while the head is held", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("goes out again after /tree moves back past the turn that delivered it", async () => {
		vi.spyOn(memoryBackendResolve, "resolveMemoryBackend").mockResolvedValue(lateRecallBackend());
		using tempDir = TempDir.createSync("@pi-recall-held-head-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		// Every reply writes the cache, so the head stays held after the first turn.
		const { requests, restore } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("Where is the deploy host?");
			const firstReply = session.sessionManager.getLeafId();
			if (!firstReply) throw new Error("Expected the first reply's entry");
			await session.prompt("And where is the deploy host now?");
			// The recall turn: the head is held, so the recall goes out once as a hidden message.
			expect(copies(requests[1], MEMORY)).toBe(1);
			expect(withoutCacheControl(requests[1]?.system)).toBe(withoutCacheControl(requests[0]?.system));

			await session.navigateTree(firstReply, { summarize: false });
			await session.prompt("Where is the deploy host, once more?");
			expect(requests).toHaveLength(3);
			const sent = withoutCacheControl(requests[2]?.messages);
			// The move took the recall turn out, and the head is still the one the first request sent.
			expect(sent).not.toContain("And where is the deploy host now?");
			expect(session.headChangeHeld).toBe(true);
			expect(withoutCacheControl(requests[2]?.system)).toBe(withoutCacheControl(requests[0]?.system));
			// The recall goes out once, in the notice of the prompt the held head no longer matches.
			expect(copies(requests[2], MEMORY)).toBe(1);
			const notice = sent.indexOf("system-prompt-change");
			expect(notice).toBeGreaterThanOrEqual(0);
			expect(sent.indexOf(MEMORY)).toBeGreaterThan(notice);
		} finally {
			await session.dispose();
			authStorage.close();
			restore();
		}
	}, 30_000);
});
