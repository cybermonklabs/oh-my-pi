/**
 * Keeps the keys the live-provider legs give out (../oauth.ts) out of every provider error this process reads.
 *
 * A provider's error can repeat the credential it was sent (a gateway or a proxy that names the key it refused), and a
 * test prints that error: in an assertion message (`Error: ${response.errorMessage}`), a failed match or a log line.
 * So the first key given out wraps each client the providers read a response through, and from then on each key is
 * replaced by its name in brackets (`[OPENAI_API_KEY]`) before a provider reads:
 * - `fetch`: a response that is not 2xx and whose body holds a key;
 * - `node:http` and `node:https` (the Anthropic provider's own transport, cowork-fetch, runs on `node:https`): a
 *   response of status 400 or more whose body, decoded as its content-encoding says, holds a key; it reaches the
 *   request's listener with the masked body and no content-encoding;
 * - WebSocket clients, Bun's own and the `ws` module (the Codex and GitLab Duo transports): each incoming frame that
 *   holds a key, text or binary.
 *
 * A 2xx response, a stream included, passes as it came. Requests still carry the keys.
 */
import * as http from "node:http";
import * as net from "node:net";
import * as zlib from "node:zlib";

/** Each key given out, with the name a masked text shows in its place. */
const givenKeys = new Map<string, string>();

/** `text` with each key given out replaced by its name in brackets. */
export function maskKeys(text: string): string {
	let shown = text;
	for (const [given, name] of givenKeys) shown = shown.replaceAll(given, `[${name}]`);
	return shown;
}

/** Mask `key` as `[name]` in every provider error this process reads from now on. */
export function maskKey(key: string, name: string): void {
	if (!key) return;
	if (givenKeys.size === 0) {
		maskFetch();
		maskNodeHttp();
		maskWebSocketFrames(globalThis.WebSocket.prototype);
		maskWebSocketFrames(wsModulePrototype());
	}
	givenKeys.set(key, name);
}

function maskFetch(): void {
	const inner = globalThis.fetch;
	const masked = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
		const response = await inner(input, init);
		if (response.ok || response.body === null) return response;
		const body = await response.clone().text();
		const shown = maskKeys(body);
		if (shown === body) return response;
		const headers = new Headers(response.headers);
		headers.delete("content-length");
		headers.delete("content-encoding");
		return new Response(shown, { status: response.status, statusText: response.statusText, headers });
	};
	globalThis.fetch = Object.assign(masked, { preconnect: inner.preconnect });
}

/** A `node:http` response replayed from bytes already read; it reads nothing from its socket. */
class ReplayedMessage extends http.IncomingMessage {
	override _read(): void {}
}

/** `body` decoded as `encoding` says; undefined for an encoding not read here. */
function decodeBody(body: Buffer, encoding: string | undefined): Buffer | undefined {
	switch (encoding?.trim().toLowerCase()) {
		case undefined:
		case "":
		case "identity":
			return body;
		case "gzip":
			return zlib.gunzipSync(body);
		case "deflate":
			return zlib.inflateSync(body);
		case "br":
			return zlib.brotliDecompressSync(body);
		case "zstd":
			return zlib.zstdDecompressSync(body);
		default:
			return undefined;
	}
}

/**
 * `source` replayed with the body read from it: masked and decoded when it holds a key, else as it came. A body cut off
 * by `error` is not replayed; the replay ends with that error.
 */
function replay(source: http.IncomingMessage, raw: Buffer, error: Error | undefined): http.IncomingMessage {
	const message = new ReplayedMessage(new net.Socket());
	message.statusCode = source.statusCode;
	message.statusMessage = source.statusMessage;
	message.headers = { ...source.headers };
	message.rawHeaders = [...source.rawHeaders];
	if (error) {
		message.destroy(error);
		return message;
	}
	let body = raw;
	try {
		const encoding = source.headers["content-encoding"];
		const decoded = decodeBody(raw, Array.isArray(encoding) ? encoding[0] : encoding);
		const text = decoded?.toString("utf8");
		const shown = text === undefined ? undefined : maskKeys(text);
		if (shown !== undefined && shown !== text) {
			body = Buffer.from(shown);
			delete message.headers["content-encoding"];
			delete message.headers["content-length"];
			const kept: string[] = [];
			for (let index = 0; index < source.rawHeaders.length; index += 2) {
				const name = source.rawHeaders[index];
				if (/^content-(?:encoding|length)$/i.test(name)) continue;
				kept.push(name, source.rawHeaders[index + 1]);
			}
			message.rawHeaders = kept;
		}
	} catch {
		// A body that does not decode passes as it came: the reader fails on it as it would have.
	}
	message.push(body);
	message.push(null);
	return message;
}

type ClientRequestEmit = (this: http.ClientRequest, event: string | symbol, ...args: unknown[]) => boolean;

function maskNodeHttp(): void {
	// The overloads of `emit` take no replacement; this one keeps their behavior for every event but `response`.
	const prototype = http.ClientRequest.prototype as unknown as { emit: ClientRequestEmit };
	const emit = prototype.emit;
	prototype.emit = function (event, ...args) {
		const source = args[0];
		if (event !== "response" || !(source instanceof http.IncomingMessage) || (source.statusCode ?? 0) < 400) {
			return emit.call(this, event, ...args);
		}
		const chunks: Buffer[] = [];
		let settled = false;
		const settle = (error?: Error): void => {
			if (settled) return;
			settled = true;
			emit.call(this, "response", replay(source, Buffer.concat(chunks), error));
		};
		source.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
		source.once("end", () => settle());
		source.once("error", error => settle(error));
		source.once("close", () => settle(new Error("aborted")));
		return true;
	};
}

/** The prototype of the `ws` module's WebSocket (Bun's own module, which responses-websocket-connection.ts loads). */
function wsModulePrototype(): object {
	const WsSocket = require("ws") as { prototype: object };
	return WsSocket.prototype;
}

/** `event` with each key in its data masked; the same event when its data holds none. */
function maskedFrame(event: MessageEvent): MessageEvent {
	const data: unknown = event.data;
	if (typeof data === "string") {
		const shown = maskKeys(data);
		return shown === data ? event : new MessageEvent("message", { data: shown });
	}
	if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) return event;
	const text = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString("utf8");
	const shown = maskKeys(text);
	if (shown === text) return event;
	const masked = Buffer.from(shown);
	if (Buffer.isBuffer(data)) return new MessageEvent("message", { data: masked });
	if (data instanceof Uint8Array) return new MessageEvent("message", { data: new Uint8Array(masked) });
	return new MessageEvent("message", { data: new Uint8Array(masked).buffer });
}

/** Mask the frames each `onmessage` listener set on a socket of `prototype` receives. */
function maskWebSocketFrames(prototype: object): void {
	const accessor = Object.getOwnPropertyDescriptor(prototype, "onmessage");
	const set = accessor?.set;
	if (!accessor || !set) throw new Error("key-mask: this WebSocket class has no onmessage setter to wrap");
	Object.defineProperty(prototype, "onmessage", {
		...accessor,
		set(this: unknown, listener: unknown) {
			if (typeof listener !== "function") {
				set.call(this, listener);
				return;
			}
			set.call(this, (event: MessageEvent) => listener.call(this, maskedFrame(event)));
		},
	});
}
