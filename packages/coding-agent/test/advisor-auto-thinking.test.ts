import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING, toReasoningEffort } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("advisor auto thinking level", () => {
	let modelRegistry: ModelRegistry;
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

	beforeAll(() => {
		const authStorage = createInMemoryAuthStorage();
		for (const provider of ["anthropic", "google"]) authStorage.keys.setRuntime(provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	let session: AgentSession | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		// The registry is the file's: a quota failure's cooldown must not carry into the next case.
		modelRegistry.clearSuppressedSelectors();
	});

	function newSession(
		streamFn?: Agent["streamFn"],
		settingsOverrides: Parameters<typeof Settings.isolated>[0] = {},
		advisorStreamFn?: Agent["streamFn"],
	): AgentSession {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			...(streamFn ? { streamFn } : {}),
		});
		const settings = Settings.isolated({ "compaction.enabled": false, ...settingsOverrides });
		settings.setModelRole("advisor", `${model.provider}/${model.id}:${AUTO_THINKING}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn,
		});
		return session;
	}

	function enable(s: AgentSession, level: Parameters<AgentSession["setThinkingLevel"]>[0]) {
		s.setThinkingLevel(level);
		expect(s.setAdvisorEnabled(true)).toBe(true);
		const advisor = s.getAdvisorAgent();
		if (!advisor) throw new Error("Expected an advisor agent");
		return advisor;
	}

	async function review(s: AgentSession, prompt = "review this") {
		await s.agent.prompt(prompt);
		expect(await s.waitForAdvisorCatchup(5000)).toBe(true);
	}

	it.each(["off", "auto", "pinned"] as const)(
		"retunes the same live advisor at the boundary when moving to %s",
		async target => {
			const mock = createMockModel({ handler: { content: ["primary complete"] } });
			const s = newSession(mock.stream, {}, mock.stream);
			const initial = target === "pinned" ? AUTO_THINKING : Effort.Low;
			const advisor = enable(s, initial);
			const initialEffort = toReasoningEffort(s.thinkingLevel);
			expect(advisor.state.thinkingLevel).toBe(initialEffort);
			if (initial === AUTO_THINKING) expect(initialEffort).not.toBe(Effort.Medium);
			const setModel = vi.spyOn(advisor, "setModel");
			const invalidate =
				advisor.appendOnlyContext && vi.spyOn(advisor.appendOnlyContext, "invalidateForModelChange");
			const previousMessages = advisor.state.messages.length;
			s.setThinkingLevel(target === "off" ? ThinkingLevel.Off : target === "auto" ? AUTO_THINKING : Effort.Low);
			const expected = target === "off" ? Effort.Medium : toReasoningEffort(s.thinkingLevel);
			expect(expected).not.toBe(initialEffort);
			expect(advisor.state.thinkingLevel).toBe(initialEffort);
			await review(s);
			expect(s.getAdvisorAgent()).toBe(advisor);
			expect(advisor.state.thinkingLevel).toBe(expected);
			expect(setModel).not.toHaveBeenCalled();
			expect(invalidate?.mock.calls.length ?? 0).toBe(0);
			expect(advisor.state.messages.length).toBeGreaterThanOrEqual(previousMessages);
			expect(s.formatAdvisorHistoryAsText()).toContain(`Thinking Level: ${expected}`);
			if (target === "off") {
				s.setAdvisorEnabled(false);
				expect(enable(s, ThinkingLevel.Off).state.thinkingLevel).toBe(Effort.Medium);
			}
		},
	);

	function retryingAdvisor(chain: string) {
		const primary = createMockModel({ handler: { content: ["primary complete"] } });
		const mock = createMockModel();
		const wire: string[] = [];
		let failed = false;
		const s = newSession(
			primary.stream,
			{
				"advisor.syncBacklog": "1",
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": { advisor: [chain] },
			},
			(m, context, options) => {
				wire.push(`${m.id}:${options?.reasoning}`);
				if (m.id === model.id && !failed) {
					failed = true;
					mock.push({
						throw: "Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 60s.",
					});
				} else {
					mock.push({ content: ["advisor ok"] });
				}
				return mock.stream(m, context, options);
			},
		);
		vi.spyOn(modelRegistry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const fellBack = Promise.withResolvers<void>();
		s.subscribe(event => {
			if (event.type === "retry_fallback_succeeded") fellBack.resolve();
		});
		return { s, wire, fellBack: fellBack.promise };
	}

	it("retunes an auto advisor after returning from a fixed fallback", async () => {
		const { s, wire, fellBack } = retryingAdvisor("google/gemini-2.5-flash:minimal");
		const advisor = enable(s, Effort.Low);
		await s.agent.prompt("quota failover");
		await fellBack;
		expect(wire).toEqual([`${model.id}:low`, "gemini-2.5-flash:minimal"]);
		s.setThinkingLevel(Effort.High);
		await review(s);
		expect(wire.at(-1)).toBe("gemini-2.5-flash:minimal");
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
		await review(s, "cooldown expired");
		expect(wire.at(-1)).toBe(`${model.id}:high`);
		expect(s.getAdvisorAgent()).toBe(advisor);
	});

	// The revert policy is gone: an advisor serves on its fallback while its model cools and returns to it,
	// at its fixed effort, once the cooldown ends.
	for (const { name, unverified } of [
		{
			name: "follows the primary's level on the fallback and restores fixed effort once the cooldown ends",
			unverified: false,
		},
		{ name: "follows the primary while thinking is unverified", unverified: true },
	] as const) {
		it(`a fixed-effort advisor on an :auto fallback ${name}`, async () => {
			const provider = "meta";
			modelRegistry.registerProvider(provider, {
				api: "openai-completions",
				apiKey: "test-key",
				baseUrl: "https://test.example.com",
				models: [
					{
						id: "fallback",
						name: "Auto fallback",
						reasoning: unverified ? undefined : true,
						input: ["text"],
						supportsTools: true,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 64_000,
					},
				],
			});
			// The advisor runs on a model the primary does not use: a cooldown is the whole tree's, so a failure on
			// a shared model would move the primary off its own route too.
			const advisorModel = getBundledModel("anthropic", "claude-haiku-4-5");
			if (!advisorModel) throw new Error("Expected bundled anthropic/claude-haiku-4-5 to exist");
			const primary = createMockModel({ handler: { content: ["primary complete"] } });
			const advisorMock = createMockModel();
			const wire: Array<{ id: string; reasoning: Effort | undefined }> = [];
			let failed = false;
			const s = newSession(
				primary.stream,
				{
					"advisor.syncBacklog": "1",
					"retry.baseDelayMs": 5,
					"retry.fallbackChains": { advisor: [`${provider}/fallback:auto`] },
				},
				(m, context, options) => {
					wire.push({ id: m.id, reasoning: options?.reasoning });
					if (m.id === advisorModel.id && !failed) {
						failed = true;
						advisorMock.push({
							throw: "Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 60s.",
						});
					} else {
						advisorMock.push({ content: ["advisor ok"] });
					}
					return advisorMock.stream(m, context, options);
				},
			);
			vi.spyOn(modelRegistry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			s.settings.setModelRole("advisor", `${advisorModel.provider}/${advisorModel.id}:low`);
			s.setThinkingLevel(Effort.High);
			expect(s.setAdvisorEnabled(true)).toBe(true);
			const advisor = s.getAdvisorAgent();
			if (!advisor) throw new Error("Expected advisor Agent to be live");
			const fellBack = Promise.withResolvers<void>();
			s.subscribe(event => {
				if (event.type === "retry_fallback_succeeded") fellBack.resolve();
			});

			await s.agent.prompt("fall back from fixed effort to auto");
			await fellBack.promise;
			expect(wire).toEqual([
				{ id: advisorModel.id, reasoning: Effort.Low },
				{ id: "fallback", reasoning: Effort.High },
			]);

			s.setThinkingLevel(Effort.Medium);
			await review(s);
			expect(wire.at(-1)).toEqual({ id: "fallback", reasoning: Effort.Medium });
			expect(s.getAdvisorAgent()).toBe(advisor);

			vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
			await s.agent.prompt("restore the fixed-effort advisor");
			expect(await s.waitForAdvisorCatchup(5000)).toBe(true);
			expect(wire.at(-1)).toEqual({ id: advisorModel.id, reasoning: Effort.Low });
		});
	}
});
