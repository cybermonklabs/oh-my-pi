import {
	bindSendCredential,
	type CredentialPatch,
	type CredentialPatchBuilder,
	createSendCredentialSource,
	type FetchImpl,
	type SendCredentialSource,
} from "@oh-my-pi/pi-utils";
import type { CredentialHeaderSource } from "../types";

export interface DiscoveryKeySource {
	/** Supplied only for the selected rereadable source; a static key's requests go as built. */
	rereadApiKey?: () => Promise<string>;
	/**
	 * The discovery's credential source, created once on these options from
	 * their admitted key and reread: every send through them after the first,
	 * across a reusable manager's refreshes, reads the key again.
	 */
	sendCredential?: SendCredentialSource;
}

/**
 * The source of `config`: its own `sendCredential`, or one created on it now
 * from `apiKey`, the key the discovery built its requests from, and its
 * reread. `undefined` without a reread, so the sends stay as built.
 */
export function discoverySendCredential(
	config: DiscoveryKeySource | undefined,
	apiKey: string | undefined,
): SendCredentialSource | undefined {
	if (!config) return undefined;
	if (config.sendCredential) return config.sendCredential;
	const reread = config.rereadApiKey;
	if (!reread || apiKey === undefined) return undefined;
	config.sendCredential = createSendCredentialSource({
		admitted: apiKey,
		reread: async () => ({ apiKey: await reread() }),
	});
	return config.sendCredential;
}

/**
 * `fetch` bound to the discovery's source with `build`, the provider's
 * credential fields from a raw key. Returns `fetch` without a source.
 */
export function bindDiscoveryCredential(
	fetch: FetchImpl,
	config: DiscoveryKeySource | undefined,
	apiKey: string | undefined,
	build: CredentialPatchBuilder,
): FetchImpl {
	return bindSendCredential(fetch, discoverySendCredential(config, apiKey), build);
}

export function bearerCredential(apiKey: string): CredentialPatch {
	return { headers: { set: { Authorization: `Bearer ${apiKey}` } } };
}

/**
 * The values of a model's provenance-marked headers for `apiKey`: `Bearer <key>`
 * for `authHeader`, the key itself for a header whose config is the key
 * command. Every other header keeps its value.
 */
export function credentialHeaderValues(
	marks: readonly CredentialHeaderSource[] | undefined,
	apiKey: string,
): Record<string, string> {
	const values: Record<string, string> = {};
	for (const mark of marks ?? []) values[mark.name] = mark.source === "authHeader" ? `Bearer ${apiKey}` : apiKey;
	return values;
}
