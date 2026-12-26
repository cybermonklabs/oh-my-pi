/**
 * Usage admission for runs started by `prompt()` and by a custom message that triggers a turn runs after
 * `before_agent_start` preparation, on the route the run's first request goes to: before dispatch when the
 * handlers kept the model, and at the run's route choice and the before-model-call admission point, after history
 * reconciliation, when a handler switched models.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AgentBusyError, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import * as memoryBackend from "@oh-my-pi/pi-coding-agent/memory-backend";
import { persistRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	PromptDroppedError,
	SessionBusyError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { COST_GATE_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import {
	type NormalizedCustomMessagePayload,
	USER_INTERRUPT_LABEL,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgSessionMaxCost } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	copiesIn,
	GATEWAY,
	gatewaySessionOptions,
	heldOpen,
	type MessagesRequest,
	mockGatewayFetch,
	toolCallAnswer,
	withoutCacheControl,
} from "../helpers/anthropic-gateway";

const GUIDE = "Always check the active model admission policy before sending a request.";

function twoAnthropicModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: test
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;
}

function openaiAndAnthropicModelsYml(): string {
	return `providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: test
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: test
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`;
}

/** Opus with a 200k window promotes to Sonnet's 1M window on a context overflow. */
function promotingModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: test
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 200000, maxTokens: 128000, contextPromotionTarget: anthropic/claude-sonnet-4-6, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;
}

/** Opus (200k) promotes to Haiku (1M) on a spent window; Sonnet (1M) is another model a switch can pick. */
function threeModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: test
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 200000, maxTokens: 128000, contextPromotionTarget: anthropic/claude-haiku-5-5, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
      - {id: claude-haiku-5-5, name: Claude Haiku 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25}}
`;
}

/** Opus takes images; Sonnet here takes text only, so an image sent to it goes with a vision model's description. */
function textOnlySonnetModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: test
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;
}

/**
 * A session whose last turn on Opus stopped at its length with the window spent: the next prompt's compaction check
 * promotes it to Sonnet. (An overflow error turn does not survive a reload, so it cannot seed this.)
 */
async function seedWindowExhaustedSession(dir: TempDir): Promise<string> {
	const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
	seedManager.appendMessage({ role: "user", content: "Read the whole repository.", timestamp: Date.now() });
	seedManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Reading the first files" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 190_000,
			output: 4_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 194_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "length",
		timestamp: Date.now(),
	});
	await seedManager.flush();
	const sessionFile = seedManager.getSessionFile();
	await seedManager.close();
	if (!sessionFile) throw new Error("Expected a persisted seed session");
	return sessionFile;
}

/** A session whose transcript already holds a reply, on Sonnet 4.6. */
async function seedRepliedSession(dir: TempDir): Promise<string> {
	const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
	seedManager.appendMessage({ role: "user", content: "Look around the repository.", timestamp: Date.now() });
	seedManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "The repository builds with make." }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		usage: {
			input: 1_000,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_020,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await seedManager.flush();
	const sessionFile = seedManager.getSessionFile();
	await seedManager.close();
	if (!sessionFile) throw new Error("Expected a persisted seed session");
	return sessionFile;
}

/** A session of two exchanges on Opus 5.5; a branch at the second question keeps the first exchange. */
async function seedTwoExchangeSession(dir: TempDir): Promise<{ sessionFile: string; secondQuestionId: string }> {
	const reply = (text: string): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 1_000,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_020,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
	seedManager.appendMessage({ role: "user", content: "Retained question.", timestamp: Date.now() });
	seedManager.appendMessage(reply("Retained answer."));
	const secondQuestionId = seedManager.appendMessage({
		role: "user",
		content: "Abandoned question.",
		timestamp: Date.now(),
	});
	seedManager.appendMessage(reply("Abandoned answer."));
	await seedManager.flush();
	const sessionFile = seedManager.getSessionFile();
	await seedManager.close();
	if (!sessionFile) throw new Error("Expected a persisted seed session");
	return { sessionFile, secondQuestionId };
}

function usageHealthFor(inReserve: boolean): ModelUsageHealth {
	const state = inReserve ? "reserve" : "healthy";
	return {
		state,
		accounts: [
			{
				credentialId: 1,
				credentialType: "api_key",
				selected: true,
				state,
				remainingFraction: inReserve ? 0.05 : 0.8,
			},
		],
	};
}
function gatedAnswer(turn: number, release: Promise<void>): Response {
	const encoder = new TextEncoder();
	const head: ReadonlyArray<{ type: string; [key: string]: unknown }> = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	];
	const tail: ReadonlyArray<{ type: string; [key: string]: unknown }> = [
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `seen ${turn}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			controller.enqueue(
				encoder.encode(head.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")),
			);
			await release;
			controller.enqueue(
				encoder.encode(tail.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")),
			);
			controller.close();
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function seedRemoteCompactionSession(
	dir: TempDir,
	fact: string,
	placeholder: string,
	nativeState: string,
): Promise<string> {
	const gptAssistant = (content: AssistantMessage["content"]): AssistantMessage => ({
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.4",
		usage: {
			input: 100,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 110,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
	seedManager.appendMessage({ role: "user", content: fact, timestamp: Date.now() });
	const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted arm64." }]));
	const compactionItem = { type: "compaction", encrypted_content: nativeState };
	seedManager.appendCompaction(placeholder, "Remote compaction", compactedId, 800, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
		},
	});
	seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
	await seedManager.flush();
	const sessionFile = seedManager.getSessionFile();
	await seedManager.close();
	if (!sessionFile) throw new Error("Expected a persisted seed session");
	return sessionFile;
}

describe("prompt and triggered custom message run admission", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	async function runSession(
		dir: TempDir,
		sessionFile: string | undefined,
		steps: (session: AgentSession, requests: MessagesRequest[]) => Promise<void>,
		options: {
			model: [provider: string, id: string];
			extensions: ExtensionFactory[];
			settings?: Record<string, unknown>;
			setupAuth?: (authStorage: AuthStorage) => void;
			reply?: (turn: number) => Response;
			awaitingAssignment?: boolean;
			toolNames?: string[];
			planYoloTarget?: [provider: string, id: string];
			storage?: SessionStorage;
			sessionManager?: SessionManager;
		},
	): Promise<{ requests: MessagesRequest[] }> {
		const { requests, restore } = mockGatewayFetch(turn => options.reply?.(turn) ?? answer(turn));
		cleanups.push(restore);
		const authStorage = createInMemoryAuthStorage();
		options.setupAuth?.(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const [provider, modelId] = options.model;
		const model = modelRegistry.find(provider, modelId);
		if (!model) throw new Error(`Expected gateway model ${provider}/${modelId}`);
		const planYoloTarget = options.planYoloTarget && modelRegistry.find(...options.planYoloTarget);
		const sessionManager =
			options.sessionManager ??
			(sessionFile
				? await SessionManager.open(sessionFile, undefined, options.storage)
				: SessionManager.create(dir.path(), dir.join("sessions"), options.storage));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated(options.settings),
			model,
			toolNames: options.toolNames ?? ["read", "bash"],
			contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with make." }],
			skills: [],
			extensions: options.extensions,
			awaitingAssignment: options.awaitingAssignment,
			planYolo: planYoloTarget ? { target: planYoloTarget } : undefined,
		});
		try {
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			await steps(session, requests);
			return { requests };
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}

	it("refuses a prompt run when before_agent_start switches from a healthy account to one in reserve under fail-closed", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-healthy-to-reserve-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const switchToReserve: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				const reserve = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
				if (!reserve) throw new Error("Expected claude-sonnet-4-6");
				await pi.setModel(reserve);
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				await session.prompt("Switch onto a reserve model");
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchToReserve],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						return usageHealthFor(modelId === "claude-sonnet-4-6");
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalModelId).toBe("claude-sonnet-4-6");
		expect(healthChecks).toContain("claude-sonnet-4-6");
		// The run's route hook passes over the reserve account under fail-closed and ends the run with `no_route`
		// before any request (7aa9816526, 50581373f0), where step 4 refused it with an agent state error.
		expect(finalError).toBeUndefined();
		expect(routeStop).toMatchObject({ code: "no_route", route: "anthropic/claude-sonnet-4-6", retryable: false });
	}, 60_000);

	it("refuses a triggered custom message run when before_agent_start switches from a healthy account to one in reserve under fail-closed", async () => {
		using dir = TempDir.createSync("@pi-custom-admission-healthy-to-reserve-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const switchToReserve: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				const reserve = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
				if (!reserve) throw new Error("Expected claude-sonnet-4-6");
				await pi.setModel(reserve);
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				// The send rejects with the stop its turn ended with (ff99dfd905).
				await expect(
					session.sendCustomMessage(
						{
							customType: "relayed-user",
							content: "Switch onto a reserve model",
							display: true,
							attribution: "user",
						},
						{ triggerTurn: true },
					),
				).rejects.toMatchObject({
					stop: { code: "no_route", route: "anthropic/claude-sonnet-4-6", retryable: false },
				});
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchToReserve],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						return usageHealthFor(modelId === "claude-sonnet-4-6");
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalModelId).toBe("claude-sonnet-4-6");
		expect(healthChecks).toContain("claude-sonnet-4-6");
		// The run's route hook passes over the reserve account under fail-closed and ends the run with `no_route`
		// before any request (7aa9816526, 50581373f0), where step 4 refused it with an agent state error.
		expect(finalError).toBeUndefined();
		expect(routeStop).toMatchObject({ code: "no_route", route: "anthropic/claude-sonnet-4-6", retryable: false });
	}, 60_000);

	it("admits a prompt run when before_agent_start switches from an account in reserve to a healthy model and reconciles history", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-reserve-to-healthy-");
		await Bun.write(dir.join("models.yml"), openaiAndAnthropicModelsYml());
		const FACT = "COMPACTED-FACT: build target is arm64.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state";
		const sessionFile = await seedRemoteCompactionSession(dir, FACT, PLACEHOLDER, NATIVE_STATE);
		const healthChecks: string[] = [];
		const switchToHealthy: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				const claude = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
				if (!claude) throw new Error("Expected claude-opus-5-5");
				await pi.setModel(claude);
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let runError: unknown;
		const { requests } = await runSession(
			dir,
			sessionFile,
			async session => {
				const beforeSwitch = JSON.stringify(session.agent.state.messages);
				expect(beforeSwitch).toContain(PLACEHOLDER);
				expect(beforeSwitch).not.toContain(FACT);
				try {
					await session.prompt("Run this prompt on Claude.");
					await session.waitForIdle();
				} catch (error) {
					runError = error;
				}
			},
			{
				model: ["openai", "gpt-5.4"],
				extensions: [switchToHealthy],
				settings: {
					"compaction.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						return usageHealthFor(modelId === "gpt-5.4");
					});
				},
			},
		);

		// Only the healthy model is read: by the run's route hook when it chooses the route (7aa9816526, 50581373f0),
		// then by step 4 on the route the hook kept.
		expect({ runError, healthChecks }).toEqual({
			runError: undefined,
			healthChecks: ["claude-opus-5-5", "claude-opus-5-5"],
		});
		expect(requests).toHaveLength(1);
		const sent = requests[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-opus-5-5");
		expect(copiesIn(sent.system, GUIDE)).toBe(1);
		const history = JSON.stringify(sent.messages);
		expect(history).toContain(FACT);
		expect(history).toContain("Post-compaction reply.");
		expect(history).toContain("Run this prompt on Claude.");
		expect(history).not.toContain(PLACEHOLDER);
		expect(history).not.toContain(NATIVE_STATE);
	}, 60_000);

	it("admits a triggered custom message run when before_agent_start switches from an account in reserve to a healthy model and reconciles history", async () => {
		using dir = TempDir.createSync("@pi-custom-admission-reserve-to-healthy-");
		await Bun.write(dir.join("models.yml"), openaiAndAnthropicModelsYml());
		const FACT = "COMPACTED-FACT: build target is arm64.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state";
		const sessionFile = await seedRemoteCompactionSession(dir, FACT, PLACEHOLDER, NATIVE_STATE);
		const healthChecks: string[] = [];
		const switchToHealthy: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				const claude = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
				if (!claude) throw new Error("Expected claude-opus-5-5");
				await pi.setModel(claude);
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let runError: unknown;
		const { requests } = await runSession(
			dir,
			sessionFile,
			async session => {
				const beforeSwitch = JSON.stringify(session.agent.state.messages);
				expect(beforeSwitch).toContain(PLACEHOLDER);
				expect(beforeSwitch).not.toContain(FACT);
				try {
					await session.sendCustomMessage(
						{
							customType: "relayed-user",
							content: "Run this custom message on Claude.",
							display: true,
							attribution: "user",
						},
						{ triggerTurn: true },
					);
					await session.waitForIdle();
				} catch (error) {
					runError = error;
				}
			},
			{
				model: ["openai", "gpt-5.4"],
				extensions: [switchToHealthy],
				settings: {
					"compaction.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						return usageHealthFor(modelId === "gpt-5.4");
					});
				},
			},
		);

		// Only the healthy model is read: by the run's route hook when it chooses the route (7aa9816526, 50581373f0),
		// then by step 4 on the route the hook kept.
		expect({ runError, healthChecks }).toEqual({
			runError: undefined,
			healthChecks: ["claude-opus-5-5", "claude-opus-5-5"],
		});
		expect(requests).toHaveLength(1);
		const sent = requests[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-opus-5-5");
		expect(copiesIn(sent.system, GUIDE)).toBe(1);
		const history = JSON.stringify(sent.messages);
		expect(history).toContain(FACT);
		expect(history).toContain("Post-compaction reply.");
		expect(history).toContain("Run this custom message on Claude.");
		expect(history).not.toContain(PLACEHOLDER);
		expect(history).not.toContain(NATIVE_STATE);
	}, 60_000);

	it("keeps a session past its cost cap refused after before_agent_start switches models on a triggered custom message", async () => {
		using dir = TempDir.createSync("@pi-custom-admission-over-cost-cap-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		let switchedTo: string | undefined;
		const switchToSonnet: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
				if (!sonnet) throw new Error("Expected claude-sonnet-4-6");
				await pi.setModel(sonnet);
				switchedTo = ctx.model?.id;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let refusalSpent: number | undefined;
		let refusalMessage: string | undefined;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				session.costGate.record(1.5);
				await session.sendCustomMessage(
					{
						customType: "relayed-user",
						content: "Do not call the provider past the cap",
						display: true,
						attribution: "user",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				finalModelId = session.model?.id;
				refusalSpent = session.costCapRefusal?.spent;
				refusalMessage = session.costCapRefusal?.message;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchToSonnet],
				settings: {
					"session.maxCost": 1,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthFor(false));
				},
			},
		);

		expect(switchedTo).toBe("claude-sonnet-4-6");
		expect(finalModelId).toBe("claude-sonnet-4-6");
		expect(refusalSpent).toBe(1.5);
		expect(refusalMessage).toContain("Cost cap reached");
		expect(requests).toHaveLength(0);
	}, 60_000);

	it("refuses a prompt in a session past its cost cap over the cap, with no usage stop, when its account is in reserve under fail-closed, as once the account is healthy, running no before_agent_start handler", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-over-cost-cap-reserve-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		let inReserve = true;
		const healthChecks: string[] = [];
		let handlerRuns = 0;
		const countsRuns: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				handlerRuns++;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const costNotices: string[] = [];
		const dropped: { text: string; reason?: string }[] = [];
		let afterReserve:
			| {
					refusal: string | undefined;
					stop: AgentSession["lastRouteStop"];
					costNotices: string[];
					dropped: { text: string; reason?: string }[];
			  }
			| undefined;
		let refusalSpent: number | undefined;
		let refusalMessage: string | undefined;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				session.subscribe(event => {
					if (event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE) costNotices.push(event.message);
				});
				session.setPromptDropped(prompt => dropped.push({ text: prompt.text, reason: prompt.reason }));
				session.costGate.record(1.5);
				// The usage check's refusal no longer rejects the prompt: it is the run's, and the gate asked after the
				// check refuses that run before it starts (4fedb9d5515).
				await session.prompt("Past the cap on a reserve account");
				await session.waitForIdle();
				afterReserve = {
					refusal: session.costCapRefusal?.message,
					stop: session.lastRouteStop,
					costNotices: [...costNotices],
					dropped: [...dropped],
				};

				inReserve = false;
				await session.prompt("Past the cap on a healthy account");
				await session.waitForIdle();
				refusalSpent = session.costCapRefusal?.spent;
				refusalMessage = session.costCapRefusal?.message;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [countsRuns],
				settings: {
					"session.maxCost": 1,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						return usageHealthFor(inReserve);
					});
				},
			},
		);

		// The reserve account's result is the cap's, as the healthy account's: its refusal, notice and hand-back, and no
		// route stop, where the usage error came alone before 4fedb9d5515.
		const reserveRefusal = afterReserve?.refusal;
		if (reserveRefusal === undefined) throw new Error("Expected a cost-cap refusal of the first prompt");
		expect(reserveRefusal).toContain("Cost cap reached");
		expect(afterReserve).toEqual({
			refusal: reserveRefusal,
			stop: undefined,
			costNotices: [reserveRefusal],
			dropped: [{ text: "Past the cap on a reserve account", reason: reserveRefusal }],
		});
		// The usage check passes on the healthy account, so the cap refuses: the prompt is handed back with its reason.
		if (refusalMessage === undefined) throw new Error("Expected a cost-cap refusal of the second prompt");
		expect(refusalSpent).toBe(1.5);
		expect(refusalMessage).toContain("Cost cap reached");
		// Both prompts are handed back with the cap's notice (4fedb9d5515: the first one too).
		expect(costNotices).toEqual([reserveRefusal, refusalMessage]);
		expect(dropped).toEqual([
			{ text: "Past the cap on a reserve account", reason: reserveRefusal },
			{ text: "Past the cap on a healthy account", reason: refusalMessage },
		]);
		// Each prompt is checked once, on the session's model, and neither runs the handlers or sends a request.
		expect(healthChecks).toEqual(["claude-opus-5-5", "claude-opus-5-5"]);
		expect(handlerRuns).toBe(0);
		expect(requests).toHaveLength(0);
	}, 60_000);

	it("sends a prompt in a session past its cost cap when the cap is raised while the prompt's usage check waits", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-cost-cap-raised-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const firstReadHeld = Promise.withResolvers<void>();
		const releaseFirstRead = Promise.withResolvers<void>();
		let handlerRuns = 0;
		const countsRuns: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				handlerRuns++;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const costNotices: string[] = [];
		const dropped: string[] = [];
		let refusalMessage: string | undefined;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				session.subscribe(event => {
					if (event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE) costNotices.push(event.message);
				});
				session.setPromptDropped(prompt => dropped.push(prompt.text));
				session.costGate.record(1.5);
				const sent = session.prompt("Past the cap until the cap is raised");
				await firstReadHeld.promise;
				cfgSessionMaxCost.override(session.settings, 10);
				releaseFirstRead.resolve();
				await sent;
				await session.waitForIdle();
				refusalMessage = session.costCapRefusal?.message;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [countsRuns],
				settings: {
					"session.maxCost": 1,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						if (healthChecks.length === 1) {
							firstReadHeld.resolve();
							await releaseFirstRead.promise;
						}
						return usageHealthFor(false);
					});
				},
			},
		);

		// The gate refused when the prompt started, so the usage check ran first, on the session's model. The cap was
		// raised while that check waited; the gate, asked again once it passed, no longer refuses, so the prompt goes
		// on: no cost-cap refusal, notice or hand-back, and one request.
		expect(healthChecks[0]).toBe("claude-opus-5-5");
		expect(refusalMessage).toBeUndefined();
		expect(costNotices).toEqual([]);
		expect(dropped).toEqual([]);
		expect(handlerRuns).toBe(1);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.model).toBe("claude-opus-5-5");
	}, 60_000);

	it("hands a prompt back over the cost cap when the cap is set while the kept-model usage check after before_agent_start waits", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-cost-cap-set-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const handlerRunsAtCheck: number[] = [];
		const keptCheckHeld = Promise.withResolvers<void>();
		const releaseKeptCheck = Promise.withResolvers<void>();
		let handlerRuns = 0;
		const keepsModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				handlerRuns++;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const events: string[] = [];
		const costNotices: string[] = [];
		const dropped: { text: string; reason?: string }[] = [];
		let stateMessages: unknown[] = [];
		let persistedMessages: unknown[] = [];
		let refusalSpent: number | undefined;
		let refusalMessage: string | undefined;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				session.subscribe(event => {
					events.push(event.type);
					if (event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE) costNotices.push(event.message);
				});
				session.setPromptDropped(prompt => dropped.push({ text: prompt.text, reason: prompt.reason }));
				session.costGate.record(1.5);
				const sent = session.prompt("Under no cap until the kept-model check waits");
				await keptCheckHeld.promise;
				cfgSessionMaxCost.override(session.settings, 1);
				releaseKeptCheck.resolve();
				await sent;
				await session.waitForIdle();
				stateMessages = [...session.agent.state.messages];
				persistedMessages = session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "message" || entry.type === "custom_message");
				refusalSpent = session.costCapRefusal?.spent;
				refusalMessage = session.costCapRefusal?.message;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						handlerRunsAtCheck.push(handlerRuns);
						if (healthChecks.length === 1) {
							keptCheckHeld.resolve();
							await releaseKeptCheck.promise;
						}
						return usageHealthFor(false);
					});
				},
			},
		);

		// No cap was set when the prompt started, so no usage check ran before the handler; the one check is the
		// kept-model check after it, on the session's model. The cap was set while that check waited; the gate, asked
		// again once it passed, refuses: the prompt is handed back with its reason, as a refusal after the first check
		// is, before any turn.
		if (refusalMessage === undefined) throw new Error("Expected a cost-cap refusal of the prompt");
		expect(refusalSpent).toBe(1.5);
		expect(refusalMessage).toContain("Cost cap reached");
		expect(costNotices).toEqual([refusalMessage]);
		expect(dropped).toEqual([{ text: "Under no cap until the kept-model check waits", reason: refusalMessage }]);
		expect(healthChecks).toEqual(["claude-opus-5-5"]);
		expect(handlerRunsAtCheck).toEqual([1]);
		expect(handlerRuns).toBe(1);
		expect(events).not.toContain("agent_start");
		expect(stateMessages).toEqual([]);
		expect(persistedMessages).toEqual([]);
		expect(requests).toHaveLength(0);
	}, 60_000);

	it("records a spent route's cooldown once when the cost cap is raised while a kept-model prompt's first usage check waits", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-cost-cap-raised-cooldown-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const firstReadHeld = Promise.withResolvers<void>();
		const releaseFirstRead = Promise.withResolvers<void>();
		let handlerRuns = 0;
		const keepsModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				handlerRuns++;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let cooldownEntries: unknown[] = [];
		let refusalMessage: string | undefined;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				session.costGate.record(1.5);
				const sent = session.prompt("Past the cap on a spent account until the cap is raised");
				await firstReadHeld.promise;
				cfgSessionMaxCost.override(session.settings, 10);
				releaseFirstRead.resolve();
				await sent;
				await session.waitForIdle();
				cooldownEntries = session.sessionManager
					.getEntries()
					.flatMap(entry =>
						entry.type === "custom" && entry.customType === "model-cooldown" ? [entry.data] : [],
					);
				refusalMessage = session.costCapRefusal?.message;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				settings: {
					"session.maxCost": 1,
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-4-6"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						if (healthChecks.length === 1) {
							firstReadHeld.resolve();
							await releaseFirstRead.promise;
						}
						return usageHealthFor(opts?.modelId === "claude-opus-5-5");
					});
				},
			},
		);

		// The usage check before the preparation reads Opus in reserve, finds Sonnet healthy and cools Opus; the handler
		// keeps Opus, so the prompt does not read Opus again after the preparation, and the transcript records the cooldown
		// once. The run's route hook reads Sonnet and sends the request there.
		expect(cooldownEntries).toEqual([
			{ route: "anthropic/claude-opus-5-5", untilMs: expect.any(Number), cause: expect.stringContaining("usage") },
		]);
		expect(healthChecks).toEqual(["claude-opus-5-5", "claude-sonnet-4-6", "claude-sonnet-4-6"]);
		expect(handlerRuns).toBe(1);
		expect(refusalMessage).toBeUndefined();
		expect(requests).toHaveLength(1);
		expect(requests[0]?.model).toBe("claude-sonnet-4-6");
	}, 60_000);

	it("refuses a prompt run on an account in reserve under fail-closed when before_agent_start keeps the model", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-no-switch-reserve-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const events: string[] = [];
		let stateMessages: unknown[] = [];
		let persistedMessages: unknown[] = [];
		let routeStop: AgentSession["lastRouteStop"];
		const keepsModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
		};
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				session.subscribe(event => events.push(event.type));
				// The usage check's refusal is the run's: prompt() resolves, and the run's route hook ends the run with the
				// check's stop (4fedb9d5515).
				await session.prompt("Stay on reserve model");
				await session.waitForIdle();
				routeStop = session.lastRouteStop;
				stateMessages = [...session.agent.state.messages];
				persistedMessages = session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "message" || entry.type === "custom_message");
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						return usageHealthFor(true);
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(healthChecks).toEqual(["claude-opus-5-5"]);
		// The refused run ends with the check's no_route stop on the kept model, and it records the prompt, in the state
		// and in the session file, as any run its route hook ends (4fedb9d5515).
		expect(routeStop).toMatchObject({ code: "no_route", route: "anthropic/claude-opus-5-5", retryable: false });
		expect(routeStop?.reason).toContain("reserve policy is fail-closed");
		expect(stateMessages).toMatchObject([{ role: "user" }]);
		expect(JSON.stringify(stateMessages)).toContain("Stay on reserve model");
		expect(persistedMessages).toMatchObject([{ type: "message", message: { role: "user" } }]);
		expect(JSON.stringify(persistedMessages)).toContain("Stay on reserve model");
		expect(events.filter(type => type === "agent_start")).toHaveLength(1);
	}, 60_000);

	it("rejects a triggered custom message run on an account in reserve under fail-closed when before_agent_start keeps the model", async () => {
		using dir = TempDir.createSync("@pi-custom-admission-no-switch-reserve-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const events: string[] = [];
		let stateMessages: unknown[] = [];
		let persistedMessages: unknown[] = [];
		const keepsModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
		};
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				session.subscribe(event => events.push(event.type));
				await expect(
					session.sendCustomMessage(
						{
							customType: "relayed-user",
							content: "Stay on reserve model",
							display: true,
							attribution: "user",
						},
						{ triggerTurn: true },
					),
				).rejects.toThrow("reserve policy is fail-closed");
				await session.waitForIdle();
				stateMessages = [...session.agent.state.messages];
				persistedMessages = session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "message" || entry.type === "custom_message");
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						return usageHealthFor(true);
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(healthChecks).toEqual(["claude-opus-5-5"]);
		// The refused message stays in the session (ff99dfd905): the run its route hook ends with the check's stop
		// records it (4fedb9d5515); nothing else is left.
		expect(stateMessages).toMatchObject([
			{ role: "custom", customType: "relayed-user", content: "Stay on reserve model", attribution: "user" },
		]);
		expect(stateMessages).toHaveLength(1);
		expect(persistedMessages).toMatchObject([
			{ type: "custom_message", customType: "relayed-user", content: "Stay on reserve model", attribution: "user" },
		]);
		expect(persistedMessages).toHaveLength(1);
		// The refused message's run starts, and its route hook ends it before any request (4fedb9d5515).
		expect(events.filter(type => type === "agent_start")).toHaveLength(1);
	}, 60_000);

	it("persists one memory_recall entry and consumes first-turn recall in the run of a refused kept-model prompt, and recalls nothing new for the next prompt", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-memory-recall-refused-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		let inReserve = true;
		let hasRecalledForFirstTurn = false;
		const memorySpy = vi.spyOn(memoryBackend, "resolveMemoryBackend").mockResolvedValue({
			id: "mnemopi",
			async start() {},
			async buildDeveloperInstructions() {
				return undefined;
			},
			async clear() {},
			async enqueue() {},
			beforeAgentStartPrompt: async session => {
				if (hasRecalledForFirstTurn) return undefined;
				return {
					context: "<memories>REMEMBERED-BUILD-RULE</memories>",
					commit: () => {
						hasRecalledForFirstTurn = true;
						persistRecall(session.sessionManager, "test-scope", { text: "REMEMBERED-BUILD-RULE", memories: [] });
						return true;
					},
				};
			},
		});
		cleanups.push(() => memorySpy.mockRestore());
		const keepsModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
		};
		let recalledAfterRefusal = false;
		let recallEntriesAfterRefusal = -1;
		let recallEntriesAfterAdmitted = -1;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				// The usage check's refusal is the run's: prompt() resolves, and the preparation commits before the run's
				// route hook ends the run with the check's stop (4fedb9d5515).
				await session.prompt("First prompt on reserve");
				await session.waitForIdle();
				recalledAfterRefusal = hasRecalledForFirstTurn;
				recallEntriesAfterRefusal = session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === "memory_recall").length;

				inReserve = false;
				await session.prompt("Second prompt after recovery");
				await session.waitForIdle();
				recallEntriesAfterAdmitted = session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === "memory_recall").length;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthFor(inReserve));
				},
			},
		);

		// The refused prompt's run commits the first-turn recall, as any run its route hook ends; the next prompt recalls
		// nothing new and carries the committed recall once (4fedb9d5515).
		expect(recalledAfterRefusal).toBe(true);
		expect(recallEntriesAfterRefusal).toBe(1);
		expect(hasRecalledForFirstTurn).toBe(true);
		expect(recallEntriesAfterAdmitted).toBe(1);
		expect(requests).toHaveLength(1);
		expect(copiesIn(requests[0]?.system, "REMEMBERED-BUILD-RULE")).toBe(1);
	}, 60_000);

	it("records a parked nextTurn message once in the run of a refused kept-model prompt, and the next request carries it once", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-next-turn-survives-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		let inReserve = false;
		const turn1Started = Promise.withResolvers<void>();
		const releaseTurn1 = Promise.withResolvers<void>();
		const keepsModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
		};
		let notesInStateAfterRefusal = -1;
		let notesInFileAfterRefusal = -1;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				const first = session.prompt("Initial healthy prompt");
				await turn1Started.promise;
				await session.sendCustomMessage(
					{ customType: "parked-next-turn", content: "PARKED-NEXT-TURN-NOTE", display: false },
					{ deliverAs: "nextTurn" },
				);
				releaseTurn1.resolve();
				await first;
				await session.waitForIdle();

				inReserve = true;
				// The refused prompt's run starts and its route hook ends it: prompt() resolves, and the run records the
				// prompt with the parked message, which the next request carries (4fedb9d5515).
				await session.prompt("Refused prompt");
				await session.waitForIdle();
				notesInStateAfterRefusal = session.agent.state.messages.filter(
					message => message.role === "custom" && message.customType === "parked-next-turn",
				).length;
				notesInFileAfterRefusal = session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom_message" && entry.customType === "parked-next-turn").length;

				inReserve = false;
				await session.prompt("Prompt after recovery");
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				reply: turn => {
					if (turn === 1) {
						turn1Started.resolve();
						return gatedAnswer(turn, releaseTurn1.promise);
					}
					return answer(turn);
				},
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthFor(inReserve));
				},
			},
		);

		// The refused run takes the parked message and records it once, in the state and in the session file; the next
		// request carries it once, from the history, with the next prompt (4fedb9d5515).
		expect(notesInStateAfterRefusal).toBe(1);
		expect(notesInFileAfterRefusal).toBe(1);
		expect(requests).toHaveLength(2);
		expect(copiesIn(requests[1]?.messages, "PARKED-NEXT-TURN-NOTE")).toBe(1);
		expect(JSON.stringify(requests[1]?.messages)).toContain("Prompt after recovery");
	}, 60_000);

	it("writes the pending bash, eval, excluded, and idle-delivery rows ahead of a refused kept-model prompt, in the run its route hook ends", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-no-flushed-rows-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		let inReserve = false;
		const turn1Started = Promise.withResolvers<void>();
		const releaseTurn1 = Promise.withResolvers<void>();
		const keepsModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
		};
		let messagesBeforeRefusal = 0;
		let messagesAfterRefusal = 0;
		let entriesBeforeRefusal = 0;
		let entriesAfterRefusal = 0;
		let serializedAfterRefusal = "";
		await runSession(
			dir,
			undefined,
			async session => {
				const first = session.prompt("Initial healthy prompt");
				await turn1Started.promise;
				session.recordBashResult("echo parked-bash", {
					output: "PARKED-BASH-ROW",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					totalLines: 1,
					totalBytes: 15,
					outputLines: 1,
					outputBytes: 15,
				});
				session.recordBashResult(
					"echo parked-excluded",
					{
						output: "PARKED-EXCLUDED-ROW",
						exitCode: 0,
						cancelled: false,
						truncated: false,
						totalLines: 1,
						totalBytes: 19,
						outputLines: 1,
						outputBytes: 19,
					},
					{ excludeFromContext: true },
				);
				session.recordPythonResult("1 + 1", {
					output: "PARKED-EVAL-ROW",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					totalLines: 1,
					totalBytes: 15,
					outputLines: 1,
					outputBytes: 15,
					displayOutputs: [],
					stdinRequested: false,
				});
				releaseTurn1.resolve();
				await first;
				await session.waitForIdle();

				messagesBeforeRefusal = session.agent.state.messages.length;
				entriesBeforeRefusal = session.sessionManager.getEntries().length;

				inReserve = true;
				// The refused prompt's run starts and its route hook ends it, so prompt() resolves (4fedb9d5515).
				await session.prompt("Refused prompt");
				await session.waitForIdle();

				messagesAfterRefusal = session.agent.state.messages.length;
				entriesAfterRefusal = session.sessionManager.getEntries().length;
				serializedAfterRefusal = JSON.stringify(session.sessionManager.getEntries());
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				reply: turn => {
					if (turn === 1) {
						turn1Started.resolve();
						return gatedAnswer(turn, releaseTurn1.promise);
					}
					return answer(turn);
				},
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthFor(inReserve));
				},
			},
		);

		// The refused prompt's run writes the three pending rows and records the prompt, in the state and in the session
		// file, as any run its route hook ends (4fedb9d5515).
		expect(messagesAfterRefusal).toBe(messagesBeforeRefusal + 4);
		expect(entriesAfterRefusal).toBe(entriesBeforeRefusal + 4);
		expect(serializedAfterRefusal).toContain("PARKED-BASH-ROW");
		expect(serializedAfterRefusal).toContain("PARKED-EXCLUDED-ROW");
		expect(serializedAfterRefusal).toContain("PARKED-EVAL-ROW");

		using idleDir = TempDir.createSync("@pi-prompt-admission-no-idle-delivery-flush-");
		await Bun.write(idleDir.join("models.yml"), twoAnthropicModelsYml());
		let idleReserve = true;
		let idleStateMessagesAfterRefusal: unknown[] = [];
		let idleEntriesAfterRefusal: unknown[] = [];
		const { requests: idleRequests } = await runSession(
			idleDir,
			undefined,
			async session => {
				await session.deliverIrcMessage({
					id: "irc-parked-1",
					from: "Parent",
					to: "Child",
					body: "PARKED-IDLE-DELIVERY-ROW",
					ts: Date.now(),
				});
				// The refused prompt's run starts and its route hook ends it, so prompt() resolves (4fedb9d5515).
				await session.prompt("Refused assignment prompt");
				await session.waitForIdle();
				idleStateMessagesAfterRefusal = [...session.agent.state.messages];
				idleEntriesAfterRefusal = session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "message" || entry.type === "custom_message");

				idleReserve = false;
				await session.prompt("Admitted assignment prompt");
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [keepsModel],
				awaitingAssignment: true,
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => usageHealthFor(idleReserve));
				},
			},
		);

		// The refused assignment prompt's run records the parked delivery ahead of the prompt (4fedb9d5515).
		expect(idleStateMessagesAfterRefusal).toMatchObject([
			{ role: "custom", customType: "irc:incoming" },
			{ role: "user" },
		]);
		expect(JSON.stringify(idleStateMessagesAfterRefusal)).toContain("PARKED-IDLE-DELIVERY-ROW");
		expect(idleEntriesAfterRefusal).toMatchObject([
			{ type: "custom_message", customType: "irc:incoming" },
			{ type: "message", message: { role: "user" } },
		]);
		expect(idleRequests).toHaveLength(1);
		expect(JSON.stringify(idleRequests[0]?.messages)).toContain("PARKED-IDLE-DELIVERY-ROW");
	}, 60_000);

	it("resolves with the route stop no_route and no request when before_agent_start switches between two reserve accounts under fail-closed", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-reserve-to-reserve-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const switchBetweenReserves: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				const otherReserve = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
				if (!otherReserve) throw new Error("Expected claude-sonnet-4-6");
				await pi.setModel(otherReserve);
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				await session.prompt("Switch between reserve accounts");
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchBetweenReserves],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						return usageHealthFor(true);
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalModelId).toBe("claude-sonnet-4-6");
		expect(healthChecks).toEqual(["claude-sonnet-4-6"]);
		// The run's route hook passes over the reserve account under fail-closed and ends the run with `no_route`
		// before any request (7aa9816526, 50581373f0), where step 4 refused it with an agent state error.
		expect(finalError).toBeUndefined();
		expect(routeStop).toMatchObject({ code: "no_route", route: "anthropic/claude-sonnet-4-6", retryable: false });
	}, 60_000);

	it("skips the kept-model usage check when a triggered custom message is aborted during before_agent_start", async () => {
		using dir = TempDir.createSync("@pi-custom-admission-aborted-prep-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const healthChecks: string[] = [];
		const hookEntered = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		const waitForAbort: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				hookEntered.resolve();
				await releaseHook.promise;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				const sending = session.sendCustomMessage(
					{
						customType: "relayed-user",
						content: "Abort during preparation",
						display: true,
						attribution: "user",
					},
					{ triggerTurn: true },
				);
				await hookEntered.promise;
				const aborted = session.abort();
				releaseHook.resolve();
				await aborted;
				expect(await sending).toBe(false);
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [waitForAbort],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						return usageHealthFor(false);
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(healthChecks).toEqual([]);
	}, 60_000);

	it("sends a prompt once on the model a context promotion in the compaction check switched to, with the handler's prompt and the parked nextTurn message", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-context-promotion-");
		await Bun.write(dir.join("models.yml"), promotingModelsYml());
		const sessionFile = await seedWindowExhaustedSession(dir);
		const PROMPT = "Carry on with the larger window.";
		const NOTE = "PARKED-NEXT-TURN-NOTE";
		const guideForModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", (event, ctx) => ({
				systemPrompt: [...event.systemPrompt, `${GUIDE} model=${ctx.model?.id}`],
			}));
		};
		const dropped: string[] = [];
		let promptError: unknown;
		const { requests } = await runSession(
			dir,
			sessionFile,
			async session => {
				session.setPromptDropped(prompt => dropped.push(prompt.text));
				let parked: Promise<boolean> | undefined;
				try {
					await session.prompt(PROMPT, {
						// Parked while the prompt's setup runs, before it takes the nextTurn messages.
						onPromptAdmitted: () => {
							parked = session.sendCustomMessage(
								{ customType: "parked-next-turn", content: NOTE, display: false },
								{ deliverAs: "nextTurn" },
							);
						},
					});
					await parked;
					await session.waitForIdle();
				} catch (error) {
					promptError = error;
				}
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [guideForModel],
				settings: { "retry.enabled": false, "compaction.enabled": false, "contextPromotion.enabled": true },
			},
		);

		expect({ promptError, dropped }).toEqual({ promptError: undefined, dropped: [] });
		const prompted = requests.filter(request => JSON.stringify(request.messages).includes(PROMPT));
		expect(prompted).toHaveLength(1);
		const sent = prompted[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-sonnet-4-6");
		expect(copiesIn(sent.system, `${GUIDE} model=claude-sonnet-4-6`)).toBe(1);
		expect(copiesIn(sent.system, "model=claude-opus-5-5")).toBe(0);
		expect(JSON.stringify(sent.messages)).toContain(NOTE);
		expect(requests).toHaveLength(1);
	}, 60_000);

	it("sends the request of a prompt admitted before the session begins disposing, when the dispose comes after the prompt's preparation, while its setup flushes the idle bash rows", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-dispose-after-preparation-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const PROMPT = "Settle this admitted prompt.";
		let preparations = 0;
		const numbersPreparations: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({
				systemPrompt: [...event.systemPrompt, `${GUIDE} preparation=${++preparations}`],
			}));
		};
		let promptError: unknown;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				// The flush runs after the prompt's preparation and before its commit: the dispose lands between them.
				const flushing = Promise.withResolvers<void>();
				const releaseFlush = Promise.withResolvers<void>();
				const flush = BashRunner.prototype.flushPending;
				const flushSpy = vi.spyOn(BashRunner.prototype, "flushPending").mockImplementation(async function (
					this: BashRunner,
				) {
					flushing.resolve();
					await releaseFlush.promise;
					return flush.call(this);
				});
				try {
					const prompting = session.prompt(PROMPT).catch((error: unknown) => {
						promptError = error;
					});
					await flushing.promise;
					session.beginDispose();
					releaseFlush.resolve();
					await prompting;
				} finally {
					releaseFlush.resolve();
					flushSpy.mockRestore();
				}
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [numbersPreparations],
				settings: { "retry.enabled": false, "compaction.enabled": false },
			},
		);

		// The prompt was admitted before the dispose, so its run goes out once, with the system prompt of the preparation
		// made after the dispose.
		expect(promptError).toBeUndefined();
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0]?.messages)).toContain(PROMPT);
		expect(copiesIn(requests[0]?.system, `${GUIDE} preparation=2`)).toBe(1);
		expect(copiesIn(requests[0]?.system, `${GUIDE} preparation=1`)).toBe(0);
	}, 60_000);

	it("sends a prompt admitted before the session begins disposing on the model its compaction check promoted it to, when the dispose comes during that check", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-dispose-during-promotion-");
		await Bun.write(dir.join("models.yml"), promotingModelsYml());
		const sessionFile = await seedWindowExhaustedSession(dir);
		const PROMPT = "Carry on with the larger window.";
		const guideForModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", (event, ctx) => ({
				systemPrompt: [...event.systemPrompt, `${GUIDE} model=${ctx.model?.id}`],
			}));
		};
		let promptError: unknown;
		const { requests } = await runSession(
			dir,
			sessionFile,
			async session => {
				// The compaction check of the length turn promotes Opus to Sonnet; the dispose comes before it returns.
				const check = SessionMaintenance.prototype.checkCompaction;
				const checkSpy = vi
					.spyOn(SessionMaintenance.prototype, "checkCompaction")
					.mockImplementationOnce(async function (
						this: SessionMaintenance,
						assistantMessage: AssistantMessage,
						skipAbortedCheck?: boolean,
						autoContinue?: boolean,
					) {
						const result = await check.call(this, assistantMessage, skipAbortedCheck, autoContinue);
						session.beginDispose();
						return result;
					});
				try {
					await session.prompt(PROMPT);
				} catch (error) {
					promptError = error;
				} finally {
					checkSpy.mockRestore();
				}
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [guideForModel],
				settings: { "retry.enabled": false, "compaction.enabled": false, "contextPromotion.enabled": true },
			},
		);

		// The promotion outdates the preparation, which runs again on Sonnet after the dispose: the prompt goes out once.
		expect(promptError).toBeUndefined();
		expect(requests).toHaveLength(1);
		const sent = requests[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-sonnet-4-6");
		expect(copiesIn(sent.system, `${GUIDE} model=claude-sonnet-4-6`)).toBe(1);
		expect(copiesIn(sent.system, "model=claude-opus-5-5")).toBe(0);
		expect(JSON.stringify(sent.messages)).toContain(PROMPT);
	}, 60_000);

	it("keeps a triggered custom message in the session without a turn and resolves false when serving the model picked during the last run fails before the message's preparation", async () => {
		using dir = TempDir.createSync("@pi-custom-admission-serve-failure-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const turn1Started = Promise.withResolvers<void>();
		const releaseTurn1 = Promise.withResolvers<void>();
		let serveFailures = 0;
		let sent: boolean | undefined;
		let sendError: unknown;
		let kept = 0;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				const first = session.prompt("Finish on the route this run chose.");
				await turn1Started.promise;
				// Picked while a run is in flight: the next run's setup serves it.
				const sonnet = session.modelRegistry.find("anthropic", "claude-sonnet-4-6");
				if (!sonnet) throw new Error("Expected claude-sonnet-4-6");
				await session.setModel(sonnet);
				releaseTurn1.resolve();
				await first;
				const serveSpy = vi.spyOn(SessionTools.prototype, "syncAfterModelChange").mockImplementation(async () => {
					serveFailures++;
					throw new Error("The requested model's view failed to rebuild.");
				});
				try {
					sent = await session.sendCustomMessage(
						{
							customType: "serve-failure-card",
							content: "Keep this card.",
							display: true,
							attribution: "agent",
						},
						{ triggerTurn: true },
					);
				} catch (error) {
					sendError = error;
				} finally {
					serveSpy.mockRestore();
				}
				kept = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom_message" && entry.customType === "serve-failure-card").length;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [],
				reply: turn => {
					if (turn !== 1) return answer(turn);
					turn1Started.resolve();
					return heldOpen(answer(turn), releaseTurn1.promise);
				},
				settings: { "retry.enabled": false, "compaction.enabled": false },
			},
		);

		// The failed serve refuses the turn as a failed usage check does: the card is recorded once without a turn, the
		// send resolves false, and no second request goes out.
		expect({ serveFailures, sent, sendError, kept, requests: requests.length }).toEqual({
			serveFailures: 1,
			sent: false,
			sendError: undefined,
			kept: 1,
			requests: 1,
		});
	}, 60_000);

	for (const attribution of ["agent", "user"] as const) {
		it(`sends the one request of a triggered message with ${attribution} attribution admitted before the session begins disposing, when the dispose comes during its kept-model usage check`, async () => {
			using dir = TempDir.createSync(`@pi-custom-admission-dispose-during-check-${attribution}-`);
			await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
			const CONTENT = "Complete this admitted message.";
			let preparations = 0;
			const numbersPreparations: ExtensionFactory = pi => {
				pi.on("before_agent_start", event => ({
					systemPrompt: [...event.systemPrompt, `${GUIDE} preparation=${++preparations}`],
				}));
			};
			const checking = Promise.withResolvers<void>();
			const releaseCheck = Promise.withResolvers<void>();
			let checks = 0;
			let sent: boolean | undefined;
			const { requests } = await runSession(
				dir,
				undefined,
				async session => {
					const sending = session.sendCustomMessage(
						{ customType: "admitted-before-dispose", content: CONTENT, display: true, attribution },
						{ triggerTurn: true },
					);
					await checking.promise;
					session.beginDispose();
					releaseCheck.resolve();
					sent = await sending;
				},
				{
					model: ["anthropic", "claude-opus-5-5"],
					extensions: [numbersPreparations],
					settings: {
						"retry.enabled": false,
						"retry.usageAwareFallback": true,
						"retry.usageReservePolicy": "fail-closed",
						"retry.modelFallback": false,
					},
					setupAuth: authStorage => {
						vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
							// The message's kept-model check, after its preparation: the dispose lands while it waits.
							if (++checks === 1) {
								checking.resolve();
								await releaseCheck.promise;
							}
							return usageHealthFor(false);
						});
					},
				},
			);

			// The message was admitted before the dispose: its turn sends its one request, with the system prompt of the
			// preparation made after the dispose.
			expect({ sent, requests: requests.length }).toEqual({ sent: true, requests: 1 });
			expect(JSON.stringify(requests[0]?.messages)).toContain(CONTENT);
			expect(copiesIn(requests[0]?.system, `${GUIDE} preparation=2`)).toBe(1);
			expect(copiesIn(requests[0]?.system, `${GUIDE} preparation=1`)).toBe(0);
		}, 60_000);
	}

	it("sends no request for an aside sent without triggerTurn when the dispose comes during its kept-model usage check", async () => {
		using dir = TempDir.createSync("@pi-custom-admission-dispose-during-check-aside-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const checking = Promise.withResolvers<void>();
		const releaseCheck = Promise.withResolvers<void>();
		let checks = 0;
		let sent: boolean | undefined;
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				// An idle aside starts a turn of its own only because the session is idle: it asked for none, so a dispose
				// that begins before that turn goes out leaves it without one.
				const sending = session.sendCustomMessage(
					{ customType: "aside-at-dispose", content: "An aside that asked for no turn.", attribution: "agent" },
					{ deliverAs: "aside" },
				);
				await checking.promise;
				session.beginDispose();
				releaseCheck.resolve();
				sent = await sending;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						if (++checks === 1) {
							checking.resolve();
							await releaseCheck.promise;
						}
						return usageHealthFor(false);
					});
				},
			},
		);

		expect({ sent, requests: requests.length }).toEqual({ sent: false, requests: 0 });
	}, 60_000);

	const NEXT_PROMPT = "Prompt sent after the superseded ones.";
	const QUEUED_NOTE = "NEXT-TURN-NOTE-QUEUED-BEFORE-THE-CLEAR";
	const GAP_NOTE = "NEXT-TURN-NOTE-QUEUED-AFTER-THE-CLEAR";

	function nextTurnNote(content: string): NormalizedCustomMessagePayload {
		return { customType: "taken-next-turn", content, display: false, attribution: "agent" };
	}

	/** Same persisted advisor-card shape as the advisor suppression rows. */
	function advisorCard(content: string): NormalizedCustomMessagePayload {
		return {
			customType: "advisor",
			content,
			display: true,
			attribution: "agent",
			details: { notes: [{ note: content, severity: "concern" }] },
		};
	}

	/** A prompt that took a nextTurn message and waits in its pre-prompt compaction check, after the take and the commit. */
	interface HeldTake {
		/** What sending the nextTurn message returned: false, since it starts no turn. */
		queued: boolean;
		/** The messages the prompt's pre-prompt compaction check got, as JSON. */
		taken: string;
		/** Lets the compaction check return and waits for the prompt to settle. */
		finish(): Promise<void>;
	}

	/** The queued-hidden drain's prompt, waiting in its pre-prompt compaction check after it took the hidden messages. */
	interface HeldDrain {
		/** What sending each hidden nextTurn message returned: false, since each is queued behind the busy session. */
		queued: boolean[];
		/** The messages the drain's pre-prompt compaction check got, as JSON. */
		taken: string;
		/** Makes the compaction check throw `error`, so the drain's prompt throws. */
		fail(error: Error): void;
		/** Lets a drain return normally; its post-prompt task owns completion. */
		finish(): void;
	}

	interface TakeScenario {
		session: AgentSession;
		secondQuestionId: string;
		otherSessionFile: string;
		/** Starts `text` as a prompt that takes `note`, queued as a nextTurn message while its before_agent_start runs. */
		takeInPrompt(
			text: string,
			note: string | NormalizedCustomMessagePayload,
			companions?: NormalizedCustomMessagePayload[],
		): Promise<HeldTake>;
		/**
		 * Sends `notes` as hidden nextTurn messages while a held prompt keeps the session busy, the last asking for a
		 * turn: the queued-hidden drain takes them all into a prompt of its own, which waits in its compaction check.
		 */
		drainHiddenInPrompt(notes: (string | NormalizedCustomMessagePayload)[]): Promise<HeldDrain>;
	}

	interface TakeScenarioView {
		requests: MessagesRequest[];
		takes: HeldTake[];
		dropped: string[];
		promptErrors: unknown[];
		/** The nextTurn messages recorded in the session file the next prompt ran in, and in the seeded one. */
		notesInLiveFile: string[];
		notesInSeededFile: string[];
	}

	/**
	 * On a seeded two-exchange session, runs `steps` with prompts that take nextTurn messages and wait after the take,
	 * then sends {@link NEXT_PROMPT} and reads which of the messages its request and the session files hold.
	 */
	async function runTakeScenario(
		name: string,
		steps: (scenario: TakeScenario) => Promise<void>,
		options: {
			toolNames?: string[];
			reply?: (turn: number) => Response;
			settings?: Record<string, unknown>;
		} = {},
	): Promise<TakeScenarioView> {
		using dir = TempDir.createSync(`@pi-prompt-admission-take-${name}-`);
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const { sessionFile, secondQuestionId } = await seedTwoExchangeSession(dir);
		const otherSessionFile = await seedRepliedSession(dir);
		const startHolds: { entered: () => void; release: Promise<void> }[] = [];
		const compactionHolds: { entered: (messages: string) => void; release: Promise<void> }[] = [];
		const openGates: (() => void)[] = [];
		const holdsStart: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				const held = startHolds.shift();
				if (held) {
					held.entered();
					await held.release;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const checkCompaction = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		const compactionSpy = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementation(async function (this: SessionMaintenance, messages: AgentMessage[]) {
				const held = compactionHolds.shift();
				if (held) {
					held.entered(JSON.stringify(messages));
					await held.release;
				}
				return checkCompaction.call(this, messages);
			});
		cleanups.push(() => compactionSpy.mockRestore());
		const takes: HeldTake[] = [];
		const dropped: string[] = [];
		const promptErrors: unknown[] = [];
		let liveFile: string | undefined;
		const { requests } = await runSession(
			dir,
			sessionFile,
			async session => {
				session.setPromptDropped(prompt => dropped.push(prompt.text));
				const takeInPrompt = async (
					text: string,
					note: string | NormalizedCustomMessagePayload,
					companions: NormalizedCustomMessagePayload[] = [],
				): Promise<HeldTake> => {
					const start = Promise.withResolvers<void>();
					const startRelease = Promise.withResolvers<void>();
					const compacting = Promise.withResolvers<string>();
					const compactionRelease = Promise.withResolvers<void>();
					openGates.push(startRelease.resolve, compactionRelease.resolve);
					startHolds.push({ entered: start.resolve, release: startRelease.promise });
					compactionHolds.push({ entered: compacting.resolve, release: compactionRelease.promise });
					const settled = session.prompt(text).catch((error: unknown) => {
						promptErrors.push(error);
					});
					await start.promise;
					const queued = await session.sendCustomMessage(typeof note === "string" ? nextTurnNote(note) : note, {
						deliverAs: "nextTurn",
					});
					for (const companion of companions) {
						expect(await session.sendCustomMessage(companion, { deliverAs: "nextTurn" })).toBe(false);
					}
					startRelease.resolve();
					const take: HeldTake = {
						queued,
						taken: await compacting.promise,
						finish: async () => {
							compactionRelease.resolve();
							await settled;
						},
					};
					takes.push(take);
					return take;
				};
				const drainHiddenInPrompt = async (
					notes: (string | NormalizedCustomMessagePayload)[],
				): Promise<HeldDrain> => {
					const compacting = Promise.withResolvers<string>();
					const compactionRelease = Promise.withResolvers<void>();
					openGates.push(compactionRelease.resolve);
					compactionHolds.push({ entered: compacting.resolve, release: compactionRelease.promise });
					const queued: boolean[] = [];
					for (const [index, note] of notes.entries()) {
						queued.push(
							await session.sendCustomMessage(typeof note === "string" ? nextTurnNote(note) : note, {
								deliverAs: "nextTurn",
								triggerTurn: index === notes.length - 1,
							}),
						);
					}
					return {
						queued,
						taken: await compacting.promise,
						fail: error => compactionRelease.reject(error),
						finish: () => compactionRelease.resolve(),
					};
				};
				try {
					await steps({ session, secondQuestionId, otherSessionFile, takeInPrompt, drainHiddenInPrompt });
				} finally {
					for (const open of openGates) open();
				}
				await session.waitForIdle();
				await session.prompt(NEXT_PROMPT);
				await session.waitForIdle();
				liveFile = session.sessionManager.getSessionFile();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [holdsStart],
				toolNames: options.toolNames,
				reply: options.reply,
				settings: { "retry.enabled": false, "compaction.enabled": false, ...options.settings },
			},
		);
		if (!liveFile) throw new Error("Expected the next prompt's session to be persisted");
		const [notesInLiveFile = [], notesInSeededFile = []] = await Promise.all(
			[liveFile, sessionFile].map(async file =>
				(await loadEntriesFromFile(file)).flatMap(entry =>
					entry.type === "custom_message" && entry.customType === "taken-next-turn"
						? [contentText(entry.content)]
						: [],
				),
			),
		);
		return { requests, takes, dropped, promptErrors, notesInLiveFile, notesInSeededFile };
	}

	const HELD_MATCH = "FILTER-MATCH-HELD-BY-THE-PROMPT";
	const PENDING_MATCH = "FILTER-MATCH-STILL-IN-THE-QUEUE";

	for (const filter of ["advisor reset", "session stop", "Vibe exit"] as const) {
		for (const queuedMatch of [false, true]) {
			it(`queue filter ${filter} drops held matches with ${queuedMatch ? "a still-queued counterpart" : "held-only matches"}`, async () => {
				const PROMPT = `Prompt superseded by ${filter}.`;
				const matching = (content: string): NormalizedCustomMessagePayload =>
					filter === "advisor reset"
						? advisorCard(content)
						: {
								...nextTurnNote(content),
								customType:
									filter === "session stop" ? "session-stop-continuation" : VIBE_MODE_CONTEXT_MESSAGE_TYPE,
							};
				const view = await runTakeScenario(
					`filter-${filter}-${queuedMatch}`,
					async ({ session, secondQuestionId, takeInPrompt }) => {
						const take = await takeInPrompt(PROMPT, matching(HELD_MATCH), [nextTurnNote(QUEUED_NOTE)]);
						if (queuedMatch) {
							expect(await session.sendCustomMessage(matching(PENDING_MATCH), { deliverAs: "nextTurn" })).toBe(
								false,
							);
						}
						expect(await session.sendCustomMessage(nextTurnNote(GAP_NOTE), { deliverAs: "nextTurn" })).toBe(
							false,
						);
						if (filter === "advisor reset") {
							expect((await session.navigateTree(secondQuestionId, { summarize: false })).cancelled).toBe(false);
						} else {
							if (filter === "Vibe exit") session.setVibeModeState(undefined);
							await session.abort();
						}
						await take.finish();
					},
				);
				const sent = expectDroppedTakes(view, [PROMPT], [HELD_MATCH]);
				expect(noteCopies(sent, [HELD_MATCH, PENDING_MATCH])).toEqual(eachNote([HELD_MATCH, PENDING_MATCH], 0));
				expect(noteCopies(sent, [QUEUED_NOTE, GAP_NOTE])).toEqual(eachNote([QUEUED_NOTE, GAP_NOTE], 1));
				expect(sent.indexOf(QUEUED_NOTE)).toBeLessThan(sent.indexOf(GAP_NOTE));
				expect(view.notesInLiveFile).toEqual([QUEUED_NOTE, GAP_NOTE]);
			}, 60_000);
		}
	}

	for (const queuedMatch of [false, true]) {
		it(`queue filter abort preserves advice once on never-live release with ${queuedMatch ? "a still-queued counterpart" : "held-only matches"}`, async () => {
			const PROMPT = "Prompt interrupted while holding advice.";
			const view = await runTakeScenario(`filter-preserve-${queuedMatch}`, async ({ session, takeInPrompt }) => {
				const take = await takeInPrompt(PROMPT, advisorCard(HELD_MATCH), [nextTurnNote(QUEUED_NOTE)]);
				if (queuedMatch) {
					expect(await session.sendCustomMessage(advisorCard(PENDING_MATCH), { deliverAs: "nextTurn" })).toBe(
						false,
					);
				}
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				const advice = () =>
					session.sessionManager
						.getEntries()
						.flatMap(entry =>
							entry.type === "custom_message" && entry.customType === "advisor" ? [entry.content] : [],
						);
				// A take can still win a busy retry after abort. Only the still-queued card is preserved now.
				expect(advice()).toEqual(queuedMatch ? [PENDING_MATCH] : []);
				await take.finish();
				expect(advice()).toEqual(queuedMatch ? [PENDING_MATCH, HELD_MATCH] : [HELD_MATCH]);
			});
			const sent = expectDroppedTakes(view, [PROMPT], [HELD_MATCH]);
			expect(noteCopies(sent, [HELD_MATCH, PENDING_MATCH, QUEUED_NOTE])).toEqual({
				[HELD_MATCH]: 1,
				[PENDING_MATCH]: queuedMatch ? 1 : 0,
				[QUEUED_NOTE]: 1,
			});
			expect(view.notesInLiveFile).toEqual([QUEUED_NOTE]);
		}, 60_000);
	}

	const TODO_RETRY = { op: "append", phase: "Build", items: ["Added task"] };
	function todoReminder(
		content: string,
		attemptedArgs: Record<string, unknown>,
		attemptedOp?: string,
	): NormalizedCustomMessagePayload {
		return {
			...nextTurnNote(content),
			customType: "todo-error-reminder",
			details: { attemptedArgs, attemptedOp },
		};
	}

	for (const selection of ["held exact", "all exact", "oldest eligible", "missing op"] as const) {
		it(`queue filter successful todo retry removes ${selection} reminders across held and queued context`, async () => {
			const PROMPT = "Prompt holding an outstanding todo failure.";
			const OLDER = "OLDER-TODO-FAILURE";
			const OTHER_OP = "UNRELATED-TODO-OP";
			const exact = selection === "held exact" || selection === "all exact";
			const held = todoReminder(
				HELD_MATCH,
				exact ? TODO_RETRY : { op: "append", phase: "Build" },
				selection === "missing op" ? undefined : "append",
			);
			const view = await runTakeScenario(
				`filter-todo-${selection}`,
				async ({ session, takeInPrompt }) => {
					session.setTodoPhases([{ name: "Build", tasks: [{ content: "Existing task", status: "in_progress" }] }]);
					const companions = [nextTurnNote(QUEUED_NOTE)];
					if (selection === "all exact") {
						companions.push(todoReminder(OLDER, { op: "append", phase: "Build" }, "append"));
					}
					const take = await takeInPrompt(PROMPT, held, companions);
					if (selection !== "held exact") {
						expect(
							await session.sendCustomMessage(
								todoReminder(PENDING_MATCH, exact ? TODO_RETRY : { op: "append", items: [] }, "append"),
								{ deliverAs: "nextTurn" },
							),
						).toBe(false);
					}
					expect(
						await session.sendCustomMessage(todoReminder(OTHER_OP, { op: "rm", task: "missing" }, "rm"), {
							deliverAs: "nextTurn",
						}),
					).toBe(false);
					// A real public agent run executes the mutating todo tool while session-level setup still holds its take.
					await session.agent.prompt({ role: "user", content: "Retry the todo mutation.", timestamp: Date.now() });
					await session.sessionManager.flush();
					expect(session.getTodoPhases()[0]?.tasks.map(task => task.content)).toEqual([
						"Existing task",
						"Added task",
					]);
					await session.abort();
					await take.finish();
				},
				{
					toolNames: ["todo"],
					settings: { "todo.reminders": false },
					reply: turn => (turn === 1 ? toolCallAnswer(turn, "todo", TODO_RETRY) : answer(turn)),
				},
			);
			expect({ promptErrors: view.promptErrors, dropped: view.dropped }).toEqual({
				promptErrors: [],
				dropped: [PROMPT],
			});
			expect(view.takes[0]?.taken).toContain(HELD_MATCH);
			expect(view.requests).toHaveLength(3);
			expect(
				noteCopies(view.requests.at(-1)?.messages, [HELD_MATCH, PENDING_MATCH, OLDER, OTHER_OP, QUEUED_NOTE]),
			).toEqual({
				[HELD_MATCH]: 0,
				[PENDING_MATCH]: exact ? 0 : 1,
				[OLDER]: selection === "all exact" ? 1 : 0,
				[OTHER_OP]: 1,
				[QUEUED_NOTE]: 1,
			});
		}, 60_000);
	}

	for (const firstRelease of ["earlier", "later"] as const) {
		it(`queue take ordering keeps enqueue order when the ${firstRelease} take releases first`, async () => {
			const FIRST = "First held prompt.";
			const SECOND = "Second held prompt.";
			const view = await runTakeScenario(`release-order-${firstRelease}`, async ({ session, takeInPrompt }) => {
				const first = await takeInPrompt(FIRST, QUEUED_NOTE);
				await session.abort();
				const second = await takeInPrompt(SECOND, GAP_NOTE);
				await session.abort();
				await (firstRelease === "earlier" ? first : second).finish();
				await (firstRelease === "earlier" ? second : first).finish();
			});
			const sent = expectDroppedTakes(view, firstRelease === "earlier" ? [FIRST, SECOND] : [SECOND, FIRST], [
				QUEUED_NOTE,
				GAP_NOTE,
			]);
			expect(noteCopies(sent, [QUEUED_NOTE, GAP_NOTE])).toEqual(eachNote([QUEUED_NOTE, GAP_NOTE], 1));
			expect(sent.indexOf(QUEUED_NOTE)).toBeLessThan(sent.indexOf(GAP_NOTE));
			expect(view.notesInLiveFile).toEqual([QUEUED_NOTE, GAP_NOTE]);
		}, 60_000);
	}

	for (const retryOutcome of ["live", "pre-live failure"] as const) {
		it(`queue filter abort defers held advice until a busy retry ends in ${retryOutcome}`, async () => {
			const PROMPT = "Prompt whose claim loses the first idle race.";
			const FAILURE = new Error("The retry could not claim the agent.");
			const view = await runTakeScenario(`busy-advice-${retryOutcome}`, async ({ session, takeInPrompt }) => {
				const take = await takeInPrompt(PROMPT, advisorCard(HELD_MATCH), [nextTurnNote(QUEUED_NOTE)]);
				const waiting = Promise.withResolvers<void>();
				const releaseRetry = Promise.withResolvers<void>();
				const prompt = session.agent.prompt.bind(session.agent);
				const idle = session.agent.waitForIdle.bind(session.agent);
				const promptSpy = vi.spyOn(session.agent, "prompt").mockRejectedValueOnce(new AgentBusyError());
				const idleSpy = vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(async () => {
					waiting.resolve();
					await releaseRetry.promise;
				});
				if (retryOutcome === "pre-live failure") promptSpy.mockRejectedValueOnce(FAILURE);
				promptSpy.mockImplementation(prompt);
				idleSpy.mockImplementation(idle);
				try {
					const finishing = take.finish();
					await waiting.promise;
					await session.abort({ reason: USER_INTERRUPT_LABEL });
					expect(
						session.sessionManager
							.getEntries()
							.filter(entry => entry.type === "custom_message" && entry.customType === "advisor"),
					).toHaveLength(0);
					releaseRetry.resolve();
					await finishing;
					// Either the successful run persisted the card, or the never-live release preserved it, never both.
					expect(
						session.sessionManager
							.getEntries()
							.filter(entry => entry.type === "custom_message" && entry.customType === "advisor"),
					).toHaveLength(1);
				} finally {
					releaseRetry.resolve();
					promptSpy.mockRestore();
					idleSpy.mockRestore();
				}
			});
			expect(view.promptErrors).toEqual(retryOutcome === "live" ? [] : [FAILURE]);
			expect(view.requests).toHaveLength(retryOutcome === "live" ? 2 : 1);
			for (const request of view.requests) expect(copiesIn(request.messages, HELD_MATCH)).toBe(1);
			expect(view.notesInLiveFile).toEqual([QUEUED_NOTE]);
		}, 60_000);
	}

	it("queue take lifetime restores a hidden drain returning false before live and applies abort filters once", async () => {
		let drain: HeldDrain | undefined;
		const STOP = "HIDDEN-DRAIN-STOP-CONTEXT";
		const ADVICE = "HIDDEN-DRAIN-ADVICE";
		const view = await runTakeScenario("drain-false", async ({ session, takeInPrompt, drainHiddenInPrompt }) => {
			const take = await takeInPrompt(HOLDING_PROMPT, QUEUED_NOTE);
			drain = await drainHiddenInPrompt([
				{ ...nextTurnNote(STOP), customType: "session-stop-continuation" },
				advisorCard(ADVICE),
				...HIDDEN_NOTES,
			]);
			// abort waits for the drain task. Its synchronous generation bump makes the released drain return false.
			const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			drain.finish();
			await aborting;
			await take.finish();
		});
		const sent = expectDroppedTakes(view, [HOLDING_PROMPT], [QUEUED_NOTE]);
		expect(drain?.queued).toEqual([false, false, false, false]);
		expect(drain?.taken).toContain(STOP);
		expect(drain?.taken).toContain(ADVICE);
		expect(noteCopies(sent, [STOP, ADVICE, QUEUED_NOTE, ...HIDDEN_NOTES])).toEqual({
			[STOP]: 0,
			[ADVICE]: 1,
			[QUEUED_NOTE]: 1,
			...eachNote(HIDDEN_NOTES, 1),
		});
		expect(view.notesInLiveFile).toEqual([QUEUED_NOTE, ...HIDDEN_NOTES]);
	}, 60_000);

	it("queue take lifetime never requeues a hidden drain after its live claim later throws", async () => {
		const AFTER_LIVE = new Error("The claimed drain failed after its run completed.");
		const view = await runTakeScenario(
			"drain-post-live-throw",
			async ({ session, takeInPrompt, drainHiddenInPrompt }) => {
				const take = await takeInPrompt(HOLDING_PROMPT, QUEUED_NOTE);
				const drain = await drainHiddenInPrompt(HIDDEN_NOTES);
				const prompt = session.agent.prompt.bind(session.agent);
				const completed = Promise.withResolvers<void>();
				const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementationOnce(async (messages, options) => {
					if (typeof messages === "string" || Array.isArray(options)) {
						throw new Error("Expected the hidden drain's message batch and prompt options.");
					}
					await prompt(messages, options);
					completed.resolve();
					throw AFTER_LIVE;
				});
				try {
					drain.finish();
					await completed.promise;
					await take.finish();
				} finally {
					promptSpy.mockRestore();
				}
			},
		);
		expect({ promptErrors: view.promptErrors, dropped: view.dropped }).toEqual({ promptErrors: [], dropped: [] });
		expect(view.requests).toHaveLength(3);
		for (const request of view.requests) {
			expect(noteCopies(request.messages, HIDDEN_NOTES)).toEqual(eachNote(HIDDEN_NOTES, 1));
		}
		// The drain writes once; neither the holding prompt nor the explicit next prompt records its messages again.
		expect(view.notesInLiveFile).toEqual([...HIDDEN_NOTES, QUEUED_NOTE]);
	}, 60_000);

	it("queue take lifetime restores a hidden drain refused by the cost cap before its own take", async () => {
		const view = await runTakeScenario("drain-cap-refusal", async ({ session, takeInPrompt }) => {
			const take = await takeInPrompt(HOLDING_PROMPT, QUEUED_NOTE);
			session.costGate.record(1.5);
			cfgSessionMaxCost.override(session.settings, 1);
			const refused = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE) refused.resolve();
			});
			try {
				for (const [index, note] of HIDDEN_NOTES.entries()) {
					expect(
						await session.sendCustomMessage(nextTurnNote(note), {
							deliverAs: "nextTurn",
							triggerTurn: index === HIDDEN_NOTES.length - 1,
						}),
					).toBe(false);
				}
				await refused.promise;
				cfgSessionMaxCost.override(session.settings, 10);
				await take.finish();
			} finally {
				unsubscribe();
			}
		});
		expect({ promptErrors: view.promptErrors, dropped: view.dropped }).toEqual({ promptErrors: [], dropped: [] });
		expect(view.requests).toHaveLength(2);
		expect(noteCopies(view.requests[0]?.messages, HIDDEN_NOTES)).toEqual(eachNote(HIDDEN_NOTES, 0));
		expect(noteCopies(view.requests[1]?.messages, HIDDEN_NOTES)).toEqual(eachNote(HIDDEN_NOTES, 1));
		expect(view.notesInLiveFile).toEqual([QUEUED_NOTE, ...HIDDEN_NOTES]);
	}, 60_000);

	it("queue take ordering survives restoring and retaking an earlier message while a later take is held", async () => {
		const THIRD = "THIRD-TAKE-NEW-CONTEXT";
		const view = await runTakeScenario("retaken-order", async ({ session, takeInPrompt }) => {
			const first = await takeInPrompt("First pending prompt.", QUEUED_NOTE);
			await session.abort();
			const second = await takeInPrompt("Second pending prompt.", GAP_NOTE);
			await session.abort();
			await first.finish();
			const third = await takeInPrompt("Third pending prompt.", THIRD);
			expect(third.taken).toContain(QUEUED_NOTE);
			await session.abort();
			await second.finish();
			await third.finish();
		});
		expect(view.promptErrors).toEqual([]);
		expect(view.requests).toHaveLength(1);
		expect(view.notesInLiveFile).toEqual([QUEUED_NOTE, GAP_NOTE, THIRD]);
		expect(noteCopies(view.requests[0]?.messages, [QUEUED_NOTE, GAP_NOTE, THIRD])).toEqual(
			eachNote([QUEUED_NOTE, GAP_NOTE, THIRD], 1),
		);
	}, 60_000);

	for (const filterAfterRelease of [false, true]) {
		it(`queue filter guards leave ${filterAfterRelease ? "a rollback snapshot" : "an old-epoch take"} with the transcript a failed switch restores`, async () => {
			const VIBE = "VIBE-CONTEXT-FROM-THE-OLD-TRANSCRIPT";
			const view = await runTakeScenario(
				`filter-snapshot-${filterAfterRelease}`,
				async ({ session, otherSessionFile, takeInPrompt }) => {
					const take = await takeInPrompt("Prompt preceding a failed switch.", advisorCard(HELD_MATCH), [
						nextTurnNote(QUEUED_NOTE),
						{ ...nextTurnNote(VIBE), customType: VIBE_MODE_CONTEXT_MESSAGE_TYPE },
					]);
					const opening = Promise.withResolvers<void>();
					const failOpen = Promise.withResolvers<void>();
					const openSpy = vi.spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
						opening.resolve();
						await failOpen.promise;
						throw new Error("The switch target could not be opened.");
					});
					const switching = session.switchSession(otherSessionFile).catch((error: unknown) => error);
					try {
						await opening.promise;
						if (filterAfterRelease) await take.finish();
						session.setVibeModeState(undefined);
						await session.abort({ reason: USER_INTERRUPT_LABEL });
						if (!filterAfterRelease) await take.finish();
					} finally {
						failOpen.resolve();
						expect(await switching).toBeInstanceOf(Error);
						openSpy.mockRestore();
					}
				},
			);
			const sent = expectDroppedTakes(view, ["Prompt preceding a failed switch."], [HELD_MATCH]);
			expect(noteCopies(sent, [HELD_MATCH, QUEUED_NOTE, VIBE])).toEqual(
				eachNote([HELD_MATCH, QUEUED_NOTE, VIBE], 1),
			);
			expect(view.notesInLiveFile).toEqual([QUEUED_NOTE]);
		}, 60_000);
	}

	it("queue take persistence warning reaches the next request once when the store fails again while a never-live prompt holds the first", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-take-persistence-warning-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const PROMPT = "Prompt holding the first persistence warning.";
		// The session store refuses every append while it is down, as a full disk does.
		const storage = new MemorySessionStorage();
		const appendChunk = storage.appendSync.bind(storage);
		let storeDown = false;
		vi.spyOn(storage, "appendSync").mockImplementation((file, chunk) => {
			if (storeDown) throw new Error("ENOSPC: synthetic session append failure");
			appendChunk(file, chunk);
		});
		const compacting = Promise.withResolvers<string>();
		const compactionRelease = Promise.withResolvers<void>();
		const checkCompaction = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		const compactionSpy = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementationOnce(async function (this: SessionMaintenance, messages: AgentMessage[]) {
				compacting.resolve(JSON.stringify(messages));
				await compactionRelease.promise;
				return checkCompaction.call(this, messages);
			});
		cleanups.push(() => compactionSpy.mockRestore());
		let warnings: AgentMessage[] = [];
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				const { sessionManager } = session;
				await sessionManager.ensureOnDisk();
				storeDown = true;
				sessionManager.appendCustomEntry("lost-before-the-prompt");
				expect(sessionManager.getPersistenceFailure()).toBeDefined();
				const held = session.prompt(PROMPT);
				try {
					// The prompt took the first warning and waits after its take, before its run could claim it.
					expect(await compacting.promise).toContain("session-persistence-error");
					storeDown = false;
					sessionManager.appendCustomEntry("recovered-while-the-prompt-holds-the-warning");
					expect(sessionManager.getPersistenceFailure()).toBeUndefined();
					storeDown = true;
					sessionManager.appendCustomEntry("lost-again-while-the-prompt-holds-the-warning");
					expect(sessionManager.getPersistenceFailure()).toBeDefined();
					await session.abort();
				} finally {
					compactionRelease.resolve();
				}
				await held;
				await session.prompt(NEXT_PROMPT);
				await session.waitForIdle();
				warnings = session.agent.state.messages.filter(
					message => message.role === "custom" && message.customType === "session-persistence-error",
				);
				storeDown = false;
				sessionManager.appendCustomEntry("recovered-after-the-next-prompt");
				expect(sessionManager.getPersistenceFailure()).toBeUndefined();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [],
				storage,
				settings: { "retry.enabled": false, "compaction.enabled": false },
			},
		);
		expect(requests).toHaveLength(1);
		const [warning] = warnings;
		if (warning?.role !== "custom" || typeof warning.content !== "string") {
			throw new Error("Expected the persistence warning to be a hidden custom message");
		}
		// The prompt that never ran put the first warning back, and the second failure queued none beside it: the model
		// is told once, as it would be had no prompt taken the first.
		expect(copiesIn(requests[0]?.messages, warning.content)).toBe(1);
		expect(warnings).toHaveLength(1);
	}, 60_000);

	/**
	 * Each held prompt took its nextTurn message, sent nothing and was dropped; only the next prompt's request went out.
	 * Returns that request's messages, as JSON.
	 */
	function expectDroppedTakes(view: TakeScenarioView, prompts: string[], notes: string[]): string {
		expect(view.takes.map(take => take.queued)).toEqual(notes.map(() => false));
		view.takes.forEach((take, index) => {
			expect(take.taken).toContain(notes[index]);
		});
		expect({ promptErrors: view.promptErrors, dropped: view.dropped }).toEqual({
			promptErrors: [],
			dropped: prompts,
		});
		expect(view.requests).toHaveLength(1);
		const sent = JSON.stringify(view.requests[0]?.messages);
		expect(sent).toContain(NEXT_PROMPT);
		for (const prompt of prompts) expect(sent).not.toContain(prompt);
		return sent;
	}

	it.each(["entry hydration", "whole inner drain"] as const)(
		"refuses an idle-only fork when a real prompt starts during %s and preserves queued input order",
		async boundary => {
			using dir = TempDir.createSync("@pi-fork-preparation-busy-");
			await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
			const seeded = await seedTwoExchangeSession(dir);
			const requestStarted = Promise.withResolvers<void>();
			const releaseResponse = Promise.withResolvers<void>();
			const { requests } = await runSession(
				dir,
				seeded.sessionFile,
				async (session, requests) => {
					const manager = session.sessionManager;
					const sourceId = manager.getSessionId();
					session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
					const enqueue = (text: string) =>
						session.sendCustomMessage(nextTurnNote(text), { deliverAs: "nextTurn", triggerTurn: true });
					expect(await enqueue(QUEUED_NOTE)).toBe(false);
					const reached = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					let restoreBoundary: () => void;
					if (boundary === "entry hydration") {
						const hydrate = session.hydratePersistedSubagents.bind(session);
						const spy = vi.spyOn(session, "hydratePersistedSubagents").mockImplementation(async () => {
							await hydrate();
							reached.resolve();
							await release.promise;
						});
						restoreBoundary = () => spy.mockRestore();
					} else {
						const storage = manager.getStorage();
						const openWriter = storage.openWriter.bind(storage);
						let inner = false;
						let held = false;
						const writerSpy = vi.spyOn(storage, "openWriter").mockImplementation((file, options) => {
							const writer = openWriter(file, options);
							const close = writer.close.bind(writer);
							vi.spyOn(writer, "close").mockImplementation(async () => {
								if (inner && !held) {
									held = true;
									reached.resolve();
									await release.promise;
								}
								await close();
							});
							return writer;
						});
						manager.appendCustomEntry("open-fork-source-writer", {});
						manager.appendCustomEntry("append-through-fork-source-writer", {});
						await manager.flush();
						const fork = manager.fork.bind(manager);
						const forkSpy = vi.spyOn(manager, "fork").mockImplementation(async (tree, options) => {
							inner = true;
							try {
								return await fork(tree, options);
							} finally {
								inner = false;
							}
						});
						restoreBoundary = () => {
							forkSpy.mockRestore();
							writerSpy.mockRestore();
						};
					}
					cleanups.push(restoreBoundary);
					const forking = (
						boundary === "entry hydration"
							? session.fork(seeded.secondQuestionId)
							: session.fork(undefined, { requireIdle: true })
					).then(
						value => value,
						(error: unknown) => error,
					);
					let prompting: Promise<boolean> | undefined;
					try {
						await Promise.race([
							reached.promise,
							forking.then(() => {
								throw new Error("Fork settled before reaching the held preparation boundary");
							}),
						]);
						prompting = session.prompt("Prompt admitted while fork preparation waits.");
						await requestStarted.promise;
						expect(session.isBusyForSnapshot).toBe(true);
						expect(await session.sendCustomMessage(nextTurnNote(GAP_NOTE), { deliverAs: "nextTurn" })).toBe(
							false,
						);
						release.resolve();
						expect(await forking).toBeInstanceOf(SessionBusyError);
						expect(session.sessionFile).toBe(seeded.sessionFile);
						expect(manager.getSessionId()).toBe(sourceId);
						expect(requests).toHaveLength(1);
					} finally {
						release.resolve();
						releaseResponse.resolve();
						restoreBoundary();
						await forking;
						await prompting;
					}
					await session.waitForIdle();
					await session.prompt(NEXT_PROMPT);
					await session.waitForIdle();
					const notes = (await loadEntriesFromFile(session.sessionFile!)).flatMap(entry =>
						entry.type === "custom_message" && entry.customType === "taken-next-turn"
							? [contentText(entry.content)]
							: [],
					);
					expect(notes).toEqual([QUEUED_NOTE, GAP_NOTE]);
					expect(copiesIn(requests[0]?.messages, QUEUED_NOTE)).toBe(boundary === "entry hydration" ? 0 : 1);
					expect(copiesIn(requests[1]?.messages, QUEUED_NOTE)).toBe(1);
					expect(copiesIn(requests[1]?.messages, GAP_NOTE)).toBe(1);
					expect(JSON.stringify(requests[1]?.messages)).toContain("Abandoned answer.");
				},
				{
					model: ["anthropic", "claude-opus-5-5"],
					extensions: [],
					reply: turn => {
						if (turn !== 1) return answer(turn);
						requestStarted.resolve();
						return heldOpen(answer(turn), releaseResponse.promise);
					},
					settings: { "retry.enabled": false, "compaction.enabled": false },
				},
			);
			expect(requests).toHaveLength(2);
		},
		60_000,
	);

	it("drops a direct image prompt whose preparation waits through a whole fork's final drain", async () => {
		using dir = TempDir.createSync("@pi-fork-drain-image-prompt-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const seeded = await seedTwoExchangeSession(dir);
		const PROMPT = "Image prompt admitted while the fork's final drain waits.";
		const { requests } = await runSession(
			dir,
			seeded.sessionFile,
			async (session, requests) => {
				const manager = session.sessionManager;
				const storage = manager.getStorage();
				const draining = Promise.withResolvers<void>();
				const releaseDrain = Promise.withResolvers<void>();
				const normalizing = Promise.withResolvers<void>();
				const releaseNormalization = Promise.withResolvers<void>();
				let insideManagerFork = false;
				let drainHeld = false;
				const openWriter = storage.openWriter.bind(storage);
				const writerSpy = vi.spyOn(storage, "openWriter").mockImplementation((file, options) => {
					const writer = openWriter(file, options);
					const close = writer.close.bind(writer);
					vi.spyOn(writer, "close").mockImplementation(async () => {
						if (insideManagerFork && !drainHeld) {
							drainHeld = true;
							draining.resolve();
							await releaseDrain.promise;
						}
						await close();
					});
					return writer;
				});
				manager.appendCustomEntry("open-fork-source-writer", {});
				manager.appendCustomEntry("append-through-fork-source-writer", {});
				await manager.flush();
				const fork = manager.fork.bind(manager);
				const forkSpy = vi.spyOn(manager, "fork").mockImplementation(async (tree, options) => {
					insideManagerFork = true;
					try {
						return await fork(tree, options);
					} finally {
						insideManagerFork = false;
					}
				});
				const normalize = imageLoading.normalizeModelContextImages;
				let normalizationHeld = false;
				const normalizeSpy = vi
					.spyOn(imageLoading, "normalizeModelContextImages")
					.mockImplementation(async (images, options) => {
						const normalized = await normalize(images, options);
						if (images?.length && !normalizationHeld) {
							normalizationHeld = true;
							normalizing.resolve();
							await releaseNormalization.promise;
						}
						return normalized;
					});
				const restore = () => {
					normalizeSpy.mockRestore();
					forkSpy.mockRestore();
					writerSpy.mockRestore();
				};
				cleanups.push(restore);
				const forking = session.fork(undefined, { requireIdle: true }).then(
					value => value,
					(error: unknown) => error,
				);
				let prompting: Promise<unknown> | undefined;
				try {
					await Promise.race([
						draining.promise,
						forking.then(() => {
							throw new Error("Fork settled before reaching the held writer drain");
						}),
					]);
					prompting = session
						.prompt(PROMPT, {
							throwOnDrop: true,
							images: [
								{
									type: "image",
									data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
									mimeType: "image/png",
								},
							],
						})
						.catch((error: unknown) => error);
					await Promise.race([
						normalizing.promise,
						prompting.then(() => {
							throw new Error("Prompt settled before its image preparation waited");
						}),
					]);
					expect(session.isBusyForSnapshot).toBe(false);
					releaseDrain.resolve();
					expect(await forking).toBe(true);
					expect(session.sessionFile).not.toBe(seeded.sessionFile);
					releaseNormalization.resolve();
					expect(await prompting).toBeInstanceOf(PromptDroppedError);
					await session.waitForIdle();
				} finally {
					releaseDrain.resolve();
					releaseNormalization.resolve();
					restore();
					await forking;
					await prompting;
				}
				expect(requests).toHaveLength(0);
				expect(JSON.stringify(manager.getEntries())).not.toContain(PROMPT);
				expect(JSON.stringify(await loadEntriesFromFile(session.sessionFile!))).not.toContain(PROMPT);
				expect(JSON.stringify(await loadEntriesFromFile(seeded.sessionFile))).not.toContain(PROMPT);
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [],
				settings: { "retry.enabled": false, "compaction.enabled": false },
			},
		);
		expect(requests).toHaveLength(0);
	}, 60_000);

	it("keeps nextTurn messages in enqueue order when a branch's post-discard flush fails", async () => {
		using dir = TempDir.createSync("@pi-branch-flush-keeps-next-turn-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const storage = new MemorySessionStorage();
		const failure = new Error("ENOSPC: branch preparation cannot be saved");
		let storeDown = false;
		const append = storage.appendSync.bind(storage);
		const write = storage.writeTextSync.bind(storage);
		vi.spyOn(storage, "appendSync").mockImplementation((file, chunk) => {
			if (storeDown) throw failure;
			append(file, chunk);
		});
		vi.spyOn(storage, "writeTextSync").mockImplementation((file, content, options) => {
			if (storeDown) throw failure;
			write(file, content, options);
		});
		const { requests } = await runSession(
			dir,
			undefined,
			async (session, requests) => {
				await session.prompt("Initial prompt");
				await session.waitForIdle();
				const manager = session.sessionManager;
				const entryId = manager.appendMessage({ role: "user", content: "Branch before this", timestamp: 3 });
				await manager.flush();
				const sourceFile = session.sessionFile;
				session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
				expect(
					await session.sendCustomMessage(nextTurnNote(QUEUED_NOTE), { deliverAs: "nextTurn", triggerTurn: true }),
				).toBe(false);
				const flushing = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const flush = manager.flush.bind(manager);
				let calls = 0;
				const flushSpy = vi.spyOn(manager, "flush").mockImplementation(async () => {
					if (++calls === 2) {
						flushing.resolve();
						await release.promise;
					}
					return flush();
				});
				const branching = session.branch(entryId).then(
					() => undefined,
					(error: unknown) => error,
				);
				try {
					await flushing.promise;
					expect(
						await session.sendCustomMessage(nextTurnNote(GAP_NOTE), { deliverAs: "nextTurn", triggerTurn: true }),
					).toBe(false);
					storeDown = true;
					manager.appendCustomEntry("unsaved-branch-preparation");
					release.resolve();
					expect(await branching).toBe(failure);
					expect(session.sessionFile).toBe(sourceFile);
					expect(requests).toHaveLength(1);
				} finally {
					storeDown = false;
					release.resolve();
					await branching;
					flushSpy.mockRestore();
				}
				await manager.recoverPersistenceFromCurrentState();
				await session.prompt(NEXT_PROMPT);
				await session.waitForIdle();
				expect(copiesIn(requests[1]?.messages, QUEUED_NOTE)).toBe(1);
				expect(copiesIn(requests[1]?.messages, GAP_NOTE)).toBe(1);
				const entries = await loadEntriesFromFile(session.sessionFile!, storage);
				const notes = entries.flatMap(entry =>
					entry.type === "custom_message" && entry.customType === "taken-next-turn"
						? [contentText(entry.content)]
						: [],
				);
				expect(notes).toEqual([QUEUED_NOTE, GAP_NOTE]);
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [],
				storage,
				settings: { "retry.enabled": false, "compaction.enabled": false },
			},
		);
		expect(requests).toHaveLength(2);
	}, 60_000);

	it.each(["pre-reset move rejection", "reset then move rejection", "in-memory reset"] as const)(
		"keeps nextTurn input owned by the selected transcript across an empty branch: %s",
		async outcome => {
			using dir = TempDir.createSync("@pi-empty-branch-next-turn-");
			await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
			const storage = new FileSessionStorage();
			const owners: SessionManager[] = [];
			const failure = new Error("Empty branch preparation failed");
			const manager =
				outcome === "in-memory reset"
					? SessionManager.inMemory(dir.path())
					: SessionManager.create(dir.path(), dir.join("sessions"), storage);
			const firstId = manager.appendMessage({ role: "user", content: "Original first request", timestamp: 1 });
			manager.appendMessage(createAssistantMessage("Original answer"));
			await manager.flush();
			const { requests } = await runSession(
				dir,
				undefined,
				async (session, requests) => {
					expect(manager.getEntry(firstId)?.parentId).toBeNull();
					const originalHeader = manager.getHeader();
					session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
					const enqueue = (text: string) =>
						session.sendCustomMessage(nextTurnNote(text), { deliverAs: "nextTurn", triggerTurn: true });
					expect(await enqueue(QUEUED_NOTE)).toBe(false);
					const move = async () => {
						const file = manager.getSessionFile();
						if (!file) throw new Error("Expected a persisted source for the journal move");
						const id = manager.getSessionId();
						manager.giveUpSessionClaim(id);
						const owner = await SessionManager.open(file, undefined, storage);
						owners.push(owner);
						owner.claimForWriting();
						owner.appendCustomEntry("other-writer", {});
						await owner.flush();
						manager.appendCustomEntry("move-during-empty-branch", {});
						await manager.flush();
						expect(manager.getSessionFile()).not.toBe(file);
						expect(manager.getHeader()?.parentSession).toBe(id);
					};
					const resolveOrigin = manager.resolveBranchOrigin.bind(manager);
					const ensureOnDisk = manager.ensureOnDisk.bind(manager);
					const resolveSpy = vi.spyOn(manager, "resolveBranchOrigin");
					const ensureSpy = vi.spyOn(manager, "ensureOnDisk");
					if (outcome === "pre-reset move rejection") {
						resolveSpy.mockImplementationOnce(async leafId => {
							await resolveOrigin(leafId);
							expect(await enqueue(GAP_NOTE)).toBe(false);
							await move();
							throw failure;
						});
					} else if (outcome === "reset then move rejection") {
						ensureSpy.mockImplementationOnce(async () => {
							await ensureOnDisk();
							expect(manager.getHeader()).not.toBe(originalHeader);
							expect(await enqueue(GAP_NOTE)).toBe(false);
							await move();
							throw failure;
						});
					}
					const subscribe = manager.onLocationChanged.bind(manager);
					const subscriptions = new Set<() => void>();
					let subscribed = 0;
					const locationSpy = vi.spyOn(manager, "onLocationChanged").mockImplementation(callback => {
						subscribed++;
						subscriptions.add(callback);
						const unsubscribe = subscribe(callback);
						return () => {
							subscriptions.delete(callback);
							unsubscribe();
						};
					});
					try {
						const result = await session.branch(firstId).then(
							value => {
								expect(subscriptions.size).toBe(0);
								return value;
							},
							(error: unknown) => {
								expect(subscriptions.size).toBe(0);
								return error;
							},
						);
						if (outcome === "in-memory reset") {
							expect(result).toMatchObject({ cancelled: false });
							expect(session.sessionFile).toBeUndefined();
							expect(manager.getHeader()?.parentSession).toBeUndefined();
							expect(manager.getHeader()?.forkTrigger).toBeUndefined();
							expect(await enqueue(GAP_NOTE)).toBe(false);
						} else {
							expect(result).toBe(failure);
						}
					} finally {
						locationSpy.mockRestore();
						resolveSpy.mockRestore();
						ensureSpy.mockRestore();
					}
					await session.prompt(NEXT_PROMPT);
					await session.waitForIdle();
					const expected = outcome === "pre-reset move rejection" ? [QUEUED_NOTE, GAP_NOTE] : [GAP_NOTE];
					const notes = manager
						.getEntries()
						.flatMap(entry =>
							entry.type === "custom_message" && entry.customType === "taken-next-turn"
								? [contentText(entry.content)]
								: [],
						);
					expect(notes).toEqual(expected);
					expect(copiesIn(requests[0]?.messages, QUEUED_NOTE)).toBe(
						outcome === "pre-reset move rejection" ? 1 : 0,
					);
					expect(copiesIn(requests[0]?.messages, GAP_NOTE)).toBe(1);
					expect(subscribed).toBe(1);
				},
				{
					model: ["anthropic", "claude-opus-5-5"],
					extensions: [],
					storage,
					sessionManager: manager,
					settings: { "retry.enabled": false, "compaction.enabled": false },
				},
			).finally(async () => {
				await Promise.all(owners.map(owner => owner.close()));
			});
			expect(requests).toHaveLength(1);
		},
		60_000,
	);

	it("puts none of the nextTurn messages a prompt took back on the transcript a branch that superseded the prompt left", async () => {
		const PROMPT = "Prompt superseded by a branch.";
		const view = await runTakeScenario("branch", async ({ session, secondQuestionId, takeInPrompt }) => {
			const take = await takeInPrompt(PROMPT, QUEUED_NOTE);
			expect((await session.branch(secondQuestionId)).cancelled).toBe(false);
			await take.finish();
		});
		const sent = expectDroppedTakes(view, [PROMPT], [QUEUED_NOTE]);
		expect(sent).toContain("Retained answer.");
		expect(sent).not.toContain("Abandoned answer.");
		// The branch's clear of the queue would have removed the message: the next request on the branch's transcript
		// does not carry it, and neither session file records it.
		expect(copiesIn(view.requests[0]?.messages, QUEUED_NOTE)).toBe(0);
		expect({ live: view.notesInLiveFile, seeded: view.notesInSeededFile }).toEqual({ live: [], seeded: [] });
	}, 60_000);

	it("puts the nextTurn messages a prompt took back for the next prompt when an abort supersedes the prompt", async () => {
		const PROMPT = "Prompt superseded by an abort.";
		const view = await runTakeScenario("abort", async ({ session, takeInPrompt }) => {
			const take = await takeInPrompt(PROMPT, QUEUED_NOTE);
			await session.abort();
			await take.finish();
		});
		const sent = expectDroppedTakes(view, [PROMPT], [QUEUED_NOTE]);
		expect(sent).toContain("Abandoned answer.");
		// No clear: the queue would still hold the message, so the next prompt carries it once and records it.
		expect(copiesIn(view.requests[0]?.messages, QUEUED_NOTE)).toBe(1);
		expect(view.notesInLiveFile).toEqual([QUEUED_NOTE]);
	}, 60_000);

	it("puts the nextTurn messages a prompt took back with the queue a rolled-back session switch restores, when the prompt ends while the switch runs", async () => {
		const PROMPT = "Prompt superseded by a switch that rolls back.";
		const view = await runTakeScenario("switch-rollback", async ({ session, otherSessionFile, takeInPrompt }) => {
			const take = await takeInPrompt(PROMPT, QUEUED_NOTE);
			const opening = Promise.withResolvers<void>();
			const failOpen = Promise.withResolvers<void>();
			const openSpy = vi.spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async () => {
				opening.resolve();
				await failOpen.promise;
				throw new Error("The switch target cannot be read.");
			});
			cleanups.push(() => openSpy.mockRestore());
			const switching = session.switchSession(otherSessionFile).then(
				() => undefined,
				(error: unknown) => error,
			);
			// The switch has cleared the queue and opens the target: the prompt ends now, before the switch fails.
			await opening.promise;
			await take.finish();
			failOpen.resolve();
			expect(await switching).toBeInstanceOf(Error);
		});
		const sent = expectDroppedTakes(view, [PROMPT], [QUEUED_NOTE]);
		expect(sent).toContain("Abandoned answer.");
		// The rollback restores the queue the switch cleared, which would still hold the message.
		expect(copiesIn(view.requests[0]?.messages, QUEUED_NOTE)).toBe(1);
		expect(view.notesInLiveFile).toEqual([QUEUED_NOTE]);
	}, 60_000);

	/**
	 * Branches from a /btw answer while `duringFlush` runs: branchFromBtw() clears the queue, then waits in its session
	 * flush, and its commit drops a prompt that took a nextTurn message in that wait.
	 */
	async function branchFromBtwHeldInFlush(session: AgentSession, duringFlush: () => Promise<void>): Promise<void> {
		const leafId = session.sessionManager.getLeafId();
		if (!leafId) throw new Error("Expected a leaf to branch the /btw answer from");
		const flushing = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const flush = session.sessionManager.flush.bind(session.sessionManager);
		const flushSpy = vi.spyOn(session.sessionManager, "flush").mockImplementationOnce(async () => {
			flushing.resolve();
			await releaseFlush.promise;
			return flush();
		});
		cleanups.push(() => flushSpy.mockRestore());
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "The /btw answer." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const branching = session.branchFromBtw(
			"The /btw question.",
			answer,
			leafId,
			session.sessionManager.getSessionId(),
		);
		try {
			await flushing.promise;
			await duringFlush();
		} finally {
			releaseFlush.resolve();
		}
		expect((await branching).cancelled).toBe(false);
	}

	it("puts a nextTurn message queued after a /btw branch's clear back on the /btw transcript once, when the branch's commit drops the prompt that took it", async () => {
		const GAP_PROMPT = "Prompt admitted while the /btw branch flushes.";
		const view = await runTakeScenario("btw-gap", async ({ session, takeInPrompt }) => {
			let take: HeldTake | undefined;
			await branchFromBtwHeldInFlush(session, async () => {
				take = await takeInPrompt(GAP_PROMPT, GAP_NOTE);
			});
			await take?.finish();
		});
		const sent = expectDroppedTakes(view, [GAP_PROMPT], [GAP_NOTE]);
		expect(sent).toContain("The /btw answer.");
		// Queued after the clear, the message is one the queue would still hold: it reaches the /btw transcript once.
		expect(copiesIn(view.requests[0]?.messages, GAP_NOTE)).toBe(1);
		expect({ live: view.notesInLiveFile, seeded: view.notesInSeededFile }).toEqual({ live: [GAP_NOTE], seeded: [] });
	}, 60_000);

	it("puts none of a nextTurn message taken before a /btw branch's clear on either transcript, and the one queued after the clear on the /btw transcript once", async () => {
		const QUEUED_PROMPT = "Prompt that took the message before the /btw branch.";
		const GAP_PROMPT = "Prompt admitted while the /btw branch flushes.";
		const view = await runTakeScenario("btw-before-clear", async ({ session, takeInPrompt }) => {
			const before = await takeInPrompt(QUEUED_PROMPT, QUEUED_NOTE);
			// A prompt in its setup holds the session busy for /btw; an abort ends that hold while the prompt still waits.
			await session.abort();
			let gap: HeldTake | undefined;
			await branchFromBtwHeldInFlush(session, async () => {
				gap = await takeInPrompt(GAP_PROMPT, GAP_NOTE);
			});
			await gap?.finish();
			await before.finish();
		});
		const sent = expectDroppedTakes(view, [GAP_PROMPT, QUEUED_PROMPT], [QUEUED_NOTE, GAP_NOTE]);
		expect(sent).toContain("The /btw answer.");
		// The /btw branch's clear would have removed the message queued before it: neither transcript gets it. The one
		// queued after the clear reaches the /btw transcript once.
		expect(copiesIn(view.requests[0]?.messages, QUEUED_NOTE)).toBe(0);
		expect(copiesIn(view.requests[0]?.messages, GAP_NOTE)).toBe(1);
		expect({ live: view.notesInLiveFile, seeded: view.notesInSeededFile }).toEqual({ live: [GAP_NOTE], seeded: [] });
	}, 60_000);

	const HIDDEN_NOTES = ["HIDDEN-NEXT-TURN-NOTE-DRAINED-FIRST", "HIDDEN-NEXT-TURN-NOTE-DRAINED-LAST"];
	const HOLDING_PROMPT = "Prompt whose setup keeps the session busy while the hidden messages drain.";

	/** How many copies of each of `notes` `messages` holds, by note. */
	function noteCopies(messages: unknown, notes: string[]): Record<string, number> {
		return Object.fromEntries(notes.map(note => [note, copiesIn(messages, note)]));
	}
	function eachNote(notes: string[], copies: number): Record<string, number> {
		return Object.fromEntries(notes.map(note => [note, copies]));
	}

	it("puts none of the hidden nextTurn messages the queued-hidden drain took back on the transcript a branch left, when the drain's prompt throws after the branch", async () => {
		let drain: HeldDrain | undefined;
		const view = await runTakeScenario(
			"hidden-drain-branch",
			async ({ session, secondQuestionId, takeInPrompt, drainHiddenInPrompt }) => {
				const take = await takeInPrompt(HOLDING_PROMPT, QUEUED_NOTE);
				drain = await drainHiddenInPrompt(HIDDEN_NOTES);
				expect((await session.branch(secondQuestionId)).cancelled).toBe(false);
				drain.fail(new Error("The drain's pre-prompt compaction check failed."));
				await take.finish();
			},
		);
		expect(drain?.queued).toEqual([false, false]);
		for (const note of HIDDEN_NOTES) expect(drain?.taken).toContain(note);
		const sent = expectDroppedTakes(view, [HOLDING_PROMPT], [QUEUED_NOTE]);
		expect(sent).toContain("Retained answer.");
		expect(sent).not.toContain("Abandoned answer.");
		// The branch's clear came after the drain took the messages and would have removed them: the next request on
		// the branch's transcript carries none of them, and neither session file records them.
		const notes = [QUEUED_NOTE, ...HIDDEN_NOTES];
		expect(noteCopies(view.requests[0]?.messages, notes)).toEqual(eachNote(notes, 0));
		expect({ live: view.notesInLiveFile, seeded: view.notesInSeededFile }).toEqual({ live: [], seeded: [] });
	}, 60_000);

	it("puts every hidden nextTurn message the queued-hidden drain took back for the next prompt when the drain's prompt throws with no clear of the queue", async () => {
		let drain: HeldDrain | undefined;
		const view = await runTakeScenario("hidden-drain-throw", async ({ takeInPrompt, drainHiddenInPrompt }) => {
			const take = await takeInPrompt(HOLDING_PROMPT, QUEUED_NOTE);
			drain = await drainHiddenInPrompt(HIDDEN_NOTES);
			drain.fail(new Error("The drain's pre-prompt compaction check failed."));
			await take.finish();
		});
		expect(drain?.queued).toEqual([false, false]);
		for (const note of HIDDEN_NOTES) expect(drain?.taken).toContain(note);
		expect({ promptErrors: view.promptErrors, dropped: view.dropped }).toEqual({ promptErrors: [], dropped: [] });
		// The holding prompt goes on with the message it took; the queue would still hold the drained messages, so the
		// next prompt carries each once and records it.
		expect(view.requests).toHaveLength(2);
		const [holding, next] = view.requests.map(request => request.messages);
		expect(JSON.stringify(holding)).toContain(HOLDING_PROMPT);
		expect(noteCopies(holding, [QUEUED_NOTE, ...HIDDEN_NOTES])).toEqual({
			...eachNote([QUEUED_NOTE], 1),
			...eachNote(HIDDEN_NOTES, 0),
		});
		expect(JSON.stringify(next)).toContain(NEXT_PROMPT);
		expect(noteCopies(next, HIDDEN_NOTES)).toEqual(eachNote(HIDDEN_NOTES, 1));
		expect(view.notesInLiveFile).toEqual([QUEUED_NOTE, ...HIDDEN_NOTES]);
	}, 60_000);

	it("runs the handler once on the original model before usage routing selects the request's fallback and base prompt", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-usage-fallback-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const handlerModels: (string | undefined)[] = [];
		const healthChecks: string[] = [];
		const guideForModel: ExtensionFactory = pi => {
			pi.on("before_agent_start", (event, ctx) => {
				handlerModels.push(ctx.model?.id);
				return { systemPrompt: [...event.systemPrompt, `${GUIDE} model=${ctx.model?.id}`] };
			});
		};
		let routeBase: string[] = [];
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				await session.setActiveToolsByName(["read", "edit"]);
				await session.prompt("Run on whichever account is healthy.");
				await session.waitForIdle();
				routeBase = [...session.baseSystemPrompt];
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [guideForModel],
				toolNames: ["read", "edit"],
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-4-6"] },
					"edit.modelVariants": { "claude-sonnet": "replace" },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						return usageHealthFor(opts?.modelId === "claude-opus-5-5");
					});
				},
			},
		);

		// Usage admission cools the spent route without switching it (50581373f0). The handler therefore sees Opus;
		// the boundary chooses and fits Sonnet afterward (7aa98165, ff99dfd9), without running the handler again.
		expect(handlerModels).toEqual(["claude-opus-5-5"]);
		expect(healthChecks).toEqual(["claude-opus-5-5", "claude-sonnet-4-6", "claude-sonnet-4-6"]);
		expect(requests).toHaveLength(1);
		const sent = requests[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-sonnet-4-6");
		expect(copiesIn(sent.system, `${GUIDE} model=claude-opus-5-5`)).toBe(1);
		expect(copiesIn(sent.system, `${GUIDE} model=claude-sonnet-4-6`)).toBe(0);
		for (const part of routeBase) {
			expect(withoutCacheControl(sent.system)).toContain(JSON.stringify(part).slice(1, -1));
		}
		expect(JSON.stringify(sent.tools?.find(tool => tool.name === "edit")?.input_schema)).toContain("old_string");
	}, 60_000);

	it("sends a prompt under plan-yolo with the handler's prompt on the base that arming plan-yolo rebuilt", async () => {
		using dir = TempDir.createSync("@pi-prompt-admission-plan-yolo-");
		await Bun.write(dir.join("models.yml"), twoAnthropicModelsYml());
		const seenBases: string[][] = [];
		const recordsBase: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				seenBases.push([...event.systemPrompt]);
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let baseBeforeRun: string[] = [];
		let baseAfterRun: string[] = [];
		const { requests } = await runSession(
			dir,
			undefined,
			async session => {
				// Arming plan-yolo enables the built-in `write` for the plan file, which rebuilds the base prompt.
				await session.setActiveToolsByName(["read", "bash"]);
				baseBeforeRun = [...session.baseSystemPrompt];
				await session.prompt("Plan the change first.");
				await session.waitForIdle();
				baseAfterRun = [...session.baseSystemPrompt];
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [recordsBase],
				toolNames: ["read", "bash", "write"],
				planYoloTarget: ["anthropic", "claude-sonnet-4-6"],
				settings: { "retry.enabled": false },
			},
		);

		expect(requests).toHaveLength(1);
		const sent = requests[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-opus-5-5");
		expect(copiesIn(sent.system, GUIDE)).toBe(1);
		expect(baseAfterRun).not.toEqual(baseBeforeRun);
		expect(seenBases.at(-1)).toEqual(baseAfterRun);
	}, 60_000);

	/** What a run sent and left in its session, with the temporary directory's path and the session id normalized. */
	interface RunView {
		requests: { model: string | undefined; system: string; messages: string; tools: string[] }[];
		entries: {
			type: string;
			role?: string;
			stopReason?: string;
			model?: string;
			customType?: string;
			text?: string;
		}[];
		images: {
			before: ImageContent[];
			live: ImageContent[];
			stored: ImageContent[];
			artifacts: { name: string; data: string; description: string }[];
		};
	}

	/** A prompt on a session that starts on one model, where another is picked before the prompt's request. */
	interface ModelSwitchCase {
		name: string;
		modelsYml: string;
		/** The model the session starts on; Opus when absent. */
		from?: string;
		/** The model picked before the request; Sonnet when absent. */
		to?: string;
		/** Seeds the session file the run opens; a fresh session when absent. */
		seed?: (dir: TempDir) => Promise<string>;
		/** Files written into the session's working directory before the run, by name. */
		files?: Record<string, Uint8Array>;
		settings: Record<string, unknown>;
		toolNames?: string[];
		/** Runs before the model switch, when the session starts. */
		setup?: (session: AgentSession) => Promise<void> | void;
		prompt: string;
		planYoloTarget?: [provider: string, id: string];
	}

	function contentText(content: unknown): string {
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		return content
			.map((part: { type: string; text?: string }) => (part.type === "text" ? part.text : `[${part.type}]`))
			.join("");
	}

	/**
	 * Runs `testCase` with its target model picked either by a before_agent_start handler that switches from the
	 * model the session starts on (`"handler"`) or by a model switch before the prompt (`"model"`), and returns what
	 * the run sent and saved.
	 */
	async function promptAfterSwitch(testCase: ModelSwitchCase, pickedBy: "handler" | "model"): Promise<RunView> {
		const from = testCase.from ?? "claude-opus-5-5";
		const to = testCase.to ?? "claude-sonnet-4-6";
		using dir = TempDir.createSync(`@pi-prompt-admission-${testCase.name}-${pickedBy}-`);
		await Bun.write(dir.join("models.yml"), testCase.modelsYml);
		const sessionFile = testCase.seed ? await testCase.seed(dir) : undefined;
		for (const [name, bytes] of Object.entries(testCase.files ?? {})) await Bun.write(dir.join(name), bytes);
		const switchFromStart: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (ctx.model?.id === from) {
					const target = ctx.modelRegistry.find("anthropic", to);
					if (!target) throw new Error(`Expected ${to}`);
					await pi.setModel(target);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let sessionId = "";
		let entries: RunView["entries"] = [];
		const images: RunView["images"] = { before: [], live: [], stored: [], artifacts: [] };
		const fileImages = (message: AgentMessage): ImageContent[] =>
			message.role === "fileMention" ? message.files.flatMap(file => (file.image ? [{ ...file.image }] : [])) : [];
		const { requests } = await runSession(
			dir,
			sessionFile,
			async session => {
				sessionId = session.sessionId;
				await testCase.setup?.(session);
				session.subscribe(event => {
					if (event.type === "message_end") images.before.push(...fileImages(event.message));
				});
				if (pickedBy === "model") {
					const target = session.modelRegistry.find("anthropic", to);
					if (!target) throw new Error(`Expected ${to}`);
					await session.setModel(target);
				}
				await session.prompt(testCase.prompt);
				await session.waitForIdle();
				images.live = session.messages.flatMap(fileImages);
				images.stored = session.sessionManager
					.getEntries()
					.flatMap(entry => (entry.type === "message" ? fileImages(entry.message) : []));
				if (images.live.length > 0) {
					const localRoot = resolveLocalRoot({
						getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
						getSessionId: () => session.sessionId,
					});
					const names = (await fs.readdir(localRoot))
						.filter(name => /^image-[0-9a-f]+\.[a-z]+$/.test(name))
						.sort();
					for (const name of names) {
						const imagePath = path.join(localRoot, name);
						images.artifacts.push({
							name,
							data: Buffer.from(await Bun.file(imagePath).arrayBuffer()).toString("base64"),
							description: await Bun.file(`${imagePath}.description.md`).text(),
						});
					}
				}
				for (const [name, bytes] of Object.entries(testCase.files ?? {})) {
					expect(Buffer.from(await Bun.file(dir.join(name)).arrayBuffer())).toEqual(Buffer.from(bytes));
				}
				entries = session.sessionManager.getEntries().map(entry => {
					if (entry.type === "model_change") return { type: entry.type, model: entry.model };
					if (entry.type === "custom_message") {
						return { type: entry.type, customType: entry.customType, text: contentText(entry.content) };
					}
					if (entry.type === "custom") return { type: entry.type, customType: entry.customType };
					if (entry.type !== "message") return { type: entry.type };
					const { message } = entry;
					return {
						type: entry.type,
						role: message.role,
						stopReason: "stopReason" in message ? message.stopReason : undefined,
						text: contentText("content" in message ? message.content : undefined),
					};
				});
			},
			{
				model: ["anthropic", from],
				extensions: [switchFromStart],
				settings: testCase.settings,
				toolNames: testCase.toolNames,
				planYoloTarget: testCase.planYoloTarget,
			},
		);
		const normalize = (value: unknown) =>
			withoutCacheControl(value).replaceAll(dir.path(), "<dir>").replaceAll(sessionId, "<session>");
		return {
			requests: requests.map(request => {
				const sent = request as MessagesRequest & { model?: string };
				return {
					model: sent.model,
					system: normalize(sent.system),
					messages: normalize(sent.messages),
					tools: ((sent.tools ?? []) as { name: string }[]).map(tool => tool.name),
				};
			}),
			entries,
			images,
		};
	}

	/** A prompt after a `length` turn that spent Opus's window; context promotion is on, to Haiku. */
	const lengthTurnCase: ModelSwitchCase = {
		name: "length-turn",
		modelsYml: threeModelsYml(),
		seed: seedWindowExhaustedSession,
		settings: { "retry.enabled": false, "compaction.enabled": true, "contextPromotion.enabled": true },
		prompt: "Carry on with the larger window.",
	};

	/** The hashline block of the plan-mode message (`prompts/system/plan-mode-active.md`). */
	const HASHLINE_PLAN_BLOCK = "heading locator `N*`";

	/** Plan mode on; Opus edits in hashline mode (the default) and Sonnet in replace mode. */
	const planModeCase: ModelSwitchCase = {
		name: "plan-mode",
		modelsYml: twoAnthropicModelsYml(),
		settings: { "retry.enabled": false, "edit.modelVariants": { "claude-sonnet": "replace" } },
		setup: session => session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" }),
		prompt: "Plan the change first.",
	};

	/**
	 * A resumed session whose transcript holds a reply on Sonnet 4.6, which does not bind signed thinking to its
	 * prompt prefix. `write` is registered but not active, so arming plan-yolo on this prompt adds it; the switch is
	 * onto Opus 5.5, which binds.
	 */
	const planYoloCase: ModelSwitchCase = {
		name: "plan-yolo",
		modelsYml: twoAnthropicModelsYml(),
		from: "claude-sonnet-4-6",
		to: "claude-opus-5-5",
		seed: seedRepliedSession,
		settings: { "retry.enabled": false },
		toolNames: ["read", "bash", "write"],
		setup: session => session.setActiveToolsByName(["read", "bash"]),
		prompt: "Plan the change first.",
		planYoloTarget: ["anthropic", "claude-sonnet-4-6"],
	};

	/**
	 * The compaction check after a switch to Sonnet finds the `length` turn on Opus, a model the run no longer uses:
	 * it leaves the turn in the context, promotes nothing, schedules no retry and compacts nothing, and the one request
	 * goes to Sonnet with the turn in its history.
	 */
	function expectLengthTurnLeftForSonnet(view: RunView): void {
		expect(view.requests.map(request => request.model)).toEqual(["claude-sonnet-4-6"]);
		const [sent] = view.requests;
		expect(sent?.messages).toContain("Read the whole repository.");
		expect(sent?.messages).toContain("Reading the first files");
		expect(sent?.messages).toContain("Carry on with the larger window.");
		expect(sent?.system.split(GUIDE).length).toBe(2);
		expect(view.entries.filter(entry => entry.type === "compaction")).toEqual([]);
		expect(view.entries.filter(entry => entry.type === "model_change").map(entry => entry.model)).toEqual([
			"anthropic/claude-sonnet-4-6",
		]);
		expect(view.entries.filter(entry => entry.type === "message")).toEqual([
			{ type: "message", role: "user", stopReason: undefined, text: "Read the whole repository." },
			{ type: "message", role: "assistant", stopReason: "length", text: "Reading the first files" },
			{ type: "message", role: "user", stopReason: undefined, text: "Carry on with the larger window." },
			{ type: "message", role: "assistant", stopReason: "stop", text: "seen 1" },
		]);
	}

	it("leaves a length turn on the previous model to the new model's compaction check when the model is switched before a prompt", async () => {
		const picked = await promptAfterSwitch(lengthTurnCase, "model");
		expectLengthTurnLeftForSonnet(picked);
	}, 60_000);

	it("runs the compaction check of a prompt whose before_agent_start handler switched models on the new model, as a model switch before the prompt does", async () => {
		const switched = await promptAfterSwitch(lengthTurnCase, "handler");
		const picked = await promptAfterSwitch(lengthTurnCase, "model");
		expectLengthTurnLeftForSonnet(switched);
		expect(switched).toEqual(picked);
	}, 60_000);

	/** The plan-mode message, sent with the prompt and not saved, is built for Sonnet's replace mode: no hashline block. */
	function expectPlanModeMessageForSonnet(view: RunView): void {
		expect(view.requests.map(request => request.model)).toEqual(["claude-sonnet-4-6"]);
		const [sent] = view.requests;
		expect(sent?.messages).toContain("Plan mode active.");
		expect(sent?.messages).toContain("Plan the change first.");
		expect(sent?.messages).not.toContain(HASHLINE_PLAN_BLOCK);
	}

	it("builds the plan-mode message with the edit mode of the model switched to before a prompt", async () => {
		const picked = await promptAfterSwitch(planModeCase, "model");
		expectPlanModeMessageForSonnet(picked);
	}, 60_000);

	it("builds the plan-mode message of a prompt whose before_agent_start handler switched models with the new model's edit mode, as a model switch before the prompt does", async () => {
		const switched = await promptAfterSwitch(planModeCase, "handler");
		const picked = await promptAfterSwitch(planModeCase, "model");
		expectPlanModeMessageForSonnet(switched);
		expect(switched).toEqual(picked);
	}, 60_000);

	/** The comma-separated tool names a native-tool base prompt lists on the line after `# Tool Inventory`. */
	function toolInventory(system: string | undefined): string | undefined {
		const blocks = JSON.parse(system ?? "[]") as { text?: string }[];
		const text = blocks.map(block => block.text ?? "").join("\n");
		return /^# Tool Inventory\n([^\n]+)/m.exec(text)?.[1];
	}

	/**
	 * Plan-yolo armed on Opus 5.5, whose signed thinking is bound to the prompt a transcript with a reply was sent
	 * with: `write` goes on the wire, but Opus's base prompt keeps the tools it had and a tool-roster notice in the
	 * prompt's messages announces `write`.
	 */
	function expectPlanYoloToolsHeldForOpus(view: RunView): void {
		expect(view.requests.map(request => request.model)).toEqual(["claude-opus-5-5"]);
		const [sent] = view.requests;
		expect(sent?.tools).toContain("write");
		expect(toolInventory(sent?.system)).toBe("read, bash");
		expect(sent?.system.split(GUIDE).length).toBe(2);
		expect(sent?.messages).toContain("Plan mode active.");
		expect(sent?.messages).toContain("Tool availability changed. Now available: write.");
	}

	it("holds the plan-yolo tools of a resumed prompt out of the base prompt of a model that binds signed thinking to its prompt, switched to before the prompt, and announces them in a tool-roster notice", async () => {
		const picked = await promptAfterSwitch(planYoloCase, "model");
		expectPlanYoloToolsHeldForOpus(picked);
	}, 60_000);

	it("arms plan-yolo for a resumed prompt whose before_agent_start handler switched onto a model that binds signed thinking to its prompt on that model, as a model switch before the prompt does", async () => {
		const switched = await promptAfterSwitch(planYoloCase, "handler");
		const picked = await promptAfterSwitch(planYoloCase, "model");
		expectPlanYoloToolsHeldForOpus(switched);
		expect(switched).toEqual(picked);
	}, 60_000);

	/** A one-pixel PNG. */
	const PIXEL_PNG = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
		"base64",
	);

	/** An `@file` image in a prompt that goes to Sonnet, which takes text only here; Opus, the vision role, takes images. */
	const fileImageCase: ModelSwitchCase = {
		name: "file-image",
		modelsYml: textOnlySonnetModelsYml(),
		settings: { "retry.enabled": false, modelRoles: { vision: "anthropic/claude-opus-5-5" } },
		files: { "shot.png": PIXEL_PNG },
		prompt: "@shot.png What does the screenshot show?",
	};

	/**
	 * Opus describes the immutable source image for the text-only Sonnet request. The receiving-model transform replaces
	 * the image in that request, and the description is saved beside the image, without a hidden transcript companion.
	 */
	function expectFileImageDescribedForSonnet(view: RunView): void {
		expect(view.requests.map(request => request.model)).toEqual(["claude-opus-5-5", "claude-sonnet-4-6"]);
		const [described, sent] = view.requests;
		expect(described?.messages).toContain('"type":"image"');
		expect(described?.messages).not.toContain("What does the screenshot show?");
		expect(view.images.before).toHaveLength(1);
		expect(view.images.live).toEqual(view.images.before);
		expect(view.images.stored).toEqual(view.images.before);
		const image = view.images.before[0]!;
		expect(described?.messages).toContain(image.data);
		expect(view.images.artifacts).toHaveLength(1);
		const saved = view.images.artifacts[0]!;
		expect(saved.data).toBe(image.data);
		expect(saved.description).toBe("seen 1");
		const description = `<image path="local://${saved.name}">\nseen 1\n</image>`;
		expect(description).toMatch(/^<image path="local:\/\/image-[0-9a-f]+\.[a-z]+">\nseen 1\n<\/image>$/);
		expect(
			view.entries.filter(
				entry => entry.type === "custom_message" && entry.customType === "image-attachment-description",
			),
		).toHaveLength(0);
		expect(sent?.messages).toContain("What does the screenshot show?");
		expect(sent?.messages).not.toContain('"type":"image"');
		expect(sent?.messages).not.toContain(image.data);
		expect(sent?.messages).not.toContain("[image omitted: the active model does not support image input]");
		expect(sent?.messages).not.toContain("[image omitted: model does not support vision]");
		// Sonnet takes text only here, so the Anthropic adapter sends each user message's text blocks as one string: the
		// `@file` wrapper, then the description that replaced the image. It appears in exactly that one message, once.
		const sentTexts = (
			JSON.parse(sent?.messages ?? "[]") as { content: string | { type: string; text?: string }[] }[]
		).flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(block => (block.type === "text" && block.text !== undefined ? [block.text] : [])),
		);
		const carriers = sentTexts.filter(text => text.includes(description));
		expect(carriers).toHaveLength(1);
		expect(carriers[0]?.split(description)).toEqual([expect.stringMatching(/<\/file>\n$/), ""]);
		expect(sent?.system.split(GUIDE).length).toBe(2);
	}

	it("describes an @file image for the text-only model switched to before a prompt", async () => {
		const picked = await promptAfterSwitch(fileImageCase, "model");
		expectFileImageDescribedForSonnet(picked);
	}, 60_000);

	it("describes the @file image of a prompt whose before_agent_start handler switched onto a text-only model for that model, as a model switch before the prompt does", async () => {
		const switched = await promptAfterSwitch(fileImageCase, "handler");
		const picked = await promptAfterSwitch(fileImageCase, "model");
		expectFileImageDescribedForSonnet(switched);
		expect(switched).toEqual(picked);
	}, 60_000);
});
