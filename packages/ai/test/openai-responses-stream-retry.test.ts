import { describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isCyberPolicyRefusal } from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { throwOpenAIResponsesEventError } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, AssistantMessageEvent, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ResponsesWireEvent, sse, textEvents, toolEvents } from "./fixtures/openai-responses-server";
import { scriptedFetch, type WireItem, ZERO_USAGE } from "./helpers/tai4";

const REFUSAL = "This content was flagged for possible cybersecurity risk.";
const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const firstUser = { role: "user" as const, content: "Read the file", timestamp: 1_000 };
const context: Context = { messages: [firstUser] };
const noWait = async () => {};

const sseBody = (events: ResponsesWireEvent[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const created = (id: string) => ({ type: "response.created", response: { id, status: "in_progress" } });
const text = (value: string, id: string) => sse(textEvents(value, id));
const pendingCall = (id: string) => ({
	type: "function_call",
	id: `fc_${id}`,
	call_id: `call_${id}`,
	name: "read",
	arguments: "",
	status: "in_progress",
});

/** A stream cut mid-event after `events`, as when the connection drops. */
const truncated = (events: ResponsesWireEvent[], tail: string) =>
	new Response(sseBody(events) + tail, { headers: { "content-type": "text/event-stream" } });
const truncatedToolCall = () =>
	truncated(
		[created("resp_partial"), { type: "response.output_item.added", output_index: 0, item: pendingCall("partial") }],
		'data: {"type":"response.function_call_arguments.delta","item_id":"fc_partial","delta":',
	);

const timeout408 = (error: Record<string, string>) => Response.json({ error }, { status: 408 });

async function run(fetch: FetchImpl, options: Partial<OpenAIResponsesOptions> = {}, ctx = context) {
	const stream = streamOpenAIResponses(model, ctx, {
		apiKey: "test-key",
		fetch,
		providerRetryWait: noWait,
		...options,
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { result: await stream.result(), types: events.map(event => event.type) };
}

function createSseResponse(events: unknown[]): Response {
	return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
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

describe("OpenAI Responses transient stream retry", () => {
	for (const [label, first, attempts, expectedTypes] of [
		[
			"recovers from an HTTP-200 gateway WebSocket error before output",
			() =>
				sse([
					created("resp_gateway"),
					{
						type: "error",
						error: { code: "stream_incomplete", message: "Upstream websocket closed before response.completed" },
					},
				]),
			2,
		],
		[
			"keeps retrying an ordinary Responses 408",
			() => timeout408({ message: "Request timed out before processing." }),
			2,
		],
		["bounds repeated pre-output stream corruption to one retry", truncatedToolCall, 2],
		[
			"does not retry after a tool argument delta was emitted",
			() =>
				sse([
					created("resp_partial"),
					{ type: "response.output_item.added", output_index: 0, item: pendingCall("partial") },
					{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_partial", delta: "{}" },
				]),
			1,
		],
		...[
			{ code: "invalid_request_error", message: "Tool schema is invalid" },
			{ code: "insufficient_quota", message: "Persistent quota exhausted" },
		].map(error => [
			`does not retry terminal ${error.code} failures`,
			() => sse([{ type: "response.failed", response: { id: "resp_failed", status: "failed", error } }]),
			1,
		]),
		[
			"does not retry after a reasoning summary part completion emitted thinking",
			() => {
				const part = {
					item_id: "rs_1",
					output_index: 0,
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				};
				const events = [
					created("resp_reasoning"),
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "reasoning", id: "rs_1", summary: [] },
					},
					{ type: "response.reasoning_summary_part.added", ...part },
					{ type: "response.reasoning_summary_part.done", ...part },
				];
				return truncated(events, 'data: {"type":"response.output_text.delta","item_id":"missing","delta":');
			},
			1,
			["start", "thinking_start", "thinking_delta", "error"],
		],
	] as Array<[string, () => Response, number, string[]?]>) {
		it(label, async () => {
			// A retry of the corrupted stream corrupts again; every other retry succeeds.
			const retry = first === truncatedToolCall ? truncatedToolCall : () => text("recovered", "resp_recovered");
			const { fetch, bodies } = scriptedFetch(first, retry);
			const { result, types } = await run(fetch);
			if (expectedTypes) expect<string[]>(types).toEqual(expectedTypes);

			expect(bodies).toHaveLength(attempts);
			if (attempts === 2 && first !== truncatedToolCall) {
				expect(result.stopReason).toBe("stop");
				expect(result.content).toMatchObject([{ type: "text", text: "recovered" }]);
			} else {
				expect(result.stopReason).toBe("error");
			}
		});
	}

	// The transient stream retry waits, then opens a new request. A hold that begins during that wait (another
	// call of the tree meets a refusal) holds the new request: nothing is sent again, and the call ends on the
	// held error. The gateway-error case above is the control: with no hold, the retry is sent and recovers.
	it("holds the transient stream retry when a hold begins during its wait", async () => {
		let held = false;
		const removeGuard = addModelCallGuard({ refuse: () => (held ? "held: cyber_policy" : undefined) });
		const { fetch, bodies } = scriptedFetch(
			() =>
				sse([
					created("resp_gateway"),
					{
						type: "error",
						error: {
							code: "stream_incomplete",
							message: "Upstream websocket closed before response.completed: Upstream websocket receive failed",
						},
					},
				]),
			() => text("recovered", "resp_recovered"),
		);
		try {
			const { result } = await run(fetch, {
				providerRetryWait: async () => {
					held = true;
				},
			});

			expect(bodies).toHaveLength(1);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("held: cyber_policy");
		} finally {
			removeGuard();
		}
	});

	it("retries a truncated pending tool call with a fresh request and clean state", async () => {
		let payloadCalls = 0;
		const { fetch, bodies } = scriptedFetch(
			truncatedToolCall,
			() => sse(toolEvents("read", JSON.stringify({ path: "README.md" }), "resp_retry", "call_recovered")),
			() => text("Follow-up", "resp_followup"),
		);
		const options = {
			providerSessionState: new Map(),
			sessionId: "stream-retry-session",
			statefulResponses: true,
			onPayload: (payload: unknown) => {
				payloadCalls++;
				return { ...(payload as WireItem), metadata: { retry_test: "preserved" } };
			},
		};

		const { result, types } = await run(fetch, options);

		expect(bodies).toHaveLength(2);
		expect(payloadCalls).toBe(1);
		expect(bodies[0]?.metadata).toEqual({ retry_test: "preserved" });
		expect(bodies[1]).toEqual(bodies[0]);
		expect(result.stopReason).toBe("toolUse");
		expect(JSON.parse(JSON.stringify(result.content))).toEqual([
			{ type: "toolCall", id: "call_recovered|fc_resp_retry", name: "read", arguments: { path: "README.md" } },
		]);
		expect(types).toEqual(["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
		expect(JSON.stringify(result.providerPayload)).not.toContain("partial");

		const next = { role: "user" as const, content: "What did it contain?", timestamp: 1_001 };
		const followup = await run(fetch, options, { messages: [firstUser, result, next] });
		expect(followup.result.stopReason).toBe("stop");
		expect(bodies[2]?.previous_response_id).toBe("resp_retry");
	});

	it("falls back to full transcript when a fresh stream retry finds a stale chain baseline", async () => {
		const notFound = {
			message: "Previous response with id 'resp_baseline' not found.",
			type: "invalid_request_error",
			param: "previous_response_id",
			code: "previous_response_not_found",
		};
		const { fetch, bodies } = scriptedFetch(
			() => text("Baseline", "resp_baseline"),
			truncatedToolCall,
			() => Response.json({ error: notFound }, { status: 404 }),
			() => text("Recovered", "resp_recovered"),
			() => text("Follow-up", "resp_followup"),
		);
		const options = { providerSessionState: new Map(), sessionId: "stale-chain-session", statefulResponses: true };

		const baseline = (await run(fetch, options)).result;
		const secondUser = { role: "user" as const, content: "Continue after baseline", timestamp: 1_001 };
		const { result: recovered, types } = await run(fetch, options, { messages: [firstUser, baseline, secondUser] });

		// The truncated delta retries unchanged, then the stale chain falls back to the full stored transcript.
		expect(bodies.map(body => body.previous_response_id)).toEqual([
			undefined,
			"resp_baseline",
			"resp_baseline",
			undefined,
		]);
		expect(bodies[2]).toEqual(bodies[1]);
		expect(JSON.stringify(bodies[1]?.input)).toContain("Continue after baseline");
		expect(JSON.stringify(bodies[1]?.input)).not.toContain("Read the file");
		expect(bodies[3]?.store).toBe(true);
		for (const part of ["Read the file", "Baseline", "Continue after baseline"])
			expect(JSON.stringify(bodies[3]?.input)).toContain(part);
		expect(recovered.responseId).toBe("resp_recovered");
		expect(types).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);

		const third = { role: "user" as const, content: "One more question", timestamp: 1_002 };
		const followup = await run(fetch, options, { messages: [firstUser, baseline, secondUser, recovered, third] });
		expect(followup.result.stopReason).toBe("stop");
		expect(bodies.map(body => body.previous_response_id).slice(4)).toEqual(["resp_recovered"]);
	});

	it("forwards text and tool deltas live with their delta-time partial state", async () => {
		const [, added, delta, done, completed] = toolEvents(
			"read",
			'{"path":"README.md"}',
			"resp_live",
			"call_live",
		).map(event => ({ ...event, output_index: 1 }));
		const nonTerminal = [
			...textEvents("draft", "resp_live").slice(0, -1),
			added,
			{ ...delta, delta: '{"path":"README' },
		];
		const terminal = [done, completed];
		// Holds the terminal events until the test has observed every non-terminal one.
		const terminalGate = Promise.withResolvers<void>();
		const terminalRequested = Promise.withResolvers<void>();
		let sentNonTerminal = false;
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					if (!sentNonTerminal) {
						sentNonTerminal = true;
						return controller.enqueue(new TextEncoder().encode(sseBody(nonTerminal)));
					}
					terminalRequested.resolve();
					await terminalGate.promise;
					controller.enqueue(new TextEncoder().encode(sseBody(terminal)));
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
		const stream = streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: (async () => response) as FetchImpl,
		});
		const observedBeforeTerminal = (async () => {
			const observed: Array<{ type: AssistantMessageEvent["type"]; content: unknown }> = [];
			for await (const event of stream) {
				const content =
					event.type !== "start" && "partial" in event ? structuredClone(event.partial.content) : undefined;
				observed.push({ type: event.type, content });
				if (event.type === "toolcall_delta") return observed;
			}
			throw new Error("stream ended before the tool delta");
		})();

		await terminalRequested.promise;
		const draft = { type: "text", text: "draft", textSignature: JSON.stringify({ v: 1, id: "msg_resp_live" }) };
		const liveCall = (args: unknown) => ({
			type: "toolCall",
			id: "call_live|fc_resp_live",
			name: "read",
			arguments: args,
		});
		expect(await observedBeforeTerminal).toEqual([
			{ type: "start", content: undefined },
			{ type: "text_start", content: [draft] },
			{ type: "text_delta", content: [draft] },
			{ type: "text_end", content: [draft] },
			{ type: "toolcall_start", content: [draft, liveCall({})] },
			{ type: "toolcall_delta", content: [draft, liveCall({ path: "README" })] },
		]);

		terminalGate.resolve();
		const result = await stream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(JSON.parse(JSON.stringify(result.content[1]))).toEqual(liveCall({ path: "README.md" }));
	});

	it("honors caller abort during the retry wait", async () => {
		const controller = new AbortController();
		const { fetch, bodies } = scriptedFetch(truncatedToolCall);

		const { result, types } = await run(fetch, {
			signal: controller.signal,
			providerRetryWait: async () => controller.abort(),
		});

		expect(bodies).toHaveLength(1);
		expect(types).toEqual(["start", "error"]);
		expect(result).toMatchObject({ stopReason: "aborted", content: [], usage: ZERO_USAGE });
		expect(result.responseId).toBeUndefined();
		expect(result.providerPayload).toBeUndefined();
		expect(result.ttft).toBeUndefined();
	});

	it("keeps the exact 408 retryable for an Azure Responses transport caller", async () => {
		const { fetch, bodies } = scriptedFetch(
			() => timeout408({ message: "Timed out reading request body." }),
			() => text("Azure recovered", "resp_azure_408"),
		);
		const { response } = await postOpenAIStream({
			url: "https://example.openai.azure.com/openai/v1/responses",
			model,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
		});
		expect(response.status).toBe(200);
		expect(bodies).toHaveLength(2);
	});

	// An explicit body-read 408 on a full request is not retried unchanged; a previous-response delta is.
	it.each([
		["surfaces a full request's", {}, undefined],
		[
			"retries a stateful chained delta's",
			{ providerSessionState: new Map(), sessionId: "stateful-408-test", statefulResponses: true },
			"resp_baseline",
		],
		[
			"retries an onPayload previous-response delta's",
			{ onPayload: (payload: unknown) => ({ ...(payload as WireItem), previous_response_id: "resp_from_payload" }) },
			"resp_from_payload",
		],
	])("%s request-body-read 408", async (_label, options: Partial<OpenAIResponsesOptions>, previousId) => {
		const message = "Timed out reading request body. Try again, or use a smaller request size.";
		const stateful = options.statefulResponses === true;
		const { fetch, bodies } = scriptedFetch(
			...(stateful ? [() => text("baseline", "resp_baseline")] : []),
			() => timeout408({ code: "user_request_timeout", message }),
			() => text("recovered", "resp_recovered"),
		);
		const followup = { role: "user" as const, content: "Continue", timestamp: 1_001 };
		const ctx = stateful ? { messages: [firstUser, (await run(fetch, options)).result, followup] } : context;
		const sent = bodies.length;
		const { result } = await run(fetch, options, ctx);

		if (previousId === undefined) {
			expect(bodies).toHaveLength(1);
			expect(result).toMatchObject({ stopReason: "error", errorStatus: 408 });
			expect(result.errorMessage).toContain("Timed out reading request body");
		} else {
			expect(result.stopReason).toBe("stop");
			expect(bodies.slice(sent).map(body => body.previous_response_id)).toEqual([previousId, previousId]);
		}
	});
	// A failed event can name OpenAI's refusal by its own flat `code`, beside a `response.error` whose message reads
	// as a transient outage. No retry cures a refusal: the request is sent once and the error carries `cyber_policy`
	// with no retry flag. The status is still the one the base reads from the event's own fields, so the rows below
	// assert it on the FIRST thrown error — a successful retry would hide it — and then the send count through the
	// stream. A refusal implies no status of its own, so where the base reports none the symbolic lookup runs once
	// more past the refusal token; a terminal code (`insufficient_quota`) still ends it.
	const OUTAGE = { code: "server_error", message: "Service temporarily unavailable." };
	const QUOTA = { code: "insufficient_quota", type: "rate_limit_error", message: "You exceeded your quota." };
	const refusalBesideOutage = {
		type: "response.failed",
		code: "cyber_policy",
		error: "boom",
		response: { id: "resp_refused", status: "failed", error: OUTAGE },
	};
	const failedWith = (error: unknown) => ({
		...refusalBesideOutage,
		response: { ...refusalBesideOutage.response, error },
	});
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
	// Both error classes this handler throws (`ProviderHttpError`, `ProviderResponseError`) carry the body's code,
	// which `catch` can only hand back as `unknown`.
	const thrownBy = (event: unknown): Error & { code?: string } => {
		try {
			throwOpenAIResponsesEventError(
				event as Parameters<typeof throwOpenAIResponsesEventError>[0],
				{} as AssistantMessage,
				"openai",
			);
		} catch (error) {
			return error as Error & { code?: string };
		}
		throw new Error("no error thrown");
	};

	it.each([
		// Named by the event's own flat code, beside an outage the base reads a status from (or none).
		["its own code beside a server_error outage", refusalBesideOutage, undefined],
		["its own code with an explicit 503 on the outage", failedWith({ ...OUTAGE, status: 503 }), 503],
		["its own code with a double-wrapped 503 outage", failedWith({ error: { ...OUTAGE, status: 503 } }), 503],
		["its own code with a numeric 429 code on the outage", failedWith({ code: 429, message: OUTAGE.message }), 429],
		// A string or array `error` names no code, so the first error OBJECT after it still decides the status.
		[
			"its own code with a plain-text error before the outage object",
			{ type: "error", code: "cyber_policy", error: "boom", response: { error: { code: "overloaded_error" } } },
			503,
		],
		[
			"its own code with an array error before the outage object",
			{ type: "error", code: "cyber_policy", error: [], response: { error: { code: "overloaded_error" } } },
			503,
		],
		[
			"its own code with a plain-text error before a status_details outage object",
			{
				type: "error",
				code: "cyber_policy",
				error: "boom",
				response: { status_details: { error: { code: "overloaded_error" } } },
			},
			503,
		],
		// A terminal quota code ends the status reading, as it does without a refusal: no 429 is invented.
		["its own code beside a terminal quota code", { type: "error", code: "cyber_policy", error: QUOTA }, undefined],
		[
			"its own code beside a terminal quota code carrying a 503",
			{ type: "error", code: "cyber_policy", error: { ...QUOTA, status: 503 } },
			undefined,
		],
		// The error's OWN code is the refusal, beside its own type and status: the base reports that status.
		[
			"its own code on the failed response's error, with a 429",
			{
				type: "response.failed",
				response: {
					id: "resp_refused",
					status: "failed",
					error: {
						code: "cyber_policy",
						type: "invalid_request_error",
						status: 429,
						message: "Request rejected.",
					},
				},
			},
			429,
		],
		[
			"its own code on an error event's error, with a 429",
			{
				type: "error",
				error: {
					code: "cyber_policy",
					type: "invalid_request_error",
					status: 429,
					message: "Request rejected.",
				},
			},
			429,
		],
		// Named by its sentence alone: the base still reports the status its own fields carry, quota code or not.
		[
			"its sentence beside a terminal quota code carrying a 503",
			{ type: "error", error: { ...QUOTA, message: REFUSAL, status: 503 } },
			503,
		],
		// A terminal winner ENDS the repeated lookup: no status is invented for a refusal beside a terminal type, and
		// nothing is scanned past that winner — a terminal `insufficient_quota` code still hides a `rate_limit_error`
		// type behind it, exactly as it does for a body that names no refusal.
		[
			"its sentence beside a terminal invalid_request_error type",
			{ type: "error", error: { type: "invalid_request_error", message: REFUSAL } },
			undefined,
		],
		[
			"its sentence beside a terminal quota code before a rate_limit_error type",
			{ type: "error", error: { ...QUOTA, message: REFUSAL } },
			undefined,
		],
		// Named by its sentence or its own code, with no status reported: the status the other token implies stands.
		[
			"its sentence beside a nested rate_limit_error code",
			{ type: "error", error: { code: "rate_limit_error", message: REFUSAL } },
			429,
		],
		[
			"its own code with a nested overloaded_error type",
			{ type: "error", code: "cyber_policy", error: { type: "overloaded_error" } },
			503,
		],
		[
			"its sentence beside a flat rate_limit_error code",
			{ type: "error", code: "rate_limit_error", message: REFUSAL },
			429,
		],
		[
			"its sentence with a flat overloaded_error code",
			{ type: "error", code: "overloaded_error", error: { message: REFUSAL } },
			503,
		],
		// The repeated lookup reads through the shared reader, so it selects the error RECORD the reader selects: a
		// string error names no code, and the terminal one behind it still ends the lookup.
		[
			"its sentence before a nested quota code, behind a string error",
			{
				type: "error",
				code: "overloaded_error",
				error: REFUSAL,
				response: { error: { code: "insufficient_quota" } },
			},
			undefined,
		],
		// A status the diagnostic itself names is left where it is: a symbolic status would hide it.
		[
			"its own code beside an outage that names its 503 in its text alone",
			{
				type: "error",
				error: { code: "cyber_policy", type: "rate_limit_error", message: "503 Service unavailable." },
			},
			503,
		],
		// A refusal whose outage reads like a transport fault is still a refusal: the stream's transient-parse rule
		// matches that wording, and a replay cannot cure what the content was judged by. The diagnostic carries a
		// 400, which this line reports as no status at all and no retry rule of the stream acts on, so the parse
		// wording is the only route to a replay left, and the control below proves that route is open.
		[
			"its own code beside an outage whose message reads as a parse error",
			failedWith({ code: "server_error", status: 400, message: "JSON parse error: unexpected EOF." }),
			undefined,
		],
		// The code reaches the classifiers canonical, however the error object spelled it. The event names no code
		// of its own here, so the error object's spelling is the only one in the frame.
		[
			"its own code on the outage, spelled in capitals with spaces",
			{
				type: "response.failed",
				response: {
					id: "resp_refused",
					status: "failed",
					error: { code: "  CYBER_POLICY  ", status: 503, message: OUTAGE.message },
				},
			},
			503,
		],
		// A numeric code still outranks the type in the repeated lookup, exactly as it does for the base, so a 401
		// beside a `rate_limit_error` type reports no status.
		[
			"its sentence beside a numeric 401 code and a rate_limit_error type",
			{ type: "error", error: { code: 401, type: "rate_limit_error", message: REFUSAL } },
			undefined,
		],
		// The guard reads the diagnostic the base would emit, not the shortened copy this reader keeps.
		[
			"its own code beside a long outage that names its 503 past the detail limit",
			{
				type: "error",
				error: {
					code: "cyber_policy",
					type: "rate_limit_error",
					message: `${"x".repeat(4100)} status: 503`,
				},
			},
			503,
		],
		// The canonical token also reaches the error the handler builds when no in-band error is made at all.
		[
			"its own code on an outage with no status, spelled in capitals with spaces",
			{
				type: "response.failed",
				response: {
					id: "resp_refused",
					status: "failed",
					error: { code: "  CYBER_POLICY  ", message: "Request rejected." },
				},
			},
			undefined,
		],
		[
			"its own code on an error event with no status, spelled in capitals with spaces",
			{ type: "error", error: { code: "  CYBER_POLICY  ", message: "Request rejected." } },
			undefined,
		],
	] as Array<[string, unknown, number | undefined]>)(
		"does not retry a refusal named by %s",
		async (_name, event, status) => {
			const thrown = thrownBy(event);
			expect(AIError.status(thrown)).toBe(status);
			expect(thrown.code).toBe("cyber_policy");
			expect(isCyberPolicyRefusal(thrown)).toBe(true);
			expect(AIError.retriable(AIError.classify(thrown))).toBe(false);
			expect(AIError.is(AIError.classify(thrown), AIError.Flag.ContentBlocked)).toBe(true);
			expect(AIError.isProviderRetryableError(thrown)).toBe(false);

			const { fetchMock, result } = await sendsUntilRecovered(event);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(status);
			// The code reaches the result as its classification (`errorMessage` keeps the provider's own leading code).
			expect(result.errorId).toBe(AIError.classify(thrown));
			expect(AIError.retriable(result.errorId)).toBe(false);
		},
	);

	// Controls: the same outage without the refusal is no refusal, keeps its own status, and is retried.
	it.each([
		["an outage alone", { type: "response.failed", response: refusalBesideOutage.response }, undefined],
		["an outage beside a plain-text error", { ...refusalBesideOutage, code: undefined }, undefined],
		["an outage with its own 503", failedWith({ ...OUTAGE, status: 503 }), 503],
		[
			"an outage whose message reads as a parse error",
			failedWith({ code: "server_error", status: 400, message: "JSON parse error: unexpected EOF." }),
			undefined,
		],
	] as Array<[string, Record<string, unknown>, number | undefined]>)(
		"retries %s (control)",
		async (_name, failed, status) => {
			const event = { ...failed, code: undefined };
			const thrown = thrownBy(event);
			expect(AIError.status(thrown)).toBe(status);
			expect(isCyberPolicyRefusal(thrown)).toBe(false);

			const { fetchMock, result } = await sendsUntilRecovered(event);
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(result.stopReason).toBe("stop");
		},
	);

	// A code that only RESEMBLES the refusal token, `cyber-policy`, is no refusal to the shared reader, whose check
	// is exact (`/^cyber_policy$/i`): the whole answer stays the one this line already gives, and the port adds
	// nothing to it.
	it("keeps the base's answer for a code that only resembles the refusal token (control)", async () => {
		const error = { code: "cyber-policy", type: "rate_limit_error", message: "Request rejected." };
		const thrown = thrownBy({ type: "error", error });

		expect(isCyberPolicyRefusal(thrown)).toBe(false);
		expect(AIError.status(thrown)).toBeUndefined();
		const { fetchMock, result } = await sendsUntilRecovered({
			type: "response.failed",
			response: { id: "resp_near_miss", status: "failed", error },
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
	});

	// Where this line's own token folding DOES make a refusal of such a code — an in-band error carries the folded
	// `cyber_policy`, so every classifier already reads it as a refusal — the request is no longer replayed. That
	// is the one behaviour this port changes beyond the fault: the line classified such an error as a refusal and
	// replayed it anyway, because the stream's parse-wording rule never asked.
	it("stops replaying an error this line already classifies as a refusal", async () => {
		const error = { code: "cyber-policy", status: 503, message: "JSON parse error: unexpected EOF." };
		const thrown = thrownBy({ type: "error", error });

		expect(isCyberPolicyRefusal(thrown)).toBe(true);
		expect(AIError.status(thrown)).toBe(503);
		const { fetchMock, result } = await sendsUntilRecovered({
			type: "response.failed",
			response: { id: "resp_folded", status: "failed", error },
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
	});

	// The diagnostic keeps naming the code the frame itself named; only the structured code becomes the refusal.
	// Both errors the builder makes are checked: the retryable one a status gives, and the plain one it does not.
	it("keeps the frame's own code in the diagnostic a refusal's error carries", () => {
		const withStatus = thrownBy(failedWith({ ...OUTAGE, status: 503 }));
		const withoutStatus = thrownBy(refusalBesideOutage);

		expect(AIError.status(withStatus)).toBe(503);
		expect(AIError.status(withoutStatus)).toBeUndefined();
		for (const thrown of [withStatus, withoutStatus]) {
			expect(thrown.code).toBe("cyber_policy");
			expect(thrown.message).toContain("server_error");
			expect(thrown.message).not.toContain("cyber_policy");
		}
	});

	// The handler's own fallback, where no in-band error is made at all, reports the code the body wrote: the
	// canonical token belongs in the structured code, which the classifiers read, and not in the text a person
	// reads. The base reported `CYBER_POLICY` here.
	it("keeps the body's spelling in the fallback error a refusal frame makes", async () => {
		const thrown = thrownBy({ type: "error", code: "  CYBER_POLICY  ", error: { message: "Request rejected." } });

		expect(thrown.code).toBe("cyber_policy");
		expect(thrown.message).toBe("Error Code CYBER_POLICY: Request rejected.");
	});

	// The stream has a second replay of its own: a server that refuses a replayed `encrypted_content` blob gets the
	// whole transcript again without the blobs. A refusal names the CONTENT, which that rebuild does not change, so
	// the rebuild is not made for a failure that names both. The control is the same failure with the refusal
	// removed: it is still rebuilt and still recovers.
	it.each([
		["refuses a refusal its encrypted-reasoning rebuild would resend", "cyber_policy", 1, "error"],
		["still rebuilds for a refused reasoning blob alone (control)", undefined, 2, "stop"],
	] as Array<[string, string | undefined, number, AssistantMessage["stopReason"]]>)(
		"%s",
		async (_name, code, sends, stop) => {
			const replayed: Context = {
				messages: [
					firstUser,
					{
						role: "assistant",
						timestamp: 1_001,
						model: model.id,
						provider: model.provider,
						api: "openai-responses",
						content: [{ type: "text", text: "Earlier answer" }],
						providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [
							{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_blob" },
							{
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: "Earlier answer", annotations: [] }],
								status: "completed",
							},
						]),
					} as AssistantMessage,
					{ role: "user", content: "Go on", timestamp: 1_002 },
				],
			};
			let attempts = 0;
			const fetchMock = vi.fn(async () => {
				attempts++;
				return attempts === 1
					? createSseResponse([
							{
								type: "response.failed",
								...(code ? { code } : {}),
								response: {
									id: "resp_encrypted",
									status: "failed",
									error: {
										code: "invalid_encrypted_content",
										message: "encrypted content could not be verified",
									},
								},
							},
						])
					: createCompletedTextResponse("recovered", "resp_recovered");
			}) as FetchImpl;
			const result = await streamOpenAIResponses(model, replayed, {
				apiKey: "test-key",
				fetch: fetchMock,
				providerRetryWait: noWait,
			}).result();

			expect(fetchMock).toHaveBeenCalledTimes(sends);
			expect(result.stopReason).toBe(stop);
		},
	);
});
