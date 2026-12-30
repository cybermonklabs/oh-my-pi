import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { apiRouteFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getGitLabDuoModels, resolveGitLabDuoModelIdentity } from "@oh-my-pi/pi-catalog/provider-models";
import * as AIError from "../error";
import { ANTHROPIC_THINKING, mapAnthropicToolChoice, standardEffort } from "../stream";
import type { Api, Context, FetchImpl, Model, ModelSpec, SimpleStreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	fetchAuthorizedAtWire,
	type WireAuthorization,
	withoutDispatchHold,
	withoutDispatchObservation,
} from "../utils/transport-fetch";
import { createProviderErrorMessage } from "./error-message";
import type { OpenAICompletionsOptions } from "./openai-completions";
import type { OpenAIResponsesOptions } from "./openai-responses";
import { streamAnthropic, streamOpenAICompletions, streamOpenAIResponses } from "./register-builtins";

const GITLAB_COM_URL = "https://gitlab.com";
const AI_GATEWAY_URL = "https://cloud.gitlab.com";
const ANTHROPIC_PROXY_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/anthropic/`;
const OPENAI_PROXY_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/openai/v1`;
const DIRECT_ACCESS_TTL_MS = 25 * 60 * 1000;

export { getGitLabDuoModels };

interface DirectAccessToken {
	token: string;
	headers: Record<string, string>;
	expiresAt: number;
}

const directAccessCache = new Map<string, DirectAccessToken>();

async function getDirectAccessToken(
	gitlabAccessToken: string,
	fetchImpl: FetchImpl = fetch,
): Promise<DirectAccessToken> {
	const cached = directAccessCache.get(gitlabAccessToken);
	if (cached && cached.expiresAt > Date.now()) {
		return cached;
	}

	const response = await fetchImpl(`${GITLAB_COM_URL}/api/v4/ai/third_party_agents/direct_access`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${gitlabAccessToken}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			feature_flags: { DuoAgentPlatformNext: true },
		}),
	});

	if (!response.ok) {
		const detail = await response.text();
		if (response.status === 403) {
			throw new AIError.ProviderResponseError(
				`GitLab Duo access denied. Ensure Duo is enabled for this account. ${detail}`,
				{ provider: "gitlab-duo", kind: "runtime" },
			);
		}
		throw new AIError.GitLabDuoApiError(
			`Failed to get GitLab Duo direct access token: ${response.status} ${detail}`,
			response.status,
		);
	}

	const payload = (await response.json()) as { token?: string; headers?: Record<string, string> };
	if (!payload.token || typeof payload.token !== "string") {
		throw new AIError.ProviderResponseError("GitLab Duo direct access response missing token", {
			provider: "gitlab-duo",
			kind: "envelope",
		});
	}
	if (!payload.headers || typeof payload.headers !== "object") {
		throw new AIError.ProviderResponseError("GitLab Duo direct access response missing headers", {
			provider: "gitlab-duo",
			kind: "envelope",
		});
	}

	const token: DirectAccessToken = {
		token: payload.token,
		headers: payload.headers,
		expiresAt: Date.now() + DIRECT_ACCESS_TTL_MS,
	};
	directAccessCache.set(gitlabAccessToken, token);
	return token;
}

export function clearGitLabDuoDirectAccessCache(): void {
	directAccessCache.clear();
}

/**
 * The fetch the routed provider sends through, re-authorized with a current
 * direct-access token where the request leaves: through a transport fetch,
 * inside its dispatch barrier after the holds answer, and again on every round
 * a closed gate sends the request back to wait (see `fetchAuthorizedAtWire`).
 *
 * The routed provider was built with `initial`, the token in hand when the
 * request started, as its key and with that token's gateway headers. The
 * token expires and a `/pause` lasts as long as a human wants, so at the wire
 * the token is taken from the cache again, minted afresh once it has aged
 * out, and put wherever the provider put `initial`, along with the gateway
 * headers that came with it. A header the caller set itself is left alone.
 * Minting is the request's own credential prerequisite and goes out unheld
 * (see `withoutDispatchHold`).
 */
function directAccessAtWire(
	gitlabAccessToken: string,
	initial: DirectAccessToken,
	options: SimpleStreamOptions,
): FetchImpl {
	const base = options.fetch ?? fetch;
	const tokenFetch = withoutDispatchHold(base);
	const callerHeaders = new Set(Object.keys(options.headers ?? {}).map(name => name.toLowerCase()));
	const authorize: WireAuthorization = async init => {
		const current = await getDirectAccessToken(gitlabAccessToken, tokenFetch);
		if (current === initial) return init;
		const sent = new Headers(init.headers);
		const headers = new Headers(sent);
		for (const [name, value] of sent) {
			if (value === initial.token) headers.set(name, current.token);
			else if (value === `Bearer ${initial.token}`) headers.set(name, `Bearer ${current.token}`);
		}
		for (const [name, value] of Object.entries(current.headers)) {
			if (!callerHeaders.has(name.toLowerCase())) headers.set(name, value);
		}
		return { ...init, headers };
	};
	const authorized: FetchImpl = (input, init) => fetchAuthorizedAtWire(base, input, init ?? {}, authorize);
	return Object.assign(authorized, base.preconnect ? { preconnect: base.preconnect } : {});
}

/**
 * The model a GitLab Duo request on `model` goes out as: the model of the API its route names, under the upstream id
 * the alias stands for, at the AI Gateway proxy; undefined for an id with no identity or route.
 */
export function gitLabDuoUpstreamModel(model: Model<Api>): Model<Api> | undefined {
	const identity = resolveGitLabDuoModelIdentity(model.id);
	const api = apiRouteFor("gitlab-duo", model.id)?.api;
	if (!identity || (api !== "anthropic-messages" && api !== "openai-responses" && api !== "openai-completions")) {
		return undefined;
	}
	return buildModel({
		...model,
		id: identity.upstreamModelId,
		api,
		baseUrl: api === "anthropic-messages" ? ANTHROPIC_PROXY_URL : OPENAI_PROXY_URL,
		compat: model.compatConfig,
	} as ModelSpec<typeof api>);
}

export function streamGitLabDuo(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();

	(async () => {
		try {
			const apiKey = typeof options?.apiKey === "string" ? options.apiKey : undefined;
			if (!apiKey || !options) {
				throw new AIError.MissingApiKeyError(
					undefined,
					"Missing GitLab access token. Run /login gitlab-duo or set GITLAB_TOKEN.",
				);
			}

			if (!resolveGitLabDuoModelIdentity(model.id)) {
				throw new AIError.ConfigurationError(`Unsupported GitLab Duo model: ${model.id}`);
			}
			const upstreamModel = gitLabDuoUpstreamModel(model);
			if (!upstreamModel) {
				throw new AIError.ConfigurationError(`Missing GitLab Duo API route for model: ${model.id}`);
			}

			const directAccess = await getDirectAccessToken(apiKey, withoutDispatchObservation(options.fetch ?? fetch));
			const headers = {
				...directAccess.headers,
				...options.headers,
			};
			const wireFetch = directAccessAtWire(apiKey, directAccess, options);

			// This wrapper dispatches directly to the routed provider and bypasses
			// mapOptionsForApi(), so preserve the shared reasoning contracts here as
			// well. The anthropic-messages route derives thinking on/off from the
			// effort itself, so fold the explicit off into a cleared effort — capped
			// side turns rely on this to keep Anthropic from raising max_tokens for a
			// thinking budget. The OpenAI routes take the flags themselves, mirroring
			// mapOptionsForApi(), and keep the requested effort for their own
			// off/fallback handling.
			const thinkingOff = options.disableReasoning || options.forceReasoningOff;
			// Persistent is unused when thinking is off, so skip its validation then.
			const reasoningEffort =
				thinkingOff && options.reasoning === Effort.Persistent ? undefined : standardEffort(options.reasoning);
			const anthropicReasoningEffort = thinkingOff ? undefined : reasoningEffort;

			const inner =
				upstreamModel.api === "anthropic-messages"
					? streamAnthropic(upstreamModel as Model<"anthropic-messages">, context, {
							apiKey: directAccess.token,
							isOAuth: true,
							temperature: options.temperature,
							topP: options.topP,
							topK: options.topK,
							minP: options.minP,
							presencePenalty: options.presencePenalty,
							repetitionPenalty: options.repetitionPenalty,
							stopSequences: options.stopSequences,
							maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
							signal: options.signal,
							cacheRetention: options.cacheRetention,
							omitDemotedReasoning: options.omitDemotedReasoning,
							relocateDemotedReasoning: options.relocateDemotedReasoning,
							headers,
							maxRetryDelayMs: options.maxRetryDelayMs,
							retryRateLimits: options.retryRateLimits,
							metadata: options.metadata,
							sessionId: options.sessionId,
							parentSessionId: options.parentSessionId,
							promptCacheKey: options.promptCacheKey,
							providerSessionState: options.providerSessionState,
							onPayload: options.onPayload,
							onResponse: options.onResponse,
							onSseEvent: options.onSseEvent,
							fetch: wireFetch,
							thinkingEnabled: Boolean(anthropicReasoningEffort) && model.reasoning,
							thinkingBudgetTokens: anthropicReasoningEffort
								? (options.thinkingBudgets?.[anthropicReasoningEffort] ??
									ANTHROPIC_THINKING[anthropicReasoningEffort])
								: undefined,
							reasoning: anthropicReasoningEffort,
							toolChoice: mapAnthropicToolChoice(options.toolChoice),
							toolFreeTurn: options.toolFreeTurn,
							waitForTerminalDrain: options.waitForTerminalDrain,
						})
					: upstreamModel.api === "openai-responses"
						? streamOpenAIResponses(upstreamModel as Model<"openai-responses">, context, {
								apiKey: directAccess.token,
								temperature: options.temperature,
								topP: options.topP,
								topK: options.topK,
								minP: options.minP,
								presencePenalty: options.presencePenalty,
								repetitionPenalty: options.repetitionPenalty,
								maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
								signal: options.signal,
								cacheRetention: options.cacheRetention,
								headers,
								maxRetryDelayMs: options.maxRetryDelayMs,
								retryRateLimits: options.retryRateLimits,
								metadata: options.metadata,
								sessionId: options.sessionId,
								parentSessionId: options.parentSessionId,
								promptCacheKey: options.promptCacheKey,
								statefulResponses: options.statefulResponses,
								providerSessionState: options.providerSessionState,
								onPayload: options.onPayload,
								onResponse: options.onResponse,
								onSseEvent: options.onSseEvent,
								fetch: wireFetch,
								reasoning: reasoningEffort,
								disableReasoning: options.disableReasoning,
								forceReasoningOff: options.forceReasoningOff,
								toolChoice: options.toolChoice,
							} satisfies OpenAIResponsesOptions)
						: streamOpenAICompletions(upstreamModel as Model<"openai-completions">, context, {
								apiKey: directAccess.token,
								temperature: options.temperature,
								topP: options.topP,
								topK: options.topK,
								minP: options.minP,
								presencePenalty: options.presencePenalty,
								repetitionPenalty: options.repetitionPenalty,
								stopSequences: options.stopSequences,
								frequencyPenalty: options.frequencyPenalty,
								maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
								signal: options.signal,
								cacheRetention: options.cacheRetention,
<<<<<<< HEAD
								omitDemotedReasoning: options.omitDemotedReasoning,
||||||| 571236a1085b
								omitDemotedReasoning: options.omitDemotedReasoning,
								relocateDemotedReasoning: options.relocateDemotedReasoning,
=======
>>>>>>> 899836acd5f0
								headers,
								maxRetryDelayMs: options.maxRetryDelayMs,
								retryRateLimits: options.retryRateLimits,
								metadata: options.metadata,
								sessionId: options.sessionId,
								parentSessionId: options.parentSessionId,
								promptCacheKey: options.promptCacheKey,
								providerSessionState: options.providerSessionState,
								onPayload: options.onPayload,
								onResponse: options.onResponse,
								onSseEvent: options.onSseEvent,
<<<<<<< HEAD
								onProviderRetry: options.onProviderRetry,
								onProviderLatch: options.onProviderLatch,
								fetch: options.fetch,
								thinkingEnabled: Boolean(anthropicReasoningEffort) && model.reasoning,
								thinkingBudgetTokens: anthropicReasoningEffort
									? (options.thinkingBudgets?.[anthropicReasoningEffort] ??
										ANTHROPIC_THINKING[anthropicReasoningEffort])
									: undefined,
								reasoning: anthropicReasoningEffort,
								toolChoice: mapAnthropicToolChoice(options.toolChoice),
||||||| 571236a1085b
								fetch: options.fetch,
								thinkingEnabled: Boolean(anthropicReasoningEffort) && model.reasoning,
								thinkingBudgetTokens: anthropicReasoningEffort
									? (options.thinkingBudgets?.[anthropicReasoningEffort] ??
										ANTHROPIC_THINKING[anthropicReasoningEffort])
									: undefined,
								reasoning: anthropicReasoningEffort,
								toolChoice: mapAnthropicToolChoice(options.toolChoice),
=======
								fetch: wireFetch,
								reasoning: reasoningEffort,
								disableReasoning: options.disableReasoning || options.forceReasoningOff,
								toolChoice: options.toolChoice,
>>>>>>> 899836acd5f0
								waitForTerminalDrain: options.waitForTerminalDrain,
<<<<<<< HEAD
							},
						)
					: route.api === "openai-responses"
						? streamOpenAIResponses(
								buildModel({
									...model,
									id: identity.upstreamModelId,
									api: "openai-responses",
									baseUrl: OPENAI_PROXY_URL,
									compat: model.compatConfig,
								} as ModelSpec<"openai-responses">),
								context,
								{
									apiKey: directAccess.token,
									textToolCalls: options.textToolCalls,
									textCallLacksIntent: options.textCallLacksIntent,
									temperature: options.temperature,
									topP: options.topP,
									topK: options.topK,
									minP: options.minP,
									presencePenalty: options.presencePenalty,
									repetitionPenalty: options.repetitionPenalty,
									maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
									signal: options.signal,
									cacheRetention: options.cacheRetention,
									headers,
									maxRetryDelayMs: options.maxRetryDelayMs,
									metadata: options.metadata,
									sessionId: options.sessionId,
									promptCacheKey: options.promptCacheKey,
									statefulResponses: options.statefulResponses,
									providerSessionState: options.providerSessionState,
									onPayload: options.onPayload,
									onResponse: options.onResponse,
									onSseEvent: options.onSseEvent,
									onProviderRetry: options.onProviderRetry,
									onProviderLatch: options.onProviderLatch,
									fetch: options.fetch,
									reasoning: reasoningEffort,
									disableReasoning: options.disableReasoning,
									forceReasoningOff: options.forceReasoningOff,
									toolChoice: options.toolChoice,
								} satisfies OpenAIResponsesOptions,
							)
						: streamOpenAICompletions(
								buildModel({
									...model,
									id: identity.upstreamModelId,
									api: "openai-completions",
									baseUrl: OPENAI_PROXY_URL,
									compat: model.compatConfig,
								} as ModelSpec<"openai-completions">),
								context,
								{
									apiKey: directAccess.token,
									textToolCalls: options.textToolCalls,
									textCallLacksIntent: options.textCallLacksIntent,
									temperature: options.temperature,
									topP: options.topP,
									topK: options.topK,
									minP: options.minP,
									presencePenalty: options.presencePenalty,
									repetitionPenalty: options.repetitionPenalty,
									stopSequences: options.stopSequences,
									frequencyPenalty: options.frequencyPenalty,
									maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
									signal: options.signal,
									cacheRetention: options.cacheRetention,
									headers,
									maxRetryDelayMs: options.maxRetryDelayMs,
									metadata: options.metadata,
									sessionId: options.sessionId,
									promptCacheKey: options.promptCacheKey,
									providerSessionState: options.providerSessionState,
									onPayload: options.onPayload,
									onResponse: options.onResponse,
									onSseEvent: options.onSseEvent,
									onProviderRetry: options.onProviderRetry,
									onProviderLatch: options.onProviderLatch,
									fetch: options.fetch,
									reasoning: reasoningEffort,
									// OpenAICompletionsOptions carries no forceReasoningOff; fold it
									// like the azure-openai-responses mapping does.
									disableReasoning: options.disableReasoning || options.forceReasoningOff,
									toolChoice: options.toolChoice,
									waitForTerminalDrain: options.waitForTerminalDrain,
								} satisfies OpenAICompletionsOptions,
							);
||||||| 571236a1085b
							},
						)
					: route.api === "openai-responses"
						? streamOpenAIResponses(
								buildModel({
									...model,
									id: identity.upstreamModelId,
									api: "openai-responses",
									baseUrl: OPENAI_PROXY_URL,
									compat: model.compatConfig,
								} as ModelSpec<"openai-responses">),
								context,
								{
									apiKey: directAccess.token,
									temperature: options.temperature,
									topP: options.topP,
									topK: options.topK,
									minP: options.minP,
									presencePenalty: options.presencePenalty,
									repetitionPenalty: options.repetitionPenalty,
									maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
									signal: options.signal,
									cacheRetention: options.cacheRetention,
									headers,
									maxRetryDelayMs: options.maxRetryDelayMs,
									metadata: options.metadata,
									sessionId: options.sessionId,
									promptCacheKey: options.promptCacheKey,
									statefulResponses: options.statefulResponses,
									providerSessionState: options.providerSessionState,
									onPayload: options.onPayload,
									onResponse: options.onResponse,
									onSseEvent: options.onSseEvent,
									fetch: options.fetch,
									reasoning: reasoningEffort,
									disableReasoning: options.disableReasoning,
									forceReasoningOff: options.forceReasoningOff,
									toolChoice: options.toolChoice,
								} satisfies OpenAIResponsesOptions,
							)
						: streamOpenAICompletions(
								buildModel({
									...model,
									id: identity.upstreamModelId,
									api: "openai-completions",
									baseUrl: OPENAI_PROXY_URL,
									compat: model.compatConfig,
								} as ModelSpec<"openai-completions">),
								context,
								{
									apiKey: directAccess.token,
									temperature: options.temperature,
									topP: options.topP,
									topK: options.topK,
									minP: options.minP,
									presencePenalty: options.presencePenalty,
									repetitionPenalty: options.repetitionPenalty,
									stopSequences: options.stopSequences,
									frequencyPenalty: options.frequencyPenalty,
									maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
									signal: options.signal,
									cacheRetention: options.cacheRetention,
									headers,
									maxRetryDelayMs: options.maxRetryDelayMs,
									metadata: options.metadata,
									sessionId: options.sessionId,
									promptCacheKey: options.promptCacheKey,
									providerSessionState: options.providerSessionState,
									onPayload: options.onPayload,
									onResponse: options.onResponse,
									onSseEvent: options.onSseEvent,
									fetch: options.fetch,
									reasoning: reasoningEffort,
									// OpenAICompletionsOptions carries no forceReasoningOff; fold it
									// like the azure-openai-responses mapping does.
									disableReasoning: options.disableReasoning || options.forceReasoningOff,
									toolChoice: options.toolChoice,
									waitForTerminalDrain: options.waitForTerminalDrain,
								} satisfies OpenAICompletionsOptions,
							);
=======
							} satisfies OpenAICompletionsOptions);
>>>>>>> 899836acd5f0

			for await (const event of inner) {
				stream.push(event);
			}
		} catch (err) {
			stream.push({
				type: "error",
				reason: "error",
				error: createProviderErrorMessage(model, err),
			});
		}
	})();

	return stream;
}
