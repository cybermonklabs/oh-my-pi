/**
 * The approved-plan reference goes out once with the first request after the approval and stays in the history from
 * there. A move of the branch to a point before it (`/tree`, a rewind to a checkpoint) leaves a branch that no longer
 * carries it, so the next request must send it again; a move to a point after it must not send a second copy.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, userMessage, useSessionHarness, writeLocalUrl } from "./helpers/agent-session-8";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	copiesIn,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
} from "./helpers/anthropic-gateway";

const PLAN_MARKER = "APPROVED-PLAN-MIGRATE-THE-WORKERS";
const PLAN_URL = "local://approved-plan.md";

/** Where `sessionManager`'s session keeps the approved plan. */
function planFile(sessionManager: SessionManager): string {
	return resolveLocalUrlToPath(PLAN_URL, {
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getSessionId: () => sessionManager.getSessionId(),
	});
}

describe("approved plan reference after a /tree move", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends the reference again on a branch that lacks it, and not on one that carries it", async () => {
		using tempDir = TempDir.createSync("@pi-plan-reference-tree-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const { requests, restore } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long", "compaction.enabled": false }),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			const file = planFile(sessionManager);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, `# Approved Plan\n\n${PLAN_MARKER}\n`);
			// The approval as plan review records it.
			session.setPlanReferencePath(PLAN_URL);
			const approvalId = sessionManager.appendModeChange("none", { approvedPlanFilePath: PLAN_URL });

			await session.prompt("Start on the plan.");
			await session.prompt("Continue.");
			const [first, second] = requests;
			if (!first || !second) throw new Error("Expected the first two prompts' requests");
			expect(copiesIn(first.messages, PLAN_MARKER)).toBe(1);
			expect(copiesIn(second.messages, PLAN_MARKER)).toBe(1);
			const firstReply = sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!firstReply) throw new Error("Expected the first prompt's reply");

			// Back to the approval: the branch holds the approval but not the reference that followed it.
			await session.navigateTree(approvalId);
			await session.prompt("Start over on the plan.");
			const third = requests[2];
			if (!third) throw new Error("Expected the third prompt's request");
			expect(copiesIn(third.messages, PLAN_MARKER)).toBe(1);

			// Forward to the first reply: the branch carries the reference the first prompt sent.
			await session.navigateTree(firstReply.id);
			await session.prompt("Pick up from the first reply.");
			const fourth = requests[3];
			if (!fourth) throw new Error("Expected the fourth prompt's request");
			expect(copiesIn(fourth.messages, PLAN_MARKER)).toBe(1);
			expect(continuesCachedPrompt(first, fourth)).toBe(true);
		} finally {
			await session.dispose();
			authStorage.close();
			restore();
		}
	}, 30_000);
});

const rewindSchema = type({ report: type("string") });

const rewindTool: AgentTool<typeof rewindSchema, { report: string; rewound: boolean }> = {
	name: "rewind",
	label: "Rewind",
	description: "Rewind to the checkpoint",
	parameters: rewindSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text", text: "rewind requested" }],
			details: { report: params.report, rewound: true },
		};
	},
};

describe("approved plan reference after a rewind to a checkpoint", () => {
	const harness = useSessionHarness();

	it("sends the reference again after a rewind to before the request that delivered it", async () => {
		const sessionManager = SessionManager.create(harness.cwd, harness.cwd);
		writeLocalUrl(sessionManager, PLAN_URL, PLAN_MARKER);
		sessionManager.appendModeChange("none", { approvedPlanFilePath: PLAN_URL });
		// A turn cut off with its checkpoint open: the resumed session's first request delivers the plan after it.
		sessionManager.appendMessage(userMessage("Explore from a checkpoint."));
		sessionManager.appendMessage(
			assistantMessage(
				[{ type: "toolCall", id: "call_checkpoint", name: "checkpoint", arguments: { goal: "plan" } }],
				{
					stopReason: "toolUse",
				},
			),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call_checkpoint",
			toolName: "checkpoint",
			content: [{ type: "text", text: "checkpoint:plan" }],
			details: { startedAt: "2026-01-01T00:00:00.000Z" },
			isError: false,
			timestamp: Date.now(),
		});
		const { session, mock } = harness.create({
			sessionManager,
			messages: sessionManager.buildSessionContext().messages,
			tools: [rewindTool as AgentTool],
			agent: { convertToLlm },
			mock: {
				responses: [
					{
						content: [{ type: "toolCall", id: "call_rewind", name: "rewind", arguments: { report: "done" } }],
						stopReason: "toolUse",
					},
					{ content: ["DONE"] },
					{ content: ["DONE"] },
				],
			},
		});

		await session.prompt("Go on.");
		await session.prompt("Start on the plan.");

		expect(mock.calls.map(call => copiesIn(call.context.messages, PLAN_MARKER))).toEqual([1, 0, 1]);
	});
});
