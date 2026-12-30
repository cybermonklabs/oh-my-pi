/**
 * A redirect hop of a model POST is a send of its own, and it meets the same check as the request it follows. Native
 * fetch follows an HTTP 307 or 308 inside one call and sends the POST again, past every check of the step that sent
 * the first one; so a cost cap crossed while the redirect comes back would not stop the hop.
 *
 * Each row runs a send against a local Bun server and a real `CostGate` with a $1 cap. The server answers the send's
 * POST with a same-origin 307 or 308 to `/redirected<path>`, and the hop with the answer. Each way of sending has two
 * rows per status:
 * - crossing: the server records $2 of spend while it answers the POST, so the cap closes during that response. Only
 *   that POST went out, the send ends on one held refusal that carries the cap's message, and no answer arrives.
 * - control: no cap is crossed. The hop is followed with the same POST, and the answer arrives.
 *
 * Two placements:
 * - In a session's model-call scope, whose own guard reads the cap (`ownScopeOnly`, as the session's cost-cap guard
 *   is) and counts each read that refused: the session reports each one as a cost-cap notice, so a crossing has
 *   exactly one. The sends: `fetchWithRetryUnlessRefused(guardedRequestUrl(...))` (Ollama's chat request),
 *   `sendModelRequest` (the send point's ticketed fetch), and the provider streams of `sendProviderStream`
 *   (`sendAnthropicStream`, and `sendOpenAICompletionsStream` as Perplexity's API-key search sends): the provider's
 *   transport fetch under the ticket's hold.
 * - Under `withSendGates`, outside every model-call scope and with no model-call guard: the cap is read only by the
 *   send point's own gates. The sends: `sendModelRequest` and both provider streams. No session hears the refusal
 *   there; the send ends on it.
 *
 * A last table holds the first POST of each provider stream to the same check: under `withSendGates`, the cap is
 * crossed in the payload hook, after the send point's first read of the cap and before the wire, so only the ticket's
 * hold at the wire can refuse it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard, guardedRequestUrl, runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import { fetchWithRetryUnlessRefused } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import {
	noConversation,
	sendAnthropicStream,
	sendModelRequest,
	sendOpenAICompletionsStream,
	withSendGates,
} from "@oh-my-pi/pi-coding-agent/session/provider-send";

/** What the redirect target answers: a send that followed the redirect ends on it. */
const ANSWER = "answer from the redirect target";
const PROMPT = "redirect hop prompt";
const context: Context = { messages: [{ role: "user", content: PROMPT, timestamp: 1 }] };

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function testModel(api: Api, provider: string, id: string, baseUrl: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	} as Parameters<typeof buildModel>[0]) as Model<Api>;
}

/** One Anthropic message that streams {@link ANSWER}. */
function anthropicAnswer(): Response {
	const frames: Array<[string, Record<string, unknown>]> = [
		[
			"message_start",
			{
				type: "message_start",
				message: {
					id: "msg_redirect_hop",
					type: "message",
					role: "assistant",
					model: "redirect-hop-model",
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

/** One Chat Completions answer that streams {@link ANSWER} and stops. */
function completionAnswer(): Response {
	const chunk = (delta: Record<string, unknown>, finish: string | null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-redirect-hop",
			object: "chat.completion.chunk",
			created: 0,
			model: "redirect-hop-model",
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	const body = `${chunk({ role: "assistant", content: ANSWER }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** How a send ended: what it returned, or the failure it ended on (a thrown error or a failed reply). */
type Outcome = { value: unknown } | { failure: unknown };

function settle(sent: Promise<unknown>): Promise<Outcome> {
	return sent.then(
		value => ({ value }),
		failure => ({ failure }),
	);
}

function replyOutcome(reply: AssistantMessage): Outcome {
	return reply.stopReason === "error" || reply.stopReason === "aborted" ? { failure: reply } : { value: reply };
}

function failureText(failure: unknown): string | undefined {
	if (failure === undefined) return undefined;
	if (failure instanceof Error) return failure.message;
	const reply = failure as { errorMessage?: unknown };
	return typeof reply.errorMessage === "string" ? reply.errorMessage : String(failure);
}

const JSON_POST = (body: unknown): RequestInit => ({
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body),
});

/** A way a model send follows a redirect, run against the local server at `origin`. */
interface SendPath {
	name: string;
	/** The path of the POST the server redirects. */
	path: string;
	answer(): Response;
	send(origin: string): Promise<Outcome>;
}

/** A provider stream that `sendProviderStream` opens, sent to the local server at `origin`. */
interface ProviderStream {
	name: string;
	/** The path of its POST. */
	path: string;
	answer(): Response;
	send(origin: string, onPayload?: () => void): Promise<AssistantMessage>;
}

const PROVIDER_STREAMS: ProviderStream[] = [
	{
		name: "sendAnthropicStream",
		path: "/v1/messages",
		answer: anthropicAnswer,
		send: (origin, onPayload) =>
			sendAnthropicStream(
				testModel(
					"anthropic-messages",
					"redirect-hop",
					"redirect-hop-model",
					origin,
				) as Model<"anthropic-messages">,
				context,
				{ apiKey: "fixture-only", onPayload },
				noConversation("web-search-anthropic"),
			).result(),
	},
	{
		name: "sendOpenAICompletionsStream (Perplexity's API-key search)",
		path: "/v1/chat/completions",
		answer: completionAnswer,
		send: (origin, onPayload) =>
			sendOpenAICompletionsStream(
				testModel(
					"openai-completions",
					"redirect-hop",
					"redirect-hop-model",
					`${origin}/v1`,
				) as Model<"openai-completions">,
				context,
				{ apiKey: "fixture-only", onPayload },
				noConversation("web-search-perplexity-completions"),
			).result(),
	},
];

/** The sends run in a session's model-call scope, whose own guard reads the cap. */
const SCOPED_PATHS: SendPath[] = [
	{
		name: "fetchWithRetryUnlessRefused(guardedRequestUrl(...)), Ollama's chat request",
		path: "/api/chat",
		answer: () => new Response(ANSWER),
		send: origin =>
			settle(
				fetchWithRetryUnlessRefused(
					guardedRequestUrl(
						testModel("ollama-chat", "ollama", "redirect-hop-ollama", origin),
						`${origin}/api/chat`,
					),
					JSON_POST({ model: "redirect-hop-ollama", messages: [{ role: "user", content: PROMPT }] }),
				).then(response => response.text()),
			),
	},
	{
		name: "sendModelRequest (the send point's ticketed fetch)",
		path: "/v1/responses",
		answer: () => new Response(ANSWER),
		send: origin => {
			const model = testModel("openai-responses", "openai", "redirect-hop-search", `${origin}/v1`);
			return settle(
				sendModelRequest(model, noConversation("web-search-openai"), fetchImpl =>
					fetchImpl(`${origin}/v1/responses`, JSON_POST({ input: PROMPT })).then(response => response.text()),
				),
			);
		},
	},
	...PROVIDER_STREAMS.map((stream): SendPath => ({
		name: `${stream.name} (sendProviderStream: the transport fetch under the ticket's hold)`,
		path: stream.path,
		answer: stream.answer,
		send: async origin => replyOutcome(await stream.send(origin)),
	})),
];

/** The sends run under `withSendGates`, outside every model-call scope: only the send point reads the cap. */
const GATED_PATHS: SendPath[] = SCOPED_PATHS.slice(1);

/**
 * Runs `path` against a cost cap (`session.maxCost` 1): its POST is answered with an HTTP `status` redirect to
 * `/redirected<path>`, and with `crossCap` the server records $2 of spend while it answers that POST. With `scoped`,
 * the send runs in a model-call scope whose own guard reads the cap and counts each read that refused; else it runs
 * under `withSendGates` with that cost gate, outside every scope, and no guard reads the cap. Answers the requests on
 * the wire, whether the answer arrived, whether the send ended on a held refusal carrying the cap's message, and the
 * guard's refusals.
 */
async function runRedirected(path: SendPath, status: 307 | 308, crossCap: boolean, scoped: boolean) {
	const settings = Settings.isolated({ "session.maxCost": 1 });
	const gate = new CostGate(settings, 0, () => {});
	const scope = {};
	let refusals = 0;
	if (scoped) {
		cleanups.push(
			addModelCallGuard(
				{
					refuse: () => {
						const message = gate.check()?.message;
						if (message !== undefined) refusals++;
						return message;
					},
				},
				scope,
				{ ownScopeOnly: true },
			),
		);
	}
	const wire: Array<{ method: string; path: string; body: string }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			wire.push({ method: request.method, path: url.pathname, body: await request.text() });
			if (wire.length > 1) return path.answer();
			if (crossCap) gate.record(2);
			return new Response(null, { status, headers: { location: `/redirected${url.pathname}` } });
		},
	});
	cleanups.push(() => server.stop(true));
	const origin = server.url.origin;
	const outcome = scoped
		? await runInModelCallScope(scope, () => path.send(origin))
		: await withSendGates({ costGate: () => gate, settings: () => settings }, () => path.send(origin));
	const cap = gate.check()?.message;
	const failure = "failure" in outcome ? outcome.failure : undefined;
	return {
		wire,
		answered: "value" in outcome && JSON.stringify(outcome.value ?? null).includes(ANSWER),
		held: failure !== undefined && AIError.isHeldModelCall(failure),
		refusedByCap: cap !== undefined && failureText(failure)?.includes(cap) === true,
		refusals,
		failure: failureText(failure),
	};
}

function controlRow(path: SendPath, scoped: boolean) {
	return async (status: 307 | 308) => {
		const { wire, answered, held, refusedByCap, refusals, failure } = await runRedirected(
			path,
			status,
			false,
			scoped,
		);
		expect({
			wire: wire.map(request => `${request.method} ${request.path}`),
			sameBody: wire.length === 2 && wire[0].body !== "" && wire[1].body === wire[0].body,
			answered,
			held,
			refusedByCap,
			refusals,
			failure,
		}).toEqual({
			wire: [`POST ${path.path}`, `POST /redirected${path.path}`],
			sameBody: true,
			answered: true,
			held: false,
			refusedByCap: false,
			refusals: 0,
			failure: undefined,
		});
	};
}

function crossingRow(path: SendPath, scoped: boolean) {
	return async (status: 307 | 308) => {
		const { wire, answered, held, refusedByCap, refusals } = await runRedirected(path, status, true, scoped);
		expect({
			wire: wire.map(request => `${request.method} ${request.path}`),
			answered,
			held,
			refusedByCap,
			refusals,
		}).toEqual({
			wire: [`POST ${path.path}`],
			answered: false,
			held: true,
			refusedByCap: true,
			// In a session's scope its own guard's read is the one refusal the session reports; outside every scope no
			// guard reads the cap, and the send point's own read refuses.
			refusals: scoped ? 1 : 0,
		});
	};
}

describe.each(SCOPED_PATHS.map(path => [path.name, path] as const))(
	"%s, in a session's model-call scope, redirected",
	(_name, path) => {
		it.each([307, 308] as const)(
			"control: with the cap never crossed, an HTTP %i is followed with the same POST and the answer arrives",
			controlRow(path, true),
		);
		it.each([307, 308] as const)(
			"the cap closed while an HTTP %i comes back: only that POST went out, one held refusal, read once",
			crossingRow(path, true),
		);
	},
);

describe.each(GATED_PATHS.map(path => [path.name, path] as const))(
	"%s, under withSendGates outside the session's model-call scope, redirected",
	(_name, path) => {
		it.each([307, 308] as const)(
			"control: with the cap never crossed, an HTTP %i is followed with the same POST and the answer arrives",
			controlRow(path, false),
		);
		it.each([307, 308] as const)(
			"the cap closed while an HTTP %i comes back: the send point refuses the hop, held, and only that POST went out",
			crossingRow(path, false),
		);
	},
);

/**
 * Runs `stream` once under `withSendGates` with a cost cap (`session.maxCost` 1), outside every model-call scope and
 * with no model-call guard; with `crossCap`, its payload hook records $2 of spend, after the send point's first read
 * of the cap. Answers how often the hook ran, the requests on the wire, and how the send ended.
 */
async function runPayloadCrossing(stream: ProviderStream, crossCap: boolean) {
	const settings = Settings.isolated({ "session.maxCost": 1 });
	const gate = new CostGate(settings, 0, () => {});
	const wire: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			wire.push(`${request.method} ${new URL(request.url).pathname}`);
			await request.text();
			return stream.answer();
		},
	});
	cleanups.push(() => server.stop(true));
	let payloads = 0;
	const reply = await withSendGates({ costGate: () => gate, settings: () => settings }, () =>
		stream.send(server.url.origin, () => {
			payloads++;
			if (crossCap) gate.record(2);
		}),
	);
	const cap = gate.check()?.message;
	return {
		payloads,
		wire,
		stop: reply.stopReason,
		answered: JSON.stringify(reply.content).includes(ANSWER),
		held: AIError.isHeldModelCall(reply),
		refusedByCap: cap !== undefined && reply.errorMessage?.includes(cap) === true,
	};
}

describe.each(PROVIDER_STREAMS.map(stream => [stream.name, stream] as const))(
	"%s under withSendGates: the ticket's hold at the wire reads the cap",
	(_name, stream) => {
		it("control: with the cap never crossed, its one POST goes out and the answer arrives", async () => {
			expect(await runPayloadCrossing(stream, false)).toEqual({
				payloads: 1,
				wire: [`POST ${stream.path}`],
				stop: "stop",
				answered: true,
				held: false,
				refusedByCap: false,
			});
		});

		it("the cap closed in the payload hook, after the send point's first read: nothing is sent, one held refusal", async () => {
			expect(await runPayloadCrossing(stream, true)).toEqual({
				payloads: 1,
				wire: [],
				stop: "error",
				answered: false,
				held: true,
				refusedByCap: true,
			});
		});
	},
);
