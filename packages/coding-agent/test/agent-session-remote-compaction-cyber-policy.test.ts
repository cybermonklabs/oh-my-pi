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
 * A `cyber_policy` refusal ends the one request it answers (`refusal-walk.ts`). A compaction method the command
 * falls back to after OpenAI refused its remote compaction (soft, handoff) sends a new request, which goes to the
 * model it asks for, OpenAI included; only that request's own walk skips OpenAI after OpenAI refuses it. Synthetic
 * refusals only: the remote request answers from a mock fetch, and every side request (the soft summary, the
 * handoff) passes the real model-call checkpoint.
 */
const SENTENCE = "This content was flagged for possible cybersecurity risk.";

function refusedStream(model: Model, errorMessage = `cyber_policy: ${SENTENCE}`): AssistantMessageEventStream {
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
		errorMessage,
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

	async function createSession(
		methodOrder: string[],
		sideSends: string[],
		refusal: (model: Model) => AssistantMessageEventStream = model => refusedStream(model),
		secondOpenAiInChain = false,
	) {
		const nativeCapable = (candidate: Model) =>
			candidate.api === "openai-responses" &&
			candidate.input.includes("text") &&
			(candidate.contextWindow ?? 0) > 0 &&
			compactionModule.shouldUseProviderNativeCompaction(candidate, {
				remoteEnabled: true,
				remoteStreamingV2Enabled: true,
			});
		const model = getTestModel("openai", nativeCapable);
		// A second OpenAI model the remote method can also compact on, after the first in the turn's chain.
		const second = getTestModel("openai", candidate => candidate.id !== model.id && nativeCapable(candidate));
		const settings = Settings.isolated({
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": methodOrder,
			"contextPromotion.enabled": false,
			...(secondOpenAiInChain
				? {
						"retry.fallbackChains": {
							[`${model.provider}/${model.id}`]: [`${second.provider}/${second.id}`],
						},
					}
				: {}),
		});
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime(model.provider, "openai-token");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(secondOpenAiInChain ? [model, second] : [model]);
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			sideStreamFn: (requestModel: Model) =>
				guardModelCall(requestModel, () => {
					sideSends.push(`${requestModel.provider}/${requestModel.id}`);
					return refusal(requestModel);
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

	// The next method is a request of its own: it goes to OpenAI after the remote method's refusal.
	it("a manual /compact [remote, soft] sends the soft summary to OpenAI after the remote refusal", async () => {
		const sideSends: string[] = [];
		const requested: string[] = [];
		const live = await createSession(["remote", "soft"], sideSends);
		mockRemoteRefusal(requested);

		await live.compact().catch(() => {});

		expect(requested.length).toBeGreaterThan(0);
		expect(sideSends.length).toBeGreaterThan(0);
	});

	it.each([
		["remote", "soft"],
		["remote", "handoff"],
	])(
		"an automatic (idle) compaction [%s, %s] sends the next method to OpenAI after the remote refusal",
		async (first, second) => {
			const sideSends: string[] = [];
			const requested: string[] = [];
			const live = await createSession([first, second], sideSends);
			mockRemoteRefusal(requested);

			await live.runIdleCompaction().catch(() => {});

			expect(requested.length).toBeGreaterThan(0);
			expect(sideSends.length).toBeGreaterThan(0);
		},
	);

	// A gateway can relay OpenAI's refusal as a 5xx. The summary's walk still reads it as the refusal: the summary
	// request is not sent again on its route, though a plain 503 would be retried there.
	it("an automatic (idle) compaction [soft] does not resend a summary OpenAI refused behind a 503", async () => {
		const sideSends: string[] = [];
		const live = await createSession(["soft"], sideSends, model =>
			refusedStream(
				model,
				`503 Service Unavailable: upstream error {"code":"cyber_policy","message":"${SENTENCE}"}`,
			),
		);

		await live.runIdleCompaction().catch(() => {});

		// One soft attempt sends its summaries together; none is sent again.
		expect(sideSends.length).toBeGreaterThan(0);
		expect(sideSends.length).toBeLessThanOrEqual(2);
	});

	// The remote method's own walk after OpenAI refuses its request: the refused history goes to no other OpenAI
	// route of that walk, though one can compact remotely too.
	it("a manual /compact [remote] sends a refused remote request to no second OpenAI route", async () => {
		const sideSends: string[] = [];
		const requested: string[] = [];
		const live = await createSession(["remote"], sideSends, undefined, true);
		mockRemoteRefusal(requested);

		await live.compact().catch(() => {});

		expect(requested).toHaveLength(1);
	});

	// A refusal can come with a 403, which reads as an authorization failure too: it is still the refusal, so the
	// summary walk sends the history to no second OpenAI model, and the user is told of the refusal.
	it("a manual /compact [soft] refused at 403 sends the summary to no second OpenAI model", async () => {
		const sideSends: string[] = [];
		const live = await createSession(
			["soft"],
			sideSends,
			model => {
				const events = refusedStream(
					model,
					`403 {"error":{"message":"${SENTENCE}","type":"invalid_request_error","code":"cyber_policy"}}`,
				);
				return events;
			},
			true,
		);

		const error = await live.compact().then(
			() => undefined,
			(caught: unknown) => caught,
		);

		expect(sideSends.length).toBeGreaterThan(0);
		expect(new Set(sideSends).size).toBe(1);
		expect(String(error)).toContain("cyber_policy");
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
 * The same command with Claude after the OpenAI model in its chain. Each summary walk and the handoff's route
 * choice is a request of its own: it starts at OpenAI, and only its own walk passes OpenAI over after OpenAI
 * refuses it. `sideAttempts` records every side request before the model-call checkpoint, `sideSends` each one that
 * went out.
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

	// The soft summary is a new request: it goes to OpenAI after the remote refusal, OpenAI refuses it too, and its
	// own walk summarizes on Claude.
	it("a manual /compact [remote, soft] sends the soft summary to OpenAI, whose refusal walks it to Claude", async () => {
		const requested: string[] = [];
		// No turn chain: a chain holding another family compacts locally and never tries the remote method.
		const { live, claudeRoute, openaiRoute, sideSends } = await createChainSession(
			["remote", "soft"],
			undefined,
			false,
		);
		mockRemoteRefusal(requested);

		const result = await live.compact();

		expect(requested.length).toBeGreaterThan(0);
		expect(result.summary).toContain("claude summary");
		expect(sideSends).toContain(openaiRoute);
		expect(sideSends).toContain(claudeRoute);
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

	// The handoff is a new request: after the remote refusal it chooses the turn model's own OpenAI route and sends;
	// OpenAI refuses it, and with no route of another family left in its walk the handoff ends with that refusal.
	it("an idle compaction [remote, handoff] sends the handoff to OpenAI once after the remote refusal", async () => {
		const requested: string[] = [];
		const { live, openaiRoute, sideSends } = await createChainSession(["remote", "handoff"], undefined, false);
		mockRemoteRefusal(requested);

		await live.runIdleCompaction().catch(() => {});

		expect(requested.length).toBeGreaterThan(0);
		expect(sideSends).toEqual([openaiRoute]);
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

	// The continued turn is a request of its own, and so is each model call its tools make: a tool that asks OpenAI
	// (the read tool's image question, the edit tool's auto-repair) reaches it after the compaction's remote refusal.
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

	// A speculative pre-compaction's refusal is not cached as a failed native speculation: the next compaction
	// command is a new request and tries remote again.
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
