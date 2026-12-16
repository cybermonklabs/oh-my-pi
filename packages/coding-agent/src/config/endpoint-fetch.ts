import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { withSharedFetch } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const MAX_REDIRECTS = 20;

/**
 * A fetch for the discovery requests of one configured endpoint, made from
 * `fetchImpl`. A request to the origin of `baseUrl` carries `headers()`, if
 * given, under the headers it sets itself (its credential wins), and follows
 * its redirects by hand: a hop at that origin carries its headers again, and a
 * hop to any other origin, a change of scheme included, is refused, because
 * the configured headers and the request's credential belong to that endpoint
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
		const added = Object.entries((await headers?.()) ?? {});
		// The request's headers go on as the caller gave them unless configured headers join them
		// (or a Request carries them, which a redirect hop sent by URL would lose).
		let sent: RequestInit["headers"] = init?.headers;
		if (added.length > 0 || input instanceof Request) {
			const merged = new Headers(input instanceof Request ? input.headers : undefined);
			for (const [name, value] of new Headers(init?.headers)) merged.set(name, value);
			for (const [name, value] of added) {
				if (!merged.has(name)) merged.set(name, value);
			}
			sent = merged;
		}
		// A caller that handles redirects itself gets them as it asked.
		if (init?.redirect === "manual" || init?.redirect === "error")
			return fetchImpl(input, { ...init, headers: sent });
		let target: string | URL | Request = input;
		let request: RequestInit = { ...init, headers: sent, redirect: "manual" };
		for (let hops = 0; ; hops++) {
			const response = await fetchImpl(target, request);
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
			const method = request.method ?? (input instanceof Request ? input.method : "GET");
			// 303, and 301/302 after a POST, go on as a GET without a body (Fetch's redirect rules).
			const asGet = (response.status === 303 && method !== "HEAD") || (response.status <= 302 && method === "POST");
			request = asGet ? { ...request, method: "GET", body: undefined } : { ...request, method };
			url = next.href;
			target = url;
		}
	};
	return withSharedFetch(Object.assign(scoped, { preconnect: fetchImpl.preconnect }), fetchImpl);
}
