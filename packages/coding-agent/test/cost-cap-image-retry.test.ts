/**
 * The image-source fallback (`wrapStreamFnWithBlobUrlFallback`) sends a request again after the provider rejected
 * its image source, once its own wait (`fallbackContext`) is over. Spend from another request can cross the cost cap
 * in that wait, and then the send point's first read of the cap refuses the retry before anything is built
 * (`CostCapError`, held). For the main loop's request (a `model-call` ticket) that refusal is the run's: the session's
 * chain reports it once (`reportingLoopCapRefusals`), as the stream function reports its own read, so turn recovery
 * neither retries it nor falls back. A warm replay sends with its own ticket, and its refusal is not reported.
 */
import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import { wrapStreamFnWithBlobUrlFallback } from "@oh-my-pi/pi-coding-agent/blob-broker/stream-fallback";
import { CostCapError, type CostCapRefusal } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import {
	carrySendTicket,
	reportingLoopCapRefusals,
	type SendTicket,
} from "@oh-my-pi/pi-coding-agent/session/provider-send";

const model: Model = buildModel({
	id: "gpt-4.1",
	name: "GPT 4.1",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

const refusal: CostCapRefusal = { spent: 2, cap: 1, message: "Cost cap reached: $2.00 spent of the $1.00 cap." };

function rejectedImage(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: "image rejected",
		timestamp: 0,
	};
}

function imageContext(url: boolean): Context {
	return {
		messages: [
			{
				role: "user",
				content: [
					{
						type: "image",
						data: "aW1hZ2U=",
						mimeType: "image/png",
						...(url ? { url: "https://images.test/blob" } : {}),
					},
				],
				timestamp: 0,
			},
		],
	};
}

/** Falls back from the image URL to the inline image. */
class InlineFallbackService extends ImageUrlService {
	constructor() {
		super("/tmp/cost-cap-image-retry-test", [], { daemon: false });
	}

	override async fallbackContext(_context: Context, _model: Model): Promise<Context> {
		return imageContext(false);
	}
}

describe("a retry of the image-source fallback that meets the cost cap at the send point", () => {
	it.each([
		["the main loop's model call: the run's refusal, reported once", "model-call", 1],
		["a warm replay: not the run's refusal, so not reported", "cache-warm", 0],
	] as const)("%s", async (_label, path, reports) => {
		let attempts = 0;
		// The send point: the first attempt goes out and the provider rejects its image source; the cap is crossed in
		// the fallback's wait, so its first read of the cap refuses the retry before anything is built.
		const send: StreamFn = () => {
			attempts++;
			if (attempts > 1) throw new CostCapError(refusal);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: rejectedImage() });
				stream.push({ type: "error", reason: "error", error: rejectedImage() });
			});
			return stream;
		};
		const reported: CostCapRefusal[] = [];
		const wrapped = wrapStreamFnWithBlobUrlFallback(
			reportingLoopCapRefusals(send, refused => reported.push(refused)),
			() => new InlineFallbackService(),
		);
		// A ticket of the session's request builder, as far as the reporter reads it: its path.
		const ticket = { path } as unknown as SendTicket;

		const stream = await wrapped(model, imageContext(true), carrySendTicket(undefined, ticket));
		// The fallback ends its stream on the retry's failure: iterating it throws that failure, as the agent loop
		// reads it.
		const events: string[] = [];
		let failure: unknown;
		try {
			for await (const event of stream) events.push(event.type);
		} catch (error) {
			failure = error;
		}

		expect({
			attempts,
			events,
			refusedByCap: failure instanceof CostCapError && failure.message === refusal.message,
			held: AIError.isHeldModelCall(failure),
			reported,
		}).toEqual({
			attempts: 2,
			events: ["start"],
			refusedByCap: true,
			held: true,
			reported: reports === 1 ? [refusal] : [],
		});
	});
});
