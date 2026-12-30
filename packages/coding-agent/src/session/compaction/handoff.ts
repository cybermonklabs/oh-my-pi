/**
 * Handoff document compaction driver (`handoff`).
 *
 * Reads the active model's cached conversation prefix (`requiresWarmPrefix: true`)
 * via a cache-friendly oneshot LLM call so idle compaction fires on the idle
 * timer before prompt-cache expiry. Committing the resulting document as a
 * compaction entry is owned by `SessionMaintenance`.
 */

import * as path from "node:path";
import { type Agent, type AgentMessage, resolveTelemetry, type StreamFn } from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	generateHandoffFromContext,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { assignedHandoffSession } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
import type { AssistantMessage, Message, Model, ServiceTier, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
=======
import type { AssistantMessage, Message, Model, ServiceTier, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
import { logger, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import { obfuscateProviderContext } from "../../secrets/message-transform";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { cfgCompactionHandoffSaveToDisk, cfgCompactionHandoffTimeoutSeconds } from "../context-settings";
import { journalCompletion } from "../model-usage-journal";
import type { SessionManager } from "../session-manager";

function createHandoffFileName(date = new Date()): string {
	const fileTimestamp = date.toISOString().replace(/[:.]/g, "-");
	return `handoff-${fileTimestamp}.md`;
}

function throwIfHandoffAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new CompactionCancelledError(undefined, { cause: signal.reason });
}

/**
 * A handoff outlived `compaction.handoffTimeoutSeconds`. A failure, not a cancel, so automatic maintenance
 * moves on to its next method; typed because, unlike a transport timeout, a retry would run as long again.
 */
export class HandoffTimeoutError extends Error {
	constructor(timeoutSeconds: number) {
		super(`Handoff timed out after ${timeoutSeconds}s (compaction.handoffTimeoutSeconds)`);
		this.name = "HandoffTimeoutError";
	}
}

<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
function throwIfHandoffTimedOut(deadline: AbortSignal | undefined, timeoutSeconds: number): void {
	if (deadline?.aborted) throw new HandoffTimeoutError(timeoutSeconds);
}

/** Request snapshot and cancellation owned by the compaction pass. */
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
/** Request snapshot and cancellation owned by the compaction pass. */
=======
/**
 * Request snapshot and cancellation owned by the compaction pass. The document's model is the route
 * {@link SessionHandoffHost.chooseSideRoute} chooses from the requested model.
 */
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
export interface HandoffGenerationOptions {
	signal: AbortSignal;
	messages?: readonly AgentMessage[];
	autoTriggered?: boolean;
	/**
	 * The conversation sits between turns and waits for this pass, so a model whose `handoff-session` is
	 * "live" may take the handoff on the conversation's own provider session.
	 */
	betweenTurns?: boolean;
	/** Sees every provider attempt's response, billed or failed, beside the spend journal. */
	onAttempt?: (message: AssistantMessage) => void;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionHandoffHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sideStreamFn: StreamFn;
	/**
	 * The route a side request of the session's conversation goes to: the router's choice from the session's
	 * requested model (not the route that served the last run), made before the request is built (it waits within
	 * `retry.maxDelayMs`; past it, a `ModelCooldownError`). It throws, and nothing is sent, when no route can serve
	 * and the requested model lacks more than a key (the turn's own tests pass it over).
	 */
	chooseSideRoute(signal?: AbortSignal): Promise<Model>;
	obfuscator(): SecretObfuscator | undefined;
	sessionId(): string;
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
	getPromptCacheKeyForModel(model: Model): string | undefined;
	baseSystemPrompt(): string[];
=======
	getPromptCacheKeyForModel(model: Model): string | undefined;

>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
	obfuscateTextForProvider(text: string | undefined): string | undefined;
	convertMessagesToLlm(messages: AgentMessage[], signal: AbortSignal | undefined, model: Model): Promise<Message[]>;
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
	/** See `AgentSession.sideRequestOptions`. */
	sideRequestOptions(model: Model, sessionId: string, request?: SimpleStreamOptions): SimpleStreamOptions;
	/** See `AgentSession.prepareConversationRequest`. */
	prepareConversationRequest(
		model: Model,
		context: Context,
		options: SimpleStreamOptions,
	): { context: Context; options: SimpleStreamOptions };
	/** See `AgentSession.releaseSideSession`. */
	releaseSideSession(sessionId: string): void;
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
	prepareSimpleStreamOptions(options: SimpleStreamOptions, provider?: string): SimpleStreamOptions;
	effectiveServiceTier(model: Model | undefined): ServiceTier | undefined;
=======
	prepareSimpleStreamOptions(options: SimpleStreamOptions, provider?: string): SimpleStreamOptions;
	effectiveServiceTier(model: Model | undefined): ServiceTier | undefined;
	missingInstructionSectionNotices(messages: readonly AgentMessage[]): AgentMessage[];
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
}

/** Generates handoff documents with a cache-friendly oneshot LLM call. */
export class SessionHandoff {
	readonly #host: SessionHandoffHost;

	constructor(host: SessionHandoffHost) {
		this.#host = host;
	}

	/**
	 * Generate a handoff document with a oneshot LLM call.
	 *
	 * The request is built through the same pipeline a live turn uses so the
	 * oneshot reads the provider prompt cache the main turn populated. The
	 * caller (SessionMaintenance) commits the returned document as a compaction
	 * entry; this method rewrites no history.
	 *
	 * Auto generation returns undefined for unusable output so maintenance can try its next method.
	 *
	 * On the live session the provider sees a turn this transcript never gets. The transcript wins: later
	 * requests never carry that turn, and a host that opted in rebuilds from their history.
	 */
	async generateDocument(
		customInstructions: string | undefined,
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
		{ model, signal: cancelSignal, messages, autoTriggered, betweenTurns, onAttempt }: HandoffGenerationOptions,
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
		{ model, signal: cancelSignal, messages, autoTriggered, onAttempt }: HandoffGenerationOptions,
=======
		{ signal: cancelSignal, messages, autoTriggered, onAttempt }: HandoffGenerationOptions,
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
	): Promise<string | undefined> {
		const timeoutSeconds = cfgCompactionHandoffTimeoutSeconds.get(this.#host.settings);
		const deadline = timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
		const signal = ptree.combineSignals(cancelSignal, deadline) ?? cancelSignal;
		try {
			throwIfHandoffAborted(cancelSignal);
			// The handoff starts from the requested model, as the next run does, and is built for the route chosen
			// for it before anything is built.
			const model = await this.#host.chooseSideRoute(signal);

			const cacheSessionId = this.#host.sessionId();
			const handoffPromptText = renderHandoffPrompt(this.#host.obfuscateTextForProvider(customInstructions));
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
			const handoffPrompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: handoffPromptText }],
				attribution: "agent",
				timestamp: Date.now(),
			};
			markSideRequestStart(handoffPrompt);
			const handoffSnapshot: AgentMessage[] = [...(messages ?? this.#host.agent.state.messages), handoffPrompt];
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
			const handoffSnapshot: AgentMessage[] = [
				...(messages ?? this.#host.agent.state.messages),
				{
					role: "user",
					content: [{ type: "text", text: handoffPromptText }],
					attribution: "agent",
					timestamp: Date.now(),
				},
			];
			// Every handoff document is committed as a compaction entry.
=======
			const history = messages ?? this.#host.agent.state.messages;
			const handoffSnapshot: AgentMessage[] = [
				...history,
				...this.#host.missingInstructionSectionNotices(history),
				{
					role: "user",
					content: [{ type: "text", text: handoffPromptText }],
					attribution: "agent",
					timestamp: Date.now(),
				},
			];
			// Every handoff document is committed as a compaction entry.
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
			const journal = journalCompletion(this.#host.sessionManager, {
				purpose: "compaction:handoff",
				usageOnly: true,
			});
			const apiKey = await this.#host.modelRegistry.getApiKey(model, cacheSessionId);
			if (!apiKey) throw new Error(`No API key for ${model.provider}`);
			const handoffLlmMessages = await this.#host.convertMessagesToLlm(handoffSnapshot, signal, model);
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
			// The live system prompt and request shaping, as the main turn sends them: the handoff is one
			// more turn over the same prefix.
			const onActiveModel = modelsAreEqual(model, this.#host.agent.state.model);
			// The id main turns send, which a host may set apart from the session's own.
			const liveSessionId =
				betweenTurns && onActiveModel && assignedHandoffSession(model) === "live"
					? this.#host.agent.sessionId
					: undefined;
			const requestSessionId = liveSessionId ?? `${cacheSessionId}:side:${Snowflake.next()}`;
			const handoffRequest = this.#host.prepareConversationRequest(
				model,
				await this.#host.agent.buildSideRequestContext(handoffLlmMessages, undefined, signal, model),
				this.#host.sideRequestOptions(model, requestSessionId, {
					// Never a main turn, even on the live session: it must not advance the conversation's controls.
					cursorRole: "fork",
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
			// Base system prompt, not a per-turn `before_agent_start` hook override —
			// the document seeds the post-compaction context and must not carry
			// prompt-specific hook state.
			const handoffContext = await this.#host.agent.buildSideRequestContext(
				handoffLlmMessages,
				this.#host.baseSystemPrompt(),
				signal,
			);
			const handoffStreamOptions = this.#host.prepareSimpleStreamOptions(
				{
					apiKey: this.#host.modelRegistry.resolver(model, cacheSessionId),
					sessionId: `${cacheSessionId}:side:${Snowflake.next()}`,
					promptCacheKey: handoffPromptCacheKey,
=======
			const handoffContext = await this.#host.agent.buildSideRequestContext(handoffLlmMessages, { model }, signal);
			const handoffStreamOptions = this.#host.prepareSimpleStreamOptions(
				{
					apiKey: this.#host.modelRegistry.resolver(model, cacheSessionId),
					sessionId: `${cacheSessionId}:side:${Snowflake.next()}`,
					parentSessionId: cacheSessionId,
					promptCacheKey: handoffPromptCacheKey,
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
					preferWebsockets: false,
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
					serviceTier: this.#host.effectiveServiceTier(model),
					hideThinkingSummary: this.#host.agent.hideThinkingSummary,
=======
					serviceTier: this.#host.effectiveServiceTier(model),
					hideThinkingSummary: this.#host.agent.hideThinkingSummary,
					// The live turn's thinking settings: providers key the cached conversation on them (Anthropic's
					// thinking parameters, OpenAI's `reasoning.effort`). The side stream adds the main loop's budgets.
					reasoning: this.#host.agent.state.thinkingLevel,
					disableReasoning: this.#host.agent.state.disableReasoning,
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts
					initiatorOverride: "agent",
					signal,
				}),
			);
			throwIfHandoffAborted(cancelSignal);
			let handoffText: string;
			try {
				handoffText = await generateHandoffFromContext(
					obfuscateProviderContext(this.#host.obfuscator(), handoffRequest.context),
					model,
					{
						streamOptions: handoffRequest.options,
						completeImpl: async (requestModel, requestContext, requestOptions) => {
							const stream = await this.#host.sideStreamFn(requestModel, requestContext, requestOptions);
							const message = await stream.result();
							journal?.(message);
							onAttempt?.(message);
							return message;
						},
						telemetry: resolveTelemetry(this.#host.agent.telemetry, cacheSessionId),
						thinkingLevel: this.#host.thinkingLevel(),
						// One more turn over the live conversation: keep its reasoning.
						conversationShaped: onActiveModel,
						liveSession: liveSessionId !== undefined,
					},
<<<<<<< HEAD:packages/coding-agent/src/session/compaction/handoff.ts
				);
			} finally {
				// The live session belongs to the conversation: releasing it could delete the host's copy.
				if (liveSessionId === undefined) this.#host.releaseSideSession(requestSessionId);
			}
||||||| 571236a1085b:packages/coding-agent/src/session/session-handoff.ts
					telemetry: resolveTelemetry(this.#host.agent.telemetry, cacheSessionId),
					// Honor the user's /model thinking selection on the handoff path.
					// Clamped per-model inside generateHandoffFromContext via
					// resolveCompactionEffort so unsupported-effort models don't trip
					// requireSupportedEffort.
					thinkingLevel: this.#host.thinkingLevel(),
				},
			);
=======
					telemetry: resolveTelemetry(this.#host.agent.telemetry, cacheSessionId),
				},
			);
>>>>>>> 899836acd5f0:packages/coding-agent/src/session/session-handoff.ts

			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			const failure = !handoffText?.trim()
				? "no content"
				: !/^## Goal[ \t]*\r?$/m.test(handoffText)
					? "an invalid document"
					: undefined;
			if (failure) {
				logger.warn(`Handoff generation produced ${failure}`, {
					providerSessionId: cacheSessionId,
					autoTriggered: autoTriggered ?? false,
				});
				if (autoTriggered) {
					return undefined;
				}
				// Another answer to the same request can be a document.
				throw AIError.attach(
					new Error(`Handoff generation produced ${failure}`),
					AIError.create(AIError.Flag.Transient),
				);
			}

			if (autoTriggered && cfgCompactionHandoffSaveToDisk.get(this.#host.settings)) {
				const artifactsDir = this.#host.sessionManager.getArtifactsDir();
				if (artifactsDir) {
					const handoffFilePath = path.join(artifactsDir, createHandoffFileName());
					try {
						await Bun.write(handoffFilePath, `${handoffText}\n`);
					} catch (error) {
						logger.warn("Failed to save handoff document to disk", {
							path: handoffFilePath,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				} else {
					logger.debug("Skipping handoff document save because session is not persisted");
				}
			}

			throwIfHandoffAborted(cancelSignal);
			return handoffText;
		} catch (error) {
			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			throw error;
		}
	}
}
