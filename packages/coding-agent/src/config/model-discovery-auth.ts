import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import type { DiscoveryContext, DiscoveryProviderConfig } from "./model-discovery";

export async function withDiscoveryAuth<T>(
	config: Pick<DiscoveryProviderConfig, "provider" | "headers" | "resolveHeaders">,
	ctx: DiscoveryContext,
	run: (headers: Record<string, string>, ctx: DiscoveryContext) => Promise<T>,
	bearer = true,
): Promise<T> {
	const baseHeaders = { ...config.headers };
	if (!bearer && !config.resolveHeaders) return run(baseHeaders, ctx);
	const resolver = await ctx.getBearerApiKeyResolver(config.provider);
	if (!resolver) return run(baseHeaders, ctx);
	return withAuth(resolver, (apiKey, rereadApiKey) => {
		const headers = bearer ? { ...baseHeaders, Authorization: `Bearer ${apiKey}` } : baseHeaders;
		if (!rereadApiKey) return run(headers, ctx);
		const sendContext: DiscoveryContext = {
			...ctx,
			fetch: async (input, init) => {
				const current = await rereadApiKey();
				const currentHeaders = config.resolveHeaders ? await config.resolveHeaders() : baseHeaders;
				const sent = new Headers(init?.headers);
				for (const [name, value] of Object.entries(currentHeaders ?? {})) sent.set(name, value);
				if (bearer) sent.set("Authorization", `Bearer ${current.apiKey}`);
				return ctx.fetch(input, { ...init, headers: sent });
			},
		};
		return run(headers, sendContext);
	});
}
