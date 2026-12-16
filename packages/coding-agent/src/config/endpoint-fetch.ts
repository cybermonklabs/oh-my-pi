import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { withSharedFetch } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const MAX_REDIRECTS = 20;

/**
 * A fetch for the discovery requests of one configured endpoint, made from
 * `fetchImpl`. A request to the origin of `baseUrl` is a URL with its
 * `RequestInit`, as model-list callers send it; a `Request` there is refused,
 * since its body, signal and redirect mode would not carry across the hops
 * below. Such a request carries `headers()`, if given, under the headers it
 * sets itself (its credential wins), and follows its redirects by hand: a hop
 * at that origin is sent again with the same init and headers, and a hop to
 * any other origin, a change of scheme included, is refused, because the
 * configured headers and the request's credential belong to that endpoint
 * alone (Fetch's own redirect drops only `Authorization`). Requests to other
 * origins pass through untouched, and the shared models catalog goes through
 * `fetchImpl` itself (`withSharedFetch`).
 */
export function endpointFetch(
	fetchImpl: FetchImpl,
	baseUrl: string,
	headers?: () => Promise<Record<string, string> | undefined>,
): FetchImpl {
	const origin = URL.parse(baseUrl)?.origin;
	const scoped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		let url = input instanceof Request ? input.url : String(input);
		if (origin === undefined || URL.parse(url)?.origin !== origin) return fetchImpl(input, init);
		if (input instanceof Request) {
			throw new TypeError(`Model discovery requests to ${origin} take a URL and RequestInit, not a Request`);
		}
		const added = Object.entries((await headers?.()) ?? {});
		// The request's headers go on as the caller gave them unless configured headers join them.
		let sent: RequestInit["headers"] = init?.headers;
		if (added.length > 0) {
			const merged = new Headers(init?.headers);
			for (const [name, value] of added) {
				if (!merged.has(name)) merged.set(name, value);
			}
			sent = merged;
		}
		// A caller that handles redirects itself gets them as it asked.
		if (init?.redirect === "manual" || init?.redirect === "error") return fetchImpl(url, { ...init, headers: sent });
		let request: RequestInit = { ...init, headers: sent, redirect: "manual" };
		for (let hops = 0; ; hops++) {
			const response = await fetchImpl(url, request);
			const location =
				response.status >= 300 && response.status < 400 && response.status !== 304
					? response.headers.get("location")
					: null;
			if (location === null) return response;
			const next = new URL(location, url);
			if (next.origin !== origin) {
				throw new Error(`Model discovery request redirected from ${origin} to another origin, ${next.origin}`);
			}
			if (hops >= MAX_REDIRECTS)
				throw new Error(`Model discovery request redirected more than ${MAX_REDIRECTS} times`);
			const method = request.method ?? "GET";
			// 303, and 301/302 after a POST, go on as a GET without a body (Fetch's redirect rules).
			if ((response.status === 303 && method !== "HEAD") || (response.status <= 302 && method === "POST")) {
				request = { ...request, method: "GET", body: undefined };
			}
			url = next.href;
		}
	};
	return withSharedFetch(Object.assign(scoped, { preconnect: fetchImpl.preconnect }), fetchImpl);
}
