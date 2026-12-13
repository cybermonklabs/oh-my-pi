import * as AIError from "../error";
import { getEnvApiKey } from "../env-api-key";
import type { Context, Model, StreamFunction } from "../types";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import { applyInferenceHeaders, conversationSessionId } from "./inference-headers";
import {
	buildGoogleGenerateContentParams,
	type GoogleGenAIRequestPlan,
	type GoogleSharedStreamOptions,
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
		prepare: (sendModel, sendOptions): GoogleGenAIRequestPlan => {
			const params = buildGoogleGenerateContentParams(sendModel, context, sendOptions ?? {});
			// `model.baseUrl` already includes the API version segment when set (mirrors the
			// `apiVersion: ""` reset that the SDK relied on for custom base URLs).
			const base = sendModel.baseUrl?.trim() || DEFAULT_GENERATIVE_LANGUAGE_BASE;
			const url = `${base}/models/${sendModel.id}:streamGenerateContent?alt=sse`;
			const headers: Record<string, string> = {
				"x-goog-api-key": sendOptions?.apiKey ?? apiKey,
				...sendModel.headers,
				...sendOptions?.headers,
			};
			applyInferenceHeaders(headers, {
				provider: sendModel.provider,
				providerType: sendModel.providerType,
				protocol: "google",
				sessionId: conversationSessionId(sendOptions) ?? sendOptions?.promptCacheKey,
			});
			return { params, url, headers, fetch: sendOptions?.fetch };
		},
	});
};
