import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { apiRouteFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { getGitLabDuoModels, resolveGitLabDuoModelIdentity } from "@oh-my-pi/pi-catalog/provider-models";
import {
	currentSendCredential,
	overlayHeaders,
	resolveHeldFirstSend,
	roundKeyOf,
	unboundFetch,
} from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { ANTHROPIC_THINKING, mapAnthropicToolChoice } from "../stream";
import type { Api, Context, FetchImpl, Model, ModelSpec, SimpleStreamOptions } from "../types";
import { getHeaderCaseInsensitive } from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	bindCallCredential,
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

async function getDirectAccessToken(gitlabAccessToken: string, fetchImpl: FetchImpl): Promise<DirectAccessToken> {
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
 * The routed provider was built with `initial`, the token `pat` gave when the
 * request started, as its key and with that token's gateway headers. The
 * token expires and a `/pause` lasts as long as a human wants, so at the wire
 * the token is taken from the cache again for the PAT of the request's round
 * (the call's source resolves a later send's PAT, and a send a hold delayed),
 * minted afresh once it has aged out or for a PAT that has none, and set by
 * name: the bearer where the provider sends the token as its bearer, and the
 * gateway headers that came with it, removing the ones `initial` had and the
 * new token has not. A header the caller set itself is left alone, and every
 * other header keeps its value, casing and place. Minting is the request's own
 * credential prerequisite: it goes out unheld (see `withoutDispatchHold`),
 * below the binding of the call's source that `base` may carry.
 */
function directAccessAtWire(
	pat: string,
	initial: DirectAccessToken,
	options: SimpleStreamOptions,
	ownsAuthorization: boolean,
	base: FetchImpl,
): FetchImpl {
	const credential = options.sendCredential;
	const tokenFetch = unboundFetch(withoutDispatchHold(base));
	const callerHeaders = new Set(Object.keys(options.headers ?? {}).map(name => name.toLowerCase()));
	const authorize: WireAuthorization = async init => {
		const roundKey = roundKeyOf(init);
		const roundPat = credential && roundKey !== undefined ? credential.derive(roundKey).apiKey : pat;
		const current = await getDirectAccessToken(roundPat, tokenFetch);
		if (current === initial) return init;
		const set: Record<string, string> = ownsAuthorization ? { Authorization: `Bearer ${current.token}` } : {};
		for (const [name, value] of Object.entries(current.headers)) {
			if (!callerHeaders.has(name.toLowerCase())) set[name] = value;
		}
		const kept = new Set(Object.keys(current.headers).map(name => name.toLowerCase()));
		const remove = Object.keys(initial.headers).filter(
			name => !kept.has(name.toLowerCase()) && !callerHeaders.has(name.toLowerCase()),
		);
		return { ...init, headers: overlayHeaders(init.headers, set, remove) };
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

			const credential = options.sendCredential;
			// GitLab Duo is one of the stacks whose first send, when a hold delayed it, resolves its key after that hold.
			resolveHeldFirstSend(credential?.source);
			// The model send's entry carries the call's generic fields; its token is the wire authorizer's to set.
			const sendFetch = bindCallCredential(options.fetch ?? fetch, credential);
			// The exchange is a derived step of the routed model send: it carries no entry and takes no claim, so the
			// model send stays the call's first physical send, and it uses the PAT that send's credential comes from now.
			// It waits on the caller's dispatch hold like the request it authorizes, and a park there marks the call's
			// source, but it carries no conversation: only the Messages request reports a model dispatch.
			const exchangeFetch = unboundFetch(withoutDispatchReport(sendFetch));
			const currentKey = await currentSendCredential(credential?.source);
			const exchangePat = credential && currentKey !== undefined ? credential.derive(currentKey).apiKey : apiKey;
			const directAccess = await getDirectAccessToken(exchangePat, exchangeFetch);
			const headers = {
				...directAccess.headers,
				...options.headers,
			};
			// The routed provider sends the token as its bearer: always on the OAuth Anthropic route, and on the OpenAI
			// routes only where no model or caller header sets Authorization.
			const ownsAuthorization =
				upstreamModel.api === "anthropic-messages" ||
				(getHeaderCaseInsensitive(model.headers, "Authorization") === undefined &&
					getHeaderCaseInsensitive(headers, "Authorization") === undefined);
			const wireFetch = directAccessAtWire(exchangePat, directAccess, options, ownsAuthorization, sendFetch);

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
