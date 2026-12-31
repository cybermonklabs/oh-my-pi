import { expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	streamedAnswer,
} from "../helpers/anthropic-gateway";

const HANDOFF_DOCUMENT = "## Goal\nGo on with the work";

/**
 * The requests an Anthropic Messages session sends for one turn and then a manual handoff: the gateway answers the
 * turn with text and the handoff with a document.
 */
async function turnThenHandoff(): Promise<{ turn: MessagesRequest; handoff: MessagesRequest }> {
	using dir = TempDir.createSync("@handoff-keeps-cache-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const authStorage = createInMemoryAuthStorage();
	const { requests, restore } = mockGatewayFetch(turn =>
		turn === 1
			? answer(turn)
			: streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: HANDOFF_DOCUMENT }],
					"end_turn",
				),
	);
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.inMemory(dir.path()),
			authStorage,
			modelRegistry,
			model: modelRegistry.find("anthropic", "claude-opus-5-5"),
			settings: Settings.isolated({
				"retry.enabled": false,
				"compaction.enabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("Start the work");
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			await session.compact(undefined, { mode: "handoff" });
		} finally {
			await session.dispose();
		}
		expect(requests).toHaveLength(2);
		return { turn: requests[0]!, handoff: requests[1]! };
	} finally {
		restore();
		authStorage.close();
	}
}

it("sends a handoff with the tool choice, tools and prompt of the turn before it, so it reads that turn's cache", async () => {
	const { turn, handoff } = await turnThenHandoff();
	expect(turn.tools?.length).toBeGreaterThan(0);
	// Anthropic keys the cached messages on `tool_choice`: a `none` the turn did not send writes them all again.
	expect({ toolChoice: handoff.tool_choice, firstDifference: firstPromptDifference(turn, handoff) }).toEqual({
		toolChoice: turn.tool_choice,
		firstDifference: undefined,
	});
	expect(handoff.thinking).toEqual(turn.thinking);
	expect(handoff.output_config).toEqual(turn.output_config);
}, 60_000);
