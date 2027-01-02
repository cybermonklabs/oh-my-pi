import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as gateway from "@oh-my-pi/pi-ai/auth-gateway";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runAuthGatewayStdio } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { releaseCompletionHandles, runEvalCompletion } from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { runEvalStatus, runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import * as rpcInput from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { generateCommitMessage } from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import * as searchProvider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchOpenAIResponses } from "@oh-my-pi/pi-coding-agent/web/search/providers/openai";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/**
 * A text that OpenAI refused with `cyber_policy` goes to no second OpenAI model in the side requests that walk a
 * model list of their own: judgments, `completion()` in eval, web search, titles, commit messages, memory
 * completions and the `auth-gateway stdio` selector. Each walks past the other OpenAI models (`refusal-walk.ts`) and
 * still asks a model of another family; with none left, the refusal is the result. A refusal that arrives inside a
 * stream keeps its code, so the walk does not depend on its sentence. Control: an ordinary failure still walks to the
 * next OpenAI model. Synthetic refusals, fake keys, stubbed model calls and fetches only.
 */

function bundled(provider: string, id: string): Model<Api> {
	const model = getBundledModel(provider as never, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

/** Two OpenAI models on two providers, and Claude. */
const OPENAI = bundled("openai", "gpt-6.1-sol");
const CODEX = bundled("openai-codex", "gpt-6-luna");
const CLAUDE = bundled("anthropic", "claude-sonnet-4-6");
const ref = (model: Model<Api>) => `${model.provider}/${model.id}`;

/** A failed reply as `finalize` leaves OpenAI's refusal: the code in a code position. */
const REFUSAL = "400 This content was flagged for possible cybersecurity risk. (code=cyber_policy)";
/** A failure that judges nothing about the content. */
const ORDINARY = "400 Invalid request: unsupported parameter";

type Outcome = "refuse" | "throw-refusal" | "fail" | "answer";

function message(model: Model<Api>, text: string, errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: errorMessage ? [] : [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 3,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 4,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: errorMessage ? "error" : "stop",
		...(errorMessage ? { errorStatus: 400, errorMessage } : {}),
		timestamp: Date.now(),
	};
}

/**
 * Stubs `completeSimple`: `outcomeOf(model)` picks each reply; an answer is `text`. Returns the `provider/id` of every
 * model asked, in order.
 */
function stubModels(outcomeOf: (model: Model<Api>) => Outcome, text: string): string[] {
	const asked: string[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
		asked.push(ref(model));
		switch (outcomeOf(model)) {
			case "refuse":
				return message(model, "", REFUSAL);
			case "throw-refusal":
				throw new Error(REFUSAL);
			case "fail":
				return message(model, "", ORDINARY);
			case "answer":
				return message(model, text);
		}
	});
	return asked;
}

/** Both OpenAI models fail with `first`; Claude answers. */
const openAiThen = (first: Outcome) => (model: Model<Api>) => (model.provider === CLAUDE.provider ? "answer" : first);
/** The control: the first OpenAI model fails for a reason that judges nothing; every other model answers. */
const firstFailsOrdinarily = (model: Model<Api>): Outcome => (ref(model) === ref(OPENAI) ? "fail" : "answer");

afterEach(() => {
	vi.restoreAllMocks();
});

describe("judgment chain", () => {
	function judge(chain: Model<Api>[]) {
		const authStorage = createInMemoryAuthStorage();
		for (const model of chain) authStorage.keys.setRuntime(model.provider, "test-key");
		const registry = new ModelRegistry(authStorage, "/nonexistent/refusal-walk-models.yml");
		vi.spyOn(registry, "getAvailable").mockReturnValue([...chain]);
		const settings = Settings.isolated({
			modelRoles: { judge: ref(chain[0]!) },
			"retry.fallbackChains": { judge: chain.slice(1).map(ref) },
		});
		const request = {
			state: "rename a local",
			questions: { level: { type: "choice" as const, instructions: "Pick.", criteria: { low: "a", high: "b" } } },
		};
		return () => new ChainJudge({ settings, registry, purpose: "test" }).judge(request);
	}

	it("walks past the second OpenAI judge to Claude after a cyber_policy refusal", async () => {
		const asked = stubModels(openAiThen("refuse"), "level: low");
		const result = await judge([OPENAI, CODEX, CLAUDE])();
		expect(result.answers.level.choice).toBe("low");
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("ends the judgment with the refusal when only OpenAI judges are left", async () => {
		const asked = stubModels(openAiThen("throw-refusal"), "level: low");
		await expect(judge([OPENAI, CODEX])()).rejects.toThrow("cyber_policy");
		expect(asked).toEqual([ref(OPENAI)]);
	});

	it("control: an ordinary failure still walks to the next OpenAI judge", async () => {
		const asked = stubModels(firstFailsOrdinarily, "level: low");
		expect((await judge([OPENAI, CODEX])()).answers.level.choice).toBe("low");
		expect(asked).toEqual([ref(OPENAI), ref(CODEX)]);
	});
});

describe("completion() in eval", () => {
	afterEach(() => {
		releaseCompletionHandles("Main");
	});

	function session(chain: Model<Api>[]): ToolSession {
		const settings = Settings.isolated({
			"task.isolation.enabled": false,
			modelRoles: { smol: ref(chain[0]!) },
			"retry.fallbackChains": { smol: chain.slice(1).map(ref) },
		});
		const apiKey = async () => "test-key";
		const modelRegistry = {
			getAvailable: () => chain,
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				chain.filter(model => providers.has(model.provider)),
			find: (provider: string, id: string) => chain.find(model => model.provider === provider && model.id === id),
			getApiKey: apiKey,
			resolver: () => apiKey,
		} as unknown as ModelRegistry;
		return {
			cwd: process.cwd(),
			settings,
			modelRegistry,
			getActiveModelString: () => ref(chain[0]!),
		} as unknown as ToolSession;
	}

	async function complete(chain: Model<Api>[]) {
		const target = session(chain);
		const { id } = await runEvalCompletion({ prompt: "q", model: "smol" }, { session: target });
		const waited = await runEvalWait({ items: [{ kind: "completion", id }] }, { session: target });
		const attempts = runEvalStatus({ item: { kind: "completion", id } }, { session: target }).attempts ?? [];
		return { snapshot: waited.items[0], attempted: attempts.map(attempt => attempt.model) };
	}

	it("walks past the second OpenAI model to Claude after a cyber_policy refusal", async () => {
		const asked = stubModels(openAiThen("refuse"), "answered on Claude");
		const { snapshot, attempted } = await complete([OPENAI, CODEX, CLAUDE]);
		expect(snapshot).toMatchObject({ status: "completed", text: "answered on Claude" });
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
		expect(attempted).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("fails with the refusal when only OpenAI models are left", async () => {
		const asked = stubModels(openAiThen("throw-refusal"), "unused");
		const { snapshot } = await complete([OPENAI, CODEX]);
		expect(snapshot).toMatchObject({ status: "failed", error: expect.stringContaining("cyber_policy") });
		expect(asked).toEqual([ref(OPENAI)]);
	});

	it("control: an ordinary failure still walks to the next OpenAI model", async () => {
		const asked = stubModels(firstFailsOrdinarily, "answered on Codex");
		const { snapshot } = await complete([OPENAI, CODEX]);
		expect(snapshot).toMatchObject({ status: "completed", text: "answered on Codex" });
		expect(asked).toEqual([ref(OPENAI), ref(CODEX)]);
	});
});

describe("web search", () => {
	let authStorage: AuthStorage;

	beforeEach(async () => {
		await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		for (const provider of ["openai", "openai-codex", "anthropic"]) authStorage.keys.setRuntime(provider, "test-key");
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
	});

	/**
	 * Grounded search on every model: OpenAI's models fail with `failure`, or, given a reply, run the OpenAI
	 * transport against it; Claude answers.
	 */
	async function search(chain: Model<Api>[], failure: Error | (() => Response)) {
		const asked: string[] = [];
		const grounded: searchProvider.SearchProvider = {
			id: "anthropic",
			label: "Grounded",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search: async (params: SearchParams): Promise<SearchResponse> => {
				asked.push(ref(params.model));
				if (params.model.provider === "anthropic") {
					return { provider: "anthropic", sources: [{ title: "Found", url: "https://example.test/found" }] };
				}
				if (failure instanceof Error) throw failure;
				return searchOpenAIResponses({ ...params, fetch: async () => failure() });
			},
		};
		vi.spyOn(searchProvider, "getGroundedSearchProvider").mockResolvedValue(grounded);
		vi.spyOn(searchProvider, "getSearchProvider").mockResolvedValue(grounded);
		const settings = Settings.isolated({
			modelRoles: { web: ref(chain[0]!) },
			"retry.fallbackChains": { web: chain.slice(1).map(ref) },
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		const result = await runSearchQuery({ query: "anything" }, { authStorage, modelRegistry, settings });
		return { asked, text: result.content.map(block => block.text).join("\n"), details: result.details };
	}

	// The wording OpenAI's grounded search gives a 400 (`providers/openai.ts`).
	const refusal = () =>
		new SearchProviderError(
			"openai",
			"OpenAI Responses API rejected the request (400): type=invalid_request_error, code=cyber_policy",
			400,
		);

	it("walks past the second OpenAI-grounded search to Claude after a cyber_policy refusal", async () => {
		const { asked, text } = await search([OPENAI, CODEX, CLAUDE], refusal());
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
		expect(text).toContain("https://example.test/found");
	});

	it("ends the search with the refusal when only OpenAI-grounded searches are left", async () => {
		const { asked, text } = await search([OPENAI, CODEX], refusal());
		expect(asked).toEqual([ref(OPENAI)]);
		expect(text).toContain("cyber_policy");
	});

	it("control: an ordinary failure still walks to the next OpenAI-grounded search", async () => {
		const { asked } = await search([OPENAI, CODEX], new SearchProviderError("openai", ORDINARY, 400));
		expect(asked).toEqual([ref(OPENAI), ref(CODEX)]);
	});

	// A reply that failed at HTTP 200, as the OpenAI transport reads it: no search call ran, so only the code tells.
	const failedAt200 = (code: string) => () =>
		Response.json({ status: "failed", error: { code, message: "Request failed." }, output: [] });

	it("walks past the second OpenAI-grounded search after a cyber_policy refusal that failed at HTTP 200", async () => {
		const { asked, text } = await search([OPENAI, CODEX, CLAUDE], failedAt200("cyber_policy"));
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
		expect(text).toContain("https://example.test/found");
	});

	it("control: an ordinary failure at HTTP 200 still walks to the next OpenAI-grounded search", async () => {
		const { asked } = await search([OPENAI, CODEX, CLAUDE], failedAt200("server_error"));
		expect(asked).toEqual([ref(OPENAI), ref(CODEX), ref(CLAUDE)]);
	});

	/** Each logger call from here to the end of the test. */
	function capturedLog(): unknown[] {
		const calls: unknown[] = [];
		for (const level of ["error", "warn", "info", "debug"] as const) {
			vi.spyOn(logger, level).mockImplementation((message, context) => void calls.push({ level, message, context }));
		}
		return calls;
	}

	// A proxy or OpenAI can put any text in the code, a token-shaped string included.
	it("keeps a token-shaped code of a reply that failed at HTTP 200 out of the result and the log", async () => {
		const token = "sk-proj-Ab12Cd34Ef56";
		const log = capturedLog();
		const { asked, text, details } = await search([OPENAI, CODEX], failedAt200(token));
		expect(asked).toEqual([ref(OPENAI), ref(CODEX)]);
		expect(text).toContain("OpenAI Responses API returned a failed response");
		expect(JSON.stringify({ text, details, log })).not.toContain(token);
	});

	it("control: a cyber_policy reply that failed at HTTP 200 still names its code and ends the walk", async () => {
		const { asked, text, details } = await search([OPENAI, CODEX], failedAt200("cyber_policy"));
		expect(asked).toEqual([ref(OPENAI)]);
		expect(text).toContain("code=cyber_policy");
		expect(JSON.stringify(details)).toContain("code=cyber_policy");
	});

	// A 403 as OpenAI's grounded search receives it: the body's code says whether the content was refused.
	const forbidden = (code: string) => () =>
		Response.json({ error: { message: "Forbidden.", type: "invalid_request_error", code } }, { status: 403 });

	it("names a 403 cyber_policy refusal as a refusal, not as an authorization failure", async () => {
		const { asked, text } = await search([OPENAI, CODEX], forbidden("cyber_policy"));
		expect(asked).toEqual([ref(OPENAI)]);
		expect(text).toContain("cyber_policy");
		expect(text).not.toContain("Check API key");
	});

	it("control: another 403 still reads as an authorization failure", async () => {
		const { text } = await search([OPENAI], forbidden("unsupported_country_region_territory"));
		expect(text).toContain("authorization failed (403). Check API key or base URL.");
	});
});

describe("session titles", () => {
	function title(chain: Model<Api>[]) {
		const registry = {
			getAvailable: () => chain,
			getApiKey: async () => "test-key",
			getApiKeyForProvider: async () => "test-key",
			authStorage: { rotateSessionCredential: async () => false },
			resolver: () => async () => "test-key",
		} as never;
		const settings = Settings.isolated({
			modelRoles: { tiny: ref(chain[0]!) },
			"retry.modelFallback": true,
			"retry.fallbackChains": { [ref(chain[0]!)]: chain.slice(1).map(ref) },
		});
		return generateSessionTitle("Investigate the resolver errors", registry, settings);
	}

	/**
	 * Stubs `completeSimple`: the first OpenAI model fails with `first`, every other model answers a title. Returns the
	 * `provider/id` of every model asked, in order, and the `retryRateLimits` each request carried.
	 */
	function stubTitles(first: "refuse" | "fail") {
		const asked: string[] = [];
		const retries: Record<string, boolean | undefined> = {};
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context, options) => {
			asked.push(ref(model));
			retries[ref(model)] = options?.retryRateLimits;
			if (ref(model) !== ref(OPENAI)) return message(model, "<title>Resolver Errors</title>");
			return message(model, "", first === "refuse" ? REFUSAL : ORDINARY);
		});
		return { asked, retries };
	}

	it("walks past the second OpenAI model to Claude after a cyber_policy refusal", async () => {
		const asked = stubModels(openAiThen("refuse"), "<title>Resolver Errors</title>");
		expect(await title([OPENAI, CODEX, CLAUDE])).toBe("Resolver Errors");
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("leaves the session untitled when only OpenAI models are left", async () => {
		const asked = stubModels(openAiThen("throw-refusal"), "<title>Resolver Errors</title>");
		expect(await title([OPENAI, CODEX])).toBeNull();
		expect(asked).toEqual([ref(OPENAI)]);
	});

	it("control: an ordinary failure still walks to the next OpenAI model", async () => {
		const asked = stubModels(firstFailsOrdinarily, "<title>Resolver Errors</title>");
		expect(await title([OPENAI, CODEX])).toBe("Resolver Errors");
		expect(asked).toEqual([ref(OPENAI), ref(CODEX)]);
	});

	it("after the refusal, Claude keeps its rate-limit retries when only OpenAI models follow it", async () => {
		const { asked, retries } = stubTitles("refuse");
		expect(await title([OPENAI, CLAUDE, CODEX])).toBe("Resolver Errors");
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
		expect(retries[ref(CLAUDE)]).toBeUndefined();
	});

	it("control: with no refusal, Claude fast-fails its rate limit while an OpenAI model follows it", async () => {
		const { asked, retries } = stubTitles("fail");
		expect(await title([OPENAI, CLAUDE, CODEX])).toBe("Resolver Errors");
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
		expect(retries[ref(CLAUDE)]).toBe(false);
	});
});

describe("commit messages", () => {
	function commitMessage(chain: Model<Api>[]) {
		const registry = {
			getAvailable: () => chain,
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as never;
		const settings = Settings.isolated({ modelRoles: { smol: ref(chain[0]!) } });
		return generateCommitMessage("diff --git a/x b/x\n+change\n", registry, settings);
	}

	it("walks past the second OpenAI model to Claude after a cyber_policy refusal", async () => {
		const asked = stubModels(openAiThen("refuse"), "fix scope handling");
		expect(await commitMessage([OPENAI, CODEX, CLAUDE])).toBe("fix scope handling");
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("gives no message when only OpenAI models are left", async () => {
		const asked = stubModels(openAiThen("throw-refusal"), "fix scope handling");
		expect(await commitMessage([OPENAI, CODEX])).toBeNull();
		expect(asked).toEqual([ref(OPENAI)]);
	});

	it("control: an ordinary failure still walks to the next OpenAI model", async () => {
		const asked = stubModels(firstFailsOrdinarily, "fix scope handling");
		expect(await commitMessage([OPENAI, CODEX])).toBe("fix scope handling");
		expect(asked).toEqual([ref(OPENAI), ref(CODEX)]);
	});
});

describe("memory completions", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("@refusal-walk-memory-");
		authStorage = createInMemoryAuthStorage();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		resetMemoryForTests();
		authStorage.close();
		AgentStorage.close();
		tempDir.removeSync();
	});

	/** The managed memory completion over `chain`: the memory role and its fallbacks. */
	async function memoryCompletion(chain: Model<Api>[]) {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "mnemopi",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "smol",
			"mnemopi.autoRetain": false,
			modelRoles: { memory: ref(chain[0]!) },
			"retry.fallbackChains": { memory: chain.slice(1).map(ref) },
		});
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		for (const candidate of [model, ...chain]) authStorage.keys.setRuntime(candidate.provider, "test-key");
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["initial"], tools: [] },
				streamFn: createMockModel({ responses: [{ content: ["ok"] }] }).stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			memoryAgentDir: tempDir.path(),
			memoryTaskDepth: 0,
			createMemoryTools: async () => [],
			toolRegistry: new Map(),
			builtInToolNames: [],
			rebuildSystemPrompt: async () => ({ systemPrompt: ["memory"] }),
		});
		spyOn(session.modelRegistry, "getAvailable").mockReturnValue(chain);
		spyOn(session.modelRegistry, "getApiKeyForProvider").mockResolvedValue(undefined);
		await session.applyMemoryBackend();
		const llm = getMnemopiSessionState(session)!.config.providerOptions.llm;
		const complete = typeof llm === "function" ? llm : llm && "complete" in llm ? llm.complete : undefined;
		if (!complete) throw new Error("Expected the managed memory completion");
		return complete;
	}

	it("walks past the second OpenAI model to Claude after a cyber_policy refusal", async () => {
		const asked = stubModels(openAiThen("refuse"), "Sam works at Globex.");
		const complete = await memoryCompletion([OPENAI, CODEX, CLAUDE]);
		expect(await complete("Remember Sam's employer.")).toBe("Sam works at Globex.");
		expect(asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("gives no completion when only OpenAI models are left", async () => {
		const asked = stubModels(openAiThen("throw-refusal"), "Sam works at Globex.");
		const complete = await memoryCompletion([OPENAI, CODEX]);
		expect(await complete("Remember Sam's employer.")).toBeNull();
		expect(asked).toEqual([ref(OPENAI)]);
	});

	it("control: an ordinary failure still walks to the next OpenAI model", async () => {
		const asked = stubModels(firstFailsOrdinarily, "Sam works at Globex.");
		const complete = await memoryCompletion([OPENAI, CODEX]);
		expect(await complete("Remember Sam's employer.")).toBe("Sam works at Globex.");
		expect(asked).toEqual([ref(OPENAI), ref(CODEX)]);
	});
});

describe("auth-gateway stdio", () => {
	type Answer = "refuse" | "fail" | "reject" | "answer";

	/**
	 * What the gateway's routes answer: OpenAI's refusal as the 400 it names `cyber_policy` in, an upstream failure,
	 * a 400 that is the request's own fault, and a reply.
	 */
	function gatewayAnswer(answer: Answer, model: Model<Api>): Response {
		const error = (status: number, message: string, type: string) =>
			Response.json({ error: { message, type } }, { status });
		switch (answer) {
			case "refuse":
				return error(
					400,
					"Error Code cyber_policy: Your request was declined. (code=cyber_policy)",
					"invalid_request_error",
				);
			case "fail":
				return error(502, "upstream unavailable", "upstream_error");
			case "reject":
				return error(400, "Invalid request: unsupported parameter", "invalid_request_error");
			case "answer":
				return Response.json({
					id: "chatcmpl-1",
					object: "chat.completion",
					model: ref(model),
					choices: [{ index: 0, message: { role: "assistant", content: "Reviewed." }, finish_reason: "stop" }],
				});
		}
	}

	/**
	 * Runs `omp auth-gateway stdio` on `chain` (the first model, falling back to the rest) with the gateway's routes
	 * stubbed by `answerOf`, and sends one chat request naming the first model. Returns the answer, the
	 * `provider/id` of every model the routes were asked for, in order, and the `retryRateLimits` each one was sent
	 * with.
	 */
	async function stdioChat(chain: Model<Api>[], answerOf: (model: Model<Api>) => Answer) {
		const asked: string[] = [];
		const retries: Record<string, boolean | undefined> = {};
		const settings = Settings.isolated({
			"retry.modelFallback": true,
			"retry.fallbackChains": { [ref(chain[0]!)]: chain.slice(1).map(ref) },
		});
		const storage = createInMemoryAuthStorage();
		for (const model of chain) storage.keys.setRuntime(model.provider, "test-key");
		const chatModels = (kind?: string) => (kind === undefined || kind === "chat" ? [...chain] : []);
		vi.spyOn(rpcInput, "claimRpcInput").mockReturnValue(new ReadableStream());
		vi.spyOn(Settings, "init").mockResolvedValue(settings);
		vi.spyOn(sdk, "discoverAuthStorage").mockResolvedValue(storage);
		vi.spyOn(sdk, "loadCliExtensionProviders").mockResolvedValue(undefined as never);
		vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined as never);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockImplementation(chatModels as never);
		vi.spyOn(ModelRegistry.prototype, "getAll").mockImplementation(chatModels as never);
		vi.spyOn(gateway, "createAuthGatewayRouter").mockReturnValue({
			route: async (req: Request, _peer?: string, _x?: unknown, options?: { retryRateLimits?: boolean }) => {
				const { model: key } = (await req.json()) as { model: string };
				const model = chain.find(candidate => formatModelStringWithRouting(candidate) === key);
				if (!model) throw new Error(`Unexpected model ${key}`);
				asked.push(ref(model));
				retries[ref(model)] = options?.retryRateLimits;
				return gatewayAnswer(answerOf(model), model);
			},
			close: () => {},
		} as never);
		let route: ((req: Request) => Promise<Response>) | undefined;
		vi.spyOn(gateway, "serveAuthGatewayStdio").mockImplementation(async options => {
			route = options.route;
		});
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined as never);
		await runAuthGatewayStdio();
		if (!route) throw new Error("Expected the stdio routes");
		const response = await route(
			new Request("http://stdio.invalid/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: ref(chain[0]!), messages: [{ role: "user", content: "Review this." }] }),
			}),
		);
		return { asked, retries, status: response.status, text: await response.text() };
	}

	/** Both OpenAI models refuse; Claude answers `claude`. */
	const refusedThen = (claude: Answer) => (model: Model<Api>) =>
		model.provider === CLAUDE.provider ? claude : "refuse";

	it("walks past the second OpenAI model to Claude after a cyber_policy refusal", async () => {
		const result = await stdioChat([OPENAI, CODEX, CLAUDE], refusedThen("answer"));
		expect(result.status).toBe(200);
		expect(result.asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("answers with the refusal when only OpenAI models are left", async () => {
		const result = await stdioChat([OPENAI, CODEX], refusedThen("answer"));
		expect(result.status).toBe(400);
		expect(result.text).toContain("cyber_policy");
		expect(result.asked).toEqual([ref(OPENAI)]);
	});

	it("answers with the refusal, not a later failure a client would send again, when Claude fails too", async () => {
		const result = await stdioChat([OPENAI, CODEX, CLAUDE], refusedThen("fail"));
		expect(result.status).toBe(400);
		expect(result.text).toContain("cyber_policy");
		expect(result.asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("answers with the refusal, not a later 400 a client would act on, when Claude rejects the request", async () => {
		const result = await stdioChat([OPENAI, CODEX, CLAUDE], refusedThen("reject"));
		expect(result.status).toBe(400);
		expect(result.text).toContain("cyber_policy");
		expect(result.asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
	});

	it("control: an ordinary failure still walks to the next OpenAI model", async () => {
		const result = await stdioChat([OPENAI, CODEX], model => (ref(model) === ref(OPENAI) ? "fail" : "answer"));
		expect(result.status).toBe(200);
		expect(result.asked).toEqual([ref(OPENAI), ref(CODEX)]);
	});

	it("control: a 400 that is the request's own fault is still the answer", async () => {
		const result = await stdioChat([OPENAI, CLAUDE], model => (ref(model) === ref(OPENAI) ? "reject" : "answer"));
		expect(result.status).toBe(400);
		expect(result.asked).toEqual([ref(OPENAI)]);
	});

	it("after the refusal, Claude keeps its rate-limit retries when only OpenAI models follow it", async () => {
		const result = await stdioChat([OPENAI, CLAUDE, CODEX], refusedThen("answer"));
		expect(result.status).toBe(200);
		expect(result.asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
		expect(result.retries[ref(CLAUDE)]).toBeUndefined();
	});

	it("control: with no refusal, Claude fast-fails its rate limit while an OpenAI model follows it", async () => {
		const result = await stdioChat([OPENAI, CLAUDE, CODEX], model =>
			ref(model) === ref(OPENAI) ? "fail" : "answer",
		);
		expect(result.status).toBe(200);
		expect(result.asked).toEqual([ref(OPENAI), ref(CLAUDE)]);
		expect(result.retries[ref(CLAUDE)]).toBe(false);
	});
});

describe("a refusal inside a stream", () => {
	/** OpenAI's refusal in words the sentence check does not know: only the code says what it is. */
	const SENTENCE = "Your request was declined by a safety system.";
	const realCompleteSimple = ai.completeSimple;
	/** The OpenAI model on the Chat Completions wire. */
	const COMPLETIONS = { ...OPENAI, api: "openai-completions" } as Model<Api>;

	/**
	 * The first model's request goes through its real provider to a fetch that answers with `frames`; every other
	 * model answers `text`. Returns the `provider/id` of every model asked, in order.
	 */
	function streamFirst(first: Model<Api>, frames: unknown[], text: string): string[] {
		const asked: string[] = [];
		const body = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("");
		const fetch = async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context, options) => {
			asked.push(ref(model));
			if (ref(model) !== ref(first)) return message(model, text);
			return realCompleteSimple(model, context, { ...options, fetch: fetch as never });
		});
		return asked;
	}

	function commitMessage(chain: Model<Api>[]) {
		const registry = {
			getAvailable: () => chain,
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as never;
		const settings = Settings.isolated({ modelRoles: { smol: ref(chain[0]!) } });
		return generateCommitMessage("diff --git a/x b/x\n+change\n", registry, settings);
	}

	it.each([
		[
			"a Responses error event",
			OPENAI,
			[{ type: "error", error: { type: "invalid_request_error", code: "cyber_policy", message: SENTENCE } }],
		],
		[
			"a Responses failed response",
			OPENAI,
			[
				{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
				{
					type: "response.failed",
					response: { id: "resp_1", status: "failed", error: { code: "cyber_policy", message: SENTENCE } },
				},
			],
		],
		["a Completions error chunk", COMPLETIONS, [{ error: { code: "cyber_policy", message: SENTENCE } }]],
		["a flat Completions error chunk", COMPLETIONS, [{ code: "cyber_policy", message: SENTENCE }]],
	] as const)("walks past the second OpenAI model after %s coded cyber_policy", async (_label, first, frames) => {
		const asked = streamFirst(first, [...frames], "fix scope handling");
		expect(await commitMessage([first, CODEX, CLAUDE])).toBe("fix scope handling");
		expect(asked).toEqual([ref(first), ref(CLAUDE)]);
	});

	it.each([
		[
			"a Responses error event",
			OPENAI,
			[{ type: "error", error: { type: "invalid_request_error", code: "invalid_prompt", message: SENTENCE } }],
		],
		["a Completions error chunk", COMPLETIONS, [{ error: { code: "invalid_prompt", message: SENTENCE } }]],
	] as const)(
		"control: %s with another code is no refusal: the walk goes on to the next OpenAI model",
		async (_label, first, frames) => {
			const asked = streamFirst(first, [...frames], "fix scope handling");
			expect(await commitMessage([first, CODEX, CLAUDE])).toBe("fix scope handling");
			expect(asked).toEqual([ref(first), ref(CODEX)]);
		},
	);
});
