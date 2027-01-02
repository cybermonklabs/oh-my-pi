import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";

export interface BedrockCompactionRequest {
	model: Model;
	apiKey: string;
	fetch: FetchImpl;
}

/**
 * Shape a native compaction request for Amazon Bedrock's OpenAI routes
 * (`isBedrockOpenAIUrl`) the way stream dispatch shapes a normal Bedrock turn:
 * transport fetch (proxy, CA, User-Agent, request recording), then the
 * provider's model and request hooks, on a model whose configured headers
 * the caller already resolved (`withResolvedHeaders`). The bundled
 * `bedrock-mantle` provider's hook fills in `{region}` and picks bearer or
 * SigV4 auth; without it compaction targets an unresolved host.
 *
 * `policy`, a guarded compaction attempt's send policy, is the transport fetch's
 * last step before each request goes out, so the body read, the credential lookup
 * and the signing come before it. The signer's credential requests carry no
 * history and ask only its pause check (`credentialFetch`).
 *
 * Only Bedrock requests come through here; other providers' compaction
 * requests keep their own transport.
 */
export async function prepareBedrockCompactionRequest(
	model: Model,
	apiKey: string,
	fetch: FetchImpl | undefined,
	signal: AbortSignal | undefined,
	policy?: SendPolicy,
): Promise<BedrockCompactionRequest> {
	const baseFetch = transportFetch(model, fetch, undefined, undefined, undefined, undefined, undefined, policy);
	const provider = getProviderDefinition(model.provider);
	const providerModel = provider?.prepareModel?.(model) ?? model;
	const prepared = provider?.prepareRequest?.(providerModel, { apiKey, fetch: baseFetch, signal }) ?? {
		model: providerModel,
		options: { apiKey, fetch: baseFetch },
	};
	return {
		model: { ...prepared.model, headers: { ...prepared.model.headers, ...prepared.options.headers } },
		apiKey: prepared.options.apiKey || apiKey,
		fetch: prepared.options.fetch ?? baseFetch,
	};
}
