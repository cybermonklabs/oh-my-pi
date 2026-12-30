import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { redactSensitiveCredentials, withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { computeNonMessageTokens, estimateToolSchemaTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function usage(input: number, output = 0, extra: Partial<Usage> = {}): Usage {
	return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: zeroCost, ...extra };
}

function reply(text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return { ...createAssistantMessage(text), model: sonnet().id, timestamp: 1, ...extra };
}

const resultBase = { role: "toolResult" as const, toolName: "read", isError: false, timestamp: 3 };

function toolResult(toolCallId: string, text: string, extra: Partial<ToolResultMessage> = {}): ToolResultMessage {
	return { ...resultBase, toolCallId, content: [{ type: "text", text }], ...extra };
}

function seeded(messages: Message[]): SessionManager {
	const manager = SessionManager.inMemory();
	for (const message of messages) manager.appendMessage(message);
	return manager;
}

function appendUsage(manager: SessionManager, input: number, cost = input, extra: Partial<Usage> = {}): void {
	const { api, provider, model, stopReason } = reply("");
	const spent = usage(input, 0, { cost: { ...zeroCost, total: cost }, ...extra });
	const context = { sessionId: manager.getSessionId(), parentId: manager.getLeafId() };
	manager.appendModelUsage(
		{ purpose: "auto-thinking", role: "smol", api, provider, model, stopReason, usage: spent },
		context,
	);
}

describe("AgentSession session stats", () => {
	afterEach(disposeTestSessions);

	it("includes non-transcript model usage without inflating message counts", () => {
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, 11, 6, { output: 2, cacheRead: 3, totalTokens: 16, reasoningTokens: 1 });

		const stats = createTestSession({ sessionManager }).session.getSessionStats();

		expect(stats.tokens).toEqual({ input: 11, output: 2, reasoning: 1, cacheRead: 3, cacheWrite: 0, total: 16 });
		expect(stats).toMatchObject({ cost: 6, totalMessages: 0, assistantMessages: 0 });
	});

	it("keeps mixed peak and off-peak charges in session and footer totals after resume", async () => {
		const model = getBundledModel("deepseek", "deepseek-v4-flash")!;
		const target = { api: model.api, provider: model.provider, model: model.id };
		const cwd = harnessDir().path();
		const manager = SessionManager.create(cwd, cwd);
		manager.appendMessage({ role: "user", content: "First request", timestamp: 1 });
		for (const [timestamp, input, output] of [
			[Date.parse("2026-09-10T03:59:59Z"), 0.3, 1.2],
			[Date.parse("2026-09-10T04:00:00Z"), 0.15, 0.6],
		]) {
			const cost = { ...zeroCost, input, output, total: input + output };
			manager.appendMessage(reply("Recorded response", { ...target, timestamp, usage: usage(1e6, 1e6, { cost }) }));
		}
		const { session } = createTestSession({ model, sessionManager: manager });
		expect(session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		// The production status line's cumulative usage aggregator.
		expect(manager.getUsageStatistics().cost).toBeCloseTo(2.25, 8);
		await manager.flush();
		await session.dispose();
		await manager.close();

		const options = { initialCwd: cwd, suppressBreadcrumb: true };
		const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, undefined, options);
		onDispose(() => resumed.close());
		expect(createTestSession({ model, sessionManager: resumed }).session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		expect(resumed.getUsageStatistics()).toMatchObject({ input: 2e6, output: 2e6, cost: 2.25 });
	});

	it.each([
		["reset", (manager: SessionManager) => manager.appendResetBoundary()],
		[
			"compaction",
			(manager: SessionManager) => {
				manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
				const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
				manager.appendCompaction("summary", undefined, kept, 100);
			},
		],
	] as const)("excludes model usage outside the latest %s window", (_name, boundary) => {
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, 100);
		boundary(sessionManager);
		appendUsage(sessionManager, 7);

		const { session } = createTestSession({ sessionManager });

		expect(session.getSessionStats()).toMatchObject({ tokens: { total: 7 }, cost: 7 });
	});

	it("preserves authoritative provider occupancy above the local transcript estimate", () => {
		const assistantMessage = reply("ok", { usage: usage(120_000, 2) });
		const { session } = createTestSession({
			messages: [{ role: "user", content: "Hello", timestamp: 1 }, assistantMessage],
		});
		const contextWindow = sonnet().contextWindow!;

		const directUsage = session.getContextUsage();

		// The provider's prompt, and the answer the next request carries on top of it.
		const tokens = 120_000 + session.agent.tokenizer.countMessage(assistantMessage);
		expect(directUsage).toEqual({ tokens, contextWindow, percent: (tokens / contextWindow) * 100 });
		expect(session.getSessionStats().contextUsage).toEqual(directUsage);
	});

<<<<<<< HEAD
	it("does not deduct rewritten history from the provider's occupied context", () => {
		const model = sonnet();
		const message = reply("Answer", {
			usage: usage(400_000, 0, { contextTokens: 55_000, contextTokensSource: "server" }),
			contextSnapshot: { promptTokens: 55_000, nonMessageTokens: 10_000, historyRewriteTokensRemoved: 40_000 },
		});
		const sessionManager = seeded([message]);
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });
		expect(tracker.getServerManagedOccupancy(model)?.tokens).toBe(55_000);

		tracker.rebaseAfterCompaction();
		expect(tracker.getServerManagedOccupancy(model)).toBeUndefined();
	});

	it("charges only post-anchor messages and pending input above a server report", () => {
		const model = sonnet();
		const anchor = reply("Answer", { usage: usage(0, 0, { contextTokens: 50_000 }) });
		const tail: Message = { role: "user", content: "Remember the next task", timestamp: 2 };
		const pending: Message = { role: "user", content: "Start it now", timestamp: 3 };
		const sessionManager = seeded([anchor, tail]);
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });

		expect(tracker.getServerManagedOccupancy(model, [pending])?.tokens).toBe(
			50_000 + agent.tokenizer.countMessage(tail) + agent.tokenizer.countMessage(pending),
		);
	});

	it.each(["aborted", "error"] as const)("keeps the last server report across an %s turn", stopReason => {
		const model = sonnet();
		const anchor = reply("Answer", { usage: usage(0, 0, { contextTokens: 50_000 }) });
		const prompt: Message = { role: "user", content: "Keep going", timestamp: 2 };
		const cut = reply("Partial answer", { timestamp: 3, stopReason, usage: usage(0) });
		const sessionManager = seeded([anchor, prompt, cut]);
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });

		// The rebuilt context leaves the cut turn out, so only the prompt is new to the server.
		expect(tracker.getServerManagedOccupancy(model)?.tokens).toBe(50_000 + agent.tokenizer.countMessage(prompt));
	});

	it.each([
		"estimate",
		"billing only",
		"foreign model",
		"compaction demand",
		"compaction",
		"reset",
		"pending snapshot",
	] as const)("rejects %s as server occupancy rather than reusing older usage", mode => {
		const model = sonnet();
		const anchor = reply("Earlier server response", {
			usage: usage(50_000, 0, { contextTokens: 50_000 }),
		});
		const sessionManager = seeded(mode === "pending snapshot" ? [] : [anchor]);
		switch (mode) {
			case "estimate":
				sessionManager.appendMessage(
					reply("Estimated", {
						timestamp: 2,
						usage: usage(1_000, 0, { contextTokens: 1_000, contextTokensSource: "estimate" }),
					}),
				);
				break;
			case "billing only":
				sessionManager.appendMessage(reply("Billed", { timestamp: 2, usage: usage(1_000) }));
				break;
			case "foreign model":
				sessionManager.appendMessage({ ...anchor, model: "other-model", timestamp: 2 });
				break;
			case "compaction demand":
				sessionManager.appendMessage(
					reply("", { timestamp: 2, stopReason: "error", errorRequiresCompaction: true, usage: usage(0) }),
				);
				break;
			case "compaction":
				sessionManager.appendCompaction("Summary", undefined, sessionManager.getLeafId()!, 50_000);
				break;
			case "reset":
				sessionManager.appendResetBoundary();
				break;
		}
		const { session, agent, modelRegistry } = createTestSession({ model, sessionManager });
		const tracker = new SessionStatsTracker({ session, agent, modelRegistry, sessionManager, model: () => model });
		if (mode === "pending snapshot") {
			tracker.setPendingSnapshot({ promptTokens: 10_000, nonMessageTokens: 0, cutoffCount: 0 });
		}
		expect(tracker.getServerManagedOccupancy(model)).toBeUndefined();
||||||| 571236a1085b
=======
	it.each([
		{ label: "adds the latest answer", override: {}, expected: undefined },
		{ label: "caps generated output", override: { output: 100, totalTokens: 10_100 }, expected: 10_100 },
		{ label: "does not add output to context occupancy", override: { contextTokens: 12_000 }, expected: 12_000 },
		{
			label: "does not add output to total-only usage",
			override: { input: 0, output: 100, totalTokens: 10_100 },
			expected: 10_100,
		},
	])("$label", ({ override, expected }) => {
		const answer = reply("Move the table, then backfill its rows in batches. ".repeat(200), {
			usage: usage(10_000, 5_000, override),
			timestamp: 2,
		});
		const { session, agent } = createTestSession({
			sessionManager: seeded([{ role: "user", content: "Write the migration plan.", timestamp: 1 }, answer]),
		});
		expect(session.getContextUsage()?.tokens).toBe(expected ?? 10_000 + agent.tokenizer.countMessage(answer));
	});

	describe("the anchor answer as the next request replays it", () => {
		const claude = getBundledModel("anthropic", "claude-opus-5-5");
		const bedrock = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
		const ask: Message = { role: "user", content: "Find the call sites.", timestamp: 1 };
		const thinking = {
			type: "thinking",
			thinking: "Check the call sites first.",
			thinkingSignature: "s".repeat(4_000),
		} as const;
		const content: AssistantMessage["content"] = [
			thinking,
			{ type: "text", text: "Reading the file first." },
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
		];
		const read = toolResult("call-1", "export const a = 1;");
		const turn = (
			target: Model,
			blocks: AssistantMessage["content"] = content,
			stopReason: AssistantMessage["stopReason"] = "stop",
			timestamp = 2,
		): AssistantMessage =>
			reply("", {
				api: target.api,
				provider: target.provider,
				model: target.id,
				content: blocks,
				stopReason,
				timestamp,
				usage: usage(10_000, 3_000),
			});

		it.each([
			{ label: "latest Claude API reasoning", target: claude, live: false, reasoning: true },
			{ label: "live Claude API anchor", target: claude, live: true, reasoning: true },
			{ label: "Bedrock strips abandoned signatures", target: bedrock, live: false, reasoning: false },
		])("$label", ({ target, live, reasoning }) => {
			const answer = turn(target);
			const messages = [ask, answer, read];
			const { session, agent } = createTestSession({
				model: target,
				sessionManager: live ? SessionManager.inMemory() : seeded(messages),
				messages,
			});
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 +
					(reasoning ? 3_000 : agent.tokenizer.countMessage(answer, { excludeEncryptedReasoning: true })) +
					agent.tokenizer.countMessage(read),
			);
		});
		it("adds no answer for truncated thinking-only content", () => {
			const { session } = createTestSession({
				model: claude,
				sessionManager: seeded([ask, turn(claude, [thinking], "length")]),
			});
			expect(session.getContextUsage()?.tokens).toBe(10_000);
		});
		it("counts an anchor followed by a surviving aborted turn as an older turn", () => {
			const answer = turn(claude);
			const interrupted = turn(claude, [{ type: "text", text: "Opening a.ts" }], "aborted", 4);
			const messages = [ask, answer, read, interrupted];
			const { session, agent } = createTestSession({ model: claude, sessionManager: seeded(messages), messages });
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 +
					agent.tokenizer.countMessage(answer, { excludeEncryptedReasoning: true }) +
					agent.tokenizer.countMessages([read, interrupted]),
			);
		});
		it("counts the transcript copy when the stored anchor matches only by timestamp", () => {
			const stored = turn(claude, [{ type: "text", text: "Move the table. ".repeat(100) }]);
			const transcribed = { ...stored, content: [{ type: "text" as const, text: "Move the table." }] };
			const { session, agent } = createTestSession({
				model: claude,
				sessionManager: seeded([ask, stored]),
				messages: [ask, transcribed],
			});
			expect(session.getContextUsage()?.tokens).toBe(10_000 + agent.tokenizer.countMessage(transcribed));
		});
		it("does not count malformed calls dropped by replay", () => {
			const text = { type: "text", text: "Writing the plan." } as const;
			const answer = turn(
				claude,
				[
					text,
					{ type: "toolCall", id: "", name: "write", arguments: { path: "plan.md", content: "x".repeat(8_000) } },
				],
				"toolUse",
			);
			const { session, agent } = createTestSession({ model: claude, sessionManager: seeded([ask, answer]) });
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 + agent.tokenizer.countMessage(turn(claude, [text], "toolUse")),
			);
		});

		it.each([claude, bedrock])(
			"counts server results outside the generated-output cap only for their provider: $provider",
			target => {
				const answer = turn(claude, [
					{
						type: "anthropicServerTool",
						block: {
							type: "server_tool_use",
							id: "srvtoolu_1",
							name: "web_search",
							input: { query: "call sites" },
						},
					},
					{
						type: "anthropicServerTool",
						block: {
							type: "web_search_tool_result",
							tool_use_id: "srvtoolu_1",
							content: [
								{
									type: "web_search_result",
									url: "https://example.com/a.ts",
									title: "a.ts",
									encrypted_content: "e".repeat(10_000),
								},
							],
						},
					},
					{ type: "text", text: "The call sites are in a.ts." },
				]);
				answer.usage = usage(10_000, target === claude ? 300 : 3_000);
				const { session, agent } = createTestSession({ model: target, sessionManager: seeded([ask, answer]) });
				const visible = agent.tokenizer.countMessage(answer, { excludeEncryptedReasoning: true });
				const search = new Tokenizer(claude).countMessage(answer) - visible;
				expect(search).toBeGreaterThan(2_000);
				expect(session.getContextUsage()?.tokens).toBe(10_000 + visible + (target === claude ? search : 0));
			},
		);

		it.each([
			[10, false],
			[3, true],
		] as const)("respects prefix binding for a rewrite at %i", (prunedAt, keepsThinking) => {
			expect(claude.thinking?.prefixBinding).toBe(true);
			const earlier = turn(
				claude,
				[{ type: "toolCall", id: "call-0", name: "read", arguments: { path: "b.ts" } }],
				"toolUse",
			);
			const pruned = toolResult("call-0", "[pruned]", { prunedAt });
			const answer = turn(claude, content, "stop", 4);
			const result = { ...read, timestamp: 5 };
			const { session, agent } = createTestSession({
				model: claude,
				sessionManager: seeded([ask, earlier, pruned, answer, result]),
			});
			const visible = agent.tokenizer.countMessage({
				...answer,
				content: answer.content.filter(block => block.type !== "thinking"),
			});
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 + (keepsThinking ? 3_000 : visible) + agent.tokenizer.countMessage(result),
			);
		});

		it.each(["writer", "other"] as const)(
			"respects the session credential %s when counting bound reasoning",
			async account => {
				const storage = await AuthStorage.create(":memory:");
				onDispose(() => storage.close());
				const envKeys = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
				const saved = envKeys.map(key => [key, process.env[key]] as const);
				for (const key of envKeys) delete process.env[key];
				try {
					for (const name of ["writer", "other"])
						await storage.credentials.upsert("anthropic", {
							type: "oauth",
							access: `access-${name}`,
							refresh: `refresh-${name}`,
							expires: Date.now() + 60_000,
							accountId: `account-${name}`,
							email: `${name}@example.com`,
						});
					const accounts = storage.oauth.accounts("anthropic");
					const credentialId = (name: string) => {
						const found = accounts.find(candidate => candidate.accountId === `account-${name}`);
						if (!found) throw new Error(`Expected ${name} account`);
						return found.credentialId;
					};
					const answer = { ...turn(claude), credentialId: credentialId("writer") };
					const { session, agent } = createTestSession({
						model: claude,
						sessionManager: seeded([ask, answer, read]),
						registry: { authStorage: storage, modelRegistry: new ModelRegistry(storage) },
					});
					const sessionId = agent.sessionId;
					if (!sessionId) throw new Error("Expected provider session id");
					expect(storage.sessions.pin("anthropic", sessionId, credentialId(account))).toBe(true);
					const visible = agent.tokenizer.countMessage({
						...answer,
						content: answer.content.filter(block => block.type !== "thinking"),
					});
					expect(session.getContextUsage()?.tokens).toBe(
						10_000 + (account === "writer" ? 3_000 : visible) + agent.tokenizer.countMessage(read),
					);
				} finally {
					for (const [key, value] of saved) {
						if (value === undefined) delete process.env[key];
						else process.env[key] = value;
					}
				}
			},
		);

		it.each([true, false])("counts credential-shaped text under the request redaction policy: %p", secrets => {
			const token = `ghp_${"Ab1".repeat(12)}`;
			const text = `Export GITHUB_TOKEN=${token}, then rerun the release. `.repeat(20);
			const answer = turn(claude, [{ type: "text", text }]);
			const { session, agent } = createTestSession({
				model: claude,
				sessionManager: seeded([ask, answer]),
				settings: { "secrets.enabled": secrets ? "on" : "off" },
			});
			const sent = secrets ? withCredentialRedaction(true, () => redactSensitiveCredentials(text)) : text;
			expect(sent !== text).toBe(secrets);
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 + agent.tokenizer.countMessage({ ...answer, content: [{ type: "text", text: sent }] }),
			);
		});
>>>>>>> 899836acd5f0
	});

	it("treats legacy assistant messages without usage as zero-cost history", async () => {
		// Written before assistant messages carried usage (or provider/model).
		const legacy = { role: "assistant", content: [], timestamp: 2 } as unknown as AssistantMessage;
		const sessionManager = seeded([{ role: "user", content: "Q", timestamp: 1 }, legacy]);
		const { session, agent } = createTestSession({ sessionManager });

		const stats = session.getSessionStats();
		expect(stats.assistantMessages).toBe(1);
		expect(stats.tokens).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
		expect(stats.cost).toBe(0);
		expect(session.lastPromptTokens()).toBe(0);
		expect(session.bridgeContextTokens()).toBe(0);

		// Lifecycle events still flow over the usage-less history.
		const lifecycleEvents: string[] = [];
		const agentEnd = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "turn_start" || event.type === "agent_end") lifecycleEvents.push(event.type);
			if (event.type === "agent_end") agentEnd.resolve();
		});
		agent.emitExternalEvent({ type: "turn_start" });
		agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await agentEnd.promise;
		expect(lifecycleEvents).toEqual(["turn_start", "agent_end"]);
	});

	it.each([true, false])("reconstructs tool-loop context without provider prompt usage (persisted: %p)", persisted => {
		const outputOnly = usage(0, 29);
		const messages: Message[] = [
			{ role: "user", content: "Map the repository architecture.", timestamp: 1 },
			reply("", {
				content: [{ type: "toolCall", id: "read-1", name: "read", arguments: {} }],
				usage: outputOnly,
				stopReason: "toolUse",
				timestamp: 2,
			}),
			toolResult("read-1", "architecture findings\n".repeat(2_000)),
			reply("Done.", {
				usage: outputOnly,
				contextSnapshot: { promptTokens: 29, nonMessageTokens: 0 },
				timestamp: 4,
			}),
		];
		const sessionManager = persisted ? seeded(messages) : SessionManager.inMemory();

		const { session } = createTestSession({ sessionManager, messages });

		expect(session.getContextUsage()?.tokens).toBeGreaterThan(1_000);
	});

	it("aggregates provider credits and concrete routed models", () => {
		const routed = (upstreamModel: string, credits?: Usage["credits"]) =>
			reply("x", { upstreamModel, usage: usage(1, 1, { credits }) });
		const { session } = createTestSession({
			messages: [
				routed("claude-opus-4-6", { cost: 2.5, committedCost: 2, acuCost: 0.25 }),
				routed("claude-opus-4-6", { cost: 1.5, committedCost: 1, acuCost: 0.75 }),
				routed("swe-1-7-medium"),
			],
		});

		const stats = session.getSessionStats();

		expect(stats.credits).toEqual({ cost: 4, committedCost: 3, acuCost: 1 });
		expect(stats.routedModels).toEqual({ "claude-opus-4-6": 2, "swe-1-7-medium": 1 });
	});

	it("counts failed edits by the kind the engine recorded", () => {
		const results: Array<[toolName: string, isError: boolean, details?: object]> = [
			["edit", true, { diff: "", errorKind: "unseen_lines" }],
			["edit", true, { diff: "", errorKind: "stale_tag" }],
			["edit", true, { diff: "", errorKind: "unseen_lines" }],
			// Written before edits recorded a kind.
			["edit", true],
			["edit", false, { diff: "+1|x" }],
			["bash", true, { errorKind: "parse" }],
		];
		const { session } = createTestSession({
			messages: results.map(([toolName, isError, details], i) =>
				toolResult(`call-${i}`, "result", { toolName, isError, details, timestamp: i }),
			),
		});

		expect(session.getSessionStats().editRejections).toEqual({ unseen_lines: 2, stale_tag: 1 });
	});

	it("drops anchored tool schemas after switching to a model that defers them", () => {
		const inlineModel: Model = { ...sonnet(), toolSchemasInContext: true };
		const tool: AgentTool = {
			name: "mcp__catalog__search",
			label: "Search",
			description: "Search account records with detailed filters. ".repeat(2_000),
			parameters: type("object"),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const { session, agent, sessionManager } = createTestSession({ model: inlineModel, tools: [tool] });
		agent.intentTracing = true;
		agent.commitWireTools();
		const schemaTokens = estimateToolSchemaTokens(agent.normalizedTools(), agent.tokenizer);
		const promptTokens = schemaTokens + 1_000;
		const messages: Message[] = [
			{ role: "user", content: "Look up the account.", timestamp: 1 },
			reply("Found it.", {
				usage: usage(promptTokens),
				contextSnapshot: { promptTokens, nonMessageTokens: schemaTokens, toolSchemaTokens: schemaTokens },
				timestamp: 2,
			}),
		];
		for (const message of messages) sessionManager.appendMessage(message);
		agent.replaceMessages(messages);
		const inlineTokens = session.getContextUsage()?.tokens ?? 0;

		agent.setModel({ ...inlineModel, toolSchemasInContext: false });

		expect(inlineTokens).toBeGreaterThanOrEqual(promptTokens);
		expect(session.getContextUsage()?.tokens).toBe(inlineTokens - schemaTokens);
	});

	it("stops anchoring on usage billed under another tokenizer after a model switch", () => {
		const gpt = getBundledModel("openai", "gpt-5")!;
		const { session, agent, sessionManager, settings } = createTestSession({ model: gpt });
		const promptTokens = 500_000;
		const messages: Message[] = [
			{ role: "user", content: "Summarize the benchmark logs.", timestamp: 1 },
			reply("Done.", {
				api: gpt.api,
				provider: gpt.provider,
				model: gpt.id,
				usage: usage(promptTokens),
				timestamp: 2,
			}),
		];
		for (const message of messages) sessionManager.appendMessage(message);
		agent.replaceMessages(messages);

		// Same o200k encoding: the provider count still measures this history.
		agent.setModel(getBundledModel("openai", "gpt-5-mini")!);
		expect(session.getContextUsage()?.tokens).toBe(promptTokens);

		// Claude's encoding counts the same history in other units: the meter recounts it locally.
		agent.setModel(getBundledModel("anthropic", "claude-opus-5-5")!);
		const local =
			computeNonMessageTokens(session, agent.tokenizer, settings.revision) +
			agent.tokenizer.countMessages(agent.state.messages);
		expect(session.getContextUsage()?.tokens).toBe(local);
	});

	it("does not recount tool results a rebuilt Cursor turn's usage already holds (#20510)", () => {
		// Cursor ran the turn's tools server-side, so its reported context holds the results the host stored after it.
		const ids = Array.from({ length: 37 }, (_, i) => `t${i}`);
		const calls = ids.map(id => ({ type: "toolCall" as const, id, name: "bash", arguments: {} }));
		const sessionManager = seeded([
			{ role: "user", content: "go", timestamp: 999 },
			reply("", {
				content: [...calls, { type: "text", text: "done" }],
				api: "cursor-agent",
				provider: "cursor",
				model: "gemini-4-neon",
				usage: usage(0, 0, { contextTokens: 183_384 }),
				timestamp: 1_000,
				completedAt: 100_000,
			}),
			...calls.map(call => toolResult(call.id, "x".repeat(13_558), { toolName: "bash", timestamp: 2_000 })),
		]);

		const model = getBundledModel("cursor", "gemini-4-neon")!;
		expect(createTestSession({ model, sessionManager }).session.getContextUsage()?.tokens).toBe(183_384);
	});
});
