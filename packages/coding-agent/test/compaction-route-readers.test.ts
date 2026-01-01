/**
 * Contract: compaction asks for the session's routes (`SessionMaintenanceHost.routeReaders`,
 * a walk that resolves the whole fallback chain) to decide remote compaction only when the
 * compactor's native payload binds its readers — the OpenAI Responses lanes. An Anthropic
 * or Chat Completions compactor leaves a summary every route reads, so reading the
 * compaction policy must not walk the routes. Reading the policy on every turn event with
 * that walk froze session pods running many Anthropic subagents (2026-12-28).
 */
import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
const codex = getBundledModel("openai-codex", "gpt-6.1-sol");

function maintenance(activeModel: Model, routes: Model[]): { maintenance: SessionMaintenance; walks: () => number } {
	let walks = 0;
	const agent = new Agent({ initialState: { model: activeModel, systemPrompt: [], tools: [], messages: [] } });
	const sessionManager = SessionManager.inMemory();
	const host = {
		agent,
		settings: Settings.isolated({
			"compaction.methodOrder": ["remote", "soft", "shake"],
			"compaction.reserveTokens": 200,
		}),
		model: () => activeModel,
		messages: () => agent.state.messages,
		nonMessageTokenSource: () => ({}),
		sessionManager,
		buildDisplaySessionContext: (model: Model = activeModel) => sessionManager.buildSessionContext({ model }),
		getContextUsage: () => undefined,
		getContextAnswer: () => undefined,
		routeReaders: () => {
			walks++;
			return routes;
		},
	} as unknown as SessionMaintenanceHost;
	return { maintenance: new SessionMaintenance(host), walks: () => walks };
}

describe("compaction policy and the session's routes", () => {
	it("an Anthropic compactor reads its policy without walking the routes", () => {
		const { maintenance: m, walks } = maintenance(claude, [claude, codex]);
		for (let i = 0; i < 5; i++) expect(m.contextFitsModel(claude)).toBe(true);
		expect(walks()).toBe(0);
	});

	it("an OpenAI Responses compactor still checks every route", () => {
		const { maintenance: m, walks } = maintenance(codex, [codex, claude]);
		expect(m.contextFitsModel(codex)).toBe(true);
		expect(walks()).toBeGreaterThan(0);
	});
});
