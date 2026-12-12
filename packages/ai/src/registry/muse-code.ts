import { registerApiKeyDerivation } from "../utils/api-key-reread";
import { parseMuseCodeCredential } from "./oauth/muse-code";
import type { ProviderTransport } from "./build";

// Requests carry the Model API key inside the credential: the rewrite at each send puts the current credential's key
// in place of an earlier credential's (see `utils/api-key-reread`).
registerApiKeyDerivation(key => parseMuseCodeCredential(key).apiKey);

/** Muse stores both the Meta account token and its subscription-minted Model API key in one OAuth bearer. */
export const museCodeTransport: ProviderTransport = {
	prepareRequest: (model, options) => {
		if (!options.apiKey) return { model, options };
		const { apiKey } = parseMuseCodeCredential(options.apiKey);
		return {
			model,
			options: {
				...options,
				apiKey,
				headers: { "x-api-version": "1.0.0", ...options.headers },
			},
		};
	},
	prepareModelDiscovery: config => {
		if (!config.apiKey) return { ...config, authenticated: false };
		const { apiKey } = parseMuseCodeCredential(config.apiKey);
		return { ...config, apiKey, authenticated: true };
	},
};
