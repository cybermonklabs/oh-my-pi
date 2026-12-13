import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { apiRouteFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { getGitLabDuoModels, resolveGitLabDuoModelIdentity } from "@oh-my-pi/pi-catalog/provider-models";
import * as AIError from "../error";
import { ANTHROPIC_THINKING, mapAnthropicToolChoice } from "../stream";
import type { Api, Context, FetchImpl, Model, ModelSpec, SimpleStreamOptions } from "../types";
import { type ApiKeyReread, rekeyCall } from "../utils/call-key";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	fetchAuthorizedAtWire,
	type WireAuthorization,
	withoutDispatchHold,
	withoutDispatchReport,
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
 * The routed provider was built with the token in hand when the request
 * started, as its key and with that token's gateway headers, and a send after
 * the first carries the token `rereadApiKey` minted for it. `current` names
 * that sent token and the GitLab token it came from. The token expires and a
 * `/pause` lasts as long as a human wants, so at the wire the token is taken
 * from the cache again, minted afresh from that GitLab token once it has aged
 * out, and put wherever the provider put the sent one, along with the gateway
 * headers that came with it. A header the caller set itself is left alone.
 * Minting is the request's own credential prerequisite and goes out unheld
 * (see `withoutDispatchHold`).
 */
function directAccessAtWire(
	current: () => { gitlabAccessToken: string; sent: DirectAccessToken },
	options: SimpleStreamOptions,
): FetchImpl {
	const base = options.fetch ?? fetch;
	const tokenFetch = withoutDispatchHold(base);
	const callerHeaders = new Set(Object.keys(options.headers ?? {}).map(name => name.toLowerCase()));
	const authorize: WireAuthorization = async init => {
		const { gitlabAccessToken, sent: initial } = current();
		const next = await getDirectAccessToken(gitlabAccessToken, tokenFetch);
		if (next === initial) return init;
		const sent = new Headers(init.headers);
		const headers = new Headers(sent);
		for (const [name, value] of sent) {
			if (value === initial.token) headers.set(name, next.token);
			else if (value === `Bearer ${initial.token}`) headers.set(name, `Bearer ${next.token}`);
		}
		for (const [name, value] of Object.entries(next.headers)) {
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

			// The token request waits on the caller's dispatch hold like the request it authorizes, but it carries no
			// conversation: only the Messages request reports a model dispatch.
			const tokenFetch = options.fetch ? withoutDispatchReport(options.fetch) : undefined;
			const directAccess = await getDirectAccessToken(apiKey, tokenFetch);
			const headers = {
				...directAccess.headers,
				...options.headers,
			};
			let wireSource = { gitlabAccessToken: apiKey, sent: directAccess };
			const wireFetch = directAccessAtWire(() => wireSource, options);
			const sourceReread = options.rereadApiKey;
			const rereadApiKey: ApiKeyReread | undefined =
				sourceReread &&
				(async signal => {
					const [currentModel, currentOptions] = await rekeyCall(
						model,
						{ ...options, apiKey, rereadApiKey: sourceReread },
						signal,
					);
					const gitlabAccessToken = currentOptions?.apiKey ?? apiKey;
					const currentDirectAccess = await getDirectAccessToken(gitlabAccessToken, tokenFetch);
					wireSource = { gitlabAccessToken, sent: currentDirectAccess };
					return {
						apiKey: currentDirectAccess.token,
						modelHeaders: currentModel.headers,
						headers: { ...currentDirectAccess.headers, ...currentOptions?.headers },
					};
				});

			// This wrapper dispatches directly to the routed provider and bypasses
			// mapOptionsForApi(), so preserve the shared reasoning contracts here as
			// well. The anthropic-messages route derives thinking on/off from the
			// effort itself, so fold the explicit off into a cleared effort — capped
			// side turns rely on this to keep Anthropic from raising max_tokens for a
			// thinking budget. The OpenAI routes take the flags themselves, mirroring
			// mapOptionsForApi(), and keep the requested effort for their own
			// off/fallback handling.
			const reasoningEffort = options.reasoning;
			const anthropicReasoningEffort =
				options.disableReasoning || options.forceReasoningOff ? undefined : options.reasoning;

			const inner =
				upstreamModel.api === "anthropic-messages"
					? streamAnthropic(upstreamModel as Model<"anthropic-messages">, context, {
							apiKey: directAccess.token,
							rereadApiKey,
							isOAuth: true,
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
								rereadApiKey,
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
								rereadApiKey,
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
								parentSessionId: options.parentSessionId,
								promptCacheKey: options.promptCacheKey,
								providerSessionState: options.providerSessionState,
								onPayload: options.onPayload,
								onResponse: options.onResponse,
								onSseEvent: options.onSseEvent,
								fetch: wireFetch,
								reasoning: reasoningEffort,
								// OpenAICompletionsOptions carries no forceReasoningOff; fold it
								// like the azure-openai-responses mapping does.
								disableReasoning: options.disableReasoning || options.forceReasoningOff,
								toolChoice: options.toolChoice,
								waitForTerminalDrain: options.waitForTerminalDrain,
							} satisfies OpenAICompletionsOptions);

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
