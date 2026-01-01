/**
 * Keeps the secrets the live-provider legs give out (../oauth.ts: API keys, OAuth tokens) out of every byte a
 * provider reads back, and so out of every error, log line and assertion message a test prints.
 *
 * A provider's answer can repeat the credential it was sent (a gateway or a proxy that names the key it refused): in
 * a header, the reason phrase, the body, or an error event inside a successful stream. So the first secret given out
 * wraps each client the providers read a response through, and from then on each secret is replaced by its name in
 * brackets (`[OPENAI_API_KEY]`) before a provider reads it:
 * - `fetch`: the status text, each header and the body of every response, a stream included;
 * - `node:http` and `node:https` (the Anthropic provider's own transport, cowork-fetch, runs on `node:https`): the
 *   reason phrase, each header and the body of every response. A body in an encoding read here (gzip, deflate, br,
 *   zstd) reaches the request's listener decoded, without its content-encoding; a body in any other encoding is
 *   masked as the bytes it came as;
 * - WebSocket clients, Bun's own and the `ws` module (the Codex and GitLab Duo transports): each incoming frame, text
 *   or binary, the reason of the close, and the reason phrase and headers of the handshake response the `ws` module
 *   hands its `upgrade` and `unexpected-response` listeners;
 * - the events a provider's stream emits (`AssistantMessageEventStream`): each delta, the text a client assembles
 *   from the deltas (a secret cut across two content blocks included), the `partial` message of each event, the
 *   content of each end event, and the final message.
 * Header names are masked as header values are, with the secret's name written as a valid header token.
 *
 * A body is masked as it streams: each chunk reaches the reader when it arrives, less a tail that may begin a secret
 * the next chunk completes. The deltas of one stream are masked the same way: a delta that ends in the start of a
 * secret holds that end until the next delta of the same kind, in the same content block or a later one. Only the
 * secrets change; every other byte arrives as it came, settings that are not secret (a region, a project) included. A
 * response with no body (HEAD, 204, 304) keeps its headers and is not decoded. Requests still carry the secrets.
 *
 * Code that runs inside `withoutMasking` reads every response as it came: the OAuth exchange and the auth-file write
 * (../oauth.ts) must store the credentials the endpoint sent, never a mask.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as http from "node:http";
import * as net from "node:net";
import * as zlib from "node:zlib";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

/** Each secret given out, with the name a masked text shows in its place. */
const givenKeys = new Map<string, string>();

/** `text` with each secret given out replaced by its name in brackets. */
export function maskKeys(text: string): string {
	let shown = text;
	for (const [given, name] of givenKeys) shown = shown.replaceAll(given, `[${name}]`);
	return shown;
}

/**
 * A header name with each secret given out replaced by its name, in any letter case (fetch and `node:http` report
 * names in lower case), written with only the characters a header name may hold: `[OPENAI_API_KEY]` as
 * `-OPENAI_API_KEY-`.
 */
function maskHeaderName(headerName: string): string {
	let shown = headerName;
	for (const [given, name] of givenKeys) {
		const lower = shown.toLowerCase();
		const secret = given.toLowerCase();
		if (!lower.includes(secret)) continue;
		// The brackets a masked value shows are not allowed in a header name.
		const token = `[${name}]`.replace(/[^0-9A-Za-z_-]/g, "-");
		let rebuilt = "";
		let from = 0;
		for (let at = lower.indexOf(secret); at >= 0; at = lower.indexOf(secret, from)) {
			rebuilt += `${shown.slice(from, at)}${token}`;
			from = at + secret.length;
		}
		shown = rebuilt + shown.slice(from);
	}
	return shown;
}

/** Set while code runs inside `withoutMasking`. */
const unmasked = new AsyncLocalStorage<true>();

/** `node:http` requests ended inside `withoutMasking`: their response reaches the listener as it came. */
const unmaskedRequests = new WeakSet<http.ClientRequest>();

/**
 * Run `operation` with every response it reads as it came. For the code that stores a credential (an OAuth exchange,
 * an auth-file write): a mask there would be saved in place of the credential.
 */
export function withoutMasking<T>(operation: () => Promise<T>): Promise<T> {
	return unmasked.run(true, operation);
}

/** Mask the secret `key` as `[name]` in every response this process reads from now on. */
export function maskKey(key: string, name: string): void {
	if (!key) return;
	if (givenKeys.size === 0) {
		maskFetch();
		maskNodeHttp();
		maskWebSocketFrames(globalThis.WebSocket.prototype);
		maskWebSocketFrames(wsModulePrototype());
		maskHandshakeResponses(wsModulePrototype());
		maskEventStreams();
	}
	givenKeys.set(key, name);
}

/** `bytes` with each secret given out replaced by its name in brackets. */
function maskBytes(bytes: Buffer): Buffer {
	let shown = bytes;
	for (const [given, name] of givenKeys) {
		const secret = Buffer.from(given);
		let at = shown.indexOf(secret);
		if (at < 0) continue;
		const parts: Buffer[] = [];
		let from = 0;
		while (at >= 0) {
			parts.push(shown.subarray(from, at), Buffer.from(`[${name}]`));
			from = at + secret.length;
			at = shown.indexOf(secret, from);
		}
		parts.push(shown.subarray(from));
		shown = Buffer.concat(parts);
	}
	return shown;
}

/** The length of the longest end of `text` that begins a secret: a later delta can complete that secret. */
function secretStartAtEndOfText(text: string): number {
	let longest = 0;
	for (const given of givenKeys.keys()) {
		for (let length = Math.min(given.length - 1, text.length); length > longest; length--) {
			if (text.endsWith(given.slice(0, length))) {
				longest = length;
				break;
			}
		}
	}
	return longest;
}

/** The length of the longest end of `bytes` that begins a secret: a later chunk can complete that secret. */
function secretStartAtEnd(bytes: Buffer): number {
	let longest = 0;
	for (const given of givenKeys.keys()) {
		const secret = Buffer.from(given);
		for (let length = Math.min(secret.length - 1, bytes.length); length > longest; length--) {
			if (bytes.subarray(bytes.length - length).equals(secret.subarray(0, length))) {
				longest = length;
				break;
			}
		}
	}
	return longest;
}

/** Masks a body read chunk by chunk, a secret cut across two chunks included. */
class BodyMask {
	#held: Buffer = Buffer.alloc(0);

	/** The masked bytes up to the end of `chunk`, less an end that may begin a secret; that end comes with the next. */
	push(chunk: Uint8Array): Buffer {
		const masked = maskBytes(Buffer.concat([this.#held, chunk]));
		const held = secretStartAtEnd(masked);
		this.#held = masked.subarray(masked.length - held);
		return masked.subarray(0, masked.length - held);
	}

	/** The bytes still held when the body ends. */
	end(): Buffer {
		const rest = this.#held;
		this.#held = Buffer.alloc(0);
		return rest;
	}
}

/** Statuses whose response has no body; a `Response` with one of them refuses a body stream. */
const BODYLESS_STATUSES = new Set([101, 204, 205, 304]);

function maskFetch(): void {
	const inner = globalThis.fetch;
	const masked = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
		const response = await inner(input, init);
		if (unmasked.getStore()) return response;
		// Fetch's own precedence: the init's method over the Request's, GET when neither names one.
		const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		const headers = new Headers();
		for (const [name, value] of response.headers) headers.append(maskHeaderName(name), maskKeys(value));
		let body: ReadableStream<Uint8Array> | null = null;
		// A response with no body (a HEAD, a 204, a 304) keeps the headers of the representation it describes.
		if (response.body !== null && method !== "HEAD" && !BODYLESS_STATUSES.has(response.status)) {
			// Masking changes the body's length.
			headers.delete("content-length");
			const mask = new BodyMask();
			body = response.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						const shown = mask.push(chunk);
						if (shown.length > 0) controller.enqueue(new Uint8Array(shown));
					},
					flush(controller) {
						const rest = mask.end();
						if (rest.length > 0) controller.enqueue(new Uint8Array(rest));
					},
				}),
			);
		}
		const shown = new Response(body, {
			status: response.status,
			statusText: maskKeys(response.statusText),
			headers,
		});
		Object.defineProperties(shown, {
			url: { value: maskKeys(response.url) },
			redirected: { value: response.redirected },
		});
		return shown;
	};
	globalThis.fetch = Object.assign(masked, { preconnect: inner.preconnect });
}

/** A `node:http` response fed from another one, masked; it reads nothing from its own socket. */
class MaskedMessage extends http.IncomingMessage {
	readonly #source: http.IncomingMessage;

	constructor(source: http.IncomingMessage) {
		super(new net.Socket());
		this.#source = source;
	}

	override _read(): void {}

	override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
		// The reader gave up on the body: let the source go too, so its socket is not held.
		if (!this.#source.readableEnded) this.#source.destroy();
		callback(error);
	}
}

/** A decoder for the content-encoding `encoding`; undefined for a body read as the bytes it came as. */
function decoderFor(encoding: string | undefined): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined {
	switch (encoding) {
		case "gzip":
			return zlib.createGunzip();
		case "deflate":
			return zlib.createInflate();
		case "br":
			return zlib.createBrotliDecompress();
		case "zstd":
			return zlib.createZstdDecompress();
		default:
			return undefined;
	}
}

/** Statuses whose `node:http` response carries no body, whatever its headers say. */
const NODE_BODYLESS_STATUSES = new Set([204, 304]);

/**
 * `source` masked: its reason phrase, its headers and, as it streams, its body. A body in an encoding read here arrives
 * decoded and without its content-encoding; one cut off by an error ends the masked body with that error. A response
 * with no body (to a HEAD request, or a 1xx, 204 or 304) keeps its representation headers and is not decoded.
 */
function maskedMessage(source: http.IncomingMessage, method: string | undefined): MaskedMessage {
	const message = new MaskedMessage(source);
	const status = source.statusCode ?? 0;
	const bodyless = method?.toUpperCase() === "HEAD" || status < 200 || NODE_BODYLESS_STATUSES.has(status);
	message.statusCode = source.statusCode;
	message.statusMessage = maskKeys(source.statusMessage ?? "");
	const rawEncoding = source.headers["content-encoding"];
	const encoding = (Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding)?.trim().toLowerCase();
	const decoder = bodyless ? undefined : decoderFor(encoding);
	// Masking changes the body's length; a decoded body has no content-encoding. A bodyless response changes neither.
	const dropped = bodyless ? /^$/ : decoder ? /^content-(?:encoding|length)$/i : /^content-length$/i;
	message.headers = {};
	for (const [name, value] of Object.entries(source.headers)) {
		if (value === undefined || dropped.test(name)) continue;
		message.headers[maskHeaderName(name)] = Array.isArray(value) ? value.map(maskKeys) : maskKeys(value);
	}
	message.rawHeaders = [];
	for (let index = 0; index < source.rawHeaders.length; index += 2) {
		const name = source.rawHeaders[index];
		if (dropped.test(name)) continue;
		message.rawHeaders.push(maskHeaderName(name), maskKeys(source.rawHeaders[index + 1]));
	}

	const mask = new BodyMask();
	let sourceEnded = false;
	const deliver = (chunk: Buffer | string): void => {
		const shown = mask.push(Buffer.from(chunk));
		if (shown.length > 0) message.push(shown);
	};
	const finish = (): void => {
		const rest = mask.end();
		if (rest.length > 0) message.push(rest);
		message.push(null);
	};
	if (decoder) {
		decoder.on("data", deliver);
		decoder.once("end", finish);
		decoder.once("error", error => message.destroy(error));
	}
	source.on("data", (chunk: Buffer | string) => (decoder ? decoder.write(chunk) : deliver(chunk)));
	source.once("end", () => {
		sourceEnded = true;
		if (decoder) decoder.end();
		else finish();
	});
	source.once("error", error => message.destroy(error));
	source.once("close", () => {
		// A body cut off before its end: the error cowork-fetch reads as a dropped connection.
		if (!sourceEnded) message.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
	});
	return message;
}

type ClientRequestEmit = (this: http.ClientRequest, event: string | symbol, ...args: unknown[]) => boolean;
type ClientRequestEnd = (this: http.ClientRequest, ...args: unknown[]) => http.ClientRequest;

function maskNodeHttp(): void {
	// The overloads of `emit` and `end` take no replacement; these keep their behavior and only mark or mask.
	const prototype = http.ClientRequest.prototype as unknown as { emit: ClientRequestEmit; end: ClientRequestEnd };
	const end = prototype.end;
	prototype.end = function (...args) {
		// The response comes back on a socket callback, which may run outside the scope the request was sent in.
		if (unmasked.getStore()) unmaskedRequests.add(this);
		return end.apply(this, args);
	};
	const emit = prototype.emit;
	prototype.emit = function (event, ...args) {
		const source = args[0];
		if (
			event !== "response" ||
			!(source instanceof http.IncomingMessage) ||
			source instanceof MaskedMessage ||
			unmaskedRequests.has(this) ||
			unmasked.getStore()
		) {
			return emit.call(this, event, ...args);
		}
		return emit.call(this, "response", maskedMessage(source, this.method));
	};
}

/** The prototype of the `ws` module's WebSocket (Bun's own module, which responses-websocket-connection.ts loads). */
function wsModulePrototype(): object {
	const WsSocket = require("ws") as { prototype: object };
	return WsSocket.prototype;
}

/** `event` with each secret in its data masked; the same event when its data holds none. */
function maskedFrame(event: MessageEvent): MessageEvent {
	const data: unknown = event.data;
	if (typeof data === "string") {
		const shown = maskKeys(data);
		return shown === data ? event : new MessageEvent("message", { data: shown });
	}
	if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) return event;
	const bytes = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
	const shown = maskBytes(bytes);
	if (shown === bytes) return event;
	if (Buffer.isBuffer(data)) return new MessageEvent("message", { data: shown });
	if (data instanceof Uint8Array) return new MessageEvent("message", { data: new Uint8Array(shown) });
	return new MessageEvent("message", { data: new Uint8Array(shown).buffer });
}

/** `event` with each secret in its reason masked; the same event when its reason holds none. */
function maskedClose(event: CloseEvent): CloseEvent {
	const reason = typeof event.reason === "string" ? event.reason : "";
	const shown = maskKeys(reason);
	if (shown === reason) return event;
	return new CloseEvent("close", { code: event.code, reason: shown, wasClean: event.wasClean });
}

/** Wrap the `property` listener setter of `prototype` so each listener receives `mask(event)`. */
function wrapListener<E>(prototype: object, property: string, mask: (event: E) => E): void {
	const accessor = Object.getOwnPropertyDescriptor(prototype, property);
	const set = accessor?.set;
	if (!accessor || !set) throw new Error(`key-mask: this WebSocket class has no ${property} setter to wrap`);
	Object.defineProperty(prototype, property, {
		...accessor,
		set(this: unknown, listener: unknown) {
			if (typeof listener !== "function") {
				set.call(this, listener);
				return;
			}
			set.call(this, (event: E) => listener.call(this, mask(event)));
		},
	});
}

/** Mask the frames each `onmessage` listener, and the close each `onclose` listener, of a socket of `prototype` receives. */
function maskWebSocketFrames(prototype: object): void {
	wrapListener(prototype, "onmessage", maskedFrame);
	wrapListener(prototype, "onclose", maskedClose);
}

type EventEmit = (this: unknown, event: string | symbol, ...args: unknown[]) => boolean;

/**
 * Mask, in place, the reason phrase and headers of the handshake response a socket of `prototype` (the `ws` module's,
 * which the Codex transport inspects) hands its `upgrade` and `unexpected-response` listeners.
 */
function maskHandshakeResponses(prototype: object): void {
	const target = prototype as { emit?: EventEmit };
	const emit = target.emit;
	if (typeof emit !== "function") throw new Error("key-mask: this WebSocket class has no emit to wrap");
	target.emit = function (event, ...args) {
		const response = event === "upgrade" ? args[0] : event === "unexpected-response" ? args[1] : undefined;
		if (typeof response === "object" && response !== null) {
			if ("statusMessage" in response && typeof response.statusMessage === "string") {
				response.statusMessage = maskKeys(response.statusMessage);
			}
			if ("headers" in response && typeof response.headers === "object" && response.headers !== null) {
				const headers = response.headers as Record<string, unknown>;
				for (const [name, value] of Object.entries(headers)) {
					const shownName = maskHeaderName(name);
					if (shownName !== name) delete headers[name];
					if (typeof value === "string") headers[shownName] = maskKeys(value);
					else if (Array.isArray(value)) headers[shownName] = value.map(item => maskKeys(String(item)));
					else headers[shownName] = value;
				}
			}
		}
		return emit.call(this, event, ...args);
	};
}

type DeltaEvent = Extract<AssistantMessageEvent, { delta: string }>;

/** A piece of streamed text and the content block it belongs to. */
type Owned = { contentIndex: number; text: string };

/**
 * `runs` masked as one text: each secret given out, wherever it occurs in the runs joined, across two runs too,
 * becomes its name in brackets. Each run keeps its place; a secret's name belongs to the run where the secret ends, and
 * the parts of it in earlier runs are removed from them.
 */
function maskRuns(runs: readonly Owned[]): Owned[] {
	let text = runs.map(run => run.text).join("");
	let owners: number[] = [];
	for (const [index, run] of runs.entries()) for (let at = 0; at < run.text.length; at++) owners.push(index);
	for (const [given, name] of givenKeys) {
		let at = text.indexOf(given);
		if (at < 0) continue;
		let shown = "";
		const shownOwners: number[] = [];
		let from = 0;
		for (; at >= 0; at = text.indexOf(given, from)) {
			shown += text.slice(from, at);
			for (let index = from; index < at; index++) shownOwners.push(owners[index]);
			const mask = `[${name}]`;
			shown += mask;
			for (let index = 0; index < mask.length; index++) shownOwners.push(owners[at + given.length - 1]);
			from = at + given.length;
		}
		shown += text.slice(from);
		for (let index = from; index < text.length; index++) shownOwners.push(owners[index]);
		text = shown;
		owners = shownOwners;
	}
	const texts = runs.map(() => "");
	for (let at = 0; at < text.length; at++) texts[owners[at]] += text[at];
	return runs.map((run, index) => ({ contentIndex: run.contentIndex, text: texts[index] }));
}

/** `runs` with each run joined to the one before it when both belong to the same block; empty runs dropped. */
function mergedRuns(runs: readonly Owned[]): Owned[] {
	const merged: Owned[] = [];
	for (const run of runs) {
		if (!run.text) continue;
		const last = merged.at(-1);
		if (last?.contentIndex === run.contentIndex) last.text += run.text;
		else merged.push({ ...run });
	}
	return merged;
}

/** Whether a secret given out occurs in `text`. */
function holdsSecret(text: string): boolean {
	for (const given of givenKeys.keys()) if (text.includes(given)) return true;
	return false;
}

/** Whether a secret given out occurs in any string `value` holds, however deep, under a symbol key too. */
function holdsSecretDeep(value: unknown, seen: Set<object>): boolean {
	if (typeof value === "string") return holdsSecret(value);
	if (typeof value !== "object" || value === null || seen.has(value)) return false;
	seen.add(value);
	const held = value as Record<PropertyKey, unknown>;
	return Reflect.ownKeys(held).some(key => holdsSecretDeep(held[key], seen));
}

/** Whether `value` is an array or an object made by an object literal: the kinds a masked copy copies. */
function isPlain(value: object): boolean {
	const prototype = Object.getPrototypeOf(value);
	return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}

/**
 * Mask, in place, every string `value` holds, however deep, under a symbol key too (a tool call's streaming JSON): the
 * message or the tool call an event carries. With `plainOnly`, only arrays and literal objects are entered: the ones a
 * masked copy owns.
 */
function maskInPlace(value: unknown, seen: Set<object>, plainOnly = false): void {
	if (typeof value !== "object" || value === null || seen.has(value) || Object.isFrozen(value)) return;
	if (plainOnly && !isPlain(value)) return;
	seen.add(value);
	const held = value as Record<PropertyKey, unknown>;
	for (const key of Reflect.ownKeys(held)) {
		const item = held[key];
		if (typeof item === "string") {
			const shown = maskKeys(item);
			if (shown !== item) held[key] = shown;
		} else {
			maskInPlace(item, seen, plainOnly);
		}
	}
}

/** A copy of `value` that owns each array and literal object in it, symbol keys included; other objects are shared. */
function plainCopy<T>(value: T): T {
	if (typeof value !== "object" || value === null || !isPlain(value)) return value;
	if (Array.isArray(value)) return value.map(item => plainCopy(item)) as T;
	const copy: Record<PropertyKey, unknown> = Object.create(Object.getPrototypeOf(value));
	const source = value as Record<PropertyKey, unknown>;
	for (const key of Reflect.ownKeys(source)) copy[key] = plainCopy(source[key]);
	return copy as T;
}

/** The text blocks and the thinking blocks of `message`, each kind as the runs a reader joins. */
function textRuns(message: AssistantMessage): { text: Owned[]; thinking: Owned[] } {
	const text: Owned[] = [];
	const thinking: Owned[] = [];
	for (const [contentIndex, block] of message.content.entries()) {
		if (block.type === "text") text.push({ contentIndex, text: block.text });
		else if (block.type === "thinking") thinking.push({ contentIndex, text: block.thinking });
	}
	return { text, thinking };
}

/** Whether a secret occurs in `message`: in any string, or across two of its text or thinking blocks joined. */
function messageHoldsSecret(message: AssistantMessage): boolean {
	const { text, thinking } = textRuns(message);
	return (
		holdsSecret(text.map(run => run.text).join("")) ||
		holdsSecret(thinking.map(run => run.text).join("")) ||
		holdsSecretDeep(message, new Set())
	);
}

/**
 * Mask `message` in place: its text blocks as one text and its thinking blocks as one text (a secret cut across two
 * blocks becomes its name in the block where it ends), then every other string it holds.
 */
function maskMessage(message: AssistantMessage, plainOnly = false): void {
	const { text, thinking } = textRuns(message);
	for (const run of maskRuns(text)) {
		const block = message.content[run.contentIndex];
		if (block?.type === "text" && block.text !== run.text) block.text = run.text;
	}
	for (const run of maskRuns(thinking)) {
		const block = message.content[run.contentIndex];
		if (block?.type === "thinking" && block.thinking !== run.text) block.thinking = run.text;
	}
	maskInPlace(message, new Set(), plainOnly);
}

/** What a reader sees of a provider's message: the message itself when it holds no secret, else a masked copy. */
function messageView(message: AssistantMessage): AssistantMessage {
	if (!messageHoldsSecret(message)) return message;
	const view = plainCopy(message);
	maskMessage(view, true);
	return view;
}

/** Per stream, by delta type, the end of the text so far that may begin a secret, with the blocks it came from. */
const streamTails = new WeakMap<object, Map<DeltaEvent["type"], Owned[]>>();

/**
 * Mask every surface a reader sees of a provider's stream: each delta, the text a client joins from the deltas, the
 * `partial` message of each event, the content of each end event, and the final message.
 *
 * The deltas of one kind (text, thinking, tool-call arguments) are masked as one text, across content blocks too: a
 * delta that ends in the start of a secret holds that end, past the end of its block, until the next delta of the
 * same kind, as the body mask holds a chunk's end across wire frames. A held end that completes a secret becomes the
 * secret's name in the block where the secret ends; one that does not is delivered as a delta of its own block, late.
 * What is still held when the stream ends is delivered before the terminal event.
 *
 * A `partial` is the provider's own object when it holds no secret, so a reader that keeps it sees it grow; one that
 * holds a secret reaches the reader as a masked copy, and the provider keeps building its own. The message of a
 * `done` or an `error` is masked in place.
 */
function maskEventStreams(): void {
	const prototype = AssistantMessageEventStream.prototype;
	const push = prototype.push;
	prototype.push = function (event: AssistantMessageEvent): void {
		let tails = streamTails.get(this);
		if (!tails) streamTails.set(this, (tails = new Map()));
		if (event.type === "done" || event.type === "error") {
			const message = event.type === "done" ? event.message : event.error;
			maskMessage(message);
			for (const [type, held] of tails) {
				for (const run of mergedRuns(held)) {
					push.call(this, {
						type,
						contentIndex: run.contentIndex,
						delta: run.text,
						partial: message,
					} as DeltaEvent);
				}
			}
			tails.clear();
			push.call(this, event);
			return;
		}
		if (event.type === "toolcall_end") {
			// The call is complete: its arguments are masked where they stand.
			maskInPlace(event.toolCall, new Set());
		}
		const partial = messageView(event.partial);
		if ("delta" in event) {
			const runs = maskRuns([
				...(tails.get(event.type) ?? []),
				{ contentIndex: event.contentIndex, text: event.delta },
			]);
			let release = runs.reduce((length, run) => length + run.text.length, 0);
			release -= secretStartAtEndOfText(runs.map(run => run.text).join(""));
			const released: Owned[] = [];
			const held: Owned[] = [];
			for (const run of runs) {
				const take = Math.max(0, Math.min(run.text.length, release));
				release -= take;
				released.push({ contentIndex: run.contentIndex, text: run.text.slice(0, take) });
				held.push({ contentIndex: run.contentIndex, text: run.text.slice(take) });
			}
			const kept = held.filter(run => run.text);
			tails.set(event.type, kept);
			const deltas = mergedRuns(released);
			for (const run of deltas) {
				push.call(this, { ...event, contentIndex: run.contentIndex, delta: run.text, partial });
			}
			// Each delta the provider sends reaches the reader as a delta of its block, empty when all of it is held.
			if (!deltas.some(run => run.contentIndex === event.contentIndex)) {
				push.call(this, { ...event, delta: "", partial });
			}
			return;
		}
		if (event.type === "text_end" || event.type === "thinking_end") {
			const raw = event.partial.content[event.contentIndex];
			const shown = partial.content[event.contentIndex];
			let content = maskKeys(event.content);
			if (raw?.type === "text" && shown?.type === "text" && raw.text === event.content) content = shown.text;
			if (raw?.type === "thinking" && shown?.type === "thinking" && raw.thinking === event.content) {
				content = shown.thinking;
			}
			push.call(this, { ...event, content, partial });
			return;
		}
		push.call(this, partial === event.partial ? event : { ...event, partial });
	};
}
