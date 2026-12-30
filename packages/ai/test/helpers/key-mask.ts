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
 *   from the deltas (a secret cut across two content blocks included), the `partial` message of each event (a copy
 *   that shows the text the deltas released, never the provider's own object), the content of each end event, the
 *   names of a tool call's argument properties as well as their values (a masked name another property already has
 *   gets a suffix, `[KEY]#2`, so no value is lost), and the final message or error, however the stream ends; an error
 *   reaches the reader as a masked copy (`maskedError`), along its whole cause chain, with its own property names, an
 *   array's names beside its indexes and a symbol's description among them, every value that is not an object by the
 *   text it converts to (a symbol's description, a number, a function's source, read past a `toString` of its own, and
 *   name), a `name` its class gives it and the kind a placeholder names masked too, and keeps its class, message,
 *   code, cause and stack. Each object of the copy is printed once as a reader prints it (`Bun.inspect`, a custom
 *   inspect function included, `String`, `JSON.stringify`), masked, and every later print of it gives that text: no
 *   print function of the error or its class runs again, so one that shows a secret only on a later call never does.
 *   A function the copy keeps as itself (its source, name and text hold no secret) prints through its own functions
 *   when a reader prints that function alone.
 * Header names are masked as header values are, with the secret's name written as a valid header token. Every header
 * is masked whatever its name, so a secret a request sent under a name a log treats as public (the SDK's
 * `x-stainless-*` telemetry) and a server repeats is masked as well.
 *
 * Secrets that overlap in a text (the end of one is the start of another) are masked as one run, named by both
 * (`[ONE+TWO]`): no part of either is left.
 *
 * A secret is found as it came, and in every text masked here (each header's name and value, a reason phrase, a
 * response's URL, a body, a WebSocket frame or close reason, each delta of a stream, and each string and property name
 * an event, a message or an error holds) percent-encoded, form-encoded or decoded too, in any mix, any number of times
 * over, each of its bytes at a depth of its own. Each byte of the text is read as itself, a `+` as a space too (a form
 * encoder's), and a `%` escape as the byte it writes, its `%` and each digit read the same way, so `%2541` is an `A`
 * encoded twice; each byte of the secret is read the same way, so a `%` escape the secret holds is found as it came
 * (`a%2Fb` sent, `a%2Fb%3F` echoed, as a URL parser writes it) and as the byte it writes (`a/b`, as a server that
 * decodes the secret writes it), and its `+` as a space too. The run of the text each secret was read from is masked.
 * The limit: any other encoding (base64, a JSON `\u` escape, an HTML entity) is not read, so a secret written in one
 * reaches the reader so written.
 *
 * A body is masked as it streams: each chunk reaches the reader when it arrives, less a tail from which the next chunk
 * may complete a secret, as it came or encoded, an escape the chunk cuts off included (`%2` at its end). The deltas of
 * one stream are masked the same way: a delta that ends in the start of a secret holds that end until the next delta
 * of the same kind, in the same content block or a later one, and the message a stream ends with is masked with its
 * text blocks joined, so a secret, or an escape of it, cut across two blocks is masked too. Only the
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

/** A run of a text that secrets given out cover, and the names of the secrets it is made of. */
type Covered = { start: number; end: number; name: string };

/**
 * The runs of a text that secrets given out cover, in order: every place each secret occurs, found by `find` in the
 * text as it came (`lengthOf` gives a secret's length there), and each place in `more` (a secret found percent-encoded,
 * `encodedPlaces`), with the places that overlap joined into one run. The run is named by each secret in it that
 * reaches past the ones before it (`[HY_ONE+HY_TWO]`), so a secret that begins inside another is covered to its end.
 * Secrets that only touch stay two runs.
 */
function coveredRuns(
	find: (secret: string, from: number) => number,
	lengthOf: (secret: string) => number,
	more: readonly Covered[] = [],
): Covered[] {
	const places: Covered[] = [...more];
	for (const [given, name] of givenKeys) {
		const length = lengthOf(given);
		for (let at = find(given, 0); at >= 0; at = find(given, at + 1))
			places.push({ start: at, end: at + length, name });
	}
	places.sort((left, right) => left.start - right.start || right.end - left.end);
	const runs: { start: number; end: number; names: string[] }[] = [];
	for (const place of places) {
		const last = runs.at(-1);
		if (!last || place.start >= last.end) {
			runs.push({ start: place.start, end: place.end, names: [place.name] });
		} else if (place.end > last.end) {
			last.end = place.end;
			if (!last.names.includes(place.name)) last.names.push(place.name);
		}
	}
	return runs.map(run => ({ start: run.start, end: run.end, name: run.names.join("+") }));
}

/** The runs of `text` that secrets given out cover as it came, and the places in `more` (`coveredRuns`). */
function coveredInText(text: string, more: readonly Covered[] = []): Covered[] {
	return coveredRuns(
		(secret, from) => text.indexOf(secret, from),
		secret => secret.length,
		more,
	);
}

/** A text as bytes, one character per byte (Latin-1), with the place in the masked text each byte came from. */
type TextBytes = { bytes: string; start: number[]; end: number[] };

/** `value` as its UTF-8 bytes, one character per byte (Latin-1). */
function asBytes(value: string): string {
	return Buffer.from(value, "utf8").toString("latin1");
}

/** `text` as its UTF-8 bytes, each from the place of the character it is a byte of. */
function textBytes(text: string): TextBytes {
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

/** One way to read a byte of a value at a place of a text: the byte, and the place its writing ends. */
type Reading = { byte: number; end: number };

/**
 * The byte of a reading the end of a text that is still arriving cuts off: an escape whose `%` or digits are still to
 * come may write any byte.
 */
const ANY_BYTE = -1;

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
 * from the end of the text: a place's readings use only those of the places after it, and those of its own `%`. With
 * `open`, the text is still arriving: an escape its end cuts off (its `%` or a digit still to come, at any depth) is
 * read as `ANY_BYTE` too, ending at the end of the text.
 */
function readingsOf(bytes: string, open = false): Reading[][] {
	const readings: Reading[][] = [];
	readings[bytes.length] = [];
	for (let at = bytes.length - 1; at >= 0; at--) {
		const byte = bytes.charCodeAt(at);
		const here: Reading[] = [{ byte, end: at + 1 }];
		if (byte === 0x2b) here.push({ byte: 0x20, end: at + 1 });
		// Each place a `%` read from here ends: an escape after one that writes `%` again ends one more.
		const percents = byte === 0x25 ? [at + 1] : [];
		let cutOff = false;
		for (let index = 0; index < percents.length; index++) {
			if (percents[index] === bytes.length) cutOff = true;
			for (const high of readings[percents[index]]) {
				if (high.byte === ANY_BYTE) cutOff = true;
				if (hexValue(high.byte) < 0) continue;
				if (high.end === bytes.length) cutOff = true;
				for (const low of readings[high.end]) {
					if (low.byte === ANY_BYTE) cutOff = true;
					if (hexValue(low.byte) < 0) continue;
					const written = hexValue(high.byte) * 16 + hexValue(low.byte);
					here.push({ byte: written, end: low.end });
					if (written === 0x2b) here.push({ byte: 0x20, end: low.end });
					if (written === 0x25) percents.push(low.end);
				}
			}
		}
		if (open && cutOff) here.push({ byte: ANY_BYTE, end: bytes.length });
		readings[at] = here;
	}
	return readings;
}

/** Each secret's bytes read as `readingsOf` reads a text: so an escape it holds is matched decoded too. */
const secretReadings = new Map<string, Reading[][]>();

/** `secret`'s readings (`secretReadings`). */
function readingsOfSecret(secret: string): Reading[][] {
	let readings = secretReadings.get(secret);
	if (!readings) secretReadings.set(secret, (readings = readingsOf(asBytes(secret))));
	return readings;
}

/** `byte` with an ASCII capital letter as its small letter, for a text whose letter case does not count. */
function folded(byte: number): number {
	return byte >= 0x41 && byte <= 0x5a ? byte | 0x20 : byte;
}

/**
 * Where the text `readings` reads (`readingsOf`) writes the bytes the value `value` reads (`readingsOf` of its bytes):
 * each byte the text writes, at a depth of its own, matched to a byte the value writes, so a value a server decoded
 * (its own escape as the byte it writes, its `+` as a space) is found too, and so is one encoded again; with `fold`,
 * in any letter case. Gives each run that writes the whole value, by its first place and the end of the longest such
 * run from there; and `heldFrom`, the first place from which a run reaches the end of the text, or a byte its end cuts
 * off (`ANY_BYTE`), before the value ends: the rest of a text still arriving may complete the value there (the text's
 * length when there is none).
 */
function runsWriting(
	readings: readonly Reading[][],
	value: readonly Reading[][],
	fold = false,
): { runs: [number, number][]; heldFrom: number } {
	const same = fold ? (left: number, right: number) => folded(left) === folded(right) : Object.is;
	const length = readings.length - 1;
	const last = value.length - 1;
	const runs: [number, number][] = [];
	let heldFrom = length;
	if (last <= 0) return { runs, heldFrom };
	for (let start = 0; start < length; start++) {
		const begins = readings[start].some(
			got => got.byte === ANY_BYTE || value[0].some(want => same(got.byte, want.byte)),
		);
		if (!begins) continue;
		// By each place in the value, the places in the text a run from `start` reached it at.
		const reached = new Map<number, Set<number>>([[0, new Set([start])]]);
		let longest = -1;
		let held = false;
		for (let at = 0; at < last; at++) {
			for (const place of reached.get(at) ?? []) {
				if (place === length) {
					held = true;
					continue;
				}
				for (const want of value[at]) {
					for (const got of readings[place]) {
						if (got.byte === ANY_BYTE) held = true;
						if (!same(got.byte, want.byte)) continue;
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
		if (held && heldFrom === length) heldFrom = start;
	}
	return { runs, heldFrom };
}

/** Whether a secret given out holds a `%` or a `+`: a server may write it decoded, in a text that holds neither. */
function secretsDecode(): boolean {
	for (const given of givenKeys.keys()) if (given.includes("%") || given.includes("+")) return true;
	return false;
}

/**
 * Every place in `bytes`, a text's bytes one character per byte, a secret given out is written in any mix of percent
 * and form encoding, any number of times over, or decoded (`runsWriting`; with `fold`, in any letter case), as places
 * in `bytes`; with `open`, also the first place from which the rest of a text still arriving may complete one
 * (`heldFrom`, the length when none). A text with neither a `%` nor a `+` writes each secret that holds neither only
 * as it came, and the callers find those.
 */
function placesInBytes(bytes: string, open: boolean, fold = false): { places: Covered[]; heldFrom: number } {
	const places: Covered[] = [];
	let heldFrom = bytes.length;
	if (!bytes.includes("%") && !bytes.includes("+") && !secretsDecode()) return { places, heldFrom };
	const readings = readingsOf(bytes, open);
	for (const [given, name] of givenKeys) {
		const found = runsWriting(readings, readingsOfSecret(given), fold);
		for (const [first, last] of found.runs) places.push({ start: first, end: last, name });
		heldFrom = Math.min(heldFrom, found.heldFrom);
	}
	return { places, heldFrom };
}

/**
 * The places in `text` a secret given out occurs encoded or decoded (`placesInBytes`), each the run of `text` its bytes
 * were read from; with `open`, `held`: how many characters at the end of `text` the rest of a text still arriving may
 * complete a secret from.
 */
function scanText(text: string, open: boolean, fold = false): { places: Covered[]; held: number } {
	if (!text.includes("%") && !text.includes("+") && !secretsDecode()) return { places: [], held: 0 };
	const { bytes, start, end } = textBytes(text);
	const found = placesInBytes(bytes, open, fold);
	return {
		places: found.places.map(place => ({ start: start[place.start], end: end[place.end - 1], name: place.name })),
		held: found.heldFrom >= bytes.length ? 0 : text.length - start[found.heldFrom],
	};
}

/**
 * Every place in `text` a secret given out occurs written in any mix of percent and form encoding, any number of
 * times over, or decoded: `scanText` of a whole text.
 */
function encodedPlaces(text: string): Covered[] {
	return scanText(text, false).places;
}

/**
 * `text` with each run that secrets given out cover, as they came, encoded or decoded (`encodedPlaces`), replaced by
 * their names in brackets.
 */
export function maskKeys(text: string): string {
	let shown = "";
	let from = 0;
	for (const run of coveredInText(text, encodedPlaces(text))) {
		shown += `${text.slice(from, run.start)}[${run.name}]`;
		from = run.end;
	}
	return shown + text.slice(from);
}

/**
 * A header name with each run that secrets given out cover replaced by their names, in any letter case (fetch and
 * `node:http` report names in lower case), as they came, encoded or decoded (`scanText`), written with only the
 * characters a header name may hold: `[OPENAI_API_KEY]` as `-OPENAI_API_KEY-`.
 */
function maskHeaderName(headerName: string): string {
	const lower = headerName.toLowerCase();
	let shown = "";
	let from = 0;
	for (const run of coveredRuns(
		(secret, at) => lower.indexOf(secret.toLowerCase(), at),
		secret => secret.length,
		scanText(headerName, false, true).places,
	)) {
		// The brackets a masked value shows are not allowed in a header name.
		shown += `${headerName.slice(from, run.start)}${`[${run.name}]`.replace(/[^0-9A-Za-z_-]/g, "-")}`;
		from = run.end;
	}
	return shown + headerName.slice(from);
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

/**
 * The runs of `bytes` that secrets given out cover (`coveredRuns`): as they came, and the places in `more`, by default
 * each place a secret is written there encoded or decoded (`placesInBytes`).
 */
function coveredInBytes(bytes: Buffer, more?: readonly Covered[]): Covered[] {
	return coveredRuns(
		(secret, from) => bytes.indexOf(Buffer.from(secret), from),
		secret => Buffer.byteLength(secret),
		more ?? placesInBytes(bytes.toString("latin1"), false).places,
	);
}

/**
 * `bytes` with each run that secrets given out cover, as they came, encoded or decoded, replaced by their names in
 * brackets; `bytes` when none.
 */
function maskBytes(bytes: Buffer): Buffer {
	const runs = coveredInBytes(bytes);
	if (runs.length === 0) return bytes;
	const parts: Buffer[] = [];
	let from = 0;
	for (const run of runs) {
		parts.push(bytes.subarray(from, run.start), Buffer.from(`[${run.name}]`));
		from = run.end;
	}
	parts.push(bytes.subarray(from));
	return Buffer.concat(parts);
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

/**
 * Where a text of `length` that is still arriving can be cut, as it came, so the part before the cut is released now:
 * before its last `held` characters (an end that begins a secret), and before every covered run that reaches past
 * that place, since a secret that begins inside a run can still make the run longer.
 */
function releasable(length: number, held: number, runs: readonly Covered[]): number {
	let cut = length - held;
	for (const run of runs) if (run.start < cut && run.end > cut) cut = run.start;
	return cut;
}

/**
 * Masks a body read chunk by chunk, a secret cut across two chunks (an escape that encodes it cut too), or two secrets
 * that overlap, included.
 */
class BodyMask {
	/** The end of the bytes so far, as it came, that the next chunk may still change the mask of. */
	#held: Buffer = Buffer.alloc(0);

	/**
	 * The masked bytes up to the end of `chunk`, less an end that may begin a secret, as it came, encoded or decoded,
	 * an escape the chunk cuts off among them; that end comes with the next.
	 */
	push(chunk: Uint8Array): Buffer {
		const pending = Buffer.concat([this.#held, chunk]);
		const encoded = placesInBytes(pending.toString("latin1"), true);
		const held = Math.max(secretStartAtEnd(pending), pending.length - encoded.heldFrom);
		const cut = releasable(pending.length, held, coveredInBytes(pending, encoded.places));
		this.#held = pending.subarray(cut);
		return maskBytes(pending.subarray(0, cut));
	}

	/** The bytes still held when the body ends, masked. */
	end(): Buffer {
		const rest = maskBytes(this.#held);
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
 * `runs` masked as one text: each run that secrets given out cover in the runs joined, across two runs too, becomes
 * their names in brackets. Each run keeps its place; the names belong to the run where the covered run ends, and the
 * parts of it in earlier runs are removed from them.
 */
function maskRuns(runs: readonly Owned[]): Owned[] {
	const text = runs.map(run => run.text).join("");
	const owners: number[] = [];
	for (const [index, run] of runs.entries()) for (let at = 0; at < run.text.length; at++) owners.push(index);
	const texts = runs.map(() => "");
	let from = 0;
	for (const covered of coveredInText(text, encodedPlaces(text))) {
		for (let at = from; at < covered.start; at++) texts[owners[at]] += text[at];
		texts[owners[covered.end - 1]] += `[${covered.name}]`;
		from = covered.end;
	}
	for (let at = from; at < text.length; at++) texts[owners[at]] += text[at];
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

/** Whether `value` is an array or an object made by an object literal: the kinds a masked copy copies. */
function isPlain(value: object): boolean {
	const prototype = Object.getPrototypeOf(value);
	return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}

/**
 * Mask, in place, every string `value` holds, however deep, under a symbol key too (a tool call's streaming JSON), and
 * the name of each property of a literal object (a tool call's parsed arguments can use any text as a name): the
 * message or the tool call an event carries. With `plainOnly`, only arrays and literal objects are entered: the ones a
 * masked copy owns.
 */
function maskInPlace(value: unknown, seen: Set<object>, plainOnly = false): void {
	if (typeof value !== "object" || value === null || seen.has(value) || Object.isFrozen(value)) return;
	if (plainOnly && !isPlain(value)) return;
	seen.add(value);
	const held = value as Record<PropertyKey, unknown>;
	if (!Array.isArray(held) && isPlain(held)) maskPropertyNames(held);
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

/** `symbol`, or a new symbol with its description masked when the description holds a secret. */
function maskedSymbol(symbol: symbol): symbol {
	const described = symbol.description;
	if (described === undefined) return symbol;
	const shown = maskKeys(described);
	return shown === described ? symbol : Symbol(shown);
}

/**
 * The names `keys` show once each secret in them is masked (a symbol's description, `maskedSymbol`), each distinct: a
 * name that holds no secret keeps it, and a masked name that another name already has, or that an earlier masked name
 * took, gets a suffix (`[KEY]#2`, `[KEY]#3`) until no other name has it, so no value is dropped.
 */
function distinctMaskedNames(keys: readonly PropertyKey[]): PropertyKey[] {
	const masked = keys.map(key =>
		typeof key === "string" ? maskKeys(key) : typeof key === "symbol" ? maskedSymbol(key) : key,
	);
	const taken = new Set<PropertyKey>(keys.filter((key, index) => masked[index] === key));
	return masked.map((name, index) => {
		if (name === keys[index]) return name;
		let distinct = name;
		for (let suffix = 2; taken.has(distinct); suffix++) distinct = `${String(name)}#${suffix}`;
		taken.add(distinct);
		return distinct;
	});
}

/**
 * Rename, in place, each property of the literal object `held` whose name holds a secret, keeping the order of its
 * properties, every value and each property's attributes; the names are `distinctMaskedNames`. An object that takes no
 * new property, or has one that cannot be removed, is left as it is.
 */
function maskPropertyNames(held: Record<PropertyKey, unknown>): void {
	const keys = Reflect.ownKeys(held);
	const names = distinctMaskedNames(keys);
	if (!Object.isExtensible(held) || names.every((name, index) => name === keys[index])) return;
	if (!keys.every(key => Object.getOwnPropertyDescriptor(held, key)?.configurable)) return;
	const descriptors = keys.map(key => Object.getOwnPropertyDescriptor(held, key) as PropertyDescriptor);
	for (const key of keys) delete held[key];
	// Defined, not assigned: an own `__proto__` property stays a property.
	for (const [index, name] of names.entries()) Object.defineProperty(held, name, descriptors[index]);
}

/** How many levels deep `maskedError` copies an error: a part deeper than this becomes a placeholder. */
const ERROR_COPY_DEPTH = 8;

/** The name of the kind of `value` (its constructor's name), each secret in it masked, for a placeholder. */
function kindOf(value: object): string {
	try {
		const name: unknown = Object.getPrototypeOf(value)?.constructor?.name;
		if (typeof name === "string" && name) return maskKeys(name);
	} catch {}
	return "Object";
}

/** What `readProperty` gives back for a property whose read throws. */
const UNREADABLE = Symbol("unreadable");

/** The value of `key` on `value`: from its own descriptor `own`, else through its prototype; `UNREADABLE` if that throws. */
function readProperty(value: object, key: PropertyKey, own?: PropertyDescriptor): unknown {
	try {
		if (own) return "value" in own ? own.value : own.get?.call(value);
		return Reflect.get(value, key);
	} catch {
		return UNREADABLE;
	}
}

/** The symbol `Bun.inspect` and `node:util`'s `inspect` find an object's own print function by. */
const CUSTOM_INSPECT = Symbol.for("nodejs.util.inspect.custom");

/** The functions a print of an object calls on it, by name: each can give another text on each call. */
const PRINT_FUNCTIONS: readonly PropertyKey[] = [CUSTOM_INSPECT, Symbol.toPrimitive, "toString", "valueOf", "toJSON"];

/** What one print of a copy gave, masked: its result, or the message of what it threw. */
type Rendering = { value: unknown } | { thrown: string };

/** Run `print` once and keep what it gave, each secret in a text masked (`Rendering`). */
function rendering(print: () => unknown): Rendering {
	try {
		const value = print();
		return { value: typeof value === "string" ? maskKeys(value) : value };
	} catch (thrown) {
		const message = typeof thrown === "object" && thrown !== null ? readProperty(thrown, "message") : thrown;
		return { thrown: maskKeys(typeof message === "string" ? message : "a print of this error threw") };
	}
}

/** What `kept` gave again: its result, or a TypeError with the message of what it threw. */
function givenAgain(kept: Rendering): unknown {
	if ("thrown" in kept) throw new TypeError(kept.thrown);
	return kept.value;
}

/**
 * Make every later print of `copy` give the text its first print gave, masked. `copy` is printed once each way a
 * reader prints it: `Bun.inspect` at any depth (a custom inspect function the copy or its class gives runs then),
 * `String` and `JSON.stringify`. Then each print function (`PRINT_FUNCTIONS`) gives those texts: each the copy holds
 * as its own property, in that property, and, with `between`, the object between the copy and its class's prototype,
 * each of the others there; so no function the copy or its class gives runs again, and a function that gives a secret
 * only on a later call never shows it.
 */
function fixPrints(copy: object, between: object | undefined): void {
	const inspected = rendering(() => Bun.inspect(copy, { depth: Number.POSITIVE_INFINITY }));
	const text = rendering(() => String(copy));
	const json = rendering(() => JSON.stringify(copy));
	const prints: Record<PropertyKey, () => unknown> = {
		[CUSTOM_INSPECT]: () => givenAgain(inspected),
		[Symbol.toPrimitive]: () => givenAgain(text),
		toString: () => givenAgain(text),
		valueOf: () => givenAgain(text),
		toJSON: () => {
			const shown = givenAgain(json);
			if (typeof shown !== "string") return shown;
			try {
				return JSON.parse(shown);
			} catch {
				return shown;
			}
		},
	};
	for (const key of PRINT_FUNCTIONS) {
		const own = Object.getOwnPropertyDescriptor(copy, key);
		if (own) {
			if (typeof own.value === "function") Object.defineProperty(copy, key, { ...own, value: prints[key] });
		} else if (between) {
			Object.defineProperty(between, key, { value: prints[key], writable: true, configurable: true });
		}
	}
}

/**
 * `error` copied with each secret it holds masked, however deep, never the error itself, and nothing in `error` is
 * changed. A string is masked, and so is a symbol's description (`maskedSymbol`). Any other value that is not an object
 * (a number, a bigint, a boolean, a function) whose text holds a secret becomes that text masked: the text `String`
 * gives, and a function's `name` and source too, its source read past a `toString` of its own. An `Error` becomes a
 * new object whose prototype is a new object (`between`) whose prototype is the error's, so it keeps its class, and
 * every own property copied this way: its message, stack, `cause` and an AggregateError's `errors`, among them, each
 * property's name masked (`distinctMaskedNames`), a symbol's too. Its name, message, stack and code that are not its
 * own are read once through its prototype and kept, masked, on `between`: a DOMException, which keeps them off its own
 * properties, shows them masked, and so does a class whose prototype gives a `name` or a `message` that holds a secret,
 * on that read or a later one. An array and a literal object are copied this way, their property names masked too, an
 * array's indexes and length kept. Any other object (a Response, a Map, a class instance that is not an Error), and
 * any part more than `ERROR_COPY_DEPTH` levels deep, is a placeholder that names its kind, each secret in that name
 * masked: `[Response not copied by the key mask]`. `copies` maps each object met to its copy, so a shared or circular
 * reference is copied once, and `betweens` each Error's copy to its `between`.
 */
function maskedCopy(
	error: unknown,
	depth: number,
	copies: Map<object, unknown>,
	betweens: Map<object, object>,
): unknown {
	if (typeof error === "string") return maskKeys(error);
	if (typeof error === "symbol") return maskedSymbol(error);
	if (typeof error !== "object" || error === null) {
		try {
			const texts =
				typeof error === "function"
					? [Function.prototype.toString.call(error), String(error.name), String(error)]
					: [String(error)];
			return texts.every(text => maskKeys(text) === text) ? error : maskKeys(texts[0]);
		} catch {
			return `[${typeof error} not copied by the key mask]`;
		}
	}
	if (copies.has(error)) return copies.get(error);
	if (depth > ERROR_COPY_DEPTH) {
		return `[${kindOf(error)} deeper than ${ERROR_COPY_DEPTH} levels, not copied by the key mask]`;
	}
	const isError = error instanceof Error;
	if (!isError && !isPlain(error)) return `[${kindOf(error)} not copied by the key mask]`;
	const between = isError ? Object.create(Object.getPrototypeOf(error)) : undefined;
	const copy = (Array.isArray(error) ? [] : Object.create(between ?? Object.getPrototypeOf(error))) as Record<
		PropertyKey,
		unknown
	>;
	copies.set(error, copy);
	if (between) betweens.set(copy, between);
	const keys = Reflect.ownKeys(error);
	// An array keeps its indexes as they are; its other names (a symbol, a word) are masked like an object's.
	const named = Array.isArray(error)
		? keys.filter(key => typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key))
		: keys;
	const maskedNames = distinctMaskedNames(named);
	const nameOf = new Map(named.map((key, index) => [key, maskedNames[index]]));
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(error, key);
		if (!descriptor || (Array.isArray(error) && key === "length")) continue;
		const item = readProperty(error, key, descriptor);
		if (item === UNREADABLE) continue;
		Object.defineProperty(copy, nameOf.get(key) ?? key, {
			value: maskedCopy(item, depth + 1, copies, betweens),
			enumerable: descriptor.enumerable,
			writable: true,
			configurable: true,
		});
	}
	if (Array.isArray(error)) {
		// Holes at the end of an array count in its length and are no index.
		const length = readProperty(error, "length", Object.getOwnPropertyDescriptor(error, "length"));
		if (typeof length === "number") (copy as unknown as unknown[]).length = length;
	}
	if (!between) return copy;
	for (const key of ["name", "message", "stack", "code"]) {
		if (Object.hasOwn(error, key)) continue;
		const item = readProperty(error, key);
		if (item === UNREADABLE || item === undefined) continue;
		// Kept on `between`: a getter of the error's class (a DOMException's, which throws on a copy, or one that
		// gives a secret on a later read) never runs on the copy.
		Object.defineProperty(between, key, {
			value: maskedCopy(item, depth + 1, copies, betweens),
			enumerable: false,
			writable: true,
			configurable: true,
		});
	}
	return copy;
}

/**
 * `error` as a reader may see it: its masked copy (`maskedCopy`), whose every object prints from now on as it printed
 * once, masked (`fixPrints`): an inner object first, so the print of an object that holds it gives its fixed text.
 * The copy keeps the error's message, code, cause, stack and class, and no print function of the error or its class
 * runs when a reader prints the copy, or a part of it, later.
 */
export function maskedError(error: unknown): unknown {
	const copies = new Map<object, unknown>();
	const betweens = new Map<object, object>();
	const copy = maskedCopy(error, 0, copies, betweens);
	// An object is met before each object it holds: the reverse order fixes each held object first.
	for (const made of [...copies.values()].reverse()) {
		if (typeof made === "object" && made !== null) fixPrints(made, betweens.get(made));
	}
	return copy;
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

/** Per stream, what the mask holds back, what it released, and the provider's message as of its last event. */
type StreamState = {
	/** By delta type, the end of the text so far, as it came, that may begin a secret, with the blocks it came from. */
	tails: Map<DeltaEvent["type"], Owned[]>;
	/** By content index, the text each text or thinking block's deltas released to the reader so far. */
	released: Map<number, string>;
	/** The provider's own message as of its last event: what text released when the stream ends is shown in. */
	message?: AssistantMessage;
};

const streamStates = new WeakMap<object, StreamState>();

function streamState(stream: object): StreamState {
	let state = streamStates.get(stream);
	if (!state) streamStates.set(stream, (state = { tails: new Map(), released: new Map() }));
	return state;
}

/**
 * The `partial` a reader gets with an event: a masked copy of the provider's message as it stands, never the object
 * the provider goes on writing, in which each text and thinking block that has had a delta shows only the text its
 * deltas released. A reader that keeps an event while the provider writes on (an event queued in the stream) never
 * sees in it more than the deltas gave it.
 */
function partialView(message: AssistantMessage, state: StreamState): AssistantMessage {
	const view = plainCopy(message);
	maskMessage(view, true);
	for (const [contentIndex, text] of state.released) {
		const block = view.content[contentIndex];
		if (block === undefined || !isPlain(block)) continue;
		if (block.type === "text") block.text = text;
		else if (block.type === "thinking") block.thinking = text;
	}
	return view;
}

/**
 * Mask every surface a reader sees of a provider's stream: each delta, the text a client joins from the deltas, the
 * `partial` message of each event, the content of each end event, and the final message.
 *
 * The deltas of one kind (text, thinking, tool-call arguments) are masked as one text, across content blocks too: a
 * delta that ends in the start of a secret holds that end, as it came, past the end of its block, until the next delta
 * of the same kind, as the body mask holds a chunk's end across wire frames; so does a secret the end of which another
 * secret may begin in. A held end that completes a secret becomes the secret's name in the block where the secret ends;
 * one that does not is delivered as a delta of its own block, late.
 *
 * Every way a stream ends goes through one routine: a `done` or an `error` event, `end(result)`, `end()`, and
 * `fail(error)`, the abort of a stream among them. It delivers what is still held, once, as deltas of the blocks it
 * came from, and masks the message the stream ends with in place, and the error it fails with.
 */
function maskEventStreams(): void {
	const prototype = AssistantMessageEventStream.prototype;
	const { push, end, fail } = prototype;
	/** Deliver `delta` of `contentIndex` as `event` would, with a partial built after it is released. */
	const deliver = (
		stream: AssistantMessageEventStream,
		event: DeltaEvent,
		contentIndex: number,
		delta: string,
		message: AssistantMessage,
	): void => {
		const state = streamState(stream);
		if (event.type !== "toolcall_delta") {
			state.released.set(contentIndex, (state.released.get(contentIndex) ?? "") + delta);
		}
		push.call(stream, { ...event, contentIndex, delta, partial: partialView(message, state) });
	};
	/** The end of `stream`, before the stream's own end runs: see maskEventStreams. */
	const finish = (stream: AssistantMessageEventStream, ending?: AssistantMessage): void => {
		const state = streamState(stream);
		if (ending) maskMessage(ending);
		if (stream.done) return;
		const message = ending ?? state.message;
		for (const [type, held] of state.tails) {
			if (!message) break;
			for (const run of mergedRuns(maskRuns(held))) {
				const event = { type, contentIndex: run.contentIndex, delta: run.text, partial: message } as DeltaEvent;
				deliver(stream, event, run.contentIndex, run.text, message);
			}
		}
		state.tails.clear();
	};
	prototype.push = function (event: AssistantMessageEvent): void {
		if (this.done) {
			push.call(this, event);
			return;
		}
		if (event.type === "done" || event.type === "error") {
			finish(this, event.type === "done" ? event.message : event.error);
			push.call(this, event);
			return;
		}
		const state = streamState(this);
		state.message = event.partial;
		if (event.type === "toolcall_end") {
			// The call is complete: its arguments are masked where they stand.
			maskInPlace(event.toolCall, new Set());
		}
		if ("delta" in event) {
			if (event.type !== "toolcall_delta" && !state.released.has(event.contentIndex)) {
				state.released.set(event.contentIndex, "");
			}
			const runs = [...(state.tails.get(event.type) ?? []), { contentIndex: event.contentIndex, text: event.delta }];
			const text = runs.map(run => run.text).join("");
			const encoded = scanText(text, true);
			const holding = Math.max(secretStartAtEndOfText(text), encoded.held);
			let release = releasable(text.length, holding, coveredInText(text, encoded.places));
			const released: Owned[] = [];
			const held: Owned[] = [];
			for (const run of runs) {
				const take = Math.max(0, Math.min(run.text.length, release));
				release -= take;
				released.push({ contentIndex: run.contentIndex, text: run.text.slice(0, take) });
				held.push({ contentIndex: run.contentIndex, text: run.text.slice(take) });
			}
			state.tails.set(
				event.type,
				held.filter(run => run.text),
			);
			const deltas = mergedRuns(maskRuns(released));
			for (const run of deltas) deliver(this, event, run.contentIndex, run.text, event.partial);
			// Each delta the provider sends reaches the reader as a delta of its block, empty when all of it is held.
			if (!deltas.some(run => run.contentIndex === event.contentIndex)) {
				deliver(this, event, event.contentIndex, "", event.partial);
			}
			return;
		}
		const partial = partialView(event.partial, state);
		if (event.type === "text_end" || event.type === "thinking_end") {
			// The block's whole text as the provider ended it, masked with the blocks before it.
			const raw = event.partial.content[event.contentIndex];
			const whole = plainCopy(event.partial);
			maskMessage(whole, true);
			const shown = whole.content[event.contentIndex];
			let content = maskKeys(event.content);
			if (raw?.type === "text" && shown?.type === "text" && raw.text === event.content) content = shown.text;
			if (raw?.type === "thinking" && shown?.type === "thinking" && raw.thinking === event.content) {
				content = shown.thinking;
			}
			push.call(this, { ...event, content, partial });
			return;
		}
		push.call(this, { ...event, partial });
	};
	prototype.end = function (result?: AssistantMessage): void {
		finish(this, result);
		end.call(this, result);
	};
	prototype.fail = function (error: unknown): void {
		if (!this.done) finish(this);
		fail.call(this, maskedError(error));
	};
}
