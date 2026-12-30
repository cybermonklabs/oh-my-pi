import { afterEach, expect, it, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import * as providerSend from "@oh-my-pi/pi-coding-agent/session/provider-send";

afterEach(() => {
	vi.restoreAllMocks();
});

const model = buildModel({
	id: "usage-less-row",
	name: "usage-less row",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
});

// A reply that carries no usage (a stub, a transport that reports none) is returned as it came, and adds nothing to
// the session's cost gate: reading its cost must not fail the call.
it("a reply with no usage is returned and adds nothing to the cost gate", async () => {
	const settings = Settings.isolated({ "session.maxCost": 1 });
	const gate = new CostGate(settings, 0.5, () => undefined);
	const reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } as never;
	vi.spyOn(ai, "completeSimple").mockResolvedValue(reply);
	const outcome = await providerSend
		.withSendGates({ costGate: () => gate, settings: () => settings }, () =>
			providerSend.sendComplete(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				undefined,
				providerSend.noConversation("legacy-pi-ai"),
			),
		)
		.then(
			message => message,
			error => String(error),
		);
	expect({ outcome, refused: gate.check() !== undefined }).toEqual({ outcome: reply, refused: false });
});
