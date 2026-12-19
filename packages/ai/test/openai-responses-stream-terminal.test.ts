// Terminal-event contracts for `processResponsesStream`:
//
// 1. `response.incomplete` is a terminal frame (max_output_tokens / content
//    filter truncation). It must populate usage and normally map to stopReason
//    "length", while a fully streamed function call remains executable as
//    "toolUse".
// 2. `response.output_item.done` for a custom_tool_call must persist the final
//    input on the stored content block and drop the transient `partialJson`
//    accumulation buffer, mirroring the function_call branch.
import { describe, expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { encodeResponse, encodeStream } from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import type { ResponseStreamEvent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { processResponsesStream } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function makeModel(): Model<"openai-responses"> {
	return buildModel({
		api: "openai-responses",
		name: "GPT Test",
		id: "gpt-test",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		contextWindow: 8192,
		maxTokens: 2048,
		input: ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

function makeOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		timestamp: Date.now(),
		provider: "openai",
		model: "gpt-test",
		api: "openai-responses",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}

async function* makeStream(events: unknown[]): AsyncIterable<ResponseStreamEvent> {
	for (const e of events) yield e as ResponseStreamEvent;
}

/** Parses the Responses gateway's SSE body and decodes its frames as a client of the gateway does. */
async function decodeAsGatewayClient(
	sse: string,
): Promise<{ client: AssistantMessage; frames: Record<string, unknown>[] }> {
	const frames: Record<string, unknown>[] = [];
	for (const chunk of sse.split("\n\n")) {
		const data = chunk.split("\n").find(line => line.startsWith("data: "));
		if (data && data !== "data: [DONE]") frames.push(JSON.parse(data.slice("data: ".length)));
	}
	const client = makeOutput();
	await processResponsesStream(makeStream(frames), client, { push: () => {}, end: () => {} } as never, makeModel());
	return { client, frames };
}

/**
 * Decodes `events`, encodes the result as the Responses gateway does, and decodes those frames
 * again: what a client of the gateway sees.
 */
async function throughGateway(
	events: unknown[],
): Promise<{ upstream: AssistantMessage; client: AssistantMessage; frames: Record<string, unknown>[] }> {
	const upstream = makeOutput();
	const relay = new AssistantMessageEventStream();
	const sse = new Response(encodeStream(relay, "gpt-test")).text();
	relay.push({ type: "start", partial: upstream });
	await processResponsesStream(makeStream(events), upstream, relay, makeModel());
	relay.push({ type: "done", reason: "length", message: upstream });
	return { upstream, ...(await decodeAsGatewayClient(await sse)) };
}

const maxOutputIncomplete = (output?: unknown[]) => ({
	type: "response.incomplete",
	response: { id: "resp_cut", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output },
});

type EmittedEvent = { type?: string } & Record<string, unknown>;

describe("processResponsesStream: terminal events", () => {
	test.each(["arguments.done", "output_item.done", "terminal"])(
		"refuses truncated final JSON via %s",
		async finalizer => {
			const raw = '{"path":"repaired.txt","content":"hello';
			const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "write", arguments: "" };
			const events: unknown[] = [
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: raw },
			];
			if (finalizer === "arguments.done") {
				events.push({
					type: "response.function_call_arguments.done",
					output_index: 0,
					item_id: "fc_1",
					arguments: raw,
				});
			}
			if (finalizer !== "terminal") {
				events.push({ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: raw } });
			}
			events.push({ type: "response.completed", response: { id: "resp_1", status: "completed" } });
			const output = makeOutput();
			await processResponsesStream(
				makeStream(events),
				output,
				{ push: () => {}, end: () => {} } as never,
				makeModel(),
			);
			expect(output.stopReason).toBe("toolUse");
			const call = output.content.find(block => block.type === "toolCall");
			if (!call) throw new Error("Expected tool call");
			expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
			expect(() =>
				validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, call),
			).toThrow("Tool call arguments are not valid JSON");
		},
	);

	test("maps response.incomplete to a length stop with usage populated", async () => {
		const output = makeOutput();
		const emitted: EmittedEvent[] = [];
		const stream = { push: (e: unknown) => emitted.push(e as EmittedEvent), end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
				},
				{
					type: "response.content_part.added",
					output_index: 0,
					item_id: "msg_1",
					part: { type: "output_text", text: "", annotations: [] },
				},
				{
					type: "response.output_text.delta",
					output_index: 0,
					item_id: "msg_1",
					delta: "Hello, trunc",
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "message",
						id: "msg_1",
						role: "assistant",
						status: "incomplete",
						content: [{ type: "output_text", text: "Hello, trunc", annotations: [] }],
					},
				},
				{
					type: "response.incomplete",
					sequence_number: 5,
					response: {
						id: "resp_incomplete",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
						usage: {
							input_tokens: 7,
							output_tokens: 9,
							total_tokens: 16,
							input_tokens_details: { cached_tokens: 2 },
						},
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("length");
		expect(output.responseId).toBe("resp_incomplete");
		expect(output.usage.input).toBe(5);
		expect(output.usage.cacheRead).toBe(2);
		expect(output.usage.output).toBe(9);
		expect(output.usage.totalTokens).toBe(16);
		expect(output.content).toEqual([expect.objectContaining({ type: "text", text: "Hello, trunc" })]);
	});

	test("promotes max-output incomplete function calls with strict-complete arguments", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "function_call",
						id: "fc_complete",
						call_id: "call_complete",
						name: "read",
						arguments: "",
					},
				},
				{
					type: "response.function_call_arguments.delta",
					output_index: 0,
					item_id: "fc_complete",
					delta: '{"path":"complete.txt"} \n\t',
				},
				{
					type: "response.incomplete",
					response: {
						id: "resp_complete_call",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("toolUse");
		expect(output.content).toHaveLength(1);
		const block = output.content[0];
		if (block?.type !== "toolCall") throw new Error("expected a toolCall block");
		expect(block.arguments).toEqual({ path: "complete.txt" });
	});

	test("keeps max-output incomplete function calls at length when only output_item.done closes arguments", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "function_call",
						id: "fc_closed",
						call_id: "call_closed",
						name: "read",
						arguments: "",
					},
				},
				{
					type: "response.function_call_arguments.delta",
					output_index: 0,
					item_id: "fc_closed",
					delta: '{"path":"closed.txt"}',
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "function_call",
						id: "fc_closed",
						call_id: "call_closed",
						name: "read",
						arguments: '{"path":"closed.txt"}',
					},
				},
				{
					type: "response.incomplete",
					response: {
						id: "resp_closed_call",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("length");
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", arguments: { path: "closed.txt" } }),
		]);
	});

	// The OpenAI Responses API closes a function call cut by `max_output_tokens` with
	// `function_call_arguments.done` carrying the cut JSON prefix, then an `incomplete`
	// output item. Neither proves a finished call, so the turn stays at length.
	test.each([
		{ name: "cut arguments in an incomplete item", args: '{"text":"The sea begins where', status: "incomplete" },
		{ name: "whole arguments in an incomplete item", args: '{"text":"The sea."}', status: "incomplete" },
		{ name: "cut arguments with no output item done", args: '{"text":"The sea begins where', status: undefined },
	])("keeps max-output incomplete function calls at length: $name", async ({ args, status }) => {
		const item = { type: "function_call", id: "fc_cut", call_id: "call_cut", name: "reply", arguments: "" };
		const events: unknown[] = [
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_cut", delta: args },
			{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_cut", arguments: args },
		];
		if (status !== undefined) {
			events.push({
				type: "response.output_item.done",
				output_index: 0,
				item: { ...item, arguments: args, status },
			});
		}
		events.push({
			type: "response.incomplete",
			response: { id: "resp_cut", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
		});
		const output = makeOutput();

		await processResponsesStream(makeStream(events), output, { push: () => {}, end: () => {} } as never, makeModel());

		expect(output.stopReason).toBe("length");
	});

	// A completed item whose `.done` arguments parse is a finished call, also when the JSON is not an object.
	test.each([
		{ name: "an object", args: '{"text":"The sea."}' },
		{ name: "an empty object", args: "{}" },
		{ name: "null", args: "null" },
		{ name: "a number", args: "5" },
		{ name: "a string", args: '"s"' },
	])("promotes max-output incomplete function calls closed by arguments.done: $name", async ({ args }) => {
		const item = { type: "function_call", id: "fc_whole", call_id: "call_whole", name: "reply", arguments: "" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_whole", delta: args },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_whole", arguments: args },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...item, arguments: args, status: "completed" },
				},
				{
					type: "response.incomplete",
					response: {
						id: "resp_whole",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe("toolUse");
		expect(output.content).toEqual([expect.objectContaining({ type: "toolCall", arguments: JSON.parse(args) })]);
	});

	test("promotes max-output incomplete custom tool calls closed by input done", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;
		const patch = "*** Begin Patch\n*** End Patch";

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "custom_tool_call",
						id: "ctc_closed",
						call_id: "call_custom_closed",
						name: "apply_patch",
						input: "",
					},
				},
				{
					type: "response.custom_tool_call_input.delta",
					output_index: 0,
					item_id: "ctc_closed",
					delta: patch,
				},
				{
					type: "response.custom_tool_call_input.done",
					output_index: 0,
					item_id: "ctc_closed",
					input: patch,
				},
				{
					type: "response.incomplete",
					response: {
						id: "resp_closed_custom",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("toolUse");
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", customWireName: "apply_patch", arguments: { input: patch } }),
		]);
	});

	// An `incomplete` item is a call the output bound cut, whatever closed its input.
	test.each([
		{
			name: "a custom call closed by input.done",
			item: { type: "custom_tool_call", id: "ctc_cut", call_id: "call_ctc_cut", name: "apply_patch", input: "" },
			events: [
				{ type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_cut", delta: "*** Begin" },
				{ type: "response.custom_tool_call_input.done", output_index: 0, item_id: "ctc_cut", input: "*** Begin" },
			],
			done: { input: "*** Begin" },
		},
		{
			name: "a computer call with one action",
			item: {
				type: "computer_call",
				id: "cu_cut",
				call_id: "call_cu_cut",
				actions: [{ type: "screenshot" }],
				pending_safety_checks: [],
			},
			events: [],
			done: {},
		},
	])("keeps max-output incomplete items at length: $name", async ({ item, events, done }) => {
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				...events,
				{ type: "response.output_item.done", output_index: 0, item: { ...item, ...done, status: "incomplete" } },
				maxOutputIncomplete(),
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe("length");
	});

	// A host can skip `output_item.done`; the terminal response's `output` still states each item's status.
	test.each([
		{ status: "incomplete", stopReason: "length" },
		{ status: "completed", stopReason: "toolUse" },
	])("reads the terminal output's item status by call id: $status", async ({ status, stopReason }) => {
		const item = { type: "function_call", id: "fc_term", call_id: "call_term", name: "reply", arguments: "" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_term", delta: "{}" },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_term", arguments: "{}" },
				maxOutputIncomplete([{ ...item, arguments: "{}", status }]),
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe(stopReason);
	});

	// After a blank `.done`, only the call's own `completed` item with arguments that parse finishes the
	// call. The terminal listing never does: it can only mark a call cut.
	const sea = '{"text":"The sea."}';
	const cutSea = '{"text":"The';
	test.each([
		{
			name: "a statusless item with whole arguments, then a terminal completed listing",
			item: { arguments: sea },
			listed: "completed",
		},
		{
			name: "a statusless item with whole arguments and no terminal listing",
			item: { arguments: sea },
			listed: undefined,
		},
		{
			name: "a statusless item with whole arguments, then a terminal incomplete listing",
			item: { arguments: sea },
			listed: "incomplete",
		},
		{
			name: "an incomplete item, then a terminal completed listing",
			item: { arguments: sea, status: "incomplete" },
			listed: "completed",
		},
		{
			name: "a statusless item with cut arguments, then a terminal completed listing",
			item: { arguments: cutSea },
			listed: "completed",
		},
		{
			name: "no item, then a terminal completed listing with whole arguments",
			item: undefined,
			listed: "completed",
		},
		{
			name: "no item, then a terminal completed listing with cut arguments",
			item: undefined,
			listed: "completed",
			listedArguments: cutSea,
		},
	])("reads a blank arguments.done followed by $name", async ({ item, listed, listedArguments }) => {
		const call = { type: "function_call", id: "fc_blank", call_id: "call_blank", name: "reply", arguments: "" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...call, status: "in_progress" } },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_blank", arguments: "" },
				...(item ? [{ type: "response.output_item.done", output_index: 0, item: { ...call, ...item } }] : []),
				maxOutputIncomplete(listed ? [{ ...call, arguments: listedArguments ?? sea, status: listed }] : undefined),
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe("length");
	});

	// Two items can share a call id. A terminal `output` entry with a call's call id or item id, listed
	// `incomplete` or `in_progress`, marks the call cut; no entry finishes a call or gives it arguments.
	const cutItem = { type: "function_call", id: "fc_cut", call_id: "call_shared", name: "reply", arguments: "" };
	const listedCut = { ...cutItem, arguments: cutSea, status: "incomplete" };
	const listedWhole = (callId: string, id?: string) => ({
		...cutItem,
		id,
		call_id: callId,
		arguments: sea,
		status: "completed",
	});
	test.each([
		{
			name: "a completed sibling of the same call id listed after it",
			sibling: "call_shared",
			listing: [listedCut, listedWhole("call_shared", "fc_whole")],
			statuses: ["incomplete", "incomplete"],
		},
		{
			name: "a completed sibling of the same call id listed before it",
			sibling: "call_shared",
			listing: [listedWhole("call_shared", "fc_whole"), listedCut],
			statuses: ["incomplete", "incomplete"],
		},
		{
			name: "a completed sibling of another call id",
			sibling: "call_whole",
			listing: [listedCut, listedWhole("call_whole", "fc_whole")],
			statuses: ["incomplete", "completed"],
		},
		{
			name: "a sibling of the same call id and one completed listing with no item id",
			sibling: "call_shared",
			listing: [listedWhole("call_shared")],
			statuses: ["incomplete", "completed"],
		},
		{
			name: "no sibling, a completed listing with no item id and one with another item id",
			sibling: undefined,
			listing: [listedWhole("call_shared"), listedWhole("call_shared", "fc_other")],
			statuses: ["incomplete"],
		},
	])("keeps a cut call at length with $name", async ({ sibling, listing, statuses }) => {
		const whole = { ...cutItem, id: "fc_whole", call_id: sibling ?? "" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...cutItem, status: "in_progress" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_cut", delta: cutSea },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_cut", arguments: "" },
				...(sibling
					? [
							{ type: "response.output_item.added", output_index: 1, item: { ...whole, status: "in_progress" } },
							{
								type: "response.function_call_arguments.delta",
								output_index: 1,
								item_id: "fc_whole",
								delta: sea,
							},
							{
								type: "response.function_call_arguments.done",
								output_index: 1,
								item_id: "fc_whole",
								arguments: sea,
							},
							{
								type: "response.output_item.done",
								output_index: 1,
								item: { ...whole, arguments: sea, status: "completed" },
							},
						]
					: []),
				maxOutputIncomplete([...listing]),
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		// The cut call keeps its own arguments. Its sibling is reported cut only when an entry with the
		// sibling's call id is listed incomplete.
		expect(output.stopReason).toBe("length");
		expect(output.content).toEqual([
			expect.objectContaining({ arguments: expect.objectContaining({ __parseError: expect.anything() }) }),
			...(sibling ? [expect.objectContaining({ arguments: { text: "The sea." } })] : []),
		]);
		const encoded = encodeResponse(output, "gpt-test").output as Array<{ status?: string }>;
		expect(encoded.map(item => item.status)).toEqual([...statuses]);
	});
	test("keeps a call closed by a blank arguments.done at length though its own listing says completed, beside a sibling of its call id", async () => {
		const blank = { ...cutItem, id: "fc_blank" };
		const whole = { ...cutItem, id: "fc_whole" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...blank, status: "in_progress" } },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_blank", arguments: "" },
				{ type: "response.output_item.added", output_index: 1, item: { ...whole, status: "in_progress" } },
				{ type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_whole", arguments: sea },
				{
					type: "response.output_item.done",
					output_index: 1,
					item: { ...whole, arguments: sea, status: "completed" },
				},
				maxOutputIncomplete([
					{ ...listedWhole("call_shared", "fc_blank"), arguments: '{"text":"The bay."}' },
					listedWhole("call_shared", "fc_whole"),
				]),
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		// The listed arguments never reach the call closed by a blank `.done`.
		expect(output.stopReason).toBe("length");
		expect(output.content).toEqual([
			expect.objectContaining({ arguments: {} }),
			expect.objectContaining({ arguments: { text: "The sea." } }),
		]);
	});

	// The terminal status and the calls decide the stop reason; only a max-output cut can be promoted.
	const screenshot = { type: "computer_call", id: "cu_1", call_id: "call_cu_1", pending_safety_checks: [] };
	const wholeCall = { type: "function_call", id: "fc_1", call_id: "call_fc_1", name: "reply", arguments: sea };
	test.each([
		{
			name: "a computer call with an action, cut at max output",
			item: { ...screenshot, actions: [{ type: "screenshot" }] },
			terminal: maxOutputIncomplete(),
			stopReason: "toolUse",
		},
		{
			name: "a computer call with no action, cut at max output",
			item: { ...screenshot, actions: [] },
			terminal: maxOutputIncomplete(),
			stopReason: "length",
		},
		{
			name: "a whole function call in a completed response",
			item: wholeCall,
			terminal: { type: "response.completed", response: { id: "resp_ok", status: "completed" } },
			stopReason: "toolUse",
		},
		{
			name: "a whole function call in a response cut for another reason",
			item: wholeCall,
			terminal: {
				type: "response.incomplete",
				response: { id: "resp_cut", status: "incomplete", incomplete_details: { reason: "max_tool_calls" } },
			},
			stopReason: "length",
		},
	])("decides the stop reason for $name", async ({ item, terminal, stopReason }) => {
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				...(item.type === "function_call"
					? [{ type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: sea }]
					: []),
				{ type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed" } },
				terminal,
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe(stopReason);
	});

	// A blank `.done` finishes a call only when the buffered deltas already form complete JSON.
	test.each([
		{ name: "no deltas", deltas: [], stopReason: "length" },
		{ name: "complete deltas", deltas: ['{"text":"The sea."}'], stopReason: "toolUse" },
	])("reads a blank arguments.done after $name", async ({ deltas, stopReason }) => {
		const item = { type: "function_call", id: "fc_blank", call_id: "call_blank", name: "reply", arguments: "" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				...deltas.map(delta => ({
					type: "response.function_call_arguments.delta",
					output_index: 0,
					item_id: "fc_blank",
					delta,
				})),
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_blank", arguments: "" },
				maxOutputIncomplete(),
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe(stopReason);
	});

	// A zero-argument call can end with a blank `.done` and a completed item whose arguments are blank too.
	test.each([
		{ name: "valid arguments", args: "{}" },
		{ name: "blank arguments", args: "" },
	])("promotes a call whose blank arguments.done is followed by a completed item with $name", async ({ args }) => {
		const item = { type: "function_call", id: "fc_blank", call_id: "call_blank", name: "reply", arguments: "" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_blank", arguments: "" },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...item, arguments: args, status: "completed" },
				},
				maxOutputIncomplete(),
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe("toolUse");
	});

	test("ignores a terminal output that is not an array", async () => {
		const item = { type: "function_call", id: "fc_obj", call_id: "call_obj", name: "reply", arguments: "" };
		const output = makeOutput();

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_obj", arguments: "{}" },
				{ ...maxOutputIncomplete(), response: { ...maxOutputIncomplete().response, output: {} } },
			]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);

		expect(output.stopReason).toBe("toolUse");
	});

	test("sends a call that only the terminal output marks cut as incomplete in its item too", async () => {
		const done = { type: "function_call", id: "fc_done", call_id: "call_done", name: "reply", arguments: "" };
		const open = { type: "function_call", id: "fc_open", call_id: "call_open", name: "reply", arguments: "" };
		const args = '{"text":"The sea."}';

		const { client, frames } = await throughGateway([
			{ type: "response.output_item.added", output_index: 0, item: { ...done, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_done", delta: args },
			{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_done", arguments: args },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...done, arguments: args, status: "completed" },
			},
			{ type: "response.output_item.added", output_index: 1, item: { ...open, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_open", delta: "{}" },
			{ type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_open", arguments: "{}" },
			{ type: "response.output_item.done", output_index: 1, item: { ...open, arguments: "{}" } },
			maxOutputIncomplete([
				{ ...done, arguments: args, status: "completed" },
				{ ...open, arguments: "{}", status: "incomplete" },
			]),
		]);

		const itemStatuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => frame.item as Record<string, unknown>)
			.map(item => [item.call_id, item.status]);
		expect(itemStatuses).toEqual([
			["call_done", "completed"],
			["call_open", "incomplete"],
		]);
		expect(client.stopReason).toBe("length");
	});

	test("keeps a cut call incomplete through the Responses gateway encoder", async () => {
		const item = { type: "function_call", id: "fc_cut", call_id: "call_cut", name: "reply", arguments: "" };

		const { upstream, client, frames } = await throughGateway([
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_cut", delta: "{}" },
			{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_cut", arguments: "{}" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...item, arguments: "{}", status: "incomplete" },
			},
			maxOutputIncomplete(),
		]);

		expect(upstream.stopReason).toBe("length");
		expect(frames.find(frame => frame.type === "response.output_item.done")).toMatchObject({
			item: { call_id: "call_cut", status: "incomplete" },
		});
		expect(client.stopReason).toBe("length");
	});

	test("keeps a finished sibling completed beside a cut call through the Responses gateway encoder", async () => {
		const done = { type: "function_call", id: "fc_done", call_id: "call_done", name: "reply", arguments: "" };
		const open = { type: "function_call", id: "fc_open", call_id: "call_open", name: "reply", arguments: "" };
		const args = '{"text":"The sea."}';

		const { upstream, client, frames } = await throughGateway([
			{ type: "response.output_item.added", output_index: 0, item: { ...done, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_done", delta: args },
			{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_done", arguments: args },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...done, arguments: args, status: "completed" },
			},
			{ type: "response.output_item.added", output_index: 1, item: { ...open, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_open", delta: args },
			{ type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_open", arguments: args },
			maxOutputIncomplete([
				{ ...done, arguments: args, status: "completed" },
				{ ...open, arguments: args, status: "incomplete" },
			]),
		]);

		expect(upstream.stopReason).toBe("length");
		const terminal = frames.find(frame => frame.type === "response.incomplete");
		expect(terminal).toMatchObject({
			response: {
				output: [
					{ call_id: "call_done", status: "completed" },
					{ call_id: "call_open", status: "incomplete" },
				],
			},
		});
		expect(client.stopReason).toBe("length");
	});

	// Chat Completions closes each call at `length` without marking it cut, so the gateway cannot
	// tell a finished call from a cut one: whole JSON arguments may still be cut short.
	test("keeps every call of a Chat Completions length turn incomplete through the Responses gateway encoder", async () => {
		const chunk = (delta: Record<string, unknown>, finishReason: string | null) => ({
			id: "chatcmpl-cut",
			object: "chat.completion.chunk",
			created: 0,
			model: "gpt-test",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		});
		const toolCall = (index: number, id: string, args: string) => ({
			index,
			id,
			type: "function",
			function: { name: "reply", arguments: args },
		});
		const body = [
			chunk({ role: "assistant", tool_calls: [toolCall(0, "call_a", '{"text":"The sea."}')] }, null),
			chunk({ tool_calls: [toolCall(1, "call_b", '{"text":"The sky."}')] }, null),
			chunk({}, "length"),
			"[DONE]",
		]
			.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
			.join("");
		const fetchImpl = Object.assign(
			async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			{ preconnect: fetch.preconnect },
		);
		const model = buildModel({
			api: "openai-completions",
			name: "GPT Test",
			id: "gpt-test",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			contextWindow: 8192,
			maxTokens: 2048,
			input: ["text"],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const upstream = streamOpenAICompletions(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{ apiKey: "test-key", fetch: fetchImpl },
		);

		const { client, frames } = await decodeAsGatewayClient(
			await new Response(encodeStream(upstream, "gpt-test")).text(),
		);

		expect((await upstream.result()).stopReason).toBe("length");
		expect(client.stopReason).toBe("length");
		const itemStatuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => frame.item as Record<string, unknown>)
			.map(item => [item.call_id, item.status]);
		expect(itemStatuses).toEqual([
			["call_a", "incomplete"],
			["call_b", "incomplete"],
		]);
		expect(frames.find(frame => frame.type === "response.incomplete")).toMatchObject({
			response: {
				output: [
					{ call_id: "call_a", status: "incomplete" },
					{ call_id: "call_b", status: "incomplete" },
				],
			},
		});
	});

	test("keeps a finished sibling completed beside a call cut inside its arguments through the Responses gateway encoder", async () => {
		const done = { type: "function_call", id: "fc_done", call_id: "call_done", name: "reply", arguments: "" };
		const open = { type: "function_call", id: "fc_open", call_id: "call_open", name: "reply", arguments: "" };
		const args = '{"text":"The sea."}';

		// No item and no terminal `output` says the open call was cut: only its unfinished arguments do.
		const { client, frames } = await throughGateway([
			{ type: "response.output_item.added", output_index: 0, item: { ...done, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_done", delta: args },
			{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_done", arguments: args },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...done, arguments: args, status: "completed" },
			},
			{ type: "response.output_item.added", output_index: 1, item: { ...open, status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_open", delta: '{"text":"The' },
			{
				type: "response.function_call_arguments.done",
				output_index: 1,
				item_id: "fc_open",
				arguments: '{"text":"The',
			},
			maxOutputIncomplete(),
		]);

		const itemStatuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => frame.item as Record<string, unknown>)
			.map(item => [item.call_id, item.status]);
		expect(itemStatuses).toEqual([
			["call_done", "completed"],
			["call_open", "incomplete"],
		]);
		expect(client.stopReason).toBe("length");
	});

	test("sends a computer call that only the terminal output marks cut as incomplete in its item too", async () => {
		const item = {
			type: "computer_call",
			id: "cu_open",
			call_id: "call_cu_open",
			actions: [{ type: "screenshot" }],
			pending_safety_checks: [],
		};

		const { client, frames } = await throughGateway([
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
			{ type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed" } },
			maxOutputIncomplete([{ ...item, status: "incomplete" }]),
		]);

		expect(frames.find(frame => frame.type === "response.output_item.done")).toMatchObject({
			item: { call_id: "call_cu_open", status: "incomplete" },
		});
		expect(client.stopReason).toBe("length");
	});

	test("sends each call's status in a non-streaming Responses gateway body", async () => {
		const done = { type: "function_call", id: "fc_done", call_id: "call_done", name: "reply", arguments: "" };
		const open = { type: "function_call", id: "fc_open", call_id: "call_open", name: "reply", arguments: "" };
		const custom = { type: "custom_tool_call", id: "ctc", call_id: "call_ctc", name: "apply_patch", input: "" };
		const computer = {
			type: "computer_call",
			id: "cu",
			call_id: "call_cu",
			actions: [{ type: "screenshot" }],
			pending_safety_checks: [],
		};
		const args = '{"text":"The sea."}';
		const cut = makeOutput();
		const unmarked = makeOutput();
		const silent = { push: () => {}, end: () => {} } as never;
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...done, status: "in_progress" } },
				{ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_done", arguments: args },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...done, arguments: args, status: "completed" },
				},
				{ type: "response.output_item.added", output_index: 1, item: { ...open, status: "in_progress" } },
				{
					type: "response.function_call_arguments.delta",
					output_index: 1,
					item_id: "fc_open",
					delta: '{"text":"The',
				},
				maxOutputIncomplete(),
			]),
			cut,
			silent,
			makeModel(),
		);
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...done, status: "in_progress" } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...done, arguments: args, status: "completed" },
				},
				{ type: "response.output_item.added", output_index: 1, item: { ...custom, status: "in_progress" } },
				{
					type: "response.output_item.done",
					output_index: 1,
					item: { ...custom, input: "*** Begin", status: "completed" },
				},
				{ type: "response.output_item.added", output_index: 2, item: { ...computer, status: "in_progress" } },
				{ type: "response.output_item.done", output_index: 2, item: { ...computer, status: "completed" } },
				{ type: "response.completed", response: { id: "resp_done", status: "completed" } },
			]),
			unmarked,
			silent,
			makeModel(),
		);

		expect(
			(encodeResponse(cut, "gpt-test").output as Record<string, unknown>[]).map(item => [item.call_id, item.status]),
		).toEqual([
			["call_done", "completed"],
			["call_open", "incomplete"],
		]);
		// A `length` turn that marks no call cut (as Chat Completions sends it) sends every kind of call
		// `incomplete`.
		expect(unmarked.stopReason).toBe("toolUse");
		unmarked.stopReason = "length";
		expect(
			(encodeResponse(unmarked, "gpt-test").output as Record<string, unknown>[]).map(item => [
				item.call_id,
				item.status,
			]),
		).toEqual([
			["call_done", "incomplete"],
			["call_ctc", "incomplete"],
			["call_cu", "incomplete"],
		]);
	});

	test("keeps max-output incomplete custom tools at length when only output_item.done closes input", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;
		const patch = "*** Begin Patch\n*** End Patch";

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "custom_tool_call",
						id: "ctc_output_done",
						call_id: "call_custom_output_done",
						name: "apply_patch",
						input: "",
					},
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "custom_tool_call",
						id: "ctc_output_done",
						call_id: "call_custom_output_done",
						name: "apply_patch",
						input: patch,
					},
				},
				{
					type: "response.incomplete",
					response: {
						id: "resp_output_done_custom",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("length");
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", customWireName: "apply_patch", arguments: { input: patch } }),
		]);
	});

	test("keeps max-output incomplete turns at length when any function call has a JSON prefix", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "function_call",
						id: "fc_first",
						call_id: "call_first",
						name: "read",
						arguments: "",
					},
				},
				{
					type: "response.function_call_arguments.delta",
					output_index: 0,
					item_id: "fc_first",
					delta: '{"path":"complete.txt"}',
				},
				{
					type: "response.output_item.added",
					output_index: 1,
					item: {
						type: "function_call",
						id: "fc_second",
						call_id: "call_second",
						name: "read",
						arguments: "",
					},
				},
				{
					type: "response.function_call_arguments.delta",
					output_index: 1,
					item_id: "fc_second",
					delta: '{"path":"truncated.txt"',
				},
				{
					type: "response.incomplete",
					response: {
						id: "resp_truncated_call",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("length");
	});

	test("keeps max-output incomplete unfinished custom-tool input at length", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "function_call",
						id: "fc_with_custom",
						call_id: "call_with_custom",
						name: "read",
						arguments: "",
					},
				},
				{
					type: "response.function_call_arguments.delta",
					output_index: 0,
					item_id: "fc_with_custom",
					delta: '{"path":"complete.txt"}',
				},
				{
					type: "response.output_item.added",
					output_index: 1,
					item: {
						type: "custom_tool_call",
						id: "ctc_unfinished",
						call_id: "call_unfinished",
						name: "apply_patch",
						input: "",
					},
				},
				{
					type: "response.custom_tool_call_input.delta",
					output_index: 1,
					item_id: "ctc_unfinished",
					delta: "*** Begin Patch",
				},
				{
					type: "response.incomplete",
					response: {
						id: "resp_unfinished_custom",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("length");
		const customCall = output.content.find(block => block.type === "toolCall" && block.customWireName !== undefined);
		expect(customCall).toEqual(
			expect.objectContaining({
				type: "toolCall",
				customWireName: "apply_patch",
				arguments: { input: "*** Begin Patch" },
			}),
		);
	});

	for (const testCase of [
		{
			name: "absent terminal content preserves streamed text",
			deltas: ["Hello", " world"],
			expectedText: "Hello world",
		},
		{
			name: "empty terminal content preserves streamed text",
			deltas: ["Hello", " world"],
			terminalContent: [],
			expectedText: "Hello world",
		},
		{
			name: "identical terminal text is not appended to streamed text",
			deltas: ["Same text"],
			terminalContent: [{ type: "output_text", text: "Same text", annotations: [] }],
			expectedText: "Same text",
		},
		{
			name: "terminal text replaces streamed text",
			deltas: ["draft text"],
			terminalContent: [{ type: "output_text", text: "final text", annotations: [] }],
			expectedText: "final text",
		},
		{
			name: "explicit empty terminal text clears streamed text",
			deltas: ["draft text"],
			terminalContent: [{ type: "output_text", text: "", annotations: [] }],
			expectedText: "",
		},
		{
			name: "terminal refusal replaces streamed text",
			deltas: ["draft text"],
			terminalContent: [{ type: "refusal", refusal: "I cannot help with that." }],
			expectedText: "I cannot help with that.",
		},
	]) {
		test(`finalizes message text when ${testCase.name}`, async () => {
			const output = makeOutput();
			const emitted: EmittedEvent[] = [];
			const stream = { push: (e: unknown) => emitted.push(e as EmittedEvent), end: () => {} } as never;
			const doneItem =
				"terminalContent" in testCase
					? {
							type: "message",
							id: "msg_1",
							role: "assistant",
							status: "completed",
							content: testCase.terminalContent,
						}
					: { type: "message", id: "msg_1", role: "assistant", status: "completed" };

			await processResponsesStream(
				makeStream([
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					...testCase.deltas.map(delta => ({
						type: "response.output_text.delta",
						output_index: 0,
						item_id: "msg_1",
						delta,
					})),
					{ type: "response.output_item.done", output_index: 0, item: doneItem },
					{ type: "response.completed", response: { id: "resp_done", status: "completed" } },
				]),
				output,
				stream,
				makeModel(),
			);

			expect(output.content).toEqual([expect.objectContaining({ type: "text", text: testCase.expectedText })]);
			const end = emitted.find(e => e.type === "text_end");
			expect(end?.content).toBe(testCase.expectedText);
		});
	}

	test("keeps separate message output items from concatenating", async () => {
		const output = makeOutput();
		const emitted: EmittedEvent[] = [];
		const stream = { push: (e: unknown) => emitted.push(e as EmittedEvent), end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
				},
				{ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "First" },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [] },
				},
				{
					type: "response.output_item.added",
					output_index: 1,
					item: { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] },
				},
				{ type: "response.output_text.delta", output_index: 1, item_id: "msg_2", delta: "Second" },
				{
					type: "response.output_item.done",
					output_index: 1,
					item: { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [] },
				},
				{ type: "response.completed", response: { id: "resp_done", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		const textBlocks = output.content.filter(block => block.type === "text");
		expect(textBlocks.map(block => block.text)).toEqual(["First", "Second"]);
		expect(emitted.filter(e => e.type === "text_end").map(e => [e.contentIndex, e.content])).toEqual([
			[0, "First"],
			[1, "Second"],
		]);
	});

	test.each(["*** Begin Patch", undefined])(
		"persists completed custom tool input when terminal input is %j",
		async input => {
			const output = makeOutput();
			const emitted: EmittedEvent[] = [];
			const stream = { push: (e: unknown) => emitted.push(e as EmittedEvent), end: () => {} } as never;

			const patch = "*** Begin Patch";
			await processResponsesStream(
				makeStream([
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_c", name: "apply_patch", input: "" },
					},
					{
						type: "response.custom_tool_call_input.delta",
						output_index: 0,
						item_id: "ctc_1",
						delta: patch,
					},
					{
						type: "response.custom_tool_call_input.done",
						output_index: 0,
						item_id: "ctc_1",
						input: patch,
					},
					{
						type: "response.output_item.done",
						output_index: 0,
						item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_c", name: "apply_patch", input },
					},
				]),
				output,
				stream,
				makeModel(),
			);

			expect(output.content).toHaveLength(1);
			const block = output.content[0];
			if (block?.type !== "toolCall") throw new Error("expected a toolCall block");
			expect(block.customWireName).toBe("apply_patch");
			expect(block.arguments).toEqual({ input: patch });

			const end = emitted.find(e => e.type === "toolcall_end") as
				| { toolCall: { arguments: Record<string, unknown> } }
				| undefined;
			expect(end?.toolCall.arguments).toEqual({ input: patch });
		},
	);

	test("maps end_turn=false on response.completed to a pause_turn stop", async () => {
		const stream = { push: () => {}, end: () => {} } as never;
		const completedWith = (extra: Record<string, unknown>): unknown[] => [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			},
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					phase: "commentary",
					content: [{ type: "output_text", text: "Scanning the repo first.", annotations: [] }],
				},
			},
			{
				type: "response.completed",
				response: { id: "resp_paused", status: "completed", ...extra },
			},
		];

		// Codex-lineage `end_turn: false` -> non-terminal stop the agent loop can
		// act on.
		const paused = makeOutput();
		await processResponsesStream(makeStream(completedWith({ end_turn: false })), paused, stream, makeModel());
		expect(paused.stopReason).toBe("stop");
		expect(paused.stopDetails).toEqual({ type: "pause_turn" });

		// Platform responses carry no end_turn field -> no pause marker.
		const finished = makeOutput();
		await processResponsesStream(makeStream(completedWith({})), finished, stream, makeModel());
		expect(finished.stopReason).toBe("stop");
		expect(finished.stopDetails).toBeUndefined();
	});

	test("pauses a completed hosted web search that has no visible assistant output", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.done",
					output_index: 1,
					item: { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search" } },
				},
				{ type: "response.completed", response: { id: "resp_search", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("stop");
		expect(output.stopDetails).toEqual({ type: "pause_turn" });
	});

	test("pauses a status-less hosted web search done item that has no visible assistant output", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.done",
					output_index: 1,
					item: { type: "web_search_call", id: "ws_1", action: { type: "search" } },
				},
				{ type: "response.completed", response: { id: "resp_search", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.stopReason).toBe("stop");
		expect(output.stopDetails).toEqual({ type: "pause_turn" });
	});

	test("finishes a hosted web search when the response includes visible output", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search" } },
				},
				{
					type: "response.output_item.done",
					output_index: 1,
					item: {
						type: "message",
						id: "msg_search",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Search complete", annotations: [] }],
					},
				},
				{ type: "response.completed", response: { id: "resp_search", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.content).toEqual([expect.objectContaining({ type: "text", text: "Search complete" })]);
		expect(output.stopDetails).toBeUndefined();
	});
});

// A turn the output bound cut (`max_output_tokens`) ends toolUse only when (U) no event can have reached
// the wrong call, (F) each call's own stream events prove it finished, and (D) nothing marks it cut. The
// terminal listing can only mark a call cut: it never finishes a call or gives it arguments.
describe("processResponsesStream: the max-output cut decision", () => {
	type Key = { index?: number; id?: string };
	const first = '{"text":"first"}';
	const second = '{"text":"second"}';
	const cutSecond = '{"text":"sec';
	type Call = { type: "function_call"; id?: string; call_id: string; name: string; arguments: string };
	const call = (callId: string, id?: string): Call => ({
		type: "function_call",
		...(id === undefined ? {} : { id }),
		call_id: callId,
		name: "reply",
		arguments: "",
	});
	const keyOf = ({ index, id }: Key) => ({
		...(index === undefined ? {} : { output_index: index }),
		...(id === undefined ? {} : { item_id: id }),
	});
	const added = (item: Call, index?: number) => ({
		type: "response.output_item.added",
		...(index === undefined ? {} : { output_index: index }),
		item: { ...item, status: "in_progress" },
	});
	const delta = (key: Key, text: string) => ({
		type: "response.function_call_arguments.delta",
		...keyOf(key),
		delta: text,
	});
	const argsDone = (key: Key, args: string) => ({
		type: "response.function_call_arguments.done",
		...keyOf(key),
		arguments: args,
	});
	const itemDone = (item: Call, index: number, fields: Record<string, unknown>) => ({
		type: "response.output_item.done",
		output_index: index,
		item: { ...item, ...fields },
	});
	const listed = (item: Call, args: string, status?: string) => ({
		...item,
		arguments: args,
		...(status === undefined ? {} : { status }),
	});
	/** A call at `index` that its own deltas and non-blank `.done` finish. */
	const finishedAt = (item: Call, index: number, args = first) => [
		added(item, index),
		delta({ index, id: item.id }, args),
		argsDone({ index, id: item.id }, args),
	];
	/** A call at `index` cut inside its arguments and closed by a blank `.done`. */
	const cutAt = (item: Call, index: number) => [
		added(item, index),
		delta({ index, id: item.id }, cutSecond),
		argsDone({ index, id: item.id }, ""),
	];
	const decode = async (events: readonly unknown[]) => {
		const output = makeOutput();
		await processResponsesStream(
			makeStream([...events]),
			output,
			{ push: () => {}, end: () => {} } as never,
			makeModel(),
		);
		return output;
	};
	const a = call("call_a", "fc_a");
	const b = call("call_b", "fc_b");
	const same = call("call_shared", "fc_same");
	/** Two calls sharing call id and item id at output indexes 0 and 1: the first cut, the second whole. */
	const sharedPair = [...cutAt(same, 0), ...finishedAt(same, 1, second)];
	const other = '{"text":"other"}';
	const wrong = '{"text":"WRONG"}';
	type CustomCall = { type: "custom_tool_call"; id: string; call_id: string; name: string; input: string };
	const customCall = (callId: string, id: string): CustomCall => ({
		type: "custom_tool_call",
		id,
		call_id: callId,
		name: "apply_patch",
		input: "",
	});
	const customAdded = (item: CustomCall, index: number) => ({
		type: "response.output_item.added",
		output_index: index,
		item: { ...item, status: "in_progress" },
	});
	const inputDelta = (key: Key, text: string) => ({
		type: "response.custom_tool_call_input.delta",
		...keyOf(key),
		delta: text,
	});
	const inputDone = (key: Key, input: string) => ({
		type: "response.custom_tool_call_input.done",
		...keyOf(key),
		input,
	});
	const customA = customCall("call_ca", "ct_a");
	const customB = customCall("call_cb", "ct_b");
	/** Custom call B at output index 1, finished by its own input and `input.done`. */
	const customFinishedB = [
		customAdded(customB, 1),
		inputDelta({ index: 1, id: "ct_b" }, "patch b"),
		inputDone({ index: 1, id: "ct_b" }, "patch b"),
	];

	// Each event or item below reaches a call by one key while it names another call by another key. Before
	// the identity check the call ran with arguments that were not its own (C12 and B1 to B4 ran so on
	// hotfix 3 too); now any such disagreement keeps the turn at length.
	test.each([
		{
			name: "a call's blank .done, then a completed item at its output index that names another call (Claude C12)",
			events: [
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone(b, 0, { arguments: second, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a .done at the cut call's output index whose item id names the other call (Gemini B1)",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, cutSecond),
				...finishedAt(b, 1, second),
				argsDone({ index: 0, id: "fc_b" }, second),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a completed item at the cut call's output index that names the other call (Gemini B2)",
			events: [
				...cutAt(a, 0),
				...finishedAt(b, 1, second),
				itemDone(b, 0, { arguments: second, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a completed item at the cut call's output index with another item id and call id (Gemini B3)",
			events: [
				...cutAt(a, 0),
				itemDone(call("call_wrong", "fc_wrong"), 0, { arguments: wrong, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a completed item with the cut call's item id and another call id (Gemini B4)",
			events: [
				...cutAt(a, 0),
				itemDone(call("call_wrong", "fc_a"), 0, { arguments: wrong, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a call's own .done, then an item at its output index that names another call (Claude C9)",
			events: [
				...finishedAt(a, 0),
				itemDone(b, 0, { arguments: second, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a call's own .done, then a statusless item at its output index that names another call (Claude C9s)",
			events: [...finishedAt(a, 0), itemDone(b, 0, { arguments: second }), maxOutputIncomplete()],
		},
		{
			name: "a call's own .done, then an item with no id and another call id at its output index (Claude C9d)",
			events: [
				...finishedAt(a, 0),
				itemDone(call("call_b"), 0, { arguments: second, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "two finished calls, then an item with the first's item id and the second's call id (Claude C9c)",
			events: [
				...finishedAt(a, 0),
				...finishedAt(b, 1, second),
				itemDone(call("call_b", "fc_a"), 0, { arguments: other, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a delta at a call's output index whose item id names the other call",
			events: [
				added(a, 0),
				...finishedAt(b, 1, second),
				delta({ index: 0, id: "fc_b" }, first),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a delta with a call's item id and an output index the call did not open at",
			events: [added(a, 0), delta({ index: 7, id: "fc_a" }, first), maxOutputIncomplete()],
		},
		{
			name: "a custom-call input delta at a call's output index whose item id names the other call",
			events: [
				customAdded(customA, 0),
				...customFinishedB,
				inputDelta({ index: 0, id: "ct_b" }, "patch b"),
				inputDone({ index: 0, id: "ct_a" }, ""),
				{ type: "response.output_item.done", output_index: 0, item: { ...customA, status: "completed" } },
				maxOutputIncomplete(),
			],
		},
		{
			name: "a custom-call input.done at a call's output index whose item id names the other call",
			events: [
				customAdded(customA, 0),
				...customFinishedB,
				inputDone({ index: 0, id: "ct_b" }, "patch b"),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a finished call that a completed entry lists under its call id and another item id",
			events: [...finishedAt(a, 0), maxOutputIncomplete([listed(call("call_a", "fc_other"), first, "completed")])],
		},
		{
			name: "a finished call that a completed entry lists under its item id and another call id",
			events: [...finishedAt(a, 0), maxOutputIncomplete([listed(call("call_other", "fc_a"), first, "completed")])],
		},
	])("ends a max-output turn at length when an event names another call: $name", async ({ events }) => {
		const output = await decode(events);

		expect(output.stopReason).toBe("length");
	});

	// Each event or item below names a key that another call owns (its item id, call id, fc_ call id or output
	// index) while the call it reaches opened without that key, or repeats a closed call's item. On hotfix 3 a
	// call ran with another call's arguments, or a closed computer call ran twice (Gemini N1 and N3 to N5,
	// Claude H9 and H9d); now each key has one owning call, and an event that names a key another call owns
	// keeps the turn at length.
	const computerCall = (fields: Record<string, unknown>) => ({
		type: "computer_call",
		id: "cu_1",
		call_id: "call_1",
		actions: [],
		pending_safety_checks: [],
		...fields,
	});
	test.each([
		{
			name: "a completed item at the output index of a call added with no item id carries another call's item id (Gemini N1)",
			events: [
				added(call("call_1"), 0),
				delta({ index: 0 }, cutSecond),
				argsDone({ index: 0 }, ""),
				...finishedAt(call("call_2", "fc_2"), 1, second),
				itemDone(call("call_2", "fc_2"), 1, { arguments: second, status: "completed" }),
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "function_call", id: "fc_2", name: "reply", arguments: second, status: "completed" },
				},
				maxOutputIncomplete(),
			],
		},
		{
			name: "a .done with the item id of a call added with no output index carries a closed call's output index (Gemini N3)",
			events: [
				added(call("call_1", "fc_1")),
				delta({ id: "fc_1" }, cutSecond),
				...finishedAt(call("call_2", "fc_2"), 1, second),
				itemDone(call("call_2", "fc_2"), 1, { arguments: second, status: "completed" }),
				argsDone({ index: 1, id: "fc_1" }, second),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a .done at the output index of a call added with no item id and no call id carries another call's item id (Gemini N4)",
			events: [
				added(call(""), 0),
				delta({ index: 0 }, cutSecond),
				...finishedAt(call("call_2", "fc_2"), 1, second),
				argsDone({ index: 0, id: "fc_2" }, second),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a closed computer call's item comes again with another action (Gemini N5)",
			events: [
				{ type: "response.output_item.added", output_index: 0, item: computerCall({ status: "in_progress" }) },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: computerCall({ actions: [{ type: "screenshot" }], status: "completed" }),
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: computerCall({ actions: [{ type: "wait" }], status: "completed" }),
				},
				maxOutputIncomplete(),
			],
		},
		{
			name: "a completed item at the output index of a call added with no item id carries the call's call id and another call's item id (Claude H9)",
			events: [
				added(call("call_a"), 0),
				added(b, 1),
				argsDone({ id: "call_a" }, ""),
				itemDone(call("call_a", "fc_b"), 0, { arguments: wrong, status: "completed" }),
				argsDone({ index: 1, id: "fc_b" }, second),
				maxOutputIncomplete(),
			],
		},
		{
			name: "the item of Claude H9 after the other call's own item closed it (Claude H9d)",
			events: [
				added(call("call_a"), 0),
				added(b, 1),
				argsDone({ id: "call_a" }, ""),
				argsDone({ index: 1, id: "fc_b" }, second),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				itemDone(call("call_a", "fc_b"), 0, { arguments: wrong, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "the item of Claude H9 while the other call is cut (Claude H9b)",
			events: [
				added(call("call_a"), 0),
				added(b, 1),
				argsDone({ id: "call_a" }, ""),
				itemDone(call("call_a", "fc_b"), 0, { arguments: wrong, status: "completed" }),
				delta({ index: 1, id: "fc_b" }, cutSecond),
				argsDone({ index: 1, id: "fc_b" }, ""),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a second computer call's item at a closed computer call's output index",
			events: [
				{ type: "response.output_item.added", output_index: 0, item: computerCall({ status: "in_progress" }) },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: computerCall({ actions: [{ type: "screenshot" }], status: "completed" }),
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: computerCall({ id: "cu_2", call_id: "call_2", actions: [{ type: "wait" }], status: "completed" }),
				},
				maxOutputIncomplete(),
			],
		},
		{
			name: "two finished calls, one with fc_ and the other's call id as its item id",
			events: [
				...finishedAt(call("x", "fc_a"), 0),
				...finishedAt(call("y", "fc_x"), 1, second),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a call's events at its output index carry an item id that is no call's key and not the call's own",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_wrong" }, first),
				argsDone({ index: 0, id: "fc_wrong" }, first),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a delta at the output index of a call its own statusless item closed, whose deltas it would complete",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, cutSecond),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone(a, 0, { arguments: cutSecond }),
				delta({ index: 0 }, first),
				maxOutputIncomplete(),
			],
		},
	])("ends a max-output turn at length when an event names a key another call owns: $name", async ({ events }) => {
		const output = await decode(events);

		expect(output.stopReason).toBe("length");
	});

	test.each([
		{
			name: "two calls share an item id and send no output index, so the first call's .done reaches the second (R2)",
			events: [
				added(call("call_a", "fc_dup")),
				delta({ id: "fc_dup" }, first),
				added(call("call_b", "fc_dup")),
				argsDone({ id: "fc_dup" }, first),
				delta({ id: "fc_dup" }, cutSecond),
				maxOutputIncomplete(),
			],
		},
		{
			name: "two open calls share an output index, so the first call's .done reaches the second",
			events: [
				added(a, 0),
				delta({ index: 0 }, first),
				added(b, 0),
				argsDone({ index: 0 }, first),
				delta({ index: 0 }, cutSecond),
				maxOutputIncomplete(),
			],
		},
		{
			name: "events that name no call, so the second call's .done reaches the first",
			events: [
				added(call("call_a")),
				added(call("call_b")),
				delta({}, cutSecond),
				delta({}, first),
				argsDone({}, first),
				maxOutputIncomplete(),
			],
		},
		{
			name: "two calls that share a call id under distinct item ids, both finished",
			events: [
				...finishedAt(call("call_shared", "fc_1"), 0),
				...finishedAt(call("call_shared", "fc_2"), 1, second),
				maxOutputIncomplete(),
			],
		},
		{
			name: "two calls that share an item id under distinct call ids, both finished",
			events: [
				...finishedAt(call("call_a", "fc_dup"), 0),
				...finishedAt(call("call_b", "fc_dup"), 1, second),
				maxOutputIncomplete(),
			],
		},
		{
			name: "two calls that share call id and item id, the cut one not listed (Gemini 8b)",
			events: [
				...sharedPair,
				itemDone(same, 1, { arguments: second, status: "completed" }),
				maxOutputIncomplete([listed(same, second, "completed")]),
			],
		},
		{
			name: "two calls that share call id and item id, the cut one listed in_progress (Gemini 8c)",
			events: [
				...sharedPair,
				itemDone(same, 1, { arguments: second, status: "completed" }),
				maxOutputIncomplete([listed(same, second, "completed"), listed(same, cutSecond, "in_progress")]),
			],
		},
		{
			name: "two calls that share call id and item id, the whole one never closing its item (reviewer input 2)",
			events: [...sharedPair, maxOutputIncomplete([listed(same, second, "completed")])],
		},
		{
			name: "a cut call whose item id two entries share, listed completed and in_progress (Gemini 10)",
			events: [
				...cutAt(a, 0),
				maxOutputIncomplete([listed(a, second, "completed"), listed(a, cutSecond, "in_progress")]),
			],
		},
		{
			name: "a cut call whose item id two entries share, both listed completed (reviewer input 1)",
			events: [
				...cutAt(a, 0),
				maxOutputIncomplete([listed(a, second, "completed"), listed(a, cutSecond, "completed")]),
			],
		},
		{
			name: "a finished call listed in_progress",
			events: [...finishedAt(a, 0), maxOutputIncomplete([listed(a, first, "in_progress")])],
		},
		{
			name: "a call closed by a gateway's .done {} that the listing marks incomplete under a fresh item id",
			events: [
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, "{}"),
				maxOutputIncomplete([listed(call("call_a", "fc_listed"), "{}", "incomplete")]),
			],
		},
		{
			name: "a finished call that an entry with its item id and another call id lists incomplete",
			events: [...finishedAt(a, 0), maxOutputIncomplete([listed(call("call_other", "fc_a"), first, "incomplete")])],
		},
		{
			name: "a delta that names no call and reaches the only open call before its sibling opens",
			events: [
				added(a, 0),
				delta({}, second),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone(a, 0, { arguments: "", status: "completed" }),
				...finishedAt(b, 1, second),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				maxOutputIncomplete(),
			],
		},
		{
			name: "a call whose item id is fc_ and another call's call id, so its .done reaches that call by the alias",
			events: [
				added(call("call_x", "fc_a")),
				delta({ id: "fc_a" }, first),
				added(call("call_y", "fc_call_x")),
				delta({ id: "call_y" }, second),
				argsDone({ id: "fc_call_x" }, second),
				maxOutputIncomplete(),
			],
		},
	])("ends a max-output turn at length: $name", async ({ events }) => {
		const output = await decode(events);

		expect(output.stopReason).toBe("length");
	});

	// Each control fails when U or D reaches too far, or when F stops reading the call's own evidence.
	test.each([
		{
			name: "a finished call, no listing",
			events: [...finishedAt(a, 0), maxOutputIncomplete()],
			args: [first],
		},
		{
			name: "a finished call, an empty listing",
			events: [...finishedAt(a, 0), maxOutputIncomplete([])],
			args: [first],
		},
		{
			name: "a finished call listed completed",
			events: [...finishedAt(a, 0), maxOutputIncomplete([listed(a, first, "completed")])],
			args: [first],
		},
		{
			name: "a finished call listed with no status",
			events: [...finishedAt(a, 0), maxOutputIncomplete([listed(a, first)])],
			args: [first],
		},
		{
			name: "a finished call beside an incomplete entry that shares no id with it",
			events: [
				...finishedAt(a, 0),
				maxOutputIncomplete([
					listed(a, first, "completed"),
					listed(call("call_z", "fc_z"), cutSecond, "incomplete"),
				]),
			],
			args: [first],
		},
		{
			name: "a finished call listed completed with other arguments, which it does not take",
			events: [...finishedAt(a, 0), maxOutputIncomplete([listed(a, second, "completed")])],
			args: [first],
		},
		{
			name: "a blank .done after complete deltas",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				argsDone({ index: 0, id: "fc_a" }, ""),
				maxOutputIncomplete(),
			],
			args: [first],
		},
		{
			name: "a blank .done, then the call's own completed item",
			events: [
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone(a, 0, { arguments: first, status: "completed" }),
				maxOutputIncomplete(),
			],
			args: [first],
		},
		{
			name: "strict-complete deltas and no .done",
			events: [added(a, 0), delta({ index: 0, id: "fc_a" }, first), maxOutputIncomplete()],
			args: [first],
		},
		{
			name: "two finished calls with distinct ids",
			events: [...finishedAt(a, 0), ...finishedAt(b, 1, second), maxOutputIncomplete()],
			args: [first, second],
		},
		{
			name: "two finished calls whose item ids are their call id and fc_ with their call id",
			events: [
				...finishedAt(call("call_x", "call_x"), 0),
				...finishedAt(call("call_y", "fc_call_y"), 1, second),
				maxOutputIncomplete(),
			],
			args: [first, second],
		},
		{
			name: "two finished calls with no item id, told apart by output index",
			events: [...finishedAt(call("call_a"), 0), ...finishedAt(call("call_b"), 1, second), maxOutputIncomplete()],
			args: [first, second],
		},
		{
			name: "one finished call whose events name no call",
			events: [added(call("call_a")), delta({}, first), argsDone({}, first), maxOutputIncomplete()],
			args: [first],
		},
		{
			name: "a call that its own completed item finishes, its events naming it by call id and fc_ call id",
			events: [
				added(a, 0),
				delta({ index: 0, id: "call_a" }, cutSecond),
				argsDone({ index: 0, id: "fc_call_a" }, ""),
				itemDone(a, 0, { arguments: first, status: "completed" }),
				maxOutputIncomplete([listed(a, first, "completed")]),
			],
			args: [first],
		},
		{
			name: "a call whose own .done and own completed item disagree: the .done's arguments win (Claude C7b)",
			events: [
				...finishedAt(a, 0),
				itemDone(a, 0, { arguments: second, status: "completed" }),
				maxOutputIncomplete(),
			],
			args: [first],
		},
		{
			name: "one call added with no item id, then its own completed item with an item id no other call has (Claude H9c)",
			events: [
				added(call("call_a"), 0),
				argsDone({ id: "call_a" }, ""),
				itemDone(call("call_a", "fc_new"), 0, { arguments: second, status: "completed" }),
				maxOutputIncomplete(),
			],
			args: [second],
		},
		{
			name: "a call added with no output index whose own events carry one, beside a call at the next index",
			events: [
				added(a),
				delta({ index: 0, id: "fc_a" }, first),
				argsDone({ index: 0, id: "fc_a" }, first),
				...finishedAt(b, 1, second),
				maxOutputIncomplete(),
			],
			args: [first, second],
		},
		{
			name: "a call added with no item id and no call id whose own events carry an item id no other call has",
			events: [
				added(call(""), 0),
				delta({ index: 0, id: "fc_late" }, first),
				argsDone({ index: 0, id: "fc_late" }, first),
				...finishedAt(b, 1, second),
				maxOutputIncomplete(),
			],
			args: [first, second],
		},
	])("ends a max-output turn at toolUse: $name", async ({ events, args }) => {
		const output = await decode(events);

		expect(output.stopReason).toBe("toolUse");
		expect(output.content.flatMap(block => (block.type === "toolCall" ? [block.arguments] : []))).toEqual(
			args.map(text => JSON.parse(text)),
		);
	});

	// On any turn, an output item or an argument event binds only to the call its own ids name (an item's
	// `id` and `call_id`, an event's `item_id`), ids that name a closed call bind to none, and a call's own
	// completed item wins over a .done that named no item while two calls were open. On hotfix 3 the
	// reverse-order row ran each call with the other call's arguments in a completed response; it also does on
	// upstream main.
	const responseCompleted = { type: "response.completed", response: { id: "resp_done", status: "completed" } };
	// Keys that disagree leave the call they belong to unknown, so no call of the turn runs, whatever its
	// status: ids that name two calls, ids that name one call at another open call's output index, or ids that
	// name no call at the index of a call that owns an id (the call's own event under ids the host changed, or
	// a call the host never added). The four drift rows (L2 to L5) ran a call with `{}` or ran it twice on
	// 547ff980; the cross-call rows ran a call with another call's arguments on hotfix 3.
	test.each([
		{
			name: "L2: a call added with an item id and no call id, closed by an item with another item id and a call id",
			events: [
				added(call("", "fc_a"), 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(call("call_a", "fc_DRIFT"), 0, { arguments: first, status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "L3: the only arguments come in a .done whose item id differs from the added one",
			events: [
				added(a, 0),
				argsDone({ index: 0, id: "fc_DRIFT" }, first),
				itemDone(a, 0, { arguments: "", status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "L4: the only arguments come in deltas whose item id differs from the added one",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_DRIFT" }, first),
				itemDone(a, 0, { arguments: "", status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "L5: both ids of a call's item differ from the added ones",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(call("call_DRIFT", "fc_DRIFT"), 0, { arguments: first, status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "D4: a .done with the other call's item id at one call's output index, then each call's own item",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				added(b, 1),
				argsDone({ index: 0, id: "fc_b" }, other),
				itemDone(a, 0, { arguments: first, status: "completed" }),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "an item at one call's output index with the other call's ids, then the other call's own item",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(b, 0, { arguments: second, status: "completed" }),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "an item at a call's output index with an item id and call id no call has",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(call("call_z", "fc_z"), 0, { arguments: wrong, status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "a .done with the other call's item id at one call's output index",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				added(b, 1),
				argsDone({ index: 0, id: "fc_b" }, second),
				responseCompleted,
			],
		},
		{
			name: "an item with the call id of one call and the item id of the other",
			events: [
				added(call("call_a"), 0),
				delta({ index: 0, id: "call_a" }, first),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(call("call_a", "fc_b"), 0, { arguments: wrong, status: "completed" }),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "a .done at a call's output index with an item id no call has",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				argsDone({ index: 0, id: "fc_zzz" }, second),
				responseCompleted,
			],
		},
		{
			name: "an item at one call's output index with the other call's ids, then the first call's delta by output index",
			events: [
				added(a, 0),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(b, 0, { arguments: second, status: "completed" }),
				delta({ index: 0 }, first),
				responseCompleted,
			],
		},
		{
			name: "an item with the call id of one call and the item id of the other, with no output index",
			events: [
				added(call("call_a"), 0),
				delta({ index: 0, id: "call_a" }, first),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				{
					type: "response.output_item.done",
					item: { ...call("call_a", "fc_b"), arguments: wrong, status: "completed" },
				},
				itemDone(b, 1, { arguments: second, status: "completed" }),
				responseCompleted,
			],
		},
		{
			name: "R-D4-CLOSED: a .done with the other call's item id at the closed first call's output index, then the other call's own item",
			events: [
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, first),
				itemDone(a, 0, { arguments: first, status: "completed" }),
				added(b, 1),
				argsDone({ index: 0, id: "fc_b" }, wrong),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				responseCompleted,
			],
		},
	])("ends a completed turn at length when its keys disagree: $name", async ({ events }) => {
		const output = await decode(events);

		expect(output.stopReason).toBe("length");
	});

	test("binds an event or item whose ids name no call at a call's output index to no call", async () => {
		// L3: the drifted `.done` leaves the call with its own item's (empty) arguments.
		const drifted = await decode([
			added(a, 0),
			argsDone({ index: 0, id: "fc_DRIFT" }, first),
			itemDone(a, 0, { arguments: "", status: "completed" }),
			responseCompleted,
		]);
		expect(drifted.stopReason).toBe("length");
		expect(drifted.content.flatMap(block => (block.type === "toolCall" ? [block.arguments] : []))).toEqual([{}]);
		// L5: the item with both ids drifted starts no second call.
		const stray = await decode([
			added(a, 0),
			delta({ index: 0, id: "fc_a" }, first),
			itemDone(call("call_DRIFT", "fc_DRIFT"), 0, { arguments: first, status: "completed" }),
			responseCompleted,
		]);
		expect(stray.stopReason).toBe("length");
		expect(stray.content.filter(block => block.type === "toolCall")).toHaveLength(1);
	});

	test.each([
		{
			name: "control: the drift rows' call with ids that match from added to item",
			events: [...finishedAt(a, 0), itemDone(a, 0, { arguments: first, status: "completed" }), responseCompleted],
			args: [first],
		},
		{
			name: "control: a call's own keyed .done wins over its own completed item (rule 3)",
			events: [...finishedAt(a, 0), itemDone(a, 0, { arguments: second, status: "completed" }), responseCompleted],
			args: [first],
		},
		{
			name: "two .done events that name no item, in reverse order, then each call's own item",
			events: [
				added(a, 0),
				added(b, 1),
				argsDone({}, second),
				argsDone({}, first),
				itemDone(a, 0, { arguments: first, status: "completed" }),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				responseCompleted,
			],
			args: [first, second],
		},
		{
			name: "L1: a call's item with another item id and its own call id (the gateway's signed call)",
			events: [
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(call("call_a", "fc_signed"), 0, { arguments: first, status: "completed" }),
				responseCompleted,
			],
			args: [first],
		},
		{
			name: "a closed computer call's item comes again: the call runs once",
			events: [
				{ type: "response.output_item.added", output_index: 0, item: computerCall({ status: "in_progress" }) },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: computerCall({ actions: [{ type: "screenshot" }], status: "completed" }),
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: computerCall({ actions: [{ type: "wait" }], status: "completed" }),
				},
				responseCompleted,
			],
			args: ["{}"],
		},
		{
			name: "a call added with neither id and closed by its own item, then an item with a new call id at its output index",
			events: [
				added(call(""), 0),
				delta({ index: 0 }, first),
				itemDone(call(""), 0, { arguments: first, status: "completed" }),
				itemDone(call("call_new"), 0, { arguments: second, status: "completed" }),
				responseCompleted,
			],
			args: [first, second],
		},
		{
			name: "a delta at a closed call's output index reaches no call",
			events: [
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				delta({ index: 1 }, wrong),
				responseCompleted,
			],
			args: [second],
		},
		{
			name: "control: two calls whose events and items each name their own call",
			events: [
				...finishedAt(a, 0),
				...finishedAt(b, 1, second),
				itemDone(a, 0, { arguments: first, status: "completed" }),
				itemDone(b, 1, { arguments: second, status: "completed" }),
				responseCompleted,
			],
			args: [first, second],
		},
		{
			name: "control: one call's .done that names no item still wins over its own item",
			events: [
				added(a, 0),
				argsDone({}, first),
				itemDone(a, 0, { arguments: second, status: "completed" }),
				responseCompleted,
			],
			args: [first],
		},
		{
			name: "control: one call added with no item id, then its own item with an item id no other call has",
			events: [
				added(call("call_a"), 0),
				delta({ index: 0, id: "call_a" }, cutSecond),
				itemDone(call("call_a", "fc_new"), 0, { arguments: second, status: "completed" }),
				responseCompleted,
			],
			args: [second],
		},
		{
			name: "control: a call added with neither id, then its own item at its output index with ids",
			events: [
				added(call(""), 0),
				delta({ index: 0 }, cutSecond),
				itemDone(call("call_new", "fc_new"), 0, { arguments: second, status: "completed" }),
				responseCompleted,
			],
			args: [second],
		},
		{
			name: "control (rule 1): two calls that each open at output index 0 in turn, each with its own .done",
			events: [
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, first),
				itemDone(a, 0, { arguments: first, status: "completed" }),
				added(b, 0),
				argsDone({ index: 0, id: "fc_b" }, second),
				itemDone(b, 0, { arguments: second, status: "completed" }),
				responseCompleted,
			],
			args: [first, second],
		},
	])("runs each call with its own arguments in a completed response: $name", async ({ events, args }) => {
		const output = await decode(events);

		expect(output.stopReason).toBe("toolUse");
		expect(output.content.flatMap(block => (block.type === "toolCall" ? [block.arguments] : []))).toEqual(
			args.map(text => JSON.parse(text)),
		);
	});

	test("sends every call of a turn kept at length for shared identity as incomplete through the Responses gateway encoder", async () => {
		const { upstream, client, frames } = await throughGateway([
			...finishedAt(call("call_shared", "fc_1"), 0),
			...finishedAt(call("call_shared", "fc_2"), 1, second),
			maxOutputIncomplete(),
		]);

		// No call is cut, so the encoder sends every call of the `length` turn incomplete.
		expect(upstream.stopReason).toBe("length");
		expect(client.stopReason).toBe("length");
		const itemStatuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => (frame.item as { status?: string }).status);
		expect(itemStatuses).toEqual(["incomplete", "incomplete"]);
	});
});

describe("processResponsesStream: reasoning summary recovery", () => {
	test("streams summary deltas when the provider omits summary_part.added", async () => {
		const output = makeOutput();
		const emitted: EmittedEvent[] = [];
		const stream = { push: (e: unknown) => emitted.push(e as EmittedEvent), end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "reasoning", id: "rs_ollama", summary: [] },
				},
				{
					type: "response.reasoning_summary_text.delta",
					output_index: 0,
					item_id: "rs_ollama",
					summary_index: 0,
					delta: "Let's ",
				},
				{
					type: "response.reasoning_summary_text.done",
					output_index: 0,
					item_id: "rs_ollama",
					summary_index: 0,
					text: "Let's check",
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "reasoning", id: "rs_ollama", summary: [] },
				},
				{ type: "response.completed", response: { id: "resp_ollama", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.content).toEqual([expect.objectContaining({ type: "thinking", thinking: "Let's check" })]);
		expect(emitted.filter(event => event.type === "thinking_delta").map(event => event.delta)).toEqual([
			"Let's ",
			"check",
		]);
		expect(emitted.find(event => event.type === "thinking_end")?.content).toBe("Let's check");
	});

	test("recovers payloadless summary parts and omitted indices across active summary sections", async () => {
		const output = makeOutput();
		const deltas: string[] = [];
		const stream = {
			push: (event: EmittedEvent) => {
				if (event.type === "thinking_delta") {
					const delta = event.delta as string;
					if (delta.length) deltas.push(delta);
				}
			},
		} as never;

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_proxy", summary: [] } },
				{ type: "response.reasoning_summary_part.added" },
				{ type: "response.reasoning_summary_text.delta" },
				{ type: "response.reasoning_summary_text.done" },
				{ type: "response.reasoning_summary_text.done", text: "First" },
				{ type: "response.reasoning_summary_part.done" },
				{ type: "response.reasoning_summary_part.added", part: { type: "summary_text" } },
				{ type: "response.reasoning_summary_text.delta", delta: "Sec" },
				{ type: "response.reasoning_summary_text.done", text: "Second" },
				{ type: "response.output_item.done", item: { type: "reasoning", id: "rs_proxy", summary: [] } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(deltas).toEqual(["First", "\n\n", "Sec", "ond"]);
		expect(output.content).toEqual([expect.objectContaining({ type: "thinking", thinking: "First\n\nSecond" })]);
	});

	test("starts a new summary section after an omitted index on a closed part", async () => {
		const output = makeOutput();
		const deltas: string[] = [];
		const stream = {
			push: (event: EmittedEvent) => {
				if (event.type === "thinking_delta") {
					const delta = event.delta as string;
					if (delta.length) deltas.push(delta);
				}
			},
		} as never;

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_proxy", summary: [] } },
				{ type: "response.reasoning_summary_text.done", text: "First" },
				{ type: "response.reasoning_summary_part.done" },
				// The proxy omits both summary_part.added and summary_index for the
				// next section; the indexless delta/done must open a fresh part.
				{ type: "response.reasoning_summary_text.delta", delta: "Sec" },
				{ type: "response.reasoning_summary_text.done", text: "Second" },
				{ type: "response.output_item.done", item: { type: "reasoning", id: "rs_proxy", summary: [] } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(deltas).toEqual(["First", "\n\n", "Sec", "ond"]);
		expect(output.content).toEqual([expect.objectContaining({ type: "thinking", thinking: "First\n\nSecond" })]);
	});

	test.each([null, -1, 0.5, "0"])(
		"rejects malformed summary index %j instead of guessing a section",
		async summaryIndex => {
			await expect(
				processResponsesStream(
					makeStream([
						{ type: "response.output_item.added", item: { type: "reasoning", summary: [] } },
						{ type: "response.reasoning_summary_text.done", summary_index: summaryIndex, text: "Plan" },
					]),
					makeOutput(),
					{ push: () => {} } as never,
					makeModel(),
				),
			).rejects.toBeInstanceOf(TypeError);
		},
	);

	test.each([null, { type: "summary_text", text: null }])(
		"rejects an explicit null summary part or its text: %j",
		async part => {
			await expect(
				processResponsesStream(
					makeStream([
						{ type: "response.output_item.added", item: { type: "reasoning", summary: [] } },
						{ type: "response.reasoning_summary_part.added", part },
					]),
					makeOutput(),
					{ push: () => {} } as never,
					makeModel(),
				),
			).rejects.toBeInstanceOf(TypeError);
		},
	);
});

describe("processResponsesStream: lost output_item.added recovery", () => {
	test("synthesizes the tool-call block when output_item.added was lost", async () => {
		const output = makeOutput();
		const emitted: EmittedEvent[] = [];
		const stream = { push: (e: unknown) => emitted.push(e as EmittedEvent), end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "function_call",
						id: "fc_lost",
						call_id: "call_lost",
						name: "read",
						arguments: '{"path":"a.txt"}',
					},
				},
				{ type: "response.completed", response: { id: "resp_lost", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.content).toHaveLength(1);
		const block = output.content[0];
		if (block?.type !== "toolCall") throw new Error("expected a toolCall block");
		expect(block.arguments).toEqual({ path: "a.txt" });
		// The toolUse override fires because the call now exists in content; the
		// agent loop executes tools from message.content.
		expect(output.stopReason).toBe("toolUse");
		const end = emitted.find(e => e.type === "toolcall_end") as { contentIndex: number } | undefined;
		expect(end?.contentIndex).toBe(0);
	});

	test("synthesizes the text block when message output_item.added was lost", async () => {
		const output = makeOutput();
		const emitted: EmittedEvent[] = [];
		const stream = { push: (e: unknown) => emitted.push(e as EmittedEvent), end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "message",
						id: "msg_lost",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Recovered text", annotations: [] }],
					},
				},
				{ type: "response.completed", response: { id: "resp_lost_msg", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.content).toEqual([expect.objectContaining({ type: "text", text: "Recovered text" })]);
		const end = emitted.find(e => e.type === "text_end") as { content: string } | undefined;
		expect(end?.content).toBe("Recovered text");
	});

	test("normalizes a completed native image generation call into visible assistant content", async () => {
		const output = makeOutput();
		const emitted: EmittedEvent[] = [];
		const stream = { push: (event: unknown) => emitted.push(event as EmittedEvent), end: () => {} } as never;
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "image_generation_call",
						id: "ig_1",
						status: "completed",
						result: data,
					},
				},
				{ type: "response.completed", response: { id: "resp_image", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.content).toEqual([{ type: "image", data, mimeType: "image/png" }]);
		const end = emitted.find(event => event.type === "image_end");
		expect(end).toEqual({
			type: "image_end",
			contentIndex: 0,
			content: { type: "image", data, mimeType: "image/png" },
			partial: output,
		});
	});

	test("routes reasoning finalization by output_index when item ids are absent", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", summary: [] } },
				{ type: "response.output_item.added", output_index: 1, item: { type: "reasoning", summary: [] } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "reasoning",
						summary: [
							{ type: "summary_text", text: "Plan" },
							{ type: "summary_text", text: "Planning details" },
						],
					},
				},
				{
					type: "response.output_item.done",
					output_index: 1,
					item: { type: "reasoning", summary: [{ type: "summary_text", text: "second" }] },
				},
				{ type: "response.completed", response: { id: "resp_reasoning", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.content).toHaveLength(2);
		const [first, second] = output.content;
		if (first?.type !== "thinking" || second?.type !== "thinking") throw new Error("expected thinking blocks");
		expect(first.thinking).toBe("Plan\n\nPlanning details");
		expect(second.thinking).toBe("second");
		expect(first.thinkingSignature).toBeDefined();
		expect(second.thinkingSignature).toBeDefined();
	});

	test("preserves streamed reasoning when the done item has no summary text", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "reasoning", id: "rs_1", summary: [] },
				},
				{
					type: "response.reasoning_summary_part.added",
					output_index: 0,
					item_id: "rs_1",
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				},
				{
					type: "response.reasoning_summary_text.delta",
					output_index: 0,
					item_id: "rs_1",
					summary_index: 0,
					delta: "streamed thinking",
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "reasoning", id: "rs_1", summary: [] },
				},
				{ type: "response.completed", response: { id: "resp_reasoning", status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);

		const block = output.content[0];
		if (block?.type !== "thinking") throw new Error("expected a thinking block");
		expect(block.thinking).toBe("streamed thinking");
		expect(block.thinkingSignature).toBeDefined();
		expect(output.stopDetails).toBeUndefined();
	});

	test("treats content_filter incomplete responses as errors, not length", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await expect(
			processResponsesStream(
				makeStream([
					{
						type: "response.incomplete",
						response: {
							id: "resp_cf",
							status: "incomplete",
							incomplete_details: { reason: "content_filter" },
						},
					},
				]),
				output,
				stream,
				makeModel(),
			),
		).rejects.toThrow("incomplete: content_filter");
	});

	test("handles nested error object in error events", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;

		await expect(
			processResponsesStream(
				makeStream([
					{
						type: "error",
						error: {
							code: "context_length_exceeded",
							message: "Your input exceeds the context window limit",
						},
					},
				]),
				output,
				stream,
				makeModel(),
			),
		).rejects.toThrow("Error Code context_length_exceeded: Your input exceeds the context window limit");
	});

	test("preserves premiumRequests across usage population", async () => {
		const output = makeOutput();
		output.usage.premiumRequests = 3;
		const stream = { push: () => {}, end: () => {} } as never;

		await processResponsesStream(
			makeStream([
				{
					type: "response.completed",
					response: {
						id: "resp_premium",
						status: "completed",
						usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
					},
				},
			]),
			output,
			stream,
			makeModel(),
		);

		expect(output.usage.premiumRequests).toBe(3);
		expect(output.usage.input).toBe(4);
		expect(output.usage.output).toBe(2);
	});

	test("stops pulling after response.completed even when the source never ends", async () => {
		const output = makeOutput();
		const stream = { push: () => {}, end: () => {} } as never;
		let onCompletedCalled = false;

		// Misbehaving providers deliver the terminal event but never close the
		// connection. The processor must break out instead of parking on
		// `iterator.next()` until the idle watchdog errors the turn.
		async function* neverEndingStream(): AsyncIterable<ResponseStreamEvent> {
			yield {
				type: "response.completed",
				response: { id: "resp_open", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
			} as unknown as ResponseStreamEvent;
			await new Promise<never>(() => {}); // connection held open forever
		}

		await processResponsesStream(neverEndingStream(), output, stream, makeModel(), {
			onCompleted: () => {
				onCompletedCalled = true;
			},
		});

		expect(onCompletedCalled).toBe(true);
		expect(output.responseId).toBe("resp_open");
	});
});

describe("processResponsesStream: payloadless proxy frames", () => {
	test.each([
		{ wireType: "output_text", field: "text", text: "Recovered answer" },
		{ wireType: "refusal", field: "refusal", text: "Cannot comply" },
	])("recovers $wireType done snapshots without undefined or duplicate deltas", async ({ wireType, field, text }) => {
		const output = makeOutput();
		const deltas: string[] = [];
		const stream = {
			push: (event: EmittedEvent) => {
				if (event.type === "text_delta") {
					const delta = event.delta as string;
					if (delta.length) deltas.push(delta);
				}
			},
		} as never;
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", item: { type: "message", id: "msg_proxy", content: [] } },
				{ type: "response.content_part.added" },
				{ type: `response.${wireType}.delta` },
				{ type: `response.${wireType}.done` },
				{ type: `response.${wireType}.done`, [field]: text },
				{ type: `response.${wireType}.done`, [field]: text },
				{ type: "response.output_item.done", item: { type: "message", id: "msg_proxy", content: [] } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);
		expect(deltas).toEqual([text]);
		expect(output.content).toEqual([expect.objectContaining({ type: "text", text })]);
	});

	test("keeps function and custom tool snapshots authoritative after missing delta and done payloads", async () => {
		const output = makeOutput();
		const deltas: string[] = [];
		const stream = {
			push: (event: EmittedEvent) => {
				if (event.type === "toolcall_delta") {
					const delta = event.delta as string;
					if (delta.length) deltas.push(delta);
				}
			},
		} as never;
		const functionItem = { type: "function_call", id: "fc_proxy", call_id: "call_fn", name: "read" };
		const customItem = { type: "custom_tool_call", id: "ct_proxy", call_id: "call_custom", name: "patch" };
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...functionItem, arguments: "" } },
				{ type: "response.function_call_arguments.delta", output_index: 0 },
				{ type: "response.function_call_arguments.done", output_index: 0 },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...functionItem, arguments: '{"path":"answer.txt"}' },
				},
				{ type: "response.output_item.added", output_index: 1, item: { ...customItem, input: "" } },
				{ type: "response.custom_tool_call_input.delta", output_index: 1, delta: "partial" },
				{ type: "response.custom_tool_call_input.delta", output_index: 1 },
				{ type: "response.custom_tool_call_input.done", output_index: 1 },
				{ type: "response.output_item.done", output_index: 1, item: { ...customItem, input: "complete patch" } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);
		expect(deltas).toEqual(["partial"]);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "answer.txt" } }),
			expect.objectContaining({ type: "toolCall", name: "patch", arguments: { input: "complete patch" } }),
		]);
		expect(output.stopReason).toBe("toolUse");
	});

	test.each([
		{
			name: "a blank done after deltas, full item",
			deltas: ['{"path": ', '"README.md"}'],
			done: "",
			item: '{"path": "README.md"}',
			expected: { path: "README.md" },
		},
		{
			name: "a blank done after deltas, empty item",
			deltas: ['{"path": ', '"README.md"}'],
			done: "",
			item: "",
			expected: { path: "README.md" },
		},
		{
			name: "a blank done without deltas, full item",
			deltas: [],
			done: "",
			item: '{"path": "README.md"}',
			expected: { path: "README.md" },
		},
		{
			name: "a blank done after truncated deltas, full item",
			deltas: ['{"path": "READ'],
			done: "",
			item: '{"path": "README.md"}',
			expected: { path: "README.md" },
		},
		{
			name: "a zero-argument done, conflicting item",
			deltas: ["{}"],
			done: "{}",
			item: '{"path": "other"}',
			expected: {},
		},
		{ name: "a null done, null item", deltas: ["null"], done: "null", item: "null", expected: null },
	])("finalizes function arguments from $name", async ({ deltas, done, item: itemArguments, expected }) => {
		const output = makeOutput();
		const item = { type: "function_call", id: "fc_done", call_id: "call_done", name: "read" };
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
				...deltas.map(delta => ({ type: "response.function_call_arguments.delta", output_index: 0, delta })),
				{ type: "response.function_call_arguments.done", output_index: 0, arguments: done },
				{ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: itemArguments } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			new AssistantMessageEventStream(),
			makeModel(),
		);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "read", arguments: expected }),
		]);
	});

	test("keeps a full done payload when a late delta and an empty item follow", async () => {
		const output = makeOutput();
		const item = { type: "function_call", id: "fc_late", call_id: "call_late", name: "read" };
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
				{ type: "response.function_call_arguments.delta", item_id: "fc_late", delta: '{"path": "README.md"}' },
				{ type: "response.function_call_arguments.done", item_id: "fc_late", arguments: '{"path": "README.md"}' },
				{ type: "response.function_call_arguments.delta", item_id: "fc_late", delta: " " },
				{ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: "" } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			new AssistantMessageEventStream(),
			makeModel(),
		);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "README.md" } }),
		]);
	});

	test("ignores missing raw reasoning deltas while retaining the final reasoning snapshot", async () => {
		const output = makeOutput();
		const deltas: string[] = [];
		const stream = {
			push: (event: EmittedEvent) => {
				if (event.type === "thinking_delta") {
					const delta = event.delta as string;
					if (delta.length) deltas.push(delta);
				}
			},
		} as never;
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_raw", summary: [] } },
				{ type: "response.reasoning_text.delta" },
				{ type: "response.reasoning_text.delta", delta: "Plan" },
				{
					type: "response.output_item.done",
					item: {
						type: "reasoning",
						id: "rs_raw",
						summary: [],
						content: [{ type: "reasoning_text", text: "Plan" }],
					},
				},
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			stream,
			makeModel(),
		);
		expect(deltas).toEqual(["Plan"]);
		expect(output.content).toEqual([expect.objectContaining({ type: "thinking", thinking: "Plan" })]);
	});

	test.each([
		{ event: "reasoning_summary_text", item: { type: "reasoning", summary: [] } },
		{ event: "reasoning_text", item: { type: "reasoning", summary: [] } },
		{ event: "output_text", item: { type: "message", content: [] } },
		{ event: "refusal", item: { type: "message", content: [] } },
		{ event: "function_call_arguments", item: { type: "function_call", call_id: "fn", name: "read", arguments: "" } },
		{ event: "custom_tool_call_input", item: { type: "custom_tool_call", call_id: "ct", name: "patch", input: "" } },
	])("rejects supplied null and other non-string $event deltas rather than hiding them", async ({ event, item }) => {
		for (const delta of [null, { text: "not a string" }]) {
			await expect(
				processResponsesStream(
					makeStream([
						{ type: "response.output_item.added", item },
						{ type: `response.${event}.delta`, delta },
					]),
					makeOutput(),
					{ push: () => {} } as never,
					makeModel(),
				),
			).rejects.toBeInstanceOf(TypeError);
		}
	});

	test.each([
		{ event: "reasoning_summary_text", field: "text", item: { type: "reasoning", summary: [] } },
		{ event: "output_text", field: "text", item: { type: "message", content: [] } },
		{ event: "refusal", field: "refusal", item: { type: "message", content: [] } },
		{
			event: "function_call_arguments",
			field: "arguments",
			item: { type: "function_call", call_id: "fn", name: "read", arguments: "" },
		},
		{
			event: "custom_tool_call_input",
			field: "input",
			item: { type: "custom_tool_call", call_id: "ct", name: "patch", input: "" },
		},
	])("rejects explicit null $event done snapshots", async ({ event, field, item }) => {
		await expect(
			processResponsesStream(
				makeStream([
					{ type: "response.output_item.added", item },
					{ type: `response.${event}.done`, [field]: null },
				]),
				makeOutput(),
				{ push: () => {} } as never,
				makeModel(),
			),
		).rejects.toBeInstanceOf(TypeError);
	});

	test("rejects explicit null terminal custom input instead of falling back to streamed input", async () => {
		const item = { type: "custom_tool_call", id: "ct_null", call_id: "ct", name: "patch" };
		await expect(
			processResponsesStream(
				makeStream([
					{ type: "response.output_item.added", item: { ...item, input: "" } },
					{ type: "response.custom_tool_call_input.delta", delta: "partial patch" },
					{ type: "response.custom_tool_call_input.done", input: "complete patch" },
					{ type: "response.output_item.done", item: { ...item, input: null } },
				]),
				makeOutput(),
				{ push: () => {} } as never,
				makeModel(),
			),
		).rejects.toBeInstanceOf(TypeError);
	});

	test("keeps completed custom input when the terminal item repeats an empty input", async () => {
		const item = { type: "custom_tool_call", id: "ct_empty", call_id: "ct", name: "patch" };
		const output = makeOutput();
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", item: { ...item, input: "" } },
				{ type: "response.custom_tool_call_input.delta", delta: "partial patch" },
				{ type: "response.custom_tool_call_input.done", input: "complete patch" },
				{ type: "response.output_item.done", item: { ...item, input: "" } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
			output,
			{ push: () => {} } as never,
			makeModel(),
		);

		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "patch", arguments: { input: "complete patch" } }),
		]);
	});
});
