import { describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isCyberPolicyRefusal } from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { throwOpenAIResponsesEventError } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	FetchImpl,
	Model,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const REFUSAL = "This content was flagged for possible cybersecurity risk.";
const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const firstUser = { role: "user" as const, content: "Read the file", timestamp: 1_000 };
const context: Context = { messages: [firstUser] };

function createSseResponse(events: unknown[]): Response {
	return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function createTruncatedPendingToolResponse(): Response {
	const prefix = [
		{ type: "response.created", response: { id: "resp_partial", status: "in_progress" } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: {
				type: "function_call",
				id: "fc_partial",
				call_id: "call_partial",
				name: "read",
				arguments: "",
				status: "in_progress",
			},
		},
	];
	const truncatedEvent = 'data: {"type":"response.function_call_arguments.delta","item_id":"fc_partial","delta":';
	return new Response(`${prefix.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n${truncatedEvent}`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function createTruncatedReasoningPartDoneResponse(): Response {
	const prefix = [
		{ type: "response.created", response: { id: "resp_reasoning", status: "in_progress" } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "reasoning", id: "reasoning_partial", summary: [], status: "in_progress" },
		},
		{
			type: "response.reasoning_summary_part.added",
			item_id: "reasoning_partial",
			output_index: 0,
			summary_index: 0,
			part: { type: "summary_text", text: "" },
		},
		{
			type: "response.reasoning_summary_part.done",
			item_id: "reasoning_partial",
			output_index: 0,
			summary_index: 0,
			part: { type: "summary_text", text: "" },
		},
	];
	const truncatedEvent = 'data: {"type":"response.output_text.delta","item_id":"missing","delta":';
	return new Response(`${prefix.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n${truncatedEvent}`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function createCompletedToolResponse(responseId = "resp_retry"): Response {
	const argumentsJson = JSON.stringify({ path: "README.md" });
	return createSseResponse([
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: {
				type: "function_call",
				id: "fc_recovered",
				call_id: "call_recovered",
				name: "read",
				arguments: "",
				status: "in_progress",
			},
		},
		{
			type: "response.function_call_arguments.delta",
			output_index: 0,
			item_id: "fc_recovered",
			delta: argumentsJson,
		},
		{
			type: "response.function_call_arguments.done",
			output_index: 0,
			item_id: "fc_recovered",
			arguments: argumentsJson,
		},
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "function_call",
				id: "fc_recovered",
				call_id: "call_recovered",
				name: "read",
				arguments: argumentsJson,
				status: "completed",
			},
		},
		{
			type: "response.completed",
			response: {
				id: responseId,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	]);
}

function createCompletedTextResponse(text: string, responseId: string): Response {
	return createSseResponse([
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: `msg_${responseId}`, role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, item_id: `msg_${responseId}`, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id: `msg_${responseId}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		},
		{ type: "response.completed", response: { id: responseId, status: "completed" } },
	]);
}

function createGatedTextAndToolResponse(): {
	response: Response;
	terminalRequested: Promise<void>;
	releaseTerminal: () => void;
} {
	const nonTerminalEvents = [
		{ type: "response.created", response: { id: "resp_live", status: "in_progress" } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "msg_live", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, item_id: "msg_live", delta: "draft" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id: "msg_live",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "draft" }],
			},
		},
		{
			type: "response.output_item.added",
			output_index: 1,
			item: {
				type: "function_call",
				id: "fc_live",
				call_id: "call_live",
				name: "read",
				arguments: "",
				status: "in_progress",
			},
		},
		{
			type: "response.function_call_arguments.delta",
			output_index: 1,
			item_id: "fc_live",
			delta: '{"path":"README',
		},
	];
	const terminalEvents = [
		{
			type: "response.function_call_arguments.done",
			output_index: 1,
			item_id: "fc_live",
			arguments: '{"path":"README.md"}',
		},
		{
			type: "response.output_item.done",
			output_index: 1,
			item: {
				type: "function_call",
				id: "fc_live",
				call_id: "call_live",
				name: "read",
				arguments: '{"path":"README.md"}',
				status: "completed",
			},
		},
		{ type: "response.completed", response: { id: "resp_live", status: "completed" } },
	];
	const terminalGate = Promise.withResolvers<void>();
	const terminalRequest = Promise.withResolvers<void>();
	let sentNonTerminal = false;
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (!sentNonTerminal) {
					sentNonTerminal = true;
					controller.enqueue(
						new TextEncoder().encode(
							`${nonTerminalEvents.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`,
						),
					);
					return;
				}
				terminalRequest.resolve();
				await terminalGate.promise;
				controller.enqueue(
					new TextEncoder().encode(
						`${terminalEvents.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`,
					),
				);
				controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
	return {
		response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
		terminalRequested: terminalRequest.promise,
		releaseTerminal: terminalGate.resolve,
	};
}

function parseBody(init: RequestInit | undefined): Record<string, unknown> {
	return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

async function collectEvents(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("OpenAI Responses transient stream retry", () => {
	it("recovers from an HTTP-200 gateway WebSocket error before output", async () => {
		let attempts = 0;
		const fetchMock = vi.fn(async () => {
			attempts++;
			return attempts === 1
				? createSseResponse([
						{ type: "response.created", response: { id: "resp_gateway", status: "in_progress" } },
						{
							type: "error",
							error: {
								code: "stream_incomplete",
								message:
									"Upstream websocket closed before response.completed: Upstream websocket receive failed",
							},
						},
					])
				: createCompletedTextResponse("Recovered", "resp_recovered");
		}) as FetchImpl;

		const result = await streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.content).toMatchObject([{ type: "text", text: "Recovered" }]);
		expect(result.stopReason).toBe("stop");
	});

	// The transient stream retry waits, then opens a new request. A hold that begins during that wait (another
	// call of the tree meets a refusal) holds the new request: nothing is sent again, and the call ends on the
	// held error. The test above is the control: with no hold, the retry is sent and recovers.
	it("holds the transient stream retry when a hold begins during its wait", async () => {
		let held = false;
		const removeGuard = addModelCallGuard({ refuse: () => (held ? "held: cyber_policy" : undefined) });
		const fetchMock = vi.fn(async () =>
			createSseResponse([
				{ type: "response.created", response: { id: "resp_gateway", status: "in_progress" } },
				{
					type: "error",
					error: {
						code: "stream_incomplete",
						message: "Upstream websocket closed before response.completed: Upstream websocket receive failed",
					},
				},
			]),
		) as FetchImpl;
		try {
			const result = await streamOpenAIResponses(model, context, {
				apiKey: "test-key",
				fetch: fetchMock,
				providerRetryWait: async () => {
					held = true;
				},
			}).result();

			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("held: cyber_policy");
		} finally {
			removeGuard();
		}
	});

	it("retries a truncated pending tool call with a fresh request and clean state", async () => {
		const sentRequests: Array<Record<string, unknown>> = [];
		let attempt = 0;
		let payloadCalls = 0;
		const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			sentRequests.push(parseBody(init));
			attempt++;
			if (attempt === 1) return createTruncatedPendingToolResponse();
			if (attempt === 2) return createCompletedToolResponse();
			return createCompletedTextResponse("Follow-up", "resp_followup");
		}) as FetchImpl;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
			providerSessionState,
			sessionId: "stream-retry-session",
			statefulResponses: true,
			onPayload: (payload: unknown) => {
				payloadCalls++;
				return { ...(payload as Record<string, unknown>), metadata: { retry_test: "preserved" } };
			},
		};

		const responseStream = streamOpenAIResponses(model, context, options);
		const events = await collectEvents(responseStream);
		const result = await responseStream.result();

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(payloadCalls).toBe(1);
		expect(sentRequests[0]?.metadata).toEqual({ retry_test: "preserved" });
		expect(sentRequests[1]).toEqual(sentRequests[0]);
		expect(result.stopReason).toBe("toolUse");
		expect(JSON.parse(JSON.stringify(result.content))).toEqual([
			{ type: "toolCall", id: "call_recovered|fc_recovered", name: "read", arguments: { path: "README.md" } },
		]);
		expect(events.map(event => event.type)).toEqual([
			"start",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
		expect(JSON.stringify(result.providerPayload)).not.toContain("partial");

		const followup = await streamOpenAIResponses(
			model,
			{
				messages: [firstUser, result, { role: "user", content: "What did it contain?", timestamp: 1_001 }],
			},
			options,
		).result();
		expect(followup.stopReason).toBe("stop");
		expect(sentRequests[2]?.previous_response_id).toBe("resp_retry");
	});

	it("falls back to full transcript when a fresh stream retry finds a stale chain baseline", async () => {
		const sentRequests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			const request = parseBody(init);
			sentRequests.push(request);
			switch (sentRequests.length) {
				case 1:
					return createCompletedTextResponse("Baseline", "resp_baseline");
				case 2:
					return createTruncatedPendingToolResponse();
				case 3:
					return new Response(
						JSON.stringify({
							error: {
								message: "Previous response with id 'resp_baseline' not found.",
								type: "invalid_request_error",
								param: "previous_response_id",
								code: "previous_response_not_found",
							},
						}),
						{ status: 404, headers: { "content-type": "application/json" } },
					);
				case 4:
					return createCompletedTextResponse("Recovered", "resp_recovered");
				default:
					return createCompletedTextResponse("Follow-up", "resp_followup");
			}
		}) as FetchImpl;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
			providerSessionState,
			sessionId: "stream-retry-stale-chain-session",
			statefulResponses: true,
		};

		const baseline = await streamOpenAIResponses(model, context, options).result();
		const secondUser = { role: "user" as const, content: "Continue after baseline", timestamp: 1_001 };
		const responseStream = streamOpenAIResponses(model, { messages: [firstUser, baseline, secondUser] }, options);
		const events = await collectEvents(responseStream);
		const recovered = await responseStream.result();

		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(sentRequests[0]?.previous_response_id).toBeUndefined();
		expect(sentRequests[1]?.previous_response_id).toBe("resp_baseline");
		expect(sentRequests[2]).toEqual(sentRequests[1]);
		expect(JSON.stringify(sentRequests[1]?.input)).toContain("Continue after baseline");
		expect(JSON.stringify(sentRequests[1]?.input)).not.toContain("Read the file");
		expect(sentRequests[3]?.previous_response_id).toBeUndefined();
		expect(sentRequests[3]?.store).toBe(true);
		expect(JSON.stringify(sentRequests[3]?.input)).toContain("Read the file");
		expect(JSON.stringify(sentRequests[3]?.input)).toContain("Baseline");
		expect(JSON.stringify(sentRequests[3]?.input)).toContain("Continue after baseline");
		expect(recovered.responseId).toBe("resp_recovered");
		expect(events.map(event => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);

		const followup = await streamOpenAIResponses(
			model,
			{
				messages: [
					firstUser,
					baseline,
					secondUser,
					recovered,
					{ role: "user", content: "One more question", timestamp: 1_002 },
				],
			},
			options,
		).result();
		expect(followup.stopReason).toBe("stop");
		expect(fetchMock).toHaveBeenCalledTimes(5);
		expect(sentRequests[4]?.previous_response_id).toBe("resp_recovered");
	});

	it("forwards text and tool deltas live with their delta-time partial state", async () => {
		const gated = createGatedTextAndToolResponse();
		const fetchMock = vi.fn(async () => gated.response) as FetchImpl;
		const responseStream = streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		});
		const nonTerminalEvents = (async () => {
			const observed: Array<{ type: AssistantMessageEvent["type"]; content: unknown }> = [];
			for await (const event of responseStream) {
				observed.push({
					type: event.type,
					content:
						event.type !== "start" && "partial" in event ? structuredClone(event.partial.content) : undefined,
				});
				if (event.type === "toolcall_delta") return observed;
			}
			throw new Error("stream ended before the tool delta");
		})();

		await gated.terminalRequested;
		const observedBeforeTerminal = await nonTerminalEvents;
		const deltaText = { type: "text", text: "draft", textSignature: JSON.stringify({ v: 1, id: "msg_live" }) };
		expect(observedBeforeTerminal).toEqual([
			{ type: "start", content: undefined },
			{ type: "text_start", content: [deltaText] },
			{ type: "text_delta", content: [deltaText] },
			{ type: "text_end", content: [deltaText] },
			{
				type: "toolcall_start",
				content: [deltaText, { type: "toolCall", id: "call_live|fc_live", name: "read", arguments: {} }],
			},
			{
				type: "toolcall_delta",
				content: [
					deltaText,
					{ type: "toolCall", id: "call_live|fc_live", name: "read", arguments: { path: "README" } },
				],
			},
		]);

		gated.releaseTerminal();
		const result = await responseStream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(JSON.parse(JSON.stringify(result.content[1]))).toEqual({
			type: "toolCall",
			id: "call_live|fc_live",
			name: "read",
			arguments: { path: "README.md" },
		});
	});

	it("does not retry after a tool argument delta was emitted", async () => {
		const partialWithDelta = createSseResponse([
			{ type: "response.created", response: { id: "resp_partial", status: "in_progress" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: {
					type: "function_call",
					id: "fc_partial",
					call_id: "call_partial",
					name: "read",
					arguments: "",
					status: "in_progress",
				},
			},
			{
				type: "response.function_call_arguments.delta",
				output_index: 0,
				item_id: "fc_partial",
				delta: '{"path":"README.md"}',
			},
		]);
		const fetchMock = vi.fn(async () => partialWithDelta) as FetchImpl;

		const result = await streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
	});

	it("does not retry after a reasoning summary part completion emitted thinking", async () => {
		const fetchMock = vi.fn(async () => createTruncatedReasoningPartDoneResponse()) as FetchImpl;
		const responseStream = streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		});

		const events = await collectEvents(responseStream);
		const result = await responseStream.result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(events.map(event => event.type)).toEqual(["start", "thinking_start", "thinking_delta", "error"]);
		expect(result.stopReason).toBe("error");
	});

	it("bounds repeated pre-output stream corruption to one retry", async () => {
		const fetchMock = vi.fn(async () => createTruncatedPendingToolResponse()) as FetchImpl;

		const result = await streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.stopReason).toBe("error");
	});

	it("honors caller abort during the retry wait", async () => {
		const controller = new AbortController();
		const fetchMock = vi.fn(async () => createTruncatedPendingToolResponse()) as FetchImpl;

		const responseStream = streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			signal: controller.signal,
			providerRetryWait: async () => controller.abort(),
		});
		const events = await collectEvents(responseStream);
		const result = await responseStream.result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("aborted");
		expect(events.map(event => event.type)).toEqual(["start", "error"]);
		expect(result.content).toEqual([]);
		expect(result.responseId).toBeUndefined();
		expect(result.providerPayload).toBeUndefined();
		expect(result.usage).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		expect(result.ttft).toBeUndefined();
	});

	for (const error of [
		{ code: "invalid_request_error", message: "Tool schema is invalid" },
		{ code: "insufficient_quota", message: "Persistent quota exhausted" },
	]) {
		it(`does not retry terminal ${error.code} failures`, async () => {
			const fetchMock = vi.fn(async () =>
				createSseResponse([
					{
						type: "response.failed",
						response: { id: "resp_failed", status: "failed", error },
					},
				]),
			) as FetchImpl;

			const result = await streamOpenAIResponses(model, context, {
				apiKey: "test-key",
				fetch: fetchMock,
				providerRetryWait: async () => {},
			}).result();

			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(result.stopReason).toBe("error");
		});
	}
	// A failed event can name OpenAI's refusal by its own flat `code`, beside a `response.error` whose message reads as
	// a transient outage. No retry cures a refusal: the request is sent once, and the error keeps the refusal's code.
	const refusalBesideOutage = {
		type: "response.failed",
		code: "cyber_policy",
		error: "boom",
		response: {
			id: "resp_refused",
			status: "failed",
			error: { code: "server_error", message: "Service temporarily unavailable." },
		},
	};
	const sendsUntilRecovered = async (failed: unknown) => {
		let attempts = 0;
		const fetchMock = vi.fn(async () => {
			attempts++;
			return attempts === 1
				? createSseResponse([failed])
				: createCompletedTextResponse("recovered", "resp_recovered");
		}) as FetchImpl;
		const result = await streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		}).result();
		return { fetchMock, result };
	};

	it("does not retry a refusal the failed event names by its own code", async () => {
		const { fetchMock, result } = await sendsUntilRecovered(refusalBesideOutage);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
	});

	it("keeps the refusal's code on the error a failed event throws", () => {
		const thrownBy = (event: unknown): unknown => {
			try {
				throwOpenAIResponsesEventError(
					event as Parameters<typeof throwOpenAIResponsesEventError>[0],
					{} as AssistantMessage,
					"openai",
				);
			} catch (error) {
				return error;
			}
			throw new Error("no error thrown");
		};
		const thrown = thrownBy(refusalBesideOutage);

		expect((thrown as { code?: string }).code).toBe("cyber_policy");
		expect(isCyberPolicyRefusal(thrown)).toBe(true);
		expect(AIError.retriable(AIError.classify(thrown))).toBe(false);
	});

	// A refusal keeps the status the provider reported, whichever field names it, and is still sent once.
	it.each([
		[
			"on response.error",
			{
				type: "response.failed",
				response: {
					id: "resp_refused",
					status: "failed",
					error: { code: "cyber_policy", message: "Request rejected.", status: 429 },
				},
			},
			429,
		],
		[
			"by the event's own code",
			{
				...refusalBesideOutage,
				response: {
					...refusalBesideOutage.response,
					error: { ...refusalBesideOutage.response.error, status: 503 },
				},
			},
			503,
		],
	])("keeps the reported status of a refusal named %s", async (_name, failed, status) => {
		const { fetchMock, result } = await sendsUntilRecovered(failed);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
	});

	// A refusal named only by the event's code is still one when the outage error is double-wrapped (an
	// Azure-compatible gate), and a numeric code the provider reports as its status is still read as that status.
	it.each([
		[
			"a double-wrapped outage error",
			{
				...refusalBesideOutage,
				response: {
					...refusalBesideOutage.response,
					error: { error: { code: "server_error", status: 503, message: "Service temporarily unavailable." } },
				},
			},
			503,
		],
		[
			"a numeric status code on the error",
			{
				...refusalBesideOutage,
				response: {
					...refusalBesideOutage.response,
					error: { code: 429, message: "Service temporarily unavailable." },
				},
			},
			429,
		],
	])("is not retried and keeps the status beside %s", async (_name, failed, status) => {
		const { fetchMock, result } = await sendsUntilRecovered(failed);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
	});

	// A refusal implies no status of its own, so the status the error's own code implies (a rate_limit_error's 429, an
	// overloaded_error's 503) stays the error's status, nested or flat as an `error` event carries it, and the refusal
	// is still sent once.
	it.each([
		["a nested code", { error: { code: "rate_limit_error", message: REFUSAL } }, 429],
		["a nested type past the refusal code", { code: "cyber_policy", error: { type: "overloaded_error" } }, 503],
		["a flat code with the refusal as the message", { code: "rate_limit_error", message: REFUSAL }, 429],
		["a flat code beside a nested message", { code: "overloaded_error", error: { message: REFUSAL } }, 503],
	])("keeps the status a refusal implies by %s", async (_name, event, status) => {
		const { fetchMock, result } = await sendsUntilRecovered({ type: "error", ...event });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
	});

	// Controls: without the refusal code, the same outage is retried, with or without the plain-text error beside it.
	it.each([
		["beside a plain-text error", { ...refusalBesideOutage, code: undefined }],
		["alone", { type: "response.failed", response: refusalBesideOutage.response }],
	])("retries a server_error outage %s (control)", async (_name, failed) => {
		const { fetchMock, result } = await sendsUntilRecovered(failed);

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.stopReason).toBe("stop");
	});
	it("keeps retrying an ordinary Responses 408", async () => {
		let attempts = 0;
		const fetchMock = vi.fn(async () => {
			attempts++;
			return attempts === 1
				? new Response(JSON.stringify({ error: { message: "Request timed out before processing." } }), {
						status: 408,
					})
				: createCompletedTextResponse("recovered", "resp_ordinary_408");
		}) as FetchImpl;

		const result = await streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.stopReason).toBe("stop");
	});
	it("keeps the exact 408 retryable for an Azure Responses transport caller", async () => {
		let attempts = 0;
		const fetchMock = vi.fn(async () => {
			attempts++;
			return attempts === 1
				? new Response(JSON.stringify({ error: { message: "Timed out reading request body." } }), { status: 408 })
				: createCompletedTextResponse("Azure recovered", "resp_azure_408");
		}) as FetchImpl;

		const { response } = await postOpenAIStream({
			url: "https://example.openai.azure.com/openai/v1/responses",
			model,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch: fetchMock,
		});

		expect(response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
	it("surfaces an explicit request-body-read 408 without an unchanged transport retry", async () => {
		let attempts = 0;
		const fetchMock = vi.fn(async () => {
			attempts++;
			return attempts === 1
				? new Response(
						JSON.stringify({
							error: {
								code: "user_request_timeout",
								message: "Timed out reading request body. Try again, or use a smaller request size.",
							},
						}),
						{ status: 408, headers: { "content-type": "application/json" } },
					)
				: createCompletedTextResponse("must not be requested", "resp_body_timeout");
		}) as FetchImpl;

		const result = await streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			providerRetryWait: async () => {},
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(408);
		expect(result.errorMessage).toContain("Timed out reading request body");
	});
	it("keeps stateful delta retries on their existing transport path", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		let attempt = 0;
		const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(parseBody(init));
			attempt++;
			if (attempt === 1) return createCompletedTextResponse("baseline", "resp_baseline");
			if (attempt === 2) {
				return new Response(
					JSON.stringify({ error: { code: "user_request_timeout", message: "Timed out reading request body." } }),
					{ status: 408 },
				);
			}
			return createCompletedTextResponse("recovered", "resp_recovered");
		}) as FetchImpl;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = {
			apiKey: "test-key",
			fetch: fetchMock,
			providerSessionState,
			sessionId: "stateful-408-test",
			statefulResponses: true,
		};
		const baseline = await streamOpenAIResponses(model, context, options).result();
		const followup = { role: "user" as const, content: "Continue", timestamp: 1_001 };
		const statefulContext = { messages: [firstUser, baseline, followup] };
		const recovered = await streamOpenAIResponses(model, statefulContext, options).result();

		expect(recovered).toMatchObject({ stopReason: "stop" });
		expect(bodies).toHaveLength(3);
		expect(bodies[1]).toHaveProperty("previous_response_id", "resp_baseline");
		expect(bodies[2]).toHaveProperty("previous_response_id", "resp_baseline");
	});
	it("keeps transport retry when onPayload adds a previous-response delta", async () => {
		let attempts = 0;
		const bodies: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(parseBody(init));
			attempts++;
			return attempts === 1
				? new Response(JSON.stringify({ error: { message: "Timed out reading request body." } }), { status: 408 })
				: createCompletedTextResponse("recovered", "resp_payload_delta");
		}) as FetchImpl;

		const result = await streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: fetchMock,
			onPayload: payload => ({ ...(payload as Record<string, unknown>), previous_response_id: "resp_from_payload" }),
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(bodies[0]).toHaveProperty("previous_response_id", "resp_from_payload");
		expect(bodies[1]).toHaveProperty("previous_response_id", "resp_from_payload");
	});
});
