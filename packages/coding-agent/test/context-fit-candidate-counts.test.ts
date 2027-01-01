import { expect, it } from "bun:test";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const active = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
const settled = "settled history ".repeat(500);
const usage = {
	input: 0,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 10,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const answer: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "Answer." }],
	api: active.api,
	provider: active.provider,
	model: active.id,
	usage,
	stopReason: "stop",
	timestamp: 1,
};
const COUNTING_METHODS = ["countTokens", "countMessage", "countMessages"] as const;

it("a fallback candidate that counts unlike the active model keeps one tokenizer across fit checks", () => {
	const messages: AgentMessage[] = [
		{ role: "user", content: settled, timestamp: 0 },
		answer,
		{ role: "user", content: "And then?", timestamp: 2 },
	];
	const agent = new Agent({ initialState: { model: active, systemPrompt: [], tools: [], messages } });
	const sessionManager = SessionManager.inMemory();
	const host = {
		agent,
		settings: Settings.isolated({ "compaction.reserveTokens": 200 }),
		model: () => active,
		messages: () => agent.state.messages,
		nonMessageTokenSource: () => ({}),
		sessionManager,
		buildDisplaySessionContext: (model: Model = active) => sessionManager.buildSessionContext({ model }),
		getContextBreakdown: () => undefined,
		// Stubbed usage adds no answer to the provider's prompt.
		getContextAnswer: () => undefined,
	} as unknown as SessionMaintenanceHost;
	const maintenance = new SessionMaintenance(host);
	const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 200_000 } as Model;

	const prototype = Tokenizer.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const originals = COUNTING_METHODS.map(name => [name, prototype[name]!] as const);
	const counters = new Set<unknown>();
	for (const [name, original] of originals) {
		prototype[name] = function (this: unknown, ...args: unknown[]) {
			counters.add(this);
			return original.apply(this, args);
		};
	}
	try {
		for (let check = 0; check < 3; check++) expect(maintenance.contextFitsModel(claude)).toBe(true);
	} finally {
		for (const [name, original] of originals) prototype[name] = original;
	}
	counters.delete(agent.tokenizer);
	expect(counters.size).toBe(1);
});
