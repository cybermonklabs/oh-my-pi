import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import * as stream from "@oh-my-pi/pi-ai/stream";
import { runChatDispatch } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAnthropicFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-anthropic";
import * as providerSend from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { SessionRequestCensusError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import { withOfficialVendorEndpoints } from "../helpers/anthropic-endpoint";

withOfficialVendorEndpoints();

const leaseRoots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	stream.configureProviderMaxInFlightRequests(undefined);
	stream.__providerInFlightForTesting.setWaitObserver(undefined);
	stream.__providerInFlightForTesting.setRoot(undefined);
	for (const cleanup of cleanups.splice(0)) await cleanup();
	for (const root of leaseRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

/**
 * Sends `send` twice at once with `provider`'s in-flight limit set to `limit` (none when `undefined`), the first
 * request's response held open, and returns how many requests reached the wire before the first was answered. Under a
 * limit of 1 the second waits for the first's slot, so one reached it; with no limit both did.
 */
async function sentWhileFirstOpen(
	provider: string,
	limit: number | undefined,
	reply: () => Response,
	send: (fetchImpl: FetchImpl, signal: AbortSignal) => Promise<unknown>,
): Promise<number> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-send-target-leases-"));
	leaseRoots.push(root);
	stream.__providerInFlightForTesting.setRoot(root);
	if (limit !== undefined) stream.configureProviderMaxInFlightRequests({ [provider]: limit });
	const waited = Promise.withResolvers<void>();
	stream.__providerInFlightForTesting.setWaitObserver(waiting => {
		if (waiting === provider) waited.resolve();
	});
	const firstAnswer = Promise.withResolvers<void>();
	const firstSent = Promise.withResolvers<void>();
	const secondSent = Promise.withResolvers<void>();
	let sent = 0;
	const fetchImpl: FetchImpl = async () => {
		sent++;
		if (sent === 1) {
			firstSent.resolve();
			await firstAnswer.promise;
		} else secondSent.resolve();
		return reply();
	};
	const abort = new AbortController();
	const first = send(fetchImpl, abort.signal).catch(() => undefined);
	const second = send(fetchImpl, abort.signal).catch(() => undefined);
	// Whichever request takes the slot reaches the wire first; the other then waits for the slot or is sent too. Those
	// events end each race in every case the row expects; the bound only turns a setup where none happens into a
	// failed assertion instead of a hung file.
	const bound = Bun.sleep(5_000);
	await Promise.race([firstSent.promise, bound]);
	await Promise.race([waited.promise, secondSent.promise, bound]);
	const seen = sent;
	firstAnswer.resolve();
	// A request that never gets its slot is cancelled once the bound passes, so a failed row ends.
	await Promise.race([Promise.all([first, second]), bound]);
	abort.abort();
	await Promise.all([first, second]);
	return seen;
}

const GATEWAY_HEADERS = { Authorization: "Bearer gw-token", "Content-Type": "application/json" };

/** The auth gateway, sending as `omp auth-gateway serve` does, for `model` alone; `upstream` is its provider. */
async function bootGateway(model: Model<Api>): Promise<{ url: string; upstream: FetchImpl }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-send-target-gateway-"));
	leaseRoots.push(dir);
	const storage = await AuthStorage.create(path.join(dir, "auth.db"));
	storage.keys.setRuntime(model.provider, `${model.provider}-secret`);
	const gateway = { url: "", upstream: fetch as FetchImpl };
	const handle = providerSend.startTicketedAuthGateway(
		{
			bind: "127.0.0.1:0",
			bearerTokens: ["gw-token"],
			storage,
			resolveModel: id => (id === model.id || id === `${model.provider}/${model.id}` ? model : undefined),
			version: "test",
			fetch: (input, init) => gateway.upstream(input, init),
		},
		providerSend.noConversation("auth-gateway-http"),
	);
	gateway.url = handle.url;
	cleanups.push(async () => {
		await handle.close();
		storage.close();
	});
	return gateway;
}

describe("a send with no model still takes its provider's in-flight slot", () => {
	// A Files API upload names no model (`NO_MODEL_SENDS["provider-file"]`), but it is a provider request like any
	// other: it waits for a slot of the provider that stores the file. The control with no limit sends both at once.
	it.each([undefined, 1])("a provider-file upload waits for Anthropic's slot (limit %p)", async limit => {
		const model = buildModel({
			id: "anthropic-files-row",
			name: "anthropic files row",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		const ticket = providerSend.noConversation("provider-files-purge");
		const seen = await sentWhileFirstOpen(
			"anthropic",
			limit,
			() =>
				Response.json({
					id: "file_row",
					mime_type: "image/png",
					size_bytes: 3,
					expires_at: "2026-08-22T12:30:00.000Z",
				}),
			fetchImpl => {
				const client = createAnthropicFileClient(model, "anthropic-secret", fetchImpl);
				if (!client) throw new Error("Expected the official Anthropic model to support native files");
				return client.upload({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" }, ticket);
			},
		);
		expect(seen).toBe(limit === 1 ? 1 : 2);
	});
});

describe("every send that names a model reads its gates at the send point", () => {
	// The gateway's embedding route sends past pi-ai's chat dispatch, so the send point takes the slot of the model it
	// resolved, as the chat dispatch does for a chat route. The control with no limit sends both at once.
	it.each([undefined, 1])("the auth gateway's embedding route waits for the model's slot (limit %p)", async limit => {
		const model = buildModel({
			id: "text-embedding-3-small",
			name: "text-embedding-3-small",
			api: "openai-embeddings",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: null,
			kind: "embedding",
			supportsTools: false,
		});
		const gateway = await bootGateway(model);
		const seen = await sentWhileFirstOpen(
			"openai",
			limit,
			() =>
				Response.json({
					object: "list",
					data: [{ object: "embedding", index: 0, embedding: [0.125, -0.25, 0.5] }],
					model: "text-embedding-3-small",
					usage: { prompt_tokens: 5, total_tokens: 5 },
				}),
			async fetchImpl => {
				gateway.upstream = fetchImpl;
				const response = await fetch(`${gateway.url}/v1/embeddings`, {
					method: "POST",
					headers: GATEWAY_HEADERS,
					body: JSON.stringify({ model: "openai/text-embedding-3-small", input: "row", encoding_format: "float" }),
				});
				await response.arrayBuffer();
			},
		);
		expect(seen).toBe(limit === 1 ? 1 : 2);
	});

	// A native judgment is a model call of its own: it waits for a slot of its model's provider before its hold runs.
	// The control with no limit sends both at once.
	it.each([undefined, 1])("a session's native judgment waits for the model's slot (limit %p)", async limit => {
		const model = buildModel({
			id: "gpt-6-luna-decisions",
			requestModelId: "gpt-6-luna",
			name: "GPT-6 Luna Decisions",
			api: "openai-decisions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_050_000,
			maxTokens: null,
		});
		const ticket = providerSend.noConversation("legacy-pi-ai");
		const seen = await sentWhileFirstOpen(
			"openai",
			limit,
			() =>
				Response.json({
					model: "gpt-6-luna",
					answers: [{ type: "predicate", name: "damaged", probability: 0.9 }],
					usage: { input_tokens: 4, output_tokens: 0, total_tokens: 4 },
				}),
			fetchImpl =>
				providerSend.nativeJudgeTransport(model, { apiKey: "openai-secret", fetch: fetchImpl }, ticket).judge({
					state: { ticket: "The package arrived with a broken screen." },
					questions: {
						damaged: {
							type: "noul",
							instructions: "Does the customer report a damaged item?",
							criteria: { true: "The item itself is damaged." },
						},
					},
				}),
		);
		expect(seen).toBe(limit === 1 ? 1 : 2);
	});

	// A legacy extension's transcription names its model at the send point, as `sendTranscription` does: a cooling
	// model holds it with nothing sent. The control without the cooldown sends once.
	it.each([false, true])(
		"a legacy extension's transcription meets the model's cooldown (cooling %p)",
		async cooling => {
			const model = getBundledModel("openai", "whisper-1");
			if (!model) throw new Error("Missing bundled test model: openai/whisper-1");
			let sent = 0;
			const fetchImpl: FetchImpl = async () => {
				sent++;
				return Response.json({ text: "dictated" });
			};
			const drop = addModelCallGuard({
				refuse: requested => (cooling && requested.id === model.id ? "whisper-1 is cooling down" : undefined),
			});
			try {
				await providerSend
					.legacyPiAiSends(providerSend.noConversation("legacy-pi-ai"))
					.transcribeAudio(
						model,
						{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" },
						{ apiKey: "key", fetch: fetchImpl },
					)
					.catch(() => undefined);
				expect(sent).toBe(cooling ? 0 : 1);
			} finally {
				drop();
			}
		},
	);
});

const CHAT_MODEL = buildModel({
	id: "gpt-row",
	name: "gpt row",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
});

/** A streamed chat completion that says "ok". */
function chatReply(): Response {
	const chunks = [
		{ choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	].map(
		chunk => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "gpt-row", ...chunk })}\n\n`,
	);
	return new Response(`${chunks.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/** One chat request to `gateway`, read to its end; a failed request resolves too. */
async function chatThrough(gateway: { url: string }, signal?: AbortSignal): Promise<void> {
	await fetch(`${gateway.url}/v1/chat/completions`, {
		method: "POST",
		headers: GATEWAY_HEADERS,
		body: JSON.stringify({ model: "openai/gpt-row", messages: [{ role: "user", content: "hi" }] }),
		signal,
	})
		.then(response => response.arrayBuffer())
		.catch(() => undefined);
}

describe("the auth gateway's chat routes send at pi-ai's chat dispatch, their census send point", () => {
	// `NO_MODEL_SENDS["auth-gateway-chat"]`: the chat dispatch takes a chat request's one slot. At a limit of 1 the
	// first request is sent and the second waits for its slot; a request that took a second slot would wait for itself
	// and never be sent. The control with no limit sends both at once.
	it.each([undefined, 1])(
		"a chat request takes one in-flight slot (limit %p)",
		async limit => {
			const gateway = await bootGateway(CHAT_MODEL);
			const seen = await sentWhileFirstOpen("openai", limit, chatReply, (fetchImpl, signal) => {
				gateway.upstream = fetchImpl;
				return chatThrough(gateway, signal);
			});
			expect(seen).toBe(limit === 1 ? 1 : 2);
		},
		15_000,
	);

	// The guards of the dispatch's model are read in the step that sends: a cooldown that begins while the request
	// waits out `/pause` at the send point, after the chat dispatch passed it, holds it. The control is sent.
	it.each([false, true])(
		"a chat request meets a cooldown that begins while it waits out /pause (cooling %p)",
		async cooling => {
			const gateway = await bootGateway(CHAT_MODEL);
			let sent = 0;
			gateway.upstream = async () => {
				sent++;
				return chatReply();
			};
			let refusing = false;
			const drop = addModelCallGuard({
				refuse: requested => (refusing && requested.id === CHAT_MODEL.id ? "gpt-row is cooling down" : undefined),
			});
			const reached = Promise.withResolvers<void>();
			const dispatchHold = agentPauseGate.dispatchHold.bind(agentPauseGate);
			vi.spyOn(agentPauseGate, "dispatchHold").mockImplementation((signal, next) => {
				reached.resolve();
				return dispatchHold(signal, next);
			});
			agentPauseGate.pause();
			try {
				const pending = chatThrough(gateway);
				// The request is at the send point's hold, past the chat dispatch and its guard reads.
				await Promise.race([reached.promise, Bun.sleep(5_000)]);
				refusing = cooling;
				agentPauseGate.resume();
				await pending;
				expect(sent).toBe(cooling ? 0 : 1);
			} finally {
				agentPauseGate.resume();
				drop();
			}
		},
		15_000,
	);

	// A chat request that reaches the send point outside a chat dispatch (a route that bypasses it) is a census
	// failure: refused, with nothing sent. The control inside a chat dispatch is sent.
	it.each([true, false])(
		"a chat request outside pi-ai's chat dispatch is refused (inside a dispatch %p)",
		async inside => {
			let sent = 0;
			const chatFetch = providerSend.ticketedFetch(
				providerSend.noConversation("auth-gateway-http"),
				async () => {
					sent++;
					return chatReply();
				},
				{ noModel: "auth-gateway-chat" },
			);
			const request = () => chatFetch("https://api.openai.com/v1/chat/completions", { method: "POST" });
			const outcome = await (inside ? runChatDispatch(CHAT_MODEL, request) : request()).then(
				() => "sent",
				error => (error instanceof SessionRequestCensusError ? "census" : String(error)),
			);
			expect({ sent, outcome }).toEqual(inside ? { sent: 1, outcome: "sent" } : { sent: 0, outcome: "census" });
		},
	);
});
