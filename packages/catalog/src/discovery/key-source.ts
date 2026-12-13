export interface DiscoveryKeySource {
	/** Supplied only for the selected rereadable source; static keys keep their original send path. */
	rereadApiKey?: () => Promise<string>;
}

export function resolveDiscoveryApiKey(config: DiscoveryKeySource, apiKey: string): Promise<string>;
export function resolveDiscoveryApiKey(config: DiscoveryKeySource & { apiKey?: string }): Promise<string | undefined>;
export async function resolveDiscoveryApiKey(
	config: DiscoveryKeySource & { apiKey?: string },
	apiKey = config.apiKey,
): Promise<string | undefined> {
	return config.rereadApiKey ? config.rereadApiKey() : apiKey;
}
