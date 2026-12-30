/**
 * Every run applies the extensions' `before_agent_start` system prompt from its first request, whatever starts it: a
 * prompt, a message that triggers a turn (a card's aside), an IRC wake, a background job's result, a batch of agent
 * messages or a manual retry after the turn ended, in a restarted process too. A run that sent the base prompt without
 * an extension's block would make the provider write the whole prompt to its cache again, and so would the next run
 * that sends the block.
 */
import { type } from "@oh-my-pi/omptype";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import {
	type AgentMessage,
	type AgentTool,
	type AgentToolCall,
	TERMINAL_TOOL_RESULT_ABORT_REASON,
	ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, Message, Model, ModelUsageHealth, ToolCall } from "@oh-my-pi/pi-ai";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as capabilities from "@oh-my-pi/pi-coding-agent/capability";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { RpcBtwController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw";
import type { RpcBtwHistoryRecord } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { BtwHistoryRecord } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { beginBtwTurn, patchLatestBtwTurn, runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import { isEmptyErrorTurn } from "@oh-my-pi/pi-coding-agent/session/messages";
import { ModelCooldownError } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { readDiscardedLaunch, TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";
import { AUTO_THINKING, shouldDisableReasoning, toReasoningEffort } from "@oh-my-pi/pi-tui/thinking";
import { __resetDirsFromEnvForTests, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	copiesIn,
	firstPromptDifference,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	heldOpen,
	INSTRUCTION_SECTION_NOTICE,
	instructionSectionNotices,
	type MessagesRequest,
	mockGatewayFetch,
	streamedAnswer,
	textOf,
	toolCallAnswer,
	toolResultOf,
	withoutCacheControl,
	wireToolTokens,
} from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import {
	answer as completionsAnswer,
	appendOnlyGatewayModelsYml,
	type GatewayRequest,
	RESPONSES_GATEWAY_BASE_URL,
	responsesTextAnswer,
} from "../helpers/openai-gateway";

/** The guidelines block the extension below appends. */
const GUIDE = "Look a symbol up in the code graph before you read the files that may define it.";

/** Appends {@link GUIDE} to the system prompt it is given, as a code-graph extension adds its guidelines. */
const appendsGuide: ExtensionFactory = pi => {
	pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
};

/** `later` reads all of `earlier`'s prompt from the cache; a failure names the first byte at which it stops. */
function expectContinues(earlier: MessagesRequest | undefined, later: MessagesRequest | undefined): void {
	if (!earlier || !later) throw new Error("Expected both requests");
	expect({
		continues: continuesCachedPrompt(earlier, later),
		difference: firstPromptDifference(earlier, later),
	}).toEqual({ continues: true, difference: undefined });
}

/** Sends an Envoy card as an aside that asks for a turn, and waits for that turn. */
async function sendCard(session: AgentSession, text: string): Promise<void> {
	await session.sendCustomMessage(
		{ customType: "envoy-message", content: text, display: true },
		{ deliverAs: "aside", triggerTurn: true },
	);
	await session.waitForIdle();
}

/** The gateway's `models.yml` with two Claude models that take their effort per message. */
function twoClaudeModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-5-5, name: Claude Sonnet 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;
}

/** {@link twoClaudeModelsYml} with a third Claude model that thinks only at `low` and `medium`. */
function threeClaudeModelsYml(): string {
	return `${twoClaudeModelsYml()}      - {id: claude-haiku-5-5, name: Claude Haiku 5.5, reasoning: true, thinking: {mode: anthropic-adaptive, efforts: [low, medium]}, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25}}
`;
}

/** A streamed assistant turn with no text or tool blocks, which triggers an `empty-stop-retry` continuation. */
function emptyAssistantStop(turn: number): Response {
	const events = [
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
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** How a gateway process of the suite below runs; see its `runProcess`. */
interface ProcessOptions {
	reply?: (turn: number) => Response;
	settings?: Record<string, unknown>;
	provider?: string;
	model?: string;
	compat?: Partial<Model<"anthropic-messages">["compat"]>;
	contextFilesFromDisk?: boolean;
	agentsMd?: string;
	systemPrompt?: string;
	skills?: Skill[];
	toolNames?: string[];
	extensions?: ExtensionFactory[];
	replaceExtensions?: boolean;
	setupAuth?: (authStorage: AuthStorage) => void;
	bindExtensions?: boolean;
	/** The gateway's model plan-yolo hands the approved plan to; plan-yolo is off unless given. */
	planYoloTarget?: string;
}

describe("an extension's before_agent_start system prompt at every kind of run start", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	/**
	 * One process on the session file (a new session without one), with {@link appendsGuide} loaded. `nextRequest` resolves
	 * once the gateway answered one more request than it had when it was called. The gateway answers with `reply` (a
	 * text reply by default), `settings` override the session's settings, and the session runs on the gateway's `model`
	 * (claude-opus-5-5 unless given), with `compat` over its compat flags where given. The process is given its context
	 * file's text, unless `contextFilesFromDisk` has it read its context files from disk (`AGENTS.md` in `dir`) at each
	 * rebuild. It starts with no skills, or with `skills`, to which the skill directories its `extensions` return from
	 * `resources_discover` add. With `planYoloTarget` it starts under plan-yolo, which hands the plan to that model.
	 */
	async function runProcess(
		dir: TempDir,
		sessionFile: string | undefined,
		steps: (session: AgentSession, nextRequest: () => Promise<void>, requests: MessagesRequest[]) => Promise<void>,
		options: ProcessOptions = {},
	): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
		const waiting: (() => void)[] = [];
		const { requests, restore } = mockGatewayFetch(turn => {
			for (const resolve of waiting.splice(0)) resolve();
			return options.reply?.(turn) ?? answer(turn, { cacheWriteTokens: 100 });
		});
		cleanups.push(restore);
		const nextRequest = () => {
			const arrived = Promise.withResolvers<void>();
			waiting.push(arrived.resolve);
			return arrived.promise;
		};
		const authStorage = createInMemoryAuthStorage();
		options.setupAuth?.(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const providerId = options.provider ?? "anthropic";
		const modelId = options.model ?? "claude-opus-5-5";
		const model = modelRegistry.find(providerId, modelId);
		if (!model) throw new Error(`Expected the gateway's ${providerId}/${modelId}`);
		if (options.compat) {
			if (!isAnthropicMessagesModel(model)) throw new Error(`Expected the gateway's Anthropic ${modelId}`);
			model.compat = { ...model.compat, ...options.compat };
		}
		let planYolo: CreateAgentSessionOptions["planYolo"];
		if (options.planYoloTarget) {
			const target = modelRegistry.find(providerId, options.planYoloTarget);
			if (!target) throw new Error(`Expected the gateway's ${providerId}/${options.planYoloTarget}`);
			planYolo = { target };
		}
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long", ...options.settings }),
			model,
			toolNames: options.toolNames ?? ["read", "bash"],
			...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
			contextFiles: options.contextFilesFromDisk
				? undefined
				: [{ path: dir.join("AGENTS.md"), content: options.agentsMd ?? "Build with make." }],
			skills: options.skills ?? [],
			mergeDiscoveredSkillPaths: options.skills !== undefined,
			extensions: options.replaceExtensions
				? (options.extensions ?? [])
				: [appendsGuide, ...(options.extensions ?? [])],
			planYolo,
		});
		try {
			if (options.bindExtensions) {
				await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			}
			await steps(session, nextRequest, requests);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests, sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}

	it("C1: a card-started run and the prompt-started run after it keep the request prefix", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-card-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async session => {
			await sendCard(session, "A card from a peer.");
			await session.prompt("task");
		});

		const [card, prompted] = requests;
		expectContinues(card, prompted);
		expect(copiesIn(card?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("C1: a base rebuild after a prompt run does not drop the hook's block from the next card run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-rebuild-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
			await session.refreshBaseSystemPrompt();
			await sendCard(session, "A card from a peer.");
		});

		const [prompted, card] = requests;
		expectContinues(prompted, card);
	}, 60_000);

	it("C1: a batch of agent messages that starts a run after a base rebuild carries the hook's block", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-batch-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async (session, nextRequest) => {
			await session.prompt("task");
			await session.refreshBaseSystemPrompt();
			const continued = nextRequest();
			await session.followUp("Carry on with the task.", undefined, { synthetic: true });
			await continued;
			await session.waitForIdle();
		});

		const [prompted, continuation] = requests;
		expectContinues(prompted, continuation);
	}, 60_000);

	it("C1: a job result's run, the first of its process, and an IRC wake after a base rebuild carry the hook's block", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async (session, nextRequest) => {
			const manager = session.asyncJobManager;
			if (!manager) throw new Error("Expected the session's job manager");
			manager.register("bash", "build", async () => "build passed", { id: "job-1", ownerId: MAIN_AGENT_ID });
			await session.settleAsyncWork();
			// The rebuilt base leaves the job run's override behind, so only the wake's own preparation adds the block.
			await session.refreshBaseSystemPrompt();
			const woken = nextRequest();
			await session.deliverIrcMessage({
				id: "irc-1",
				from: "Peer",
				to: MAIN_AGENT_ID,
				body: "ping",
				ts: Date.now(),
			});
			await woken;
			await session.waitForIdle();
			await session.prompt("task");
		});

		const [jobResult, wake, prompted] = requests;
		expectContinues(jobResult, wake);
		expectContinues(wake, prompted);
		expect(copiesIn(jobResult?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("C2: a restarted process's first card-started request continues the last request before the restart", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-restart-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
		});
		// Nothing the prompt is built from changed while no process ran, so the restarted process restores it.
		const resumed = await runProcess(dir, live.sessionFile, async session => {
			await sendCard(session, "A card from a peer.");
		});

		expectContinues(live.requests.at(-1), resumed.requests[0]);
	}, 60_000);

	it("O1: a run that a manual retry starts after an idle base rebuild keeps the extension's system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-retry-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// The failed prompt's run has ended, so the rebuilt base leaves its override behind.
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		const [failed, retried] = requests;
		expectContinues(failed, retried);
	}, 60_000);

	/**
	 * A streamed `edit` tool call whose patch preview fails against `sample.txt`, kept open after `content_block_stop`
	 * until the streaming-edit guard's abort closes the stream, as a failing preview arrives mid-stream.
	 */
	function openFailingEditResponse(turn: number): Response {
		const args = JSON.stringify({ path: "sample.txt", edits: [{ diff: "@@\n-missing\n+replacement\n" }] });
		const events = [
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
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 100,
					},
				},
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: `edit_call_${turn}`, name: "edit", input: {} },
			},
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } },
			{ type: "content_block_stop", index: 0 },
		];
		const encoder = new TextEncoder();
		const chunk = encoder.encode(
			events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(chunk);
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
	}

	it("O1: a stream guard's direct recovery with no queued input keeps the extension's system prompt after a base rebuild", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-stream-guard-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		let rebuildOnSecondRequest: Promise<void> | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				let call = 0;
				// Idle delivery starts a run whose edit preview fails; its finalizer clears the turn override before
				// the recovery run calls continueAgent() directly. Rebuilding the base during the first recovery
				// exposes an unprepared direct recovery on the second recovery request.
				session.agent.addBeforeModelCallHook(async () => {
					if (++call === 2) {
						rebuildOnSecondRequest = session.refreshBaseSystemPrompt();
						await rebuildOnSecondRequest;
					}
				});
				session.yieldQueue.register<string>("delivery", {
					build: ([text]) => ({
						role: "custom",
						customType: "delivery",
						content: text ?? "",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				session.yieldQueue.enqueue("delivery", "Fix sample.txt");
				await session.waitForIdle();
			},
			{
				reply: turn => (turn <= 2 ? openFailingEditResponse(turn) : answer(turn, { cacheWriteTokens: 100 })),
				toolNames: ["read", "edit"],
				settings: {
					"edit.mode": "patch",
					"edit.streamingAbort": true,
					"todo.enabled": false,
					"advisor.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(rebuildOnSecondRequest).toBeDefined();
		expect(requests).toHaveLength(3);
		expectContinues(requests[0], requests[1]);
		expectContinues(requests[1], requests[2]);
		expect(copiesIn(requests[2]?.system, GUIDE)).toBe(1);
	}, 60_000);

	/**
	 * Runs a stream guard's direct recovery against a fail-closed reserve account with a user steer queued right as the
	 * recovery note appends, in a session `createAgentSession` builds with its built-in handlers left intact.
	 */
	async function runRefusedStreamGuardRecovery(dir: TempDir, extensions: ExtensionFactory[]) {
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		type Summary = [role: string, stopReason: string | null, errorMessage: string | null];
		const summary = (message: AgentMessage): Summary => [
			message.role,
			"stopReason" in message ? (message.stopReason ?? null) : null,
			"errorMessage" in message ? (message.errorMessage ?? null) : null,
		];
		let reserve = false;
		const trace: string[] = [];
		let state: Summary[] = [];
		let entries: Summary[] = [];
		let steering: AgentMessage[] = [];
		let stateError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		let hadBeforeAgentStartHandler = false;
		const warnings: string[] = [];
		const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
			warnings.push(message);
		});
		cleanups.push(() => warn.mockRestore());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				hadBeforeAgentStartHandler = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
				session.subscribe(event => {
					if (event.type === "agent_start" || event.type === "agent_end") trace.push(event.type);
				});
				// The user steers as the guard appends its recovery note, so the recovery run's first steering poll finds
				// the steer.
				const append = session.agent.appendMessage.bind(session.agent);
				session.agent.appendMessage = message => {
					append(message);
					if (message.role === "custom" && message.customType === "streaming-edit-recovery") {
						session.agent.steer({
							role: "user",
							content: [{ type: "text", text: "a steer queued for the recovery" }],
							timestamp: Date.now(),
						});
					}
				};
				session.yieldQueue.register<string>("delivery", {
					build: ([text]) => ({
						role: "custom",
						customType: "delivery",
						content: text ?? "",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				session.yieldQueue.enqueue("delivery", "Fix sample.txt");
				await session.waitForIdle();
				state = session.messages.map(summary);
				entries = session.sessionManager
					.getEntries()
					.flatMap(entry => (entry.type === "message" ? [summary(entry.message)] : []));
				steering = [...session.agent.peekSteeringQueue()];
				stateError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				reply: turn => {
					reserve = true;
					return turn === 1 ? openFailingEditResponse(turn) : answer(turn, { cacheWriteTokens: 100 });
				},
				toolNames: ["read", "edit"],
				extensions,
				replaceExtensions: true,
				settings: {
					"edit.mode": "patch",
					"edit.streamingAbort": true,
					"todo.enabled": false,
					"advisor.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const report: ModelUsageHealth = {
							state: reserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: reserve ? "reserve" : "healthy",
									remainingFraction: reserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);
		return { requests, trace, state, entries, steering, stateError, routeStop, warnings, hadBeforeAgentStartHandler };
	}

	it("O1: a stream guard's direct recovery that the fail-closed check refuses leaves a queued user steer queued, as the base does, with only built-in handlers", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-stream-guard-refused-steer-");
		const result = await runRefusedStreamGuardRecovery(dir, []);

		// Built-in autoresearch is still registered in the session, and its keeps-model mark leaves the run on the
		// base's no-switch path: the check refuses before the dequeue, so the recovery run's one error turn has no
		// input, the steer stays queued, and the guard's own call ends without an error of its own.
		const refused = expect.stringContaining("Usage preflight blocked: ");
		expect(result.hadBeforeAgentStartHandler).toBe(true);
		expect(result.requests).toHaveLength(1);
		// Each run publishes its end once the in-flight bracket around both ends: the guard's run and the recovery run.
		expect(result.trace).toEqual(["agent_start", "agent_start", "agent_end", "agent_end"]);
		expect(result.state).toEqual([
			["custom", null, null],
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["custom", null, null],
			["assistant", "error", refused],
		]);
		expect(result.entries).toEqual([
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["assistant", "error", refused],
		]);
		expect(result.steering.map(message => (message.role === "user" ? message.content : undefined))).toEqual([
			[{ type: "text", text: "a steer queued for the recovery" }],
		]);
		expect(result.stateError).toContain("Usage preflight blocked: ");
		expect(result.warnings).not.toContain("streaming edit recovery continue failed");
	}, 60_000);

	it("O1: a stream guard's direct recovery with a user before_agent_start handler stops at its route boundary with the steer recorded", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-stream-guard-refused-steer-user-handler-");
		const result = await runRefusedStreamGuardRecovery(dir, [appendsGuide]);

		// sami 7aa98165/50581373: the route hook refuses before step 4 and records pending input with the stop,
		// without inventing an assistant error reply. The former step-4 error-turn assertion is moot for this case.
		expect(result.requests).toHaveLength(1);
		expect(result.trace).toEqual(["agent_start", "agent_start", "agent_end", "agent_end"]);
		expect(result.state).toEqual([
			["custom", null, null],
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["custom", null, null],
			["user", null, null],
		]);
		expect(result.entries).toEqual([
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["user", null, null],
		]);
		expect(result.steering).toEqual([]);
		expect(result.stateError).toBeUndefined();
		expect(result.routeStop).toMatchObject({
			code: "no_route",
			route: "anthropic/claude-opus-5-5",
			retryable: false,
		});
		expect(result.warnings).not.toContain("streaming edit recovery continue failed");
	}, 60_000);

	it("O1: the marked built-in autoresearch handler still runs and adds its system prompt on a continuation after a base rebuild", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-autoresearch-still-runs-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let hasAny = false;
		let maySwitch = true;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				hasAny = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
				maySwitch = session.extensionRunner?.hasHandlersThatMaySwitchModel("before_agent_start") ?? true;
				session.sessionManager.appendCustomEntry("autoresearch-control", {
					mode: "on",
					goal: "cut tail latency",
				});
				await session.extensionRunner?.emit({ type: "session_start" });
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				extensions: [],
				replaceExtensions: true,
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(hasAny).toBe(true);
		expect(maySwitch).toBe(false);
		expect(requests).toHaveLength(2);
		expect(copiesIn(requests[0]?.system, "Autoresearch Mode")).toBeGreaterThanOrEqual(1);
		expect(copiesIn(requests[1]?.system, "Autoresearch Mode")).toBeGreaterThanOrEqual(1);
	}, 60_000);

	it("O1: a run whose pending steer is taken back before delivery still keeps the extension's system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-withdrawn-steer-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// The failed prompt's run ended; the base rebuild leaves its override behind.
				await session.refreshBaseSystemPrompt();
				// A steer is pending when the retry schedules, then the UI reclaims it at dequeue.
				const pendingSteer = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "withdrawn steer" }],
					timestamp: Date.now(),
				};
				session.agent.steer(pendingSteer);
				session.agent.queuedMessageGate = {
					claim: (_queue, candidates) => candidates.filter(candidate => candidate === pendingSteer),
					release: () => {},
				};
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		const [failed, retried] = requests;
		expectContinues(failed, retried);
		expect(copiesIn(retried?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("O1: a queued-only attempt whose follow-up is cleared during its hook does not leave a stale preparation for an agent-only batch", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-stale-prep-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let settledAssistant: Message | undefined;
		let wakeCalls = 0;
		let clearedDuringHook = false;
		const freshOnEachWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake") {
					wakeCalls++;
					// Simulate the user clearing the queued follow-up (and settling the tail) while a queued drain is
					// preparing before agent.continue(): an attempt that ends without agent_start must not leave a
					// stale #preparedRun behind for the next agent-only batch.
					if (!clearedDuringHook && sessionRef && sessionRef.agent.peekFollowUpQueue().length > 0) {
						clearedDuringHook = true;
						sessionRef.agent.clearFollowUpQueue();
						if (settledAssistant) {
							sessionRef.agent.replaceMessages([
								...sessionRef.agent.state.messages.slice(0, 1),
								settledAssistant,
							]);
						}
					}
				}
				return { systemPrompt: [...event.systemPrompt, `${GUIDE} #${wakeCalls}`] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest) => {
				sessionRef = session;
				await session.prompt("task");
				const unpairedToolCall: ToolCall = {
					type: "toolCall",
					id: "unpaired_read_1",
					name: "read",
					arguments: { path: "AGENTS.md" },
				};
				const lastAssistant = session.agent.state.messages.findLast(m => m.role === "assistant");
				if (!lastAssistant || lastAssistant.role !== "assistant") {
					throw new Error("Expected settled assistant reply");
				}
				settledAssistant = lastAssistant;
				session.agent.replaceMessages([
					...session.agent.state.messages.slice(0, -1),
					{ ...lastAssistant, content: [unpairedToolCall], stopReason: "toolUse" },
				]);
				await session.followUp("follow-up cleared during hook");
				await session.waitForIdle();
				// Now settle the transcript and send an agent-only batch: it must run its own wake hook, never reuse an
				// abandoned preparation from the earlier attempt.
				const callsBeforeBatch = wakeCalls;
				session.agent.replaceMessages([...session.agent.state.messages.slice(0, 1), lastAssistant]);
				const batchSent = nextRequest();
				await session.followUp("agent-only follow-up", undefined, { synthetic: true });
				await batchSent;
				await session.waitForIdle();
				expect(wakeCalls).toBe(callsBeforeBatch + 1);
			},
			{
				extensions: [freshOnEachWake],
				replaceExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		const lastRequest = requests.at(-1);
		expect(copiesIn(lastRequest?.system, `${GUIDE} #${wakeCalls}`)).toBe(1);
	}, 60_000);

	it("O1: a claimed follow-up withdrawn during preparation starts no run and leaves no stale preparation for an agent-only batch", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-withdrawn-followup-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let hookCalls = 0;
		let wakeCalls = 0;
		const freshOnEachHook: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				hookCalls++;
				if (event.reason === "wake") wakeCalls++;
				return { systemPrompt: [...event.systemPrompt, `${GUIDE} #${hookCalls}`] };
			});
		};
		let agentStartsAfterPrompt = 0;
		let withdrew = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest, sentRequests) => {
				await session.prompt("task");
				expect(sentRequests).toHaveLength(1);
				// High thinking lets a `chillax` follow-up emit `thinking_level_changed` synchronously inside
				// `preparation.commit()`, withdrawing the claimed follow-up before `Agent.#continue` enters `#runLoop`.
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (event.type === "agent_start") agentStartsAfterPrompt++;
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				await session.followUp("chillax withdrawn follow-up");
				await session.waitForIdle();
				expect(withdrew).toBe(true);
				expect(agentStartsAfterPrompt).toBe(0);
				expect(sentRequests).toHaveLength(1);
				expect(wakeCalls).toBe(0);

				// The withdrawn attempt committed `#preparedRun` without `agent_start`; cleanup must have dropped it
				// so the next agent-only batch gets a fresh wake preparation.
				const batchSent = nextRequest();
				await session.followUp("agent-only follow-up", undefined, { synthetic: true });
				await batchSent;
				await session.waitForIdle();
				expect(wakeCalls).toBe(1);
				expect(agentStartsAfterPrompt).toBe(1);
			},
			{
				extensions: [freshOnEachHook],
				replaceExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		expect(copiesIn(requests[1]?.system, `${GUIDE} #${hookCalls}`)).toBe(1);
	}, 60_000);

	it("O1: a wake's switch to a model in reserve keeps this run's route and is refused on the next run until reserve ends", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-wake-fail-closed-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const healthChecks: string[] = [];
		let sonnetInReserve = true;
		let stopped: AgentSession["lastRouteStop"];
		let requestedAfterWake: string | undefined;
		let servingAfterWake: string | undefined;
		const switchToReserveOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					const reserveModel = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
					if (!reserveModel) throw new Error("Expected claude-sonnet-4-6");
					await pi.setModel(reserveModel);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalSystemPrompt: string[] = [];
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, _nextRequest, requests) => {
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				servingAfterWake = session.model?.id;
				requestedAfterWake = session.requestedModel?.id;
				// 7aa98165/ff99dfd9 make the old same-run switch moot. This run stayed on Opus; the next run
				// tries requested Sonnet and refuses it at the route boundary while it is in reserve.
				await session.followUp("a new run on requested Sonnet while it is in reserve");
				await session.waitForIdle();
				stopped = session.lastRouteStop;
				expect(requests).toHaveLength(2);
				sonnetInReserve = false;
				await session.prompt("task once Sonnet's reserve ended");
				finalModelId = session.model?.id;
				finalSystemPrompt = [...session.systemPrompt];
				finalError = session.agent.state.error;
			},
			{
				extensions: [switchToReserveOnWake],
				replaceExtensions: true,
				bindExtensions: true,
				toolNames: ["read", "edit"],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
					includeModelInPrompt: true,
					"edit.modelVariants": { "claude-opus-5-5": "patch", "claude-sonnet-4-6": "replace" },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						const inReserve = sonnetInReserve && modelId === "claude-sonnet-4-6";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(3);
		expect(requests[0]?.model).toBe("claude-opus-5-5");
		expect(copiesIn(requests[0]?.system, GUIDE)).toBe(1);
		expect(servingAfterWake).toBe("claude-opus-5-5");
		expect(requestedAfterWake).toBe("claude-sonnet-4-6");
		expect(requests[1]?.model).toBe("claude-opus-5-5");
		expect(copiesIn(requests[1]?.system, GUIDE)).toBe(1);
		expect(JSON.stringify(requests[1]?.system)).toContain("anthropic/claude-opus-5-5");
		expect(JSON.stringify(requests[1]?.system)).not.toContain("anthropic/claude-sonnet-4-6");
		expect(stopped).toMatchObject({ code: "no_route", route: "anthropic/claude-sonnet-4-6", retryable: false });
		expect(requests[2]?.model).toBe("claude-sonnet-4-6");
		expect(copiesIn(requests[2]?.system, GUIDE)).toBe(1);
		expect(JSON.stringify(requests[2]?.system)).toContain("anthropic/claude-sonnet-4-6");
		expect(requests[1]?.tools?.find(tool => tool.name === "edit")?.input_schema).not.toEqual(
			requests[2]?.tools?.find(tool => tool.name === "edit")?.input_schema,
		);
		expect(healthChecks).toContain("claude-sonnet-4-6");
		expect(finalModelId).toBe("claude-sonnet-4-6");
		expect(finalSystemPrompt).toContain(GUIDE);
		expect(finalError).toBeUndefined();
	}, 60_000);

	it("O1: a wake's cross-provider switch keeps this run's native history and rebuilds the requested model's history and prompt on the next run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-wake-compaction-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		const FACT = "COMPACTED-FACT: build target is arm64.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state";
		const gptAssistant = (
			content: AssistantMessage["content"],
			extra: Partial<AssistantMessage> = {},
		): AssistantMessage => ({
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
			...extra,
		});
		const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
		seedManager.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
		const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted arm64." }]));
		const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
		seedManager.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			},
		});
		seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
		seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
		seedManager.appendMessage({ role: "user", content: "Retry this on Claude.", timestamp: Date.now() });
		seedManager.appendMessage(
			gptAssistant([], { stopReason: "error", errorStatus: 429, errorMessage: "Rate limited" }),
		);
		await seedManager.flush();
		const sessionFile = seedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted seed session");
		// The process writes the seed itself: a writer that still held it would leave the process a sibling.
		await seedManager.close();

		const openaiRequests: (GatewayRequest & { model?: string })[] = [];
		const healthChecks: string[] = [];
		const switchToClaudeOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					const claude = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!claude) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(claude);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			sessionFile,
			async (session, _nextRequest, requests) => {
				// The former same-run Claude switch is moot under 7aa98165/ff99dfd9. Capture both wire APIs:
				// this run must use GPT's native context, then the next run rebuilds for requested Claude.
				vi.spyOn(globalThis, "fetch").mockImplementation(
					asGlobalFetch(async (input, init) => {
						const url = String(input);
						if (url.endsWith("/responses")) {
							openaiRequests.push(JSON.parse(requestBodyText(init) ?? "{}"));
							return completionsAnswer("openai-responses", openaiRequests.length);
						}
						if (url === `${GATEWAY}/v1/messages`) {
							requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
							return answer(requests.length, { cacheWriteTokens: 100 });
						}
						throw new Error(`Unexpected request to ${url}`);
					}),
				);
				// Precondition: while on gpt-5.4, active history starts at the OpenAI remote compaction boundary.
				const beforeWake = JSON.stringify(session.agent.state.messages);
				expect(beforeWake).toContain(PLACEHOLDER);
				expect(beforeWake).not.toContain(FACT);
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				expect(session.model?.id).toBe("gpt-5.4");
				expect(session.requestedModel?.id).toBe("claude-opus-5-5");
				expect(openaiRequests).toHaveLength(1);
				expect(requests).toHaveLength(0);
				await session.prompt("next run on requested Claude");
			},
			{
				provider: "openai",
				model: "gpt-5.4",
				extensions: [switchToClaudeOnWake],
				replaceExtensions: true,
				bindExtensions: true,
				toolNames: ["read", "edit"],
				settings: {
					"compaction.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					includeModelInPrompt: true,
					"edit.modelVariants": { "gpt-5.4": "patch", "claude-opus-5-5": "replace" },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						return { state: "healthy", accounts: [] };
					});
				},
			},
		);

		expect(openaiRequests).toHaveLength(1);
		expect(openaiRequests[0]?.model).toBe("gpt-5.4");
		expect(JSON.stringify(openaiRequests[0])).toContain(NATIVE_STATE);
		expect(JSON.stringify(openaiRequests[0])).toContain(GUIDE);
		expect(JSON.stringify(openaiRequests[0])).toContain("openai/gpt-5.4");
		expect(healthChecks).toContain("gpt-5.4");
		expect(healthChecks).toContain("claude-opus-5-5");
		expect(requests).toHaveLength(1);
		const sent = requests[0];
		expect(sent?.model).toBe("claude-opus-5-5");
		expect(copiesIn(sent?.system, GUIDE)).toBe(1);
		expect(JSON.stringify(sent?.system)).toContain("anthropic/claude-opus-5-5");
		const history = JSON.stringify(sent?.messages);
		expect(history).toContain(FACT);
		expect(history).toContain("Post-compaction reply.");
		expect(history).toContain("Retry this on Claude.");
		expect(history).not.toContain(PLACEHOLDER);
		expect(history).not.toContain(NATIVE_STATE);
	}, 60_000);

	// A process that opens a journal another writer holds goes on in a sibling with a debt to that journal, and a summary
	// that crosses a debt is invalid until a compaction regenerates it: the wake's request sends the turns it covered.
	it("O1: a wake's cross-provider switch on a session another writer holds sends the turns behind the crossed compaction and no native state", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-wake-held-compaction-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		const FACT = "COMPACTED-FACT: build target is arm64.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state";
		const gptAssistant = (
			content: AssistantMessage["content"],
			extra: Partial<AssistantMessage> = {},
		): AssistantMessage => ({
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
			...extra,
		});
		const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
		try {
			seedManager.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
			const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted arm64." }]));
			const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
			seedManager.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
				method: "remote",
				preserveData: {
					openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
				},
			});
			seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
			seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
			seedManager.appendMessage({ role: "user", content: "Retry this on Claude.", timestamp: Date.now() });
			seedManager.appendMessage(
				gptAssistant([], { stopReason: "error", errorStatus: 429, errorMessage: "Rate limited" }),
			);
			await seedManager.flush();
			const sessionFile = seedManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted seed session");

			const openaiRequests: (GatewayRequest & { model?: string })[] = [];
			const switchToClaudeOnWake: ExtensionFactory = pi => {
				pi.on("before_agent_start", async (event, ctx) => {
					if (event.reason === "wake") {
						const claude = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
						if (!claude) throw new Error("Expected claude-opus-5-5");
						await pi.setModel(claude);
					}
					return { systemPrompt: [...event.systemPrompt, GUIDE] };
				});
			};
			const { sessionFile: written } = await runProcess(
				dir,
				sessionFile,
				async (session, _nextRequest, requests) => {
					vi.spyOn(globalThis, "fetch").mockImplementation(
						asGlobalFetch(async (input, init) => {
							const url = String(input);
							if (url.endsWith("/responses")) {
								openaiRequests.push(JSON.parse(requestBodyText(init) ?? "{}"));
								return completionsAnswer("openai-responses", openaiRequests.length);
							}
							if (url === `${GATEWAY}/v1/messages`) {
								requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
								return answer(requests.length, { cacheWriteTokens: 100 });
							}
							throw new Error(`Unexpected request to ${url}`);
						}),
					);
					expect(await session.retry()).toBe(true);
					await session.waitForIdle();
					// Preconditions: the process went on in a sibling of the held journal, where the compaction crossed
					// the debt; the wake's switch to Claude waits for the next run.
					expect(session.sessionManager.getHeader()?.parentSession).toBe(seedManager.getSessionId());
					expect(session.sessionManager.getInvalidCompactionIds().size).toBe(1);
					expect(session.model?.id).toBe("gpt-5.4");
					expect(session.requestedModel?.id).toBe("claude-opus-5-5");
					expect(requests).toHaveLength(0);
				},
				{
					provider: "openai",
					model: "gpt-5.4",
					extensions: [switchToClaudeOnWake],
					replaceExtensions: true,
					bindExtensions: true,
					toolNames: ["read", "edit"],
					settings: {
						"compaction.enabled": false,
						"retry.enabled": false,
						"retry.usageAwareFallback": true,
						includeModelInPrompt: true,
						"edit.modelVariants": { "gpt-5.4": "patch", "claude-opus-5-5": "replace" },
					},
					setupAuth: authStorage => {
						vi.spyOn(authStorage.health, "model").mockImplementation(async () => ({
							state: "healthy",
							accounts: [],
						}));
					},
				},
			);

			expect(written).not.toBe(sessionFile);
			expect(openaiRequests).toHaveLength(1);
			expect(openaiRequests[0]?.model).toBe("gpt-5.4");
			expect(JSON.stringify(openaiRequests[0])).not.toContain(NATIVE_STATE);
			expect(JSON.stringify(openaiRequests[0])).not.toContain(PLACEHOLDER);
			expect(copiesIn(openaiRequests[0], FACT)).toBe(1);
			expect(copiesIn(openaiRequests[0], "Post-compaction reply.")).toBe(1);
			expect(copiesIn(openaiRequests[0], "Retry this on Claude.")).toBe(1);
			expect(JSON.stringify(openaiRequests[0])).toContain(GUIDE);
		} finally {
			await seedManager.close();
		}
	}, 60_000);

	it("O1: a wake that requests a healthy model while its serving route enters reserve is refused now and serves the healthy model on the next run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-wake-reserve-to-healthy-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		// Only the first prompt carries FIRST_TASK, so the next run's request holds it only with the task's history.
		const FIRST_TASK = "task: summarise the open review threads";
		const NEXT_TASK = "next task on the healthy requested model";
		let sonnetInReserve = false;
		const healthChecks: string[] = [];
		let refused: string | undefined;
		let requestedAfterWake: string | undefined;
		let servingAfterWake: string | undefined;
		const switchToHealthyOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					// The route was healthy at this run's boundary; it enters reserve while its wake prepares.
					sonnetInReserve = true;
					const healthy = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!healthy) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(healthy);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, _nextRequest, requests) => {
				await session.prompt(FIRST_TASK);
				// A switch in this wake requests the next run's model (7aa98165/ff99dfd9). Step 4 must refuse
				// this run's now-reserved Sonnet route, not send the request to the newly requested Opus.
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				refused = session.agent.state.error;
				requestedAfterWake = session.requestedModel?.id;
				servingAfterWake = session.model?.id;
				expect(requests).toHaveLength(1);
				expect(session.systemPrompt).toContain(GUIDE);
				await session.prompt(NEXT_TASK);
			},
			{
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				extensions: [switchToHealthyOnWake],
				replaceExtensions: true,
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = sonnetInReserve && opts?.modelId === "claude-sonnet-4-6";
						healthChecks.push(opts?.modelId ?? "");
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(2);
		const retried = requests[1];
		expect(retried?.model).toBe("claude-opus-5-5");
		expect(copiesIn(retried?.system, GUIDE)).toBe(1);
		expect(textOf(retried?.messages.at(-1))).toContain(NEXT_TASK);
		expect(textOf(retried?.messages.slice(0, -1))).toContain(FIRST_TASK);
		expect(refused).toContain("reserve policy is fail-closed");
		expect(servingAfterWake).toBe("claude-sonnet-4-6");
		expect(requestedAfterWake).toBe("claude-opus-5-5");
		expect(healthChecks).toContain("claude-sonnet-4-6");
		expect(healthChecks).toContain("claude-opus-5-5");
	}, 60_000);

	it("O1: a usage fallback across a compaction boundary preserves a delivered batch staged for the request", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-fallback-staged-batch-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		const FACT = "COMPACTED-FACT: preserve staged batch across fallback.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state";
		const STAGED_BATCH = "Staged follow-up batch that must reach the request.";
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
		seedManager.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
		const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted fact." }]));
		const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
		seedManager.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			},
		});
		seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
		seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
		await seedManager.flush();
		const sessionFile = seedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted seed session");

		// Early dequeue preflight passes on healthy Claude; the batch's `before_agent_start` switches to reserve
		// `gpt-5.4`; request-time usage preflight then falls back to Claude across the compaction boundary while the
		// delivered follow-up is staged in `context.messages` and not yet persisted.
		const switchToReserveGptOnBatch: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes(STAGED_BATCH)) {
					const gpt = ctx.modelRegistry.find("openai", "gpt-5.4");
					if (!gpt) throw new Error("Expected openai/gpt-5.4");
					await pi.setModel(gpt);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			sessionFile,
			async (session, nextRequest) => {
				const sent = nextRequest();
				await session.followUp(STAGED_BATCH);
				await sent;
				await session.waitForIdle();
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchToReserveGptOnBatch],
				replaceExtensions: true,
				bindExtensions: true,
				settings: {
					"compaction.enabled": false,
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "openai/gpt-5.4": ["anthropic/claude-opus-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "gpt-5.4";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(1);
		const sent = requests[0];
		expect(sent?.model).toBe("claude-opus-5-5");
		expect(copiesIn(sent?.system, GUIDE)).toBe(1);
		const history = JSON.stringify(sent?.messages);
		expect(history).toContain(FACT);
		expect(history).toContain("Post-compaction reply.");
		expect(history).toContain(STAGED_BATCH);
		expect(history).not.toContain(PLACEHOLDER);
		expect(history).not.toContain(NATIVE_STATE);
	}, 60_000);

	it("O1: a steer withdrawn after its preparation committed still gives the continuing run the wake's system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-steer-post-commit-withdraw-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const STEER_OVERRIDE = "WITHDRAWN-STEER-OVERRIDE-MUST-NOT-BE-SENT";
		const WAKE_GUIDE = "WAKE-PROMPT-FOR-CONTINUING-RUN";
		const separateSteerAndWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					return { systemPrompt: [...event.systemPrompt, STEER_OVERRIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				session.setThinkingLevel(ThinkingLevel.High);
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				// Withdraw the claimed steer synchronously when `applyChillax` fires inside `commit()`.
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				extensions: [separateSteerAndWake],
				replaceExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(2);
		const retried = requests[1]!;
		expect(JSON.stringify(retried.messages)).not.toContain("chillax withdrawn steer");
		expect(copiesIn(retried.system, STEER_OVERRIDE)).toBe(0);
		expect(copiesIn(retried.system, WAKE_GUIDE)).toBe(1);
	}, 60_000);

	it("O1: a dropped steer followed by a wake's healthy-model choice refuses this run's newly reserved route and uses the healthy model on the next run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-dropped-steer-reserve-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		let sonnetInReserve = false;
		const healthChecks: string[] = [];
		let refused: string | undefined;
		let requestedAfterWake: string | undefined;
		let servingAfterWake: string | undefined;
		const switchToHealthyOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					sonnetInReserve = true;
					const healthy = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!healthy) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(healthy);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, _nextRequest, requests) => {
				await session.prompt("task");
				// The steer is vetoed after the healthy Sonnet route was chosen. Its wake then requests Opus,
				// while Sonnet enters reserve; only the next run can adopt that requested model.
				const pendingSteer = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "dropped steer" }],
					timestamp: Date.now(),
				};
				session.agent.steer(pendingSteer);
				session.agent.queuedMessageGate = {
					claim: (_queue, candidates) => candidates.filter(candidate => candidate === pendingSteer),
					release: () => {},
				};
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				refused = session.agent.state.error;
				servingAfterWake = session.model?.id;
				requestedAfterWake = session.requestedModel?.id;
				expect(requests).toHaveLength(1);
				expect(session.systemPrompt).toContain(GUIDE);
				await session.prompt("next task on the requested healthy model");
			},
			{
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				extensions: [switchToHealthyOnWake],
				replaceExtensions: true,
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = sonnetInReserve && opts?.modelId === "claude-sonnet-4-6";
						healthChecks.push(opts?.modelId ?? "");
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(2);
		const retried = requests[1];
		expect(retried?.model).toBe("claude-opus-5-5");
		expect(copiesIn(retried?.system, GUIDE)).toBe(1);
		expect(JSON.stringify(retried?.messages)).not.toContain("dropped steer");
		expect(refused).toContain("reserve policy is fail-closed");
		expect(servingAfterWake).toBe("claude-sonnet-4-6");
		expect(requestedAfterWake).toBe("claude-opus-5-5");
		expect(healthChecks).toContain("claude-sonnet-4-6");
		expect(healthChecks).toContain("claude-opus-5-5");
	}, 60_000);

	it("O1: a withdrawn steer's thinking level and model switch are rolled back before the continuing request", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-steer-rollback-model-thinking-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-5-5, name: Claude Sonnet 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const STEER_OVERRIDE = "WITHDRAWN-STEER-OVERRIDE";
		const WAKE_GUIDE = "WAKE-GUIDE-ON-ORIGINAL-MODEL";
		const switchModelOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					return { systemPrompt: [...event.systemPrompt, STEER_OVERRIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				// Withdraw the steer synchronously when `applyChillax` lowers thinking inside `commit()`.
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchModelOnSteer],
				replaceExtensions: true,
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(2);
		const retried = requests[1];
		expect(retried?.model).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(retried?.output_config?.effort).toBe("high");
		expect(JSON.stringify(retried?.messages)).not.toContain("chillax withdrawn steer");
		expect(copiesIn(retried?.system, STEER_OVERRIDE)).toBe(0);
		expect(copiesIn(retried?.system, WAKE_GUIDE)).toBe(1);
	}, 60_000);

	it("O1: disposing the session during wake preparation ends the attempt with no request and no preparation left", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-dispose-during-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let disposedInWake = false;
		const disposeOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake" && !disposedInWake && sessionRef) {
					disposedInWake = true;
					// beginDispose() flips `#isDisposed` without aborting `agent`'s signal first.
					sessionRef.beginDispose();
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let systemPromptAfter: string[] = [];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				systemPromptAfter = [...session.systemPrompt];
			},
			{
				extensions: [disposeOnWake],
				replaceExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(disposedInWake).toBe(true);
		expect(requests).toHaveLength(1);
		expect(copiesIn(systemPromptAfter, GUIDE)).toBe(0);
	}, 60_000);

	it("O1: an automatic retry scheduled inside an open prompt turn keeps the prompt's override and gets no wake", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-open-turn-auto-retry-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const PROMPT_OVERRIDE = "OPEN-PROMPT-TURN-OVERRIDE";
		const WAKE_OVERRIDE = "UNEXPECTED-WAKE-OVERRIDE";
		const reasons: string[] = [];
		const trackReasons: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				reasons.push(event.reason);
				const block = event.reason === "wake" ? WAKE_OVERRIDE : PROMPT_OVERRIDE;
				return { systemPrompt: [...event.systemPrompt, block] };
			});
		};
		let autoRetryStarted = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				let call = 0;
				session.subscribe(event => {
					if (event.type === "auto_retry_start") autoRetryStarted = true;
				});
				session.agent.addBeforeModelCallHook(async () => {
					if (++call === 2) await session.refreshBaseSystemPrompt();
				});
				await session.prompt("task");
				await session.waitForIdle();
			},
			{
				extensions: [trackReasons],
				replaceExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": true,
					"retry.maxRetries": 1,
					"retry.baseDelayMs": 1,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(autoRetryStarted).toBe(true);
		expect(requests).toHaveLength(2);
		expect(reasons).toEqual(["prompt"]);
		expect(copiesIn(requests[0]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, WAKE_OVERRIDE)).toBe(0);
	}, 60_000);

	it("O1: a queued-only batch whose preparation switches from a model in reserve to a healthy one goes out on the healthy model", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-queued-only-healthy-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const BATCH_GUIDE = "QUEUED-ONLY-HEALTHY-SWITCH-GUIDE";
		let opusInReserve = false;
		const switchToHealthyOnFollowUp: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("queued-only switch to healthy")) {
					const healthy = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
					if (!healthy) throw new Error("Expected claude-sonnet-4-6");
					await pi.setModel(healthy);
					return { systemPrompt: [...event.systemPrompt, BATCH_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("initial task");
				opusInReserve = true;
				await session.followUp("queued-only switch to healthy");
				await session.waitForIdle();
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchToHealthyOnFollowUp],
				replaceExtensions: true,
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						const inReserve = opusInReserve && modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(2);
		const queuedReq = requests[1] as MessagesRequest & { model?: string };
		expect(queuedReq.model).toBe("claude-sonnet-4-6");
		expect(copiesIn(queuedReq.system, BATCH_GUIDE)).toBe(1);
		expect(JSON.stringify(queuedReq.messages)).toContain("queued-only switch to healthy");
	}, 60_000);

	it("O1: a queued-only batch that stays in reserve is prepared and then stopped at the route boundary with no request sent", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-queued-only-refused-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let opusInReserve = false;
		let queuedHookRan = false;
		const trackQueuedHook: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "prompt" && event.prompt.includes("queued-only stays in reserve")) {
					queuedHookRan = true;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("initial task");
				opusInReserve = true;
				await session.followUp("queued-only stays in reserve");
				await session.waitForIdle();
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				extensions: [trackQueuedHook],
				replaceExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const report: ModelUsageHealth = {
							state: opusInReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: opusInReserve ? "reserve" : "healthy",
									remainingFraction: opusInReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(queuedHookRan).toBe(true);
		expect(requests).toHaveLength(1);
		// sami 7aa98165/50581373 replaces the old step-4 error turn with the run-boundary stop.
		expect(finalError).toBeUndefined();
		expect(routeStop).toMatchObject({ code: "no_route", route: "anthropic/claude-opus-5-5", retryable: false });
	}, 60_000);

	it("O1: inside an open prompt turn, an agent-only batch delivered at a continuation's first dequeue keeps the turn's preparation", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-open-turn-agent-batch-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const PROMPT_OVERRIDE = "OPEN-TURN-PROMPT-OVERRIDE-D2";
		const WAKE_OVERRIDE = "UNEXPECTED-WAKE-OVERRIDE-D2";
		const reasons: string[] = [];
		const trackReasons: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				reasons.push(event.reason);
				const block = event.reason === "wake" ? WAKE_OVERRIDE : PROMPT_OVERRIDE;
				return { systemPrompt: [...event.systemPrompt, block] };
			});
		};
		let queuedNote = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.subscribe(event => {
					if (!queuedNote && event.type === "auto_retry_start") {
						queuedNote = true;
						session.agent.steer({
							role: "custom",
							customType: "agent-continuation-note",
							content: "agent-only continuation note",
							display: false,
							attribution: "agent",
							timestamp: Date.now(),
						});
					}
				});
				await session.prompt("task");
				await session.waitForIdle();
			},
			{
				extensions: [trackReasons],
				replaceExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": true,
					"retry.maxRetries": 1,
					"retry.baseDelayMs": 1,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(queuedNote).toBe(true);
		expect(requests).toHaveLength(2);
		expect(reasons).toEqual(["prompt"]);
		expect(copiesIn(requests[0]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, WAKE_OVERRIDE)).toBe(0);
		expect(JSON.stringify(requests[1]?.messages)).toContain("agent-only continuation note");
	}, 60_000);

	it("O1: undoing a withdrawn steer's cross-provider model switch restores state, log, compaction history, and tools through the session setter", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-cross-provider-rollback-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      supportsConfigurationUpdate: true
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		const FACT = "COMPACTED-FACT-D3: target is linux-arm64.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state-d3";
		const STEER_OVERRIDE = "WITHDRAWN-CROSS-PROVIDER-STEER-OVERRIDE";
		const WAKE_GUIDE = "WAKE-GUIDE-AFTER-CROSS-PROVIDER-ROLLBACK";
		const gptAssistant = (
			content: AssistantMessage["content"],
			extra: Partial<AssistantMessage> = {},
		): AssistantMessage => ({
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
			...extra,
		});
		const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
		seedManager.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
		const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted linux-arm64." }]));
		const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
		seedManager.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			},
		});
		seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
		seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
		seedManager.appendMessage({
			role: "user",
			content: "Retry this on Claude after steer rollback.",
			timestamp: Date.now(),
		});
		seedManager.appendMessage(
			gptAssistant([], { stopReason: "error", errorStatus: 429, errorMessage: "Rate limited" }),
		);
		await seedManager.flush();
		const sessionFile = seedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted seed session");

		const switchToOpenAiOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const gpt = ctx.modelRegistry.find("openai", "gpt-5.4");
					if (!gpt) throw new Error("Expected openai/gpt-5.4");
					// On this base, `applyChillax` checks `supportsPerMessageEffort`; mark the test model so `chillax`
					// fires `thinking_level_changed` synchronously inside `commit()` and lets the subscriber withdraw.
					(gpt.compat as Record<string, unknown> | undefined) &&
						((gpt.compat as Record<string, unknown>).supportsPerMessageEffort = true);
					if (ctx.model?.id !== "gpt-5.4") await pi.setModel(gpt);
					return { systemPrompt: [...event.systemPrompt, STEER_OVERRIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};

		let withdrew = false;
		const modelChangedEvents: string[] = [];
		let modelChangeLogEntries: string[] = [];
		let finalModelKey: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let finalStateMessages = "";
		let editToolBefore = "";
		let editToolAfter = "";
		const { requests } = await runProcess(
			dir,
			sessionFile,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				// Precondition: on Anthropic, rebuilt history sees FACT behind the OpenAI remote compaction boundary.
				const initialState = JSON.stringify(session.agent.state.messages);
				expect(initialState).toContain(FACT);
				expect(initialState).not.toContain(PLACEHOLDER);
				editToolBefore = JSON.stringify(session.agent.state.tools.find(tool => tool.name === "edit")?.parameters);

				session.subscribe(event => {
					if (event.type === "model_changed") {
						// sami ff99dfd9 publishes the requested model; the current run keeps its serving route.
						modelChangedEvents.push(`${session.requestedModel?.provider}/${session.requestedModel?.id}`);
					}
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				finalModelKey = `${session.model?.provider}/${session.model?.id}`;
				finalThinkingLevel = session.thinkingLevel;
				finalStateMessages = JSON.stringify(session.agent.state.messages);
				editToolAfter = JSON.stringify(session.agent.state.tools.find(tool => tool.name === "edit")?.parameters);
				modelChangeLogEntries = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "model_change")
					.map(entry => entry.model);
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				toolNames: ["read", "edit"],
				extensions: [switchToOpenAiOnSteer],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "compaction.enabled": false, "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(1);
		const retried = requests[0] as MessagesRequest & {
			model?: string;
			output_config?: { effort?: string };
		};
		expect(retried.model).toBe("claude-opus-5-5");
		expect(retried.output_config?.effort).toBe("high");
		expect(finalModelKey).toBe("anthropic/claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		// Exactly two model_changed events: one for the steer's switch to openai/gpt-5.4, one for the undo back to claude-opus-5-5.
		expect(modelChangedEvents).toEqual(["openai/gpt-5.4", "anthropic/claude-opus-5-5"]);
		// Session log records the handler switch and the single undo back to anthropic/claude-opus-5-5.
		expect(modelChangeLogEntries).toEqual(["openai/gpt-5.4", "anthropic/claude-opus-5-5"]);
		// Rebuilt state history and outgoing request both reflect Anthropic's compaction boundary (FACT, no PLACEHOLDER).
		expect(finalStateMessages).toContain(FACT);
		expect(finalStateMessages).not.toContain(PLACEHOLDER);
		const wireHistory = JSON.stringify(retried.messages);
		expect(wireHistory).toContain(FACT);
		expect(wireHistory).not.toContain(PLACEHOLDER);
		expect(wireHistory).not.toContain("chillax withdrawn steer");
		// Tool definitions synced back to Anthropic's edit mode.
		expect(editToolAfter).toBe(editToolBefore);
		expect(copiesIn(retried.system, STEER_OVERRIDE)).toBe(0);
		expect(copiesIn(retried.system, WAKE_GUIDE)).toBe(1);
	}, 60_000);

	it("O1: an agent-only batch withdrawn while its wake preparation runs rolls back model and thinking level", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-agent-batch-rollback-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let sessionRef: AgentSession | undefined;
		let withdrewDuringWake = false;
		const mutateAndWithdrawAgentWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake" && !withdrewDuringWake && sessionRef) {
					withdrewDuringWake = true;
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					sessionRef.setThinkingLevel(ThinkingLevel.Low);
					sessionRef.agent.clearFollowUpQueue();
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let lastLoggedModel: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				await session.followUp("agent-only withdrawn during wake", undefined, { synthetic: true });
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
				lastLoggedModel = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "model_change")
					.at(-1)?.model;
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [mutateAndWithdrawAgentWake],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrewDuringWake).toBe(true);
		expect(requests).toHaveLength(1);
		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(lastLoggedModel).toBe("anthropic/claude-opus-5-5");
	}, 60_000);

	it("O1: disposing the session while step 4's usage check awaits sends no request", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-dispose-during-step4-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let disposedInStep4 = false;
		let promptSettled = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				await session.prompt("task");
				promptSettled = true;
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						// The prompt reads usage before its run and again in its route choice. The session is disposed at
						// the retry's first read, before its request goes out.
						if (promptSettled && sessionRef && !disposedInStep4) {
							disposedInStep4 = true;
							sessionRef.beginDispose();
						}
						const report: ModelUsageHealth = {
							state: "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: "healthy",
									remainingFraction: 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(disposedInStep4).toBe(true);
		expect(requests).toHaveLength(1);
	}, 60_000);

	it("O1: a confirmed steer's prompt governs this run on its serving route, and its model choice and route-specific prompt apply on the next run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-confirmed-steer-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const STEER_GUIDE = "CONFIRMED-STEER-OVERRIDE-4A";
		const WAKE_GUIDE = "UNEXPECTED-WAKE-4A";
		let opusInReserve = false;
		const reasons: string[] = [];
		const healthChecks: string[] = [];
		const steerSwitchesToHealthy: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				reasons.push(event.reason);
				if (event.reason === "prompt" && event.prompt.includes("confirmed steer switches model")) {
					const healthy = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
					if (!healthy) throw new Error("Expected claude-sonnet-4-6");
					await pi.setModel(healthy);
					return { systemPrompt: [...event.systemPrompt, STEER_GUIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, _nextRequest, requests) => {
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "confirmed steer switches model" }],
					timestamp: Date.now(),
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				expect(session.model?.id).toBe("claude-opus-5-5");
				expect(session.requestedModel?.id).toBe("claude-sonnet-4-6");
				expect(requests).toHaveLength(2);
				// The old route can now enter reserve: the next run must use requested Sonnet, not spend Opus.
				opusInReserve = true;
				await session.prompt("next task on requested Sonnet");
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [steerSwitchesToHealthy],
				replaceExtensions: true,
				bindExtensions: true,
				toolNames: ["read", "edit"],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
					includeModelInPrompt: true,
					"edit.modelVariants": { "claude-opus-5-5": "patch", "claude-sonnet-4-6": "replace" },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						const inReserve = opusInReserve && modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(3);
		expect(reasons).not.toContain("wake");
		expect(reasons[0]).toBe("prompt");
		const retried = requests[1] as MessagesRequest & { model?: string };
		expect(retried.model).toBe("claude-opus-5-5");
		expect(copiesIn(retried.system, STEER_GUIDE)).toBe(1);
		expect(copiesIn(retried.system, WAKE_GUIDE)).toBe(0);
		expect(JSON.stringify(retried.messages)).toContain("confirmed steer switches model");
		expect(JSON.stringify(retried.system)).toContain("anthropic/claude-opus-5-5");
		expect(JSON.stringify(retried.system)).not.toContain("anthropic/claude-sonnet-4-6");
		const next = requests[2];
		expect(next?.model).toBe("claude-sonnet-4-6");
		expect(JSON.stringify(next?.system)).toContain("anthropic/claude-sonnet-4-6");
		expect(copiesIn(next?.system, GUIDE)).toBe(1);
		expect(retried.tools?.find(tool => tool.name === "edit")?.input_schema).not.toEqual(
			next?.tools?.find(tool => tool.name === "edit")?.input_schema,
		);
		expect(healthChecks).toContain("claude-opus-5-5");
		expect(healthChecks).toContain("claude-sonnet-4-6");
	}, 60_000);

	it("O1: an automatic retry scheduled inside an open IRC-wake turn keeps the wake's override and gets no second wake", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-open-irc-wake-retry-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let wakeCalls = 0;
		const trackWakes: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake") wakeCalls++;
				return { systemPrompt: [...event.systemPrompt, `${GUIDE} #${wakeCalls}`] };
			});
		};
		let autoRetryStarted = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest) => {
				let call = 0;
				session.subscribe(event => {
					if (event.type === "auto_retry_start") autoRetryStarted = true;
				});
				session.agent.addBeforeModelCallHook(async () => {
					if (++call === 2) await session.refreshBaseSystemPrompt();
				});
				const firstAttempt = nextRequest();
				await session.deliverIrcMessage({
					id: "irc-8b",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping for retry",
					ts: Date.now(),
				});
				await firstAttempt;
				await session.waitForIdle();
			},
			{
				extensions: [trackWakes],
				replaceExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": true,
					"retry.maxRetries": 1,
					"retry.baseDelayMs": 1,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(autoRetryStarted).toBe(true);
		expect(requests).toHaveLength(2);
		expect(wakeCalls).toBe(1);
		expect(copiesIn(requests[0]?.system, `${GUIDE} #1`)).toBe(1);
		expect(copiesIn(requests[1]?.system, `${GUIDE} #1`)).toBe(1);
	}, 60_000);

	it("O1: a tool replay that ends before a model call sends no request and leaves no wake preparation behind", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-terminal-tool-replay-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let wakeCalls = 0;
		const trackWakes: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake") wakeCalls++;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let replayedTool = false;
		let promptAfterReplay: string[] = [];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				const unpairedToolCall: ToolCall = {
					type: "toolCall",
					id: "unpaired_read_9a",
					name: "read",
					arguments: { path: "AGENTS.md" },
				};
				const lastAssistant = session.agent.state.messages.findLast(m => m.role === "assistant");
				if (!lastAssistant || lastAssistant.role !== "assistant") {
					throw new Error("Expected settled assistant reply");
				}
				session.agent.replaceMessages([
					...session.agent.state.messages.slice(0, -1),
					{ ...lastAssistant, content: [unpairedToolCall], stopReason: "toolUse" },
				]);
				const unsub = session.subscribe(event => {
					if (event.type === "tool_execution_end" && event.toolCallId === "unpaired_read_9a") {
						replayedTool = true;
						session.agent.clearFollowUpQueue();
						session.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
					}
				});
				try {
					await session.followUp("after terminal replay");
					await session.waitForIdle();
				} finally {
					unsub();
				}
				promptAfterReplay = [...session.systemPrompt];
			},
			{
				extensions: [trackWakes],
				replaceExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(replayedTool).toBe(true);
		expect(requests).toHaveLength(1);
		expect(wakeCalls).toBe(0);
		expect(copiesIn(promptAfterReplay, GUIDE)).toBe(0);
	}, 60_000);

	it("O1: a withdrawn steer's model switch is undone before the follow-up behind it prepares", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-steer-undo-before-followup-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let followUpSawModelId: string | undefined;
		const switchOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					if (ctx.model?.id !== "claude-sonnet-5-5") await pi.setModel(sonnet);
				} else if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn follow-up")) {
					followUpSawModelId ??= ctx.model?.id;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrewSteer = false;
		let withdrewFollowUp = false;
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				session.subscribe(event => {
					if (event.type !== "thinking_level_changed" || event.thinkingLevel === ThinkingLevel.High) return;
					if (!withdrewSteer) {
						withdrewSteer = true;
						session.agent.clearSteeringQueue();
					} else if (!withdrewFollowUp) {
						withdrewFollowUp = true;
						session.agent.clearFollowUpQueue();
					}
				});
				await session.followUp("chillax withdrawn follow-up");
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchOnSteer],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrewSteer).toBe(true);
		expect(withdrewFollowUp).toBe(true);
		expect(requests).toHaveLength(1);
		expect(followUpSawModelId).toBe("claude-opus-5-5");
		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
	}, 60_000);

	/** The error `#prepareAgentStart` throws once no attempt's override was prepared from the current base prompt. */
	const POLICY_CHANGED =
		"System prompt changed repeatedly during before_agent_start; original input was not delivered.";

	it("O1: a prompt whose handler switches the model on every preparation attempt is refused after the last attempt and handed back", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-policy-changed-prompt-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const prompt = "a prompt whose preparation switches the model";
		let attempts = 0;
		// Between runs a model switch serves the new model at once and rebuilds the base prompt (its Model line), so
		// the base each attempt's override was prepared from is never current when the attempt ends.
		const switchModelEveryAttempt: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt === prompt) {
					attempts++;
					const target = ctx.model?.id === "claude-sonnet-5-5" ? "claude-opus-5-5" : "claude-sonnet-5-5";
					const model = ctx.modelRegistry.find("anthropic", target);
					if (!model) throw new Error(`Expected ${target}`);
					await pi.setModel(model);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const dropped: string[] = [];
		let failure: unknown;
		let transcript = "";
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				session.setPromptDropped(handed => dropped.push(handed.text));
				failure = await session.prompt(prompt).then(
					() => undefined,
					(error: unknown) => error,
				);
				transcript = textOf(session.messages);
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchModelEveryAttempt],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(attempts).toBe(3);
		expect(failure).toMatchObject({ name: "AgentStartPolicyChangedError", message: POLICY_CHANGED });
		expect(dropped).toEqual([prompt]);
		expect(requests).toHaveLength(1);
		expect(transcript).not.toContain(prompt);
	}, 60_000);

	it("O1: a retry's wake whose handler changes the active tools on every preparation attempt ends with the policy error and sends no request", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-policy-changed-wake-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let attempts = 0;
		// Inside the run a model switch only requests the next run's model, but a change of the active tools still
		// rebuilds the base prompt, so the base each wake attempt's override was prepared from is never current.
		const changeToolsEveryWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				if (event.reason === "wake") {
					attempts++;
					await pi.setActiveTools(attempts % 2 === 1 ? ["read"] : ["read", "edit"]);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let retried: boolean | undefined;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				retried = await session.retry();
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [changeToolsEveryWake],
				replaceExtensions: true,
				bindExtensions: true,
				toolNames: ["read", "edit"],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(retried).toBe(true);
		expect(attempts).toBe(3);
		expect(requests).toHaveLength(1);
		expect(finalError).toBe(POLICY_CHANGED);
	}, 60_000);

	it("O1: a queued batch whose preparation throws rolls back its model switch and thinking level", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-throw-rollback-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let sessionRef: AgentSession | undefined;
		let attempts = 0;
		// The preparation changes model and thinking state; the runner wrapper below fails after those writes.
		const switchModelEveryAttempt: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("policy-changing follow-up") && sessionRef) {
					attempts++;
					const target = ctx.model?.id === "claude-sonnet-5-5" ? "claude-opus-5-5" : "claude-sonnet-5-5";
					const model = ctx.modelRegistry.find("anthropic", target);
					if (!model) throw new Error(`Expected ${target}`);
					await pi.setModel(model);
					sessionRef.setThinkingLevel(ThinkingLevel.Low);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let lastLoggedModel: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				// sami ff99dfd9 no longer rebuilds a running route for a requested-model write, so switching on every
				// attempt no longer makes the base stale. Fail the preparation after its handler's mutations instead.
				const runner = session.extensionRunner!;
				const prepare = runner.emitBeforeAgentStart.bind(runner);
				runner.emitBeforeAgentStart = async (...args) => {
					const result = await prepare(...args);
					if (args[0].includes("policy-changing follow-up")) throw new Error("Queued policy preparation failed");
					return result;
				};
				await session.followUp("policy-changing follow-up");
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
				lastLoggedModel = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "model_change")
					.at(-1)?.model;
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchModelEveryAttempt],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(attempts).toBe(1);
		expect(requests).toHaveLength(1);
		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(lastLoggedModel).toBe("anthropic/claude-opus-5-5");
	}, 60_000);

	it("O1: undoing a withdrawn steer's model switch brings back the retry-fallback state the switch cleared", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-undo-restores-fallback-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const switchToPrimaryOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const opus = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!opus) throw new Error("Expected claude-opus-5-5");
					if (ctx.model?.id !== "claude-opus-5-5") await pi.setModel(opus);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		let fallbackBeforeSteer: boolean | undefined;
		let fallbackAfterSteer: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeSteer = session.servingModel?.isFallback;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				await session.followUp("plain follow-up behind the withdrawn steer");
				await session.waitForIdle();
				fallbackAfterSteer = session.servingModel?.isFallback;
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchToPrimaryOnSteer],
				replaceExtensions: true,
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(fallbackBeforeSteer).toBe(true);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-sonnet-5-5");
		expect(fallbackAfterSteer).toBe(true);
	}, 60_000);

	it("O1: a fallback's first answer after a withdrawn steer's model switch is undone still reports retry_fallback_succeeded", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-undo-keeps-fallback-receipt-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const switchToPrimaryOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const opus = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!opus) throw new Error("Expected claude-opus-5-5");
					if (ctx.model?.id !== "claude-opus-5-5") await pi.setModel(opus);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		const succeeded: Array<{ model: string; role: string }> = [];
		let succeededBeforeSteer = -1;
		let fallbackAfterSteer: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.subscribe(event => {
					if (event.type === "retry_fallback_succeeded") succeeded.push({ model: event.model, role: event.role });
				});
				session.setThinkingLevel(ThinkingLevel.High);
				// Opus is in reserve: the usage fallback routes this turn to sonnet, whose only request fails, so the
				// fallback has not answered yet.
				await session.prompt("task");
				succeededBeforeSteer = succeeded.length;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				await session.followUp("plain follow-up behind the withdrawn steer");
				await session.waitForIdle();
				fallbackAfterSteer = session.servingModel?.isFallback;
			},
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				extensions: [switchToPrimaryOnSteer],
				replaceExtensions: true,
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(succeededBeforeSteer).toBe(0);
		expect(requests.map(request => request.model)).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
		expect(fallbackAfterSteer).toBe(true);
		// The undo brings back the whole retry-fallback state the switch cleared, so sonnet's first answer for
		// requested opus is the fallback's: its one retry_fallback_succeeded goes out, as for a switch a run keeps.
		expect(succeeded).toEqual([{ model: "anthropic/claude-sonnet-5-5:high", role: "anthropic/claude-opus-5-5" }]);
	}, 60_000);

	it("O1: a stale ready flag from a batch withdrawn inside an IRC-wake run does not bypass the next run's route admission", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-no-stale-preflight-flag-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let inReserve = false;
		let withdrew = false;
		let sessionRef: AgentSession | undefined;
		let queuedDuringWake = false;
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest) => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearFollowUpQueue();
					}
				});
				const woken = nextRequest();
				await session.deliverIrcMessage({
					id: "irc-stale-flag",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await woken;
				await session.waitForIdle();
				// The model is in reserve now: step 4 must check it instead of reusing the withdrawn batch's check.
				inReserve = true;
				await session.followUp("must be refused at step 4");
				await session.waitForIdle();
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				reply: turn => {
					if (!queuedDuringWake && sessionRef) {
						queuedDuringWake = true;
						sessionRef.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "chillax withdrawn during the wake" }],
							timestamp: Date.now(),
						});
					}
					return answer(turn, { cacheWriteTokens: 100 });
				},
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(1);
		expect(finalError).toBeUndefined();
		expect(routeStop).toMatchObject({ code: "no_route", route: "anthropic/claude-opus-5-5", retryable: false });
	}, 60_000);

	/**
	 * Reports every model healthy until it is asked while a steer is queued: that call clears the steer, as a
	 * withdrawal while the dequeue hook awaits does, and reports healthy. Every later call reports the model in
	 * reserve.
	 */
	function healthClearsSteerThenReserve(authStorage: AuthStorage, session: () => AgentSession | undefined): void {
		let cleared = false;
		vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
			const current = session();
			let inReserve = cleared;
			if (!cleared && current && current.agent.peekSteeringQueue().length > 0) {
				current.agent.clearSteeringQueue();
				cleared = true;
				inReserve = false;
			}
			const report: ModelUsageHealth = {
				state: inReserve ? "reserve" : "healthy",
				accounts: [
					{
						credentialId: 1,
						credentialType: "api_key",
						selected: true,
						state: inReserve ? "reserve" : "healthy",
						remainingFraction: inReserve ? 0.05 : 0.8,
					},
				],
			};
			return report;
		});
	}

	it("O1: a wake that throws in the admission point rolls back the model switch, thinking level and retry-fallback state its handler made", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-wake-throw-rollback-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		let sessionRef: AgentSession | undefined;
		let attempts = 0;
		// The wake changes model and thinking state; the runner wrapper below fails after those writes.
		// Choose haiku so the requested-model selection really changes, even when the serving route is sonnet.
		const switchModelEveryWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake" && sessionRef) {
					attempts++;
					const target = ctx.model?.id === "claude-haiku-5-5" ? "claude-sonnet-5-5" : "claude-haiku-5-5";
					const model = ctx.modelRegistry.find("anthropic", target);
					if (!model) throw new Error(`Expected ${target}`);
					await pi.setModel(model);
					sessionRef.setThinkingLevel(ThinkingLevel.Low);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let fallbackBeforeRetry: boolean | undefined;
		let fallbackAfterRetry: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeRetry = session.servingModel?.isFallback;
				await session.refreshBaseSystemPrompt();
				// As above, make the wake preparation fail after its handler writes, independently of whether
				// sami ff99dfd9 rebuilds the serving route's base for a requested-model write.
				const runner = session.extensionRunner!;
				const prepare = runner.emitBeforeAgentStart.bind(runner);
				runner.emitBeforeAgentStart = async (...args) => {
					const result = await prepare(...args);
					if (args[3] === "wake") throw new Error("Wake policy preparation failed");
					return result;
				};
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
				fallbackAfterRetry = session.servingModel?.isFallback;
			},
			{
				model: "claude-opus-5-5",
				extensions: [switchModelEveryWake],
				replaceExtensions: true,
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(attempts).toBe(1);
		expect(fallbackBeforeRetry).toBe(true);
		expect(requests).toHaveLength(1);
		expect(finalModelId).toBe("claude-sonnet-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(fallbackAfterRetry).toBe(true);
	}, 60_000);

	it("O1: an IRC-wake run whose queued steer is cleared during its usage check, with the account then in reserve, is refused under fail-closed and sends no request", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-cleared-steer-irc-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "a steer that is cleared during the dequeue check" }],
					timestamp: Date.now(),
				});
				await session.deliverIrcMessage({
					id: "irc-cleared-steer",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthClearsSteerThenReserve(authStorage, () => sessionRef),
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("O1: an idle-delivery run whose queued steer is cleared during its usage check, with the account then in reserve, is refused under fail-closed and sends no request", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-cleared-steer-idle-delivery-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "a steer that is cleared during the dequeue check" }],
					timestamp: Date.now(),
				});
				const manager = session.asyncJobManager;
				if (!manager) throw new Error("Expected the session's job manager");
				manager.register("bash", "build", async () => "build passed", {
					id: "job-cleared-steer",
					ownerId: session.getAgentId() ?? MAIN_AGENT_ID,
				});
				await session.settleAsyncWork();
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthClearsSteerThenReserve(authStorage, () => sessionRef),
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("O1: a stale ready flag from a cleared steer in a stream-guard run does not bypass the next run's route admission", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-cleared-steer-stream-guard-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		let sessionRef: AgentSession | undefined;
		let queuedSteer = false;
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.yieldQueue.register<string>("delivery", {
					build: ([text]) => ({
						role: "custom",
						customType: "delivery",
						content: text ?? "",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				session.yieldQueue.enqueue("delivery", "Fix sample.txt");
				await session.waitForIdle();
				// The recovery run ended with its steer cleared during the dequeue check; the model is in reserve now.
				await session.followUp("a follow-up that step 4 must refuse");
				await session.waitForIdle();
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				reply: turn => {
					if (turn === 2 && !queuedSteer && sessionRef) {
						queuedSteer = true;
						sessionRef.agent.steer({
							role: "user",
							content: [{ type: "text", text: "a steer that is cleared during the dequeue check" }],
							timestamp: Date.now(),
						});
					}
					return turn === 1 ? openFailingEditResponse(turn) : answer(turn, { cacheWriteTokens: 100 });
				},
				toolNames: ["read", "edit"],
				settings: {
					"edit.mode": "patch",
					"edit.streamingAbort": true,
					"todo.enabled": false,
					"advisor.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthClearsSteerThenReserve(authStorage, () => sessionRef),
			},
		);

		expect(queuedSteer).toBe(true);
		expect(requests).toHaveLength(2);
		expect(finalError).toBeUndefined();
		expect(routeStop).toMatchObject({ code: "no_route", route: "anthropic/claude-opus-5-5", retryable: false });
	}, 60_000);

	/**
	 * Usage health for a row whose next run is an IRC wake, which runs no usage check before its route choice: every
	 * model is healthy until `state.armed`; then the first check (that run's route choice) finds it healthy and every
	 * later one (its step 4) in reserve.
	 */
	function healthReserveAfterNextRouteChoice(authStorage: AuthStorage, state: { armed: boolean }): void {
		let checksSinceArmed = 0;
		vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
			const inReserve = state.armed && ++checksSinceArmed > 1;
			const report: ModelUsageHealth = {
				state: inReserve ? "reserve" : "healthy",
				accounts: [
					{
						credentialId: 1,
						credentialType: "api_key",
						selected: true,
						state: inReserve ? "reserve" : "healthy",
						remainingFraction: inReserve ? 0.05 : 0.8,
					},
				],
			};
			return report;
		});
	}

	it("O1: step 4 of the next IRC-wake run does not reuse a ready flag left by a batch withdrawn inside an IRC-wake run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-withdrawn-batch-next-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const health = { armed: false };
		let withdrew = false;
		let sessionRef: AgentSession | undefined;
		let queuedDuringWake = false;
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest) => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearFollowUpQueue();
					}
				});
				const woken = nextRequest();
				await session.deliverIrcMessage({
					id: "irc-withdrawn-batch",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await woken;
				await session.waitForIdle();
				// The withdrawn batch's check found the model healthy. The next wake's route choice finds it healthy
				// too, and its step 4 must check it afresh, find it in reserve and refuse, not reuse that batch's check.
				health.armed = true;
				await session.deliverIrcMessage({
					id: "irc-after-withdrawn-batch",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping again",
					ts: Date.now(),
				});
				await session.waitForIdle();
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				reply: turn => {
					if (!queuedDuringWake && sessionRef) {
						queuedDuringWake = true;
						sessionRef.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "chillax withdrawn during the wake" }],
							timestamp: Date.now(),
						});
					}
					return answer(turn, { cacheWriteTokens: 100 });
				},
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthReserveAfterNextRouteChoice(authStorage, health),
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(1);
		expect(routeStop).toBeUndefined();
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("O1: step 4 of the next IRC-wake run does not reuse a ready flag from a steer cleared while the dequeue hooks awaited, in a stream-guard run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-cleared-steer-stream-guard-next-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		const health = { armed: false };
		let sessionRef: AgentSession | undefined;
		let queuedSteer = false;
		let steerCleared = false;
		let finalError: string | undefined;
		let routeStop: AgentSession["lastRouteStop"];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				// Runs after the session's usage hook, so the steer is cleared once that hook's check found the model
				// healthy for it and before the dequeue: the dequeue takes no batch. (A steer cleared during the check
				// itself ends the check with no answer, so it leaves no flag.)
				session.agent.addBeforeQueuedMessageDequeueHook(() => {
					if (session.agent.peekSteeringQueue().length === 0) return;
					session.agent.clearSteeringQueue();
					steerCleared = true;
				});
				session.yieldQueue.register<string>("delivery", {
					build: ([text]) => ({
						role: "custom",
						customType: "delivery",
						content: text ?? "",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				session.yieldQueue.enqueue("delivery", "Fix sample.txt");
				await session.waitForIdle();
				// The recovery run's dequeue check found the model healthy for the cleared steer. The next wake's route
				// choice finds it healthy too, and its step 4 must check it afresh, find it in reserve and refuse.
				health.armed = true;
				await session.deliverIrcMessage({
					id: "irc-after-cleared-steer",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await session.waitForIdle();
				finalError = session.agent.state.error;
				routeStop = session.lastRouteStop;
			},
			{
				reply: turn => {
					if (turn === 2 && !queuedSteer && sessionRef) {
						queuedSteer = true;
						sessionRef.agent.steer({
							role: "user",
							content: [{ type: "text", text: "a steer that is cleared before its dequeue" }],
							timestamp: Date.now(),
						});
					}
					return turn === 1 ? openFailingEditResponse(turn) : answer(turn, { cacheWriteTokens: 100 });
				},
				toolNames: ["read", "edit"],
				settings: {
					"edit.mode": "patch",
					"edit.streamingAbort": true,
					"todo.enabled": false,
					"advisor.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthReserveAfterNextRouteChoice(authStorage, health),
			},
		);

		expect(queuedSteer).toBe(true);
		expect(steerCleared).toBe(true);
		expect(requests).toHaveLength(2);
		expect(routeStop).toBeUndefined();
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("O1: a withdrawal at commit brings back the retry-fallback state a handler cleared without changing the model", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-same-model-fallback-restore-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const resetModelOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					// Setting the model it already runs on still clears the active retry-fallback state.
					if (ctx.model) await pi.setModel(ctx.model);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		let fallbackBeforeSteer: boolean | undefined;
		let fallbackAfterSteer: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeSteer = session.servingModel?.isFallback;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				await session.followUp("plain follow-up behind the withdrawn steer");
				await session.waitForIdle();
				fallbackAfterSteer = session.servingModel?.isFallback;
			},
			{
				model: "claude-opus-5-5",
				extensions: [resetModelOnSteer],
				replaceExtensions: true,
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(fallbackBeforeSteer).toBe(true);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-sonnet-5-5");
		expect(fallbackAfterSteer).toBe(true);
	}, 60_000);

	it("O1: a mid-run follow-up's usage check reads the model the undo of a withdrawn steer restored", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-mid-run-undo-before-check-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let sessionRef: AgentSession | undefined;
		let queuedBatches = false;
		const healthChecks: string[] = [];
		const switchOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					if (ctx.model?.id !== "claude-sonnet-5-5") await pi.setModel(sonnet);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				await session.prompt("task");
				await session.waitForIdle();
			},
			{
				model: "claude-opus-5-5",
				extensions: [switchOnSteer],
				replaceExtensions: true,
				bindExtensions: true,
				// Both batches are queued while the first request streams, so the run takes them after its first request:
				// the steer is withdrawn after its commit and the follow-up is dequeued right behind it.
				reply: turn => {
					if (!queuedBatches && sessionRef) {
						queuedBatches = true;
						sessionRef.agent.steer({
							role: "user",
							content: [{ type: "text", text: "chillax withdrawn steer" }],
							timestamp: Date.now(),
						});
						sessionRef.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "plain follow-up behind the withdrawn steer" }],
							timestamp: Date.now(),
						});
					}
					return answer(turn, { cacheWriteTokens: 100 });
				},
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						const report: ModelUsageHealth = {
							state: "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: "healthy",
									remainingFraction: 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-opus-5-5");
		// Every check reads the model the next request goes to: the steer's switch to sonnet never reaches a request.
		expect(healthChecks).not.toContain("claude-sonnet-5-5");
		expect(healthChecks.length).toBeGreaterThanOrEqual(3);
	}, 60_000);

	it("O1: a user's model switch made while a withdrawn steer's handlers await stays, and the handler's own thinking change is undone", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-user-change-during-handlers-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const userDone = Promise.withResolvers<void>();
		const lowerThinkingAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWaiting.resolve();
					await userDone.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				// While the steer's handler awaits, the user switches the model and then takes the steer back.
				const sonnet = session.modelRegistry.find("anthropic", "claude-sonnet-5-5");
				if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
				await session.setModel(sonnet);
				session.agent.clearSteeringQueue();
				userDone.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: "claude-opus-5-5",
				extensions: [lowerThinkingAndWait],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-sonnet-5-5");
		expect(finalModelId).toBe("claude-sonnet-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
	}, 60_000);

	it("O1: a thinking level the user sets while a withdrawn steer's model undo awaits stays", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-user-thinking-during-undo-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoSwitched = Promise.withResolvers<void>();
		const switchLowerAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.subscribe(event => {
					// The rollback's undo switches back to opus; the rest of the undo still awaits after this event.
					if (withdrawn && event.type === "model_changed" && session.model?.id === "claude-opus-5-5") {
						undoSwitched.resolve();
					}
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoSwitched.promise;
				// While the undo awaits, the user picks a thinking level.
				session.setThinkingLevel(ThinkingLevel.Medium);
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: "claude-opus-5-5",
				extensions: [switchLowerAndWait],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.Medium);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-opus-5-5");
	}, 60_000);

	it("O1: a model the user picks while a withdrawn steer's model undo awaits gets no retry-fallback state", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-user-model-during-undo-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoSwitched = Promise.withResolvers<void>();
		const switchToPrimaryAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					// Switch the requested model (opus) to a different requested model, not back to opus from its
					// serving fallback: sami ff99dfd9 keeps those two values apart.
					const opus = ctx.modelRegistry.find("anthropic", "claude-haiku-5-5");
					if (!opus) throw new Error("Expected claude-haiku-5-5");
					await pi.setModel(opus);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let fallbackBeforeSteer: boolean | undefined;
		let finalModelId: string | undefined;
		let fallbackAfterSteer: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeSteer = session.servingModel?.isFallback;
				session.subscribe(event => {
					// The rollback restores the requested opus choice; the route may still serve on sonnet.
					if (withdrawn && event.type === "model_changed" && session.requestedModel?.id === "claude-opus-5-5") {
						undoSwitched.resolve();
					}
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoSwitched.promise;
				// While the undo awaits, the user picks another model, as `/model` does.
				const haiku = session.modelRegistry.find("anthropic", "claude-haiku-5-5");
				if (!haiku) throw new Error("Expected claude-haiku-5-5");
				await session.setModel(haiku);
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				fallbackAfterSteer = session.servingModel?.isFallback;
			},
			{
				model: "claude-opus-5-5",
				extensions: [switchToPrimaryAndWait],
				replaceExtensions: true,
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(fallbackBeforeSteer).toBe(true);
		expect(finalModelId).toBe("claude-haiku-5-5");
		expect(fallbackAfterSteer).toBe(false);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("O1: a thinking level a rollback brings back onto a model the user picked meanwhile is fitted to that model", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-restored-thinking-fitted-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const userDone = Promise.withResolvers<void>();
		const switchLowerAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWaiting.resolve();
					await userDone.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				// Haiku thinks at the handler's `low` but not at the `high` the rollback brings back: the user's switch
				// leaves the handler's level in place, and the rollback keeps the user's model.
				const haiku = session.modelRegistry.find("anthropic", "claude-haiku-5-5");
				if (!haiku) throw new Error("Expected claude-haiku-5-5");
				await session.setModel(haiku);
				session.agent.clearSteeringQueue();
				userDone.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: "claude-opus-5-5",
				extensions: [switchLowerAndWait],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-haiku-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.Medium);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("O1: a thinking level the user sets while a withdrawn steer's model undo refreshes the model's metadata stays", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-user-thinking-during-undo-refresh-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoRefreshing = Promise.withResolvers<void>();
		const userWrote = Promise.withResolvers<void>();
		const switchRaiseAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					pi.setThinkingLevel(ThinkingLevel.Medium);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("task");
				// The undo's switch back to haiku first refreshes haiku's metadata: hold it until the user has written.
				const registry = session.modelRegistry;
				const refresh = registry.refreshSelectedModelMetadata.bind(registry);
				vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
					if (withdrawn && model.id === "claude-haiku-5-5") {
						undoRefreshing.resolve();
						await userWrote.promise;
					}
					return refresh(model);
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoRefreshing.promise;
				// The user picks `high` on sonnet; the undo then fits it to haiku, a write of the undo's own after the user's.
				session.setThinkingLevel(ThinkingLevel.High);
				userWrote.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: "claude-haiku-5-5",
				extensions: [switchRaiseAndWait],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-haiku-5-5");
		// The user's `high`, fitted to haiku, not the `low` from before the steer.
		expect(finalThinkingLevel).toBe(ThinkingLevel.Medium);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("O1: a model the user picks while a withdrawn steer's model undo refreshes the model's metadata stays", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-user-model-during-undo-refresh-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoRefreshing = Promise.withResolvers<void>();
		const userPicked = Promise.withResolvers<void>();
		const switchAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let finalModelId: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// The undo's switch back to opus first refreshes opus's metadata: hold it until the user has picked.
				const registry = session.modelRegistry;
				const refresh = registry.refreshSelectedModelMetadata.bind(registry);
				vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
					if (withdrawn && model.id === "claude-opus-5-5") {
						undoRefreshing.resolve();
						await userPicked.promise;
					}
					return refresh(model);
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoRefreshing.promise;
				// While the undo waits for opus's metadata, the user picks haiku, as `/model` does.
				const haiku = session.modelRegistry.find("anthropic", "claude-haiku-5-5");
				if (!haiku) throw new Error("Expected claude-haiku-5-5");
				await session.setModel(haiku);
				userPicked.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
			},
			{
				model: "claude-opus-5-5",
				extensions: [switchAndWait],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-haiku-5-5");
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("O1: a thinking level the user sets before a withdrawn steer's handler sets its own is not rolled back", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-user-thinking-before-handler-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const handlerStarted = Promise.withResolvers<void>();
		const userWrote = Promise.withResolvers<void>();
		const handlerWrote = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const lowerAfterUserAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					handlerStarted.resolve();
					await userWrote.promise;
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWrote.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerStarted.promise;
				// The user writes the thinking level after the preparation began and before the handler's own write.
				session.setThinkingLevel(ThinkingLevel.Medium);
				userWrote.resolve();
				await handlerWrote.promise;
				session.agent.clearSteeringQueue();
				steerWithdrawn.resolve();
				await followUp;
				await session.waitForIdle();
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: "claude-opus-5-5",
				extensions: [lowerAfterUserAndWait],
				replaceExtensions: true,
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		// Not every write since the preparation began was its own: the rollback does not bring `high` back.
		expect(finalThinkingLevel).toBe(ThinkingLevel.Low);
		expect(requests).toHaveLength(2);
	}, 60_000);

	it("O1: step 4 does not reuse a ready flag from a steer the queue gate vetoed, in an IRC-wake run", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-gate-vetoed-steer-irc-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				const vetoedSteer = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "a steer the queue gate vetoes" }],
					timestamp: Date.now(),
				};
				session.agent.steer(vetoedSteer);
				session.agent.queuedMessageGate = {
					claim: (_queue, candidates) => candidates.filter(candidate => candidate === vetoedSteer),
					release: () => {},
				};
				await session.deliverIrcMessage({
					id: "irc-gate-vetoed-steer",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				// Healthy while the steer is queued, as at the dequeue check before the gate vetoes it; in reserve after.
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const inReserve = (sessionRef?.agent.peekSteeringQueue().length ?? 0) === 0;
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	describe("O1: a refused run whose preparation can switch the model leaves no reply from its route stop in any later request", () => {
		const REFUSAL_SETTINGS = {
			"retry.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "fail-closed",
			"retry.modelFallback": false,
		};
		const FOLLOW_UP = "a follow-up queued while the account is in reserve";

		/** Usage health that reads `state.reserve` at each check. */
		function healthOf(state: { reserve: boolean }): (authStorage: AuthStorage) => void {
			return authStorage => {
				vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
					const level = state.reserve ? "reserve" : "healthy";
					const report: ModelUsageHealth = {
						state: level,
						accounts: [
							{
								credentialId: 1,
								credentialType: "api_key",
								selected: true,
								state: level,
								remainingFraction: state.reserve ? 0.05 : 0.8,
							},
						],
					};
					return report;
				});
			};
		}

		/** What the provider reads of a request: all of it but its metadata and cache breakpoints. */
		function sent(request: MessagesRequest | undefined): string {
			if (!request) throw new Error("Expected the request");
			return JSON.stringify(request, function (this: unknown, key, inner) {
				return key === "cache_control" || (this === request && key === "metadata") ? undefined : inner;
			});
		}

		/** The refusal error turns a session holds. */
		function refusals(session: AgentSession): number {
			return session.messages.filter(
				message =>
					message.role === "assistant" &&
					message.stopReason === "error" &&
					message.errorMessage?.startsWith("Usage preflight blocked") === true,
			).length;
		}

		/**
		 * A failed prompt, then a manual retry whose run fails again: with `refuse`, the usage check refuses the automatic
		 * retry that failure schedules after its wake; without it, the retry's wait is cancelled, so no refused run is
		 * left. Then the next prompt, live and after a reopen.
		 */
		async function automaticRetryAfterItsPreparationEnded(dir: TempDir, refuse: boolean) {
			const health = { reserve: false };
			let refused = 0;
			let stopped = false;
			let retryEnd: string | undefined;
			const live = await runProcess(
				dir,
				undefined,
				async session => {
					await session.prompt("task");
					cfgRetryEnabled.override(session.settings, true);
					const ended = Promise.withResolvers<void>();
					session.subscribe(event => {
						// No event marks the start of the retry's wait, which begins once this event is out: the next
						// macrotask cancels it, and the long wait below keeps it from ending first.
						if (event.type === "auto_retry_start" && !refuse) setTimeout(() => session.abortRetry(), 0);
						if (event.type === "auto_retry_end") {
							retryEnd = event.finalError;
							ended.resolve();
						}
					});
					expect(await session.retry()).toBe(true);
					await ended.promise;
					await session.waitForIdle();
					refused = refusals(session);
					stopped = session.lastRouteStop?.code === "no_route";
					health.reserve = false;
					await session.prompt("next");
				},
				{
					reply: turn => {
						if (turn === 2) health.reserve = refuse;
						return turn === 1
							? emptyRateLimit()
							: turn === 2
								? overloaded()
								: answer(turn, { cacheWriteTokens: 100 });
					},
					settings: { ...REFUSAL_SETTINGS, "retry.baseDelayMs": refuse ? 1 : 30_000 },
					setupAuth: healthOf(health),
				},
			);
			const reopened = await runProcess(
				dir,
				live.sessionFile,
				async session => {
					await session.prompt("after reopen");
				},
				{
					settings: REFUSAL_SETTINGS,
					setupAuth: healthOf(health),
				},
			);
			return { live: live.requests, reopened: reopened.requests, refused, stopped, retryEnd };
		}

		/**
		 * A prompt, then a follow-up, the user's or the agent's own: with `refuse`, queued while the account is in
		 * reserve, so the usage check refuses its run after its preparation (the user follow-up's own, or the agent-only
		 * batch's wake); without it, the same message is added to the transcript with no run. Then the next prompt, live
		 * and after a reopen.
		 */
		async function followUpDrain(dir: TempDir, refuse: boolean, agentOnly: boolean) {
			const health = { reserve: false };
			let refused = 0;
			let stopped = false;
			const live = await runProcess(
				dir,
				undefined,
				async session => {
					await session.prompt("task");
					if (refuse) {
						health.reserve = true;
						await session.followUp(FOLLOW_UP, undefined, agentOnly ? { synthetic: true } : undefined);
						await session.waitForIdle();
						refused = refusals(session);
						stopped = session.lastRouteStop?.code === "no_route";
						health.reserve = false;
					} else {
						const content = [{ type: "text" as const, text: FOLLOW_UP }];
						const message: AgentMessage = agentOnly
							? { role: "developer", content, attribution: "agent", timestamp: Date.now(), synthetic: true }
							: { role: "user", content, timestamp: Date.now() };
						session.agent.appendMessage(message);
						session.sessionManager.appendMessage(message);
					}
					await session.prompt("next");
				},
				{ settings: REFUSAL_SETTINGS, setupAuth: healthOf(health) },
			);
			const reopened = await runProcess(
				dir,
				live.sessionFile,
				async session => {
					await session.prompt("after reopen");
				},
				{
					settings: REFUSAL_SETTINGS,
					setupAuth: healthOf(health),
				},
			);
			return { live: live.requests, reopened: reopened.requests, refused, stopped };
		}

		it("an automatic retry after its turn's preparation ended, with a before_agent_start handler", async () => {
			using dir = TempDir.createSync("@pi-prefix-causes-refused-retry-reaches-no-request-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const withRefusal = await automaticRetryAfterItsPreparationEnded(dir, true);
			const without = await automaticRetryAfterItsPreparationEnded(dir, false);

			// sami 7aa98165/50581373 stops at the route boundary without an assistant error turn. Keep the full
			// live/reopened byte comparisons below: the refused attempt still reaches no later request.
			expect(withRefusal.stopped).toBe(true);
			expect(withRefusal.refused).toBe(0);
			expect(withRefusal.retryEnd).toStartWith("No model this turn can use may serve it:");
			expect(without.refused).toBe(0);
			expect(without.retryEnd).toBe("Retry cancelled");
			expect(withRefusal.live).toHaveLength(3);
			expect(without.live).toHaveLength(3);
			expect(sent(withRefusal.live[2])).toBe(sent(without.live[2]));
			expect(sent(withRefusal.reopened[0])).toBe(sent(without.reopened[0]));
		}, 60_000);

		it("a drain of a user follow-up, with a before_agent_start handler", async () => {
			using dir = TempDir.createSync("@pi-prefix-causes-refused-follow-up-reaches-no-request-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const withRefusal = await followUpDrain(dir, true, false);
			const without = await followUpDrain(dir, false, false);

			expect(withRefusal.stopped).toBe(true);
			expect(withRefusal.refused).toBe(0);
			expect(without.refused).toBe(0);
			expect(withRefusal.live).toHaveLength(2);
			expect(without.live).toHaveLength(2);
			expect(sent(withRefusal.live[1])).toBe(sent(without.live[1]));
			expect(sent(withRefusal.reopened[0])).toBe(sent(without.reopened[0]));
		}, 60_000);

		it("a drain of agent-only follow-ups outside a turn, with a before_agent_start handler", async () => {
			using dir = TempDir.createSync("@pi-prefix-causes-refused-agent-note-reaches-no-request-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const withRefusal = await followUpDrain(dir, true, true);
			const without = await followUpDrain(dir, false, true);

			expect(withRefusal.stopped).toBe(true);
			expect(withRefusal.refused).toBe(0);
			expect(without.refused).toBe(0);
			expect(withRefusal.live).toHaveLength(2);
			expect(without.live).toHaveLength(2);
			expect(sent(withRefusal.live[1])).toBe(sent(without.live[1]));
			expect(sent(withRefusal.reopened[0])).toBe(sent(without.reopened[0]));
		}, 60_000);
	});

	describe("O1: a refused continuation whose only before_agent_start handler is the marked built-in matches the base's pre-dispatch refusal", () => {
		const PRE_SETTINGS = {
			"retry.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "fail-closed",
			"retry.modelFallback": false,
		};

		type QueueState = "empty" | "steer" | "followUp";

		function userMessage(text: string): AgentMessage {
			return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
		}

		function queueForCell(session: AgentSession, queue: QueueState): void {
			if (queue === "steer") session.agent.steer(userMessage("queued user steer"));
			else if (queue === "followUp") session.agent.followUp(userMessage("queued user follow-up"));
		}

		function healthOf(state: { reserve: boolean }, onCheck?: () => void): (authStorage: AuthStorage) => void {
			return authStorage => {
				vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
					onCheck?.();
					const level = state.reserve ? "reserve" : "healthy";
					const report: ModelUsageHealth = {
						state: level,
						accounts: [
							{
								credentialId: 1,
								credentialType: "api_key",
								selected: true,
								state: level,
								remainingFraction: state.reserve ? 0.05 : 0.8,
							},
						],
					};
					return report;
				});
			};
		}

		function refusalTurnsIn(messages: readonly AgentMessage[]): number {
			return messages.filter(
				message =>
					message.role === "assistant" &&
					message.stopReason === "error" &&
					message.errorMessage?.startsWith("Usage preflight blocked") === true,
			).length;
		}

		function persistedRefusalTurns(session: AgentSession): number {
			return refusalTurnsIn(
				session.sessionManager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
			);
		}

		function assertQueuePreserved(session: AgentSession, queue: QueueState): void {
			if (queue === "steer") {
				expect(session.agent.peekSteeringQueue().some(m => m.role === "user")).toBe(true);
			} else if (queue === "followUp") {
				expect(session.agent.peekFollowUpQueue().some(m => m.role === "user")).toBe(true);
			}
		}

		it("C1 2b: automatic retry inside an open prompt turn with a user steer queued refuses before dispatch", async () => {
			using dir = TempDir.createSync("@pi-prefix-causes-pre-c1-2b-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const health = { reserve: false };
			let retryStarted = false;
			let recording = false;
			const eventsAfterRetryStart: string[] = [];
			let retryEnd: string | undefined;
			let stateRefusals = -1;
			let entryRefusals = -1;
			let steerKept = false;
			let hadBuiltIn = false;

			const { requests } = await runProcess(
				dir,
				undefined,
				async session => {
					hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
					session.subscribe(event => {
						if (event.type === "auto_retry_start") {
							health.reserve = true;
							queueForCell(session, "steer");
							retryStarted = true;
							return;
						}
						if (event.type === "auto_retry_end") {
							retryEnd = event.finalError;
							return;
						}
						if (retryStarted && !recording && event.type === "agent_end") {
							recording = true;
							return;
						}
						if (
							recording &&
							(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
						) {
							eventsAfterRetryStart.push(event.type);
						}
					});
					await session.prompt("task");
					await session.waitForIdle();
					stateRefusals = refusalTurnsIn(session.messages);
					entryRefusals = persistedRefusalTurns(session);
					steerKept = session.agent.peekSteeringQueue().some(m => m.role === "user");
				},
				{
					extensions: [],
					replaceExtensions: true,
					reply: turn => (turn === 1 ? overloaded() : answer(turn, { cacheWriteTokens: 100 })),
					settings: { ...PRE_SETTINGS, "retry.enabled": true },
					setupAuth: healthOf(health),
				},
			);

			expect(hadBuiltIn).toBe(true);
			expect(requests).toHaveLength(1);
			expect(eventsAfterRetryStart).toEqual([]);
			expect(retryEnd).toStartWith("Retry continuation failed locally: Usage preflight blocked");
			expect(stateRefusals).toBe(0);
			expect(entryRefusals).toBe(0);
			expect(steerKept).toBe(true);
		}, 60_000);

		it.each(["empty", "steer", "followUp"] as const)(
			"C2 2%s: automatic retry after its turn ended refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-prefix-causes-pre-c2-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				let retryStarted = false;
				let recording = false;
				const eventsAfterRetryStart: string[] = [];
				let retryEnd: string | undefined;
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						cfgRetryEnabled.override(session.settings, true);
						const ended = Promise.withResolvers<void>();
						session.subscribe(event => {
							if (event.type === "auto_retry_start") {
								health.reserve = true;
								queueForCell(session, queue);
								retryStarted = true;
								return;
							}
							if (event.type === "auto_retry_end") {
								retryEnd = event.finalError;
								ended.resolve();
								return;
							}
							if (retryStarted && !recording && event.type === "agent_end") {
								recording = true;
								return;
							}
							// A run starts with `agent_start`. The retried run's end, published non-terminal while the retry
							// was due, is published again as terminal once the saga closes with no run: no event of a run.
							if (recording && (event.type === "agent_start" || event.type === "turn_start")) {
								eventsAfterRetryStart.push(event.type);
							}
						});
						expect(await session.retry()).toBe(true);
						await ended.promise;
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						replaceExtensions: true,
						reply: turn =>
							turn === 1
								? emptyRateLimit()
								: turn === 2
									? overloaded()
									: answer(turn, { cacheWriteTokens: 100 }),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(2);
				expect(eventsAfterRetryStart).toEqual([]);
				expect(retryEnd).toStartWith("Retry continuation failed locally: Usage preflight blocked");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each(["empty", "steer", "followUp"] as const)(
			"C3 2%s: manual retry while idle refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-prefix-causes-pre-c3-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						health.reserve = true;
						queueForCell(session, queue);
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
						});
						expect(await session.retry()).toBe(true);
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						replaceExtensions: true,
						reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				expect(events).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each(["empty", "steer", "followUp"] as const)(
			"C4 2%s: bare resume while idle refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-prefix-causes-pre-c4-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const endStops: unknown[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;
				let resumeError: unknown;
				// What queueForCell queued, and where it was once the stopped run settled.
				const queuedText = queue === "steer" ? "queued user steer" : "queued user follow-up";
				const holdsQueued = (message: AgentMessage) => JSON.stringify(message).includes(queuedText);
				let queuedInState = false;
				let queuedStillQueued = false;

				const { requests, sessionFile } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						health.reserve = true;
						// Queue right when prepareResume() strips the cut-off assistant turn so resume() takes the bare
						// manual-continue path (not interrupt-and-send) while the scheduled continue still sees the queue.
						const replace = session.agent.replaceMessages.bind(session.agent);
						session.agent.replaceMessages = messages => {
							replace(messages);
							queueForCell(session, queue);
						};
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
							if (event.type === "agent_end") endStops.push(event.stop);
						});
						resumeError = await session.resume().then(
							() => undefined,
							(error: unknown) => error,
						);
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						queuedInState = session.messages.some(holdsQueued);
						queuedStillQueued = [...session.agent.peekSteeringQueue(), ...session.agent.peekFollowUpQueue()].some(
							holdsQueued,
						);
					},
					{
						extensions: [],
						replaceExtensions: true,
						reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				// The base's 4fedb9d5 ("one result for a no_route refusal before a run") made a resume's refused
				// continuation the run's: the run starts, its route hook ends it with the usage check's `no_route` stop
				// before any request, and resume() rejects with that stop. Before it, the check threw before any run
				// started ("agent.continue failed after scheduling") and resume() resolved.
				const stop = resumeError instanceof ModelCooldownError ? resumeError.stop : undefined;
				expect(resumeError).toBeInstanceOf(ModelCooldownError);
				expect(stop).toMatchObject({ code: "no_route", retryable: false, route: "anthropic/claude-opus-5-5" });
				expect(stop?.reason).toStartWith("Usage preflight blocked: reserve reached for anthropic/claude-opus-5-5");
				expect(events).toEqual(["agent_start", "agent_end"]);
				// The run's `agent_end` carries the stop resume() rejects with.
				expect(endStops).toEqual([stop]);
				expect(warnings).not.toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
				// The stopped run records the queued user input in the state and the session file, as a route stop does.
				if (queue !== "empty") {
					const stored = (await SessionManager.open(sessionFile)).buildSessionContext().messages;
					expect({ queuedInState, queuedStillQueued, queuedInFile: stored.some(holdsQueued) }).toEqual({
						queuedInState: true,
						queuedStillQueued: false,
						queuedInFile: true,
					});
				}
			},
			60_000,
		);

		it("C5 2b: empty-reply continuation inside an open prompt turn with a user steer queued refuses before dispatch", async () => {
			using dir = TempDir.createSync("@pi-prefix-causes-pre-c5-2b-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const health = { reserve: false };
			let emptyStopScheduled = false;
			let recording = false;
			const eventsAfterEmptyStop: string[] = [];
			const warnings: string[] = [];
			const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
				warnings.push(message);
			});
			cleanups.push(() => warn.mockRestore());
			let requestsAtEmptyStop = 0;
			let stateRefusals = -1;
			let entryRefusals = -1;
			let hadBuiltIn = false;

			const { requests } = await runProcess(
				dir,
				undefined,
				async (session, _nextRequest, reqs) => {
					hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
					// Arm reserve and queue the steer right when the empty-stop handling appends its developer
					// reminder, immediately before it schedules empty-stop-retry.
					const append = session.agent.appendMessage.bind(session.agent);
					session.agent.appendMessage = message => {
						append(message);
						if (!emptyStopScheduled && message.role === "developer" && message.attribution === "agent") {
							health.reserve = true;
							queueForCell(session, "steer");
							requestsAtEmptyStop = reqs.length;
							emptyStopScheduled = true;
						}
					};
					session.subscribe(event => {
						if (emptyStopScheduled && !recording && event.type === "agent_end") {
							recording = true;
							return;
						}
						if (
							recording &&
							(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
						) {
							eventsAfterEmptyStop.push(event.type);
						}
					});
					await session.prompt("task");
					await session.waitForIdle();
					stateRefusals = refusalTurnsIn(session.messages);
					entryRefusals = persistedRefusalTurns(session);
					assertQueuePreserved(session, "steer");
				},
				{
					extensions: [],
					replaceExtensions: true,
					// Returning empty on every provider attempt lets the transport's empty-completion retry exhaust and
					// hand the empty assistant turn to the session's empty-stop handling.
					reply: turn => emptyAssistantStop(turn),
					settings: PRE_SETTINGS,
					setupAuth: healthOf(health),
				},
			);

			expect(hadBuiltIn).toBe(true);
			expect(requestsAtEmptyStop).toBeGreaterThanOrEqual(1);
			expect(requests).toHaveLength(requestsAtEmptyStop);
			expect(eventsAfterEmptyStop).toEqual([]);
			expect(warnings).toContain("agent.continue failed after scheduling");
			expect(stateRefusals).toBe(0);
			expect(entryRefusals).toBe(0);
		}, 60_000);

		it.each(["empty", "followUp"] as const)(
			"C5 2%s: empty-reply continuation outside a prompt turn refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-prefix-causes-pre-c5-out-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				let emptyStopScheduled = false;
				let recording = false;
				const eventsAfterEmptyStop: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let requestsAtEmptyStop = 0;
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async (session, _nextRequest, reqs) => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						const append = session.agent.appendMessage.bind(session.agent);
						session.agent.appendMessage = message => {
							append(message);
							if (!emptyStopScheduled && message.role === "developer" && message.attribution === "agent") {
								health.reserve = true;
								queueForCell(session, queue);
								requestsAtEmptyStop = reqs.length;
								emptyStopScheduled = true;
							}
						};
						session.subscribe(event => {
							if (emptyStopScheduled && !recording && event.type === "agent_end") {
								recording = true;
								return;
							}
							// A run starts with `agent_start`. The retried run's end, published non-terminal while the
							// continuation was due, is published again as terminal once it ends with no run: no event of a run.
							if (recording && (event.type === "agent_start" || event.type === "turn_start")) {
								eventsAfterEmptyStop.push(event.type);
							}
						});
						expect(await session.retry()).toBe(true);
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						replaceExtensions: true,
						reply: turn => (turn === 1 ? emptyRateLimit() : emptyAssistantStop(turn)),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requestsAtEmptyStop).toBeGreaterThanOrEqual(2);
				expect(requests).toHaveLength(requestsAtEmptyStop);
				expect(eventsAfterEmptyStop).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each(["empty", "steer", "followUp"] as const)(
			"C6 2%s: ask re-answer continuation while idle refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-prefix-causes-pre-c6-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						// Mirror a committed `/tree` ask re-answer leaf: a user/toolResult tail ready for continue().
						session.agent.appendMessage({
							role: "toolResult",
							toolCallId: "ask_1",
							toolName: "ask",
							content: [{ type: "text", text: "re-answered" }],
							isError: false,
							timestamp: Date.now(),
						});
						health.reserve = true;
						queueForCell(session, queue);
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
						});
						session.resumeAfterAskReanswer();
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						replaceExtensions: true,
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				expect(events).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each([
			{ cell: "C7 2b", agentOnly: true, withSteer: true },
			{ cell: "C7 2c", agentOnly: true, withSteer: false },
			{ cell: "C8 2b", agentOnly: false, withSteer: true },
			{ cell: "C8 2c", agentOnly: false, withSteer: false },
		] as const)(
			"$cell: queued-message drain refuses before dispatch and blocks further draining",
			async ({ agentOnly, withSteer }) => {
				using dir = TempDir.createSync(
					`@pi-prefix-causes-pre-${agentOnly ? "c7" : "c8"}-${withSteer ? "b" : "c"}-`,
				);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let steeringAfter = 0;
				let followUpsAfter = 0;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						health.reserve = true;
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
						});
						if (withSteer) session.agent.steer(userMessage("queued user steer"));
						await session.followUp(
							agentOnly ? "queued agent follow-up" : "queued user follow-up",
							undefined,
							agentOnly ? { synthetic: true } : undefined,
						);
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						steeringAfter = session.agent.peekSteeringQueue().length;
						followUpsAfter = session.agent.peekFollowUpQueue().length;
						// The drain stays blocked after the refusal, even once the account is healthy again and an idle
						// drain check runs without a new explicit message clearing the block.
						health.reserve = false;
						await session.runModeExitTeardown(async () => {});
						await session.waitForIdle();
					},
					{
						extensions: [],
						replaceExtensions: true,
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				expect(events).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
				expect(steeringAfter).toBe(withSteer ? 1 : 0);
				expect(followUpsAfter).toBe(1);
			},
			60_000,
		);

		it.each(["steer", "followUp"] as const)(
			"C9 2%s: compaction-queued-message refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-prefix-causes-pre-c9-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				let recording = false;
				const eventsAfterCompaction: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let requestsBeforeCompactionEnd = 0;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async (session, _nextRequest, reqs) => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt(`first task ${"context ".repeat(600)}`);
						await session.prompt("second task");
						session.subscribe(event => {
							if (event.type === "auto_compaction_start") {
								queueForCell(session, queue);
								return;
							}
							if (event.type === "auto_compaction_end") {
								health.reserve = true;
								requestsBeforeCompactionEnd = reqs.length;
								recording = true;
								return;
							}
							if (
								recording &&
								(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
							) {
								eventsAfterCompaction.push(event.type);
							}
						});
						await session.runIdleCompaction();
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						replaceExtensions: true,
						settings: {
							...PRE_SETTINGS,
							"compaction.enabled": true,
							"compaction.methodOrder": ["soft"],
							"compaction.keepRecentTokens": 1,
							"compaction.thresholdTokens": 1_000_000,
						},
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requestsBeforeCompactionEnd).toBeGreaterThanOrEqual(2);
				expect(requests).toHaveLength(requestsBeforeCompactionEnd);
				expect(eventsAfterCompaction).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it("Q0 (C7 1a / C8 1a): a queued-message drain whose queue empties during its pre-dispatch awaits cancels with no run", async () => {
			using dir = TempDir.createSync("@pi-prefix-causes-pre-q0-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const health = { reserve: false };
			let healthChecksWhileReserve = 0;
			const events: string[] = [];
			const warnings: string[] = [];
			const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
				warnings.push(message);
			});
			cleanups.push(() => warn.mockRestore());

			const { requests } = await runProcess(
				dir,
				undefined,
				async session => {
					await session.prompt("task");
					health.reserve = true;
					session.subscribe(event => {
						if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
							events.push(event.type);
						}
					});
					// The drain checks its queue once to schedule and once more as it starts (`shouldContinue`), right
					// before `#runAgentContinue` awaits the retry-fallback primary restore. Clearing the queue on a
					// microtask queued during that second check empties it before the run decides whether anything can
					// switch its model.
					let drainScheduled = false;
					const debug = vi.spyOn(logger, "debug").mockImplementation((message: string, context?: unknown) => {
						if (
							message === "agent.continue scheduled" &&
							typeof context === "object" &&
							context !== null &&
							"source" in context &&
							context.source === "queued-message-drain"
						) {
							drainScheduled = true;
						}
					});
					cleanups.push(() => debug.mockRestore());
					const peekFollowUps = session.agent.peekFollowUpQueue.bind(session.agent);
					let cleared = false;
					session.agent.peekFollowUpQueue = () => {
						if (drainScheduled && !cleared) {
							cleared = true;
							queueMicrotask(() => session.agent.clearAllQueues());
						}
						return peekFollowUps();
					};
					await session.followUp("ephemeral follow-up");
					await session.waitForIdle();
				},
				{
					extensions: [],
					replaceExtensions: true,
					settings: PRE_SETTINGS,
					setupAuth: healthOf(health, () => {
						if (health.reserve) healthChecksWhileReserve++;
					}),
				},
			);

			expect(requests).toHaveLength(1);
			expect(events).toEqual([]);
			expect(healthChecksWhileReserve).toBeGreaterThanOrEqual(1);
			// sami c9609f16 ties this preflight to its queued input: cancellation is not a usage refusal.
			expect(warnings).not.toContain("agent.continue failed after scheduling");
		}, 60_000);

		it("calling beginDispose while the pre-dispatch usage check awaits skips the continuation, as the base does", async () => {
			using dir = TempDir.createSync("@pi-prefix-causes-pre-begin-dispose-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			let sessionRef: AgentSession | undefined;
			let disposeOnNextCheck = false;
			const events: string[] = [];

			const { requests } = await runProcess(
				dir,
				undefined,
				async session => {
					sessionRef = session;
					await session.prompt("task");
					session.subscribe(event => {
						if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
							events.push(event.type);
						}
					});
					disposeOnNextCheck = true;
					expect(await session.retry()).toBe(true);
					await session.waitForIdle();
				},
				{
					extensions: [],
					replaceExtensions: true,
					reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
					settings: PRE_SETTINGS,
					setupAuth: authStorage => {
						vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
							if (disposeOnNextCheck) {
								disposeOnNextCheck = false;
								sessionRef?.beginDispose();
							}
							const report: ModelUsageHealth = {
								state: "healthy",
								accounts: [
									{
										credentialId: 1,
										credentialType: "api_key",
										selected: true,
										state: "healthy",
										remainingFraction: 0.8,
									},
								],
							};
							return report;
						});
					},
				},
			);

			expect(requests).toHaveLength(1);
			expect(events).toEqual([]);
		}, 60_000);
	});

	// The agent edits a context file in the middle of a session, then a forced rebuild (here a skills refresh) reads it
	// again: the next request must keep the system prompt the previous one sent, and tell the file's new text at its
	// tail, or the provider writes the system prompt and every message to its cache again.
	it("O2: an edited context file and a forced rebuild in the middle of a session keep the sent system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-context-file-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await Bun.write(agentsMd, "Build with ninja.\n");
				await session.refreshSkills();
				await session.prompt("next");
			},
			{ contextFilesFromDisk: true },
		);

		expect(requests).toHaveLength(2);
		const [prompted, next] = requests;
		if (!prompted || !next) throw new Error("Expected both requests");
		// Precondition: the prompt was built from the file on disk.
		expect(copiesIn(prompted.system, "Build with make.")).toBe(1);
		expectContinues(prompted, next);
		const notices = instructionSectionNotices(next);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(agentsMd);
		expect(notices[0]).toContain("Build with ninja.");
	}, 60_000);

	// A compaction rewrites the messages anyway, so the request after it sends the file's current text in the system
	// prompt, and no section notice of it.
	it("O2: the compaction after a kept context-file edit sends the file's current text in the system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-context-file-compaction-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await Bun.write(agentsMd, "Build with ninja.\n");
				await session.refreshSkills();
				await session.prompt("next");
				await session.compact();
				await session.prompt("after the compaction");
			},
			{
				contextFilesFromDisk: true,
				settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
			},
		);

		const [prompted, next] = requests;
		const compacted = requests.at(-1);
		if (!prompted || !next || !compacted) throw new Error("Expected the requests around the compaction");
		// Preconditions: the last request is the one after the compaction, which rewrote the conversation's head.
		expect(textOf(compacted.messages.at(-1))).toContain("after the compaction");
		expect(withoutCacheControl(compacted.messages[0])).not.toBe(withoutCacheControl(prompted.messages[0]));
		// Precondition: the request before the compaction kept the system prompt and told the file's new text.
		expectContinues(prompted, next);
		expect(instructionSectionNotices(next)).toHaveLength(1);
		const system = withoutCacheControl(compacted.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		expect(instructionSectionNotices(compacted)).toEqual([]);
	}, 60_000);

	// A rule file edited in the middle of a session (here the user's `RULES.md`, whose body every request carries under
	// `<generic-rules>`) is told at the request's tail as a context file is.
	it("O2: an edited rule file and a forced rebuild in the middle of a session keep the sent system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-rule-file-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const rulesMd = dir.join("RULES.md");
		await Bun.write(rulesMd, "Run the parser tests before each commit.\n");
		const { requests } = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
			await Bun.write(rulesMd, "Run the parser tests after each commit.\n");
			await session.refreshSkills();
			await session.prompt("next");
		});

		expect(requests).toHaveLength(2);
		const [prompted, next] = requests;
		if (!prompted || !next) throw new Error("Expected both requests");
		// Precondition: the prompt carries the rule file's body.
		expect(copiesIn(prompted.system, "Run the parser tests before each commit.")).toBe(1);
		expectContinues(prompted, next);
		const notices = instructionSectionNotices(next);
		expect(notices).toHaveLength(1);
		// The notice names the block whose text it replaces.
		expect(notices[0]).toContain("`<generic-rules>`");
		expect(notices[0]).toContain("Run the parser tests after each commit.");
	}, 60_000);

	// Adding the first rule file mid-session adds the whole `<generic-rules>` block (and its `# Skills & Rules`
	// heading when no skills or domain rules are present): the next request must keep the sent system prompt and
	// tell the new `<generic-rules>` block at its tail, and a compaction puts it into the system prompt.
	it("O2: adding the first rule file mid-session keeps the sent system prompt and tells the new rules block", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-first-rule-file-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const rulesMd = dir.join("RULES.md");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await Bun.write(rulesMd, "Always run the type check before finishing.\n");
				await session.refreshSkills();
				await session.prompt("next");
				await session.compact();
				await session.prompt("after the compaction");
			},
			{
				settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
			},
		);

		const [prompted, next] = requests;
		const compacted = requests.at(-1);
		if (!prompted || !next || !compacted) throw new Error("Expected the requests around the compaction");
		expect(copiesIn(prompted.system, "<generic-rules>")).toBe(0);
		expectContinues(prompted, next);
		const notices = instructionSectionNotices(next);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`<generic-rules>`");
		expect(notices[0]).toContain("Always run the type check before finishing.");
		expect(textOf(compacted.messages.at(-1))).toContain("after the compaction");
		expect(copiesIn(compacted.system, "Always run the type check before finishing.")).toBe(1);
		expect(instructionSectionNotices(compacted)).toEqual([]);
	}, 60_000);

	// Removing the last rule file mid-session removes the whole `<generic-rules>` block (and its `# Skills & Rules`
	// heading): the next request must keep the sent system prompt and tell the model to disregard `<generic-rules>`,
	// and a compaction removes the block from the system prompt.
	it("O2: removing the last rule file mid-session keeps the sent system prompt and tells the block removed", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-remove-last-rule-file-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const rulesMd = dir.join("RULES.md");
		await Bun.write(rulesMd, "Always run the type check before finishing.\n");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await fs.promises.rm(rulesMd);
				await session.refreshSkills();
				await session.prompt("next");
				await session.compact();
				await session.prompt("after the compaction");
			},
			{
				settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
			},
		);

		const [prompted, next] = requests;
		const compacted = requests.at(-1);
		if (!prompted || !next || !compacted) throw new Error("Expected the requests around the compaction");
		expect(copiesIn(prompted.system, "Always run the type check before finishing.")).toBe(1);
		expectContinues(prompted, next);
		const notices = instructionSectionNotices(next);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`<generic-rules>`");
		expect(notices[0]).toContain("no longer applies");
		expect(textOf(compacted.messages.at(-1))).toContain("after the compaction");
		expect(copiesIn(compacted.system, "Always run the type check before finishing.")).toBe(0);
		expect(copiesIn(compacted.system, "<generic-rules>")).toBe(0);
		expect(instructionSectionNotices(compacted)).toEqual([]);
	}, 60_000);

	/** A skill whose `SKILL.md` is written under `dir`, named after its directory. */
	async function writeSkill(dir: string, name: string, description: string): Promise<Skill> {
		const baseDir = `${dir}/${name}`;
		const filePath = `${baseDir}/SKILL.md`;
		await Bun.write(filePath, `---\ndescription: ${description}\n---\n\n# ${name}\n`);
		return { name, description, filePath, baseDir, source: "extension:user" };
	}

	// An extension's skill directory gains a skill in the middle of a session, and a reload (`/reload-plugins`) reads
	// it again: the skills list alone changes, so the next request keeps the sent system prompt and tells the list at
	// its tail.
	it("O2: a changed skills list at a forced rebuild in the middle of a session keeps the sent system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-skills-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const extensionSkills = dir.join("extension-skills");
		const parser = await writeSkill(dir.join("skills"), "parser-review", "Reviews parser changes.");
		await writeSkill(extensionSkills, "release-notes", "Writes release notes.");
		const skillsExtension: ExtensionFactory = pi => {
			pi.on("resources_discover", () => ({ skillPaths: [extensionSkills] }));
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.discoverStartupSkillPaths();
				await session.prompt("task");
				await writeSkill(extensionSkills, "fixture-check", "Checks the fixture.");
				await session.refreshSkills({ rediscover: true });
				await session.prompt("next");
			},
			{ skills: [parser], extensions: [skillsExtension] },
		);

		expect(requests).toHaveLength(2);
		const [prompted, next] = requests;
		if (!prompted || !next) throw new Error("Expected both requests");
		// Precondition: the prompt lists the skills the directory held then.
		expect(textOf(prompted.system)).toContain("- release-notes: Writes release notes.");
		expect(textOf(prompted.system)).not.toContain("fixture-check");
		expectContinues(prompted, next);
		const notices = instructionSectionNotices(next);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("<skills>");
		expect(notices[0]).toContain("- fixture-check: Checks the fixture.");
	}, 60_000);

	// With a skills list in the prompt, `<generic-rules>` sits between the list and `# Internal URLs`: the first rule
	// file added mid-session, and then removed again, change that block alone, so each request keeps the one before it.
	it("O2: adding and removing the rule file with a skills list in the prompt keeps the sent system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-rule-file-with-skills-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const rulesMd = dir.join("RULES.md");
		const parser = await writeSkill(dir.join("skills"), "parser-review", "Reviews parser changes.");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await Bun.write(rulesMd, "Always run the type check before finishing.\n");
				await session.refreshSkills();
				await session.prompt("next");
				await fs.promises.rm(rulesMd);
				await session.refreshSkills();
				await session.prompt("last");
			},
			{ skills: [parser] },
		);

		expect(requests).toHaveLength(3);
		const [prompted, next, last] = requests;
		if (!prompted || !next || !last) throw new Error("Expected the three requests");
		// Precondition: the prompt lists the skill and carries no rules block.
		expect(textOf(prompted.system)).toContain("- parser-review: Reviews parser changes.");
		expect(copiesIn(prompted.system, "<generic-rules>")).toBe(0);
		expectContinues(prompted, next);
		expect(instructionSectionNotices(next).join("\n")).toContain("Always run the type check before finishing.");
		expectContinues(next, last);
	}, 60_000);

	// A slow file system holds the context file of an additional workspace root past the five-second deadline of the
	// prompt's preparation, so the first requests go out without it while its read goes on. A forced rebuild after the
	// read ends (here a skills refresh) takes the file: the next request must keep the system prompt the previous one
	// sent and tell the file at its tail, or the provider writes the system prompt and every message to its cache again.
	it("O11: a context-file step that passed the deadline at the first build keeps the sent system prompt at the next rebuild", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-late-context-file-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const root = dir.join("shared");
		const sharedAgentsMd = dir.join("shared", "AGENTS.md");
		await Bun.write(sharedAgentsMd, "Format the shared code with prettier.\n");
		const readable = Promise.withResolvers<void>();
		const stat = fs.promises.stat.bind(fs.promises);
		const slowStat = vi.spyOn(fs.promises, "stat").mockImplementation((async (
			file: fs.PathLike,
			options?: fs.StatOptions,
		) => {
			if (file === sharedAgentsMd) await readable.promise;
			return stat(file, options);
		}) as typeof fs.promises.stat);
		cleanups.push(() => slowStat.mockRestore());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				readable.resolve();
				await session.refreshSkills();
				await session.prompt("next");
				await session.compact();
				await session.prompt("after the compaction");
			},
			{
				contextFilesFromDisk: true,
				settings: {
					"workspace.additionalDirectories": [root],
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
				},
			},
		);

		const [prompted, next] = requests;
		const compacted = requests.at(-1);
		if (!prompted || !next || !compacted) throw new Error("Expected the requests around the compaction");
		// Precondition: the first request went out with the step's fallback, without the root's context file.
		expect(copiesIn(prompted.system, "Format the shared code with prettier.")).toBe(0);
		expectContinues(prompted, next);
		const notices = instructionSectionNotices(next);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(sharedAgentsMd);
		expect(notices[0]).toContain("Format the shared code with prettier.");
		// Once a compaction rewrites the messages, the system prompt carries the late file directly and drops the notice.
		expect(textOf(compacted.messages.at(-1))).toContain("after the compaction");
		expect(copiesIn(compacted.system, "Format the shared code with prettier.")).toBe(1);
		expect(instructionSectionNotices(compacted)).toEqual([]);
	}, 60_000);

	// A slow `PERSONALITY.md` read that finishes past the 5-second preparation deadline must not send the bundled
	// preset fallback on the first request and switch to the file on the next rebuild: the first request already
	// carries the user's `PERSONALITY.md` text, and the rebuild after it continues the prompt unchanged.
	it("O11: a PERSONALITY.md read slower than the preparation deadline sends the file from the first request and keeps the prefix", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-late-personality-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		// Also point the global agentDir at `dir` so red-to-green against the base (`getAgentDir()`) hits the file.
		setAgentDir(dir.path());
		cleanups.push(() => __resetDirsFromEnvForTests());
		const personalityPath = dir.join("PERSONALITY.md");
		const customPersonality = "Follow ASD-STE100 plain engineering English on every reply.";
		await Bun.write(personalityPath, `${customPersonality}\n`);
		let delayedOnce = false;
		const realBunFile = Bun.file.bind(Bun);
		const slowFile = vi.spyOn(Bun, "file").mockImplementation(((...args: Parameters<typeof Bun.file>) => {
			const file = realBunFile(...args);
			if (typeof args[0] !== "string" || args[0] !== personalityPath || delayedOnce) return file;
			delayedOnce = true;
			const realText = file.text.bind(file);
			return new Proxy(file, {
				get(obj, prop) {
					if (prop === "text") {
						return async () => {
							// Real wait: buildSystemPrompt races against a real 5000ms setTimeout deadline; fake timers
							// cannot drive the real session startup I/O alongside it.
							await Bun.sleep(5_200);
							return realText();
						};
					}
					const value: unknown = Reflect.get(obj, prop, obj);
					return typeof value === "function" ? value.bind(obj) : value;
				},
			});
		}) as typeof Bun.file);
		cleanups.push(() => slowFile.mockRestore());
		const { requests } = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
			await session.refreshSkills();
			await session.prompt("next");
		});

		expect(requests).toHaveLength(2);
		const [prompted, next] = requests;
		if (!prompted || !next) throw new Error("Expected both requests");
		expect(copiesIn(prompted.system, customPersonality)).toBe(1);
		expectContinues(prompted, next);
	}, 60_000);

	/**
	 * A prompt run, a context file edited after it and a forced rebuild that keeps the sent system prompt, then `side`,
	 * whose first request is a side request sent before any main request told the edit. That request sends the run's
	 * system prompt, so it must tell the file's new text itself: it continues the run's request, carries one section
	 * notice of the file, and still ends with its own prompt, `sidePrompt`. Returns every request. The process loads no
	 * extension: a side request after a base rebuild while idle sends the prompt the agent holds, without the blocks a
	 * `before_agent_start` handler added to the run's (the N11 rows below).
	 */
	async function expectSideRequestTellsEditedFile(
		side: (session: AgentSession) => Promise<unknown>,
		sidePrompt: string,
	): Promise<MessagesRequest[]> {
		using dir = TempDir.createSync("@pi-prefix-causes-side-request-section-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await Bun.write(agentsMd, "Build with ninja.\n");
				await session.refreshSkills();
				await side(session);
			},
			{ contextFilesFromDisk: true, replaceExtensions: true, settings: { "compaction.keepRecentTokens": 1 } },
		);

		const [prompted, sideRequest] = requests;
		if (!prompted || !sideRequest) throw new Error("Expected the run's request and the side request");
		// Precondition: the rebuild kept the system prompt the run sent, which holds the file's old text.
		expect(copiesIn(prompted.system, "Build with make.")).toBe(1);
		expectContinues(prompted, sideRequest);
		const notices = instructionSectionNotices(sideRequest);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(agentsMd);
		expect(notices[0]).toContain("Build with ninja.");
		// The notice comes before the side request's own prompt, which stays its last message.
		const last = textOf(sideRequest.messages.at(-1));
		expect(last).toContain(sidePrompt);
		expect(last).not.toContain(INSTRUCTION_SECTION_NOTICE);
		return requests;
	}

	// A `/btw` side turn sends the system prompt the agent holds with a snapshot of the conversation, outside the main
	// loop, so no model call of the loop adds the section notice to it. The side turn must add it, or the model answers
	// the question from the file's old text; the conversation is not changed, so the next main request tells the file
	// once, as it does with no side turn before it.
	it("O2: a /btw side turn right after a rebuild that kept an edited context file tells the file's new text", async () => {
		const question = "Which build tool does this project use?";
		const requests = await expectSideRequestTellsEditedFile(async session => {
			await runBtwTurn(session, {
				question,
				conversationKey: "btw:section",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			});
			await session.prompt("next");
		}, question);

		expect(requests).toHaveLength(3);
		const [prompted, , next] = requests;
		if (!next) throw new Error("Expected the main request after the side turn");
		expectContinues(prompted, next);
		expect(instructionSectionNotices(next)).toHaveLength(1);
	}, 60_000);

	// A keyed `/btw` topic replays earlier questions and answers under one conversation key so follow-ups read the
	// earlier question's cached prefix. When a context file changes between two questions of the same topic, the new
	// notice must be appended at the current question's boundary (after the replayed history), not inserted before the
	// no-tools reminder and earlier question; a later follow-up must keep that notice in its original position and
	// append any subsequent change at its own boundary. The process loads no extension, as for the side requests above.
	it("O2: a context-file edit between two /btw questions of one topic appends the notice after replayed history and keeps sent notices in place", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-btw-topic-section-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");

				const topic1 = beginBtwTurn("First question?", session.sessionManager.getLeafId());
				const r1 = await runBtwTurn(session, {
					question: "First question?",
					conversationKey: topic1.conversationKey,
					onTextDelta: () => {},
					signal: new AbortController().signal,
				});
				const record1 = patchLatestBtwTurn(topic1.record, { answer: r1.replyText, status: "complete" });

				await Bun.write(agentsMd, "Build with ninja.\n");
				await session.refreshSkills();

				const topic2 = beginBtwTurn("Second question?", session.sessionManager.getLeafId(), record1);
				const r2 = await runBtwTurn(session, {
					question: "Second question?",
					history: topic2.history,
					conversationKey: topic2.conversationKey,
					onTextDelta: () => {},
					signal: new AbortController().signal,
				});
				const record2 = patchLatestBtwTurn(topic2.record, { answer: r2.replyText, status: "complete" });

				await Bun.write(agentsMd, "Build with bazel.\n");
				await session.refreshSkills();

				const topic3 = beginBtwTurn("Third question?", session.sessionManager.getLeafId(), record2);
				await runBtwTurn(session, {
					question: "Third question?",
					history: topic3.history,
					conversationKey: topic3.conversationKey,
					onTextDelta: () => {},
					signal: new AbortController().signal,
				});
			},
			{ contextFilesFromDisk: true, replaceExtensions: true, settings: { "compaction.keepRecentTokens": 1 } },
		);

		expect(requests).toHaveLength(4);
		const [prompted, q1, q2, q3] = requests;
		if (!prompted || !q1 || !q2 || !q3) throw new Error("Expected main turn and three /btw requests");

		// Precondition: the system prompt stays on the original file text across the whole topic.
		expect(copiesIn(prompted.system, "Build with make.")).toBe(1);
		expectContinues(prompted, q1);
		expect(instructionSectionNotices(q1)).toEqual([]);

		// Q2 continues Q1's whole prompt (including Q1 itself), then carries the ninja notice after Q1's reply and before Q2.
		expectContinues(q1, q2);
		const q2Notices = instructionSectionNotices(q2);
		expect(q2Notices).toHaveLength(1);
		expect(q2Notices[0]).toContain(agentsMd);
		expect(q2Notices[0]).toContain("Build with ninja.");
		const q2NoticeIndex = q2.messages.findIndex(message => textOf(message).includes(INSTRUCTION_SECTION_NOTICE));
		const q1AnswerIndex = q2.messages.findIndex(
			message => message.role === "assistant" && textOf(message).includes("seen 2"),
		);
		expect(q2NoticeIndex).toBeGreaterThan(q1AnswerIndex);
		expect(q2NoticeIndex).toBeLessThan(q2.messages.length - 1);
		expect(textOf(q2.messages.at(-1))).toContain("Second question?");

		// Q3 continues Q2's whole prompt (keeping the ninja notice in its original place before Q2) and appends bazel before Q3.
		expectContinues(q2, q3);
		const q3Notices = instructionSectionNotices(q3);
		expect(q3Notices).toHaveLength(2);
		expect(q3Notices[0]).toContain("Build with ninja.");
		expect(q3Notices[1]).toContain("Build with bazel.");
		expect(textOf(q3.messages.at(-1))).toContain("Third question?");
	}, 60_000);

	/**
	 * Asks `question` (a follow-up in topic `topicId` when given) through the RPC `/btw` writer, which opens the topic's
	 * history from disk, and returns the topic's record once the answer is saved.
	 */
	async function askSaved(session: AgentSession, question: string, topicId?: string): Promise<RpcBtwHistoryRecord> {
		const answered = Promise.withResolvers<RpcBtwHistoryRecord>();
		const btw = new RpcBtwController(session, frame => {
			if (frame.type === "btw_record" && (frame.record.followUps?.at(-1) ?? frame.record).status !== "running") {
				answered.resolve(frame.record);
			}
		});
		await btw.ask(question, topicId);
		const record = await answered.promise;
		await btw.close();
		return record;
	}

	/** Prompts, edits `agentsMd` to ninja and rebuilds the base, then asks a `/btw` question through the RPC writer. */
	async function noticedTopic(session: AgentSession, agentsMd: string): Promise<RpcBtwHistoryRecord> {
		await session.prompt("task");
		await Bun.write(agentsMd, "Build with ninja.\n");
		await session.refreshSkills();
		const record = await askSaved(session, "First question?");
		expect(record.status).toBe("complete");
		return record;
	}

	const btwProcess = {
		contextFilesFromDisk: true,
		replaceExtensions: true,
		settings: { "compaction.keepRecentTokens": 1 },
	} satisfies ProcessOptions;

	// A `/btw` topic's first question after a context-file edit carries the file's notice before the question. Its
	// follow-up replays the question and its answer after that notice, so it reads the question's cached prefix. After a
	// restart (the session file and its `/btw` history reopened), the follow-up must send the bytes the same follow-up
	// sends live: the notice before the first question, not after the replayed answer.
	it("O2: a /btw follow-up after a restart sends the notice where the topic's first question sent it, as the live follow-up does", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-btw-notices-restart-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		let topic: RpcBtwHistoryRecord | undefined;
		const live = await runProcess(
			dir,
			undefined,
			async session => {
				topic = await noticedTopic(session, agentsMd);
				// The same follow-up asked live, in this process, and not saved: the bytes the reopened session must send.
				const followUp = beginBtwTurn("Second question?", session.sessionManager.getLeafId(), topic);
				await runBtwTurn(session, {
					question: "Second question?",
					history: followUp.history,
					conversationKey: followUp.conversationKey,
					topicId: topic.id,
					onTextDelta: () => {},
					signal: new AbortController().signal,
				});
			},
			btwProcess,
		);
		if (!topic) throw new Error("Expected the topic");
		const topicId = topic.id;
		const reopened = await runProcess(
			dir,
			live.sessionFile,
			async session => {
				const record = await askSaved(session, "Second question?", topicId);
				expect(record.followUps?.map(turn => turn.status)).toEqual(["complete"]);
			},
			btwProcess,
		);

		expect(live.requests).toHaveLength(3);
		expect(reopened.requests).toHaveLength(1);
		const [prompted, q1, liveQ2] = live.requests;
		const [reopenedQ2] = reopened.requests;
		if (!prompted || !q1 || !liveQ2 || !reopenedQ2) throw new Error("Expected every request");
		// Precondition: the first question tells the edit, and the live follow-up continues it.
		expectContinues(prompted, q1);
		expect(instructionSectionNotices(q1)).toHaveLength(1);
		expect(instructionSectionNotices(q1)[0]).toContain("Build with ninja.");
		expectContinues(q1, liveQ2);
		// The reopened follow-up sends the live follow-up's bytes, its own question last.
		expectContinues(liveQ2, reopenedQ2);
		expect(reopenedQ2.messages).toHaveLength(liveQ2.messages.length);
		expect(textOf(reopenedQ2.messages.at(-1))).toContain("Second question?");
	}, 60_000);

	// A failed follow-up moves the topic to a new provider lineage (its conversation key). The notices the topic's
	// earlier questions sent belong to the topic, not to the lineage: the next follow-up must still send the first
	// question's notice before it, so it continues the bytes the failed follow-up sent.
	it("O2: a /btw follow-up after a failed follow-up sends the notice where the topic's first question sent it", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-btw-notices-failed-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const conversationKeys: string[] = [];
		const outcomes: string[] = [];
		const ask = async (session: AgentSession, question: string, previous?: BtwHistoryRecord) => {
			const turn = beginBtwTurn(question, session.sessionManager.getLeafId(), previous);
			conversationKeys.push(turn.conversationKey);
			try {
				const result = await runBtwTurn(session, {
					question,
					history: turn.history,
					conversationKey: turn.conversationKey,
					topicId: turn.record.id,
					onTextDelta: () => {},
					signal: new AbortController().signal,
				});
				outcomes.push("complete");
				return patchLatestBtwTurn(turn.record, { answer: result.replyText, status: "complete" });
			} catch (error) {
				outcomes.push("error");
				return patchLatestBtwTurn(turn.record, { status: "error", error: String(error) });
			}
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await Bun.write(agentsMd, "Build with ninja.\n");
				await session.refreshSkills();
				const first = await ask(session, "First question?");
				const failed = await ask(session, "Second question?", first);
				await ask(session, "Third question?", failed);
			},
			{
				...btwProcess,
				reply: turn =>
					turn === 3
						? new Response(
								JSON.stringify({
									type: "error",
									error: { type: "invalid_request_error", message: "this follow-up fails" },
								}),
								{ status: 400, headers: { "content-type": "application/json" } },
							)
						: answer(turn, { cacheWriteTokens: 100 }),
			},
		);

		expect(outcomes).toEqual(["complete", "error", "complete"]);
		expect(requests).toHaveLength(4);
		const [prompted, q1, failedQ2, q3] = requests;
		if (!prompted || !q1 || !failedQ2 || !q3) throw new Error("Expected every request");
		// Precondition: the failed follow-up moved the topic to a new conversation key.
		expect(conversationKeys[2]).not.toBe(conversationKeys[0]);
		expectContinues(prompted, q1);
		expect(instructionSectionNotices(q1)).toHaveLength(1);
		expectContinues(q1, failedQ2);
		// The follow-up after the failure sends the failed follow-up's bytes, then its own question, and no new notice.
		expectContinues(failedQ2, q3);
		expect(q3.messages).toHaveLength(failedQ2.messages.length + 1);
		expect(instructionSectionNotices(q3)).toHaveLength(1);
		expect(textOf(q3.messages.at(-1))).toContain("Third question?");
	}, 60_000);

	// A topic saved before its notices were saved beside it has none to replay: its follow-up after a restart replays
	// the question and its answer, then tells the edit after them, as a reopened follow-up did before.
	it("O2 (guard): a /btw follow-up after a restart on a topic with no saved notices tells the edit after the replayed turn", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-btw-notices-none-saved-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		let topic: RpcBtwHistoryRecord | undefined;
		const live = await runProcess(
			dir,
			undefined,
			async session => {
				topic = await noticedTopic(session, agentsMd);
				// The topic as a build that kept no notices file left it.
				const artifactsDir = session.sessionManager.getArtifactsDir();
				if (!artifactsDir) throw new Error("Expected the session's artifacts directory");
				await fsPromises.rm(path.join(artifactsDir, "btw-history", `entry-${topic.id}.notices`), { force: true });
			},
			btwProcess,
		);
		if (!topic) throw new Error("Expected the topic");
		const topicId = topic.id;
		const reopened = await runProcess(
			dir,
			live.sessionFile,
			async session => {
				await askSaved(session, "Second question?", topicId);
			},
			btwProcess,
		);

		const [, q1] = live.requests;
		const [q2] = reopened.requests;
		if (!q1 || !q2) throw new Error("Expected both /btw requests");
		const noticeIndex = q1.messages.findIndex(message => textOf(message).includes(INSTRUCTION_SECTION_NOTICE));
		expect(noticeIndex).toBe(q1.messages.length - 2);
		// The follow-up sends the first question's request without its notice, the answer, the notice, then its question.
		expect(withoutCacheControl({ tools: q2.tools, system: q2.system })).toBe(
			withoutCacheControl({ tools: q1.tools, system: q1.system }),
		);
		const q1WithoutNotice = q1.messages.filter((_, index) => index !== noticeIndex);
		expect(withoutCacheControl(q2.messages.slice(0, q1WithoutNotice.length))).toBe(
			withoutCacheControl(q1WithoutNotice),
		);
		expect(q2.messages).toHaveLength(q1WithoutNotice.length + 3);
		expect(q2.messages[q1WithoutNotice.length]?.role).toBe("assistant");
		expect(textOf(q2.messages[q1WithoutNotice.length + 1])).toBe(textOf(q1.messages[noticeIndex]));
		expect(textOf(q2.messages.at(-1))).toContain("Second question?");
	}, 60_000);

	// A handoff writes its document from the same snapshot and system prompt, so it must tell the file's new text too,
	// or the document is written under the file's old text.
	it("O2: a handoff right after a rebuild that kept an edited context file tells the file's new text", async () => {
		const requests = await expectSideRequestTellsEditedFile(
			session => session.handoff(),
			"Write a handoff document for another instance of yourself.",
		);

		expect(requests).toHaveLength(2);
	}, 60_000);

	// An on-demand remote compaction right after an idle rebuild that kept an edited context file must read the live
	// turn's cached prompt and carry the file's new text in its compaction instructions; the prompt after the compaction
	// then sends the new file in the system prompt itself. The process loads no extension, as for the side requests
	// above.
	it("O2: a remote compaction right after a rebuild that kept an edited context file keeps the prefix and carries the file's new text", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-side-remote-compaction-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const agentsMd = dir.join("AGENTS.md");
		await Bun.write(agentsMd, "Build with make.\n");
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await Bun.write(agentsMd, "Build with ninja.\n");
				await session.refreshSkills();
				await session.compact(undefined, { suppressContinuation: true });
				await session.prompt("after the compaction");
			},
			{
				contextFilesFromDisk: true,
				replaceExtensions: true,
				compat: { supportsServerCompaction: true, bedrockMessagesApi: true },
				settings: {
					"compaction.enabled": false,
					"compaction.methodOrder": ["remote"],
					"compaction.keepRecentTokens": 1,
				},
				reply: turn =>
					turn === 2
						? streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction")
						: answer(turn, { cacheWriteTokens: 100 }),
			},
		);

		expect(requests).toHaveLength(3);
		const [prompted, compaction, after] = requests;
		if (!prompted || !compaction || !after)
			throw new Error("Expected the run, compaction and post-compaction requests");
		expect(copiesIn(prompted.system, "Build with make.")).toBe(1);
		expectContinues(prompted, compaction);
		expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
		const instructions = compaction.compaction?.instructions ?? "";
		expect(instructions).toContain(INSTRUCTION_SECTION_NOTICE);
		expect(instructions).toContain(agentsMd);
		expect(instructions).toContain("Build with ninja.");
		// Once the compaction commits, the next main request sends the file's current text directly in the system prompt.
		expect(copiesIn(after.system, "Build with ninja.")).toBe(1);
		expect(copiesIn(after.system, "Build with make.")).toBe(0);
		expect(instructionSectionNotices(after)).toEqual([]);
	}, 60_000);

	/**
	 * A prompt run whose extension appends {@link GUIDE}, then a base rebuild while the session is idle, which puts the
	 * bare base back on the agent, then `side`, whose request is the first after the run's. A side request sends the
	 * system prompt the agent holds, as upstream does: never a prompt it kept from the run, which may be one no request
	 * sent. The side request then carries every block of the agent's prompt and no copy of the run's block. `options` go
	 * to {@link runProcess}.
	 */
	async function expectSideRequestSendsAgentPromptAfterIdleRebuild(
		side: (session: AgentSession) => Promise<unknown>,
		options: ProcessOptions = {},
	): Promise<void> {
		using dir = TempDir.createSync("@pi-prefix-causes-n11-idle-rebuild-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let agentPrompt: string[] = [];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				agentPrompt = session.agent.state.systemPrompt;
				await side(session);
			},
			{ ...options, settings: { "compaction.keepRecentTokens": 1, ...options.settings } },
		);

		expect(requests).toHaveLength(2);
		const [prompted, sideRequest] = requests;
		// Preconditions: the run sent the extension's block, and the rebuild left the agent the bare base.
		expect(copiesIn(prompted?.system, GUIDE)).toBe(1);
		expect(agentPrompt.length).toBeGreaterThan(0);
		expect(agentPrompt.join("\n")).not.toContain(GUIDE);
		expect(copiesIn(sideRequest?.system, GUIDE)).toBe(0);
		const sent = textOf(sideRequest?.system);
		for (const block of agentPrompt) expect(sent).toContain(block);
	}

	it("N11: a /btw side turn after an idle base rebuild sends the system prompt the agent holds", async () => {
		await expectSideRequestSendsAgentPromptAfterIdleRebuild(session =>
			runBtwTurn(session, {
				question: "Which guide is in effect?",
				conversationKey: "btw:idle-rebuild",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			}),
		);
	}, 60_000);

	it("N11: a handoff after an idle base rebuild sends the system prompt the agent holds", async () => {
		await expectSideRequestSendsAgentPromptAfterIdleRebuild(session => session.handoff());
	}, 60_000);

	it("N11: a remote compaction after an idle base rebuild sends the system prompt the agent holds", async () => {
		await expectSideRequestSendsAgentPromptAfterIdleRebuild(
			session => session.compact(undefined, { suppressContinuation: true }),
			{
				compat: { supportsServerCompaction: true, bedrockMessagesApi: true },
				settings: {
					"compaction.enabled": false,
					"compaction.methodOrder": ["remote"],
					"compaction.keepRecentTokens": 1,
				},
				reply: turn =>
					turn === 2
						? streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction")
						: answer(turn, { cacheWriteTokens: 100 }),
			},
		);
	}, 60_000);

	/**
	 * A prompt run on the gateway's `modelId`, at `thinkingLevel` where one is given, then the side request `side` sends:
	 * the side request continues the run's request, and sends its tool_choice (none) and its thinking parameters. The
	 * gateway answers with `reply`, and `settings` and `compat` go to {@link runProcess}. Returns both requests.
	 */
	async function expectSideRequestReadsRun(
		modelsYml: string,
		modelId: string,
		thinkingLevel: ThinkingLevel | undefined,
		side: (session: AgentSession) => Promise<unknown>,
		options: Pick<ProcessOptions, "reply" | "settings" | "compat"> = {},
	): Promise<MessagesRequest[]> {
		using dir = TempDir.createSync("@pi-prefix-causes-side-request-");
		await Bun.write(dir.join("models.yml"), modelsYml);
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				if (thinkingLevel !== undefined) session.setThinkingLevel(thinkingLevel);
				await session.prompt("task");
				await side(session);
			},
			{
				...options,
				settings: { "compaction.keepRecentTokens": 1, ...options.settings },
				model: modelId,
			},
		);

		expect(requests).toHaveLength(2);
		const [prompted, sideRequest] = requests;
		expectContinues(prompted, sideRequest);
		// No request of the run sends a tool_choice, and Anthropic keys the messages cache on it.
		expect(prompted).not.toHaveProperty("tool_choice");
		expect(sideRequest).not.toHaveProperty("tool_choice");
		// Anthropic keys the messages cache on the thinking parameters too.
		expect(prompted?.thinking).toBeDefined();
		expect({ thinking: sideRequest?.thinking, effort: sideRequest?.output_config?.effort }).toEqual({
			thinking: prompted?.thinking,
			effort: prompted?.output_config?.effort,
		});
		return requests;
	}

	/** The gateway's `models.yml` with claude-sonnet-4-5, which thinks on a token budget, beside claude-opus-5-5. */
	function gatewayModelsWithSonnet45Yml(): string {
		return `${gatewayModelsYml()}      - {id: claude-sonnet-4-5, name: Claude Sonnet 4.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 64000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}\n`;
	}

	it("O13: a handoff right after a run reads the run's cached prompt", async () => {
		await expectSideRequestReadsRun(gatewayModelsYml(), "claude-opus-5-5", undefined, session => session.handoff());
	}, 60_000);

	it("O13: a handoff right after a run on a budget-thinking model sends the run's thinking budget", async () => {
		// The run's budget for `low` is the `thinkingBudgets.low` setting, not the provider's own default.
		await expectSideRequestReadsRun(gatewayModelsWithSonnet45Yml(), "claude-sonnet-4-5", ThinkingLevel.Low, session =>
			session.handoff(),
		);
	}, 60_000);

	// A handoff on Anthropic keeps tools attached for the cache and omits `tool_choice`, except while an attached tool
	// is one the provider runs itself (such as Umans' gateway `web_search`), where only `tool_choice: none` prevents
	// the provider from running it.
	it("O13: a handoff keeps tool_choice none on Anthropic while the provider runs an attached tool", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-handoff-provider-run-tool-");
		const umansModelsYml = `providers:
  umans:
    baseUrl: https://api.code.umans.ai
    api: anthropic-messages
    auth: apiKey
    apiKey: umans-test-key
    headers:
      X-Umans-Websearch-Provider: native
    models:
      - {id: claude-sonnet-4-5, name: Claude Sonnet 4.5, reasoning: true, input: [text], contextWindow: 200000, maxTokens: 64000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;
		await Bun.write(dir.join("models.yml"), umansModelsYml);
		const requests: MessagesRequest[] = [];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (String(input) !== "https://api.code.umans.ai/v1/messages") {
					throw new Error(`Unexpected request to ${String(input)}`);
				}
				requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return answer(requests.length, { cacheWriteTokens: 100 });
			}),
		);
		const authStorage = createInMemoryAuthStorage();
		try {
			const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
			const model = modelRegistry.find("umans", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected the umans claude-sonnet-4-5 model");
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "providers.cacheRetention": "long", "compaction.keepRecentTokens": 1 }),
				model,
				thinkingLevel: ThinkingLevel.High,
				toolNames: ["read", "web_search"],
				contextFiles: [],
				skills: [],
			});
			try {
				await session.prompt("task");
				await session.handoff();
			} finally {
				await session.dispose();
			}
		} finally {
			fetchSpy.mockRestore();
			authStorage.close();
		}

		expect(requests).toHaveLength(2);
		expect(requests[0]?.tool_choice).toBeUndefined();
		expect(requests[1]?.tool_choice).toEqual({ type: "none" });
	}, 60_000);

	it("N6: a side turn on a budget-thinking model sends the main loop's thinking budget", async () => {
		// A `/btw` side turn after the run sends the run's `thinkingBudgets.low` budget, not the provider's own default.
		await expectSideRequestReadsRun(gatewayModelsWithSonnet45Yml(), "claude-sonnet-4-5", ThinkingLevel.Low, session =>
			runBtwTurn(session, {
				question: "What was the last answer?",
				conversationKey: "btw:budget",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			}),
		);
	}, 60_000);

	/**
	 * {@link runProcess} options under which claude-sonnet-4-5 on the gateway stands in for a model that thinks on a
	 * token budget and compacts on Anthropic's Messages route, as Bedrock's Sonnet 4.6 does: the gateway answers the
	 * second request with an on-demand compaction block.
	 */
	const budgetOnDemandCompaction: Pick<ProcessOptions, "reply" | "settings" | "compat"> = {
		compat: { supportsServerCompaction: true, bedrockMessagesApi: true },
		settings: { "compaction.enabled": false, "compaction.methodOrder": ["remote"], "compaction.keepRecentTokens": 1 },
		reply: turn =>
			turn === 2
				? streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction")
				: answer(turn, { cacheWriteTokens: 100 }),
	};

	// The on-demand compaction request sends the summarized prefix as the run sent it, so it reads the run's cached
	// prompt only with the run's `thinkingBudgets.low` budget.
	it("N6: a compaction request on a budget-thinking model sends the main loop's thinking budget", async () => {
		const [, compaction] = await expectSideRequestReadsRun(
			gatewayModelsWithSonnet45Yml(),
			"claude-sonnet-4-5",
			ThinkingLevel.Low,
			session => session.compact(undefined, { suppressContinuation: true }),
			budgetOnDemandCompaction,
		);
		// Precondition: the second request is the on-demand compaction.
		expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
	}, 60_000);

	// A collab guest applies the host's thinking level to the agent alone (`collab/guest.ts`): here the session's level
	// stays `low` while the main loop sends `high`. The compaction request must send the main request's thinking budget.
	it("N6: a compaction request after the agent alone changes its level sends the main loop's effort", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-compaction-agent-level-");
		await Bun.write(dir.join("models.yml"), gatewayModelsWithSonnet45Yml());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.Low);
				// sami 7aa98165 re-applies the session's effort at the run boundary. Mutate the agent after that
				// boundary, before this call, as a collab update arriving while the run is active does.
				session.agent.addBeforeModelCallHook(() => {
					session.agent.setThinkingLevel(toReasoningEffort(ThinkingLevel.High));
					session.agent.setDisableReasoning(shouldDisableReasoning(ThinkingLevel.High));
				});
				await session.prompt("task");
				await session.compact(undefined, { suppressContinuation: true });
			},
			{ ...budgetOnDemandCompaction, model: "claude-sonnet-4-5" },
		);

		expect(requests).toHaveLength(2);
		const [prompted, compaction] = requests;
		// Preconditions: the main request thinks at the agent's `high` (the `thinkingBudgets.high` budget), and the
		// second request is the on-demand compaction.
		expect(prompted?.thinking).toMatchObject({ budget_tokens: 16384 });
		expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
		expectContinues(prompted, compaction);
		expect(compaction?.thinking).toEqual(prompted?.thinking);
	}, 60_000);

	// A run whose reply puts the session over its compaction threshold compacts on its own after the run, through the
	// automatic path rather than `session.compact()`. That compaction request sends the summarized prefix as the run
	// sent it, so it reads the run's cached prompt only with the run's `thinkingBudgets.low` budget.
	it("N6: an automatic compaction on a budget-thinking model sends the main loop's thinking budget", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-auto-compaction-budget-");
		await Bun.write(dir.join("models.yml"), gatewayModelsWithSonnet45Yml());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("task");
				await session.waitForIdle();
			},
			{
				...budgetOnDemandCompaction,
				model: "claude-sonnet-4-5",
				settings: {
					...budgetOnDemandCompaction.settings,
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.thresholdTokens": 20_000,
					"contextPromotion.enabled": false,
				},
				reply: turn =>
					turn === 1
						? answer(turn, { inputTokens: 24_000, cacheWriteTokens: 100 })
						: streamedAnswer(
								turn,
								{ type: "compaction", content: "Summary", signature: "sig" },
								[],
								"compaction",
							),
			},
		);

		const [prompted, compaction] = requests;
		// Preconditions: the run thinks on the `thinkingBudgets.low` budget, and the second request is the compaction
		// the session started on its own.
		expect(prompted?.thinking).toMatchObject({ budget_tokens: 2048 });
		expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
		expectContinues(prompted, compaction);
		expect(compaction?.thinking).toEqual(prompted?.thinking);
	}, 60_000);

	// A run on claude-haiku-5-5, which takes per-message effort, thinks at `high`, and the next run thinks with
	// thinking off. Its reply makes the session compact on its own over a prefix whose effort control still holds
	// `high`: the compaction request must send thinking off, as the request before it did, not the effort that control
	// left in force.
	it("N6: an automatic native compaction after a run with thinking off sends thinking off", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-auto-compaction-off-");
		const haikuModelsYml = `${gatewayModelsYml()}      - {id: claude-haiku-5-5, name: Claude Haiku 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125}}\n`;
		await Bun.write(dir.join("models.yml"), haikuModelsYml);
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.setThinkingLevel(ThinkingLevel.Off);
				await session.prompt("next task");
				await session.waitForIdle();
			},
			{
				...budgetOnDemandCompaction,
				model: "claude-haiku-5-5",
				settings: {
					...budgetOnDemandCompaction.settings,
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.autoContinue": false,
					"compaction.thresholdTokens": 20_000,
					"contextPromotion.enabled": false,
				},
				reply: turn =>
					turn === 3
						? streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction")
						: answer(turn, { inputTokens: turn === 2 ? 24_000 : 10, cacheWriteTokens: 100 }),
			},
		);

		expect(requests).toHaveLength(3);
		const [, prompted, compaction] = requests;
		// Preconditions: the second run sends thinking off, and the third request is the compaction the session started
		// on its own.
		expect(prompted?.thinking).toEqual({ type: "disabled" });
		expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
		expect(compaction?.thinking).toEqual(prompted?.thinking);
	}, 60_000);

	// A collab guest applies the host's thinking level to the agent alone (`collab/guest.ts`): here the session's level
	// stays `low` while the main loop sends thinking off. A cap on a side turn then changes no thinking parameter, so the
	// cap check must allow it, and the capped side turn must read the main request's cached prompt.
	it("N6: the side-turn cap check reads the thinking settings the main loop sends", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-side-cap-");
		await Bun.write(dir.join("models.yml"), gatewayModelsWithSonnet45Yml());
		let capPreservesRequest: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.Low);
				session.agent.addBeforeModelCallHook(() => {
					session.agent.setThinkingLevel(toReasoningEffort(ThinkingLevel.Off));
					session.agent.setDisableReasoning(shouldDisableReasoning(ThinkingLevel.Off));
				});
				await session.prompt("task");
				// As the composer prediction does: the cap only where it leaves the request unchanged.
				capPreservesRequest = session.ephemeralMaxTokensPreservesRequest();
				await session.runEphemeralTurn({ promptText: "Predict.", maxTokens: capPreservesRequest ? 64 : undefined });
			},
			{ model: "claude-sonnet-4-5" },
		);

		expect(capPreservesRequest).toBe(true);
		expect(requests).toHaveLength(2);
		const [prompted, side] = requests;
		expectContinues(prompted, side);
		expect(side?.thinking).toEqual(prompted?.thinking);
	}, 60_000);
	// A reasoning-only reply that stops at the output limit with output tokens is dropped and retried with a hidden
	// length-stop reminder (`lengthStopRetryTemplate`). The retry request carries the reminder, and after a relaunch
	// the resumed process's first request must rebuild it in the same place and continue the last live request.
	it("N9: a relaunch after a length-stopped reply and its retry keeps the request prefix", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-length-stop-retry-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const retried = Promise.withResolvers<void>();
		const live = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await retried.promise;
				await session.waitForIdle();
			},
			{
				reply: turn => {
					if (turn === 1) {
						return streamedAnswer(
							turn,
							{ type: "thinking", thinking: "" },
							[
								{ type: "thinking_delta", thinking: "Planning the whole task." },
								{ type: "signature_delta", signature: "sig_length_stop" },
							],
							"max_tokens",
							{ cacheWriteTokens: 100 },
						);
					}
					retried.resolve();
					return answer(turn, { cacheWriteTokens: 100 });
				},
			},
		);

		expect(live.requests).toHaveLength(2);
		const [, retryRequest] = live.requests;
		expect(textOf(retryRequest?.messages)).toContain("output limit while still reasoning");

		const resumed = await runProcess(dir, live.sessionFile, async session => {
			await session.prompt("next task");
		});

		expect(resumed.requests).toHaveLength(1);
		expectContinues(retryRequest, resumed.requests[0]);
	}, 60_000);

	// The first request goes out and is stopped before any output arrives, then an instruction section (`AGENTS.md`)
	// changes before a second process resumes the session. The aborted reply must have recorded the first request's
	// prompt blocks, so the resumed process restores them as its system prompt and sends the changed file as R4's tail
	// notice instead of rewriting the system prompt.
	it("N10: a resume after a first request whose reply stopped with no output sends that request's system prompt", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-aborted-first-prompt-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const sent = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const live = await runProcess(
			dir,
			undefined,
			async session => {
				const run = session.prompt("task");
				await sent.promise;
				await session.abort();
				released.resolve();
				await run;
				expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "aborted", content: [] });
			},
			{
				agentsMd: "Build with make.",
				reply: turn => {
					sent.resolve();
					return heldOpen(answer(turn), released.promise);
				},
			},
		);

		const resumed = await runProcess(
			dir,
			live.sessionFile,
			async session => {
				await session.prompt("next task");
			},
			{ agentsMd: "Build with ninja." },
		);

		expect(live.requests).toHaveLength(1);
		expect(resumed.requests).toHaveLength(1);
		const [aborted] = live.requests;
		const [first] = resumed.requests;
		expectContinues({ ...aborted!, messages: [] }, first);
		expect(withoutCacheControl(first?.system)).toContain("Build with make.");
		expect(withoutCacheControl(first?.system)).not.toContain("Build with ninja.");
		const notices = instructionSectionNotices(first!);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Build with ninja.");
	}, 60_000);

	// After a sent request has stored its prompt, a later process tries another prompt and is stopped while an
	// extension's `before_provider_request` hook still holds its payload: the provider has built the request
	// (`onPayload`), but it never reaches the wire. The provider cached nothing for that unsent request, so its
	// stopped reply must leave the session's last stored prompt on the earlier sent one, and a process that resumes
	// under the earlier prompt's inputs must continue that earlier request's cached prompt.
	it("N10: a request stopped after onPayload and before fetch leaves the stored prompt on the earlier sent one", async () => {
		using dir = TempDir.createSync("@pi-prefix-causes-unsent-prompt-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const sent = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("first task");
			},
			{ agentsMd: "Build with make." },
		);

		const prepared = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const holdsPayload: ExtensionFactory = pi => {
			pi.on("before_provider_request", async () => {
				prepared.resolve();
				await released.promise;
			});
		};
		const aborted = await runProcess(
			dir,
			sent.sessionFile,
			async session => {
				const run = session.prompt("unsent task");
				await prepared.promise;
				const stopped = session.abort();
				released.resolve();
				await stopped;
				await run;
				expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "aborted", content: [] });
			},
			{ systemPrompt: "A different operator prompt that never reaches the provider.", extensions: [holdsPayload] },
		);

		const resumed = await runProcess(
			dir,
			aborted.sessionFile,
			async session => {
				await session.prompt("next task");
			},
			{ agentsMd: "Build with ninja." },
		);

		// Precondition: the stopped request never reached the gateway.
		expect(sent.requests).toHaveLength(1);
		expect(aborted.requests).toHaveLength(0);
		expect(resumed.requests).toHaveLength(1);
		const [earlier] = sent.requests;
		const [later] = resumed.requests;
		expectContinues(earlier, later);
		expect(copiesIn(later?.system, "Build with make.")).toBe(1);
		expect(copiesIn(later?.system, "Build with ninja.")).toBe(0);
		const notices = instructionSectionNotices(later!);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Build with ninja.");
	}, 60_000);

	// Plan-yolo turns `write` on for its plan file when a prompt arms it. On a model that binds signed thinking to its
	// prompt, with a reply in the transcript, the base prompt keeps the tools it listed and `write` goes out as a tool all
	// the same, so a tool-roster notice after the transcript tells the model of it. The extension's system prompt carries
	// that base and lists what the base lists: its request carries the same notice, and the tools and system prompt bytes
	// of the request without the extension's prompt, with the extension's block after them.
	it("a before_agent_start system prompt that carries a bound base keeps the tool-roster notice of the plan-yolo tools the base does not list", async () => {
		const NOTICE = "Tool availability changed. Now available: write.";
		/**
		 * The one request of a prompt that arms plan-yolo on a resumed session whose transcript holds a reply, with
		 * `write` registered and off. The session starts on `from` and, where that is another model, switches to Opus
		 * 5.5 before the prompt. `handler` loads {@link appendsGuide}.
		 */
		async function planYoloRequest(from: string, handler: boolean) {
			using dir = TempDir.createSync("@pi-prefix-causes-plan-yolo-roster-");
			await Bun.write(
				dir.join("models.yml"),
				`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
			);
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
			const seedFile = seedManager.getSessionFile();
			if (!seedFile) throw new Error("Expected a persisted seed session");
			let sessionId = "";
			const { requests } = await runProcess(
				dir,
				seedFile,
				async session => {
					sessionId = session.sessionId;
					await session.setActiveToolsByName(["read", "bash"]);
					if (from !== "claude-opus-5-5") {
						const opus = session.modelRegistry.find("anthropic", "claude-opus-5-5");
						if (!opus) throw new Error("Expected claude-opus-5-5");
						await session.setModel(opus);
					}
					await session.prompt("Plan the change first.");
					await session.waitForIdle();
				},
				{
					model: from,
					toolNames: ["read", "bash", "write"],
					planYoloTarget: "claude-sonnet-4-6",
					settings: { "retry.enabled": false },
					replaceExtensions: !handler,
				},
			);
			expect(requests).toHaveLength(1);
			const [sent] = requests;
			const normalized = (value: unknown) =>
				JSON.parse(withoutCacheControl(value).replaceAll(dir.path(), "<dir>").replaceAll(sessionId, "<session>"));
			return {
				model: sent?.model,
				tools: normalized(sent?.tools) as { name: string }[],
				system: normalized(sent?.system) as unknown[],
				messages: normalized(sent?.messages) as unknown[],
			};
		}

		for (const from of ["claude-opus-5-5", "claude-sonnet-4-6"]) {
			const withHandler = await planYoloRequest(from, true);
			const withoutHandler = await planYoloRequest(from, false);
			const variant = `started on ${from}`;
			expect(withHandler.model, variant).toBe("claude-opus-5-5");
			expect(
				withHandler.tools.map(tool => tool.name),
				variant,
			).toContain("write");
			// The tools the system prompt lists under `# Tool Inventory`, one `- Label: \`name\`` line each.
			const inventory = /^# Tool Inventory\n((?:- .*\n?)*)/m.exec(textOf(withHandler.system))?.[1] ?? "";
			expect(
				[...inventory.matchAll(/`([^`]+)`/g)].map(match => match[1]),
				variant,
			).toEqual(["read", "bash"]);
			// After the transcript, among the prompt's messages: the cached prefix stays as it was.
			expect(copiesIn(withHandler.messages.slice(0, 2), NOTICE), variant).toBe(0);
			expect(copiesIn(withHandler.messages.slice(2), NOTICE), variant).toBe(1);
			expect(withHandler.tools, variant).toEqual(withoutHandler.tools);
			expect(withHandler.system, variant).toEqual([...withoutHandler.system, { type: "text", text: GUIDE }]);
			expect(withHandler.messages, variant).toEqual(withoutHandler.messages);
		}
	}, 120_000);
});

/** Where Kimi Code takes each API format's requests. */
const KIMI_ENDPOINTS = {
	anthropic: "https://api.kimi.com/coding/v1/messages",
	openai: "https://api.kimi.com/coding/v1/chat/completions",
} as const;

// `providers.kimiApiFormat` sends a Kimi Code model's requests in the API format it names, over the one its catalog row
// resolves, and each format's endpoint keeps a prompt cache of its own. A side turn after a main request must go out in
// that request's format and continue its tools and messages.
it("N6: a side turn on a Kimi Code model goes out in the main loop's API format", async () => {
	using dir = TempDir.createSync("@pi-prefix-causes-kimi-side-");
	const k3 = getBundledModel<"openai-completions">("kimi-code", "k3");
	// K3 in Anthropic's format by its catalog row; the setting below sends it in OpenAI's.
	const model: Model<"openai-completions"> = { ...k3, compat: { ...k3.compat, kimiApiFormat: "anthropic" } };
	const sent: { format: keyof typeof KIMI_ENDPOINTS; body: GatewayRequest }[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (request, init) => {
			const url = String(request instanceof Request ? request.url : request);
			const format =
				url === KIMI_ENDPOINTS.anthropic ? "anthropic" : url === KIMI_ENDPOINTS.openai ? "openai" : undefined;
			if (!format) throw new Error(`Unexpected request to ${url}`);
			sent.push({ format, body: JSON.parse(requestBodyText(init) ?? "{}") });
			return format === "anthropic" ? answer(sent.length) : completionsAnswer("openai-completions", sent.length);
		}),
	);
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("kimi-code", "kimi-test-key");
	try {
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
			settings: Settings.isolated({ "providers.kimiApiFormat": "openai" }),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("task");
			await runBtwTurn(session, {
				question: "What was the last answer?",
				conversationKey: "btw:kimi",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			});
		} finally {
			await session.dispose();
		}
	} finally {
		fetchSpy.mockRestore();
		authStorage.close();
	}

	expect(sent.map(request => request.format)).toEqual(["openai", "openai"]);
	const [prompted, side] = sent.map(request => request.body);
	expect(withoutCacheControl(side?.tools)).toBe(withoutCacheControl(prompted?.tools));
	expect(withoutCacheControl(side?.messages?.slice(0, prompted?.messages?.length))).toBe(
		withoutCacheControl(prompted?.messages),
	);
}, 60_000);

const PROBE = "probe_result";

async function withMaintenanceSession(
	settings: Record<string, unknown>,
	toolText: string,
	reply: (turn: number) => Response,
	run: (session: AgentSession, requests: MessagesRequest[]) => Promise<void>,
	options?: {
		seedPrompt?: string;
		nativeCompaction?: boolean;
		toolNames?: string[];
		extensions?: readonly ExtensionFactory[];
		rules?: readonly Rule[];
		sessionFile?: string;
		secretsYml?: string;
		beforeReopen?: (sessionFile: string) => Promise<void>;
		resume?: (session: AgentSession, requests: MessagesRequest[]) => Promise<void>;
	},
): Promise<void> {
	using dir = TempDir.createSync("@pi-prefix-maintenance-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const authStorage = createInMemoryAuthStorage();
	const { requests, restore } = mockGatewayFetch(reply);
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model || !isAnthropicMessagesModel(model))
			throw new Error("Expected the gateway's Anthropic claude-opus-5-5");
		if (options?.nativeCompaction) {
			// This test gateway serves the Bedrock Anthropic Messages route's on-demand compaction.
			model.compat = { ...model.compat, bedrockMessagesApi: true };
		}
		const tool: NonNullable<CreateAgentSessionOptions["customTools"]>[number] = {
			name: PROBE,
			label: PROBE,
			description: "Return the fixture's tool result",
			parameters: type({}),
			execute: async () => ({
				content: [{ type: "text" as const, text: toolText }],
				details: undefined,
				useless: true,
			}),
		};
		const openSession = (sessionManager: SessionManager) =>
			createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager,
				authStorage,
				modelRegistry,
				// A successful tail reply can trigger pruning only on a model without prefix-bound thinking.
				model:
					settings["compaction.dropUseless"] && model.thinking
						? { ...model, thinking: { ...model.thinking, prefixBinding: false } }
						: model,
				settings: Settings.isolated({
					"providers.cacheRetention": "long",
					"retry.enabled": false,
					"retry.usageAwareFallback": false,
					"todo.enabled": false,
					"compaction.dropUseless": false,
					"compaction.supersedeReads": false,
					...settings,
				}),
				toolNames: options?.toolNames ?? [PROBE],
				customTools: [tool],
				contextFiles: [],
				skills: [],
				extensions: options?.extensions ? [...options.extensions] : undefined,
				rules: options?.rules ? [...options.rules] : undefined,
			});
		if (options?.secretsYml !== undefined) {
			await fsPromises.mkdir(dir.join(".omp"), { recursive: true });
			await Bun.write(dir.join(".omp", "secrets.yml"), options.secretsYml);
		}
		let manager: SessionManager;
		if (options?.sessionFile) {
			const sessionsDir = dir.join("sessions");
			await fsPromises.mkdir(sessionsDir, { recursive: true });
			const copyPath = dir.join("sessions", "fixture.jsonl");
			await fsPromises.copyFile(options.sessionFile, copyPath);
			manager = await SessionManager.open(copyPath);
		} else {
			manager = SessionManager.create(dir.path(), dir.join("sessions"));
		}
		if (options?.seedPrompt !== undefined) {
			const { session } = await openSession(manager);
			try {
				await session.prompt(options.seedPrompt);
				await session.waitForIdle();
			} finally {
				await session.dispose();
			}
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session to reopen");
			manager = await SessionManager.open(sessionFile);
		}
		const { session } = await openSession(manager);
		try {
			await run(session, requests);
		} finally {
			await session.dispose();
		}
		if (options?.resume) {
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session to resume");
			await options.beforeReopen?.(sessionFile);
			const { session: resumed } = await openSession(await SessionManager.open(sessionFile));
			try {
				await options.resume(resumed, requests);
			} finally {
				await resumed.dispose();
			}
		}
	} finally {
		restore();
		authStorage.close();
	}
}

it("X10: after a mid-run handoff compaction, the run's next request carries the compacted context", async () => {
	const old = "ARCHIVED HISTORY";
	const kept = "CURRENT TASK";
	const handoff = "## Goal\nFinish the current task from the probe result.";
	await withMaintenanceSession(
		{
			"compaction.enabled": true,
			"compaction.methodOrder": ["handoff"],
			"compaction.asyncEnabled": false,
			"compaction.midTurnEnabled": true,
			"compaction.keepRecentTokens": 256,
			"compaction.thresholdTokens": 20_000,
			"contextPromotion.enabled": false,
		},
		"Probe result.",
		turn => {
			if (turn === 2) return toolCallAnswer(turn, PROBE, {}, { inputTokens: 24_000 });
			if (turn === 3) {
				return streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: handoff }],
					"end_turn",
				);
			}
			return answer(turn);
		},
		async (session, requests) => {
			await sendCard(session, kept);

			const branch = session.sessionManager.getBranch();
			const cuts = branch.filter(entry => entry.type === "compaction");
			expect(cuts).toHaveLength(1);
			const cut = cuts[0]!;
			expect(cut.tokensBefore).toBeGreaterThan(20_000);
			expect(cut.method).toBe("handoff");
			expect(cut.summary).toContain(handoff);
			const firstKept = session.sessionManager.getEntry(cut.firstKeptEntryId);
			if (firstKept?.type !== "message" || firstKept.message.role !== "assistant") {
				throw new Error("Expected the kept region to start at the earlier answer");
			}
			const keptStartText = textOf(firstKept.message.content).trim();
			expect(keptStartText).toBe("seen 1");

			expect(requests).toHaveLength(4);
			const [, before, side, next] = requests;
			expect(textOf(before.messages.map(message => message.content))).toContain(old);
			expect(toolResultOf(side, "toolu_2")).toBeDefined(); // Handoff happened after the tool ran.
			const nextText = textOf(next.messages.map(message => message.content));
			expect(nextText).toContain(handoff);
			expect(nextText).toContain(kept);
			expect(nextText).toContain(keptStartText);
			expect(nextText).not.toContain(old);
			expect(textOf(toolResultOf(next, "toolu_2"))).toContain("Probe result.");

			const tokenizer = session.agent.tokenizer;
			const wireTokens = (request: MessagesRequest) =>
				tokenizer.countTokens(textOf(request.system)) +
				(request.tools ?? []).reduce((sum, tool) => sum + wireToolTokens(tokenizer, tool), 0) +
				tokenizer.countTokens(textOf(request.messages.map(message => message.content)));
			// The projection counts message and tool framing differently from the wire estimate.
			expect(Math.abs(wireTokens(next) - cut.tokensAfter!)).toBeLessThan(512);
			expect(wireTokens(before) - wireTokens(next)).toBeGreaterThan(8000);
		},
		{ seedPrompt: `${old}\n${"Earlier work and results.\n".repeat(2400)}` },
	);
}, 60_000);

// A client's handoff (the RPC `handoff` command) generates its document while the session is idle, and a card that
// asks for a turn arrives meanwhile. The card's run must start from the conversation the handoff commits, as a prompt
// does: a run that starts before the commit copies the old history, keeps sending it after the commit until it ends,
// and the next process, which rebuilds the compacted conversation, writes all of it to the provider's cache again.
it("O14: a card that arrives while a handoff generates runs on the compacted context, and a resume continues it", async () => {
	const old = "ARCHIVED HISTORY";
	const card = "Push the forward merge.";
	const handoff = "## Goal\nPush the forward merge from the handed-off state.";
	const handoffSent = Promise.withResolvers<void>();
	const handoffReleased = Promise.withResolvers<void>();
	const handoffSettled = Promise.withResolvers<void>();
	await withMaintenanceSession(
		{
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.keepRecentTokens": 256,
			"contextPromotion.enabled": false,
		},
		"Probe result.",
		turn => {
			if (turn === 2) {
				handoffSent.resolve();
				return heldOpen(
					streamedAnswer(turn, { type: "text", text: "" }, [{ type: "text_delta", text: handoff }], "end_turn"),
					handoffReleased.promise,
				);
			}
			if (turn === 3) {
				// A run already under way when the document comes back gets its tool call once the handoff committed.
				handoffReleased.resolve();
				return heldOpen(toolCallAnswer(turn, PROBE, {}), handoffSettled.promise);
			}
			return answer(turn);
		},
		async (session, requests) => {
			// The card's send either starts its run at once or waits for the handoff to replace the history.
			const waitForContextReplacement = SessionMaintenance.prototype.waitForContextReplacement;
			const replacementSpy = vi
				.spyOn(SessionMaintenance.prototype, "waitForContextReplacement")
				.mockImplementation(function (this: SessionMaintenance) {
					const barrier = waitForContextReplacement.call(this);
					if (barrier) handoffReleased.resolve();
					return barrier;
				});
			try {
				const handedOff = session.handoff(undefined, { origin: "outside" });
				handedOff.then(
					() => handoffSettled.resolve(),
					() => handoffSettled.resolve(),
				);
				await handoffSent.promise;
				const cardRun = sendCard(session, card);
				await handedOff;
				await cardRun;
			} finally {
				replacementSpy.mockRestore();
			}

			const cuts = session.sessionManager.getBranch().filter(entry => entry.type === "compaction");
			expect(cuts).toHaveLength(1);
			expect(cuts[0]?.method).toBe("handoff");
			expect(requests).toHaveLength(4);
			const [, , first, next] = requests;
			expectContinues(first, next);
		},
		{
			seedPrompt: `${old}\n${"Earlier work and results.\n".repeat(2400)}`,
			resume: async (resumed, requests) => {
				await resumed.prompt("Go on with the task.");
				await resumed.waitForIdle();
				expect(requests).toHaveLength(5);
				// The next process rebuilds the compacted conversation: it reads the card run's last request from the cache
				// only if that request sent the compaction the session recorded.
				const [, , , last, resumedFirst] = requests;
				expectContinues(last, resumedFirst);
				const lastText = textOf(last?.messages.map(message => message.content));
				expect(lastText).toContain(handoff);
				expect(lastText).toContain(card);
				expect(lastText).not.toContain(old);
				expect(textOf(toolResultOf(last, "toolu_3"))).toContain("Probe result.");
			},
		},
	);
}, 60_000);

async function runPruneCase(
	refusals: number,
	toolText: string,
	check: (before: Message[], after: Message[], requests: MessagesRequest[], session: AgentSession) => void,
): Promise<void> {
	await withMaintenanceSession(
		{
			"compaction.enabled": false,
			"compaction.dropUseless": true,
		},
		toolText,
		turn => (turn === 1 ? toolCallAnswer(turn, PROBE, {}) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			const streamFn = session.agent.streamFn;
			let refused = 0;
			const providerContexts: Message[][] = [];
			session.agent.streamFn = (model, context, options) => {
				if (refused < refusals) {
					refused++;
					const stream = new AssistantMessageEventStream();
					stream.push({
						type: "error",
						reason: "error",
						error: {
							role: "assistant",
							content: [],
							api: model.api,
							provider: model.provider,
							model: model.id,
							stopReason: "error",
							errorStatus: 429,
							errorMessage: "Rate limited",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							timestamp: Date.now(),
						},
					});
					stream.end();
					return stream;
				}
				providerContexts.push(structuredClone(context.messages));
				return streamFn(model, context, options);
			};
			for (let i = 0; i < refusals; i++) {
				await session.prompt(`Refused prompt ${i + 1}`);
				await session.waitForIdle();
			}
			await session.prompt("Run the probe");
			await session.waitForIdle();
			expect(
				session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom" && entry.customType === "tool_result_prune"),
			).toHaveLength(1);
			await session.prompt("Continue after the prune");
			await session.waitForIdle();
			expect(requests).toHaveLength(3);
			check(providerContexts[1]!, providerContexts[2]!, requests, session);
		},
	);
}

it("X10: a prune rebuild keeps the empty error turns the live context carried", async () => {
	await runPruneCase(2, "A consumed result.\n".repeat(50), (before, after, requests) => {
		const beforeResult = before.findIndex(message => message.role === "toolResult");
		const afterResult = after.findIndex(message => message.role === "toolResult");
		expect(beforeResult).toBeGreaterThan(0);
		expect(afterResult).toBeGreaterThan(0);
		const prefix = before.slice(0, beforeResult);
		expect(
			prefix.filter(
				message => message.role === "assistant" && message.errorStatus === 429 && isEmptyErrorTurn(message),
			),
		).toHaveLength(2);
		const requestContent = (messages: Message[]) => messages.map(({ role, content }) => ({ role, content }));
		expect(requestContent(after.slice(0, afterResult))).toEqual(requestContent(prefix));
		const prefixRequest = (request: MessagesRequest): MessagesRequest => {
			const target = toolResultOf(request, "toolu_1");
			const end = request.messages.findIndex(
				message => Array.isArray(message.content) && message.content.includes(target),
			);
			expect(end).toBeGreaterThan(0);
			return { ...request, messages: request.messages.slice(0, end) };
		};
		expectContinues(prefixRequest(requests[1]!), prefixRequest(requests[2]!));
	});
}, 60_000);

it("X10: a prune that saves more than its write still replaces its results", async () => {
	const large = "Large consumed probe result.\n".repeat(1000);
	await runPruneCase(0, large, (_before, _after, requests, session) => {
		const before = textOf(toolResultOf(requests[1], "toolu_1"));
		const after = textOf(toolResultOf(requests[2], "toolu_1"));
		const tokenizer = session.agent.tokenizer;
		// The fixture's next request reports 100 cache-write tokens. Even at 20 reads per write
		// (one-hour caching), one read of the saved result outweighs that write.
		expect(tokenizer.countTokens(before) - tokenizer.countTokens(after)).toBeGreaterThan(2000);
		expect(before.trimStart().startsWith("Large consumed probe result.")).toBe(true);
		expect(after.trim()).toBe(USELESS_NOTICE);
	});
}, 60_000);

function emptyRateLimit(): Response {
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "Rate limited before sending output" } },
		{ status: 429, headers: { "x-should-retry": "false", "retry-after-ms": "1" } },
	);
}

async function runWarmResumeCase(prune: boolean): Promise<void> {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "compaction.dropUseless": prune },
		"Large consumed probe result.\n".repeat(1000),
		turn => {
			if (turn <= 2) return emptyRateLimit();
			if (turn === 4) return toolCallAnswer(turn, PROBE, {});
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, requests) => {
			let empty429s = 0;
			const unsubscribe = session.subscribe(event => {
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.errorStatus === 429 &&
					event.message.content.length === 0 &&
					isEmptyErrorTurn(event.message)
				) {
					empty429s++;
				}
			});
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Refused prompt one");
			await session.prompt("Refused prompt two");
			unsubscribe();
			expect(empty429s).toBe(2);
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("Run the probe at low effort");
			await session.waitForIdle();
			const branch = session.sessionManager.getBranch();
			expect(
				branch.filter(entry => entry.type === "custom" && entry.customType === "tool_result_prune"),
			).toHaveLength(prune ? 1 : 0);
			expect(branch.some(entry => entry.type === "compaction")).toBe(false);
			await session.prompt("Continue in the same process");
			expect(requests).toHaveLength(6);
			const latest = requests[5]!;
			expect(textOf(toolResultOf(latest, "toolu_4")).trim()).toBe(
				prune ? USELESS_NOTICE : textOf(toolResultOf(requests[4], "toolu_4")).trim(),
			);
			expect(latest.messages).toContainEqual(
				expect.objectContaining({ role: "system", output_config: { effort: "low" } }),
			);
			// The only assistant messages on the wire are two real replies and the tool call.
			expect(latest.messages.filter(message => message.role === "assistant")).toHaveLength(3);
		},
		{
			resume: async (session, requests) => {
				expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
				const before = requests.at(-1)!;
				await session.prompt("Continue in the resumed process");
				expect(requests).toHaveLength(7);
				const after = requests[6]!;
				expectContinues(before, after);
				// Compare all other captured wire fields exactly, not just the sections that the cache reads.
				expect({ ...after, messages: [] }).toEqual({ ...before, messages: [] });
			},
		},
	);
}

// A warm resume after a committed prune must replay the effort change at its recorded index after two empty 429 turns.
it("Row A: a warm resume after empty 429s and a prune continues the provider prefix", async () => {
	await runWarmResumeCase(true);
}, 60_000);

// A warm resume without a prune must also replay the effort change at its recorded index after two empty 429 turns.
it("Row B: a warm resume after empty 429s without a prune continues the provider prefix", async () => {
	await runWarmResumeCase(false);
}, 60_000);

it("Row older record: a warm resume moves the legacy effort control once and then keeps it", async () => {
	const lowControl = { role: "system", output_config: { effort: "low" } };
	const expectLowBefore = (request: MessagesRequest, prompt: string) => {
		expect(request.messages.filter(message => message.role === "system")).toEqual([
			expect.objectContaining(lowControl),
		]);
		expect(request.messages.at(-2)).toMatchObject(lowControl);
		expect(textOf(request.messages.at(-1)?.content)).toContain(prompt);
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Unused tool result",
		turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Refused prompt");
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("Answer at low effort");
			expect(requests).toHaveLength(3);
			expectLowBefore(requests[2]!, "Answer at low effort");

			// Write the index an older provider used, including the unpersisted error.
			const stored = session.sessionManager.getBranch().findLast(entry => entry.type === "message");
			if (stored?.message.role !== "assistant" || !stored.message.requestControls) {
				throw new Error("Expected a stored assistant control record");
			}
			const messageIndex = session.agent.state.messages.length - 1;
			expect(messageIndex).toBe(5);
			stored.message.requestControls = { ...stored.message.requestControls, messageIndex };
			await session.sessionManager.rewriteEntries();
		},
		{
			resume: async (session, requests) => {
				expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
				expect(session.agent.state.messages).toHaveLength(5);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					requestControls: { messageIndex: 5, effort: { topLevel: "high", tail: "low" } },
				});
				await session.prompt("Continue after the warm resume");
				expect(requests).toHaveLength(4);
				const resumed = requests[3]!;
				expectLowBefore(resumed, "Continue after the warm resume");
				expect(continuesCachedPrompt(requests[2]!, resumed)).toBe(false);

				await session.prompt("Continue again");
				expect(requests).toHaveLength(5);
				expectContinues(resumed, requests[4]);
				expect(requests[4]!.messages.filter(message => message.role === "system")).toEqual([
					expect.objectContaining(lowControl),
				]);
			},
		},
	);
}, 60_000);

async function promptWithEmptyRateLimit(session: AgentSession): Promise<void> {
	await session.prompt("Refused prompt");
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		role: "assistant",
		content: [],
		errorStatus: 429,
		stopReason: "error",
	});
}

async function runSideEffortCase(side: "native compaction" | "handoff" | "/btw"): Promise<void> {
	const nativeCompaction = side === "native compaction";
	await withMaintenanceSession(
		{
			"compaction.enabled": false,
			"compaction.methodOrder": ["remote"],
			"compaction.keepRecentTokens": 1,
		},
		"Probe result.",
		turn => {
			if (turn === 1) return emptyRateLimit();
			if (nativeCompaction && turn === 5) {
				return streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction");
			}
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, requests) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await promptWithEmptyRateLimit(session);
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("Answer at low effort");
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				requestControls: { effort: { topLevel: "high", tail: "low" } },
			});
			await session.prompt("Continue in the same process");
			expect(requests).toHaveLength(4);
			const live = requests[3]!;
			const lowControl = { role: "system", output_config: { effort: "low" } };
			expect(live.messages[3]).toMatchObject(lowControl);

			switch (side) {
				case "native compaction":
					await session.compact(undefined, { suppressContinuation: true });
					break;
				case "handoff":
					await session.handoff();
					break;
				case "/btw":
					await runBtwTurn(session, {
						question: "What was the last answer?",
						conversationKey: "btw:effort",
						onTextDelta: () => {},
						signal: new AbortController().signal,
					});
					break;
			}
			expect(requests).toHaveLength(5);
			const request = requests[4]!;
			if (nativeCompaction) {
				expect(request).toMatchObject({ compaction: { type: "summarize" } });
				expect(textOf(request.messages.map(message => message.content))).toContain("seen 3");
			}

			// 98757faa replays the same message sequence, including a single low control before its user turn.
			expect(request.messages.filter(message => message.role === "system")).toEqual([live.messages[3]]);
			const common = nativeCompaction ? live.messages.slice(0, -1) : live.messages;
			expect(withoutCacheControl(request.messages.slice(0, common.length))).toBe(withoutCacheControl(common));
		},
		{ nativeCompaction },
	);
}

// Native compaction must retain the low-effort control in the summarized prefix after a terminal 429.
it("Row C: native compaction replays the effort change after an empty 429", async () => {
	await runSideEffortCase("native compaction");
}, 60_000);

// The handoff must replay the low-effort control in the live prefix, not in its appended turn.
it("Row D: handoff replays the effort change after an empty 429", async () => {
	await runSideEffortCase("handoff");
}, 60_000);

// /btw must replay the low-effort control in the live prefix, not in the side question.
it("Row E: /btw replays the effort change after an empty 429", async () => {
	await runSideEffortCase("/btw");
}, 60_000);

it("Row F: an effort change after an empty 429 keeps the failed request's top-level effort", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
		async (session, requests) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await promptWithEmptyRateLimit(session);
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("Answer at low effort");

			expect(requests).toHaveLength(2);
			const [failed, next] = requests;
			expect(failed).toHaveProperty("output_config.effort", "high");
			expect(next).toHaveProperty("output_config.effort", "high");
			expect(next.messages.map(message => message.role)).toEqual(["user", "system", "user"]);
			const lowControl = { role: "system", content: [], output_config: { effort: "low" } };
			expect(next.messages[1]).toEqual(lowControl);
			expect(textOf(next.messages[0].content)).toContain("Refused prompt");
			expect(textOf(next.messages[2].content)).toContain("Answer at low effort");
		},
	);
}, 60_000);

it("Row G: a tool change after an empty 429 keeps the failed request's tool declaration", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
		async (session, requests) => {
			await promptWithEmptyRateLimit(session);
			await session.setActiveToolsByName([PROBE]);
			await session.prompt("Answer without read");

			expect(requests).toHaveLength(2);
			const [failed, next] = requests;
			expect(failed.tools?.map(tool => tool.name).sort()).toEqual([PROBE, "read"]);
			expect(next.tools).toEqual(failed.tools);
			expect(next.messages.map(message => message.role)).toEqual(["user", "user", "user", "system"]);
			expect(next.messages[3]).toEqual({
				role: "system",
				content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "read" } }],
			});
		},
		{ toolNames: [PROBE, "read"] },
	);
}, 60_000);

/** The gateway's second model, the primary's retry fallback. */
const FALLBACK = "claude-opus-5";

/** The gateway's `models.yml` with {@link FALLBACK} served beside claude-opus-5-5. */
function gatewayModelsWithFallbackYml(): string {
	return `${gatewayModelsYml()}      - {id: ${FALLBACK}, name: Claude Opus 5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25}}\n`;
}

function overloaded(): Response {
	return Response.json(
		{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
		{ status: 529, headers: { "x-should-retry": "false" } },
	);
}

/**
 * Runs a session on claude-opus-5-5 whose first request the gateway refuses as overloaded, so the turn hops to
 * {@link FALLBACK}; then `duringHop`, while the requests go to the fallback, and a prompt. Expects the two requests
 * after the first on the fallback, and the prompt's request to continue the hop's.
 */
async function expectHopKeepsPrompt(
	duringHop: (session: AgentSession, fallback: Model) => Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync("@pi-prefix-causes-hop-");
	await Bun.write(dir.join("models.yml"), gatewayModelsWithFallbackYml());
	const { requests, restore } = mockGatewayFetch(turn =>
		turn === 1 ? overloaded() : answer(turn, { cacheWriteTokens: 100 }),
	);
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const primary = modelRegistry.find("anthropic", "claude-opus-5-5");
		const fallback = modelRegistry.find("anthropic", FALLBACK);
		if (!primary || !fallback) throw new Error("Expected the gateway's claude-opus-5-5 and its fallback");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"providers.cacheRetention": "long",
				"retry.baseDelayMs": 1,
				"retry.usageAwareFallback": false,
				"retry.fallbackChains": { "anthropic/claude-opus-5-5": [`anthropic/${FALLBACK}`] },
			}),
			model: primary,
			toolNames: ["read", "bash"],
			contextFiles: [],
			skills: [],
		});
		try {
			// The primary is overloaded: the turn hops to the fallback, whose request keeps the primary's prompt.
			await session.prompt("task");
			expect(session.model?.id).toBe(FALLBACK);
			await duringHop(session, fallback);
			await session.prompt("next");
		} finally {
			await session.dispose();
		}

		expect(requests).toMatchObject([{ model: "claude-opus-5-5" }, { model: FALLBACK }, { model: FALLBACK }]);
		const [, hopped, next] = requests;
		expectContinues(hopped, next);
	} finally {
		restore();
		authStorage.close();
	}
}

it("O5: a switch to the model the session already runs on after a retry-fallback hop keeps the system prompt", async () => {
	// A deliberate switch to the model the requests already go to, as a plugin's fallback logic or `/model` makes.
	await expectHopKeepsPrompt(async (session, fallback) => {
		await session.setModel(fallback);
	});
}, 60_000);

it("O5: a rebuild during a retry-fallback hop keeps the Model line", async () => {
	// A forced skills refresh rebuilds the base prompt while the requests stay on the fallback.
	await expectHopKeepsPrompt(async session => {
		await session.refreshSkills();
	});
}, 60_000);

it("O5: a rebuild still in flight when a retry-fallback hop switches the model keeps the primary's Model line, not the fallback's", async () => {
	using dir = TempDir.createSync("@pi-prefix-causes-hop-");
	await Bun.write(dir.join("models.yml"), gatewayModelsWithFallbackYml());
	const { requests, restore } = mockGatewayFetch(turn =>
		turn === 1 ? overloaded() : answer(turn, { cacheWriteTokens: 100 }),
	);
	// The test's rebuild waits in its rule discovery until the hop has switched the model, so it renders after the switch
	// and ahead of the hop's own prompt sync in the tool-registry queue.
	const loadCapability = capabilities.loadCapability;
	const waiting = Promise.withResolvers<void>();
	const switched = Promise.withResolvers<void>();
	let armed = false;
	const discovery = vi.spyOn(capabilities, "loadCapability").mockImplementation(async (id, options) => {
		if (id === "rules" && armed) {
			armed = false;
			waiting.resolve();
			await switched.promise;
		}
		return await loadCapability(id, options);
	});
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const primary = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!primary) throw new Error("Expected the gateway's claude-opus-5-5");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"providers.cacheRetention": "long",
				"retry.baseDelayMs": 1,
				"retry.usageAwareFallback": false,
				"retry.fallbackChains": { "anthropic/claude-opus-5-5": [`anthropic/${FALLBACK}`] },
			}),
			model: primary,
			toolNames: ["read", "bash"],
			contextFiles: [],
			skills: [],
		});
		try {
			session.subscribe(event => {
				if (event.type === "model_changed" && session.model?.id === FALLBACK) switched.resolve();
			});
			armed = true;
			const rebuild = session.refreshBaseSystemPrompt();
			await waiting.promise;
			// The primary is overloaded: the turn hops to the fallback while the rebuild is still in flight.
			await session.prompt("task");
			await rebuild;
		} finally {
			await session.dispose();
		}

		expect(requests.map(request => request.model)).toEqual(["claude-opus-5-5", FALLBACK]);
		const modelLines = requests.map(request => /- Model: (\S+)/.exec(textOf(request.system))?.[1]);
		expect(modelLines).toEqual(["anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5"]);
	} finally {
		discovery.mockRestore();
		restore();
		authStorage.close();
	}
}, 60_000);

it("O5: a prompt rendered for the primary and committed after a retry-fallback hop across the append-only layout is rebuilt for the fallback, not sent with the primary's Model line", async () => {
	using dir = TempDir.createSync("@pi-prefix-causes-hop-");
	await Bun.write(dir.join("models.yml"), appendOnlyGatewayModelsYml());
	const requests: (GatewayRequest & { model?: string })[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = String(input);
			if (url !== `${GATEWAY}/v1/messages` && url !== `${RESPONSES_GATEWAY_BASE_URL}/responses`) {
				throw new Error(`Unexpected request to ${url}`);
			}
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return requests.length === 1 ? overloaded() : responsesTextAnswer(requests.length, `seen ${requests.length}`);
		}),
	);
	// A tool-set rebuild waits in its system-prompt file discovery, after its render read the primary's Model line,
	// until the hop has switched the model: it commits that render after the switch, ahead of the hop's prompt sync.
	const loadCapability = capabilities.loadCapability;
	const waiting = Promise.withResolvers<void>();
	const switched = Promise.withResolvers<void>();
	let armed = false;
	const discovery = vi.spyOn(capabilities, "loadCapability").mockImplementation(async (id, options) => {
		if (id === "system-prompt" && armed) {
			armed = false;
			waiting.resolve();
			await switched.promise;
		}
		return await loadCapability(id, options);
	});
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const primary = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!primary) throw new Error("Expected the gateway's claude-opus-5-5");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"providers.cacheRetention": "long",
				"retry.baseDelayMs": 1,
				"retry.usageAwareFallback": false,
				"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["openai/gpt-6.2-sol"] },
			}),
			model: primary,
			toolNames: ["read", "bash"],
			contextFiles: [],
			skills: [],
		});
		try {
			session.subscribe(event => {
				if (event.type === "model_changed" && session.model?.id === "gpt-6.2-sol") switched.resolve();
			});
			const lookup: AgentTool = {
				name: "lookup_record",
				label: "Look up record",
				description: "Find a record by its key.",
				parameters: type({ key: "string" }),
				execute: async () => ({ content: [{ type: "text", text: "lookup completed" }], details: undefined }),
			};
			armed = true;
			const rebuild = session.refreshRpcHostTools([lookup]);
			await waiting.promise;
			// The primary is overloaded: the turn hops to the append-only fallback while the rebuild is in flight.
			await session.prompt("task");
			await rebuild;
		} finally {
			await session.dispose();
		}

		const [first, hopped] = requests;
		expect([first?.model, hopped?.model]).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
		// The hop's request goes out in the append-only Responses layout, with no `instructions`: its leading developer
		// items carry the system prompt, which names the model the request goes to.
		expect(hopped?.instructions).toBeUndefined();
		const developerText = textOf(hopped?.input?.filter(item => item.role === "developer").map(item => item.content));
		expect([/- Model: (\S+)/.exec(textOf(first?.system))?.[1], /- Model: (\S+)/.exec(developerText)?.[1]]).toEqual([
			"anthropic/claude-opus-5-5",
			"openai/gpt-6.2-sol",
		]);
	} finally {
		discovery.mockRestore();
		fetchSpy.mockRestore();
		authStorage.close();
	}
}, 60_000);

// A resumed process withdraws the tool again before its first request, as an extension that withdrew it does at its
// start: the request must still declare it in the bytes the last request before the restart sent.
it("O4: a resume keeps the declaration of a withdrawn tool", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Answer with read");
			await session.setActiveToolsByName([PROBE]);
			await session.prompt("Answer without read");

			expect(requests).toHaveLength(2);
			const [first, withdrawn] = requests;
			expect(first.tools?.map(tool => tool.name).sort()).toEqual([PROBE, "read"]);
			expect(withdrawn.tools).toEqual(first.tools);
		},
		{
			toolNames: [PROBE, "read"],
			resume: async (session, requests) => {
				await session.setActiveToolsByName([PROBE]);
				await session.prompt("Continue in the resumed process");

				expect(requests).toHaveLength(3);
				expectContinues(requests[1], requests[2]);
				// The definitions are stored once, at the request that first sent them, not again at each request.
				const stored = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom" && entry.customType === "tool-definitions");
				expect(stored).toHaveLength(1);
			},
		},
	);
}, 60_000);

// A pass-through `context` handler that clones `event.messages` (as extensions that return new message arrays do)
// drops symbol-keyed properties. Restored failed turns must already be ordinary messages before the hook runs.
const passThroughContext: ExtensionFactory = pi => {
	pi.on("context", event => ({ messages: structuredClone(event.messages) }));
};

// The failed request at low effort stays in the live context, so the next request sends its low control before the
// failed prompt and a high one before its own. The rebuild leaves the empty error turn out: the resumed request must
// still send both controls where the live request sent them, including when a pass-through `context` hook runs.
it.each([
	["", undefined],
	[" with a pass-through context handler", [passThroughContext]],
] as const)(
	"O6: a warm resume after an empty 429 at another effort keeps the controls the live requests sent%s",
	async (_label, extensions) => {
		const controls = (request: MessagesRequest) =>
			request.messages.flatMap((message, index) => (message.role === "system" ? [{ index, message }] : []));
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				await promptWithEmptyRateLimit(session);
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort again");

				expect(requests).toHaveLength(3);
				const live = requests[2]!;
				const lowControl = { role: "system", content: [], output_config: { effort: "low" } };
				const highControl = { role: "system", content: [], output_config: { effort: "high" } };
				expect(controls(live)).toEqual([
					{ index: 2, message: lowControl },
					{ index: 4, message: highControl },
				]);
				expect(textOf(live.messages[3]?.content)).toContain("Refused prompt");
				expect(textOf(live.messages[5]?.content)).toContain("Answer at high effort again");
			},
			{
				extensions,
				resume: async (session, requests) => {
					expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
					const before = requests.at(-1)!;
					await session.prompt("Continue in the resumed process");

					expect(requests).toHaveLength(4);
					const after = requests[3]!;
					expectContinues(before, after);
					expect(controls(after)).toEqual(controls(before));
					expect({ ...after, messages: [] }).toEqual({ ...before, messages: [] });
				},
			},
		);
	},
	60_000,
);

/** The text the reply below streams before it fails. */
const PARTIAL_ANSWER = "Partial answer before the stream failed";

/** A streamed reply, the gateway's `turn`th, that sends {@link PARTIAL_ANSWER} and then fails as overloaded. */
function failsAfterPartialAnswer(turn: number): Response {
	const events = [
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
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
		{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// The first request declares the probe alone. The second also declares `read`, and its reply streams some text and
// fails, so only that failed request declared `read`. The process stops there, and the resumed process withdraws
// `read` again before its first request, as an extension that added it for one run does: the request must still
// declare `read` in the bytes the failed request sent it in, and send the failed turn where the live context held it.
it.each([
	["", undefined],
	[" with a pass-through context handler", [passThroughContext]],
] as const)(
	"N7: a warm resume keeps the declaration of a tool only a failed request declared%s",
	async (_label, extensions) => {
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				await session.setActiveToolsByName([PROBE]);
				await session.prompt("Answer with the probe");
				await session.setActiveToolsByName([PROBE, "read"]);
				await session.prompt("Prompt whose answer fails");
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					requestControls: { tools: { declared: [PROBE, "read"] } },
				});

				expect(requests).toHaveLength(2);
				const [first, failed] = requests;
				expect(first.tools?.map(tool => tool.name)).toEqual([PROBE]);
				expect(failed.tools?.map(tool => tool.name)).toEqual([PROBE, "read"]);
			},
			{
				toolNames: [PROBE, "read"],
				extensions,
				resume: async (session, requests) => {
					await session.setActiveToolsByName([PROBE]);
					await session.prompt("Continue in the resumed process");

					expect(requests).toHaveLength(3);
					expectContinues(requests[1], requests[2]);
				},
			},
		);
	},
	60_000,
);

/** The control by which a request makes `read` active again. */
const READ_ADDITION = {
	role: "system",
	content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "read" } }],
};

// The same with an empty 429 for the failed request: the rebuild leaves the empty turn out of its context, and no
// reply with output stored the definition of `read`. The failed request sent its own `tool_addition` last, and every
// later request, live or resumed, moves that control on to the next answer (the reply it followed is not sent), so
// the resumed request must continue the failed one up to that control.
it("N7: a resume after an empty 429 keeps the tools only that failed request declared", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 2 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.setActiveToolsByName([PROBE]);
			await session.prompt("Answer with the probe");
			await session.setActiveToolsByName([PROBE, "read"]);
			await promptWithEmptyRateLimit(session);

			expect(requests).toHaveLength(2);
			const failed = requests[1]!;
			expect(failed.tools?.map(tool => tool.name)).toEqual([PROBE, "read"]);
			expect(failed.messages.at(-1)).toEqual(READ_ADDITION);
		},
		{
			toolNames: [PROBE, "read"],
			resume: async (session, requests) => {
				await session.setActiveToolsByName([PROBE]);
				await session.prompt("Continue in the resumed process");

				expect(requests).toHaveLength(3);
				const [, failed, resumed] = requests;
				expectContinues({ ...failed!, messages: failed!.messages.slice(0, -1) }, resumed);
				expect(resumed!.messages.slice(-2)).toEqual([
					READ_ADDITION,
					{ role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "read" } }] },
				]);
			},
		},
	);
}, 60_000);

// The second reply streams some text and fails. The live context keeps that error turn, so the next request sends its
// text, and places the low effort control with the turn counted. The rebuild of a resumed process leaves the turn out
// of its context: its first request must still send the turn and the control where the live request sent them,
// including when a pass-through `context` hook runs.
it.each([
	["", undefined],
	[" with a pass-through context handler", [passThroughContext]],
] as const)(
	"N8: a warm resume after a non-empty error turn keeps the live requests' bytes%s",
	async (_label, extensions) => {
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort");
				await session.prompt("Prompt whose answer fails");
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					content: [{ type: "text", text: PARTIAL_ANSWER }],
				});
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Answer at low effort");

				expect(requests).toHaveLength(3);
				const live = requests[2]!;
				// Precondition: the live request sends the failed turn's text, then the low effort control and its prompt.
				expect(live.messages.map(message => message.role)).toEqual([
					"user",
					"assistant",
					"user",
					"assistant",
					"system",
					"user",
				]);
				expect(textOf(live.messages[3]?.content)).toContain(PARTIAL_ANSWER);
				const lowControl = { role: "system", content: [], output_config: { effort: "low" } };
				expect(live.messages[4]).toEqual(lowControl);
			},
			{
				extensions,
				resume: async (session, requests) => {
					expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
					const before = requests.at(-1)!;
					await session.prompt("Continue in the resumed process");

					expect(requests).toHaveLength(4);
					expectContinues(before, requests[3]);
				},
			},
		);
	},
	60_000,
);

// A display-only `excludeFromContext` row (`!!` bash run) after a failed reply with partial text is outside the
// conversation: on reopen + Retry it must not revive the failed partial reply, matching a live Retry.
it("N8: reopen and Retry after a partial error turn and an excludeFromContext row matches live Retry", async () => {
	const captureRetry = async (
		reopenBeforeRetry: boolean,
	): Promise<{ messages: MessagesRequest["messages"]; cwd: string }> => {
		let retried: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("Prompt whose answer fails");
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					content: [{ type: "text", text: PARTIAL_ANSWER }],
				});
				session.recordBashResult(
					"pwd",
					{
						output: "/tmp",
						exitCode: 0,
						cancelled: false,
						truncated: false,
						totalLines: 1,
						totalBytes: 4,
						outputLines: 1,
						outputBytes: 4,
					},
					{ excludeFromContext: true },
				);
				if (!reopenBeforeRetry) {
					expect(await session.retry()).toBe(true);
					await session.waitForIdle();
					expect(requests).toHaveLength(2);
					retried = requests[1];
				}
			},
			reopenBeforeRetry
				? {
						resume: async (session, requests) => {
							expect(await session.retry()).toBe(true);
							await session.waitForIdle();
							expect(requests).toHaveLength(2);
							retried = requests[1];
						},
					}
				: undefined,
		);
		if (!retried) throw new Error("Expected a retried request");
		return { messages: retried.messages, cwd };
	};

	const live = await captureRetry(false);
	const resumed = await captureRetry(true);
	const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(resumed)).toEqual(normalize(live));
	expect(textOf(resumed.messages)).not.toContain(PARTIAL_ANSWER);
}, 60_000);

// Two partial failures separated by a `triggerTurn: true` custom message: live Retry removes only the second failure
// and keeps the first. A reopened Retry must remove only the selected second failure too, keeping the first reply.
it("N8: reopen and Retry after a second failure behind a triggerTurn custom message keeps the first failed reply", async () => {
	const FIRST_PARTIAL = "First partial reply before custom turn";
	const SECOND_PARTIAL = "Second partial reply to retry";
	const failsWithText = (turn: number, text: string): Response => {
		const events = [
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
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 100,
					},
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
		];
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	const captureRetry = async (
		reopenBeforeRetry: boolean,
	): Promise<{ messages: MessagesRequest["messages"]; cwd: string }> => {
		let retried: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => {
				if (turn === 1) return failsWithText(turn, FIRST_PARTIAL);
				if (turn === 2) return failsWithText(turn, SECOND_PARTIAL);
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("First prompt whose answer fails");
				await session.sendCustomMessage(
					{
						customType: "trigger-note",
						content: "Custom message triggering a second turn.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeRetry) {
					expect(await session.retry()).toBe(true);
					await session.waitForIdle();
					expect(requests).toHaveLength(3);
					retried = requests[2];
				}
			},
			reopenBeforeRetry
				? {
						resume: async (session, requests) => {
							expect(await session.retry()).toBe(true);
							await session.waitForIdle();
							expect(requests).toHaveLength(3);
							retried = requests[2];
						},
					}
				: undefined,
		);
		if (!retried) throw new Error("Expected a retried request");
		return { messages: retried.messages, cwd };
	};

	const live = await captureRetry(false);
	const resumed = await captureRetry(true);
	const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(resumed)).toEqual(normalize(live));
	expect(textOf(resumed.messages)).toContain(FIRST_PARTIAL);
	expect(textOf(resumed.messages)).not.toContain(SECOND_PARTIAL);
}, 60_000);

// After a partial failure, a model-facing custom message with `triggerTurn: false`, and a Retry that succeeds:
// live Retry drops the partial reply while keeping the custom message. On reopen, the rebuild must read the durable
// retry-replaced record rather than treating the intervening custom message as a continuation that resurrects it.
it("N8: reopen after a Retry past a triggerTurn: false custom message does not resurrect the replaced partial reply", async () => {
	const NOTE = "Model-facing note appended without starting a turn.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				content: [{ type: "text", text: PARTIAL_ANSWER }],
			});
			await session.sendCustomMessage(
				{ customType: "non-turn-note", content: NOTE, display: false, attribution: "agent" },
				{ triggerTurn: false },
			);
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(NOTE);
			expect(textOf(requests[1]!.messages)).not.toContain(PARTIAL_ANSWER);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(NOTE);
				expect(textOf(after.messages)).not.toContain(PARTIAL_ANSWER);
			},
		},
	);
}, 60_000);

// `/context` renders a restored partial-error reply with its own sourceMessage (its own timestamp and assistant
// origin, rather than the preceding user prompt's timestamp and a `user -> assistant` origin).
it("N8: /context renders a restored partial-error reply with its own timestamp and origin", async () => {
	let userTimestamp = 0;
	let failedTimestamp = 0;
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async session => {
			await session.prompt("Prompt whose answer fails");
			const branch = session.sessionManager.getBranch();
			const userEntry = branch.find(entry => entry.type === "message" && entry.message.role === "user");
			const failedEntry = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (userEntry?.type !== "message" || failedEntry?.type !== "message") {
				throw new Error("Expected persisted user and failed assistant entries");
			}
			userTimestamp = userEntry.message.timestamp;
			failedTimestamp = userTimestamp + 5_000;
			failedEntry.message.timestamp = failedTimestamp;
			await session.sessionManager.rewriteEntries();
			await session.prompt("Next turn after failure");
		},
		{
			resume: async session => {
				const view = buildSessionContextView(session);
				const assistantCategory = view.categories.find(category => category.id === "assistant-messages");
				const restoredEntry = assistantCategory?.entries.find(entry => entry.text.includes(PARTIAL_ANSWER));
				expect(restoredEntry).toBeDefined();
				expect(restoredEntry?.timestamp).toBe(failedTimestamp);
				expect(restoredEntry?.timestamp).not.toBe(userTimestamp);
				expect(restoredEntry?.info).toBeUndefined();
			},
		},
	);
}, 60_000);

it("N8: reopened bare Resume keeps the first empty failure and replaces the one after a turn-starting custom message", async () => {
	const TRIGGER = "Custom message starting a turn at medium effort.";
	const NOTE = "Trailing note without a turn.";
	const captureResume = async (reopen: boolean) => {
		let resumed: MessagesRequest | undefined;
		let cwd = "";
		const resume = async (session: AgentSession, requests: MessagesRequest[]) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.resume();
			await session.waitForIdle();
			expect(requests).toHaveLength(4);
			resumed = requests[3];
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 || turn === 3 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Seed answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Prompt refused at low effort");
				session.setThinkingLevel(ThinkingLevel.Medium);
				await session.sendCustomMessage(
					{ customType: "trigger-note", content: TRIGGER, display: false, attribution: "agent" },
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				await session.sendCustomMessage(
					{ customType: "non-turn-note", content: NOTE, display: false, attribution: "agent" },
					{ triggerTurn: false },
				);
				expect(requests).toHaveLength(3);
				if (!reopen) await resume(session, requests);
			},
			reopen ? { resume } : undefined,
		);
		if (!resumed) throw new Error("Expected a bare Resume request");
		return { request: resumed, cwd };
	};

	const live = await captureResume(false);
	const reopened = await captureResume(true);
	const normalize = ({ request, cwd }: typeof live) => withoutCacheControl(request.messages).replaceAll(cwd, "<cwd>");
	expect(normalize(reopened)).toBe(normalize(live));
	expect(textOf(reopened.request.messages)).toContain(TRIGGER);
	expect(textOf(reopened.request.messages)).toContain(NOTE);
	const controls = JSON.stringify(reopened.request.messages.filter(message => message.role === "system"));
	expect(controls).toContain('"effort":"low"');
	expect(controls).not.toContain('"effort":"medium"');
}, 60_000);

// T7: a real markerless session file written by `c8c15548`'s own code (partial failure, `triggerTurn: false` note,
// live Retry that succeeded — no `retry-replaced-turn` marker and no `startedTurn` field): reopening it must keep
// the old behavior and not resurrect the replaced partial reply.
it("N8: reopening a real c8c15548 markerless file from a triggerTurn: false Retry does not resurrect the replaced partial reply", async () => {
	const fixture = path.join(import.meta.dir, "fixtures", "legacy-c8c15548-retry-after-custom-note.jsonl");
	const NOTE = "Legacy model-facing note appended without starting a turn.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Continue after reopening legacy T7 fixture");
			expect(requests).toHaveLength(1);
			const sent = requests[0]!;
			expect(textOf(sent.messages)).toContain(NOTE);
			expect(textOf(sent.messages)).toContain("seen 2");
			expect(textOf(sent.messages)).not.toContain(PARTIAL_ANSWER);
		},
		{ sessionFile: fixture, toolNames: ["read"] },
	);
}, 60_000);

// T8: a real markerless session file written by `c8c15548`'s own code (partial failure F1, `triggerTurn: false` note,
// live Retry that failed again as F2, then a user prompt U2 that succeeded): reopening it must send F2 and must NOT
// resurrect the replaced F1 past the intervening F2.
it("N8: reopening a real c8c15548 markerless file where Retry failed again does not resurrect the first replaced reply", async () => {
	const fixture = path.join(import.meta.dir, "fixtures", "legacy-c8c15548-retry-fails-again-after-custom-note.jsonl");
	const FIRST_PARTIAL = "First partial answer before legacy retry";
	const SECOND_PARTIAL = "Second partial answer from failed retry";
	const NOTE = "Legacy model-facing note appended without starting a turn.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Continue after reopening legacy T8 fixture");
			expect(requests).toHaveLength(1);
			const sent = requests[0]!;
			expect(textOf(sent.messages)).toContain(NOTE);
			expect(textOf(sent.messages)).toContain(SECOND_PARTIAL);
			expect(textOf(sent.messages)).not.toContain(FIRST_PARTIAL);
		},
		{ sessionFile: fixture, toolNames: ["read"] },
	);
}, 60_000);

// T13: an empty 429 at the tail, then bare Resume (live vs reopened) drops the empty 429 and sends the same request.
it("N8: reopen and bare Resume after an empty 429 at the tail matches live bare Resume", async () => {
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Seed answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Prompt refused at low effort");
				expect(requests).toHaveLength(2);
				if (!reopenBeforeResume) {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.resume();
					await session.waitForIdle();
					expect(requests).toHaveLength(3);
					resumedRequest = requests[2];
				}
			},
			reopenBeforeResume
				? {
						resume: async (session, requests) => {
							session.setThinkingLevel(ThinkingLevel.High);
							await session.resume();
							await session.waitForIdle();
							expect(requests).toHaveLength(3);
							resumedRequest = requests[2];
						},
					}
				: undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(JSON.stringify(reopened.request.messages)).not.toContain('"effort":"low"');
}, 60_000);

// T15: partial failure at the tail, then bare Resume: live `unansweredPrompt` stops at P and sends the continue
// directive while keeping P; reopened bare Resume must decide from the same conversation order, send the directive,
// and keep P.
it("N8: reopen and bare Resume after a partial failure at the tail matches live bare Resume", async () => {
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("Prompt whose answer fails partially");
				expect(requests).toHaveLength(1);
				if (!reopenBeforeResume) {
					await session.resume();
					await session.waitForIdle();
					expect(requests).toHaveLength(2);
					resumedRequest = requests[1];
				}
			},
			reopenBeforeResume
				? {
						resume: async (session, requests) => {
							await session.resume();
							await session.waitForIdle();
							expect(requests).toHaveLength(2);
							resumedRequest = requests[1];
						},
					}
				: undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(textOf(reopened.request.messages)).toContain(PARTIAL_ANSWER);
	expect(reopened.request.messages.length).toBeGreaterThan(2);
}, 60_000);

// T16: a prompt whose answer fails partially, a custom message stored with `startedTurn: true`, then an empty 429 at
// low effort, then bare Resume: live `unansweredPrompt` stops at the prompt, keeps the empty 429 (with its low control)
// and sends the continue directive. Reopened bare Resume must do the same.
it("N8: reopen and bare Resume after a partial failure, a startedTurn custom message, and an empty 429 keeps the 429 and sends the directive", async () => {
	const controls = (request: MessagesRequest) =>
		request.messages.flatMap((message, index) => (message.role === "system" ? [{ index, message }] : []));
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => {
				if (turn === 1) return failsAfterPartialAnswer(turn);
				if (turn === 2) return emptyRateLimit();
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Prompt with partial failure");
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.sendCustomMessage(
					{
						customType: "trigger-note",
						content: "Custom message triggering a turn at low effort.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeResume) {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.resume();
					await session.waitForIdle();
					expect(requests).toHaveLength(3);
					resumedRequest = requests[2];
				}
			},
			reopenBeforeResume
				? {
						resume: async (session, requests) => {
							session.setThinkingLevel(ThinkingLevel.High);
							await session.resume();
							await session.waitForIdle();
							expect(requests).toHaveLength(3);
							resumedRequest = requests[2];
						},
					}
				: undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(controls(reopened.request)).toEqual(controls(live.request));
	expect(textOf(reopened.request.messages)).toContain(PARTIAL_ANSWER);
	expect(JSON.stringify(controls(reopened.request))).toContain('"effort":"low"');
}, 60_000);

// A prompt, its partial failure, a custom message stored with `startedTurn: true`, then a thinking-only `length`
// cut-off turn, then bare Resume. Live, `unansweredPrompt` stops at the partial failure, so Resume sends the continue
// directive. A rebuild carries the failure on the prompt and keeps the cut-off turn: a reopened bare Resume must count
// the failure where the live context held it and send the same directive.
it("N8: reopen and bare Resume after a carried failure, a startedTurn custom message and a length cut-off sends the directive", async () => {
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		const resume = async (session: AgentSession, requests: MessagesRequest[]) => {
			await session.resume();
			await session.waitForIdle();
			expect(requests).toHaveLength(3);
			resumedRequest = requests[2];
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => {
				if (turn === 1) return failsAfterPartialAnswer(turn);
				if (turn === 2) {
					return streamedAnswer(
						turn,
						{ type: "thinking", thinking: "" },
						[
							{ type: "thinking_delta", thinking: "Planning a long answer" },
							{ type: "signature_delta", signature: "sig" },
						],
						"max_tokens",
					);
				}
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("Prompt with partial failure");
				await session.sendCustomMessage(
					{
						customType: "trigger-note",
						content: "Custom message triggering a turn that runs out of output.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeResume) await resume(session, requests);
			},
			reopenBeforeResume ? { resume } : undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(textOf(reopened.request.messages)).toContain(PARTIAL_ANSWER);
}, 60_000);

// T5: custom messages that start a turn via drained followUp or hidden next-turn triggerTurn during a failing
// stream must persist `startedTurn: true` so reopening keeps the preceding partial failure just as live did.
it.each([
	["drained followUp custom message", "followUp"],
	["hidden nextTurn triggerTurn custom message", "nextTurn"],
] as const)(
	"N8: keeps the preceding partial failure on reopen after a %s started a turn",
	async (_label, deliverAs) => {
		const CUSTOM_TEXT = `Queued ${deliverAs} custom message starting turn 2.`;
		let releaseFailure: (() => void) | undefined;
		const streamingStarted = Promise.withResolvers<void>();
		const heldPartialError = (turn: number): Response => {
			const encoder = new TextEncoder();
			const events = [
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
						usage: {
							input_tokens: 10,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 100,
						},
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
			];
			const errEvent = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						encoder.encode(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")),
					);
					streamingStarted.resolve();
					releaseFailure = () => {
						controller.enqueue(encoder.encode(`event: ${errEvent.type}\ndata: ${JSON.stringify(errEvent)}\n\n`));
						controller.close();
					};
				},
			});
			return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 1 ? heldPartialError(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				const firstPrompt = session.prompt("Prompt whose stream fails");
				await streamingStarted.promise;
				await session.sendCustomMessage(
					{ customType: "queued-custom-turn", content: CUSTOM_TEXT, display: false, attribution: "agent" },
					deliverAs === "followUp" ? { deliverAs: "followUp" } : { deliverAs: "nextTurn", triggerTurn: true },
				);
				releaseFailure?.();
				await firstPrompt;
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(requests[1]!.messages)).toContain(CUSTOM_TEXT);
			},
			{
				resume: async (session, requests) => {
					const before = requests[1]!;
					await session.prompt("Continue after reopen");
					expect(requests).toHaveLength(3);
					expectContinues(before, requests[2]!);
					expect(textOf(requests[2]!.messages)).toContain(PARTIAL_ANSWER);
				},
			},
		);
	},
	60_000,
);

// T2 with eval snapshot (V): an eval runtime snapshot between a partial failure and the next prompt reaches the
// model as runtime context without counting as a continuation boundary itself; once a real prompt follows, P goes
// back before V and U2.
it("N8: restores a partial failure before an intervening eval-state-context snapshot once a user prompt follows", async () => {
	const EVAL_SNAPSHOT = "Eval runtime state: python kernel active.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			await session.sendCustomMessage(
				{ customType: EVAL_STATE_CONTEXT_TYPE, content: EVAL_SNAPSHOT, display: false, attribution: "agent" },
				{ triggerTurn: false },
			);
			await session.prompt("Next user prompt after eval snapshot");
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(requests[1]!.messages)).toContain(EVAL_SNAPSHOT);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				expectContinues(before, requests[2]!);
				expect(textOf(requests[2]!.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(requests[2]!.messages)).toContain(EVAL_SNAPSHOT);
			},
		},
	);
}, 60_000);

// T19: moving the `/tree` branch to a node before a `retry-replaced-turn` marker brings the failed turn back when a
// real continuation follows on the sibling branch.
it("N8: /tree move to a node before a retry-replaced-turn marker brings the failed reply back when a prompt follows", async () => {
	const NOTE = "Note appended before Retry.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			await session.sendCustomMessage(
				{ customType: "non-turn-note", content: NOTE, display: false, attribution: "agent" },
				{ triggerTurn: false },
			);
			const preMarkerLeaf = session.sessionManager.getLeafId();
			if (!preMarkerLeaf) throw new Error("Expected leaf id before Retry");
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).not.toContain(PARTIAL_ANSWER);

			// Navigate to the node before the `retry-replaced-turn` marker; the sibling branch has no marker, so
			// sending a new user prompt restores the failed partial reply.
			const nav = await session.navigateTree(preMarkerLeaf, { summarize: false });
			expect(nav.cancelled).toBe(false);
			expect(
				session.sessionManager
					.getBranch()
					.some(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn"),
			).toBe(false);
			await session.prompt("Continue on the pre-Retry sibling branch");
			expect(requests).toHaveLength(3);
			expect(textOf(requests[2]!.messages)).toContain(PARTIAL_ANSWER);
		},
	);
}, 60_000);

// T1 with partial failure carrying tool calls and their paired synthetic tool results: aborting an open stream after
// a `tool_use` block persists an `aborted` assistant turn paired with its synthetic `toolResult`. Reopening restores
// both the aborted assistant turn and its paired tool result so the next request matches the live bytes.
it("N8: keeps the live requests' bytes on a warm resume after a partial failure with tool calls and paired results", async () => {
	const toolStreamed = Promise.withResolvers<void>();
	const openToolUseStream = (turn: number): Response => {
		const encoder = new TextEncoder();
		const events = [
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
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 100,
					},
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "content_block_start",
				index: 1,
				content_block: { type: "tool_use", id: "toolu_failed_1", name: PROBE, input: {} },
			},
			{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
			{ type: "content_block_stop", index: 1 },
		];
		const chunk = encoder.encode(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(chunk);
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? openToolUseStream(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			const unsub = session.subscribe(event => {
				if (
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "toolcall_end" &&
					event.assistantMessageEvent.toolCall.id === "toolu_failed_1"
				) {
					toolStreamed.resolve();
				}
			});
			const abortedPrompt = session.prompt("Call the probe and abort mid-stream");
			await toolStreamed.promise;
			await session.abort();
			await abortedPrompt;
			unsub();
			expect(
				session.agent.state.messages.some(
					message => message.role === "assistant" && message.stopReason === "aborted",
				),
			).toBe(true);
			expect(
				session.agent.state.messages.some(
					message => message.role === "toolResult" && message.toolCallId === "toolu_failed_1" && message.isError,
				),
			).toBe(true);
			await session.prompt("Next prompt after aborted tool-call turn");
			expect(requests).toHaveLength(2);
			const live = requests[1]!;
			expect(JSON.stringify(live.messages)).toContain("toolu_failed_1");
			expect(toolResultOf(live, "toolu_failed_1")).toBeDefined();
		},
		{
			resume: async (session, requests) => {
				// Precondition: the aborted assistant and its paired synthetic tool result stay out of agent state.
				expect(
					session.agent.state.messages.some(
						message => message.role === "toolResult" && message.toolCallId === "toolu_failed_1",
					),
				).toBe(false);
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(JSON.stringify(after.messages)).toContain("toolu_failed_1");
				expect(toolResultOf(after, "toolu_failed_1")).toBeDefined();
			},
		},
	);
}, 60_000);

// 6(a): `deobfuscateSessionContext` deobfuscates carried failed assistant replies on reopen so context hooks and
// `/context` see the deobfuscated text (matching regular replies) while outbound bytes remain masked identically to live.
it("N8: deobfuscates carried failed replies on reopen while keeping outbound masked request bytes identical to live", async () => {
	const SECRET = "plain-secret-token-9876543210";
	let capturedPlaceholder = "";
	const hookSawOnReopen: string[] = [];
	let isReopened = false;
	const inspectContext: ExtensionFactory = pi => {
		pi.on("context", event => {
			if (isReopened) hookSawOnReopen.push(JSON.stringify(event.messages));
			return { messages: event.messages };
		});
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false, "secrets.enabled": true },
		"Probe result.",
		turn => {
			if (turn === 1) {
				const events = [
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
							usage: {
								input_tokens: 10,
								output_tokens: 0,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 100,
							},
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: `Partial reply echoing ${capturedPlaceholder}` },
					},
					{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
				];
				const body = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
				return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
			}
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, requests) => {
			capturedPlaceholder = session.obfuscator?.obfuscate(SECRET) ?? "";
			expect(capturedPlaceholder).not.toBe("");
			expect(capturedPlaceholder).not.toContain(SECRET);
			await session.prompt(`Use secret ${SECRET} and fail`);
			await session.prompt("Next prompt after masked failure");
			expect(requests).toHaveLength(2);
			const liveWire = JSON.stringify(requests[1]!.messages);
			expect(liveWire).toContain(capturedPlaceholder);
			expect(liveWire).not.toContain(SECRET);
		},
		{
			secretsYml: `- type: plain\n  content: ${SECRET}\n`,
			extensions: [inspectContext],
			resume: async (session, requests) => {
				isReopened = true;
				const before = requests[1]!;
				await session.prompt("Continue after reopen with secrets");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				const reopenedWire = JSON.stringify(after.messages);
				expect(reopenedWire).toContain(capturedPlaceholder);
				expect(reopenedWire).not.toContain(SECRET);
				// Context hook received the deobfuscated restored partial reply, matching regular assistant turns.
				expect(hookSawOnReopen.join("\n")).toContain(`Partial reply echoing ${SECRET}`);
			},
		},
	);
}, 60_000);

// T5b (a): an idle agent-attributed custom prompt (`promptCustomMessage` -> `#promptWithMessage`) is a run input
// and persists `startedTurn: true` at the single `#persistMessageEnd` point so reopen keeps the preceding partial reply.
it("N8: keeps the preceding partial failure on reopen after an idle agent-attributed promptCustomMessage started a turn", async () => {
	const CUSTOM_PROMPT = "Idle agent-attributed custom prompt continuing after failure.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			await session.promptCustomMessage({
				customType: "goal-continuation",
				content: CUSTOM_PROMPT,
				display: false,
				attribution: "agent",
			});
			expect(requests).toHaveLength(2);
			const live = requests[1]!;
			expect(textOf(live.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(live.messages)).toContain(CUSTOM_PROMPT);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain(CUSTOM_PROMPT);
			},
		},
	);
}, 60_000);

// T5b (b): a direct `agent.steer({ role: "custom", ... })` delivered into a run after a failure persists
// `startedTurn: true` at the single `#persistMessageEnd` point so reopen keeps the preceding partial reply.
it("N8: keeps the preceding partial failure on reopen after a direct custom steer was delivered", async () => {
	const STEER_TEXT = "Direct custom steer delivered after a failure.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			session.agent.steer({
				role: "custom",
				customType: "direct-custom-steer",
				content: STEER_TEXT,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
			await session.agent.continue();
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			const live = requests[1]!;
			expect(textOf(live.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(live.messages)).toContain(STEER_TEXT);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain(STEER_TEXT);
			},
		},
	);
}, 60_000);

// T20: a live Retry writes a `retry-replaced-turn` marker; if that Retry's own attempt fails without storing an
// assistant entry (e.g. a content-less context overflow rejection), reopening and calling Retry reads the same
// expanded active order as bare Resume, so it does not re-select the already-replaced turn or write a second marker.
it("N8: reopen and Retry after a live Retry whose own attempt failed with an unpersisted overflow does not re-select the replaced reply or write a second marker", async () => {
	const contentlessOverflow = () =>
		Response.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "prompt is too long: 1000001 tokens > 1000000 maximum",
				},
			},
			{ status: 400 },
		);
	const countMarkers = (session: AgentSession) =>
		session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn").length;
	let markersAfterLiveRetry = 0;
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => {
			if (turn === 1) return failsAfterPartialAnswer(turn);
			if (turn === 2) return contentlessOverflow();
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			markersAfterLiveRetry = countMarkers(session);
			expect(markersAfterLiveRetry).toBe(1);
			// Precondition: the content-less overflow was not persisted; only Turn 1's partial reply is on disk.
			const assistantEntries = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message" && entry.message.role === "assistant");
			expect(assistantEntries).toHaveLength(1);
		},
		{
			resume: async (session, requests) => {
				expect(countMarkers(session)).toBe(markersAfterLiveRetry);
				// Reopened Retry sees no un-replaced failed turn in the expanded active history.
				expect(await session.retry()).toBe(false);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				expect(countMarkers(session)).toBe(markersAfterLiveRetry);
			},
		},
	);
}, 60_000);

function messageStart(turn: number) {
	return {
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
	};
}

function eventStream(events: { type: string; [key: string]: unknown }[]): Response {
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A reply with a text block and one finished `tool_use` block, left open so that only an abort ends it. */
function openToolUseStream(turn: number, toolName: string, toolCallId: string, text: string): Response {
	const events = [
		messageStart(turn),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{
			type: "content_block_start",
			index: 1,
			content_block: { type: "tool_use", id: toolCallId, name: toolName, input: {} },
		},
		{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
		{ type: "content_block_stop", index: 1 },
	];
	const chunk = new TextEncoder().encode(
		events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
	);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(chunk);
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// T23: a tool batch whose results all failed, then a failed turn with tool calls of its own (aborted, with its
// synthetic result). A live Retry sees that turn at the tail and asks the model again; a reopened Retry must decide
// the tool replay from the same order, with the carried turn in place, and not run the failed batch again.
it("N8: reopen and Retry after a failed tool batch and a failed turn with tool calls chooses what a live Retry chooses", async () => {
	const capture = async (
		reopenBeforeRetry: boolean,
	): Promise<{ messages: MessagesRequest["messages"]; cwd: string; toolRuns: number; markers: number }> => {
		let retried: MessagesRequest | undefined;
		let cwd = "";
		let toolRuns = 0;
		let markers = 0;
		const toolStreamed = Promise.withResolvers<void>();
		const retryOnce = async (session: AgentSession, requests: MessagesRequest[]) => {
			const unsub = session.subscribe(event => {
				if (event.type === "tool_execution_start") toolRuns++;
			});
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			unsub();
			markers = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn").length;
			retried = requests.at(-1);
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"unused",
			turn => {
				if (turn === 1) {
					return streamedAnswer(
						turn,
						{ type: "tool_use", id: "toolu_read_1", name: "read", input: {} },
						[{ type: "input_json_delta", partial_json: JSON.stringify({ path: "missing-file.txt" }) }],
						"tool_use",
					);
				}
				if (turn === 2) return openToolUseStream(turn, "read", "toolu_failed_2", PARTIAL_ANSWER);
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				const unsub = session.subscribe(event => {
					if (
						event.type === "message_update" &&
						event.assistantMessageEvent.type === "toolcall_end" &&
						event.assistantMessageEvent.toolCall.id === "toolu_failed_2"
					) {
						toolStreamed.resolve();
					}
				});
				const prompted = session.prompt("Read the missing file");
				await toolStreamed.promise;
				await session.abort();
				await prompted;
				unsub();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeRetry) await retryOnce(session, requests);
			},
			{
				toolNames: ["read"],
				...(reopenBeforeRetry ? { resume: retryOnce } : {}),
			},
		);
		if (!retried) throw new Error("Expected a retried request");
		return { messages: retried.messages, cwd, toolRuns, markers };
	};

	const live = await capture(false);
	const resumed = await capture(true);
	const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(live.toolRuns).toBe(0);
	expect(resumed.toolRuns).toBe(live.toolRuns);
	expect(resumed.markers).toBe(live.markers);
	expect(normalize(resumed)).toEqual(normalize(live));
}, 60_000);

// T24: the stream dies after committed text. The turn is kept and a reminder continues it. The reminder is stored with
// the turn, so a reopen restores the failed turn before it and the model gets the same reminder the live request sent.
it("N8: keeps the failed turn and the reminder that continued it on reopen after a stream stall", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 1 },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Prompt whose stream stalls");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(requests[1]!.messages)).toContain("The provider connection dropped mid-response");
			await session.prompt("Next prompt after the stall");
			expect(requests).toHaveLength(3);
		},
		{
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain("The provider connection dropped mid-response");
			},
		},
	);
}, 60_000);

// A provider rejects a turn whose function call it found malformed after the turn's text rendered. The turn is kept
// and a corrective reminder continues it. The reminder is stored with the turn, so a reopen restores the failed turn
// before it and the model gets the same reminder the live request sent.
it("N8: keeps the failed turn and the reminder that continued it on reopen after a malformed function call", async () => {
	const MALFORMED = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
						{ type: "error", error: { type: "api_error", message: MALFORMED } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Prompt whose function call is malformed");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(requests[1]!.messages)).toContain("the function call was malformed");
			await session.prompt("Next prompt after the malformed call");
			expect(requests).toHaveLength(3);
		},
		{
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain("the function call was malformed");
			},
		},
	);
}, 60_000);

// T25: with secrets on, the text of a carried failed turn is unmasked while its stored entry is masked. A reopened
// Retry finds the entry by id, so it writes the retry-replaced-turn entry a live Retry writes.
it("N8: reopen and Retry of a carried failed reply that holds a masked secret writes the retry-replaced-turn entry", async () => {
	const SECRET = "plain-secret-token-9876543210";
	let capturedPlaceholder = "";
	const markerCount = (session: AgentSession): number =>
		session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn").length;
	await withMaintenanceSession(
		{ "compaction.enabled": false, "secrets.enabled": true },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: `Partial reply echoing ${capturedPlaceholder}` },
						},
						{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async session => {
			capturedPlaceholder = session.obfuscator?.obfuscate(SECRET) ?? "";
			expect(capturedPlaceholder).not.toBe("");
			await session.prompt(`Use secret ${SECRET} and fail`);
			expect(markerCount(session)).toBe(0);
		},
		{
			secretsYml: `- type: plain\n  content: ${SECRET}\n`,
			resume: async (session, requests) => {
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				expect(markerCount(session)).toBe(1);
				expect(textOf(requests[1]!.messages)).not.toContain("Partial reply echoing");
			},
		},
	);
}, 60_000);

// T26: an auto-retry that keeps the failed turn (its unexecuted tool calls are replay-safe) sends the turn and its
// synthetic results on every later request, so a reopen keeps it inline as well, while the user still sees the
// compact "retried" note its `retryRecovery` gives.
it("N8: keeps a failed turn that an auto-retry kept, with its results, on reopen, and shows it as retried", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 1 },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "tool_use", id: "toolu_kept_1", name: PROBE, input: {} },
						},
						{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
						{ type: "content_block_stop", index: 0 },
						{
							type: "message_delta",
							delta: { stop_reason: "tool_use", stop_sequence: null },
							usage: { output_tokens: 3 },
						},
						{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			let retryErrors: unknown[] | undefined;
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryErrors = event.retryErrors;
			});
			await session.prompt("Prompt whose tool turn fails");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(JSON.stringify(requests[1]!.messages)).toContain("toolu_kept_1");
			// Callers and the user see the kept turn as a recovered attempt, as before.
			expect(retryErrors).toHaveLength(1);
			const kept = session.sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "assistant");
			if (kept?.type !== "message" || kept.message.role !== "assistant") throw new Error("Expected the kept turn");
			expect(kept.message.retryRecovery?.status).toBe("recovered");
			expect(resolveAssistantErrorPresentation(kept.message).kind).toBe("compact-recovered");
			await session.prompt("Next prompt after the kept turn");
			expect(requests).toHaveLength(3);
			expect(toolResultOf(requests[2]!, "toolu_kept_1")).toBeDefined();
		},
		{
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(JSON.stringify(after.messages)).toContain("toolu_kept_1");
				expect(toolResultOf(after, "toolu_kept_1")).toBeDefined();
			},
		},
	);
}, 60_000);

/** A rule that interrupts a reply as soon as it says FORBIDDEN. */
const NO_FORBIDDEN_RULE: Rule = {
	name: "no-forbidden",
	path: "rules/no-forbidden.md",
	content: "Do not say FORBIDDEN.",
	condition: ["FORBIDDEN"],
	_source: { provider: "test", providerName: "test", path: "rules/no-forbidden.md", level: "project" },
};

/** The text of the reply {@link NO_FORBIDDEN_RULE} interrupts. */
const RULE_BREAKING_TEXT = "Partial FORBIDDEN answer";

/** The gateway's `turn`th reply: the first streams {@link RULE_BREAKING_TEXT}, each later one answers. */
function breaksRuleOnFirstTurn(turn: number): Response {
	if (turn !== 1) return answer(turn, { cacheWriteTokens: 100 });
	return eventStream([
		messageStart(turn),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: RULE_BREAKING_TEXT } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " continues" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	]);
}

// T27: a rule's interrupt in `keep` mode keeps the interrupted turn and adds an injection the run takes as input. The
// injection is stored with `startedTurn` at the one point every run input is, so a reopen restores the interrupted turn.
it("N8: keeps the interrupted turn on reopen after a keep-mode rule interrupt and its injection", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "ttsr.enabled": true, "ttsr.contextMode": "keep", "ttsr.interruptMode": "always" },
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(RULE_BREAKING_TEXT);
			expect(textOf(requests[1]!.messages)).toContain("violated user-defined rule");
			await session.prompt("Next prompt after the interrupt");
			expect(requests).toHaveLength(3);
		},
		{
			rules: [NO_FORBIDDEN_RULE],
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(RULE_BREAKING_TEXT);
				expect(textOf(after.messages)).toContain("violated user-defined rule");
			},
		},
	);
}, 60_000);

// T27d: in `discard` mode, the default, a rule's interrupt drops the interrupted turn before it adds the injection, so
// no live request after it holds that turn. The injection does not continue the dropped turn, so a reopen drops it too.
it("N8: drops the interrupted turn on reopen after a discard-mode rule interrupt, as the live session did", async () => {
	// The injection quotes the matched text; only an assistant turn holds the interrupted reply.
	await withMaintenanceSession(
		{
			"compaction.enabled": false,
			"ttsr.enabled": true,
			"ttsr.contextMode": "discard",
			"ttsr.interruptMode": "always",
		},
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages.filter(message => message.role === "assistant"))).not.toContain(
				RULE_BREAKING_TEXT,
			);
			expect(textOf(requests[1]!.messages)).toContain("violated user-defined rule");
			await session.prompt("Next prompt after the interrupt");
			expect(requests).toHaveLength(3);
		},
		{
			rules: [NO_FORBIDDEN_RULE],
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages.filter(message => message.role === "assistant"))).not.toContain(
					RULE_BREAKING_TEXT,
				);
				expect(textOf(after.messages)).toContain("violated user-defined rule");
			},
		},
	);
}, 60_000);

// In `discard` mode, when a hook-context row sits between the interrupted turn and the injection, the live session
// drops only the interrupted turn and keeps the hook-context row. Because the drop itself is recorded on the turn,
// a reopen drops the interrupted turn too instead of restoring it before the hook-context row.
it("N8: drops the interrupted turn on reopen after a discard-mode rule interrupt with a hook-context row before the injection", async () => {
	const HOOK_CONTEXT = "Hook context admitted after the rule interrupt.";
	await withMaintenanceSession(
		{
			"compaction.enabled": false,
			"ttsr.enabled": true,
			"ttsr.contextMode": "discard",
			"ttsr.interruptMode": "always",
		},
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			let injectedHookContext = false;
			const unsubscribe = session.subscribe(event => {
				if (
					injectedHookContext ||
					event.type !== "message_end" ||
					event.message.role !== "assistant" ||
					event.message.stopReason !== "aborted"
				) {
					return;
				}
				injectedHookContext = true;
				session.agent.emitExternalEvent({
					type: "message_end",
					message: {
						role: "developer",
						content: [{ type: "text", text: HOOK_CONTEXT }],
						attribution: "agent",
						timestamp: Date.now(),
					},
				});
			});
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			unsubscribe();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages.filter(message => message.role === "assistant"))).not.toContain(
				RULE_BREAKING_TEXT,
			);
			expect(textOf(requests[1]!.messages)).toContain(HOOK_CONTEXT);
			expect(textOf(requests[1]!.messages)).toContain("violated user-defined rule");
			// Confirm the stored order: interrupted turn, then hook-context row, then the discard injection.
			const branch = session.sessionManager.getBranch();
			const interruptedIndex = branch.findIndex(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "aborted",
			);
			const hookIndex = branch.findIndex(
				entry =>
					entry.type === "message" &&
					entry.message.role === "developer" &&
					textOf(entry.message.content).includes(HOOK_CONTEXT),
			);
			const injectionIndex = branch.findIndex(
				entry => entry.type === "custom_message" && entry.customType === "ttsr-injection",
			);
			expect(interruptedIndex).toBeGreaterThan(-1);
			expect(hookIndex).toBeGreaterThan(interruptedIndex);
			expect(injectionIndex).toBeGreaterThan(hookIndex);
			await session.prompt("Next prompt after the interrupt");
			expect(requests).toHaveLength(3);
		},
		{
			rules: [NO_FORBIDDEN_RULE],
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages.filter(message => message.role === "assistant"))).not.toContain(
					RULE_BREAKING_TEXT,
				);
				expect(textOf(after.messages)).toContain(HOOK_CONTEXT);
				expect(textOf(after.messages)).toContain("violated user-defined rule");
			},
		},
	);
}, 60_000);

/**
 * A rule interrupts the first answer, and a gate stops the continuation before its request goes out (as a cost cap
 * does), so no answer follows the injection. Then manual Retry, live or after a reopen. Returns the Retry's request,
 * and the whole of it but its session id.
 */
async function retryAfterUnansweredInterrupt(
	mode: "keep" | "discard",
	reopenBeforeRetry: boolean,
): Promise<{ request: MessagesRequest; normalized: unknown }> {
	let captured: MessagesRequest | undefined;
	let cwd = "";
	const runRetry = async (session: AgentSession, requests: MessagesRequest[]) => {
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(requests).toHaveLength(2);
		captured = requests[1];
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false, "ttsr.enabled": true, "ttsr.contextMode": mode, "ttsr.interruptMode": "always" },
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			cwd = session.sessionManager.getCwd();
			// The second model call is the continuation after the injection: the gate stops it before it is sent.
			let modelCalls = 0;
			session.agent.addBeforeModelCall(() => {
				modelCalls++;
				return modelCalls === 2 ? { stop: true, reason: "continuation stopped before its request" } : undefined;
			});
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			// No answer follows the injection: it is the last message the session stores.
			const tail = session.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" || entry.type === "custom_message");
			expect(tail).toMatchObject({ type: "custom_message", customType: "ttsr-injection" });
			if (!reopenBeforeRetry) await runRetry(session, requests);
		},
		{ rules: [NO_FORBIDDEN_RULE], ...(reopenBeforeRetry ? { resume: runRetry } : {}) },
	);
	if (!captured) throw new Error("Expected the manual Retry request");
	return {
		request: captured,
		normalized: JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>")),
	};
}

// A rule's interrupt whose continuation never answered leaves the injection as the last row. Retry treats the
// injection as context the interrupted turn trails, as it did before the injection was stored as a run's input: it
// retries the interrupted turn, live and after a reopen, in `keep` and `discard` mode, and sends the injection.
it.each([
	["keep", "live"],
	["keep", "after reopen"],
	["discard", "live"],
	["discard", "after reopen"],
] as const)(
	"N8: manual Retry after a %s-mode rule interrupt with no answer after the injection retries the turn (%s)",
	async (mode, when) => {
		const target = await retryAfterUnansweredInterrupt(mode, when === "after reopen");
		expect(textOf(target.request.messages.filter(message => message.role === "assistant"))).not.toContain(
			RULE_BREAKING_TEXT,
		);
		expect(textOf(target.request.messages)).toContain("violated user-defined rule");
		if (when === "after reopen") {
			const live = await retryAfterUnansweredInterrupt(mode, false);
			expect(target.normalized).toEqual(live.normalized);
		}
	},
	60_000,
);

/**
 * A prompt whose answer fails after some text, then a custom message that starts a turn at idle (a background result),
 * whose run a gate stops before its first request (as a cost cap does), so the custom message is the last row. Then
 * manual Retry, live or after a reopen. Returns the Retry's request, and the whole of it but its session id.
 */
async function retryPastUnansweredCustomMessage(
	reopenBeforeRetry: boolean,
): Promise<{ request: MessagesRequest; normalized: unknown }> {
	const BACKGROUND_RESULT = "Background job finished: build ok.";
	let captured: MessagesRequest | undefined;
	let cwd = "";
	const runRetry = async (session: AgentSession, requests: MessagesRequest[]) => {
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(requests).toHaveLength(2);
		captured = requests[1];
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			cwd = session.sessionManager.getCwd();
			// The second model call is the custom message's run: the gate stops it before it is sent.
			let modelCalls = 0;
			session.agent.addBeforeModelCall(() => {
				modelCalls++;
				return modelCalls === 2 ? { stop: true, reason: "run stopped before its request" } : undefined;
			});
			await session.prompt("Prompt whose answer fails partially");
			await session.sendCustomMessage(
				{ customType: "background-result", content: BACKGROUND_RESULT, display: false, attribution: "agent" },
				{ triggerTurn: true },
			);
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			// No answer follows the custom message: it is the last message the session stores.
			const tail = session.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" || entry.type === "custom_message");
			expect(tail).toMatchObject({ type: "custom_message", customType: "background-result" });
			if (!reopenBeforeRetry) await runRetry(session, requests);
		},
		reopenBeforeRetry ? { resume: runRetry } : undefined,
	);
	if (!captured) throw new Error("Expected the manual Retry request");
	expect(textOf(captured.messages)).toContain(BACKGROUND_RESULT);
	return {
		request: captured,
		normalized: JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>")),
	};
}

// A custom message that started a turn no answer followed is context the failed turn before it trails, as it is for
// one that started none: Retry replaces the failed turn and sends the custom message, live and after a reopen.
it.each(["live", "after reopen"] as const)(
	"N8: manual Retry after a failed turn and a custom message whose run was stopped before its request retries the turn (%s)",
	async when => {
		const target = await retryPastUnansweredCustomMessage(when === "after reopen");
		expect(textOf(target.request.messages.filter(message => message.role === "assistant"))).not.toContain(
			PARTIAL_ANSWER,
		);
		if (when === "after reopen") {
			const live = await retryPastUnansweredCustomMessage(false);
			expect(target.normalized).toEqual(live.normalized);
		}
	},
	60_000,
);

/** An empty 429 with no wait hint, so an automatic retry waits its whole backoff before it asks again. */
function emptyRateLimitWithoutWaitHint(): Response {
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "Rate limited before sending output" } },
		{ status: 429, headers: { "x-should-retry": "false" } },
	);
}

/** An HTTP 413 no compaction can answer. */
function payloadTooLarge(): Response {
	return Response.json(
		{ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } },
		{ status: 413, headers: { "x-should-retry": "false" } },
	);
}

/**
 * Runs a high-effort turn followed by a low-effort turn whose failure drops it from live context (either an empty 429
 * whose retry wait is cancelled or an HTTP 413 dead end), then runs manual Retry (live or after a reopen) at high
 * effort and returns the retried request.
 */
async function retryAfterDroppedTurn(
	kind: "cancelled-429" | "http-413",
	reopenBeforeRetry: boolean,
): Promise<{ request: MessagesRequest; normalized: unknown }> {
	let captured: MessagesRequest | undefined;
	let cwd = "";
	const runRetry = async (session: AgentSession, requests: MessagesRequest[]) => {
		session.setThinkingLevel(ThinkingLevel.High);
		const retried = await session.retry();
		await session.waitForIdle();
		expect(retried).toBe(true);
		expect(requests).toHaveLength(3);
		captured = requests[2];
	};
	const settings =
		kind === "cancelled-429" ? { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 5_000 } : {};
	const failure = kind === "cancelled-429" ? emptyRateLimitWithoutWaitHint : payloadTooLarge;
	await withMaintenanceSession(
		{ "compaction.enabled": false, ...settings },
		"Probe result.",
		turn => (turn === 2 ? failure() : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			cwd = session.sessionManager.getCwd();
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			const unsubscribe = session.subscribe(event => {
				// The user cancels the retry while it waits. `auto_retry_start` comes just before the wait starts, in the
				// same task: a zero-delay timer runs once the wait is armed, with no real delay.
				if (kind === "cancelled-429" && event.type === "auto_retry_start") {
					setTimeout(() => session.abortRetry(), 0);
				}
			});
			await session.prompt("Prompt that fails at low effort");
			unsubscribe();
			expect(requests).toHaveLength(2);
			if (!reopenBeforeRetry) await runRetry(session, requests);
		},
		reopenBeforeRetry ? { resume: runRetry } : undefined,
	);
	if (!captured) throw new Error("Expected the manual Retry request");
	return {
		request: captured,
		normalized: JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>")),
	};
}

// Manual Retry after a live-dropped failed turn (an empty 429 whose retry wait was cancelled, or an HTTP 413 dead end)
// must still select and retry the stored failed turn, both live and after a reopen, sending the same request.
it.each([
	["an empty 429 whose retry wait was cancelled", "live", "cancelled-429", false],
	["an empty 429 whose retry wait was cancelled", "after reopen", "cancelled-429", true],
	["an HTTP 413 dead end", "live", "http-413", false],
	["an HTTP 413 dead end", "after reopen", "http-413", true],
] as const)(
	"N8: manual Retry after %s sends one new request (%s)",
	async (_label, _when, kind, reopenBeforeRetry) => {
		const target = await retryAfterDroppedTurn(kind, reopenBeforeRetry);
		expect(target.request.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
		expect(textOf(target.request.messages[0])).toContain("Answer at high effort");
		expect(textOf(target.request.messages[1])).toContain("seen 1");
		expect(textOf(target.request.messages[2])).toContain("Prompt that fails at low effort");
		expect(JSON.stringify(target.request.messages)).not.toContain('"effort":"low"');
		if (reopenBeforeRetry) {
			const live = await retryAfterDroppedTurn(kind, false);
			expect(target.normalized).toEqual(live.normalized);
		}
	},
	60_000,
);

/** The `retry-replaced-turn` entries of the session's branch, each with its data. */
function retryReplacedEntries(session: AgentSession): unknown[] {
	return session.sessionManager
		.getBranch()
		.flatMap(entry => (entry.type === "custom" && entry.customType === "retry-replaced-turn" ? [entry.data] : []));
}

/** One way the live context drops a failed prompt's turn: the gateway's reply to it, and how the session runs it. */
interface DroppedTurnCase {
	settings?: Record<string, unknown>;
	failure: () => Response;
	/** Sees each session event while the failing prompt runs. */
	onFailureEvent?: (session: AgentSession, event: AgentSessionEvent) => void;
	/** Runs the failing prompt with a goal active. */
	goal?: boolean;
	/** Checks the live session once the failing prompt settled. */
	afterFailure?: (session: AgentSession) => void;
}

/**
 * The request a prompt at high effort sends after the gateway's second reply failed a prompt at low effort and the
 * live context dropped that turn: in the live session, and in a reopened one. The whole request is compared but its
 * session id, which a second session does not share. `marks` are the `retry-replaced-turn` entries the live session
 * holds once the failing prompt settled.
 */
async function requestsAfterDroppedTurn(
	failureCase: DroppedTurnCase,
): Promise<{ live: unknown; reopened: unknown; marks: unknown[] }> {
	let marks: unknown[] = [];
	const capture = async (reopenBeforePrompt: boolean): Promise<unknown> => {
		let captured: MessagesRequest | undefined;
		let cwd = "";
		const promptAfterFailure = async (session: AgentSession, requests: MessagesRequest[]) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Prompt after the dropped turn");
			expect(requests).toHaveLength(3);
			captured = requests[2];
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false, ...failureCase.settings },
			"Probe result.",
			turn => (turn === 2 ? failureCase.failure() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				if (failureCase.goal) {
					const now = Date.now();
					session.setGoalModeState({
						enabled: true,
						mode: "active",
						goal: {
							id: "goal-dropped-turn",
							objective: "finish the ongoing work",
							status: "active",
							tokensUsed: 0,
							timeUsedSeconds: 0,
							createdAt: now,
							updatedAt: now,
						},
					});
				}
				const unsubscribe = session.subscribe(event => failureCase.onFailureEvent?.(session, event));
				await session.prompt("Prompt that fails at low effort");
				await session.waitForIdle();
				unsubscribe();
				if (failureCase.goal) session.setGoalModeState(undefined);
				expect(requests).toHaveLength(2);
				failureCase.afterFailure?.(session);
				if (!reopenBeforePrompt) {
					marks = retryReplacedEntries(session);
					await promptAfterFailure(session, requests);
				}
			},
			reopenBeforePrompt ? { resume: promptAfterFailure } : undefined,
		);
		if (!captured) throw new Error("Expected the request after the dropped turn");
		return JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>"));
	};
	const live = await capture(false);
	return { live, reopened: await capture(true), marks };
}

// An empty 429 at a changed effort starts an auto-retry, which drops the failed turn from the live context before it
// waits. Cancelling the wait leaves no retry to record that: the drop is recorded once, so the request after a reopen
// is the one the live session sends, without the failed turn's controls.
it("N8: sends the live request after an empty 429 whose retry wait was cancelled, on reopen", async () => {
	const { live, reopened, marks } = await requestsAfterDroppedTurn({
		settings: { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 5_000 },
		failure: emptyRateLimitWithoutWaitHint,
		// The user cancels the retry while it waits. `auto_retry_start` comes just before the wait starts, in the same
		// task: a zero-delay timer runs once the wait is armed, with no real delay.
		onFailureEvent: (session, event) => {
			if (event.type === "auto_retry_start") setTimeout(() => session.abortRetry(), 0);
		},
	});
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain('"effort":"low"');
	// The drop at the wait and the error tail after the cancel see the same turn: one entry records it.
	expect(marks).toEqual([{ entryId: expect.any(String), dropped: true }]);
}, 60_000);

// A 413 that no compaction can answer is a dead end: the live context drops the failed turn and keeps it stored for
// the transcript. The drop is recorded, so the request after a reopen is the one the live session sends.
it("N8: sends the live request after an HTTP 413 dead end, on reopen", async () => {
	const { live, reopened } = await requestsAfterDroppedTurn({ failure: payloadTooLarge });
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain('"effort":"low"');
}, 60_000);

// With a goal active the same dead end goes through the goal's own compaction check, which stores the empty 413 and
// ends the run there. It records the drop too, so the request after a reopen is the one the live session sends.
it("N8: sends the live request after an HTTP 413 dead end with a goal active, on reopen", async () => {
	const { live, reopened, marks } = await requestsAfterDroppedTurn({ failure: payloadTooLarge, goal: true });
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain('"effort":"low"');
	expect(marks).toEqual([{ entryId: expect.any(String), dropped: true }]);
}, 60_000);

// A context overflow that arrives after some text is stored with that text; no compaction or promotion can answer it,
// so the live context drops it. The drop is recorded, so a reopen does not send the turn the live requests left out.
it("N8: sends the live request after a context overflow that stored text, on reopen", async () => {
	const OVERFLOWED = "Partial answer before the context overflow";
	const { live, reopened, marks } = await requestsAfterDroppedTurn({
		failure: () =>
			eventStream([
				messageStart(2),
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: OVERFLOWED } },
				{
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "prompt is too long: 1000001 tokens > 1000000 maximum",
					},
				},
			]),
		afterFailure: session => {
			const stored = session.sessionManager
				.getBranch()
				.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.stopReason === "error" &&
						textOf(entry.message.content).includes(OVERFLOWED),
				);
			expect(stored).toBe(true);
		},
	});
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain(OVERFLOWED);
	expect(marks).toEqual([{ entryId: expect.any(String), dropped: true }]);
}, 60_000);

// T28 (guard): a failed turn at the open tail goes through a native compaction, a handoff and /btw the way it does
// live. A side request converts the history the session holds, so a reopened session sends the same messages.
it.each(["native compaction", "handoff", "/btw"] as const)(
	"N8: sends the same messages in %s after an open-tail failed turn as the live session",
	async side => {
		const nativeCompaction = side === "native compaction";
		const capture = async (
			reopenBeforeSide: boolean,
		): Promise<{ messages: MessagesRequest["messages"]; cwd: string }> => {
			let captured: MessagesRequest | undefined;
			let cwd = "";
			const act = async (session: AgentSession, requests: MessagesRequest[]) => {
				switch (side) {
					case "native compaction":
						await session.compact(undefined, { suppressContinuation: true });
						break;
					case "handoff":
						await session.handoff();
						break;
					case "/btw":
						await runBtwTurn(session, {
							question: "What was the last answer?",
							conversationKey: "btw:open-tail",
							onTextDelta: () => {},
							signal: new AbortController().signal,
						});
						break;
				}
				expect(requests).toHaveLength(2);
				captured = requests[1];
			};
			await withMaintenanceSession(
				{ "compaction.enabled": false, "compaction.methodOrder": ["remote"], "compaction.keepRecentTokens": 1 },
				"Probe result.",
				turn => {
					if (turn === 1) return failsAfterPartialAnswer(turn);
					if (nativeCompaction && turn === 2) {
						return streamedAnswer(
							turn,
							{ type: "compaction", content: "Summary", signature: "sig" },
							[],
							"compaction",
						);
					}
					if (side === "handoff" && turn === 2) {
						return streamedAnswer(
							turn,
							{ type: "text", text: "" },
							[{ type: "text_delta", text: "## Goal\nAnswer using the conversation." }],
							"end_turn",
						);
					}
					return answer(turn, { cacheWriteTokens: 100 });
				},
				async (session, requests) => {
					cwd = session.sessionManager.getCwd();
					await session.prompt("Prompt whose answer fails");
					expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
					if (!reopenBeforeSide) await act(session, requests);
				},
				{ nativeCompaction, ...(reopenBeforeSide ? { resume: act } : {}) },
			);
			if (!captured) throw new Error("Expected a side request");
			return { messages: captured.messages, cwd };
		};

		const live = await capture(false);
		const resumed = await capture(true);
		const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
			JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
		expect(normalize(resumed)).toEqual(normalize(live));
		if (!nativeCompaction) expect(textOf(live.messages)).toContain(PARTIAL_ANSWER);
	},
	60_000,
);

/** What Anthropic keys the cached messages on besides the prompt: the tool choice and the thinking settings. */
function messagesCacheSettings(
	request: MessagesRequest,
): Pick<MessagesRequest, "tool_choice" | "thinking" | "output_config"> {
	return { tool_choice: request.tool_choice, thinking: request.thinking, output_config: request.output_config };
}

/**
 * Each request after the first reads all of the one before it from the cache: it continues that request's prompt and
 * sends its tool choice (none, as the first) and its thinking settings. A failure names the request, the first byte at
 * which its prompt stops, and the settings it sent.
 */
function expectEachContinuesWithSettings(requests: MessagesRequest[]): void {
	expect(requests[0]?.tool_choice).toBeUndefined();
	for (const [index, earlier] of requests.slice(0, -1).entries()) {
		const later = requests[index + 1]!;
		expect({
			request: index + 2,
			continues: continuesCachedPrompt(earlier, later),
			difference: firstPromptDifference(earlier, later),
			settings: messagesCacheSettings(later),
		}).toEqual({
			request: index + 2,
			continues: true,
			difference: undefined,
			settings: messagesCacheSettings(earlier),
		});
	}
}

/**
 * Runs a session on the gateway's `modelId`, with `models.yml`, `thinkingLevel` and `toolNames` given, through `run`;
 * the gateway answers with `reply` of each request's number.
 */
async function withForcedChoiceSession(
	modelId: string,
	modelsYml: string,
	thinkingLevel: ThinkingLevel,
	reply: (turn: number, session: AgentSession | undefined) => Response,
	run: (session: AgentSession, model: Model) => Promise<void>,
	toolNames = ["read", "write"],
	settings?: Record<string, unknown>,
): Promise<MessagesRequest[]> {
	using dir = TempDir.createSync("@pi-prefix-causes-forced-choice-");
	await Bun.write(dir.join("models.yml"), modelsYml);
	let session: AgentSession | undefined;
	const { requests, restore } = mockGatewayFetch(turn => reply(turn, session));
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", modelId);
		if (!model) throw new Error(`Expected the gateway's ${modelId}`);
		({ session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long", ...settings }),
			model,
			thinkingLevel,
			toolNames,
			contextFiles: [],
			skills: [],
		}));
		try {
			await run(session, model);
		} finally {
			await session.dispose();
		}
		return requests;
	} finally {
		restore();
		authStorage.close();
	}
}

// The user forces `read` for the next turn, as `/force:read` does, on claude-opus-5-5, which takes no forced choice and
// gets none: its forced request goes out as `auto`, and the model may or may not call the tool. That request must send
// `auto` as no `tool_choice`, as the requests before it do, not as an explicit `auto` of its own.
it("O7: a forced tool choice on a model that does not take it sends no tool_choice rather than an explicit auto", async () => {
	const requests = await withForcedChoiceSession(
		"claude-opus-5-5",
		gatewayModelsYml(),
		ThinkingLevel.High,
		readsUpTo(2),
		async (session, model) => {
			// Precondition: the model takes no forced tool choice.
			expect(model.compat).toMatchObject({ supportsForcedToolChoice: false });
			await session.prompt("task");
			session.setForcedToolChoice("read");
			await session.prompt("read the README");
		},
	);

	const [before, forced] = requests;
	if (!before || !forced) throw new Error("Expected the forced request");
	expect(forced.tool_choice).toBeUndefined();
	expectEachContinuesWithSettings([before, forced]);
}, 60_000);

/**
 * The second of three `requests`, on a model that takes a forced choice while the requests around it think, forces
 * `toolName`: it continues the prompt of the request before it, and sends the named `tool_choice` with thinking off
 * (no `thinking`, the lowest effort), so Anthropic writes its messages to the cache again; the tools and the system
 * prompt stay cached. The request after it continues its prompt and goes back to the settings of the request before
 * it, so it reads the messages that request cached. A failure names the first byte at which a prompt stops, or the
 * settings a request sent.
 */
function expectForcedBetweenThinkingRequests(requests: MessagesRequest[], toolName: string): void {
	expect(requests).toHaveLength(3);
	const [before, forced, after] = requests;
	if (!before || !forced || !after) throw new Error("Expected three requests");
	// Precondition: the request before the forced one thinks.
	expect(before).toHaveProperty("output_config.effort", "high");
	expect(before.tool_choice).toBeUndefined();
	expectContinues(before, forced);
	expect(messagesCacheSettings(forced)).toEqual({
		tool_choice: { type: "tool", name: toolName },
		thinking: undefined,
		output_config: { effort: "low" },
	});
	expectContinues(forced, after);
	expect(messagesCacheSettings(after)).toEqual(messagesCacheSettings(before));
}

// The user forces `read` for the next turn, as `/force:read` does, on claude-opus-5, which takes a forced choice only
// with thinking off, while the session thinks and holds an earlier reply. The caller's directive comes first: the
// forced request must send the named `tool_choice`, and the tool must run.
it("O7: a forced tool choice on a thinking model that takes it goes out as given after an earlier reply, and its tool runs", async () => {
	const requests = await withForcedChoiceSession(
		FALLBACK,
		gatewayModelsWithFallbackYml(),
		ThinkingLevel.High,
		turn =>
			turn === 2
				? toolCallAnswer(turn, "read", { path: "models.yml" }, { cacheWriteTokens: 100 })
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, model) => {
			// Precondition: the model takes a forced tool choice.
			expect(model.compat).toMatchObject({ supportsForcedToolChoice: true });
			await session.prompt("task");
			session.setForcedToolChoice("read");
			await session.prompt("read the models file");
		},
	);

	expectForcedBetweenThinkingRequests(requests, "read");
	// The forced `read` ran: the request after it carries the file's text as its result.
	const result = toolResultOf(requests[2], "toolu_2");
	expect(result?.is_error).not.toBe(true);
	expect(textOf(result?.content)).toContain(`id: ${FALLBACK},`);
}, 60_000);

// A staged preview asks the model to resolve it with `write`; the model calls `read` instead, so the agent loop forces
// `write` on the next turn, which the loop depends on to resolve the preview. On claude-opus-5, which takes a forced
// choice only with thinking off, that request must send the forced `write`, as a caller's forced choice goes out.
it("O7: a required tool's escalation on a thinking model that takes a forced choice goes out forced", async () => {
	const requests = await withForcedChoiceSession(
		FALLBACK,
		gatewayModelsWithFallbackYml(),
		ThinkingLevel.High,
		(turn, session) => {
			if (turn === 1) return toolCallAnswer(turn, "read", { path: "README.md" }, { cacheWriteTokens: 100 });
			// The preview is resolved meanwhile, so the request after this one has no tool to ask for.
			if (turn === 2) session?.toolChoiceQueue.clearPendingInvokers();
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, model) => {
			// Precondition: the model takes a forced tool choice.
			expect(model.compat).toMatchObject({ supportsForcedToolChoice: true });
			session.toolChoiceQueue.registerPendingInvoker("preview-1", "ast_edit", () => "applied");
			await session.prompt("apply the staged edit");
		},
	);

	expect(textOf(requests[1]?.messages.at(-1)?.content)).toContain("call the `write` tool");
	expectForcedBetweenThinkingRequests(requests, "write");
}, 60_000);

/** The gateway's replies: a call of `read` to requests 2 to `lastRead`, a text answer to every other one. */
function readsUpTo(lastRead: number): (turn: number) => Response {
	const usage = { cacheWriteTokens: 100 };
	return turn =>
		turn >= 2 && turn <= lastRead ? toolCallAnswer(turn, "read", { path: "README.md" }, usage) : answer(turn, usage);
}

/** The hidden reminder's own words: the request asks for no tool call in its messages. */
const NO_TOOL_REMINDER = "Tools disabled for this reply";

// `/force:read` forces `read` for one turn and takes no tool call in the turn after it, which went out with
// `tool_choice: none`. That turn holds the forced turn's reply: it must send no `tool_choice`, as the requests before
// it, ask for no tool call in its messages instead, and run no tool call its reply makes anyway. Its reply stops for
// that call, so the turn asks once more with `tool_choice: none`, as the wrap-up row below shows.
it("O7: the turn after a forced turn sends no tool_choice", async () => {
	let declined: unknown;
	const requests = await withForcedChoiceSession(
		"claude-opus-5-5",
		gatewayModelsYml(),
		ThinkingLevel.High,
		readsUpTo(3),
		async session => {
			await session.prompt("task");
			session.setForcedToolChoice("read");
			await session.prompt("read the README");
			declined = session.messages.at(-2);
		},
	);

	expectEachContinuesWithSettings(requests.slice(0, 3));
	expect(textOf(requests[2]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	// The forced turn's `read` ran; the next turn's did not.
	expect(requests).toHaveLength(4);
	expect(declined).toMatchObject({ role: "toolResult", toolName: "read", details: { executed: false } });
}, 60_000);

// The turn after a `/force:read` turn takes no tool call, and its reply makes a complete `read` call but stops at its
// output limit. The loop pairs the call with a skipped result and asks once for the rest of the reply, with
// `tool_choice: none`: a tool call that continuation makes does not run either, and ends the turn, also when it stops
// at its output limit again, where a continuation that kept the request open to tool calls could go on without end.
it("O7: a reply that takes no tool call and stops at its output limit after one gets one continuation with tool_choice none", async () => {
	let last: unknown;
	const requests = await withForcedChoiceSession(
		"claude-opus-5-5",
		gatewayModelsYml(),
		ThinkingLevel.High,
		turn =>
			turn >= 3 && turn <= 5
				? streamedAnswer(
						turn,
						{ type: "tool_use", id: `toolu_${turn}`, name: "read", input: {} },
						[{ type: "input_json_delta", partial_json: JSON.stringify({ path: "README.md" }) }],
						"max_tokens",
						{ cacheWriteTokens: 100 },
					)
				: readsUpTo(2)(turn),
		async session => {
			await session.prompt("task");
			session.setForcedToolChoice("read");
			await session.prompt("read the README");
			last = session.messages.at(-1);
		},
	);

	// Precondition: the turn after the forced one takes no tool call.
	expect(textOf(requests[2]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	// One continuation followed, with `tool_choice: none`; its `read` did not run, and no request followed it.
	expect(requests).toHaveLength(4);
	expect(requests[3]?.tool_choice).toEqual({ type: "none" });
	expect(last).toMatchObject({ role: "toolResult", toolName: "read", details: { executed: false } });
}, 60_000);

// A prompt that takes no tool call (`toolChoice: "none"`), as a subagent's wrap-up after its request budget is spent
// sends it, holds the earlier replies of the session: the same rule holds for it. Its reply here is only a `read`
// call, which does not run, and holds no answer: the turn asks once more with `tool_choice: none` and ends with that
// request's answer. That request writes the conversation to the cache again, but only after the model called a tool it
// was told it has none of; a turn that ended on the declined call would leave the wrap-up with no answer.
it("O7: a prompt that takes no tool call sends no tool_choice, and asks once more with tool_choice none after a tool call", async () => {
	let declined: unknown;
	let last: unknown;
	const requests = await withForcedChoiceSession(
		"claude-opus-5-5",
		gatewayModelsYml(),
		ThinkingLevel.High,
		readsUpTo(2),
		async session => {
			await session.prompt("task");
			await session.prompt("wrap up", { toolChoice: "none" });
			declined = session.messages.at(-2);
			last = session.messages.at(-1);
		},
	);

	expect(requests).toHaveLength(3);
	const [before, toolFree, again] = requests;
	expectEachContinuesWithSettings([before!, toolFree!]);
	expect(textOf(toolFree?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	expect(declined).toMatchObject({ role: "toolResult", toolName: "read", details: { executed: false } });
	expect(again?.tool_choice).toEqual({ type: "none" });
	expectContinues(toolFree, again);
	expect(last).toMatchObject({ role: "assistant", content: [{ type: "text", text: "seen 3" }] });
}, 60_000);

// The same on a session's first prompt, before any reply: with no tool attached that the provider runs itself, the
// request sends no `tool_choice` and asks for no tool call in its messages.
it("O7: a session's first prompt that takes no tool call sends no tool_choice", async () => {
	const requests = await withForcedChoiceSession(
		"claude-opus-5-5",
		gatewayModelsYml(),
		ThinkingLevel.High,
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async session => {
			await session.prompt("wrap up", { toolChoice: "none" });
		},
	);

	expect(requests).toHaveLength(1);
	expect(requests[0]?.tool_choice).toBeUndefined();
	expect(textOf(requests[0]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
}, 60_000);

// While an attached tool is one the provider runs itself (such as Umans' gateway `web_search`), omitting
// `tool_choice: none` would let the provider run it before the client sees any tool call. The no-tools turn must keep
// the wire-level `tool_choice: none` in that case.
it("O7: a prompt that takes no tool call keeps tool_choice none while the provider runs an attached tool", async () => {
	using dir = TempDir.createSync("@pi-prefix-causes-provider-run-tool-");
	const umansModelsYml = `providers:
  umans:
    baseUrl: https://api.code.umans.ai
    api: anthropic-messages
    auth: apiKey
    apiKey: umans-test-key
    headers:
      X-Umans-Websearch-Provider: native
    models:
      - {id: claude-sonnet-4-5, name: Claude Sonnet 4.5, reasoning: true, input: [text], contextWindow: 200000, maxTokens: 64000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;
	await Bun.write(dir.join("models.yml"), umansModelsYml);
	const requests: MessagesRequest[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			if (String(input) !== "https://api.code.umans.ai/v1/messages") {
				throw new Error(`Unexpected request to ${String(input)}`);
			}
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return answer(requests.length, { cacheWriteTokens: 100 });
		}),
	);
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("umans", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the umans claude-sonnet-4-5 model");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model,
			thinkingLevel: ThinkingLevel.High,
			toolNames: ["read", "web_search"],
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("task");
			await session.prompt("wrap up", { toolChoice: "none" });
		} finally {
			await session.dispose();
		}
	} finally {
		fetchSpy.mockRestore();
		authStorage.close();
	}

	expect(requests).toHaveLength(2);
	expect(requests[0]?.tool_choice).toBeUndefined();
	expect(requests[1]?.tool_choice).toEqual({ type: "none" });
}, 60_000);

/**
 * Runs a session on Umans' gateway, whose `web_search` the provider runs itself, on claude-sonnet-4-5 with `read` and
 * `web_search`, through `run`; the gateway answers with `reply` of each request's number. Returns every request.
 */
async function withUmansWebSearchSession(
	reply: (turn: number) => Response,
	run: (session: AgentSession) => Promise<void>,
): Promise<MessagesRequest[]> {
	using dir = TempDir.createSync("@pi-prefix-causes-umans-web-search-");
	await Bun.write(
		dir.join("models.yml"),
		`providers:
  umans:
    baseUrl: https://api.code.umans.ai
    api: anthropic-messages
    auth: apiKey
    apiKey: umans-test-key
    headers:
      X-Umans-Websearch-Provider: native
    models:
      - {id: claude-sonnet-4-5, name: Claude Sonnet 4.5, reasoning: true, input: [text], contextWindow: 200000, maxTokens: 64000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
	);
	const requests: MessagesRequest[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			if (String(input) !== "https://api.code.umans.ai/v1/messages") {
				throw new Error(`Unexpected request to ${String(input)}`);
			}
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return reply(requests.length);
		}),
	);
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("umans", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the umans claude-sonnet-4-5 model");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model,
			thinkingLevel: ThinkingLevel.High,
			toolNames: ["read", "web_search"],
			contextFiles: [],
			skills: [],
		});
		try {
			await run(session);
		} finally {
			await session.dispose();
		}
		return requests;
	} finally {
		fetchSpy.mockRestore();
		authStorage.close();
	}
}

/** A reply, the gateway's `turn`th, that stops at its output limit with no content and no output tokens. */
function emptyLengthStop(turn: number): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-sonnet-4-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
			},
		},
		{ type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 0 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A reply, the gateway's `turn`th, that stops at its output limit while still thinking. */
function thinkingLengthStop(turn: number): Response {
	return streamedAnswer(
		turn,
		{ type: "thinking", thinking: "" },
		[
			{ type: "thinking_delta", thinking: "Planning the whole answer." },
			{ type: "signature_delta", signature: "sig_length_stop" },
		],
		"max_tokens",
		{ cacheWriteTokens: 100 },
	);
}

// A turn that takes no tool call, the turn after a `/force:read` turn or a prompt with `toolChoice: "none"` (a
// subagent's wrap-up), stops at its output limit with an empty reply or one that only thinks. The reply is dropped and
// the turn is sent again. That retry is the same turn: it must send the stopped request's tools, system prompt and
// tool choice, here the wire-level `tool_choice: none` that an attached tool the provider runs itself keeps, and ask for
// no tool call in its messages once, as the stopped request did. A retry that resolves its tool choice again finds the
// `/force:read` sequence or the prompt's choice used up and goes out with no `tool_choice`, so the model may call a tool
// and the provider may run its search.
it.each([
	{ turn: "the turn after a /force:read turn", reply: "an empty reply", forced: true, stop: emptyLengthStop },
	{
		turn: "the turn after a /force:read turn",
		reply: "a thinking-only reply",
		forced: true,
		stop: thinkingLengthStop,
	},
	{ turn: "a prompt that takes no tool call", reply: "an empty reply", forced: false, stop: emptyLengthStop },
	{
		turn: "a prompt that takes no tool call",
		reply: "a thinking-only reply",
		forced: false,
		stop: thinkingLengthStop,
	},
])(
	"O7: the retry of $turn after $reply at its output limit sends the stopped request's tool choice",
	async ({ forced, stop }) => {
		// The request that stops: the third after a forced turn (the second), else the second.
		const stoppedTurn = forced ? 3 : 2;
		const requests = await withUmansWebSearchSession(
			turn =>
				turn === stoppedTurn
					? stop(turn)
					: forced && turn === 2
						? toolCallAnswer(turn, "read", { path: "README.md" }, { cacheWriteTokens: 100 })
						: answer(turn, { cacheWriteTokens: 100 }),
			async session => {
				await session.prompt("task");
				if (forced) {
					session.setForcedToolChoice("read");
					await session.prompt("read the README");
				} else {
					await session.prompt("wrap up", { toolChoice: "none" });
				}
				await session.waitForIdle();
			},
		);

		// The stopped request and its retry, and no request after it.
		expect(requests).toHaveLength(stoppedTurn + 1);
		const stopped = requests[stoppedTurn - 1];
		const retry = requests[stoppedTurn];
		if (!stopped || !retry) throw new Error("Expected the stopped request and its retry");
		// Precondition: the stopped request takes no tool call.
		expect(stopped.tool_choice).toEqual({ type: "none" });
		expect({ tools: retry.tools, system: retry.system, settings: messagesCacheSettings(retry) }).toEqual({
			tools: stopped.tools,
			system: stopped.system,
			settings: messagesCacheSettings(stopped),
		});
		// The retry holds the stopped request's reminder and adds none of its own.
		expect(copiesIn(retry.messages, NO_TOOL_REMINDER)).toBe(copiesIn(stopped.messages, NO_TOOL_REMINDER));
	},
	60_000,
);

// A `/btw` side turn declares the run's tools only to keep the cached prefix: it runs no tool call its reply makes, so
// it takes no tool call, as a main-loop turn that takes none does. It must send the run's tools and system prompt and,
// while an attached tool is one the provider runs itself (Umans' `web_search`), the wire-level `tool_choice: none`, or
// the provider may run its search for the side question.
it("O13: a /btw side turn sends the run's tools and system prompt and takes no tool call while the provider runs an attached tool", async () => {
	const requests = await withUmansWebSearchSession(
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async session => {
			await session.prompt("task");
			await runBtwTurn(session, {
				question: "Which build tool does this project use?",
				conversationKey: "btw:provider-run-tool",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			});
		},
	);

	expect(requests).toHaveLength(2);
	const [prompted, side] = requests;
	if (!prompted || !side) throw new Error("Expected the run's request and the side request");
	// Precondition: the run's request sends no tool_choice.
	expect(prompted.tool_choice).toBeUndefined();
	expect({ tools: side.tools, system: side.system, tool_choice: side.tool_choice }).toEqual({
		tools: prompted.tools,
		system: prompted.system,
		tool_choice: { type: "none" },
	});
}, 60_000);

// With no attached tool the provider runs itself, the same `/btw` side turn sends no `tool_choice`: it continues the
// run's request and keeps its tool choice and thinking settings, which Anthropic keys the cached messages on.
it("O13: a /btw side turn with no tool the provider runs sends no tool_choice and continues the run's request", async () => {
	const requests = await withForcedChoiceSession(
		"claude-opus-5-5",
		gatewayModelsYml(),
		ThinkingLevel.High,
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async session => {
			await session.prompt("task");
			await runBtwTurn(session, {
				question: "Which build tool does this project use?",
				conversationKey: "btw:no-provider-run-tool",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			});
		},
	);

	expect(requests).toHaveLength(2);
	expectEachContinuesWithSettings(requests);
}, 60_000);

/** `reply`, its stream held after its content block until `gate` settles: the block streamed, the reply not ended. */
function heldAfterBlock(reply: Response, gate: () => Promise<void>): Response {
	const body = reply.text();
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const text = await body;
			const end = text.indexOf("event: message_delta");
			controller.enqueue(encoder.encode(text.slice(0, end)));
			await gate();
			controller.enqueue(encoder.encode(text.slice(end)));
			controller.close();
		},
	});
	return new Response(stream, { status: reply.status, headers: reply.headers });
}

/** The agent the batch `task` call below names. */
const TASK_AGENT: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

// A prompt that takes no tool call goes out with no `tool_choice` once the session holds a reply, so the model can still
// stream a tool call, which never runs. A batch `task` call it streams must start no speculative work while it streams:
// no launch session reads its items, no subagent starts, nor is recorded as discarded when the turn ends, and in worker
// mode no subagent worker boots for it.
it("O7: a prompt that takes no tool call starts no speculative tool work or subagent from a tool call it streams", async () => {
	const batch = { context: "Shared context.", tasks: [{ name: "Alpha", agent: "task", task: "Do A." }] };
	// Each speculative launch session a streamed `task` call fed.
	const fed: TaskLaunchSession[] = [];
	const feed = TaskLaunchSession.prototype.update;
	const updates = vi.spyOn(TaskLaunchSession.prototype, "update").mockImplementation(function (
		this: TaskLaunchSession,
		toolCall: AgentToolCall,
		partialJson?: string,
	) {
		fed.push(this);
		feed.call(this, toolCall, partialJson);
	});
	const discovery = vi
		.spyOn(discoveryModule, "discoverAgents")
		.mockResolvedValue({ agents: [TASK_AGENT], projectAgentsDir: null });
	const subagents = vi.spyOn(executorModule, "runSubprocess").mockRejectedValue(new Error("No subagent may start"));
	// Worker mode: a streamed spawning call boots a worker through the pool's prewarm.
	const pool = new SubagentWorkerPool({
		maxWorkers: () => 1,
		idleMs: 600_000,
		hostsOnMain: false,
		worker: { initTimeoutMs: 60_000 },
	});
	const prewarmed = vi.spyOn(pool, "prewarm").mockImplementation(() => {});
	setSubagentWorkerPoolForTests(pool);
	// The loop has handled the end of the streamed call.
	const streamed = Promise.withResolvers<void>();
	let declined: unknown;
	let discarded: string[] = [];
	try {
		const requests = await withForcedChoiceSession(
			"claude-opus-5-5",
			gatewayModelsYml(),
			ThinkingLevel.High,
			turn =>
				turn === 2
					? heldAfterBlock(toolCallAnswer(turn, "task", batch, { cacheWriteTokens: 100 }), async () => {
							// The reply ends once every launch the streamed call scheduled has started or stopped.
							await streamed.promise;
							await Promise.all(fed.map(session => session.drained()));
						})
					: answer(turn, { cacheWriteTokens: 100 }),
			async session => {
				session.subscribe(event => {
					if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end") {
						streamed.resolve();
					}
				});
				await session.prompt("task");
				await session.prompt("wrap up", { toolChoice: "none" });
				declined = session.messages.findLast(message => message.role === "toolResult");
				discarded = session.sessionManager.getEntries().flatMap(entry => readDiscardedLaunch(entry) ?? []);
			},
			["read", "task"],
		);

		// Preconditions: the turn takes no tool call, and the `task` call its reply streamed did not run.
		expect(textOf(requests[1]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
		expect(declined).toMatchObject({ role: "toolResult", toolName: "task", details: { executed: false } });
		expect({
			fed: fed.length,
			started: subagents.mock.calls.length,
			discarded,
			prewarmed: prewarmed.mock.calls.length,
		}).toEqual({
			fed: 0,
			started: 0,
			discarded: [],
			prewarmed: 0,
		});
		// The reply ended on the declined call, so the turn made its one continuation: three requests in all.
		expect(requests).toHaveLength(3);
	} finally {
		updates.mockRestore();
		discovery.mockRestore();
		subagents.mockRestore();
		setSubagentWorkerPoolForTests(undefined);
		pool.dispose();
	}
}, 60_000);
// On a turn that takes no tool call, the model can still stream an `edit` call whose patch does not apply. Its
// arguments must reach no preview while they stream, so no failed preview opens, emits `tool_stream_update`, or makes
// the streaming-edit guard stop the turn and schedule a recovery run for an edit that was never to run.
it("O7: a prompt that takes no tool call opens no argument stream or edit preview from a tool call it streams", async () => {
	const openArgStream = vi.spyOn(EditTool.prototype, "openArgStream");
	const settled = Promise.withResolvers<void>();
	const call = { path: "sample.txt", edits: [{ diff: "@@\n-missing\n+replacement\n" }] };
	let previewUpdates = 0;
	let declined: unknown;
	let fileTextAfter = "";
	try {
		const requests = await withForcedChoiceSession(
			"claude-opus-5-5",
			gatewayModelsYml(),
			ThinkingLevel.High,
			turn =>
				turn === 2
					? heldAfterBlock(toolCallAnswer(turn, "edit", call, { cacheWriteTokens: 100 }), () => settled.promise)
					: answer(turn, { cacheWriteTokens: 100 }),
			async session => {
				const targetPath = `${session.sessionManager.getCwd()}/sample.txt`;
				await Bun.write(targetPath, "alpha\n");
				session.subscribe(event => {
					if (event.type === "tool_stream_update") {
						previewUpdates++;
						const { update } = event;
						if (typeof update === "object" && update !== null && "streaming" in update && !update.streaming) {
							settled.resolve();
						}
					} else if (
						event.type === "message_update" &&
						event.assistantMessageEvent.type === "toolcall_end" &&
						openArgStream.mock.calls.length === 0
					) {
						settled.resolve();
					}
				});
				await session.prompt("task");
				await session.prompt("wrap up", { toolChoice: "none" });
				await session.waitForIdle();
				declined = session.messages.at(-2);
				fileTextAfter = await Bun.file(targetPath).text();
			},
			["read", "edit"],
			{ "edit.mode": "patch", "edit.streamingAbort": true },
		);

		// Preconditions: the turn takes no tool call, and the `edit` call its reply streamed did not run.
		expect(textOf(requests[1]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
		expect(fileTextAfter).toBe("alpha\n");
		// No preview opened or reported, and no recovery request followed the declined call: only the turn's one
		// continuation, with `tool_choice: none`.
		expect({ opens: openArgStream.mock.calls.length, previewUpdates, requests: requests.length }).toEqual({
			opens: 0,
			previewUpdates: 0,
			requests: 3,
		});
		expect(requests[2]?.tool_choice).toEqual({ type: "none" });
		expect(declined).toMatchObject({ role: "toolResult", toolName: "edit", details: { executed: false } });
	} finally {
		openArgStream.mockRestore();
	}
}, 60_000);

/** A hidden notice an extension adds to a prompt's run as the agent's own words, as a workspace notice does. */
const HIDDEN_NOTICE = "The workspace was recreated: files outside the repository are gone.";

/**
 * Runs a session on the gateway's claude-opus-5-5 whose extension adds {@link HIDDEN_NOTICE} to the first prompt's run
 * and to no later one. `failFirst` makes the first prompt, whose reply ends empty, leaving the live context ending on
 * `liveTail` (that empty reply unless given); the session prompts again, and a process that reopens its session file
 * prompts once more. The gateway answers with `reply` of each request's number; `settings` add to the processes'
 * settings.
 */
async function promptsAfterEmptyReply(
	reply: (turn: number) => Response,
	failFirst: (session: AgentSession) => Promise<void>,
	next: (session: AgentSession) => Promise<unknown> = session => session.prompt("next task"),
	settings: Record<string, unknown> = {},
	liveTail: Record<string, unknown> = { role: "assistant", content: [] },
): Promise<MessagesRequest[]> {
	using dir = TempDir.createSync("@pi-prefix-causes-hidden-role-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const { requests, restore } = mockGatewayFetch(reply);
	const authStorage = createInMemoryAuthStorage();
	let noticed = false;
	const noticesOnce: ExtensionFactory = pi => {
		pi.on("before_agent_start", () => {
			if (noticed) return undefined;
			noticed = true;
			return {
				message: { customType: "workspace-notice", content: HIDDEN_NOTICE, display: false, attribution: "agent" },
			};
		});
	};
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const openProcess = async (sessionManager: SessionManager, steps: (session: AgentSession) => Promise<void>) => {
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "providers.cacheRetention": "long", "retry.enabled": false, ...settings }),
				model,
				toolNames: ["read"],
				contextFiles: [],
				skills: [],
				extensions: [noticesOnce],
			});
			try {
				await steps(session);
			} finally {
				await session.dispose();
			}
		};
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		await openProcess(manager, async session => {
			await failFirst(session);
			expect(session.agent.state.messages.at(-1)).toMatchObject(liveTail);
			await next(session);
		});
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session to resume");
		await openProcess(await SessionManager.open(sessionFile), async session => {
			await session.prompt("task after the restart");
		});
		return requests;
	} finally {
		restore();
		authStorage.close();
	}
}

/**
 * The first of `requests` sent {@link HIDDEN_NOTICE} last, as a mid-conversation `system` message, and each later one
 * reads all of the one before it from the cache; a failure names the first byte at which it stops.
 */
function expectNoticeKeepsRole(requests: MessagesRequest[]): void {
	expect(requests).toHaveLength(3);
	const [failed, next, resumed] = requests;
	expect(failed?.messages.at(-1)).toMatchObject({ role: "system" });
	expect(textOf(failed?.messages.at(-1)?.content)).toContain(HIDDEN_NOTICE);
	expectContinues(failed, next);
	expectContinues(next, resumed);
}

// The first request ends with the hidden notice, so it goes as a mid-conversation `system` message. The user stops
// the turn before the reply sends anything, and the next prompt follows the notice: its request, and the first request
// of a process that resumes the session, must still send the notice as `system`, as the request that cached it did.
it("O10: a hidden message keeps its role after an empty aborted turn", async () => {
	const sent = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const requests = await promptsAfterEmptyReply(
		turn => {
			if (turn !== 1) return answer(turn, { cacheWriteTokens: 100 });
			sent.resolve();
			return heldOpen(answer(turn), released.promise);
		},
		async session => {
			const run = session.prompt("task");
			await sent.promise;
			await session.abort();
			released.resolve();
			await run;
			expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "aborted" });
		},
	);
	expectNoticeKeepsRole(requests);
}, 60_000);

// The same when the gateway refuses the first request with a 429 before any output: the live context keeps the empty
// error turn after the notice, and the resumed process's rebuild leaves it out.
it("O10: a hidden message keeps its role after an empty error turn", async () => {
	const requests = await promptsAfterEmptyReply(
		turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
		async session => {
			await session.prompt("task");
			expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", errorStatus: 429 });
		},
	);
	expectNoticeKeepsRole(requests);
}, 60_000);

// After that empty error turn an extension starts the next run with a hidden message of its own and no user prompt.
// The adapter must put the left-out reply's stand-in after the first notice before it places the second one: the
// request must still send the first notice as `system`, as the request that cached it did.
it("O10: a hidden message keeps its role when another hidden message starts the next run", async () => {
	const requests = await promptsAfterEmptyReply(
		turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
		async session => {
			await session.prompt("task");
			expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", errorStatus: 429 });
		},
		session =>
			session.sendCustomMessage(
				{
					customType: "index-notice",
					content: "The code index was rebuilt.",
					display: false,
					attribution: "agent",
				},
				{ triggerTurn: true },
			),
	);
	expectNoticeKeepsRole(requests);
}, 60_000);

// With context promotion and compaction off, a reply that only thought and stopped at its output limit has no recovery:
// the live context drops it, while the session file keeps it, and a resumed process's request leaves it out with a
// stand-in turn after the notice. The next live request must send the notice and that stand-in as the resumed one
// does, as the request that cached the notice sent it, with the append-only layout (whose log holds the notice as the
// first request sent it) and without it.
it.each([
	["in the append-only layout", { "provider.appendOnlyContext": "on" }],
	["without the append-only layout", { "provider.appendOnlyContext": "off" }],
] as const)(
	"O10: a hidden message keeps its role after a reply that only thought and stopped at its output limit, %s",
	async (_layout, layoutSettings) => {
		const requests = await promptsAfterEmptyReply(
			turn =>
				turn === 1
					? streamedAnswer(
							turn,
							{ type: "thinking", thinking: "" },
							[
								{ type: "thinking_delta", thinking: "Planning the whole task." },
								{ type: "signature_delta", signature: "sig_length_stop" },
							],
							"max_tokens",
						)
					: answer(turn, { cacheWriteTokens: 100 }),
			async session => {
				await session.prompt("task");
			},
			undefined,
			{ "compaction.enabled": false, "contextPromotion.enabled": false, ...layoutSettings },
			// Precondition: the live context dropped the cut-off reply.
			{ role: "custom", customType: "workspace-notice" },
		);
		expectNoticeKeepsRole(requests);
	},
	60_000,
);

// The user stops the first turn after its reply wrote text. A resumed process's rebuild leaves that reply out of the
// conversation, but the reply was not empty: neither a resumed main turn nor a resumed side request (whose trailing
// messages are all per-call, so the partial reply is not restored) may stand a turn in its place that says the turn
// wrote nothing.
it("O10: a reply that wrote text before the user stopped it is not described as empty after a resume", async () => {
	using dir = TempDir.createSync("@pi-prefix-causes-partial-reply-resume-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const streamed = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const { requests, restore } = mockGatewayFetch(turn =>
		turn === 1
			? heldAfterBlock(answer(turn, { cacheWriteTokens: 100 }), () => released.promise)
			: answer(turn, { cacheWriteTokens: 100 }),
	);
	const authStorage = createInMemoryAuthStorage();
	let noticed = false;
	const noticesOnce: ExtensionFactory = pi => {
		pi.on("before_agent_start", () => {
			if (noticed) return undefined;
			noticed = true;
			return {
				message: { customType: "workspace-notice", content: HIDDEN_NOTICE, display: false, attribution: "agent" },
			};
		});
	};
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const openProcess = async (sessionManager: SessionManager, steps: (session: AgentSession) => Promise<void>) => {
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "providers.cacheRetention": "long", "retry.enabled": false }),
				model,
				toolNames: ["read"],
				contextFiles: [],
				skills: [],
				extensions: [noticesOnce],
			});
			try {
				await steps(session);
			} finally {
				await session.dispose();
			}
		};
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		await openProcess(manager, async session => {
			session.subscribe(event => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
					streamed.resolve();
				}
			});
			const run = session.prompt("task");
			await streamed.promise;
			await session.abort();
			released.resolve();
			await run;
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				stopReason: "aborted",
				content: [{ type: "text", text: "seen 1" }],
			});
		});
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session to resume");
		await openProcess(await SessionManager.open(sessionFile), async session => {
			// A resumed side request with only per-call messages after the tail does not restore the left-out reply;
			// it must still never tell the model that the partial reply produced no output.
			await session.runEphemeralTurn({ promptText: "What happened before the restart?" });
			await session.prompt("task after the restart");
		});
	} finally {
		restore();
		authStorage.close();
	}

	expect(requests).toHaveLength(3);
	const [, resumedSide, resumedMain] = requests;
	expect(textOf(resumedSide?.messages)).not.toContain("No reply recorded");
	expect(textOf(resumedMain?.messages)).not.toContain("No reply recorded");
}, 60_000);

/** A model without per-message effort controls, where a changed thinking level changes top-level `output_config.effort`. */
const MODEL_WITHOUT_PER_MESSAGE_EFFORT = "claude-opus-4-8";

/** The gateway's `models.yml` with {@link MODEL_WITHOUT_PER_MESSAGE_EFFORT} served beside claude-opus-5-5. */
function gatewayModelsWithOpus48Yml(): string {
	return `${gatewayModelsYml()}      - {id: ${MODEL_WITHOUT_PER_MESSAGE_EFFORT}, name: Claude Opus 4.8, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25}}\n`;
}

// The call already being built keeps its model and settings together; the next turn runs on the selected model.
it("N3: a context handler's model and thinking change applies at the next turn without changing the current request", async () => {
	using dir = TempDir.createSync("@pi-prefix-causes-context-switch-");
	await Bun.write(dir.join("models.yml"), gatewayModelsWithOpus48Yml());
	const { requests, restore } = mockGatewayFetch(turn =>
		turn === 2
			? toolCallAnswer(turn, "read", { path: "README.md" }, { cacheWriteTokens: 100 })
			: answer(turn, { cacheWriteTokens: 100 }),
	);
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const initial = modelRegistry.find("anthropic", MODEL_WITHOUT_PER_MESSAGE_EFFORT);
		const target = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!initial || !target) throw new Error("Expected both gateway models");
		// Precondition: the initial model takes top-level effort without per-message effort controls.
		expect(initial.compat).toMatchObject({ supportsOutputEffort: true, supportsPerMessageEffort: false });
		let calls = 0;
		let switched = false;
		const switchesInContext: ExtensionFactory = pi => {
			pi.on("context", async () => {
				calls++;
				if (calls === 2) {
					switched = await pi.setModel(target);
					pi.setThinkingLevel(ThinkingLevel.Low);
				}
				return undefined;
			});
		};
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model: initial,
			thinkingLevel: ThinkingLevel.High,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
			extensions: [switchesInContext],
		});
		try {
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
			});
			await session.prompt("first task");
			await session.prompt("second task");
			await session.prompt("third task");
		} finally {
			await session.dispose();
		}
		expect(switched).toBe(true);
	} finally {
		restore();
		authStorage.close();
	}

	expect(requests).toHaveLength(4);
	const [first, second, third, fourth] = requests;
	expect(first?.model).toBe(MODEL_WITHOUT_PER_MESSAGE_EFFORT);
	expect(first).toHaveProperty("output_config.effort", "high");
	// The request the handler ran for stays on the initial model with the initial thinking settings.
	expect(second?.model).toBe(MODEL_WITHOUT_PER_MESSAGE_EFFORT);
	expectEachContinuesWithSettings([first!, second!]);
	// The next turn starts a new run on the requested model.
	expect(third?.model).toBe("claude-opus-5-5");
	expect(third).toHaveProperty("output_config.effort", "low");
	expect(fourth?.model).toBe("claude-opus-5-5");
	expect(fourth).toHaveProperty("output_config.effort", "low");
}, 60_000);

/**
 * Runs a session at thinking level `auto` on the gateway's `modelId`, beside claude-sonnet-4-5, which thinks on a token
 * budget, through one prompt for each of `levels`, with `settings` and `compat`, `beforePrompts` run before the first
 * prompt and `betweenPrompts` after each prompt but the last; the judge, the gateway's `judgeId`, answers each
 * classification with the next of `levels`, and `reply` (a text answer unless given) the session's `request`th request
 * on `modelId`. Returns the session's requests on `modelId` and the level `auto` resolved after each prompt.
 */
async function autoThinkingRequests(
	modelId: string,
	judgeId: string,
	levels: readonly (string | null)[],
	{
		settings,
		compat,
		reply,
		beforePrompts,
		betweenPrompts,
		prompts,
	}: {
		settings?: Record<string, unknown>;
		compat?: Partial<Model<"anthropic-messages">["compat"]>;
		reply?: (request: number) => Response;
		beforePrompts?: (session: AgentSession) => void;
		betweenPrompts?: (session: AgentSession) => Promise<void>;
		prompts?: readonly string[];
	} = {},
): Promise<{ requests: MessagesRequest[]; resolved: (string | undefined)[] }> {
	using dir = TempDir.createSync("@pi-prefix-causes-auto-thinking-");
	await Bun.write(
		dir.join("models.yml"),
		`${gatewayModelsYml()}      - {id: claude-sonnet-4-5, name: Claude Sonnet 4.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 64000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}\n`,
	);
	const answers = [...levels];
	const { requests, restore } = mockGatewayFetch(turn => {
		const sent = requests[turn - 1];
		if (sent && "model" in sent && sent.model === judgeId) {
			const nextLevel = answers.shift();
			if (nextLevel === null || nextLevel === undefined) {
				return Response.json(
					{ type: "error", error: { type: "api_error", message: "classifier unavailable" } },
					{ status: 500, headers: { "x-should-retry": "false" } },
				);
			}
			return streamedAnswer(turn, { type: "text", text: "" }, [{ type: "text_delta", text: nextLevel }], "end_turn");
		}
		if (reply) {
			const onModel = requests.slice(0, turn).filter(request => "model" in request && request.model === modelId);
			return reply(onModel.length);
		}
		return answer(turn, { cacheWriteTokens: 100 });
	});
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", modelId);
		if (!model) throw new Error(`Expected the gateway's ${modelId}`);
		if (compat) {
			if (!isAnthropicMessagesModel(model)) throw new Error(`Expected the gateway's Anthropic ${modelId}`);
			model.compat = { ...model.compat, ...compat };
		}
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"providers.cacheRetention": "long",
				modelRoles: { judge: `anthropic/${judgeId}` },
				...settings,
			}),
			model,
			thinkingLevel: AUTO_THINKING,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		const resolved: (string | undefined)[] = [];
		try {
			beforePrompts?.(session);
			const promptList = prompts ?? levels.map((_, index) => `Task ${index + 1}`);
			for (const [index, promptText] of promptList.entries()) {
				if (index > 0) await betweenPrompts?.(session);
				await session.prompt(promptText);
				resolved.push(session.autoResolvedThinkingLevel());
			}
		} finally {
			await session.dispose();
		}
		return { requests: requests.filter(request => "model" in request && request.model === modelId), resolved };
	} finally {
		restore();
		authStorage.close();
	}
}

// At thinking level `auto` the judge classifies the first prompt `low` and the second `high`. claude-sonnet-4-5 takes no
// per-message effort: its level goes out as the request's thinking budget, ahead of every cached message, so the second
// request must keep the first's thinking settings.
it("O9: the automatic thinking level keeps its effort on a model with no per-message effort control", async () => {
	const { requests, resolved } = await autoThinkingRequests("claude-sonnet-4-5", "claude-opus-5-5", ["low", "high"]);

	// Precondition: the judge's level reached the first request.
	expect(resolved[0]).toBe(ThinkingLevel.Low);
	expect(requests).toHaveLength(2);
	expectEachContinuesWithSettings(requests);
}, 60_000);

// `ultrathink` raises the automatic level to the top effort for the prompt that names it, and only for that prompt. On
// claude-sonnet-4-5, which takes no per-message effort, the ordinary prompt after it must go back to the level the
// classifier gave the first prompt, even though that changes the request's thinking settings again.
it("O9: the automatic thinking level goes back to its ordinary effort after an ultrathink prompt", async () => {
	const { requests, resolved } = await autoThinkingRequests("claude-sonnet-4-5", "claude-opus-5-5", ["low", "high"], {
		prompts: ["Task 1", "ultrathink Task 2", "Task 3"],
	});

	expect(requests).toHaveLength(3);
	const [ordinary, ultrathink, next] = requests;
	// Precondition: the `ultrathink` prompt's request thinks on another budget than the first one.
	expect(resolved[0]).toBe(ThinkingLevel.Low);
	expect(ultrathink?.thinking).not.toEqual(ordinary?.thinking);
	expect(resolved[2]).toBe(ThinkingLevel.Low);
	expect(next?.thinking).toEqual(ordinary?.thinking);
}, 60_000);

// On claude-opus-5-5, which takes per-message effort, each ordinary prompt is classified again. After an `ultrathink`
// prompt the next ordinary prompt's classification fails: its run must fall back to the ordinary baseline (or the
// provisional effort when no ordinary prompt has been classified yet), never to the top effort `ultrathink` set.
it("O9: a failed classification after an ultrathink prompt falls back to the ordinary effort", async () => {
	const withBaseline = await autoThinkingRequests("claude-opus-5-5", "claude-sonnet-4-5", ["low", null], {
		prompts: ["Task 1", "ultrathink Task 2", "Task 3"],
	});
	expect(withBaseline.resolved).toEqual([ThinkingLevel.Low, ThinkingLevel.Max, ThinkingLevel.Low]);

	const withoutBaseline = await autoThinkingRequests("claude-opus-5-5", "claude-sonnet-4-5", [null], {
		prompts: ["ultrathink Task 1", "Task 2"],
	});
	expect(withoutBaseline.resolved[0]).toBe(ThinkingLevel.Max);
	expect(withoutBaseline.resolved[1]).not.toBe(ThinkingLevel.Max);
}, 60_000);

// A compaction rewrites the cached conversation, so the prompt after it on claude-sonnet-4-5 takes the judge's level.
it("O9: the prompt after a compaction takes its own automatic thinking level", async () => {
	const { requests, resolved } = await autoThinkingRequests("claude-sonnet-4-5", "claude-opus-5-5", ["low", "high"], {
		settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
		betweenPrompts: async session => {
			await session.compact();
		},
	});

	expect(resolved).toEqual([ThinkingLevel.Low, ThinkingLevel.High]);
	// The compaction's own requests come between the two prompts' requests.
	const [first] = requests;
	const compacted = requests.at(-1);
	expect(textOf(compacted?.messages.at(-1))).toContain("Task 2");
	expect(compacted?.thinking).not.toEqual(first?.thinking);
}, 60_000);

// On claude-sonnet-4-5 at `auto` the first prompt is rated `low`, and the next prompt finds the session over its
// compaction threshold, so it compacts before its own request. The compaction request keeps the first run's thinking
// budget, which the cached conversation was sent with. The compaction rewrote that conversation, so the prompt that
// triggered it is classified (`high`) for its own request over the rewritten history, and the prompt after it keeps
// that level: a change there would write the just-compacted conversation to the cache again.
it("O9: the automatic thinking level is classified for the prompt whose pre-prompt compaction released it", async () => {
	const { requests, resolved } = await autoThinkingRequests(
		"claude-sonnet-4-5",
		"claude-opus-5-5",
		["low", "high", "medium"],
		{
			compat: { supportsServerCompaction: true, bedrockMessagesApi: true },
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
			},
			// The first run reports 24,000 prompt tokens, under the default threshold; the threshold then drops to 20,000.
			reply: request =>
				request === 1
					? answer(request, { inputTokens: 24_000, cacheWriteTokens: 100 })
					: request === 2
						? streamedAnswer(
								request,
								{ type: "compaction", content: "Summary", signature: "sig" },
								[],
								"compaction",
							)
						: answer(request, { cacheWriteTokens: 100 }),
			betweenPrompts: async session => {
				cfgCompactionThresholdTokens.set(session.settings, 20_000);
			},
		},
	);

	expect(requests).toHaveLength(4);
	const [first, compaction, compacted, next] = requests;
	// Preconditions: the second request is the pre-prompt compaction, at the first run's thinking budget.
	expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
	expect(compaction?.thinking).toEqual(first?.thinking);
	expect(resolved).toEqual([ThinkingLevel.Low, ThinkingLevel.High, ThinkingLevel.High]);
	expect(compacted?.thinking).not.toEqual(first?.thinking);
	expectEachContinuesWithSettings([compacted!, next!]);
}, 60_000);

// `/clear` drops the conversation, and the cached one with it: on claude-sonnet-4-5 at `auto` the first prompt after
// it must be classified for its own level, as the first prompt of a new session is.
it("O9: the automatic thinking level is classified again after the conversation is cleared", async () => {
	const { requests, resolved } = await autoThinkingRequests("claude-sonnet-4-5", "claude-opus-5-5", ["low", "high"], {
		betweenPrompts: async session => {
			await session.resetSessionContext();
		},
	});

	expect(resolved).toEqual([ThinkingLevel.Low, ThinkingLevel.High]);
	expect(requests).toHaveLength(2);
	expect(requests[1]?.thinking).not.toEqual(requests[0]?.thinking);
}, 60_000);

// A `thinking_level_changed` subscriber cancels the first prompt once its level is classified, before the prompt is
// sent. The canceled prompt fixed no level: on claude-sonnet-4-5 at `auto` the next prompt must be classified for its
// own level instead of keeping the canceled prompt's.
it("O9: a prompt canceled before it is sent leaves the automatic thinking level for the next prompt to classify", async () => {
	let canceled: Promise<void> | undefined;
	let unsubscribe: (() => void) | undefined;
	const { requests, resolved } = await autoThinkingRequests("claude-sonnet-4-5", "claude-opus-5-5", ["low", "high"], {
		beforePrompts: session => {
			unsubscribe = session.subscribe(event => {
				if (event.type === "thinking_level_changed" && !canceled) canceled = session.abort();
			});
		},
		betweenPrompts: async () => {
			unsubscribe?.();
			await canceled;
		},
	});

	// Precondition: the canceled prompt never reached the provider.
	expect(requests).toHaveLength(1);
	expect(resolved[1]).toBe(ThinkingLevel.High);
}, 60_000);

// claude-opus-5-5 takes per-message effort: the second prompt's level goes out after the newest content, and the request
// keeps the first's effort, so `auto` follows each prompt there.
it("O9: the automatic thinking level follows each prompt on a model with a per-message effort control", async () => {
	const { requests, resolved } = await autoThinkingRequests("claude-opus-5-5", "claude-sonnet-4-5", ["low", "high"]);

	expect(resolved).toEqual([ThinkingLevel.Low, ThinkingLevel.High]);
	expect(requests).toHaveLength(2);
	expectEachContinuesWithSettings(requests);
	const highControl = { role: "system", content: [], output_config: { effort: "high" } };
	expect(requests[1]?.messages.filter(message => message.role === "system")).toEqual([highControl]);
}, 60_000);

// A session switch that rolls back must restore the ordinary `auto` thinking baseline, rather than dropping it for the
// still-live session. The switch fails at its last step that rolls back, the advisor spend hand-over in its publish
// step: by then it has set the fallback model and the target's thinking selector (the `high` default, as the target
// records none). An `onModelFallback` callback that throws does not roll a switch back: it runs after the rollback
// window, so that switch stays on the target with the target's selector.
it("O9: a rolled-back session switch restores the ordinary auto thinking baseline", async () => {
	using dir = TempDir.createSync("@pi-prefix-causes-switch-rollback-");
	await Bun.write(
		dir.join("models.yml"),
		`${gatewayModelsYml()}      - {id: claude-sonnet-4-5, name: Claude Sonnet 4.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 64000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}\n`,
	);
	const answers: Array<string | null> = ["low", "high"];
	const { requests, restore } = mockGatewayFetch(turn => {
		const sent = requests[turn - 1];
		if (sent && "model" in sent && sent.model === "claude-opus-5-5") {
			const nextLevel = answers.shift();
			return streamedAnswer(
				turn,
				{ type: "text", text: "" },
				[{ type: "text_delta", text: nextLevel ?? "high" }],
				"end_turn",
			);
		}
		return answer(turn, { cacheWriteTokens: 100 });
	});
	const authStorage = createInMemoryAuthStorage();
	try {
		const sessionsDir = dir.join("sessions");
		const targetSessionFile = dir.join("target-rollback.jsonl");
		const savedAt = "2026-06-01T00:00:00.000Z";
		await Bun.write(
			targetSessionFile,
			`${[
				{ type: "session", version: 3, id: "saved-rollback-target", timestamp: savedAt, cwd: dir.path() },
				{
					type: "model_change",
					id: "model",
					parentId: null,
					timestamp: savedAt,
					model: "anthropic/missing-model-for-rollback",
					role: "default",
				},
				{
					type: "message",
					id: "user",
					parentId: "model",
					timestamp: savedAt,
					message: { role: "user", content: "Target session prompt", timestamp: Date.parse(savedAt) },
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);

		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), sessionsDir),
			authStorage,
			modelRegistry,
			hasUI: true,
			allowSessionModelFallback: true,
			settings: Settings.isolated({
				"providers.cacheRetention": "long",
				"retry.modelFallback": true,
				modelRoles: { judge: "anthropic/claude-opus-5-5" },
			}),
			model,
			thinkingLevel: AUTO_THINKING,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		const handOver = vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
			throw new Error("injected failure at the hand-over");
		});
		try {
			await session.prompt("Task 1");
			expect(session.autoResolvedThinkingLevel()).toBe(ThinkingLevel.Low);
			const thinking = () => ({
				configured: session.configuredThinkingLevel(),
				level: session.thinkingLevel,
				resolved: session.autoResolvedThinkingLevel(),
			});
			const before = {
				sessionFile: session.sessionFile,
				sessionId: session.sessionManager.getSessionId(),
				thinking: thinking(),
			};
			const fallbackWarnings: string[] = [];

			await expect(
				session.switchSession(targetSessionFile, {
					onModelFallback: warning => {
						fallbackWarnings.push(warning);
					},
				}),
			).rejects.toThrow("injected failure at the hand-over");

			// The switch reached its hand-over and rolled back: the session is on its own journal and id, the fallback
			// was never announced, and its thinking state is the one it had, the `low` auto baseline included.
			expect({
				handOvers: handOver.mock.calls.length,
				sessionFile: session.sessionFile,
				sessionId: session.sessionManager.getSessionId(),
				fallbackWarnings,
				thinking: thinking(),
			}).toEqual({ handOvers: 1, ...before, fallbackWarnings: [] });

			// Ordinary turn after rollback must still keep the `low` auto baseline on claude-sonnet-4-5.
			await session.prompt("Task 2");
			expect(session.autoResolvedThinkingLevel()).toBe(ThinkingLevel.Low);
		} finally {
			handOver.mockRestore();
			await session.dispose();
		}

		const sonnetRequests = requests.filter(request => "model" in request && request.model === "claude-sonnet-4-5");
		expect(sonnetRequests).toHaveLength(2);
		const [first, second] = sonnetRequests;
		expect(second?.thinking).toEqual(first?.thinking);
	} finally {
		restore();
		authStorage.close();
	}
}, 60_000);
