/**
 * `fetch` wrappers that authenticate plain HTTP calls to AWS Bedrock
 * endpoints: a Bedrock API key as a bearer token, else a SigV4 signature from
 * the standard AWS credential chain. Bedrock Mantle requests and Bedrock
 * control-plane model discovery use these; Converse signs its streaming
 * requests itself (`amazon-bedrock.ts`).
 */
import type { FetchImpl } from "../types";
import { fetchAuthorizedAtWire, withoutDispatchHold } from "../utils/transport-fetch";
import { invalidateAwsCredentialCache, resolveAwsCredentials } from "./aws-credentials";
import { signRequest } from "./aws-sigv4";

/** Endpoint and credential scope for {@link createAwsAuthenticatedFetch}. */
export interface AwsFetchOptions {
	/** SigV4 service name, e.g. `bedrock` (control plane) or `bedrock-mantle`. */
	service: string;
	/** Region in the SigV4 credential scope. */
	region: string;
	/** Named shared-config profile for SigV4 credential resolution. */
	profile?: string;
	/** Bedrock API key; when set, requests carry it as a bearer token instead of a signature. */
	bearerToken?: string;
	fetch?: FetchImpl;
	/** Bounds credential resolution when the request itself carries no signal. */
	signal?: AbortSignal;
}

async function requestBody(input: string | URL | Request, init?: RequestInit): Promise<Uint8Array> {
	if (init?.body !== undefined && init.body !== null) {
		if (typeof init.body === "string") return new TextEncoder().encode(init.body);
		if (init.body instanceof Uint8Array) return init.body;
		if (init.body instanceof ArrayBuffer) return new Uint8Array(init.body);
		throw new TypeError(`Cannot SigV4-sign ${init.body.constructor?.name ?? typeof init.body} request body`);
	}
	if (input instanceof Request) return new Uint8Array(await input.clone().arrayBuffer());
	return new Uint8Array();
}

function mergedHeaders(input: string | URL | Request, init?: RequestInit): Headers {
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
	return headers;
}

function createSignedFetch(options: AwsFetchOptions, baseFetch: FetchImpl): FetchImpl {
	const { service, region, profile } = options;
	return async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input.toString());
		const method = init?.method ?? (input instanceof Request ? input.method : "POST");
		const headers = mergedHeaders(input, init);
		headers.delete("authorization");
		const body = await requestBody(input, init);
		// A signed header the request does not send fails verification, so a
		// body-less GET signs no content-type.
		const contentType = headers.get("content-type");
		// A SigV4 signature carries the time it was made, and AWS rejects one more
		// than five minutes old. A dispatch hold that a human releases outlasts
		// that, so the request is signed where it leaves: after the transport's
		// holds open, on every attempt. Credentials are looked up there too, since
		// temporary ones can expire during the same wait.
		const authorize = async (wireInit: RequestInit): Promise<RequestInit> => {
			// A credential lookup is this request's prerequisite, not inference
			// traffic: it goes out unheld under its own timeouts.
			const credentials = await resolveAwsCredentials({
				profile,
				region,
				signal: init?.signal ?? options.signal,
				fetch: withoutDispatchHold(baseFetch),
			});
			const signed = await signRequest({
				method,
				host: url.host,
				path: url.pathname,
				query: url.search.slice(1),
				body,
				region,
				service,
				credentials,
				headers: contentType ? { "content-type": contentType } : undefined,
			});
			const wireHeaders = new Headers(wireInit.headers);
			wireHeaders.set("authorization", signed.authorization);
			wireHeaders.set("x-amz-date", signed["x-amz-date"]);
			wireHeaders.set("x-amz-content-sha256", signed["x-amz-content-sha256"]);
			if (signed["x-amz-security-token"]) wireHeaders.set("x-amz-security-token", signed["x-amz-security-token"]);
			return { ...wireInit, headers: wireHeaders };
		};
		const response = await fetchAuthorizedAtWire(
			baseFetch,
			url,
			method === "GET" || method === "HEAD" ? { ...init, method, headers } : { ...init, method, headers, body },
			authorize,
		);
		if (response.status === 401 || response.status === 403) invalidateAwsCredentialCache({ profile, region });
		return response;
	};
}

/**
 * A `fetch` that authenticates each request for `options.service`. SigV4
 * credentials resolve per request (cached by `aws-credentials`); a 401/403
 * drops the cached credentials so the next request re-resolves them.
 */
export function createAwsAuthenticatedFetch(options: AwsFetchOptions): FetchImpl {
	const baseFetch = options.fetch ?? (globalThis.fetch as FetchImpl);
	const { bearerToken } = options;
	const authenticatedFetch: FetchImpl = bearerToken
		? (input, init) => {
				const headers = mergedHeaders(input, init);
				headers.set("authorization", `Bearer ${bearerToken}`);
				return baseFetch(input, { ...init, headers });
			}
		: createSignedFetch(options, baseFetch);
	return Object.assign(authenticatedFetch, baseFetch.preconnect ? { preconnect: baseFetch.preconnect } : {});
}
