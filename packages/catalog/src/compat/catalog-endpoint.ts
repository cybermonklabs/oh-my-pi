import { getBundledModels, isGeneratedProvider } from "../models";
import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";
import { classifyModel } from "./taxonomy";

const bundledHosts = new Map<string, string | null>();

/** A provider's bundled ids and the family classes they classify as (`unknown` left out). */
const bundledModelOwnership = new Map<string, { ids: ReadonlySet<string>; classes: ReadonlySet<string> }>();

/** Hostname of the provider's bundled base URL; every provider bundles one origin. */
function bundledHost(provider: string): string | null {
	let host = bundledHosts.get(provider);
	if (host !== undefined) return host;
	host = null;
	if (isGeneratedProvider(provider)) {
		for (const row of getBundledModels(provider)) {
			try {
				host = new URL(row.baseUrl).hostname;
				break;
			} catch {}
		}
	}
	bundledHosts.set(provider, host);
	return host;
}

/**
 * Whether {@link url} is HTTPS to {@link model}'s provider's own endpoint: the
 * host of its bundled base URL or one of its `endpoint-hosts`. A custom model
 * or provider override that keeps a catalog provider id but points `baseUrl`
 * at a gateway, proxy, or local server is not.
 */
export function isCatalogEndpointUrl(model: Model, url: string | undefined): boolean {
	if (!url) return false;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:") return false;
	if (parsed.hostname === bundledHost(model.provider)) return true;
	// The rule compiler validates `endpoint-hosts` as an array of strings.
	const hosts = resolveCatalogPolicy(model).endpointHosts as readonly string[] | undefined;
	return hosts?.includes(parsed.hostname) === true;
}

/** Whether {@link url} is one of {@link provider}'s catalog endpoints. */
export function isProviderCatalogEndpointUrl(provider: string, url: string | undefined): boolean {
	if (!isGeneratedProvider(provider)) return false;
	return getBundledModels(provider).some(model => isCatalogEndpointUrl(model, url));
}

/**
 * Providers whose discovery keys each endpoint's cache apart (`ModelManagerOptions.cacheBaseUrl`,
 * set by `openaiModelManagerOptions`), so their bare cache id holds only rows from their own catalog
 * endpoints. A release before that key wrote a gateway's listing under the bare id. A provider
 * whose own discovery rows carry other roots (Vertex's project URLs) is not listed.
 */
const ENDPOINT_KEYED_VENDOR_CACHES: Readonly<Record<string, true>> = { openai: true };

/**
 * The rows of `provider`'s bare cache namespace whose base URL is not one of its catalog
 * endpoints, for a provider whose discovery keys each endpoint's cache apart: another endpoint's
 * listing that an older release wrote there. Undefined when there is none, and for any other
 * provider.
 */
export function foreignVendorCacheModelIds(
	provider: string,
	models: readonly Pick<Model, "id" | "baseUrl">[],
): ReadonlySet<string> | undefined {
	if (!Object.hasOwn(ENDPOINT_KEYED_VENDOR_CACHES, provider)) return undefined;
	// Rows share a few roots; each distinct one is checked once.
	const ownRoot = new Map<string, boolean>();
	let foreign: Set<string> | undefined;
	for (const model of models) {
		let own = ownRoot.get(model.baseUrl);
		if (own === undefined) {
			own = isProviderCatalogEndpointUrl(provider, model.baseUrl);
			ownRoot.set(model.baseUrl, own);
		}
		if (!own) (foreign ??= new Set()).add(model.id);
	}
	return foreign;
}

/**
 * Whether {@link modelId} is one the provider's bundled catalog lists or in a
 * model family it serves. A redirected built-in discovery result must not turn a
 * proxy's aggregate roster into entries under the wrong provider, nor drop the
 * provider's own models whose ids classify as no family.
 */
export function providerOwnsModelId(provider: string, modelId: string): boolean {
	if (!isGeneratedProvider(provider)) return false;
	let ownership = bundledModelOwnership.get(provider);
	if (!ownership) {
		const models = getBundledModels(provider);
		ownership = {
			ids: new Set(models.map(model => model.id)),
			classes: new Set(models.map(model => model.identity.class).filter(modelClass => modelClass !== "unknown")),
		};
		bundledModelOwnership.set(provider, ownership);
	}
	if (ownership.ids.has(modelId)) return true;
	const modelClass = classifyModel(provider, modelId, { lenient: true }).class;
	return modelClass !== "unknown" && ownership.classes.has(modelClass);
}
