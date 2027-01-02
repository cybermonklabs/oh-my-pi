import type { ClientRequest, IncomingMessage } from "node:http";
import * as https from "node:https";
import * as stream from "node:stream";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import { ConnectionLostBeforeResponseError } from "../error";
import type { FetchImpl } from "../types";
import { connectTimeoutError, fetchConnectingWithin } from "../utils/connect-timeout";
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
 * is one this code cannot tell from a caller's, and the line names the host alone. The host is redacted as
 * `withoutSentCredentials` redacts, for `credentials` and each segment of the base path (`pathCredentials`: a gateway
 * key sent in the path can be a label of the host too), and each segment of the endpoint for `credentials`, a segment
 * whole. The query is never logged: it can carry a key under any name.
 */
function logTarget(url: URL, credentials: string[]): string {
	const host = withoutSentCredentials(url.host, [...credentials, ...pathCredentials(url)]);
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

/**
 * The segments of `url`'s base path, as values the request sent: each segment before the last `/v1/`, where the
 * provider appends its endpoints to a caller's base URL. A gateway that takes its key in its base URL's path sends it
 * there alone, and a server that repeats it must not get it logged. A path with no `/v1/` sends none.
 */
function pathCredentials(url: URL): string[] {
	const path = url.pathname;
	const at = path.lastIndexOf(VERSION_SEGMENT);
	if (at < 0) return [];
	return withTrimmedReadings(path.slice(0, at).split("/"));
}

/** The segment the provider's endpoints start with, after a caller's base path. */
const VERSION_SEGMENT = "/v1/";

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

/** What a request that leaves this transport sends: `sentCredentials` of its headers and `pathCredentials` of its URL. */
function inputCredentials(input: string | URL | Request, init: RequestInit | undefined): string[] {
	const sent = sentCredentials(requestHeaders(input, init));
	try {
		return [...sent, ...pathCredentials(new URL(input instanceof Request ? input.url : input.toString()))];
	} catch {
		return sent;
	}
}

/**
 * Proxy host of a request init, or `"none"` when the request goes out direct. A value the request sent is redacted
 * in it as `withoutSentCredentials` redacts (a proxy host can carry a key as a label).
 */
function initProxy(init: RequestInit | undefined, credentials: string[]): string {
	if (!init || !("proxy" in init) || typeof init.proxy !== "string") return "none";
	try {
		return withoutSentCredentials(new URL(init.proxy).host, credentials);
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
	/** See `StreamOptions.connectTimeoutMs`. */
	connectTimeoutMs?: number;
};

type RequestBody = string | Uint8Array;

const directAgent = new https.Agent({ keepAlive: true });

/** Resolved at call time, so a proxy wrapper installed after this module loads is honored. */
const fallbackFetch = (input: string | URL | Request, init: CoworkRequestInit | undefined): Promise<Response> =>
	init?.connectTimeoutMs === undefined
		? globalThis.fetch(input, init)
		: fetchConnectingWithin(init.connectTimeoutMs, globalThis.fetch, input, init);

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
	bodyBytes: number | undefined,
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
	if (!hasContentLength && bodyBytes !== undefined) headers["Content-Length"] = String(bodyBytes);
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

/** Request body write size; each write waits for the previous one to drain. */
const BODY_CHUNK_BYTES = 64 * 1024;

/**
 * Writes `body` in chunks, each after the last has drained, then ends the request.
 * Bun's shim reports `finish` for a single `end(body)` once the whole body sits in
 * its own buffer, before the socket has taken it; written this way, the request
 * ends, and `finish` fires, only after the socket has drained every chunk.
 */
function writeBody(request: ClientRequest, body: Uint8Array | undefined): void {
	let offset = 0;
	const writeNext = (): void => {
		while (body !== undefined && offset < body.byteLength) {
			if (request.destroyed) return;
			const chunk = body.subarray(offset, offset + BODY_CHUNK_BYTES);
			offset += chunk.byteLength;
			if (!request.write(chunk)) {
				request.once("drain", writeNext);
				return;
			}
		}
		request.end();
	};
	writeNext();
}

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
 * part of a caller's User-Agent, and the value of each cookie, quoted and unquoted. An encoded or decoded form of each
 * is matched where it is logged (`withoutSentCredentials`).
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
	return withTrimmedReadings(values);
}

/** Whether `byte` is a space or a tab: what an HTTP parser strips from each end of a header value. */
function isBlank(byte: number): boolean {
	return byte === 0x20 || byte === 0x09;
}

/**
 * `values`, each followed by every reading of it with the blanks it starts or ends with taken off (`readingsOf`: a
 * `%20`, a `+` or a `%09`, at any depth). A server that decodes a sent `%20key%20` writes ` key ` into a header, and
 * the HTTP parser strips those blanks, so the log holds `key` alone.
 */
function withTrimmedReadings(values: Iterable<string>): string[] {
	const all = new Set<string>();
	for (const value of values) {
		if (!value) continue;
		all.add(value);
		const bytes = asBytes(value);
		const readings = readingsOf(bytes);
		// Places a run of blank readings from the start reaches, and places a run of them to the end starts at.
		const starts = [0];
		for (let index = 0; index < starts.length; index++) {
			for (const reading of readings[starts[index]]) {
				if (isBlank(reading.byte) && !starts.includes(reading.end)) starts.push(reading.end);
			}
		}
		const ends = new Set([bytes.length]);
		for (let at = bytes.length - 1; at >= 0; at--) {
			if (readings[at].some(reading => isBlank(reading.byte) && ends.has(reading.end))) ends.add(at);
		}
		for (const start of starts) {
			for (const end of ends) {
				if (end <= start || (start === 0 && end === bytes.length)) continue;
				all.add(Buffer.from(bytes.slice(start, end), "latin1").toString("utf8"));
			}
		}
	}
	return [...all];
}

/** `value` as its UTF-8 bytes, one character per byte (Latin-1). */
function asBytes(value: string): string {
	return Buffer.from(value, "utf8").toString("latin1");
}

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
 * letter case: `%2F`, `%2f`, `%20`, `%41`) is the byte it stands for, and each other byte, a `+` too, is itself. Each
 * byte comes from the place in the logged text of the bytes it was decoded from.
 */
function percentDecoded(text: Decoded): Decoded {
	let bytes = "";
	const start: number[] = [];
	const end: number[] = [];
	for (let at = 0; at < text.bytes.length;) {
		const escape = text.bytes[at] === "%" && /^[0-9A-Fa-f]{2}$/.test(text.bytes.slice(at + 1, at + 3));
		const width = escape ? 3 : 1;
		bytes += escape ? String.fromCharCode(Number.parseInt(text.bytes.slice(at + 1, at + 3), 16)) : text.bytes[at];
		start.push(text.start[at]);
		end.push(text.end[at + width - 1]);
		at += width;
	}
	return { bytes, start, end };
}

/** One way to read a byte of a value at a place of a text: the byte, and the place its writing ends. */
type Reading = { byte: number; end: number };

/** The value of the hexadecimal digit `byte` is, in either letter case, or -1. */
function hexValue(byte: number): number {
	if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
	const lower = byte | 0x20;
	return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1;
}

/**
 * Every way to read one byte at each place of `bytes`, the bytes of a text: the byte itself, a space for a `+` (a form
 * encoder writes a space as `+`), and each percent escape that starts there: a `%` and two hexadecimal digits, in
 * either letter case, each of the three itself read at any depth (`%25` for the `%`, `%32` for a `2`), written again
 * by the escape; a `+` an escape writes reads as a space too. So each byte of a value is read however many times it
 * was encoded, whatever depth the bytes beside it have, and a `%` the value holds itself is read as it came. Built
 * from the end of the text: a place's readings use only those of the places after it, and those of its own `%`.
 */
function readingsOf(bytes: string): Reading[][] {
	const readings: Reading[][] = [];
	readings[bytes.length] = [];
	for (let at = bytes.length - 1; at >= 0; at--) {
		const byte = bytes.charCodeAt(at);
		const here: Reading[] = [{ byte, end: at + 1 }];
		if (byte === 0x2b) here.push({ byte: 0x20, end: at + 1 });
		// Each place a `%` read from here ends: an escape after one that writes `%` again ends one more.
		const percents = byte === 0x25 ? [at + 1] : [];
		for (let index = 0; index < percents.length; index++) {
			for (const high of readings[percents[index]]) {
				if (hexValue(high.byte) < 0) continue;
				for (const low of readings[high.end]) {
					if (hexValue(low.byte) < 0) continue;
					const written = hexValue(high.byte) * 16 + hexValue(low.byte);
					here.push({ byte: written, end: low.end });
					if (written === 0x2b) here.push({ byte: 0x20, end: low.end });
					if (written === 0x25) percents.push(low.end);
				}
			}
		}
		readings[at] = here;
	}
	return readings;
}

/**
 * Each run of the text `readings` reads (`readingsOf`) that writes the value `value` reads (`readingsOf` of its bytes):
 * each byte the text writes, at a depth of its own, matched to a byte the value writes, so a value a server decoded
 * (its own `%` escape written as the byte the escape stands for, its `+` as a space) is found as well as one encoded
 * again: its first byte, and the end of the longest such run from there.
 */
function runsWriting(readings: readonly Reading[][], value: readonly Reading[][]): [number, number][] {
	const runs: [number, number][] = [];
	const last = value.length - 1;
	if (last <= 0) return runs;
	for (let start = 0; start < readings.length - 1; start++) {
		if (!readings[start].some(got => value[0].some(want => want.byte === got.byte))) continue;
		// By each place in the value, the places in the text a run from `start` reached it at.
		const reached = new Map<number, Set<number>>([[0, new Set([start])]]);
		let longest = -1;
		for (let at = 0; at < last; at++) {
			for (const place of reached.get(at) ?? []) {
				for (const want of value[at]) {
					for (const got of readings[place]) {
						if (got.byte !== want.byte) continue;
						if (want.end === last) {
							longest = Math.max(longest, got.end);
							continue;
						}
						let next = reached.get(want.end);
						if (!next) reached.set(want.end, (next = new Set()));
						next.add(got.end);
					}
				}
			}
		}
		if (longest >= 0) runs.push([start, longest]);
	}
	return runs;
}

/**
 * `text` with each credential the request sent replaced by `[redacted]` wherever it occurs, at any length and inside
 * a longer word too, and each key-shaped token (`SENSITIVE_TOKEN_RE`, the shapes credential redaction scrubs from
 * outbound traffic) as well: a rejection log repeats no credential the request's headers sent, a value of a public
 * header included, in a logged header, the logged host or a logged segment of the path (`logTarget`), and no key the
 * server names. Each value is found as a server may write it: as it came, or with any of its characters
 * percent-encoded or form-encoded, in any mix of the two and any number of times over, each character at a depth of
 * its own, or decoded: each byte of the value is read the way each byte of the text is (`readingsOf`, `runsWriting`),
 * so a value that holds a `%` escape of its own is found as it came, repeated with only some of its other characters
 * encoded (as a URL parser writes it), and with that escape written as the byte it stands for and its `+` as a space
 * (as a server that decodes it writes it). Each key shape, which holds no `%`, `+` or space, is found in the text as it
 * came and in each decode of it: the text with its percent escapes decoded (`percentDecoded`: every escape, in either
 * letter case), then that decoded again, until no escape is left. Each decode is shorter than the one before it, so
 * the decodes end. Each run of characters any of them covers becomes one `[redacted]`, so a value that begins inside
 * another, or overlaps a key, is hidden whole.
 *
 * Three limits:
 * - a short sent value redacts the ordinary words of the log that hold it: with `x-api-key: en`, a `server: envoy`
 *   reads `[redacted]voy`. That is the same cost `PUBLIC_COOKIES` lists `locale` to avoid, and it costs log quality,
 *   never a secret.
 * - a value the request sent in its body, its query or a path with no `/v1/` (`pathCredentials`), and a part of a
 *   sent value the server repeats without the rest, are not matched: a server that echoes either gets it logged as it
 *   came, unless it is key-shaped.
 * - a value written in an encoding other than percent and form encoding (base64, a JSON `\u` escape) is not matched.
 */
function withoutSentCredentials(text: string, credentials: string[]): string {
	const hidden = new Uint8Array(text.length);
	const asSent = textBytes(text);
	const readings = readingsOf(asSent.bytes);
	for (const credential of credentials) {
		for (const [first, last] of runsWriting(readings, readingsOf(asBytes(credential)))) {
			hidden.fill(1, asSent.start[first], asSent.end[last - 1]);
		}
	}
	for (let decoded = asSent; ; decoded = percentDecoded(decoded)) {
		const { bytes, start, end } = decoded;
		for (const match of bytes.matchAll(SENSITIVE_TOKEN_RE)) {
			hidden.fill(1, start[match.index], end[match.index + match[0].length - 1]);
		}
		if (!PERCENT_ESCAPE.test(bytes)) break;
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
	const payload = typeof body === "string" ? Buffer.from(body) : body;
	const bodyBytes = payload?.byteLength;
	const headers = buildOrderedHeaders(url, sourceHeaders, bodyBytes);
	const result = Promise.withResolvers<Response>();
	const startedAt = performance.now();
	let connected = false;
	let bodySent = false;
	let connectTimer: NodeJS.Timeout | undefined;
	const release = (): void => {
		clearTimeout(connectTimer);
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
				// The path's own segments too: a server can repeat a gateway key sent in the path alone.
				const sent = [...credentials, ...pathCredentials(url)];
				logger.debug("cowork transport rejected", {
					url: logTarget(url, credentials),
					status,
					headers: Object.fromEntries(
						DIAGNOSTIC_HEADERS.filter(name => message.headers[name] !== undefined).map(name => [
							name,
							withoutSentCredentials(String(message.headers[name]), sent),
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
	const onConnected = (): void => {
		connected = true;
		clearTimeout(connectTimer);
	};
	if (init.connectTimeoutMs !== undefined) {
		const { connectTimeoutMs } = init;
		connectTimer = setTimeout(() => request.destroy(connectTimeoutError(url, connectTimeoutMs)), connectTimeoutMs);
	}
	request.once("socket", socket => {
		// A pooled keep-alive socket is already connected; a fresh one counts once TLS is up.
		if (socket.connecting) socket.once("secureConnect", onConnected);
		else onConnected();
	});
	request.once("finish", () => (bodySent = true));
	request.once("error", error => {
		release();
		// Failures before the connection is up keep their own error (DNS, refused, TLS), and
		// an abort keeps its reason; after a response arrived the promise is already settled.
		if (!connected || signal?.aborted) {
			result.reject(error);
			return;
		}
		result.reject(
			new ConnectionLostBeforeResponseError(error, {
				bodyBytes: bodyBytes ?? 0,
				bodySent,
				elapsedMs: performance.now() - startedAt,
			}),
		);
	});
	writeBody(request, payload);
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
		logger.debug("cowork transport bypassed", {
			url: inputTarget(input, init),
			reason,
			proxy: initProxy(init, inputCredentials(input, init)),
		});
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
