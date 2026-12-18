import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

/**
 * An advisor batch is a refusal operation of its own (`refusal-scope.ts`): its sends and its tools run in the
 * batch's scope, never in the primary turn's. The advisor's drain starts inside the primary's turn-end hook, so
 * without its own run scope the advisor's tools would read, and arm, the primary turn's scope. Synthetic refusals
 * only: every request goes through pi-ai's `streamSimple`, so the model-call checkpoint sees it.
 */
const CYBER: MockResponse = {
	stopReason: "error",
	errorMessage: "cyber_policy: This content was flagged for possible cybersecurity risk.",
};

const hasToolResult = (context: { messages: Array<{ role: string }> }) =>
	context.messages.some(message => message.role === "toolResult");

describe("an advisor batch's refusal scope", () => {
	let session: AgentSession | undefined;
	const tempDir = TempDir.createSync("@advisor-refusal-scope-");

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
	});

	/**
	 * A session on an OpenAI primary that calls a no-op tool once, with one advisor whose sends `advisorAnswer`
	 * answers per model and whose `read` tool asks an OpenAI vision model (`vision`).
	 */
	function start(options: {
		vision: MockResponse;
		advisorModels: Model[];
		advisorAnswer: (model: Model, context: { messages: Array<{ role: string }> }) => MockResponse;
		chains?: Record<string, string[]>;
	}) {
		registerMockApi();
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("openai-codex", "test-key");
		const primary = createMockModel({
			provider: "openai",
			id: "gpt-5.5",
			handler: context =>
				hasToolResult(context)
					? { content: ["primary done"] }
					: { content: [{ type: "toolCall", id: "noop_1", name: "noop", arguments: {} }] },
		});
		expect(primary.identity.class).toBe("openai");
		const vision = createMockModel({ provider: "openai", id: "gpt-5.5", handler: options.vision });
		const advisorMocks = new Map(
			options.advisorModels.map(model => [
				`${model.provider}/${model.id}`,
				createMockModel({
					provider: model.provider,
					id: model.id,
					handler: context => options.advisorAnswer(model, context),
				}),
			]),
		);
		const read: AgentTool = {
			name: "read",
			label: "Read",
			description: "Reads a file; an image question asks a vision model",
			parameters: type({}),
			execute: async () => {
				const reply = await streamSimple(vision, {
					messages: [{ role: "user", content: "what is in this image?", timestamp: 0 }],
				}).result();
				return { content: [{ type: "text", text: reply.stopReason }] };
			},
		};
		const noop: AgentTool = {
			name: "noop",
			label: "Noop",
			description: "Does nothing",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const [advisorModel] = options.advisorModels;
		if (!advisorModel) throw new Error("Expected an advisor model");
		const settings = Settings.isolated({
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			"contextPromotion.enabled": false,
			"retry.maxRetries": 0,
			"retry.modelFallback": true,
			"retry.fallbackChains": options.chains ?? {},
			modelRoles: { advisor: `${advisorModel.provider}/${advisorModel.id}` },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primary, systemPrompt: [], tools: [noop] },
			streamFn: (_model, context, streamOptions) => streamSimple(primary, context, streamOptions),
		});
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorTools: fixedAdvisorTools(read),
			advisorStreamFn: (requestModel, context, streamOptions) => {
				const mock = advisorMocks.get(`${requestModel.provider}/${requestModel.id}`);
				if (!mock) throw new Error(`Unexpected advisor model ${requestModel.provider}/${requestModel.id}`);
				return streamSimple(mock, context, streamOptions);
			},
		});
		session = live;
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const advisor = live.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent");
		advisor.setModel(advisorModel);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([primary, ...options.advisorModels]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		return { live, primary, vision, advisorMocks };
	}

	it.each([
		["refused with cyber_policy", true],
		["answered (control)", false],
	])(
		"the primary's next OpenAI send goes through after an advisor tool's OpenAI call is %s",
		async (_label, refused) => {
			const claude = createMockModel({ provider: "anthropic", id: "claude-sonnet-4-5" });
			const { live, primary, vision } = start({
				vision: refused ? CYBER : { content: ["an image of a cat"] },
				advisorModels: [claude],
				advisorAnswer: (_model, context) =>
					hasToolResult(context)
						? { content: ["advisor reviewed"] }
						: { content: [{ type: "toolCall", id: "read_1", name: "read", arguments: {} }] },
			});

			await live.prompt("start");
			await live.waitForIdle();

			expect(vision.calls).toHaveLength(1);
			// The advisor's tool refusal belongs to the advisor batch, never to the primary's turn.
			expect(primary.calls).toHaveLength(2);
			expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
		},
	);

	it("skips the batch's later OpenAI tool call after the batch's own send is refused with cyber_policy", async () => {
		const codex = getBundledModel("openai-codex", "gpt-5.6-sol");
		const claude = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!codex || !claude) throw new Error("Expected the bundled advisor models");
		expect(codex.identity.class).toBe("openai");
		expect(claude.identity.class).toBe("anthropic");
		const batchReviewed = Promise.withResolvers<void>();
		const { live, primary, vision, advisorMocks } = start({
			vision: { content: ["an image of a cat"] },
			advisorModels: [codex, claude],
			chains: { "openai-codex/gpt-5.6-sol": ["anthropic/claude-haiku-4-5"] },
			advisorAnswer: (model, context) => {
				if (model.provider === "openai-codex") return CYBER;
				if (!hasToolResult(context)) {
					return { content: [{ type: "toolCall", id: "read_1", name: "read", arguments: {} }] };
				}
				batchReviewed.resolve();
				return { content: ["advisor reviewed"] };
			},
		});

		await live.prompt("start");
		// The advisor reviews in the background: the batch walks to Claude after the primary's turn.
		await batchReviewed.promise;
		await live.waitForIdle();

		// The batch walked from the refused OpenAI advisor to Claude, whose `read` call ran in the batch's scope.
		expect(advisorMocks.get("openai-codex/gpt-5.6-sol")?.calls).toHaveLength(1);
		expect(advisorMocks.get("anthropic/claude-haiku-4-5")?.calls.length).toBeGreaterThan(0);
		expect(vision.calls).toHaveLength(0);
		// The primary's turn is untouched by the batch's refusal.
		expect(primary.calls).toHaveLength(2);
		expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
	});
});
