import { untilAborted } from "@oh-my-pi/pi-utils";
import type { ApiKeyResolution, ApiKeyResolver } from "../auth-retry";

export interface RereadApiKey {
	apiKey: string;
}

/** Cleanup can outlive a canceled request, so null explicitly detaches its resolution. */
export type ApiKeyReread = (signal?: AbortSignal | null) => Promise<RereadApiKey>;

export function createApiKeyReread(
	resolver: ApiKeyResolver,
	resolved: ApiKeyResolution,
	signal?: AbortSignal,
	onKey?: (key: string) => void,
): ApiKeyReread | undefined {
	if (typeof resolved !== "object" || resolved.rereadable !== true) return undefined;
	let last = resolved.apiKey;
	return async overrideSignal => {
		const rereadSignal = overrideSignal === undefined ? signal : (overrideSignal ?? undefined);
		const next = await untilAborted(rereadSignal, async () =>
			resolver({ lastChance: false, error: undefined, signal: rereadSignal }),
		);
		const apiKey = (typeof next === "string" ? next : next?.apiKey) || last;
		if (apiKey !== last) {
			last = apiKey;
			onKey?.(apiKey);
		}
		return { apiKey };
	};
}
