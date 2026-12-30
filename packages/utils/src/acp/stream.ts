import { escapeJsonLineBreakers, stringifyDeepJson } from "../json";
import * as logger from "../logger";
import { type AnyMessage, RequestError } from "./transport";

/** Session updates can carry tool arguments deeper than `JSON.stringify` can write. */
const MESSAGE_JSON = { probeDepth: true } as const;

/** Bidirectional JSON-RPC message transport. */
export interface Stream {
	writable: WritableStream<AnyMessage>;
	readable: ReadableStream<AnyMessage>;
}

/** A bound on the lines that {@link ndJsonStream} writes, for a peer that reads no longer ones. */
export interface LineLimit {
	/** Most bytes one line may take, its newline included. */
	readonly maxBytes: number;
	/**
	 * What to send in place of a message whose line would be longer; the message itself by default. It must not
	 * throw: that would end the stream. A message that is still too long never goes out: a request fails with an
	 * internal error, a response becomes one, and a notification is left out and logged.
	 */
	readonly shorten?: (message: AnyMessage) => AnyMessage[];
}

/** Converts byte-oriented newline-delimited JSON streams to an ACP message transport. */
export function ndJsonStream(
	output: WritableStream<Uint8Array>,
	input: ReadableStream<Uint8Array>,
	limit?: LineLimit,
): Stream {
	const decoder = new TextDecoder();
	/** Takes the answer to a request that did not go out; undefined once the input has ended. */
	let inbound: ReadableStreamDefaultController<AnyMessage> | undefined;

	/** The lines that go out for a message whose own line is longer than the limit. */
	function linesWithin({ maxBytes, shorten }: LineLimit, message: AnyMessage): Uint8Array[] {
		const lines: Uint8Array[] = [];
		for (const part of shorten?.(message) ?? [message]) {
			const line = encodeLine(part);
			if (line.byteLength <= maxBytes) {
				lines.push(line);
				continue;
			}
			const bytes = line.byteLength;
			const { error } = RequestError.internalError(
				{ bytes, maxBytes },
				`a message of ${bytes} bytes is longer than the ${maxBytes} bytes a line may have`,
			).toResult();
			if (!("method" in part)) lines.push(encodeLine({ jsonrpc: "2.0", id: part.id, error }));
			else if ("id" in part) inbound?.enqueue({ jsonrpc: "2.0", id: part.id, error });
			else logger.warn("Left out an ACP notification that is too long", { method: part.method, bytes, maxBytes });
		}
		return lines;
	}

	const writable = new WritableStream<AnyMessage>({
		async write(message) {
			const line = encodeLine(message);
			const lines = limit && line.byteLength > limit.maxBytes ? linesWithin(limit, message) : [line];
			const writer = output.getWriter();
			try {
				for (const each of lines) await writer.write(each);
			} finally {
				writer.releaseLock();
			}
		},
		async close() {
			const writer = output.getWriter();
			try {
				await writer.close();
			} finally {
				writer.releaseLock();
			}
		},
		async abort(reason) {
			const writer = output.getWriter();
			try {
				await writer.abort(reason);
			} finally {
				writer.releaseLock();
			}
		},
	});
	let buffered = "";
	const readable = new ReadableStream<AnyMessage>({
		async start(controller) {
			inbound = controller;
			const reader = input.getReader();
			try {
				while (true) {
					const next = await reader.read();
					if (next.done) break;
					buffered += decoder.decode(next.value, { stream: true });
					let newline = buffered.indexOf("\n");
					while (newline >= 0) {
						const line = buffered.slice(0, newline).trimEnd();
						buffered = buffered.slice(newline + 1);
						if (line.length > 0) controller.enqueue(parseMessage(line));
						newline = buffered.indexOf("\n");
					}
				}
				buffered += decoder.decode();
				const finalLine = buffered.trim();
				if (finalLine.length > 0) controller.enqueue(parseMessage(finalLine));
				inbound = undefined;
				controller.close();
			} catch (error) {
				inbound = undefined;
				controller.error(error);
			} finally {
				reader.releaseLock();
			}
		},
	});
	return { writable, readable };
}

const encoder = new TextEncoder();

function encodeLine(message: AnyMessage): Uint8Array {
	return encoder.encode(`${escapeJsonLineBreakers(stringifyDeepJson(message, MESSAGE_JSON)!)}\n`);
}

function parseMessage(line: string): AnyMessage {
	const value: unknown = JSON.parse(line);
	if (
		typeof value !== "object" ||
		value === null ||
		Array.isArray(value) ||
		!("jsonrpc" in value) ||
		value.jsonrpc !== "2.0"
	) {
		throw new Error("Invalid JSON-RPC message");
	}
	return value as AnyMessage;
}
