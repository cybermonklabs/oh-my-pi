import {
	type BedrockMantleOptions,
	createBedrockMantleAuthenticatedFetch,
	prepareBedrockMantleRequest,
} from "../providers/bedrock-mantle";
import type { Model } from "../types";
import { resolveAwsRegion } from "../utils/aws-profile";
import { resolveAwsBearerToken } from "./aws";
import type { ProviderTransport } from "./build";

/**
 * A configured address off AWS's own hosts, or undefined. A gateway lists its
 * own models with its own key; AWS's addresses, including a catalog row's
 * `{region}` template, keep the region's endpoint.
 */
function gatewayBaseUrl(baseUrl: string | undefined): string | undefined {
	const value = baseUrl?.trim();
	const host = value ? /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#:]+)/i.exec(value)?.[1]?.toLowerCase() : undefined;
	if (!host || host === "api.aws" || host.endsWith(".api.aws")) return undefined;
	return value;
}

/** Bedrock Mantle request/discovery shaping; auth policy lives in `rules/auth/bedrock-mantle.kdl`. */
export const bedrockMantleTransport: ProviderTransport = {
	prepareRequest: (model, options) =>
		prepareBedrockMantleRequest(model as Model<"openai-responses">, options as BedrockMantleOptions),
	mapSimpleOptions: options => ({ providerOptions: options.providerOptions }),
	prepareModelDiscovery: config => {
		const bearerToken = resolveAwsBearerToken(config.apiKey);
		if (!bearerToken) {
			return { ...config, apiKey: undefined, authenticated: false };
		}
		const region = resolveAwsRegion();
		return {
			authenticated: true,
			baseUrl:
				gatewayBaseUrl(config.baseUrl) ?? `https://bedrock-mantle.${encodeURIComponent(region)}.api.aws/openai/v1`,
			fetch: createBedrockMantleAuthenticatedFetch({
				fetch: config.fetch,
				providerOptions: { bearerToken, region },
			}),
		};
	},
};
