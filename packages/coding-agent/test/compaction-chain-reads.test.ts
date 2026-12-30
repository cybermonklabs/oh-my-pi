import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, type Context, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Compaction reads the whole chain: a session's compaction uses a method every route of its requested model's
 * candidates reads, and a threshold every one of them fits. The case: a session on openai/gpt-6.2-sol (a window
 * of 922k) with the default compaction order (`remote` first) and a history of about 90k tokens, far under GPT's
 * threshold. With the chain -> anthropic/claude-opus-5-5 (a window of 64k here), Claude's threshold applies and
 * OpenAI's remote compaction, which Claude cannot read, is passed over; with a chain of OpenAI models only, the
 * remote method stays. Synthetic providers only, through pi-ai's real `streamSimple`.
 */
const MOCK_API_SOURCE = "test/compaction-chain-reads";
const GPT = { provider: "openai", id: "gpt-6.2-sol" } as const;
const GPT_SMALL = { provider: "openai", id: "gpt-6.2-sol-small" } as const;
const CLAUDE = { provider: "anthropic", id: "claude-opus-5-5" } as const;
const SMALL_WINDOW = 64_000;
// GPT declares text input only, so the default order's snapcompact (an image archive) does not apply to it and
// the first local method that runs is the handoff, a text document every route reads.
const MODELS_YML = `providers:
  openai:
    baseUrl: https://api.openai.com/v1
    api: openai-responses
    apiKey: openai-test-key
    models:
      - {id: ${GPT.id}, name: GPT-6.2 Sol, reasoning: true, input: [text], contextWindow: 922000, maxTokens: 128000, cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}}
      - {id: ${GPT_SMALL.id}, name: GPT-6.2 Sol Small, reasoning: true, input: [text], contextWindow: ${SMALL_WINDOW}, maxTokens: 16000, cost: {input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1}}
  anthropic:
    modelOverrides:
      ${CLAUDE.id}:
        contextWindow: ${SMALL_WINDOW}
`;
const TURNS = 200;
const FACT = "HISTORY-FACT";
const PROMPT = "Go on with the proof";
// A handoff document needs its `## Goal` section: one without it is rejected and maintenance tries the next method.
const HANDOFF_DOCUMENT = "## Goal\nHandoff: the proof is half done; the next lemma is the bound.";

/** `turns` GPT turns of plain history, about 90k tokens: over a 64k window, far under a 922k one. */
function seedHistory(sessionManager: SessionManager, gpt: Model): void {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	const reply = (text: string, input: number): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: gpt.api,
		provider: gpt.provider,
		model: gpt.id,
		stopReason: "stop",
		usage: {
			input,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	});
	for (let i = 0; i < TURNS; i++) {
		sessionManager.appendMessage({ role: "user", content: `${FACT} ${i}: ${filler}`, timestamp: Date.now() });
		sessionManager.appendMessage(reply(`reply ${i}: ${filler}`, 1_000 + i * 450));
	}
}

const countFacts = (text: string): number => text.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0;
/** A rough token count of a request: 4 characters a token, which overcounts English prose. */
const roughTokens = (context: Context): number => Math.ceil(JSON.stringify(context).length / 4);

describe("compaction the chain reads", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		tempDir = TempDir.createSync("@pi-compaction-chain-reads-");
		fs.writeFileSync(path.join(tempDir.path(), "models.yml"), MODELS_YML);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
		unregisterCustomApis(MOCK_API_SOURCE);
	});

	function find(route: { provider: string; id: string }): Model {
		const model = modelRegistry.find(route.provider, route.id);
		if (!model) {
			const error = modelRegistry.getError();
			throw new Error(`Expected ${route.provider}/${route.id} in the registry. ${error ? String(error) : ""}`);
		}
		return model;
	}

	/** Summaries call the provider directly; each records the model and whether it was the remote method. */
	function stubSummaries(): Array<{ model: Model; remote: boolean }> {
		const summaries: Array<{ model: Model; remote: boolean }> = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
			summaries.push({ model, remote: preparation.settings.remoteEnabled === true });
			return {
				summary: `SUMMARY by ${model.provider}`,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			};
		});
		return summaries;
	}

	/** A session on GPT over the seeded history with `chain` as GPT's fallback chain; every request is recorded. */
	function startSession(chain: string[]): {
		live: AgentSession;
		requests: Array<{ route: string; context: Context }>;
	} {
		const gpt = find(GPT);
		expect(gpt.input).toEqual(["text"]);
		const requests: Array<{ route: string; context: Context }> = [];
		const mocks = new Map<string, MockModel>();
		const mockFor = (model: Model): MockModel => {
			const route = `${model.provider}/${model.id}`;
			let mock = mocks.get(route);
			if (!mock) {
				mock = createMockModel({
					provider: model.provider,
					id: model.id,
					handler: context => {
						requests.push({ route, context });
						return { content: [HANDOFF_DOCUMENT] };
					},
				});
				mocks.set(route, mock);
			}
			return mock;
		};
		const sessionManager = SessionManager.inMemory();
		seedHistory(sessionManager, gpt);
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model: gpt,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		const gptRoute = `${gpt.provider}/${gpt.id}`;
		const settings = Settings.isolated({
			"compaction.enabled": true,
			// No background speculation: the pass before the prompt compacts in line, so the test sees it.
			"compaction.asyncEnabled": false,
			"retry.modelFallback": true,
			"retry.fallbackChains": chain.length > 0 ? { [gptRoute]: chain } : {},
		});
		settings.setModelRole("default", gptRoute);
		const live = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			sideStreamFn: (model, context, streamOptions) => streamSimple(mockFor(model), context, streamOptions),
		});
		session = live;
		return { live, requests };
	}

	const compactions = (live: AgentSession) =>
		live.sessionManager.getBranch().filter(entry => entry.type === "compaction");

	it("a chain that holds Claude compacts with a method Claude reads, at a threshold Claude fits", async () => {
		const claude = find(CLAUDE);
		expect(claude.contextWindow).toBe(SMALL_WINDOW);
		const summaries = stubSummaries();
		const { live, requests } = startSession([`${CLAUDE.provider}/${CLAUDE.id}`]);

		await live.prompt(PROMPT);
		await live.waitForIdle();

		// The history is far under GPT's threshold, but over Claude's: it was compacted before the prompt went out.
		const [compaction] = compactions(live);
		expect(compaction?.type).toBe("compaction");
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
		// Not OpenAI's remote compaction, which Claude cannot read: the first local method of the default order.
		expect(compaction.method).toBe("handoff");
		expect(JSON.stringify(compaction.preserveData ?? {})).not.toContain("openaiRemoteCompaction");
		expect(summaries.filter(summary => summary.remote)).toEqual([]);
		// Claude reads the context the session goes on with, and it fits Claude.
		expect(live.buildDisplaySessionContext(claude).messages).toEqual(live.buildDisplaySessionContext().messages);
		const sent = requests.at(-1);
		expect(sent?.route).toBe(`${GPT.provider}/${GPT.id}`);
		const sentText = JSON.stringify(sent!.context.messages);
		expect(sentText).toContain(PROMPT);
		expect(countFacts(sentText)).toBeLessThan(TURNS / 4);
		expect(roughTokens(sent!.context)).toBeLessThan(SMALL_WINDOW * 0.75);
	});

	it("a chain of OpenAI models only keeps the remote method", async () => {
		const summaries = stubSummaries();
		const { live } = startSession([`${GPT_SMALL.provider}/${GPT_SMALL.id}`]);

		await live.prompt(PROMPT);
		await live.waitForIdle();

		// The smaller OpenAI route's threshold applies, and every route of the chain reads OpenAI's remote compaction.
		const [compaction] = compactions(live);
		expect(compaction?.type === "compaction" && compaction.method).toBe("remote");
		expect(summaries.map(summary => [summary.model.provider, summary.remote])).toEqual([["openai", true]]);
	});

	it("with no chain, GPT's own threshold applies: the same history is not compacted", async () => {
		stubSummaries();
		const { live, requests } = startSession([]);

		await live.prompt(PROMPT);
		await live.waitForIdle();

		expect(compactions(live)).toEqual([]);
		expect(countFacts(JSON.stringify(requests.at(-1)?.context.messages))).toBe(TURNS);
	});
});
