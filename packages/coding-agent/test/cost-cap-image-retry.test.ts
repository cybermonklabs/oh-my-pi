/**
 * The image-source fallback (`wrapStreamFnWithBlobUrlFallback`) sends a request again after the provider rejected
 * its image source, once its own wait (`fallbackContext`) is over. Spend from another request can cross the cost cap
 * in that wait, and then the send point's first read of the cap refuses the retry before anything is built
 * (`CostCapError`, held). For the main loop's request (a `model-call` ticket) that refusal is the run's: the session's
 * chain reports it once (`reportingLoopCapRefusals`), as the stream function reports its own read, so turn recovery
 * neither retries it nor falls back. A warm replay sends with its own ticket, and its refusal is not reported.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import { wrapStreamFnWithBlobUrlFallback } from "@oh-my-pi/pi-coding-agent/blob-broker/stream-fallback";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, initializeExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { CostCapError, type CostCapRefusal } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import {
	carrySendTicket,
	reportingLoopCapRefusals,
	type SendTicket,
} from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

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

/** One 1x1 PNG, so every image step of the session reads a real image. */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PROMPT = "describe the image";
const ANSWER = "an answer from the inline retry";

function anthropicAnswer(): Response {
	const frames: Array<[string, unknown]> = [
		[
			"message_start",
			{
				type: "message_start",
				message: {
					id: "msg_image_retry",
					type: "message",
					role: "assistant",
					model: "image-retry-model",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 5, output_tokens: 1 },
				},
			},
		],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		[
			"message_delta",
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 5 },
			},
		],
		["message_stop", { type: "message_stop" }],
	];
	const body = frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("a session whose image-source retry meets the cost cap at the send point (the session's own chain)", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it.each([
		{
			label: "control: with the cap open, the inline retry goes out and answers",
			capped: false,
			expected: { posts: ["url", "inline"], text: [ANSWER], held: false, capNotices: 0 },
		},
		{
			label: "the cap crossed while the provider rejected the URL: the retry is refused and reported once",
			capped: true,
			expected: { posts: ["url"], text: [], held: true, capNotices: 1 },
		},
	])("$label", async ({ capped, expected }) => {
		const dir = TempDir.createSync("@cost-cap-image-retry-");
		cleanups.push(() => dir.removeSync());
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("image-retry-proxy", "fixture-only");
		// URL images on, through provider files alone: no URL daemon starts, and an image that already has a URL
		// is sent as that URL, so the provider's rejection of it starts the image-source fallback.
		const settings = Settings.isolated({
			"session.maxCost": 1,
			"compaction.enabled": false,
			"providers.cacheWarming": "off",
			"retry.enabled": false,
			"images.urls.enabled": true,
			"images.urls.backends": ["provider-files"],
		});
		let crossCap = () => {};
		const posts: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = request.method === "POST" ? await request.text() : "";
				if (!body.includes(PROMPT)) return new Response("not a model request", { status: 404 });
				posts.push(body.includes("https://images.test/blob") ? "url" : "inline");
				if (posts.length > 1) return anthropicAnswer();
				// Spend from elsewhere crosses the cap while the provider turns the image URL down.
				crossCap();
				return Response.json(
					{ type: "error", error: { type: "invalid_request_error", message: "Unable to download the image URL" } },
					{ status: 400 },
				);
			},
		});
		cleanups.push(() => server.stop(true));
		const sessionModel = buildModel({
			id: "image-retry-model",
			name: "image-retry-model",
			api: "anthropic-messages",
			provider: "image-retry-proxy",
			baseUrl: server.url.origin,
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1024,
		});
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			sessionManager: SessionManager.inMemory(dir.path()),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			cacheWarming: false,
			toolNames: [],
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
			settings,
			model: sessionModel,
		});
		cleanups.push(async () => {
			await session.dispose();
			authStorage.close();
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		let capNotices = 0;
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") capNotices++;
		});
		if (capped) crossCap = () => session.costGate.record(2);

		await session
			.prompt(PROMPT, {
				images: [{ type: "image", data: PNG_1X1, mimeType: "image/png", url: "https://images.test/blob" }],
			})
			.catch(() => {});
		await session.waitForIdle();

		const replies = session.agent.state.messages.filter(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		const last = replies.at(-1);
		expect({
			posts,
			text: last ? last.content.flatMap(block => (block.type === "text" && block.text ? [block.text] : [])) : [],
			held: last !== undefined && AIError.isHeldModelCall(last),
			capNotices,
			model: session.model?.id,
		}).toEqual({ ...expected, posts: [...expected.posts], text: [...expected.text], model: sessionModel.id });
	});
});
