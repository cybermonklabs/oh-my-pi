/** Handoff document generation. Committing the document as a compaction entry is owned by SessionMaintenance. */

import * as path from "node:path";
import { type Agent, type AgentMessage, resolveTelemetry, type StreamFn } from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	generateHandoffFromContext,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, DispatchHold, Message, Model, ServiceTier, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { logger, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { obfuscateProviderContext } from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { journalCompletion } from "./model-usage-journal";
import type { SessionManager } from "./session-manager";

import { cfgCompactionHandoffSaveToDisk, cfgCompactionHandoffTimeoutSeconds } from "./context-settings";

function createHandoffFileName(date = new Date()): string {
	const fileTimestamp = date.toISOString().replace(/[:.]/g, "-");
	return `handoff-${fileTimestamp}.md`;
}

function throwIfHandoffAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new CompactionCancelledError(undefined, { cause: signal.reason });
}

/** A fired deadline is a failure, not a cancel, so automatic maintenance moves on to its next method. */
function throwIfHandoffTimedOut(deadline: AbortSignal | undefined, timeoutSeconds: number): void {
	if (deadline?.aborted) {
		throw new Error(`Handoff timed out after ${timeoutSeconds}s (compaction.handoffTimeoutSeconds)`);
	}
}

/**
 * Request snapshot and cancellation owned by the compaction pass. The document's model is the route
 * {@link SessionHandoffHost.chooseSideRoute} chooses from the requested model.
 */
export interface HandoffGenerationOptions {
	signal: AbortSignal;
	messages?: readonly AgentMessage[];
	autoTriggered?: boolean;
	/** Sees every provider attempt's response, billed or failed, beside the spend journal. */
	onAttempt?: (message: AssistantMessage) => void;
	/**
	 * Whether the pass may still write: an idle pass whose lease was revoked has announced its end, so a reply that
	 * lands later is journaled nowhere. Unset, every attempt is journaled.
	 */
	mayJournal?: () => boolean;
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
	getPromptCacheKeyForModel(model: Model): string | undefined;

	obfuscateTextForProvider(text: string | undefined): string | undefined;
	convertMessagesToLlm(messages: AgentMessage[], signal: AbortSignal | undefined, model: Model): Promise<Message[]>;
	prepareSimpleStreamOptions(options: SimpleStreamOptions, provider?: string): SimpleStreamOptions;
	effectiveServiceTier(model: Model | undefined): ServiceTier | undefined;
	missingInstructionSectionNotices(messages: readonly AgentMessage[]): AgentMessage[];
	/** The hold of a request that sends `messages`, a copy of the conversation. */
	dispatchHold(signal: AbortSignal, messages: readonly AgentMessage[]): DispatchHold;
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
	 */
	async generateDocument(
		customInstructions: string | undefined,
		{ signal: cancelSignal, messages, autoTriggered, onAttempt, mayJournal }: HandoffGenerationOptions,
	): Promise<string | undefined> {
		const timeoutSeconds = cfgCompactionHandoffTimeoutSeconds.get(this.#host.settings);
		const deadline = timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
		// Every request step observes the deadline; cancellation checks keep reading
		// `cancelSignal` so only the caller's abort reports as a cancel.
		const signal = ptree.combineSignals(cancelSignal, deadline) ?? cancelSignal;
		try {
			throwIfHandoffAborted(cancelSignal);
			// The handoff starts from the requested model, as the next run does, and is built for the route chosen
			// for it before anything is built.
			const model = await this.#host.chooseSideRoute(signal);

			// Build the handoff request through the SAME pipeline a live turn uses
			// (`runEphemeralTurn` / `/btw` share it) so the oneshot reads the
			// provider prompt cache the main turn populated instead of cold-missing
			// the whole prefix: identical system prompt, normalized tools, and
			// transform-/obfuscation-matched message history via
			// `convertMessagesToLlm` + `buildSideRequestContext`, plus the live turn's
			// effective provider cache key with a unique side `sessionId` so
			// OpenAI/Codex append-only state never mixes with the live turn.
			const cacheSessionId = this.#host.sessionId();
			// The loop sends an explicit or model-gated Task key, falling back to
			// the provider session id; providers route on `promptCacheKey ?? sessionId`.
			// Both can diverge from this.#host.sessionId() (tan/subagent/shared sessions), so
			// mirror exactly what the live turn populated the cache under.
			const handoffPromptCacheKey = this.#host.getPromptCacheKeyForModel(model) ?? this.#host.agent.sessionId;
			const handoffPromptText = renderHandoffPrompt(this.#host.obfuscateTextForProvider(customInstructions));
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
			const journal = journalCompletion(this.#host.sessionManager, {
				purpose: "compaction:handoff",
				usageOnly: true,
			});
			const apiKey = await this.#host.modelRegistry.getApiKey(model, cacheSessionId);
			if (!apiKey) throw new Error(`No API key for ${model.provider}`);
			const handoffLlmMessages = await this.#host.convertMessagesToLlm(handoffSnapshot, signal, model);
			const handoffContext = await this.#host.agent.buildSideRequestContext(handoffLlmMessages, { model }, signal);
			const handoffStreamOptions = this.#host.prepareSimpleStreamOptions(
				{
					apiKey: this.#host.modelRegistry.resolver(model, cacheSessionId),
					sessionId: `${cacheSessionId}:side:${Snowflake.next()}`,
					promptCacheKey: handoffPromptCacheKey,
					preferWebsockets: false,
					serviceTier: this.#host.effectiveServiceTier(model),
					hideThinkingSummary: this.#host.agent.hideThinkingSummary,
					// The live turn's thinking settings: providers key the cached conversation on them (Anthropic's
					// thinking parameters, OpenAI's `reasoning.effort`). The side stream adds the main loop's budgets.
					reasoning: this.#host.agent.state.thinkingLevel,
					disableReasoning: this.#host.agent.state.disableReasoning,
					initiatorOverride: "agent",
					beforeDispatch: this.#host.dispatchHold(signal, handoffSnapshot),
					signal,
				},
				model.provider,
			);
			throwIfHandoffAborted(cancelSignal);
			const handoffText = await generateHandoffFromContext(
				obfuscateProviderContext(this.#host.obfuscator(), handoffContext),
				model,
				{
					streamOptions: handoffStreamOptions,
					completeImpl: async (requestModel, requestContext, requestOptions) => {
						const stream = await this.#host.sideStreamFn(requestModel, requestContext, requestOptions);
						const message = await stream.result();
						// One call per provider attempt, so a retried or failed one is billed too.
						if (mayJournal?.() !== false) journal?.(message);
						onAttempt?.(message);
						return message;
					},
					telemetry: resolveTelemetry(this.#host.agent.telemetry, cacheSessionId),
				},
			);

			throwIfHandoffAborted(cancelSignal);
			// An aborted stream returns its partial text; never validate or commit it.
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
				// Auto-handoff is best-effort: maintenance can try the next method
				// without committing a document that replaces the user's goal.
				if (autoTriggered) {
					return undefined;
				}
				throw new Error(`Handoff generation produced ${failure}`);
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
