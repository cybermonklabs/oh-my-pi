import type { IncomingMessage } from "node:http";
import * as https from "node:https";
import * as stream from "node:stream";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { logger } from "@oh-my-pi/pi-utils";
import type { FetchImpl } from "../types";

/** `host/path` for logging; query strings can carry keys. */
function logTarget(input: string | URL | Request): string {
	try {
		const url = new URL(input instanceof Request ? input.url : input.toString());
		return `${url.host}${url.pathname}`;
	} catch {
		return "<unparseable>";
	}
}

/** Proxy host of a request init, or `"none"` when the request goes out direct. */
function initProxy(init: RequestInit | undefined): string {
	if (!init || !("proxy" in init) || typeof init.proxy !== "string") return "none";
	try {
		return new URL(init.proxy).host;
	} catch {
		return "<unparseable>";
	}
}

type CoworkTlsOptions = {
	ca?: string | string[];
	cert?: string;
	key?: string;
	rejectUnauthorized?: boolean;
	serverName?: string;
	ciphers?: string;
};

type CoworkRequestInit = RequestInit & {
	proxy?: string;
	tls?: CoworkTlsOptions;
};

type RequestBody = string | Uint8Array;

const directAgent = new https.Agent({ keepAlive: true });

/** Resolved at call time, so a proxy wrapper installed after this module loads is honored. */
const fallbackFetch: FetchImpl = (input, init) => globalThis.fetch(input, init as RequestInit);

function isHeaderRecord(headers: RequestInit["headers"]): headers is Record<string, string> {
	return headers !== undefined && !(headers instanceof Headers) && !Array.isArray(headers);
}

function resolveBody(body: RequestInit["body"]): RequestBody | undefined {
	if (typeof body === "string" || body instanceof Uint8Array) return body;
	return undefined;
}

function buildOrderedHeaders(
	url: URL,
	source: Record<string, string>,
	body: RequestBody | undefined,
): Record<string, string> {
	const headers: Record<string, string> = {};
	let hasHost = false;
	let hasContentLength = false;
	for (const name in source) {
		const lowerName = name.toLowerCase();
		if (lowerName === "host") hasHost = true;
		if (lowerName === "content-length") hasContentLength = true;
		if (lowerName === "accept-encoding" && !hasHost) {
			headers.Host = url.host;
			hasHost = true;
		}
		headers[name] = source[name];
	}
	if (!hasHost) headers.Host = url.host;
	const length = typeof body === "string" ? Buffer.byteLength(body) : body?.byteLength;
	if (!hasContentLength && length !== undefined) headers["Content-Length"] = String(length);
	return headers;
}

function resolveTlsOptions(url: URL, options: CoworkTlsOptions | undefined): tls.ConnectionOptions {
	const resolved: tls.ConnectionOptions = {
		ALPNProtocols: ["http/1.1"],
		ciphers: options?.ciphers ?? tls.DEFAULT_CIPHERS,
		rejectUnauthorized: options?.rejectUnauthorized ?? true,
		servername: options?.serverName ?? url.hostname,
	};
	if (options?.ca !== undefined) resolved.ca = options.ca;
	if (options?.cert !== undefined) resolved.cert = options.cert;
	if (options?.key !== undefined) resolved.key = options.key;
	return resolved;
}

function responseHeaders(message: IncomingMessage): Headers {
	const headers = new Headers();
	for (let index = 0; index < message.rawHeaders.length; index += 2) {
		headers.append(message.rawHeaders[index], message.rawHeaders[index + 1]);
	}
	return headers;
}

function decodedResponseStream(message: IncomingMessage): stream.Readable {
	const rawEncoding = message.headers["content-encoding"];
	const encoding = (Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding)?.trim().toLowerCase();
	let decoder: stream.Transform;
	switch (encoding) {
		case "gzip":
			decoder = zlib.createGunzip();
			break;
		case "deflate":
			decoder = zlib.createInflate();
			break;
		case "br":
			decoder = zlib.createBrotliDecompress();
			break;
		case "zstd":
			decoder = zlib.createZstdDecompress();
			break;
		default:
			return message;
	}
	// Couple decoded-body cancellation to the source so its keep-alive socket cannot be stranded.
	return stream.pipeline(message, decoder, () => {});
}

/**
 * Bun's `node:http` shim reports a response body cut off mid-stream (peer reset,
 * dead connection) as a bare `Error("aborted")` with code `ECONNRESET` — wording
 * indistinguishable from a cancellation, so retry classification treated every
 * mid-stream drop on this transport as terminal. Native `fetch` reports the same
 * failure as "The socket connection was closed unexpectedly", a recognized
 * transient. Re-raise with that wording, keeping the original as `cause`; a
 * caller abort keeps its own error.
 */
function withFetchParityErrors(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const chunk = await reader.read();
				if (chunk.done) controller.close();
				else controller.enqueue(chunk.value);
			} catch (error) {
				const prematureClose =
					!signal?.aborted &&
					error instanceof Error &&
					error.message === "aborted" &&
					(error as NodeJS.ErrnoException).code === "ECONNRESET";
				controller.error(
					prematureClose
						? Object.assign(
								new Error("The socket connection was closed unexpectedly before the response completed", {
									cause: error,
								}),
								{ code: "ECONNRESET" },
							)
						: error,
				);
			}
		},
		cancel: reason => reader.cancel(reason),
	});
}

function createResponse(message: IncomingMessage, method: string, signal: AbortSignal | undefined): Response {
	const status = message.statusCode;
	if (status === undefined) throw new Error("Cowork transport received a response without an HTTP status.");
	const hasBody = method !== "HEAD" && status !== 204 && status !== 304;
	// A bodyless response still has to be read to its end: until then the message never
	// emits `close`, so the caller's abort listener stays armed and a later abort destroys
	// the request after the fact, and the socket never returns to the keep-alive pool.
	if (!hasBody) message.resume();
	const body = hasBody ? withFetchParityErrors(stream.Readable.toWeb(decodedResponseStream(message)), signal) : null;
	return new Response(body, {
		status,
		statusText: message.statusMessage,
		headers: responseHeaders(message),
	});
}

/** Response headers worth naming when a provider rejects a request; `cf-ray` names the edge PoP. */
const DIAGNOSTIC_HEADERS = ["cf-ray", "cf-mitigated", "server", "request-id", "retry-after", "x-should-retry"];

/**
 * Request headers known to carry no secret, by lower-case name; every other header the request sends is treated as a
 * credential. Each value here is protocol or client metadata the product sets itself, and each is short or common
 * enough that redacting it would rewrite ordinary text in the log:
 * - `host`: the server's own name, which the log already shows in `url`;
 * - `content-length`: the size of the body in bytes (a number such as `2`);
 * - `content-type`, `accept`: media types such as `application/json`;
 * - `accept-encoding`: the encodings the client reads (`gzip, deflate, br, zstd`);
 * - `connection`: `keep-alive`;
 * - `user-agent`: the client's name and version, which every server it calls receives;
 * - `anthropic-version`: the API version, a date such as `2023-06-01`;
 * - `anthropic-beta`: the names of the beta features the request asks for;
 * - `anthropic-dangerous-direct-browser-access`: `true`;
 * - `x-app`: `cli`.
 */
const PUBLIC_HEADERS = new Set([
	"host",
	"content-length",
	"content-type",
	"accept",
	"accept-encoding",
	"connection",
	"user-agent",
	"anthropic-version",
	"anthropic-beta",
	"anthropic-dangerous-direct-browser-access",
	"x-app",
]);

/**
 * Headers known to carry no secret, by name prefix: `x-stainless-*` is the SDK's telemetry (OS, architecture, runtime,
 * versions, retry count, timeout), values such as `0`, `js` and `600`.
 */
const PUBLIC_HEADER_PREFIXES = ["x-stainless-"];

/**
 * Cookies known to carry no secret, by name: `locale` is a language tag such as `en`, which as a credential would
 * redact every `en` in the log (a `server: envoy` would read `[redacted]voy`).
 */
const PUBLIC_COOKIES = new Set(["locale"]);

function isPublicHeader(name: string): boolean {
	const lower = name.toLowerCase();
	return PUBLIC_HEADERS.has(lower) || PUBLIC_HEADER_PREFIXES.some(prefix => lower.startsWith(prefix));
}

/** `value` without one pair of surrounding double quotes, as a server reads a quoted cookie value. */
function unquoted(value: string): string {
	return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * Every value `headers` sends that may be a credential, by what was sent rather than by what a header is called: the
 * whole value of each header not known to carry no secret, the token of a `Bearer`, `Basic` or `Token` value, and the
 * value of each cookie, quoted and unquoted. Longest first, so a whole value is replaced before a part of it.
 */
function sentCredentials(headers: Record<string, string>): string[] {
	const values = new Set<string>();
	for (const name in headers) {
		if (isPublicHeader(name)) continue;
		const value = headers[name]?.trim();
		if (!value) continue;
		values.add(value);
		const token = value.replace(/^(?:Bearer|Basic|Token)\s+/i, "").trim();
		if (token) values.add(token);
		if (name.toLowerCase() !== "cookie") continue;
		for (const pair of value.split(";")) {
			const at = pair.indexOf("=");
			if (at >= 0 && PUBLIC_COOKIES.has(pair.slice(0, at).trim().toLowerCase())) continue;
			const cookie = (at < 0 ? pair : pair.slice(at + 1)).trim();
			if (!cookie) continue;
			values.add(cookie);
			const bare = unquoted(cookie);
			if (bare) values.add(bare);
		}
	}
	return [...values].sort((left, right) => right.length - left.length);
}

/**
 * `text` with each credential the request sent replaced by `[redacted]` wherever it occurs, at any length and inside
 * a longer word too: a rejection log never repeats a credential. One pass from the left, the longest credential first
 * at each place, so a `[redacted]` already written is never searched again.
 */
function withoutSentCredentials(text: string, credentials: string[]): string {
	let shown = "";
	let at = 0;
	while (at < text.length) {
		const credential = credentials.find(value => text.startsWith(value, at));
		if (credential) {
			shown += "[redacted]";
			at += credential.length;
		} else {
			shown += text[at];
			at += 1;
		}
	}
	return shown;
}

async function sendCoworkRequest(
	url: URL,
	init: CoworkRequestInit,
	sourceHeaders: Record<string, string>,
	body: RequestBody | undefined,
): Promise<Response> {
	const method = init.method ?? "GET";
	const signal = init.signal ?? undefined;
	const tlsOptions = resolveTlsOptions(url, init.tls);
	const headers = buildOrderedHeaders(url, sourceHeaders, body);
	const result = Promise.withResolvers<Response>();
	const release = (): void => {
		signal?.removeEventListener("abort", abort);
	};
	const abort = (): void => {
		const reason = signal?.reason;
		const error = reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError");
		request.destroy(error);
	};
	signal?.throwIfAborted();
	const request = https.request(
		{
			protocol: url.protocol,
			hostname: url.hostname,
			port: url.port || 443,
			path: `${url.pathname}${url.search}`,
			method,
			headers,
			agent: directAgent,
			...tlsOptions,
		},
		message => {
			message.once("close", release);
			const status = message.statusCode ?? 0;
			if (status >= 400) {
				logger.debug("cowork transport rejected", {
					url: `${url.host}${url.pathname}`,
					status,
					headers: Object.fromEntries(
						DIAGNOSTIC_HEADERS.filter(name => message.headers[name] !== undefined).map(name => [
							name,
							withoutSentCredentials(String(message.headers[name]), sentCredentials(headers)),
						]),
					),
				});
			}
			try {
				result.resolve(createResponse(message, method, signal));
			} catch (error) {
				message.destroy();
				release();
				result.reject(error);
			}
		},
	);
	// Added only once `request` exists: `https.request` throws synchronously on a bad header name or value, and a
	// request that was never created emits neither the 'close' nor the 'error' that runs `release()`. Nothing can abort
	// between the two statements: they are synchronous.
	signal?.addEventListener("abort", abort, { once: true });
	request.once("error", error => {
		release();
		result.reject(error);
	});
	request.end(body);
	return result.promise;
}

/**
 * Sends Cowork-profiled HTTPS requests with stable header order, HTTP/1.1, and streaming decompression.
 *
 * Proxied requests deliberately leave this transport. It runs on `node:https`,
 * and Bun's shim ignores both `agent.createConnection` and
 * `options.createConnection`: a CONNECT tunnel handed to it is silently
 * discarded and the request dials the provider directly. That turned every
 * `PI_PROXY` / `HTTPS_PROXY` setting into a no-op for Anthropic inference —
 * the proxy looked configured, the traffic left on the default route, and a
 * region-blocked egress answered `403 Request not allowed`. Bun's own `fetch`
 * honors `init.proxy`, so a configured proxy wins over the Cowork profile.
 */
export const coworkFetch: FetchImpl = async (input, init) => {
	if (
		init === undefined ||
		input instanceof Request ||
		!isHeaderRecord(init.headers) ||
		("proxy" in init && Boolean(init.proxy))
	) {
		// Reason is logged because the switch changes both the TLS fingerprint and
		// who applies the proxy.
		const reason =
			init === undefined
				? "no-init"
				: input instanceof Request
					? "request-object-input"
					: !isHeaderRecord(init.headers)
						? "headers-not-record"
						: "proxy-configured";
		logger.debug("cowork transport bypassed", { url: logTarget(input), reason, proxy: initProxy(init) });
		return fallbackFetch(input, init);
	}
	let url: URL;
	try {
		url = new URL(input);
	} catch {
		logger.debug("cowork transport bypassed", { url: "<unparseable>", reason: "unparseable-url" });
		return fallbackFetch(input, init);
	}
	if (url.protocol !== "https:") {
		logger.debug("cowork transport bypassed", { url: `${url.host}${url.pathname}`, reason: "not-https" });
		return fallbackFetch(input, init);
	}
	const body = resolveBody(init.body);
	if (init.body != null && body === undefined) {
		logger.debug("cowork transport bypassed", { url: `${url.host}${url.pathname}`, reason: "unsupported-body" });
		return fallbackFetch(input, init);
	}
	return sendCoworkRequest(url, init, init.headers, body);
};
