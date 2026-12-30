import type { IncomingMessage } from "node:http";
import * as https from "node:https";
import * as stream from "node:stream";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import type { FetchImpl } from "../types";
import { getClaudeCodeUserAgent, getClaudeCodeVersion } from "./claude-code-fingerprint";
import { SENSITIVE_TOKEN_RE } from "./transform-messages";

/**
 * The path the Anthropic provider appends to its base URL for every request this transport sends (`anthropic.ts`,
 * `anthropic-client.ts`): the one part of a request's path this code writes from its own constants.
 */
const ENDPOINT_PATH = "/v1/messages";

/**
 * `host/path` of `url` for a log line, with no part of the path a caller wrote: a gateway can take a key in its base
 * URL's path, and only the header-sent values of a request are known here. A path that ends in `ENDPOINT_PATH` is
 * logged with each segment before it (the caller's base path) as `[redacted]` and the endpoint as it is; any other path
 * is one this code cannot tell from a caller's, and the line names the host alone. The host, and each segment of the
 * endpoint, is redacted as `withoutSentCredentials` redacts, a segment whole. The query is never logged: it can carry
 * a key under any name.
 */
function logTarget(url: URL, credentials: string[]): string {
	const host = withoutSentCredentials(url.host, credentials);
	const path = url.pathname;
	if (!path.endsWith(ENDPOINT_PATH)) return host;
	const base = path
		.slice(0, path.length - ENDPOINT_PATH.length)
		.split("/")
		.map(segment => (segment === "" ? segment : "[redacted]"));
	const endpoint = ENDPOINT_PATH.slice(1)
		.split("/")
		.map(segment => (withoutSentCredentials(segment, credentials) === segment ? segment : "[redacted]"));
	return `${host}${[...base, ...endpoint].join("/")}`;
}

/** The headers a request sends, as a record: from `init`, else from a `Request` input; none when they cannot be read. */
function requestHeaders(input: string | URL | Request, init: RequestInit | undefined): Record<string, string> {
	const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	if (source === undefined) return {};
	if (isHeaderRecord(source)) return source;
	try {
		return Object.fromEntries(new Headers(source));
	} catch {
		return {};
	}
}

/** `logTarget` of a request that leaves this transport, from its input and init; `<unparseable>` for a bad URL. */
function inputTarget(input: string | URL | Request, init: RequestInit | undefined): string {
	try {
		const url = new URL(input instanceof Request ? input.url : input.toString());
		return logTarget(url, sentCredentials(requestHeaders(input, init)));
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
 * Request headers known to carry no secret, by exact lower-case name; every other header the request sends is
 * treated as a credential. Each is a header the product or the Anthropic SDK sets to a short, common value that, as a
 * credential, would be redacted out of ordinary log text (a request-id or a `cf-ray` holds digits, `cli`, `true`):
 * - `host`: the server's own name, which the log already shows in `url`;
 * - `content-length`: the size of the body in bytes (a number such as `2`);
 * - `content-type`, `accept`: `application/json`;
 * - `accept-encoding`: `gzip, deflate, br, zstd`;
 * - `connection`: `keep-alive`;
 * - `anthropic-version`: the API version, a date such as `2023-06-01`;
 * - `anthropic-dangerous-direct-browser-access`: `true`;
 * - `x-app`: `cli`;
 * - the SDK's telemetry: `x-stainless-arch` (`x64`), `x-stainless-lang` (`js`), `x-stainless-os` (`Linux`),
 *   `x-stainless-package-version` (a version such as `0.81.0`), `x-stainless-retry-count` (`0`),
 *   `x-stainless-runtime` (`node`), `x-stainless-runtime-version` (`v26.12.1`), `x-stainless-timeout` (`600`).
 * A caller's value under one of these names is logged as it came, unless it is key-shaped (`withoutSentCredentials`).
 * `user-agent` is not on the list: a caller can set it (model headers and `ANTHROPIC_CUSTOM_HEADERS` reach the request
 * unchanged on the API-key and Cloudflare branches, and a `claude-cli` one on the OAuth branch), so only the value the
 * product writes itself is known to carry no secret (`isProductUserAgent`). `anthropic-beta` is not on the list
 * either: a caller sets it on the OAuth override path, and its value is long and distinctive, so redacting it changes
 * no ordinary text.
 */
const PUBLIC_HEADERS: Record<string, true> = {
	host: true,
	"content-length": true,
	"content-type": true,
	accept: true,
	"accept-encoding": true,
	connection: true,
	"anthropic-version": true,
	"anthropic-dangerous-direct-browser-access": true,
	"x-app": true,
	"x-stainless-arch": true,
	"x-stainless-lang": true,
	"x-stainless-os": true,
	"x-stainless-package-version": true,
	"x-stainless-retry-count": true,
	"x-stainless-runtime": true,
	"x-stainless-runtime-version": true,
	"x-stainless-timeout": true,
};

/** Words that make a header name a credential's, on the list of public headers or not. */
const SECRET_NAME = /token|secret|key|auth|session|cookie|password|credential|signature/;

/**
 * Cookies known to carry no secret, by name: `locale` is a language tag such as `en`, which as a credential would
 * redact every `en` in the log (a `server: envoy` would read `[redacted]voy`).
 */
const PUBLIC_COOKIES: Record<string, true> = { locale: true };

/**
 * A version a product writes, and nothing else: three dot-separated numbers of at most five digits (`2.1.326`). No
 * suffix, prefix or longer number passes, so no opaque text, and no PIN, is taken for a version.
 */
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

/**
 * Whether `value` is a User-Agent the product writes itself: omp's own, which the transport sets when a request has
 * none and which is a build constant; or Claude Code's, which the OAuth branch sends unless the caller gave a
 * `claude-cli` one. Claude Code's version comes from `PI_AI_CLAUDE_CODE_VERSION` when that is set, so it is the
 * product's own value only while it is a version: an operator who writes other text there writes a value this log
 * treats as a credential.
 */
function isProductUserAgent(value: string): boolean {
	if (value === USER_AGENT) return true;
	return value === getClaudeCodeUserAgent() && VERSION.test(getClaudeCodeVersion());
}

/** Whether the header `name` with `value` is known to carry no secret: a name on the list, or the product's User-Agent. */
function isPublicHeader(name: string, value: string): boolean {
	const lower = name.toLowerCase();
	if (lower === "user-agent") return isProductUserAgent(value.trim());
	return PUBLIC_HEADERS[lower] === true && !SECRET_NAME.test(lower);
}

/**
 * The parts of a User-Agent a server may read out of it and repeat on its own: each product (`name/version`), the
 * name and the version of that product apart, the text of each comment, and each item of a comment (separated by `;`
 * or `,`). A part that is a version is left out: a server that repeats `2.1.326` repeats no secret, and redacting a
 * version would redact it out of ordinary log text.
 */
function userAgentParts(value: string): string[] {
	const parts: string[] = [];
	const add = (part: string): void => {
		const shown = part.trim();
		if (shown && !VERSION.test(shown)) parts.push(shown);
	};
	for (const match of value.matchAll(/\(([^()]*)\)|[^\s()]+/g)) {
		const comment = match[1];
		if (comment !== undefined) {
			add(comment);
			for (const item of comment.split(/[;,]/)) add(item);
			continue;
		}
		const product = match[0];
		add(product);
		const slash = product.indexOf("/");
		if (slash < 0) continue;
		add(product.slice(0, slash));
		add(product.slice(slash + 1));
	}
	return parts;
}

/** `value` without one pair of surrounding double quotes, as a server reads a quoted cookie value. */
function unquoted(value: string): string {
	return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * Every value `headers` sends that may be a credential, by what was sent rather than by what a header is called: the
 * whole value of each header not known to carry no secret, the token of a `Bearer`, `Basic` or `Token` value, each
 * part of a caller's User-Agent, and the value of each cookie, quoted and unquoted. A percent-encoded form of each is
 * matched where it is logged (`withoutSentCredentials`).
 */
function sentCredentials(headers: Record<string, string>): string[] {
	const values = new Set<string>();
	for (const name in headers) {
		const value = headers[name]?.trim();
		if (!value || isPublicHeader(name, value)) continue;
		values.add(value);
		const token = value.replace(/^(?:Bearer|Basic|Token)\s+/i, "").trim();
		if (token) values.add(token);
		const lower = name.toLowerCase();
		if (lower === "user-agent") for (const part of userAgentParts(value)) values.add(part);
		if (lower !== "cookie") continue;
		for (const pair of value.split(";")) {
			const at = pair.indexOf("=");
			if (at >= 0 && PUBLIC_COOKIES[pair.slice(0, at).trim().toLowerCase()] === true) continue;
			const cookie = (at < 0 ? pair : pair.slice(at + 1)).trim();
			if (!cookie) continue;
			values.add(cookie);
			const bare = unquoted(cookie);
			if (bare) values.add(bare);
		}
	}
	return [...values];
}

/** `value` as its UTF-8 bytes, one character per byte (Latin-1). */
function asBytes(value: string): string {
	return Buffer.from(value, "utf8").toString("latin1");
}

/**
 * How many times `withoutSentCredentials` decodes a text's percent escapes, each decode of the bytes the one before
 * gave: a value a server repeats percent-encoded up to 4 times over is found. A text that still holds an escape after
 * the 4th decode can hold a value encoded once more, which no decode here reaches, so it is logged as `WITHHELD`.
 */
const DECODE_LIMIT = 4;

/** What `withoutSentCredentials` gives for a text that still holds a percent escape after `DECODE_LIMIT` decodes. */
const WITHHELD = `[withheld: percent escapes left after ${DECODE_LIMIT} decodes]`;

/** A percent escape: `%` and any two hexadecimal digits, in either letter case. */
const PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/;

/** A text as bytes, one character per byte (Latin-1), with the place in the logged text each byte came from. */
type Decoded = { bytes: string; start: number[]; end: number[] };

/** `text` as its UTF-8 bytes, each from the place of the character it is a byte of. */
function textBytes(text: string): Decoded {
	let bytes = "";
	const start: number[] = [];
	const end: number[] = [];
	for (let at = 0; at < text.length;) {
		const width = (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
		for (const byte of asBytes(text.slice(at, at + width))) {
			bytes += byte;
			start.push(at);
			end.push(at + width);
		}
		at += width;
	}
	return { bytes, start, end };
}

/**
 * `text` decoded once, as a server reads it: each percent escape (`%` and any two hexadecimal digits, in either
 * letter case: `%2F`, `%2f`, `%20`, `%41`) is the byte it stands for, with `plus` each `+` is a space (as a form
 * encoder writes one), and each other byte is itself. Each byte comes from the place in the logged text of the bytes
 * it was decoded from. A value is found in it by its own bytes (`asBytes`).
 */
function percentDecoded(text: Decoded, plus: boolean): Decoded {
	let bytes = "";
	const start: number[] = [];
	const end: number[] = [];
	for (let at = 0; at < text.bytes.length;) {
		const escape = text.bytes[at] === "%" && /^[0-9A-Fa-f]{2}$/.test(text.bytes.slice(at + 1, at + 3));
		const width = escape ? 3 : 1;
		bytes += escape
			? String.fromCharCode(Number.parseInt(text.bytes.slice(at + 1, at + 3), 16))
			: plus && text.bytes[at] === "+"
				? " "
				: text.bytes[at];
		start.push(text.start[at]);
		end.push(text.end[at + width - 1]);
		at += width;
	}
	return { bytes, start, end };
}

/**
 * `text` with each credential the request sent replaced by `[redacted]` wherever it occurs, at any length and inside
 * a longer word too, and each key-shaped token (`SENSITIVE_TOKEN_RE`, the shapes credential redaction scrubs from
 * outbound traffic) as well: a rejection log repeats no credential the request's headers sent, a value of a public
 * header included, in a logged header, the logged host or a logged segment of the path (`logTarget`), and no key the
 * server names. Each value and each key shape is found in the text as it came and in each decode of it: the text
 * with its percent escapes decoded (`percentDecoded`: every escape, in either letter case, and a `+` read both as
 * itself and as a space), then that decoded again, until a decode changes nothing or after `DECODE_LIMIT` (4)
 * decodes. So a value a server writes with some or all of its characters percent-encoded, or form-encoded, once or up
 * to 4 times over, is found too. Each run of characters any of them covers becomes one `[redacted]`, so a value that
 * begins inside another, or overlaps a key, is hidden whole. A text that still holds a percent escape after the 4th
 * decode is logged as `WITHHELD`, whole.
 *
 * Three limits:
 * - a short sent value redacts the ordinary words of the log that hold it: with `x-api-key: en`, a `server: envoy`
 *   reads `[redacted]voy`. That is the same cost `PUBLIC_COOKIES` lists `locale` to avoid, and it costs log quality,
 *   never a secret.
 * - a text percent-encoded more than 4 times over, a value in it or not, is logged as `WITHHELD`: that too costs log
 *   quality, never a secret.
 * - a value the request sent in its body, and a part of a sent value the server repeats without the rest, are not
 *   matched: a server that echoes either gets it logged as it came, unless it is key-shaped.
 */
function withoutSentCredentials(text: string, credentials: string[]): string {
	const hidden = new Uint8Array(text.length);
	for (const value of credentials) {
		for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
			hidden.fill(1, at, at + value.length);
		}
	}
	for (const match of text.matchAll(SENSITIVE_TOKEN_RE)) hidden.fill(1, match.index, match.index + match[0].length);
	for (const plus of [false, true]) {
		let decoded = textBytes(text);
		for (let decodes = 0; decodes < DECODE_LIMIT; decodes++) {
			const next = percentDecoded(decoded, plus);
			if (next.bytes === decoded.bytes) break;
			decoded = next;
			const { bytes, start, end } = decoded;
			/** Hide the characters of `text` the decoded bytes `first` to `last` came from. */
			const cover = (first: number, last: number): void => {
				hidden.fill(1, start[first], end[last]);
			};
			for (const value of credentials) {
				const needle = asBytes(value);
				for (let at = bytes.indexOf(needle); at >= 0; at = bytes.indexOf(needle, at + 1)) {
					cover(at, at + needle.length - 1);
				}
			}
			for (const match of bytes.matchAll(SENSITIVE_TOKEN_RE)) cover(match.index, match.index + match[0].length - 1);
		}
		// An escape left after the last decode: a value encoded once more is not found, so no part of the text is logged.
		if (PERCENT_ESCAPE.test(decoded.bytes)) return WITHHELD;
	}
	let shown = "";
	let at = 0;
	while (at < text.length) {
		if (!hidden[at]) {
			shown += text[at];
			at += 1;
			continue;
		}
		while (at < text.length && hidden[at]) at += 1;
		shown += "[redacted]";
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
				const credentials = sentCredentials(headers);
				logger.debug("cowork transport rejected", {
					url: logTarget(url, credentials),
					status,
					headers: Object.fromEntries(
						DIAGNOSTIC_HEADERS.filter(name => message.headers[name] !== undefined).map(name => [
							name,
							withoutSentCredentials(String(message.headers[name]), credentials),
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
		logger.debug("cowork transport bypassed", { url: inputTarget(input, init), reason, proxy: initProxy(init) });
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
		logger.debug("cowork transport bypassed", { url: inputTarget(url, init), reason: "not-https" });
		return fallbackFetch(input, init);
	}
	const body = resolveBody(init.body);
	if (init.body != null && body === undefined) {
		logger.debug("cowork transport bypassed", { url: inputTarget(url, init), reason: "unsupported-body" });
		return fallbackFetch(input, init);
	}
	return sendCoworkRequest(url, init, init.headers, body);
};
