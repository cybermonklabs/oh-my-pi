/**
 * A model on another API is another route, even under the same provider/id: per-message effort, the prompt cache, the
 * replayed thinking signatures and a refusal's fallback credit belong to the route. The effort controls
 * (`ModelControls`), the input-thinking commit (`AgentSession`) and the retry walk (`TurnRecovery`) compare routes with
 * the API.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, type PreparedInputThinking } from "@oh-my-pi/pi-agent-core";
import type { AnthropicFallbackCreditHandle, AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	type InputThinkingCandidate,
	ModelControls,
	type ModelControlsHost,
} from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { ModelRouter, type RouteAnswer, type RouteCandidate } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { ConversationEdits } from "@oh-my-pi/pi-coding-agent/session/selection/conversation";
import type { SelectionIntent, SelectionOutcome, Ticket } from "@oh-my-pi/pi-coding-agent/session/selection/types";
import { EffortStateWriter } from "@oh-my-pi/pi-coding-agent/session/selection/writers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { promptCacheModelKey } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { contentText, TAG, TARGET } from "../fixtures/queued-withdrawal";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

/** The key every provider of these tests serves, kept out of an `apiKey:` assignment the leak check reads. */
function runtimeKey(): string {
	return "test-key";
}

/** `model`'s provider/id on the OpenAI Completions API: the same name, another route. */
function onOtherApi(model: Model): Model {
	expect(model.api).not.toBe("openai-completions");
	return { ...model, api: "openai-completions" } as Model;
}

// Claude Sonnet 5.5 takes per-message effort (`compat.supportsPerMessageEffort`), so `chillax` applies to it.
const PER_MESSAGE = bundled("anthropic", "claude-sonnet-5-5");

/** A host member these rows never reach: typed as the host declares it, absent at run time. */
function unreached<T>(): T {
	return undefined as T;
}

describe("ModelControls compares an input's effort route with the API", () => {
	function controlsOn(model: () => Model): ModelControls {
		// The host's commit point, reduced to its effort state: an effort-only choice writes the state the controls
		// derive for it in one step and moves the selection generation. These controls run a pinned level, so no
		// `auto` resolution is written.
		const effort = new EffortStateWriter();
		let generation = 0;
		// Typed as the host, not cast to it: a member the host gains (a record writer, say) fails this fake's types
		// rather than its first call at run time.
		const host: ModelControlsHost = {
			agent: unreached(),
			settings: unreached(),
			modelRegistry: unreached(),
			sessionManager: unreached(),
			providerSessionState: unreached(),
			model,
			sessionId: unreached(),
			promptGeneration: () => 0,
			effort: () => effort.fields,
			select: unreached(),
			selectNow: (intent: SelectionIntent): SelectionOutcome => {
				if (intent.effort?.kind !== "set") throw new Error("Expected an effort-only choice");
				effort.restore(controls.effortChange(intent.effort.level).snapshot);
				generation++;
				return { kind: "committed", generation, route: { installed: model() }, failuresAfterCommit: [] };
			},
			// A ticket is minted only by the commit point; these rows read its generation alone.
			ticket: () => ({ generation }) as Ticket,
			resolveEffort: () => false,
			clearInheritedProviderPromptCacheKey: () => {},
			magicKeywordEnabled: () => true,
			emitNotice: () => {},
		};
		const controls = new ModelControls(host, {});
		effort.restore(controls.initialThinkingSnapshot(Effort.High));
		return controls;
	}

	function stageChillax(controls: ModelControls): InputThinkingCandidate {
		let staged: InputThinkingCandidate | undefined;
		expect(controls.applyChillax("chillax", candidate => (staged = candidate))).toBe(true);
		if (!staged) throw new Error("Expected a staged chillax candidate");
		expect(staged).toMatchObject({ model: PER_MESSAGE, effort: Effort.Low });
		return staged;
	}

	it("applies a staged effort to its own route (control)", () => {
		const controls = controlsOn(() => PER_MESSAGE);
		const staged = stageChillax(controls);
		expect(controls.applyInputThinking(staged, PER_MESSAGE)).toBe(true);
		expect(controls.thinkingLevel).toBe(Effort.Low);
	});

	it("does not apply a staged effort to a request on another API of its model", () => {
		const controls = controlsOn(() => PER_MESSAGE);
		const staged = stageChillax(controls);
		expect(controls.applyInputThinking(staged, onOtherApi(PER_MESSAGE))).toBe(false);
		expect(controls.thinkingLevel).toBe(Effort.High);
	});

	it("does not apply a staged effort once the requested model moved to another API", () => {
		let requested = PER_MESSAGE;
		const controls = controlsOn(() => requested);
		const staged = stageChillax(controls);
		// A refit to the registry's row on another API (`#refreshRequestedModel`) keeps the effort selection.
		requested = onOtherApi(PER_MESSAGE);
		expect(controls.applyInputThinking(staged, PER_MESSAGE)).toBe(false);
		expect(controls.thinkingLevel).toBe(Effort.High);
	});

	it("does not stage a redelivered input again on another API of the model it was staged on", () => {
		let requested = PER_MESSAGE;
		const controls = controlsOn(() => requested);
		const previous = stageChillax(controls);
		requested = onOtherApi(PER_MESSAGE);
		const stage = vi.fn();
		expect(controls.applyChillax("chillax", stage, previous)).toBe(false);
		expect(stage).not.toHaveBeenCalled();
	});

	it("stages a redelivered input again on the model it was staged on (control)", () => {
		const controls = controlsOn(() => PER_MESSAGE);
		const previous = stageChillax(controls);
		const stage = vi.fn();
		expect(controls.applyChillax("chillax", stage, previous)).toBe(true);
		expect(stage).toHaveBeenCalledTimes(1);
	});
});

describe("AgentSession commits an input's effort only for a request on the agent's route", () => {
	let session: AgentSession | undefined;
	let auth: AuthStorage | undefined;
	let temp: TempDir | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			auth?.close();
			await temp?.remove();
			session = undefined;
			auth = undefined;
			temp = undefined;
		}
	});

	it.each([
		{ request: "the agent's own route", otherApi: false },
		{ request: "the agent's model on another API", otherApi: true },
	])("commits a staged chillax for a request on $request", async ({ otherApi }) => {
		const firstRequest = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		temp = TempDir.createSync("@pi-route-identity-commit-");
		auth = await AuthStorage.create(":memory:");
		auth.keys.setRuntime("anthropic", runtimeKey());
		const responses: MockHandler[] = [
			async () => {
				firstRequest.resolve();
				await releaseFirst.promise;
				return { content: ["first response"] };
			},
		];
		const mock = createMockModel({ responses, handler: { content: ["done"] } });
		const agent = new Agent({
			getApiKey: () => runtimeKey(),
			initialState: { model: PER_MESSAGE, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(temp.path()),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
			modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
			thinkingLevel: Effort.High,
		});
		agent.setSteeringMode("all");
		const relaxText = `${TARGET}, chillax`;
		const commit = agent.commitInputThinking;
		if (!commit) throw new Error("Expected the session's input-thinking commit");
		// The request that carries the staged steer goes out as the agent's model, or as its row on another API.
		const committed: Array<PreparedInputThinking | undefined> = [];
		agent.commitInputThinking = (messages: readonly Message[], model: Model) => {
			const carriesSteer = messages.some(message => contentText(message).includes(relaxText));
			const result = commit(messages, carriesSteer && otherApi ? onOtherApi(model) : model);
			if (carriesSteer) committed.push(result);
			return result;
		};
		const running = agent.prompt("first task");
		try {
			await withTimeout(firstRequest.promise, 2_000, "the first request did not reach the provider");
			await session.prompt(relaxText, { streamingBehavior: "steer", tag: TAG });
			releaseFirst.resolve();
			await running;
			await session.waitForIdle();
			expect(committed.length).toBeGreaterThan(0);
			if (otherApi) {
				expect(committed[0]).toBeUndefined();
				expect(session.thinkingLevel).toBe(Effort.High);
			} else {
				expect(committed[0]).toMatchObject({ reasoning: Effort.Low });
				expect(session.thinkingLevel).toBe(Effort.Low);
			}
		} finally {
			releaseFirst.resolve();
			agent.commitInputThinking = commit;
			await running;
		}
	});
});

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantTurn(
	model: Model,
	content: AssistantMessage["content"],
	error?: Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: error ? "error" : "stop",
		timestamp: Date.now(),
		...error,
	};
}

describe("TurnRecovery compares a route with the API", () => {
	let temp: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;

	afterEach(() => {
		auth?.close();
		temp?.removeSync();
	});

	async function recoveryServing(
		serving: Model,
		messages: AgentMessage[],
		fallbackChains: Record<string, string[]>,
		maxRetries?: number,
	): Promise<{ recovery: TurnRecovery; answers: RouteAnswer<RouteCandidate>[] }> {
		temp = TempDir.createSync("@pi-route-identity-recovery-");
		auth = await AuthStorage.create(temp.join("auth.db"));
		auth.keys.setRuntime("anthropic", runtimeKey());
		registry = new ModelRegistry(auth, temp.join("models.yml"), { settings: Settings.isolated() });
		const settings = Settings.isolated({
			"retry.baseDelayMs": 1,
			"retry.usageAwareFallback": false,
			"retry.fallbackChains": fallbackChains,
			...(maxRetries === undefined ? {} : { "retry.maxRetries": maxRetries }),
		});
		const router = new ModelRouter({ registry, settings });
		const answers: RouteAnswer<RouteCandidate>[] = [];
		const choose = router.choose.bind(router);
		router.choose = (async request => {
			const answer = await choose(request);
			answers.push(answer as RouteAnswer<RouteCandidate>);
			return answer;
		}) as typeof router.choose;
		const agentState = { messages };
		const agent = {
			state: agentState,
			replaceMessages(next: AgentMessage[]) {
				agentState.messages = next;
			},
		} as never;
		const host: TurnRecoveryHost = {
			agent,
			conversation: new ConversationEdits(agent, () => {}),
			sessionManager: {
				getLastModelChangeRole: () => undefined,
				getBranch: () => [],
				getBranchView: () => [],
				getSessionId: () => "test-session",
			} as never,
			persistedAssistantEntryId: () => undefined,
			settings,
			modelRegistry: registry,
			configWarnings: [],
			model: () => serving,
			requestedModel: () => serving,
			modelRouter: () => router,
			contextFitsModel: () => true,
			getContextUsage: () => undefined,
			textOutputCommitted: () => true,
			thinkingLevel: () => undefined,
			configuredThinkingLevel: () => undefined,
			setThinkingLevel: () => {},
			thinkingLevelCeiling: () => undefined,
			isDisposed: () => false,
			isStreaming: () => false,
			isCompacting: () => false,
			stopEnded: () => false,
			activeRunGeneration: () => 0,
			streamingEditAbortTriggered: () => false,
			promptGeneration: () => 0,
			promptSequence: () => 0,
			sessionId: () => "test-session",
			sendFromCommitted: () => Promise.reject(new Error("no request is built in this test")),
			emitSessionEvent: async () => {},
			scheduleAgentContinue: () => {},
			waitForSessionMessagePersistence: async () => {},
			appendSessionMessage: () => {},
			sessionMessageAlreadyPersisted: () => false,
			resolveActiveEditMode: () => "hashline",
			syncAfterModelChange: async () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemReset: async () => ({ restored: false }),
			runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
			shakeForRequestBodyReadTimeout: async () => false,
			withBashBranchTransition: <T>(operation: () => T): T => operation(),
		};
		return { recovery: new TurnRecovery(host), answers };
	}

	describe("a same-model retry holds a same-provider Anthropic model only on the API that signed the thinking", () => {
		const signer = bundled("anthropic", "claude-sonnet-4-5");
		const sibling = bundled("anthropic", "claude-opus-4-5");
		const chains = { [`${signer.provider}/${signer.id}`]: [`${sibling.provider}/${sibling.id}`] };
		const signed = assistantTurn(signer, [
			{ type: "thinking", thinking: "Signed Sonnet reasoning.", thinkingSignature: "sonnet-signature" },
			{ type: "text", text: "Seeded turn" },
		]);

		async function walkAfterTransientFailure(serving: Model) {
			const { recovery, answers } = await recoveryServing(serving, [signed], chains);
			const failed = assistantTurn(serving, [], { errorMessage: "503 overloaded_error: provider returned error" });
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			expect(answers.length).toBeGreaterThan(0);
			return { answer: answers.at(-1), holds: recovery.routeHolds() };
		}

		it("holds the sibling while the signer's own route is retried (control)", async () => {
			const { answer, holds } = await walkAfterTransientFailure(signer);
			expect(answer?.kind).toBe("none");
			expect(holds.heldRoutes).toEqual([]);
		});

		it("walks to the sibling when the retried route is the signer's model on another API", async () => {
			// The host stamps the signed reply with the key of the route it went out on.
			const stamped: AssistantMessage = { ...signed, promptCacheModelKey: promptCacheModelKey(signer, undefined) };
			const serving = onOtherApi(signer);
			const { recovery, answers } = await recoveryServing(serving, [stamped], chains);
			const failed = assistantTurn(serving, [], { errorMessage: "503 overloaded_error: provider returned error" });
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			const answer = answers.at(-1);
			expect(answer?.kind).toBe("model");
			expect(answer?.kind === "model" ? answer.candidate.model : undefined).toBe(sibling);
			expect(recovery.routeHolds().heldRoutes).toEqual([`${signer.provider}/${signer.id}`]);
		});

		// A turn records the API its request went out on: Kimi Code's reply is on Anthropic messages under an
		// OpenAI-completions catalog row, and its own route's retry still holds a same-provider Anthropic model.
		it("holds the sibling while a wrapper transport's own route is retried (wrapper control)", async () => {
			const kimi = bundled("kimi-code", "k3");
			const kimiSibling = { ...kimi, id: "k3-messages", name: "K3 messages", api: "anthropic-messages" } as Model;
			const kimiSigned: AssistantMessage = {
				...assistantTurn(kimi, [
					{ type: "thinking", thinking: "Signed K3 reasoning.", thinkingSignature: "k3-signature" },
					{ type: "text", text: "Seeded turn" },
				]),
				api: "anthropic-messages",
				promptCacheModelKey: promptCacheModelKey(kimi, undefined),
			};
			const { recovery, answers } = await recoveryServing(kimi, [kimiSigned], {
				[`${kimi.provider}/${kimi.id}`]: [`${kimiSibling.provider}/${kimiSibling.id}`],
			});
			auth.keys.setRuntime("kimi-code", runtimeKey());
			registry.registerProvider("kimi-code", {
				baseUrl: kimi.baseUrl,
				apiKey: runtimeKey(),
				models: [kimi, kimiSibling].map(model => ({ ...model, contextWindow: 262_144, maxTokens: 32_000 })),
			});
			const failed = assistantTurn(kimi, [], { errorMessage: "503 overloaded_error: provider returned error" });
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			expect(answers.at(-1)?.kind).toBe("none");
			expect(recovery.routeHolds().heldRoutes).toEqual([]);
		});
	});

	describe("a refusal's fallback credit redeems only on its target route", () => {
		const refused = bundled("anthropic", "claude-fable-5");
		const target = bundled("anthropic", "claude-opus-4-8");
		const chains = { [`${refused.provider}/${refused.id}`]: [`${target.provider}/${target.id}`] };
		const handle: AnthropicFallbackCreditHandle = {
			token: "fct_route_identity",
			prefillClaim: true,
			params: {
				model: refused.id,
				messages: [{ role: "user", content: "Test prompt" }],
				max_tokens: 1024,
				stream: true,
			},
			betas: ["fallback-credit-2026-06-01"],
			expiresAt: Date.now() + 600_000,
		};

		/** Walks a refusal on Fable to Opus 4.8, the credit's catalog target, which queues the credit for it. */
		async function creditQueuedForTarget(): Promise<TurnRecovery> {
			// No same-model refusal retry is left (`retry.maxRetries: 0`), so the refusal walks at once.
			const { recovery, answers } = await recoveryServing(refused, [], chains, 0);
			const failed = assistantTurn(refused, [], {
				errorMessage: "Refusal (cyber): Classifier declined this turn.",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined this turn." },
				fallbackCreditHandle: { ...handle, expiresAt: Date.now() + 600_000 },
			} as Partial<AssistantMessage>);
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			const answer = answers.at(-1);
			expect(answer?.kind === "model" ? answer.candidate.model : undefined).toBe(target);
			return recovery;
		}

		it("hands the credit to a request on its target route (control)", async () => {
			const recovery = await creditQueuedForTarget();
			expect(recovery.consumeActiveFallbackCreditRedemption(target)?.token).toBe(handle.token);
		});

		it("keeps the credit from a request on the target's model on another API", async () => {
			const recovery = await creditQueuedForTarget();
			expect(recovery.consumeActiveFallbackCreditRedemption(onOtherApi(target))).toBeUndefined();
			expect(recovery.consumeActiveFallbackCreditRedemption(target)?.token).toBe(handle.token);
		});

		it.each([
			{ installed: "the target route", otherApi: false },
			{ installed: "the target's model on another API", otherApi: true },
		])("keeps the credit only while the run installed $installed", async ({ otherApi }) => {
			const recovery = await creditQueuedForTarget();
			await recovery.onRouteInstalled(refused, otherApi ? onOtherApi(target) : target, refused, () => true);
			const redeemed = recovery.consumeActiveFallbackCreditRedemption(target);
			if (otherApi) expect(redeemed).toBeUndefined();
			else expect(redeemed?.token).toBe(handle.token);
		});
	});
});
