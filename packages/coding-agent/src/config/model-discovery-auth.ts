import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { credentialHeaderValues } from "@oh-my-pi/pi-catalog/discovery/key-source";
import { bindSendCredential, createSendCredentialSource, preparedFetch } from "@oh-my-pi/pi-utils";
import type { DiscoveryContext, DiscoveryProviderConfig } from "./model-discovery";

/**
 * Run configured discovery under the provider's key. Each auth attempt's sends
 * go through the discovery fetch bound to that attempt's source: the first
 * carries the headers built from the attempt's key, and every later one the
 * provider's credential names (the bearer, and the headers the key produces)
 * rebuilt from the key read again. Every other header keeps its value.
 */
export async function withDiscoveryAuth<T>(
	config: Pick<DiscoveryProviderConfig, "provider" | "headers" | "credentialHeaders">,
	ctx: DiscoveryContext,
	run: (headers: Record<string, string>, ctx: DiscoveryContext) => Promise<T>,
	bearer = true,
): Promise<T> {
	const baseHeaders = { ...config.headers };
	if (!bearer && !config.credentialHeaders?.length) return run(baseHeaders, ctx);
	const resolver = await ctx.getBearerApiKeyResolver(config.provider);
	if (!resolver) return run(baseHeaders, ctx);
	return withAuth(resolver, (apiKey, rereadApiKey) => {
		const credential = (key: string): Record<string, string> => ({
			...(rereadApiKey ? credentialHeaderValues(config.credentialHeaders, key) : {}),
			...(bearer ? { Authorization: `Bearer ${key}` } : {}),
		});
		const source = createSendCredentialSource({ admitted: apiKey, reread: rereadApiKey });
		return run(
			{ ...baseHeaders, ...credential(apiKey) },
			{
				...ctx,
				fetch: bindSendCredential(preparedFetch(ctx.fetch), source, key => ({ headers: { set: credential(key) } })),
			},
		);
	});
}
