import { afterEach, beforeEach, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { FetchImpl } from "@oh-my-pi/pi-ai";

/** One step of {@link timeOnFakeClock}. */
const STEP_MS = 500;
const MINUTE_MS = 60_000;

/** Refuses each connection. */
export const refused: FetchImpl = async () => {
	throw Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), {
		code: "ECONNREFUSED",
	});
};

/** Takes the request and never sends a byte; only an abort ends it. */
export const silent: FetchImpl = (_input, init) => {
	const { promise, reject } = Promise.withResolvers<Response>();
	init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
	return promise;
};

/** Sends its response headers and then nothing; only an abort ends it. */
export const headersOnly: FetchImpl = async (_input, init) =>
	new Response(
		new ReadableStream({
			start(controller) {
				init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);

const sse = (events: readonly { type: string; [field: string]: unknown }[]): Uint8Array =>
	new TextEncoder().encode(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));

const messageStart = {
	type: "message_start",
	message: {
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: "m",
		content: [],
		stop_reason: null,
		usage: { input_tokens: 10, output_tokens: 0 },
	},
};

/** An Anthropic reply whose headers come after `firstByteMs`: the heading a handoff needs, then a word each `gapMs`. */
export async function slowReply(firstByteMs: number, gapMs: number, words: number): Promise<Response> {
	await Bun.sleep(firstByteMs);
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			controller.enqueue(
				sse([
					messageStart,
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "## Goal\n" } },
				]),
			);
			for (let i = 0; i < words; i++) {
				await Bun.sleep(gapMs);
				const delta = { type: "text_delta", text: `word${i} ` };
				controller.enqueue(sse([{ type: "content_block_delta", index: 0, delta }]));
			}
			controller.enqueue(
				sse([
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
					{ type: "message_stop" },
				]),
			);
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** An Anthropic reply that calls the tool `name` and ends. */
export function toolCallReply(name: string): Response {
	return new Response(
		sse([
			messageStart,
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
			{ type: "message_stop" },
		]),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

/** Sends the calling file's requests uncompressed: a body is compressed on a real thread, and the fake clock runs on. */
export function withPlainRequestBodies(): void {
	let previous: string | undefined;
	beforeEach(() => {
		previous = Bun.env.PI_REQUEST_COMPRESSION;
		Bun.env.PI_REQUEST_COMPRESSION = "0";
	});
	afterEach(() => {
		if (previous === undefined) delete Bun.env.PI_REQUEST_COMPRESSION;
		else Bun.env.PI_REQUEST_COMPRESSION = previous;
	});
}

/** Starts the fake clock, `node:timers/promises` included, which Bun's own leaves on the real one. */
export function useFakeOutageClock(): void {
	vi.useFakeTimers();
	vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
		options?.signal?.throwIfAborted();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const timer = setTimeout(resolve, delayMs);
		const onAbort = () => {
			clearTimeout(timer);
			reject(options?.signal?.reason);
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });
		await promise;
	});
}

/**
 * How long `work` takes on the fake clock; undefined when it has not ended after `giveUpMs`. `atMinute` runs what
 * happens once the clock reaches a minute of it.
 */
export async function timeOnFakeClock(
	work: () => Promise<unknown>,
	giveUpMs: number,
	atMinute: Readonly<Record<number, () => void>> = {},
): Promise<number | undefined> {
	const startedAt = Date.now();
	let endedAfterMs: number | undefined;
	const running = work().then(() => (endedAfterMs = Date.now() - startedAt));
	for (let passedMs = 0; endedAfterMs === undefined && passedMs < giveUpMs; passedMs += STEP_MS) {
		atMinute[passedMs / MINUTE_MS]?.();
		for (let i = 0; i < 20; i++) await scheduler.yield();
		if (endedAfterMs === undefined) vi.advanceTimersByTime(STEP_MS);
	}
	if (endedAfterMs !== undefined) await running;
	return endedAfterMs;
}
