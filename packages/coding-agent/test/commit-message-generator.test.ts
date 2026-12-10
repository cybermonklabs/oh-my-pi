import { afterEach, describe, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { generateCommitMessage } from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";
import { provider } from "./helpers/completion-provider";
import { bundled } from "./helpers/model-route-rows";

const DIFF = "diff --git a/x b/x\n+change\n";

const primary = bundled("anthropic", "claude-sonnet-4-5");
const fallback = bundled("anthropic", "claude-haiku-4-5");

/** Two smol candidates, the configured one first. */
function candidates() {
	return {
		registry: {
			getAvailable: () => [primary, fallback],
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as never,
		settings: Settings.isolated({ modelRoles: { smol: `${primary.provider}/${primary.id}` } }),
	};
}

function reply(text: string): AssistantMessage {
	return { stopReason: "stop", content: [{ type: "text", text }] } as AssistantMessage;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("commit message generation", () => {
	// Failure mode: the candidate loop takes the hold's refusal of the first candidate's request for that model's
	// failure and sends the request to the next candidate, which the hold then admits, instead of ending with no
	// message.
	it.each([
		["an Error", new RangeError("Memory changed before this request could be sent")],
		["a string", "service unavailable"],
		["undefined", undefined],
	] as const)("sends no next candidate the request its hold refused once with %s", async (_kind, refusal) => {
		let asked = 0;
		const hold: DispatchHold = () => {
			asked += 1;
			if (asked === 1) throw refusal;
		};
		vi.spyOn(agentPauseGate, "dispatchHold").mockReturnValue(hold);
		const sent = provider(() => reply("fix scope handling"));
		const { registry, settings } = candidates();

		const message = await generateCommitMessage(DIFF, registry, settings);

		expect({ message, sent, asked }).toEqual({ message: null, sent: [], asked: 1 });
	});

	// Control: a genuine failure of the first candidate, an error turn or a thrown error, still moves to the next one.
	it.each([
		[
			"an error turn",
			(): AssistantMessage | Error =>
				({
					stopReason: "error",
					errorMessage: "400 invalid_request_error",
					errorStatus: 400,
					content: [],
				}) as never,
		],
		["a thrown error", (): AssistantMessage | Error => new Error("invalid_request_error: bad request")],
	] as const)("moves to the next candidate after %s from the first (control)", async (_kind, failure) => {
		const sent = provider(model => (model.id === primary.id ? failure() : reply("fix scope handling")));
		const { registry, settings } = candidates();

		const message = await generateCommitMessage(DIFF, registry, settings);

		expect({ message, sent }).toEqual({ message: "fix scope handling", sent: [primary.id, fallback.id] });
	});
});
