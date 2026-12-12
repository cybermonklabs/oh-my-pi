import { deriveApiKeyCredential } from "../utils/api-key-reread";
import { parseMuseCodeCredential } from "./oauth/muse-code";
import type { ProviderTransport } from "./build";

/** Muse stores both the Meta account token and its subscription-minted Model API key in one OAuth bearer. */
export const museCodeTransport: ProviderTransport = {
	prepareRequest: (model, options) => {
		if (!options.apiKey) return { model, options };
		const { apiKey } = parseMuseCodeCredential(options.apiKey);
		// Requests carry the Model API key inside this credential: a key read again before a send (a
		// retry included, `transportFetch`) puts its own there.
		deriveApiKeyCredential(key => {
			try {
				return parseMuseCodeCredential(key).apiKey;
			} catch {
				return undefined;
			}
		});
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
