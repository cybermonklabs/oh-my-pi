import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { guardModelCall } from "@oh-my-pi/pi-ai/model-call-guard";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getTestModel } from "./helpers/model-fixtures";
import { assistantMsg, userMsg } from "./utilities";

/**
 * A compaction command is one operation (`refusal-scope.ts`): when OpenAI refuses its first method (remote
 * compaction) with `cyber_policy`, the methods it falls back to (soft, handoff) send the same history to no
 * OpenAI route. Synthetic refusals only: the remote request answers from a mock fetch, and every side request
 * (the soft summary, the handoff) passes the real model-call checkpoint, so a call the guard skips never reaches
 * the counted inner function.
 */
const SENTENCE = "This content was flagged for possible cybersecurity risk.";

function refusedStream(model: Model): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const failure: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: `cyber_policy: ${SENTENCE}`,
		timestamp: Date.now(),
	};
	events.push({ type: "start", partial: failure });
	events.push({ type: "error", reason: "error", error: failure });
	return events;
}

describe("a compaction command after OpenAI refuses its remote compaction with cyber_policy", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-remote-compaction-cyber-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir.removeSync();
	});

	async function createSession(methodOrder: string[], sideSends: string[]) {
		const model = getTestModel(
			"openai",
			candidate =>
				candidate.api === "openai-responses" &&
				candidate.input.includes("text") &&
				(candidate.contextWindow ?? 0) > 0 &&
				compactionModule.shouldUseProviderNativeCompaction(candidate, {
					remoteEnabled: true,
					remoteStreamingV2Enabled: true,
				}),
		);
		const settings = Settings.isolated({
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": methodOrder,
			"contextPromotion.enabled": false,
		});
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime(model.provider, "openai-token");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			sideStreamFn: (requestModel: Model) =>
				guardModelCall(requestModel, () => {
					sideSends.push(`${requestModel.provider}/${requestModel.id}`);
					return refusedStream(requestModel);
				}),
		});
		live.subscribe(() => {});
		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			live.agent.appendMessage(user);
			live.sessionManager.appendMessage(user);
			live.agent.appendMessage(assistant);
			live.sessionManager.appendMessage(assistant);
		}
		session = live;
		return live;
	}

	/** OpenAI's remote compaction refuses with `cyber_policy`; `requested` records each remote request. */
	function mockRemoteRefusal(requested: string[]) {
		const fetchMock: FetchImpl = async input => {
			requested.push(input instanceof Request ? input.url : input.toString());
			return Response.json(
				{ error: { message: SENTENCE, type: "invalid_request_error", code: "cyber_policy" } },
				{ status: 400, statusText: "Bad Request" },
			);
		};
		const originalCompact = compactionModule.compact;
		vi.spyOn(compactionModule, "compact").mockImplementation(
			(preparation, compactionModel, apiKey, customInstructions, signal, options) =>
				originalCompact(preparation, compactionModel, apiKey, customInstructions, signal, {
					...options,
					fetch: fetchMock,
				}),
		);
	}

	it("a manual /compact [remote, soft] sends the soft summary to no OpenAI route", async () => {
		const sideSends: string[] = [];
		const requested: string[] = [];
		const live = await createSession(["remote", "soft"], sideSends);
		mockRemoteRefusal(requested);

		await live.compact().catch(() => {});

		expect(requested.length).toBeGreaterThan(0);
		expect(sideSends).toEqual([]);
	});

	it.each([
		["remote", "soft"],
		["remote", "handoff"],
	])("an automatic (idle) compaction [%s, %s] sends the next method to no OpenAI route", async (first, second) => {
		const sideSends: string[] = [];
		const requested: string[] = [];
		const live = await createSession([first, second], sideSends);
		mockRemoteRefusal(requested);

		await live.runIdleCompaction().catch(() => {});

		expect(requested.length).toBeGreaterThan(0);
		expect(sideSends).toEqual([]);
	});

	// Control: with no refusal before it, the soft method's summary requests reach OpenAI, so the rows above can fail.
	it("a manual /compact [soft] alone sends its summary requests to OpenAI (control)", async () => {
		const sideSends: string[] = [];
		const live = await createSession(["soft"], sideSends);

		await live.compact().catch(() => {});

		expect(sideSends.length).toBeGreaterThan(0);
	});
});

function answerStream(model: Model, text: string, inputTokens = 10): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: inputTokens,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: inputTokens + 5,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	events.push({ type: "start", partial: message });
	events.push({ type: "done", reason: "stop", message });
	return events;
}

/** A reply that calls the `probe` tool once. */
function toolCallStream(model: Model): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "toolCall", id: "call_probe", name: "probe", arguments: {} }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
	events.push({ type: "start", partial: message });
	events.push({ type: "done", reason: "toolUse", message });
	return events;
}

function overflowStream(model: Model): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const failure: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage:
			"context_length_exceeded: This model's maximum context length is 128000 tokens. However, your messages resulted in 400000 tokens.",
		timestamp: Date.now(),
	};
	events.push({ type: "start", partial: failure });
	events.push({ type: "error", reason: "error", error: failure });
	return events;
}

/**
 * The same command with Claude after the OpenAI model in its chain. A summary walk, the handoff's route choice and
 * the turn the command lets go on never meet the send-time guard: the route choice drops the OpenAI routes the
 * command's refusal skips, and the next turn is an operation of its own. `sideAttempts` records every side request
 * before the guard, so an OpenAI route the choice failed to drop shows there.
 */
describe("a compaction command with Claude in the chain, after OpenAI refuses its remote compaction", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-remote-compaction-chain-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir.removeSync();
	});

	async function createChainSession(
		methodOrder: string[],
		turn: (model: Model, send: number) => AssistantMessageEventStream = model => answerStream(model, "answer"),
		withChain = true,
		tools: AgentTool[] = [],
	) {
		const model = getTestModel(
			"openai",
			candidate =>
				candidate.api === "openai-responses" &&
				candidate.input.includes("text") &&
				(candidate.contextWindow ?? 0) > 0 &&
				compactionModule.shouldUseProviderNativeCompaction(candidate, {
					remoteEnabled: true,
					remoteStreamingV2Enabled: true,
				}),
		);
		const claude = getTestModel("anthropic", candidate => candidate.input.includes("text"));
		const openaiRoute = `${model.provider}/${model.id}`;
		const claudeRoute = `${claude.provider}/${claude.id}`;
		const settings = Settings.isolated({
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": methodOrder,
			"contextPromotion.enabled": false,
			// The turn's own chain: off for a row where a turn's overflow must compact instead of walking to Claude.
			"retry.fallbackChains": withChain ? { [openaiRoute]: [claudeRoute] } : {},
		});
		const turnSends: string[] = [];
		const sideAttempts: string[] = [];
		const sideSends: string[] = [];
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			streamFn: requestModel =>
				guardModelCall(requestModel, () => {
					turnSends.push(`${requestModel.provider}/${requestModel.id}`);
					return turn(requestModel, turnSends.length);
				}),
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime(model.provider, "openai-token");
		authStorage.keys.setRuntime(claude.provider, "anthropic-token");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model, claude]);
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			sideStreamFn: (requestModel: Model) => {
				const route = `${requestModel.provider}/${requestModel.id}`;
				sideAttempts.push(route);
				return guardModelCall(requestModel, () => {
					// Past the model-call checkpoint: the request really goes out.
					sideSends.push(route);
					return route === claudeRoute
						? answerStream(requestModel, "claude summary")
						: refusedStream(requestModel);
				});
			},
		});
		live.subscribe(() => {});
		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			live.agent.appendMessage(user);
			live.sessionManager.appendMessage(user);
			live.agent.appendMessage(assistant);
			live.sessionManager.appendMessage(assistant);
		}
		session = live;
		return { live, openaiRoute, claudeRoute, turnSends, sideAttempts, sideSends };
	}

	function mockRemoteRefusal(requested: string[]) {
		const fetchMock: FetchImpl = async input => {
			requested.push(input instanceof Request ? input.url : input.toString());
			return Response.json(
				{ error: { message: SENTENCE, type: "invalid_request_error", code: "cyber_policy" } },
				{ status: 400, statusText: "Bad Request" },
			);
		};
		const originalCompact = compactionModule.compact;
		vi.spyOn(compactionModule, "compact").mockImplementation(
			(preparation, compactionModel, apiKey, customInstructions, signal, options) =>
				originalCompact(preparation, compactionModel, apiKey, customInstructions, signal, {
					...options,
					fetch: fetchMock,
				}),
		);
	}

	it("a manual /compact [remote, soft] summarizes on Claude, with no OpenAI side request", async () => {
		const requested: string[] = [];
		// No turn chain: a chain holding another family compacts locally and never tries the remote method.
		const { live, claudeRoute, openaiRoute, sideAttempts } = await createChainSession(
			["remote", "soft"],
			undefined,
			false,
		);
		mockRemoteRefusal(requested);

		await live.compact();

		expect(requested.length).toBeGreaterThan(0);
		expect(sideAttempts).not.toContain(openaiRoute);
		expect(sideAttempts).toContain(claudeRoute);
	});

	// The manual summary walk itself walks past a refusal: OpenAI refuses the soft summary, and the walk goes on to
	// Claude, the other family configured, instead of ending with the refusal. The refusal reaches the walk as the
	// error it is, never wrapped in a `NativeCompactionError`: the soft method runs with `remoteEnabled: false`
	// (`resolveMethodSettings`), so it sends no provider-native or remote compaction request. The same fetch that
	// refuses a remote request in the row above records none here.
	it("a manual /compact [soft] whose summary OpenAI refuses summarizes on Claude, sending no remote request", async () => {
		const requested: string[] = [];
		const { live, claudeRoute, openaiRoute, sideAttempts, sideSends } = await createChainSession(
			["soft"],
			undefined,
			false,
		);
		mockRemoteRefusal(requested);

		const result = await live.compact();

		expect(result.summary).toContain("claude summary");
		expect(requested).toEqual([]);
		// The OpenAI attempt sends its history and turn-prefix summaries together (in parallel), both before the
		// refusal arrives; neither is sent again, and every request after them goes to Claude.
		expect(sideSends.slice(0, 2)).toEqual([openaiRoute, openaiRoute]);
		expect(sideSends.slice(2).length).toBeGreaterThan(0);
		expect(sideSends.slice(2).every(route => route === claudeRoute)).toBe(true);
		// No later OpenAI attempt reached the checkpoint either: the chooser dropped OpenAI after the refusal.
		expect(sideAttempts.filter(route => route === openaiRoute)).toHaveLength(2);
	});

	// The handoff chooses its one route from the turn model's own routes, which hold no other family here, so after
	// the remote refusal the choice drops OpenAI and the handoff ends with the refusal, sending nothing.
	it("an idle compaction [remote, handoff] chooses no OpenAI route for the handoff after the remote refusal", async () => {
		const requested: string[] = [];
		const { live, openaiRoute, sideAttempts } = await createChainSession(["remote", "handoff"], undefined, false);
		mockRemoteRefusal(requested);

		await live.runIdleCompaction().catch(() => {});

		expect(requested.length).toBeGreaterThan(0);
		expect(sideAttempts).not.toContain(openaiRoute);
		expect(sideAttempts).toEqual([]);
	});

	it("the turn an overflow compaction lets go on reaches OpenAI after the compaction's remote refusal", async () => {
		const requested: string[] = [];
		const { live, openaiRoute, turnSends } = await createChainSession(
			["remote", "soft"],
			(model, send) => (send === 1 ? overflowStream(model) : answerStream(model, "answer after compaction")),
			false,
		);
		mockRemoteRefusal(requested);

		await live.prompt("a question that overflows").catch(() => {});
		await live.waitForIdle();

		expect(requested.length).toBeGreaterThan(0);
		expect(turnSends).toEqual([openaiRoute, openaiRoute]);
	});

	// The continued turn is an operation of its own, and its tools are part of it: a tool that asks OpenAI (the read
	// tool's image question, the edit tool's auto-repair) reaches it after the compaction's remote refusal.
	it("a tool of the turn an overflow compaction lets go on reaches OpenAI after the compaction's remote refusal", async () => {
		const requested: string[] = [];
		let toolAsked = 0;
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Asks a model a question",
			parameters: type({}),
			execute: async () => {
				const asked = getTestModel("openai", candidate => candidate.input.includes("text"));
				const reply = await guardModelCall(asked, () => {
					toolAsked++;
					return answerStream(asked, "tool answer");
				}).result();
				return { content: [{ type: "text", text: reply.stopReason }] };
			},
		};
		const { live, openaiRoute, turnSends } = await createChainSession(
			["remote", "soft"],
			(model, send) =>
				send === 1 ? overflowStream(model) : send === 2 ? toolCallStream(model) : answerStream(model, "done"),
			false,
			[tool],
		);
		mockRemoteRefusal(requested);

		await live.prompt("a question that overflows").catch(() => {});
		await live.waitForIdle();

		expect(requested.length).toBeGreaterThan(0);
		expect(turnSends).toEqual([openaiRoute, openaiRoute, openaiRoute]);
		expect(toolAsked).toBe(1);
	});
	// A speculative pre-compaction is an operation of its own: OpenAI's `cyber_policy` refusal of its remote
	// compaction is not cached as a failed native speculation, so the next compaction command tries remote again.
	it("a later compaction command tries remote again after OpenAI refused a speculative remote compaction", async () => {
		const requested: string[] = [];
		const { live } = await createChainSession(
			["remote", "soft"],
			// The reply reports a prompt in the threshold band, so the session starts a speculative pre-compaction.
			model =>
				answerStream(
					model,
					"an answer near the compaction threshold",
					Math.floor((model.contextWindow ?? 0) * 0.78),
				),
			false,
		);
		mockRemoteRefusal(requested);

		await live.prompt("a question near the threshold");
		await live.waitForIdle();
		for (let i = 0; i < 100 && requested.length === 0; i++) await Bun.sleep(10);
		// Let the speculation's remote attempts settle before the count is read.
		await Bun.sleep(300);
		const speculative = requested.length;
		expect(speculative).toBeGreaterThan(0);

		await live.runIdleCompaction().catch(() => {});

		expect(requested.length).toBeGreaterThan(speculative);
	});
});
