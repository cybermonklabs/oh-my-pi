import * as AIError from "../error";
import { getEnvApiKey } from "../env-api-key";
import type { Context, Model, StreamFunction } from "../types";
import { getHeaderCaseInsensitive } from "../utils";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import { bindCallCredential } from "../utils/transport-fetch";
import { applyInferenceHeaders, conversationSessionId } from "./inference-headers";
import {
	buildGoogleGenerateContentParams,
	type GoogleGenAIRequestPlan,
	type GoogleSharedStreamOptions,
	googleApiKeyCredential,
	streamGoogleGenAI,
} from "./google-shared";

export type GoogleOptions = GoogleSharedStreamOptions;

const DEFAULT_GENERATIVE_LANGUAGE_BASE = "https://generativelanguage.googleapis.com/v1beta";

export const streamGoogle: StreamFunction<"google-generative-ai"> = (
	model: Model<"google-generative-ai">,
	context: Context,
	options?: GoogleOptions,
): AssistantMessageEventStream => {
	const apiKey = options?.apiKey || getEnvApiKey(model.provider);
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(
			undefined,
			"Google Generative AI requires an API key (GEMINI_API_KEY or options.apiKey).",
		);
	}

	return streamGoogleGenAI({
		model,
		options,
		api: "google-generative-ai",
		prepare: (): GoogleGenAIRequestPlan => {
			const params = buildGoogleGenerateContentParams(model, context, options ?? {});
			// `model.baseUrl` already includes the API version segment when set (mirrors the
			// `apiVersion: ""` reset that the SDK relied on for custom base URLs).
			const base = model.baseUrl?.trim() || DEFAULT_GENERATIVE_LANGUAGE_BASE;
			const url = `${base}/models/${model.id}:streamGenerateContent?alt=sse`;
			const headers: Record<string, string> = {
				"x-goog-api-key": apiKey,
				...model.headers,
				...options?.headers,
			};
			applyInferenceHeaders(headers, {
				provider: model.provider,
				providerType: model.providerType,
				protocol: "google",
				sessionId: conversationSessionId(options) ?? options?.promptCacheKey,
			});
			// A model or caller `x-goog-api-key` replaces the key's header, so the key does not own it.
			const ownsKeyHeader =
				getHeaderCaseInsensitive(model.headers, "x-goog-api-key") === undefined &&
				getHeaderCaseInsensitive(options?.headers, "x-goog-api-key") === undefined;
			const fetch =
				options?.fetch &&
				bindCallCredential(
					options.fetch,
					options.sendCredential,
					ownsKeyHeader ? googleApiKeyCredential : undefined,
				);
			return { params, url, headers, fetch };
		},
	});
};
