import { expect, it } from "bun:test";
import { sendOperatorMessage } from "@oh-my-pi/pi-coding-agent/registry/agent-chat";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";

// If this regresses, the Agent Hub shows a message as sent that the agent's session dropped.
it("rejects an operator's message that the agent's session refuses", async () => {
	const session = {
		prompt: async (_text: string, options: { streamingBehavior: "steer"; throwOnDrop?: boolean }) => {
			if (options.throwOnDrop) throw new PromptDroppedError();
			return true;
		},
	};
	const lifecycle = { ensureLive: async () => session };
	await expect(sendOperatorMessage("Closing", "one more thing", { lifecycle })).rejects.toBeInstanceOf(
		PromptDroppedError,
	);
});
