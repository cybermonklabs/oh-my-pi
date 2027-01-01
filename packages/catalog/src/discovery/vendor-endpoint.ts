import { isCatalogEndpointUrl } from "../compat/catalog-endpoint";
import { getBundledModelSlice } from "../models";
import { getDefaultModelDiscoveryBaseUrl } from "../provider-models/cache-provider-id";

/**
 * `scheme//host:port` of `url`. `localhost` and the loopback addresses name one
 * host, the machine itself, so a local server reached as `localhost` is the
 * server its default `127.0.0.1` address names.
 */
function endpointKey(url: URL): string {
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const loopback = host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127(\.\d{1,3}){3}$/.test(host);
	return `${url.protocol}//${loopback ? "localhost" : host}:${url.port}`;
}

const bundledEndpointsByProvider = new Map<string, ReadonlySet<string>>();

/** {@link endpointKey}s of a provider's bundled rows' addresses. A templated one (Vertex's `{location}`) is no address. */
function bundledEndpoints(provider: string): ReadonlySet<string> {
	const known = bundledEndpointsByProvider.get(provider);
	if (known) return known;
	const endpoints = new Set<string>();
	for (const row of getBundledModelSlice(provider)) {
		const url = URL.parse(row.baseUrl);
		if (url) endpoints.add(endpointKey(url));
	}
	bundledEndpointsByProvider.set(provider, endpoints);
	return endpoints;
}

/**
 * Whether `baseUrl` reaches one of `provider`'s own endpoints: its default
 * discovery address, a bundled row's, or a host its catalog entry names as its
 * own (`endpoint-hosts`, as {@link isCatalogEndpointUrl} reads it: Moonshot's
 * China host) on HTTPS's own port, since the catalog names hosts, not ports.
 * Another machine on a LAN, a regional host the catalog does not name, another
 * port on a vendor's host, or a gateway is not. Undefined when the provider
 * names no endpoint of its own, or `baseUrl` is no URL.
 */
export function isVendorEndpoint(provider: string, baseUrl: string): boolean | undefined {
	const bundled = bundledEndpoints(provider);
	const defaultUrl = URL.parse(getDefaultModelDiscoveryBaseUrl(provider) ?? "");
	const url = URL.parse(baseUrl);
	if (url === null || (bundled.size === 0 && defaultUrl === null)) return undefined;
	const key = endpointKey(url);
	if (bundled.has(key) || (defaultUrl !== null && endpointKey(defaultUrl) === key)) return true;
	const [row] = getBundledModelSlice(provider);
	return row !== undefined && url.port === "" && isCatalogEndpointUrl(row, url.href);
}
