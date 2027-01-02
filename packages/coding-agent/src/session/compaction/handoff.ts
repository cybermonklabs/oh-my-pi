/**
 * Handoff document compaction driver (`handoff`).
 *
 * Reads the active model's cached conversation prefix (`requiresWarmPrefix: true`)
 * via a cache-friendly oneshot LLM call so idle compaction fires on the idle
 * timer before prompt-cache expiry. Committing the resulting document as a
 * compaction entry is owned by `SessionMaintenance`.
 */

import * as path from "node:path";
import {
	type Agent,
	type AgentMessage,
	resolveTelemetry,
	type StreamFn,
	type ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	generateHandoffFromContext,
	HandoffLengthError,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { assignedHandoffSession } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import { obfuscateProviderContext } from "../../secrets/message-transform";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { cfgCompactionHandoffSaveToDisk, cfgCompactionHandoffTimeoutSeconds } from "../context-settings";
import { type CompletionJournal, journalCompletion } from "../model-usage-journal";
import type { SessionManager } from "../session-manager";
import { completeSideRequest, type ProviderSilence } from "./provider-silence";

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

function throwIfHandoffTimedOut(deadline: AbortSignal | undefined, timeoutSeconds: number): void {
	if (deadline?.aborted) throw new HandoffTimeoutError(timeoutSeconds);
}

/** Request snapshot and cancellation owned by the compaction pass. */
export interface HandoffGenerationOptions {
	model: Model;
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
	/** The limit of the automatic pass this handoff is part of; {@link signal} carries its end. */
	silence?: ProviderSilence;
	/** Asked where each attempt goes out, after the side transport's holds (/pause); a throw refuses the attempt. */
	admitAttempt?: () => void;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionHandoffHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sideStreamFn: StreamFn;
	obfuscator(): SecretObfuscator | undefined;
	thinkingLevel(): ThinkingLevel | undefined;
	sessionId(): string;
	obfuscateTextForProvider(text: string | undefined): string | undefined;
	convertMessagesToLlm(messages: AgentMessage[], signal: AbortSignal | undefined, model: Model): Promise<Message[]>;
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
	/** See `AgentSession.emitNotice`. */
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
}

/** What both tries of one handoff share. */
interface HandoffRequest {
	model: Model;
	/** {@link cancelSignal} and the handoff deadline. */
	signal: AbortSignal;
	cancelSignal: AbortSignal;
	/** The conversation both tries read, taken once before the first. */
	messages: readonly AgentMessage[];
	onAttempt?: (message: AssistantMessage) => void;
	silence?: ProviderSilence;
	admitAttempt?: () => void;
	journal: CompletionJournal | undefined;
}

/**
 * Focus of the one retry after a handoff document reached its output limit: the caller's focus, and a
 * document under half that limit.
 */
function shorterHandoffFocus(customInstructions: string | undefined, maxTokens: number): string {
	const shorter =
		`Your previous handoff document reached its ${maxTokens}-token output limit and was lost. ` +
		`Write a much shorter one, under ${Math.floor(maxTokens / 2)} tokens: keep the goal, constraints, open work, ` +
		"decisions, file paths and commands; give finished work one line each, and quote no long output or code.";
	return customInstructions ? `${customInstructions}\n\n${shorter}` : shorter;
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
		{
			model,
			signal: cancelSignal,
			messages,
			autoTriggered,
			betweenTurns,
			onAttempt,
			silence,
			admitAttempt,
		}: HandoffGenerationOptions,
	): Promise<string | undefined> {
		const timeoutSeconds = cfgCompactionHandoffTimeoutSeconds.get(this.#host.settings);
		const deadline = timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
		const signal = ptree.combineSignals(cancelSignal, deadline) ?? cancelSignal;
		try {
			throwIfHandoffAborted(cancelSignal);
			const journal = journalCompletion(this.#host.sessionManager, {
				purpose: "compaction:handoff",
				usageOnly: true,
			});
			const request: HandoffRequest = {
				model,
				signal,
				cancelSignal,
				// Both tries read the conversation as it is now: the shorter one must not take in what came while the
				// first ran, which the compaction keeps as it is after its cut.
				messages: messages ?? [...this.#host.agent.state.messages],
				onAttempt,
				silence,
				admitAttempt,
				journal,
			};
			let handoffText: string;
			try {
				handoffText = await this.#requestDocument(customInstructions, request, betweenTurns === true);
			} catch (error) {
				if (!(error instanceof HandoffLengthError)) throw error;
				throwIfHandoffAborted(cancelSignal);
				throwIfHandoffTimedOut(deadline, timeoutSeconds);
				// Once, as `/compact handoff <focus>` would: the same document, asked for well inside the limit it
				// reached. Never on the live session, which may already hold the first try.
				logger.warn("Handoff document reached its output limit; asking once more for a shorter one", {
					maxTokens: error.maxTokens,
					autoTriggered: autoTriggered ?? false,
				});
				this.#host.emitNotice(
					"warning",
					`The handoff document reached its ${error.maxTokens}-token output limit; asking once more for a shorter one.`,
					"compaction",
				);
				handoffText = await this.#requestDocument(
					shorterHandoffFocus(customInstructions, error.maxTokens),
					request,
					false,
				);
			}

			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			const failure = !handoffText?.trim()
				? "no content"
				: !/^## Goal[ \t]*\r?$/m.test(handoffText)
					? "an invalid document"
					: undefined;
			if (failure) {
				logger.warn(`Handoff generation produced ${failure}`, {
					providerSessionId: this.#host.sessionId(),
					autoTriggered: autoTriggered ?? false,
				});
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

	/**
	 * One handoff request over the conversation, built as a live turn is. `mayUseLive`: a model whose
	 * `handoff-session` is "live" may take it on the conversation's own provider session.
	 */
	async #requestDocument(
		customInstructions: string | undefined,
		{ model, signal, cancelSignal, messages, onAttempt, silence, admitAttempt, journal }: HandoffRequest,
		mayUseLive: boolean,
	): Promise<string> {
		const cacheSessionId = this.#host.sessionId();
		const handoffPromptText = renderHandoffPrompt(this.#host.obfuscateTextForProvider(customInstructions));
		const handoffPrompt: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: handoffPromptText }],
			attribution: "agent",
			timestamp: Date.now(),
		};
		markSideRequestStart(handoffPrompt);
		const handoffSnapshot: AgentMessage[] = [...messages, handoffPrompt];
		const apiKey = await this.#host.modelRegistry.getApiKey(model, cacheSessionId);
		if (!apiKey) throw new Error(`No API key for ${model.provider}`);
		const handoffLlmMessages = await this.#host.convertMessagesToLlm(handoffSnapshot, signal, model);
		// The live system prompt and request shaping, as the main turn sends them: the handoff is one
		// more turn over the same prefix.
		const onActiveModel = modelsAreEqual(model, this.#host.agent.state.model);
		// The id main turns send, which a host may set apart from the session's own.
		const liveSessionId =
			mayUseLive && onActiveModel && assignedHandoffSession(model) === "live"
				? this.#host.agent.sessionId
				: undefined;
		const requestSessionId = liveSessionId ?? `${cacheSessionId}:side:${Snowflake.next()}`;
		const handoffRequest = this.#host.prepareConversationRequest(
			model,
			await this.#host.agent.buildSideRequestContext(handoffLlmMessages, undefined, signal, model),
			this.#host.sideRequestOptions(model, requestSessionId, {
				// Never a main turn, even on the live session: it must not advance the conversation's controls.
				cursorRole: "fork",
				preferWebsockets: false,
				initiatorOverride: "agent",
				signal,
			}),
		);
		throwIfHandoffAborted(cancelSignal);
		try {
			return await generateHandoffFromContext(
				obfuscateProviderContext(this.#host.obfuscator(), handoffRequest.context),
				model,
				{
					streamOptions: handoffRequest.options,
					completeImpl: async (requestModel, requestContext, requestOptions) => {
						const message = await completeSideRequest(
							this.#host.sideStreamFn,
							requestModel,
							requestContext,
							requestOptions,
							silence,
							admitAttempt,
						);
						journal?.(message);
						onAttempt?.(message);
						return message;
					},
					telemetry: resolveTelemetry(this.#host.agent.telemetry, cacheSessionId),
					thinkingLevel: this.#host.thinkingLevel(),
					// One more turn over the live conversation: keep its reasoning.
					conversationShaped: onActiveModel,
					liveSession: liveSessionId !== undefined,
					retry: silence?.retryOptions(),
				},
			);
		} finally {
			// The live session belongs to the conversation: releasing it could delete the host's copy.
			if (liveSessionId === undefined) this.#host.releaseSideSession(requestSessionId);
		}
	}
}
