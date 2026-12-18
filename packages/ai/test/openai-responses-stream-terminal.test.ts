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

	// After a blank `.done`, only a `completed` item, from `output_item.done` or the terminal `output`,
	// with arguments that parse finishes the call; explicit incompleteness always wins.
	const sea = '{"text":"The sea."}';
	const cutSea = '{"text":"The';
	test.each([
		{
			name: "a statusless item with whole arguments, then a terminal completed listing",
			item: { arguments: sea },
			listed: "completed",
			stopReason: "toolUse",
		},
		{
			name: "a statusless item with whole arguments and no terminal listing",
			item: { arguments: sea },
			listed: undefined,
			stopReason: "length",
		},
		{
			name: "a statusless item with whole arguments, then a terminal incomplete listing",
			item: { arguments: sea },
			listed: "incomplete",
			stopReason: "length",
		},
		{
			name: "an incomplete item, then a terminal completed listing",
			item: { arguments: sea, status: "incomplete" },
			listed: "completed",
			stopReason: "length",
		},
		{
			name: "a statusless item with cut arguments, then a terminal completed listing",
			item: { arguments: cutSea },
			listed: "completed",
			stopReason: "length",
		},
		{
			name: "no item, then a terminal completed listing with whole arguments",
			item: undefined,
			listed: "completed",
			stopReason: "toolUse",
		},
		{
			name: "no item, then a terminal completed listing with cut arguments",
			item: undefined,
			listed: "completed",
			listedArguments: cutSea,
			stopReason: "length",
		},
	])("reads a blank arguments.done followed by $name", async ({ item, listed, listedArguments, stopReason }) => {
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

		expect(output.stopReason).toBe(stopReason);
		if (stopReason === "toolUse")
			expect(output.content).toEqual([expect.objectContaining({ arguments: { text: "The sea." } })]);
	});

	// Two items can share a call id. The terminal `output` speaks for a call through its own item, and
	// through the call id alone only when one listed item and one streamed call carry it.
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
		},
		{
			name: "a completed sibling of the same call id listed before it",
			sibling: "call_shared",
			listing: [listedWhole("call_shared", "fc_whole"), listedCut],
		},
		{
			name: "a completed sibling of another call id",
			sibling: "call_whole",
			listing: [listedCut, listedWhole("call_whole", "fc_whole")],
		},
		{
			name: "a sibling of the same call id and one completed listing with no item id",
			sibling: "call_shared",
			listing: [listedWhole("call_shared")],
		},
		{
			name: "no sibling, a completed listing with no item id and one with another item id",
			sibling: undefined,
			listing: [listedWhole("call_shared"), listedWhole("call_shared", "fc_other")],
		},
	])("keeps a cut call at length with $name", async ({ sibling, listing }) => {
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

		// The cut call keeps its own arguments, and only it is reported cut.
		expect(output.stopReason).toBe("length");
		expect(output.content).toEqual([
			expect.objectContaining({ arguments: expect.objectContaining({ __parseError: expect.anything() }) }),
			...(sibling ? [expect.objectContaining({ arguments: { text: "The sea." } })] : []),
		]);
		const statuses = (encodeResponse(output, "gpt-test").output as Array<{ status?: string }>).map(
			item => item.status,
		);
		expect(statuses).toEqual(sibling ? ["incomplete", "completed"] : ["incomplete"]);
	});
	test("promotes a call closed by a blank arguments.done through its own completed listing beside a sibling of its call id", async () => {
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

		// Each call takes the arguments of its own listed item.
		expect(output.stopReason).toBe("toolUse");
		expect(output.content).toEqual([
			expect.objectContaining({ arguments: { text: "The bay." } }),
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
