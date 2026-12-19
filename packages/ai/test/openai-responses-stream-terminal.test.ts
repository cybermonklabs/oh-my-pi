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

type Ev = Record<string, unknown>;
type Emitted = { type?: string } & Record<string, unknown>;
type Case = [string, Ev[]];

const model: Model<"openai-responses"> = buildModel({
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

async function* source(events: Ev[]): AsyncIterable<ResponseStreamEvent> {
	for (const e of events) yield e as unknown as ResponseStreamEvent;
}

async function run(events: Ev[], output = makeOutput()) {
	const emitted: Emitted[] = [];
	const stream = { push: (e: Emitted) => emitted.push(e), end: () => {} } as never;
	await processResponsesStream(source(events), output, stream, model);
	return { output, emitted };
}

/** Parses the Responses gateway's SSE body and decodes its frames as a client of the gateway does. */
async function decodeAsGatewayClient(sse: string) {
	const frames: Ev[] = [];
	for (const chunk of sse.split("\n\n")) {
		const data = chunk.split("\n").find(line => line.startsWith("data: "));
		if (data && data !== "data: [DONE]") frames.push(JSON.parse(data.slice("data: ".length)));
	}
	const { output: client } = await run(frames);
	return { client, frames };
}

/**
 * Decodes `events`, encodes the result as the Responses gateway does, and decodes those frames
 * again: what a client of the gateway sees.
 */
async function throughGateway(events: Ev[]) {
	const upstream = makeOutput();
	const relay = new AssistantMessageEventStream();
	const sse = new Response(encodeStream(relay, "gpt-test")).text();
	relay.push({ type: "start", partial: upstream });
	await processResponsesStream(source(events), upstream, relay, model);
	relay.push({ type: "done", reason: "length", message: upstream });
	return { upstream, ...(await decodeAsGatewayClient(await sse)) };
}

const deltasOf = (emitted: Emitted[], type: string) =>
	emitted
		.filter(e => e.type === type)
		.map(e => e.delta)
		.filter(d => d !== "");

const ev = (type: string, fields: Ev = {}): Ev => ({ type: `response.${type}`, ...fields });
// Proxy-frame tests omit output_index; it stays undefined unless given.
const added = (item: Ev, output_index?: number) => ev("output_item.added", { output_index, item });
const itemDone = (item: Ev, output_index?: number) => ev("output_item.done", { output_index, item });
const completed = (response: Ev = {}) => ev("completed", { response: { status: "completed", ...response } });
const incomplete = (reason: string, response: Ev = {}) =>
	ev("incomplete", { response: { status: "incomplete", incomplete_details: { reason }, ...response } });

const text = (value: string): Ev => ({ type: "output_text", text: value, annotations: [] });
const message = (id: string, content?: readonly unknown[], status = "completed"): Ev => ({
	type: "message",
	id,
	role: "assistant",
	status,
	...(content ? { content } : {}),
});
const fnCall = (id: string, args = "", name = "read"): Ev => ({
	type: "function_call",
	id,
	call_id: `call_${id}`,
	name,
	arguments: args,
});
const customCall = (id: string, input: unknown): Ev => ({
	type: "custom_tool_call",
	id,
	call_id: `call_${id}`,
	name: "apply_patch",
	input,
});
const reasoning = (id?: string, summary: string[] = []): Ev => ({
	type: "reasoning",
	id,
	summary: summary.map(value => ({ type: "summary_text", text: value })),
});
const textDelta = (id: string, delta: string, index = 0) =>
	ev("output_text.delta", { output_index: index, item_id: id, delta });
const fnDelta = (id: string, delta: string, index = 0) =>
	ev("function_call_arguments.delta", { output_index: index, item_id: id, delta });
const customDelta = (id: string, delta: string, index = 0) =>
	ev("custom_tool_call_input.delta", { output_index: index, item_id: id, delta });
const fnArgsDone = (id: string, args: string, index = 0) =>
	ev("function_call_arguments.done", { output_index: index, item_id: id, arguments: args });
const customInputDone = (id: string, input: string) =>
	ev("custom_tool_call_input.done", { output_index: 0, item_id: id, input });
const computerCall = (id: string): Ev => ({
	type: "computer_call",
	id,
	call_id: `call_${id}`,
	actions: [{ type: "screenshot" }],
	pending_safety_checks: [],
});

const readCall = (path: string) => expect.objectContaining({ type: "toolCall", arguments: { path } });
const cutCall = (raw: string) =>
	expect.objectContaining({ type: "toolCall", arguments: { __parseError: expect.any(String), __rawJson: raw } });
const patchCall = (input: string) =>
	expect.objectContaining({ type: "toolCall", customWireName: "apply_patch", arguments: { input } });
const textBlock = (value: string) => expect.objectContaining({ type: "text", text: value });
const thinkingBlock = (value: string) => expect.objectContaining({ type: "thinking", thinking: value });
const signedThinking = (value: string) =>
	expect.objectContaining({ type: "thinking", thinking: value, thinkingSignature: expect.any(String) });

describe("processResponsesStream: terminal events", () => {
	test.each(["arguments.done", "output_item.done", "terminal"])(
		"refuses truncated final JSON via %s",
		async finalizer => {
			const raw = '{"path":"repaired.txt","content":"hello';
			const events = [added(fnCall("fc_1", "", "write"), 0), fnDelta("fc_1", raw)];
			if (finalizer === "arguments.done") {
				events.push(ev("function_call_arguments.done", { output_index: 0, item_id: "fc_1", arguments: raw }));
			}
			if (finalizer !== "terminal") events.push(itemDone(fnCall("fc_1", raw, "write"), 0));
			const { output } = await run([...events, completed()]);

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
		const { output } = await run([
			added(message("msg_1", [], "in_progress"), 0),
			ev("content_part.added", { output_index: 0, item_id: "msg_1", part: text("") }),
			textDelta("msg_1", "Hello, trunc"),
			itemDone(message("msg_1", [text("Hello, trunc")], "incomplete"), 0),
			incomplete("max_output_tokens", {
				id: "resp_incomplete",
				usage: { input_tokens: 7, output_tokens: 9, total_tokens: 16, input_tokens_details: { cached_tokens: 2 } },
			}),
		]);

		expect(output).toMatchObject({
			stopReason: "length",
			responseId: "resp_incomplete",
			usage: { input: 5, cacheRead: 2, output: 9, totalTokens: 16 },
		});
		expect(output.content).toEqual([textBlock("Hello, trunc")]);
	});

	const patch = "*** Begin Patch\n*** End Patch";
	test.each([
		{
			name: "promotes function calls with strict-complete streamed arguments",
			events: [added(fnCall("fc", ""), 0), fnDelta("fc", '{"path":"a.txt"} \n\t')],
			stopReason: "toolUse",
			content: [readCall("a.txt")],
		},
		{
			name: "keeps function calls at length when only output_item.done closes arguments",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				itemDone(fnCall("fc", '{"path":"a.txt"}'), 0),
			],
			stopReason: "length",
			content: [readCall("a.txt")],
		},
		// For a call the output bound cuts, the Responses API sends `function_call_arguments.done`
		// with the cut JSON prefix and then an `incomplete` output item.
		{
			name: "keeps a function call at length when its done arguments are cut and its item is incomplete",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.t'),
				fnArgsDone("fc", '{"path":"a.t'),
				itemDone({ ...fnCall("fc", '{"path":"a.t'), status: "incomplete" }, 0),
			],
			stopReason: "length",
			content: [cutCall('{"path":"a.t')],
		},
		{
			name: "keeps a function call at length when its item is incomplete",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				fnArgsDone("fc", '{"path":"a.txt"}'),
				itemDone({ ...fnCall("fc", '{"path":"a.txt"}'), status: "incomplete" }, 0),
			],
			stopReason: "length",
			content: [readCall("a.txt")],
		},
		{
			name: "keeps a function call at length when its done arguments do not parse",
			events: [added(fnCall("fc"), 0), fnDelta("fc", '{"path":"a.t'), fnArgsDone("fc", '{"path":"a.t')],
			stopReason: "length",
			content: [cutCall('{"path":"a.t')],
		},
		{
			name: "promotes function calls closed by arguments done in a completed item",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				fnArgsDone("fc", '{"path":"a.txt"}'),
				itemDone({ ...fnCall("fc", '{"path":"a.txt"}'), status: "completed" }, 0),
			],
			stopReason: "toolUse",
			content: [readCall("a.txt")],
		},
		{
			name: "promotes function calls whose done arguments are JSON but not an object",
			events: [
				added(fnCall("fc"), 0),
				fnArgsDone("fc", "null"),
				itemDone({ ...fnCall("fc", "null"), status: "completed" }, 0),
			],
			stopReason: "toolUse",
			content: [expect.objectContaining({ type: "toolCall", arguments: null })],
		},
		{
			name: "keeps a function call at length when an empty arguments done is its only close",
			events: [added(fnCall("fc"), 0), fnArgsDone("fc", "")],
			stopReason: "length",
			content: [expect.objectContaining({ type: "toolCall", arguments: {} })],
		},
		{
			name: "promotes function calls whose empty arguments done follows complete deltas",
			events: [added(fnCall("fc"), 0), fnDelta("fc", '{"path":"a.txt"}'), fnArgsDone("fc", "")],
			stopReason: "toolUse",
			content: [readCall("a.txt")],
		},
		{
			name: "promotes custom tool calls closed by input done",
			events: [added(customCall("ct", ""), 0), customDelta("ct", patch), customInputDone("ct", patch)],
			stopReason: "toolUse",
			content: [patchCall(patch)],
		},
		{
			name: "keeps a custom tool call at length when its item is incomplete",
			events: [
				added(customCall("ct", ""), 0),
				customDelta("ct", "*** Begin"),
				customInputDone("ct", "*** Begin"),
				itemDone({ ...customCall("ct", "*** Begin"), status: "incomplete" }, 0),
			],
			stopReason: "length",
			content: [patchCall("*** Begin")],
		},
		{
			name: "keeps a computer call at length when its item is incomplete",
			events: [added(computerCall("cu"), 0), itemDone({ ...computerCall("cu"), status: "incomplete" }, 0)],
			stopReason: "length",
			content: [expect.objectContaining({ type: "toolCall", name: "computer" })],
		},
		{
			name: "keeps custom tools at length when only output_item.done closes input",
			events: [added(customCall("ct", ""), 0), itemDone(customCall("ct", patch), 0)],
			stopReason: "length",
			content: [patchCall(patch)],
		},
		{
			name: "keeps the turn at length when any function call has a JSON prefix",
			events: [
				added(fnCall("fc1"), 0),
				fnDelta("fc1", '{"path":"a.txt"}'),
				added(fnCall("fc2"), 1),
				fnDelta("fc2", '{"path":"b.txt"', 1),
			],
			stopReason: "length",
			content: [
				readCall("a.txt"),
				expect.objectContaining({
					type: "toolCall",
					arguments: { __parseError: expect.any(String), __rawJson: '{"path":"b.txt"' },
				}),
			],
		},
		{
			name: "keeps unfinished custom-tool input at length",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				added(customCall("ct", ""), 1),
				customDelta("ct", "*** Begin Patch", 1),
			],
			stopReason: "length",
			content: [readCall("a.txt"), patchCall("*** Begin Patch")],
		},
	])("max-output incomplete $name", async ({ events, stopReason, content }) => {
		const { output } = await run([...events, incomplete("max_output_tokens")]);
		expect(output.stopReason).toBe(stopReason);
		expect(output.content).toEqual([...content]);
	});

	// A host can skip `output_item.done`; the terminal response's `output` still states each item's status.
	test.each([
		{ status: "incomplete", stopReason: "length" },
		{ status: "completed", stopReason: "toolUse" },
	])(
		"max-output incomplete reads the terminal output's item status by call id: $status",
		async ({ status, stopReason }) => {
			const { output } = await run([
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				fnArgsDone("fc", '{"path":"a.txt"}'),
				incomplete("max_output_tokens", { output: [{ ...fnCall("fc", '{"path":"a.txt"}'), status }] }),
			]);
			expect(output.stopReason).toBe(stopReason);
		},
	);

	// After an empty `.done`, only the call's own `completed` item with arguments that parse finishes the
	// call. The terminal listing never does: it can only mark a call cut.
	const whole = '{"path":"a.txt"}';
	const cut = '{"path":"a.t';
	test.each([
		{
			name: "a statusless item with whole arguments, then a terminal completed listing",
			item: { arguments: whole },
			listed: "completed",
		},
		{
			name: "a statusless item with whole arguments and no terminal listing",
			item: { arguments: whole },
			listed: undefined,
		},
		{
			name: "a statusless item with whole arguments, then a terminal incomplete listing",
			item: { arguments: whole },
			listed: "incomplete",
		},
		{
			name: "an incomplete item, then a terminal completed listing",
			item: { arguments: whole, status: "incomplete" },
			listed: "completed",
		},
		{
			name: "a statusless item with cut arguments, then a terminal completed listing",
			item: { arguments: cut },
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
			listedArguments: cut,
		},
	])(
		"max-output incomplete reads an empty arguments done followed by $name",
		async ({ item, listed, listedArguments }) => {
			const { output } = await run([
				added(fnCall("fc"), 0),
				fnArgsDone("fc", ""),
				...(item ? [itemDone({ ...fnCall("fc"), ...item }, 0)] : []),
				incomplete(
					"max_output_tokens",
					listed ? { output: [{ ...fnCall("fc", listedArguments ?? whole), status: listed }] } : {},
				),
			]);
			expect(output.stopReason).toBe("length");
		},
	);

	// Two items can share a call id. A terminal `output` entry with a call's call id or item id, listed
	// `incomplete` or `in_progress`, marks the call cut; no entry finishes a call or gives it arguments.
	const sharedCall = (id: string | undefined, args = "", callId = "call_shared"): Ev => ({
		...fnCall("fc", args),
		id,
		call_id: callId,
	});
	const listedCut = { ...sharedCall("fc_cut", cut), status: "incomplete" };
	const listedWhole = (id?: string, callId?: string): Ev => ({
		...sharedCall(id, whole, callId),
		status: "completed",
	});
	test.each([
		{
			name: "a completed sibling of the same call id listed after it",
			sibling: "call_shared",
			listing: [listedCut, listedWhole("fc_whole")],
			statuses: ["incomplete", "incomplete"],
		},
		{
			name: "a completed sibling of the same call id listed before it",
			sibling: "call_shared",
			listing: [listedWhole("fc_whole"), listedCut],
			statuses: ["incomplete", "incomplete"],
		},
		{
			name: "a completed sibling of another call id",
			sibling: "call_whole",
			listing: [listedCut, listedWhole("fc_whole", "call_whole")],
			statuses: ["incomplete", "completed"],
		},
		{
			name: "a sibling of the same call id and one completed listing with no item id",
			sibling: "call_shared",
			listing: [listedWhole()],
			statuses: ["incomplete", "completed"],
		},
		{
			name: "no sibling, a completed listing with no item id and one with another item id",
			sibling: undefined,
			listing: [listedWhole(), listedWhole("fc_other")],
			statuses: ["incomplete"],
		},
	])("max-output incomplete keeps a cut call at length with $name", async ({ sibling, listing, statuses }) => {
		const { output } = await run([
			added(sharedCall("fc_cut"), 0),
			fnDelta("fc_cut", cut),
			fnArgsDone("fc_cut", ""),
			...(sibling
				? [
						added(sharedCall("fc_whole", "", sibling), 1),
						fnDelta("fc_whole", whole, 1),
						fnArgsDone("fc_whole", whole, 1),
						itemDone({ ...sharedCall("fc_whole", whole, sibling), status: "completed" }, 1),
					]
				: []),
			incomplete("max_output_tokens", { output: listing }),
		]);
		// The cut call keeps its own arguments. Its sibling is reported cut only when an entry with the
		// sibling's call id is listed incomplete.
		expect(output.stopReason).toBe("length");
		expect(output.content).toEqual([cutCall(cut), ...(sibling ? [readCall("a.txt")] : [])]);
		const encoded = encodeResponse(output, "gpt-test").output as Ev[];
		expect(encoded.map(item => item.status)).toEqual([...statuses]);
	});

	test("max-output incomplete keeps a call closed by an empty arguments done at length though its own listing says completed, beside a sibling of its call id", async () => {
		const { output } = await run([
			added(sharedCall("fc_blank"), 0),
			fnArgsDone("fc_blank", ""),
			added(sharedCall("fc_whole"), 1),
			fnArgsDone("fc_whole", whole, 1),
			itemDone({ ...sharedCall("fc_whole", whole), status: "completed" }, 1),
			incomplete("max_output_tokens", {
				output: [{ ...sharedCall("fc_blank", '{"path":"b.txt"}'), status: "completed" }, listedWhole("fc_whole")],
			}),
		]);
		// The listed arguments never reach the call closed by an empty `.done`.
		expect(output.stopReason).toBe("length");
		expect(output.content).toEqual([expect.objectContaining({ arguments: {} }), readCall("a.txt")]);
	});

	// The listing never finishes a call: with no `.done`, the call's own deltas decide.
	test("max-output incomplete keeps a call with cut deltas and no arguments done at length beside a completed listing", async () => {
		const { output } = await run([
			added(fnCall("fc"), 0),
			fnDelta("fc", cut),
			incomplete("max_output_tokens", { output: [{ ...fnCall("fc", whole), status: "completed" }] }),
		]);
		expect(output.stopReason).toBe("length");
	});

	// A listed entry with the call's call id marks the call cut, whatever item id each carries.
	test("max-output incomplete reads an incomplete listing with an item id for a call streamed with none", async () => {
		const { output } = await run([
			added({ ...fnCall("fc"), id: undefined }, 0),
			fnArgsDone("fc", whole),
			incomplete("max_output_tokens", { output: [{ ...fnCall("fc", whole), status: "incomplete" }] }),
		]);
		expect(output.stopReason).toBe("length");
	});

	// A zero-argument call can end with an empty arguments done and a completed item whose arguments are empty too.
	test.each(["{}", ""])(
		"max-output incomplete promotes a call whose empty arguments done is followed by a completed item with arguments %j",
		async args => {
			const { output } = await run([
				added(fnCall("fc"), 0),
				fnArgsDone("fc", ""),
				itemDone({ ...fnCall("fc", args), status: "completed" }, 0),
				incomplete("max_output_tokens"),
			]);
			expect(output.stopReason).toBe("toolUse");
		},
	);

	test("max-output incomplete ignores a terminal output that is not an array", async () => {
		const { output } = await run([
			added(fnCall("fc"), 0),
			fnArgsDone("fc", '{"path":"a.txt"}'),
			incomplete("max_output_tokens", { output: {} }),
		]);
		expect(output.stopReason).toBe("toolUse");
	});

	test("sends a call that only the terminal output marks cut as incomplete in its item too", async () => {
		const { client, frames } = await throughGateway([
			added(fnCall("done"), 0),
			fnDelta("done", '{"path":"a.txt"}'),
			fnArgsDone("done", '{"path":"a.txt"}'),
			itemDone({ ...fnCall("done", '{"path":"a.txt"}'), status: "completed" }, 0),
			added(fnCall("open"), 1),
			fnDelta("open", "{}", 1),
			fnArgsDone("open", "{}", 1),
			itemDone(fnCall("open", "{}"), 1),
			incomplete("max_output_tokens", {
				output: [
					{ ...fnCall("done", '{"path":"a.txt"}'), status: "completed" },
					{ ...fnCall("open", "{}"), status: "incomplete" },
				],
			}),
		]);

		const statuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => frame.item as Ev)
			.map(item => [item.call_id, item.status]);
		expect(statuses).toEqual([
			["call_done", "completed"],
			["call_open", "incomplete"],
		]);
		expect(client.stopReason).toBe("length");
	});

	test("keeps a cut call incomplete through the Responses gateway encoder", async () => {
		const { upstream, client, frames } = await throughGateway([
			added(fnCall("fc"), 0),
			fnDelta("fc", "{}"),
			fnArgsDone("fc", "{}"),
			itemDone({ ...fnCall("fc", "{}"), status: "incomplete" }, 0),
			incomplete("max_output_tokens"),
		]);

		expect(upstream.stopReason).toBe("length");
		expect(frames.find(frame => frame.type === "response.output_item.done")).toMatchObject({
			item: { call_id: "call_fc", status: "incomplete" },
		});
		expect(client.stopReason).toBe("length");
	});

	test("keeps a finished sibling completed beside a cut call through the Responses gateway encoder", async () => {
		const { upstream, client, frames } = await throughGateway([
			added(fnCall("done"), 0),
			fnDelta("done", '{"path":"a.txt"}'),
			fnArgsDone("done", '{"path":"a.txt"}'),
			itemDone({ ...fnCall("done", '{"path":"a.txt"}'), status: "completed" }, 0),
			added(fnCall("open"), 1),
			fnDelta("open", '{"path":"b.txt"}', 1),
			fnArgsDone("open", '{"path":"b.txt"}', 1),
			incomplete("max_output_tokens", {
				output: [
					{ ...fnCall("done", '{"path":"a.txt"}'), status: "completed" },
					{ ...fnCall("open", '{"path":"b.txt"}'), status: "incomplete" },
				],
			}),
		]);

		expect(upstream.stopReason).toBe("length");
		expect(frames.find(frame => frame.type === "response.incomplete")).toMatchObject({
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
		const chunk = (delta: Ev, finishReason: string | null) => ({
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
			function: { name: "read", arguments: args },
		});
		const body = [
			chunk({ role: "assistant", tool_calls: [toolCall(0, "call_a", '{"path":"a.txt"}')] }, null),
			chunk({ tool_calls: [toolCall(1, "call_b", '{"path":"b.txt"}')] }, null),
			chunk({}, "length"),
			"[DONE]",
		]
			.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
			.join("");
		const fetchImpl = Object.assign(
			async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			{ preconnect: fetch.preconnect },
		);
		const completionsModel = buildModel({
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
			completionsModel,
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{ apiKey: "test-key", fetch: fetchImpl },
		);

		const { client, frames } = await decodeAsGatewayClient(
			await new Response(encodeStream(upstream, "gpt-test")).text(),
		);

		expect((await upstream.result()).stopReason).toBe("length");
		expect(client.stopReason).toBe("length");
		const statuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => frame.item as Ev)
			.map(item => [item.call_id, item.status]);
		expect(statuses).toEqual([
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
		// No item and no terminal `output` says the open call was cut: only its unfinished arguments do.
		const { client, frames } = await throughGateway([
			added(fnCall("done"), 0),
			fnDelta("done", '{"path":"a.txt"}'),
			fnArgsDone("done", '{"path":"a.txt"}'),
			itemDone({ ...fnCall("done", '{"path":"a.txt"}'), status: "completed" }, 0),
			added(fnCall("open"), 1),
			fnDelta("open", '{"path":"b.t', 1),
			fnArgsDone("open", '{"path":"b.t', 1),
			incomplete("max_output_tokens"),
		]);

		const statuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => frame.item as Ev)
			.map(item => [item.call_id, item.status]);
		expect(statuses).toEqual([
			["call_done", "completed"],
			["call_open", "incomplete"],
		]);
		expect(client.stopReason).toBe("length");
	});

	test("sends a computer call that only the terminal output marks cut as incomplete in its item too", async () => {
		const { client, frames } = await throughGateway([
			added(computerCall("cu"), 0),
			itemDone({ ...computerCall("cu"), status: "completed" }, 0),
			incomplete("max_output_tokens", { output: [{ ...computerCall("cu"), status: "incomplete" }] }),
		]);

		expect(frames.find(frame => frame.type === "response.output_item.done")).toMatchObject({
			item: { call_id: "call_cu", status: "incomplete" },
		});
		expect(client.stopReason).toBe("length");
	});

	test("sends each call's status in a non-streaming Responses gateway body", async () => {
		const { output: cut } = await run([
			added(fnCall("done"), 0),
			fnArgsDone("done", '{"path":"a.txt"}'),
			itemDone({ ...fnCall("done", '{"path":"a.txt"}'), status: "completed" }, 0),
			added(fnCall("open"), 1),
			fnDelta("open", '{"path":"b.t', 1),
			incomplete("max_output_tokens"),
		]);
		const { output: unmarked } = await run([
			added(fnCall("done"), 0),
			fnArgsDone("done", '{"path":"a.txt"}'),
			itemDone({ ...fnCall("done", '{"path":"a.txt"}'), status: "completed" }, 0),
			added(customCall("ct", ""), 1),
			itemDone({ ...customCall("ct", "*** Begin"), status: "completed" }, 1),
			added(computerCall("cu"), 2),
			itemDone({ ...computerCall("cu"), status: "completed" }, 2),
			completed(),
		]);

		expect((encodeResponse(cut, "gpt-test").output as Ev[]).map(item => [item.call_id, item.status])).toEqual([
			["call_done", "completed"],
			["call_open", "incomplete"],
		]);
		// A `length` turn that marks no call cut (as Chat Completions sends it) sends every kind of call
		// `incomplete`.
		expect(unmarked.stopReason).toBe("toolUse");
		unmarked.stopReason = "length";
		expect((encodeResponse(unmarked, "gpt-test").output as Ev[]).map(item => [item.call_id, item.status])).toEqual([
			["call_done", "incomplete"],
			["call_ct", "incomplete"],
			["call_cu", "incomplete"],
		]);
	});

	test.each([
		{ name: "absent terminal content preserves streamed text", deltas: ["Hello", " world"], expected: "Hello world" },
		{
			name: "empty terminal content preserves streamed text",
			deltas: ["Hello", " world"],
			terminal: [],
			expected: "Hello world",
		},
		{
			name: "identical terminal text is not appended to streamed text",
			deltas: ["Same text"],
			terminal: [text("Same text")],
			expected: "Same text",
		},
		{ name: "terminal text replaces streamed text", deltas: ["draft"], terminal: [text("final")], expected: "final" },
		{
			name: "explicit empty terminal text clears streamed text",
			deltas: ["draft"],
			terminal: [text("")],
			expected: "",
		},
		{
			name: "terminal refusal replaces streamed text",
			deltas: ["draft"],
			terminal: [{ type: "refusal", refusal: "I cannot help with that." }],
			expected: "I cannot help with that.",
		},
	])("finalizes message text when $name", async ({ deltas, terminal, expected }) => {
		const { output, emitted } = await run([
			added(message("msg_1", [], "in_progress"), 0),
			...deltas.map(delta => textDelta("msg_1", delta)),
			itemDone(message("msg_1", terminal), 0),
			completed(),
		]);
		expect(output.content).toEqual([textBlock(expected)]);
		expect(emitted.find(e => e.type === "text_end")?.content).toBe(expected);
	});

	test("keeps separate message output items from concatenating", async () => {
		const { output, emitted } = await run([
			...["First", "Second"].flatMap((value, i) => [
				added(message(`msg_${i}`, [], "in_progress"), i),
				textDelta(`msg_${i}`, value, i),
				itemDone(message(`msg_${i}`, []), i),
			]),
			completed(),
		]);
		expect(output.content).toEqual([textBlock("First"), textBlock("Second")]);
		expect(emitted.filter(e => e.type === "text_end").map(e => [e.contentIndex, e.content])).toEqual([
			[0, "First"],
			[1, "Second"],
		]);
	});

	test.each(["*** Begin Patch", undefined])(
		"persists completed custom tool input when terminal input is %j",
		async input => {
			const streamed = "*** Begin Patch";
			const { output, emitted } = await run([
				added(customCall("ctc_1", ""), 0),
				customDelta("ctc_1", streamed),
				customInputDone("ctc_1", streamed),
				itemDone(customCall("ctc_1", input), 0),
			]);
			expect(output.content).toEqual([patchCall(streamed)]);
			const end = emitted.find(e => e.type === "toolcall_end") as { toolCall: { arguments: unknown } } | undefined;
			expect(end?.toolCall.arguments).toEqual({ input: streamed });
		},
	);

	// Codex-lineage `end_turn: false` -> non-terminal stop the agent loop can act on;
	// platform responses carry no end_turn field -> no pause marker.
	test.each([
		{ extra: { end_turn: false }, stopDetails: { type: "pause_turn" } },
		{ extra: {}, stopDetails: undefined },
	])("maps response.completed %j to stopDetails", async ({ extra, stopDetails }) => {
		const { output } = await run([
			added(message("msg_1", [], "in_progress"), 0),
			itemDone({ ...message("msg_1", [text("Scanning the repo first.")]), phase: "commentary" }, 0),
			completed(extra),
		]);
		expect(output.stopReason).toBe("stop");
		expect(output.stopDetails).toEqual(stopDetails);
	});

	const webSearch = (fields: Ev = {}): Ev => ({
		type: "web_search_call",
		id: "ws_1",
		action: { type: "search" },
		...fields,
	});
	test.each([
		{
			name: "pauses a completed hosted web search with no visible output",
			events: [itemDone(webSearch({ status: "completed" }), 1)],
			stopDetails: { type: "pause_turn" },
		},
		{
			name: "pauses a status-less hosted web search with no visible output",
			events: [itemDone(webSearch(), 1)],
			stopDetails: { type: "pause_turn" },
		},
		{
			name: "finishes a hosted web search when the response includes visible output",
			events: [
				itemDone(webSearch({ status: "completed" }), 0),
				itemDone(message("msg_search", [text("Search complete")]), 1),
			],
			stopDetails: undefined,
		},
	])("$name", async ({ events, stopDetails }) => {
		const { output } = await run([...events, completed()]);
		expect(output.stopReason).toBe("stop");
		expect(output.stopDetails).toEqual(stopDetails);
	});
});

// A turn the output bound cut (`max_output_tokens`) ends toolUse only when (U) no event can have reached
// the wrong call, (F) each call's own stream events prove it finished, and (D) nothing marks it cut. The
// terminal listing can only mark a call cut: it never finishes a call or gives it arguments.
describe("processResponsesStream: the max-output cut decision", () => {
	type Key = { index?: number; id?: string };
	const first = '{"path":"a.txt"}';
	const second = '{"path":"b.txt"}';
	const cutSecond = '{"path":"b.t';
	const call = (callId: string, id?: string): Ev => ({ ...fnCall("fc"), id, call_id: callId });
	const keyOf = ({ index, id }: Key): Ev => ({
		...(index === undefined ? {} : { output_index: index }),
		...(id === undefined ? {} : { item_id: id }),
	});
	const delta = (key: Key, value: string) => ev("function_call_arguments.delta", { ...keyOf(key), delta: value });
	const argsDone = (key: Key, args: string) => ev("function_call_arguments.done", { ...keyOf(key), arguments: args });
	const listed = (item: Ev, args: string, status?: string): Ev => ({
		...item,
		arguments: args,
		...(status === undefined ? {} : { status }),
	});
	const cutAt = (output?: Ev[]) => incomplete("max_output_tokens", output ? { output } : {});
	/** A call at `index` that its own deltas and non-blank `.done` finish. */
	const finishedAt = (item: Ev, index: number, args = first) => [
		added(item, index),
		delta({ index, id: item.id as string | undefined }, args),
		argsDone({ index, id: item.id as string | undefined }, args),
	];
	/** A call at `index` cut inside its arguments and closed by an empty `.done`. */
	const cutCallAt = (item: Ev, index: number) => [
		added(item, index),
		delta({ index, id: item.id as string | undefined }, cutSecond),
		argsDone({ index, id: item.id as string | undefined }, ""),
	];
	const a = call("call_a", "fc_a");
	const b = call("call_b", "fc_b");
	const same = call("call_shared", "fc_same");
	/** Two calls sharing call id and item id at output indexes 0 and 1: the first cut, the second whole. */
	const sharedPair = [...cutCallAt(same, 0), ...finishedAt(same, 1, second)];

	test.each<Case>([
		[
			"two calls share an item id and send no output index, so the first call's .done reaches the second (R2)",
			[
				added(call("call_a", "fc_dup")),
				delta({ id: "fc_dup" }, first),
				added(call("call_b", "fc_dup")),
				argsDone({ id: "fc_dup" }, first),
				delta({ id: "fc_dup" }, cutSecond),
				cutAt(),
			],
		],
		[
			"two open calls share an output index, so the first call's .done reaches the second",
			[
				added(a, 0),
				delta({ index: 0 }, first),
				added(b, 0),
				argsDone({ index: 0 }, first),
				delta({ index: 0 }, cutSecond),
				cutAt(),
			],
		],
		[
			"events that name no call, so the second call's .done reaches the first",
			[
				added(call("call_a")),
				added(call("call_b")),
				delta({}, cutSecond),
				delta({}, first),
				argsDone({}, first),
				cutAt(),
			],
		],
		[
			"two calls that share a call id under distinct item ids, both finished",
			[
				...finishedAt(call("call_shared", "fc_1"), 0),
				...finishedAt(call("call_shared", "fc_2"), 1, second),
				cutAt(),
			],
		],
		[
			"two calls that share an item id under distinct call ids, both finished",
			[...finishedAt(call("call_a", "fc_dup"), 0), ...finishedAt(call("call_b", "fc_dup"), 1, second), cutAt()],
		],
		[
			"two calls that share call id and item id, the cut one not listed",
			[
				...sharedPair,
				itemDone({ ...listed(same, second), status: "completed" }, 1),
				cutAt([listed(same, second, "completed")]),
			],
		],
		[
			"two calls that share call id and item id, the cut one listed in_progress",
			[
				...sharedPair,
				itemDone({ ...listed(same, second), status: "completed" }, 1),
				cutAt([listed(same, second, "completed"), listed(same, cutSecond, "in_progress")]),
			],
		],
		[
			"two calls that share call id and item id, the whole one never closing its item",
			[...sharedPair, cutAt([listed(same, second, "completed")])],
		],
		[
			"a cut call whose item id two entries share, listed completed and in_progress",
			[...cutCallAt(a, 0), cutAt([listed(a, second, "completed"), listed(a, cutSecond, "in_progress")])],
		],
		[
			"a cut call whose item id two entries share, both listed completed",
			[...cutCallAt(a, 0), cutAt([listed(a, second, "completed"), listed(a, cutSecond, "completed")])],
		],
		["a finished call listed in_progress", [...finishedAt(a, 0), cutAt([listed(a, first, "in_progress")])]],
		[
			"a call closed by a gateway's .done {} that the listing marks incomplete under a fresh item id",
			[
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, "{}"),
				cutAt([listed(call("call_a", "fc_listed"), "{}", "incomplete")]),
			],
		],
		[
			"a finished call that an entry with its item id and another call id lists incomplete",
			[...finishedAt(a, 0), cutAt([listed(call("call_other", "fc_a"), first, "incomplete")])],
		],
		[
			"a delta that names no call and reaches the only open call before its sibling opens",
			[
				added(a, 0),
				delta({}, second),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone({ ...listed(a, ""), status: "completed" }, 0),
				...finishedAt(b, 1, second),
				itemDone({ ...listed(b, second), status: "completed" }, 1),
				cutAt(),
			],
		],
		[
			"a call whose item id is fc_ and another call's call id, so its .done reaches that call by the alias",
			[
				added(call("call_x", "fc_a")),
				delta({ id: "fc_a" }, first),
				added(call("call_y", "fc_call_x")),
				delta({ id: "call_y" }, second),
				argsDone({ id: "fc_call_x" }, second),
				cutAt(),
			],
		],
		[
			"a computer call with no action",
			[
				added({ ...computerCall("cu"), actions: [] }, 0),
				itemDone({ ...computerCall("cu"), actions: [], status: "completed" }, 0),
				cutAt(),
			],
		],
	])("max-output incomplete ends at length: %s", async (_name, events) => {
		const { output } = await run(events);
		expect(output.stopReason).toBe("length");
	});

	const other = '{"path":"c.txt"}';
	const wrong = '{"path":"WRONG"}';
	const inputDelta = (key: Key, value: string) => ev("custom_tool_call_input.delta", { ...keyOf(key), delta: value });
	const inputDone = (key: Key, input: string) => ev("custom_tool_call_input.done", { ...keyOf(key), input });
	const customA = customCall("ct_a", "");
	const customB = customCall("ct_b", "");
	/** Custom call B at output index 1, finished by its own input and `input.done`. */
	const customFinishedB = [
		added(customB, 1),
		inputDelta({ index: 1, id: "ct_b" }, "patch b"),
		inputDone({ index: 1, id: "ct_b" }, "patch b"),
	];
	// Each event or item below reaches a call by one key while it names another call by another key. Before
	// the identity check the call ran with arguments that were not its own (the first five shapes did so on
	// main too); now any such disagreement keeps the turn at length.
	test.each<Case>([
		[
			"a call's empty .done, then a completed item at its output index that names another call",
			[
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone({ ...listed(b, second), status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"a .done at the cut call's output index whose item id names the other call",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, cutSecond),
				...finishedAt(b, 1, second),
				argsDone({ index: 0, id: "fc_b" }, second),
				cutAt(),
			],
		],
		[
			"a completed item at the cut call's output index that names the other call",
			[
				...cutCallAt(a, 0),
				...finishedAt(b, 1, second),
				itemDone({ ...listed(b, second), status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"a completed item at the cut call's output index with another item id and call id",
			[
				...cutCallAt(a, 0),
				itemDone({ ...listed(call("call_wrong", "fc_wrong"), wrong), status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"a completed item with the cut call's item id and another call id",
			[
				...cutCallAt(a, 0),
				itemDone({ ...listed(call("call_wrong", "fc_a"), wrong), status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"a call's own .done, then an item at its output index that names another call",
			[...finishedAt(a, 0), itemDone({ ...listed(b, second), status: "completed" }, 0), cutAt()],
		],
		[
			"a call's own .done, then a statusless item at its output index that names another call",
			[...finishedAt(a, 0), itemDone(listed(b, second), 0), cutAt()],
		],
		[
			"a call's own .done, then an item with no id and another call id at its output index",
			[...finishedAt(a, 0), itemDone({ ...listed(call("call_b"), second), status: "completed" }, 0), cutAt()],
		],
		[
			"two finished calls, then an item with the first's item id and the second's call id",
			[
				...finishedAt(a, 0),
				...finishedAt(b, 1, second),
				itemDone({ ...listed(call("call_b", "fc_a"), other), status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"a delta at a call's output index whose item id names the other call",
			[added(a, 0), ...finishedAt(b, 1, second), delta({ index: 0, id: "fc_b" }, first), cutAt()],
		],
		[
			"a delta with a call's item id and an output index the call did not open at",
			[added(a, 0), delta({ index: 7, id: "fc_a" }, first), cutAt()],
		],
		[
			"a custom-call input delta at a call's output index whose item id names the other call",
			[
				added(customA, 0),
				...customFinishedB,
				inputDelta({ index: 0, id: "ct_b" }, "patch b"),
				inputDone({ index: 0, id: "ct_a" }, ""),
				itemDone({ ...customA, status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"a custom-call input.done at a call's output index whose item id names the other call",
			[added(customA, 0), ...customFinishedB, inputDone({ index: 0, id: "ct_b" }, "patch b"), cutAt()],
		],
		[
			"a finished call that a completed entry lists under its call id and another item id",
			[...finishedAt(a, 0), cutAt([listed(call("call_a", "fc_other"), first, "completed")])],
		],
		[
			"a finished call that a completed entry lists under its item id and another call id",
			[...finishedAt(a, 0), cutAt([listed(call("call_other", "fc_a"), first, "completed")])],
		],
	])("max-output incomplete ends at length when an event names another call: %s", async (_name, events) => {
		const { output } = await run(events);
		expect(output.stopReason).toBe("length");
	});

	// Each event or item below names a key that another call owns (its item id, call id, fc_ call id or output
	// index) while the call it reaches opened without that key, or repeats a closed call's item. Before, a call
	// ran with another call's arguments, or a closed computer call ran twice; now each key has one owning call,
	// and an event that names a key another call owns keeps the turn at length.
	const completedFn = (item: Ev, args: string): Ev => ({ ...listed(item, args), status: "completed" });
	test.each<Case>([
		[
			"a completed item at the output index of a call added with no item id carries another call's item id",
			[
				added(call("call_1"), 0),
				delta({ index: 0 }, cutSecond),
				argsDone({ index: 0 }, ""),
				...finishedAt(call("call_2", "fc_2"), 1, second),
				itemDone(completedFn(call("call_2", "fc_2"), second), 1),
				itemDone({ ...completedFn(call("call_2", "fc_2"), second), call_id: undefined }, 0),
				cutAt(),
			],
		],
		[
			"a .done with the item id of a call added with no output index carries a closed call's output index",
			[
				added(call("call_1", "fc_1")),
				delta({ id: "fc_1" }, cutSecond),
				...finishedAt(call("call_2", "fc_2"), 1, second),
				itemDone(completedFn(call("call_2", "fc_2"), second), 1),
				argsDone({ index: 1, id: "fc_1" }, second),
				cutAt(),
			],
		],
		[
			"a .done at the output index of a call added with no item id and no call id carries another call's item id",
			[
				added(call(""), 0),
				delta({ index: 0 }, cutSecond),
				...finishedAt(call("call_2", "fc_2"), 1, second),
				argsDone({ index: 0, id: "fc_2" }, second),
				cutAt(),
			],
		],
		[
			"a closed computer call's item comes again with another action",
			[
				added({ ...computerCall("cu_1"), actions: [], status: "in_progress" }, 0),
				itemDone({ ...computerCall("cu_1"), status: "completed" }, 0),
				itemDone({ ...computerCall("cu_1"), actions: [{ type: "wait" }], status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"a completed item at the output index of a call added with no item id carries the call's call id and another call's item id",
			[
				added(call("call_a"), 0),
				added(b, 1),
				argsDone({ id: "call_a" }, ""),
				itemDone(completedFn(call("call_a", "fc_b"), wrong), 0),
				argsDone({ index: 1, id: "fc_b" }, second),
				cutAt(),
			],
		],
		[
			"that item after the other call's own item closed it",
			[
				added(call("call_a"), 0),
				added(b, 1),
				argsDone({ id: "call_a" }, ""),
				argsDone({ index: 1, id: "fc_b" }, second),
				itemDone(completedFn(b, second), 1),
				itemDone(completedFn(call("call_a", "fc_b"), wrong), 0),
				cutAt(),
			],
		],
		[
			"that item while the other call is cut",
			[
				added(call("call_a"), 0),
				added(b, 1),
				argsDone({ id: "call_a" }, ""),
				itemDone(completedFn(call("call_a", "fc_b"), wrong), 0),
				delta({ index: 1, id: "fc_b" }, cutSecond),
				argsDone({ index: 1, id: "fc_b" }, ""),
				cutAt(),
			],
		],
		[
			"a second computer call's item at a closed computer call's output index",
			[
				added({ ...computerCall("cu_1"), actions: [], status: "in_progress" }, 0),
				itemDone({ ...computerCall("cu_1"), status: "completed" }, 0),
				itemDone({ ...computerCall("cu_2"), actions: [{ type: "wait" }], status: "completed" }, 0),
				cutAt(),
			],
		],
		[
			"two finished calls, one with fc_ and the other's call id as its item id",
			[...finishedAt(call("x", "fc_a"), 0), ...finishedAt(call("y", "fc_x"), 1, second), cutAt()],
		],
		[
			"a call's events at its output index carry an item id that is no call's key and not the call's own",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_wrong" }, first),
				argsDone({ index: 0, id: "fc_wrong" }, first),
				cutAt(),
			],
		],
		[
			"a delta at the output index of a call its own statusless item closed, whose deltas it would complete",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, cutSecond),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone(listed(a, cutSecond), 0),
				delta({ index: 0 }, first),
				cutAt(),
			],
		],
	])("max-output incomplete ends at length when an event names a key another call owns: %s", async (_name, events) => {
		const { output } = await run(events);
		expect(output.stopReason).toBe("length");
	});

	// Each control fails when U or D reaches too far, or when F stops reading the call's own evidence.
	test.each<[string, Ev[], string[]]>([
		["a finished call, no listing", [...finishedAt(a, 0), cutAt()], [first]],
		["a finished call, an empty listing", [...finishedAt(a, 0), cutAt([])], [first]],
		["a finished call listed completed", [...finishedAt(a, 0), cutAt([listed(a, first, "completed")])], [first]],
		["a finished call listed with no status", [...finishedAt(a, 0), cutAt([listed(a, first)])], [first]],
		[
			"a finished call beside an incomplete entry that shares no id with it",
			[
				...finishedAt(a, 0),
				cutAt([listed(a, first, "completed"), listed(call("call_z", "fc_z"), cutSecond, "incomplete")]),
			],
			[first],
		],
		[
			"a finished call listed completed with other arguments, which it does not take",
			[...finishedAt(a, 0), cutAt([listed(a, second, "completed")])],
			[first],
		],
		[
			"an empty .done after complete deltas",
			[added(a, 0), delta({ index: 0, id: "fc_a" }, first), argsDone({ index: 0, id: "fc_a" }, ""), cutAt()],
			[first],
		],
		[
			"an empty .done, then the call's own completed item",
			[
				added(a, 0),
				argsDone({ index: 0, id: "fc_a" }, ""),
				itemDone({ ...listed(a, first), status: "completed" }, 0),
				cutAt(),
			],
			[first],
		],
		["strict-complete deltas and no .done", [added(a, 0), delta({ index: 0, id: "fc_a" }, first), cutAt()], [first]],
		[
			"two finished calls with distinct ids",
			[...finishedAt(a, 0), ...finishedAt(b, 1, second), cutAt()],
			[first, second],
		],
		[
			"two finished calls whose item ids are their call id and fc_ with their call id",
			[...finishedAt(call("call_x", "call_x"), 0), ...finishedAt(call("call_y", "fc_call_y"), 1, second), cutAt()],
			[first, second],
		],
		[
			"two finished calls with no item id, told apart by output index",
			[...finishedAt(call("call_a"), 0), ...finishedAt(call("call_b"), 1, second), cutAt()],
			[first, second],
		],
		[
			"one finished call whose events name no call",
			[added(call("call_a")), delta({}, first), argsDone({}, first), cutAt()],
			[first],
		],
		[
			"a call that its own completed item finishes, its events naming it by call id and fc_ call id",
			[
				added(a, 0),
				delta({ index: 0, id: "call_a" }, cutSecond),
				argsDone({ index: 0, id: "fc_call_a" }, ""),
				itemDone({ ...listed(a, first), status: "completed" }, 0),
				cutAt([listed(a, first, "completed")]),
			],
			[first],
		],
		[
			"a call whose own .done and own completed item disagree: the .done's arguments win",
			[...finishedAt(a, 0), itemDone({ ...listed(a, second), status: "completed" }, 0), cutAt()],
			[first],
		],
		[
			"one call added with no item id, then its own completed item with an item id no other call has",
			[
				added(call("call_a"), 0),
				argsDone({ id: "call_a" }, ""),
				itemDone({ ...listed(call("call_a", "fc_new"), second), status: "completed" }, 0),
				cutAt(),
			],
			[second],
		],
		[
			"a call added with no output index whose own events carry one, beside a call at the next index",
			[
				added(a),
				delta({ index: 0, id: "fc_a" }, first),
				argsDone({ index: 0, id: "fc_a" }, first),
				...finishedAt(b, 1, second),
				cutAt(),
			],
			[first, second],
		],
		[
			"a call added with no item id and no call id whose own events carry an item id no other call has",
			[
				added(call(""), 0),
				delta({ index: 0, id: "fc_late" }, first),
				argsDone({ index: 0, id: "fc_late" }, first),
				...finishedAt(b, 1, second),
				cutAt(),
			],
			[first, second],
		],
	])("max-output incomplete ends at toolUse: %s", async (_name, events, args) => {
		const { output } = await run(events);
		expect(output.stopReason).toBe("toolUse");
		expect(output.content.flatMap(block => (block.type === "toolCall" ? [block.arguments] : []))).toEqual(
			args.map(value => JSON.parse(value)),
		);
	});

	// Keys that disagree leave the call they belong to unknown, so no call of the turn runs, whatever its
	// status: ids that name two calls, ids that name one call at another open call's output index, or ids that
	// name no call at the index of a call that owns an id (the call's own event under ids the host changed, or
	// a call the host never added). With ids that win over the output index and no check, L3 and L4 ran the
	// call with `{}`, L2 and L5 ran it twice and D4 ran a call with a `.done` whose keys name two calls; main
	// ran the cross-call rows with another call's arguments.
	test.each<[string, Ev[]]>([
		[
			"L2: a call added with an item id and no call id, closed by an item with another item id and a call id",
			[
				added(call("", "fc_a"), 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(completedFn(call("call_a", "fc_DRIFT"), first), 0),
				completed(),
			],
		],
		[
			"L3: the only arguments come in a .done whose item id differs from the added one",
			[added(a, 0), argsDone({ index: 0, id: "fc_DRIFT" }, first), itemDone(completedFn(a, ""), 0), completed()],
		],
		[
			"L4: the only arguments come in deltas whose item id differs from the added one",
			[added(a, 0), delta({ index: 0, id: "fc_DRIFT" }, first), itemDone(completedFn(a, ""), 0), completed()],
		],
		[
			"L5: both ids of a call's item differ from the added ones",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(completedFn(call("call_DRIFT", "fc_DRIFT"), first), 0),
				completed(),
			],
		],
		[
			"D4: a .done with the other call's item id at one call's output index, then each call's own item",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				added(b, 1),
				argsDone({ index: 0, id: "fc_b" }, wrong),
				itemDone(completedFn(a, first), 0),
				itemDone(completedFn(b, second), 1),
				completed(),
			],
		],
		[
			"an item at one call's output index with the other call's ids, then the other call's own item",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(completedFn(b, second), 0),
				itemDone(completedFn(b, second), 1),
				completed(),
			],
		],
		[
			"an item at a call's output index with an item id and call id no call has",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(completedFn(call("call_z", "fc_z"), wrong), 0),
				completed(),
			],
		],
		[
			"a .done with the other call's item id at one call's output index",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				added(b, 1),
				argsDone({ index: 0, id: "fc_b" }, second),
				completed(),
			],
		],
		[
			"an item with the call id of one call and the item id of the other",
			[
				added(call("call_a"), 0),
				delta({ index: 0, id: "call_a" }, first),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(completedFn(call("call_a", "fc_b"), wrong), 0),
				itemDone(completedFn(b, second), 1),
				completed(),
			],
		],
		[
			"a .done at a call's output index with an item id no call has",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				argsDone({ index: 0, id: "fc_zzz" }, second),
				completed(),
			],
		],
		[
			"an item at one call's output index with the other call's ids, then the first call's delta by output index",
			[
				added(a, 0),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(completedFn(b, second), 0),
				delta({ index: 0 }, first),
				completed(),
			],
		],
		[
			"an item with the call id of one call and the item id of the other, with no output index",
			[
				added(call("call_a"), 0),
				delta({ index: 0, id: "call_a" }, first),
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(completedFn(call("call_a", "fc_b"), wrong)),
				itemDone(completedFn(b, second), 1),
				completed(),
			],
		],
	])("ends a completed turn at length when its keys disagree: %s", async (_name, events) => {
		const { output } = await run(events);
		expect(output.stopReason).toBe("length");
	});

	test("binds an event or item whose ids name no call at a call's output index to no call", async () => {
		// L3: the drifted `.done` leaves the call with its own item's (empty) arguments.
		const { output: drifted } = await run([
			added(a, 0),
			argsDone({ index: 0, id: "fc_DRIFT" }, first),
			itemDone(completedFn(a, ""), 0),
			completed(),
		]);
		expect(drifted.stopReason).toBe("length");
		expect(drifted.content.flatMap(block => (block.type === "toolCall" ? [block.arguments] : []))).toEqual([{}]);
		// L5: the item with both ids drifted starts no second call.
		const { output: stray } = await run([
			added(a, 0),
			delta({ index: 0, id: "fc_a" }, first),
			itemDone(completedFn(call("call_DRIFT", "fc_DRIFT"), first), 0),
			completed(),
		]);
		expect(stray.stopReason).toBe("length");
		expect(stray.content.filter(block => block.type === "toolCall")).toHaveLength(1);
	});

	// On any turn, an output item or an argument event binds only to the call its own ids name (an item's
	// `id` and `call_id`, an event's `item_id`), ids that name a closed call bind to none, and a call's own
	// completed item wins over a .done that named no item while two calls were open. Before, the reverse-order
	// row ran each call with the other call's arguments and the computer-call row ran a closed call twice.
	test.each<[string, Ev[], string[]]>([
		[
			"control: the drift rows' call with ids that match from added to item",
			[...finishedAt(a, 0), itemDone(completedFn(a, first), 0), completed()],
			[first],
		],
		[
			"control: a call's own keyed .done wins over its own completed item",
			[...finishedAt(a, 0), itemDone(completedFn(a, second), 0), completed()],
			[first],
		],
		[
			"L1: a call's item with another item id and its own call id",
			[
				added(a, 0),
				delta({ index: 0, id: "fc_a" }, first),
				itemDone(completedFn(call("call_a", "fc_signed"), first), 0),
				completed(),
			],
			[first],
		],
		[
			"two .done events that name no item, in reverse order, then each call's own item",
			[
				added(a, 0),
				added(b, 1),
				argsDone({}, second),
				argsDone({}, first),
				itemDone(completedFn(a, first), 0),
				itemDone(completedFn(b, second), 1),
				completed(),
			],
			[first, second],
		],
		[
			"a closed computer call's item comes again: the call runs once",
			[
				added({ ...computerCall("cu_1"), actions: [], status: "in_progress" }, 0),
				itemDone({ ...computerCall("cu_1"), status: "completed" }, 0),
				itemDone({ ...computerCall("cu_1"), actions: [{ type: "wait" }], status: "completed" }, 0),
				completed(),
			],
			["{}"],
		],
		[
			"a call added with neither id and closed by its own item, then an item with a new call id at its output index",
			[
				added(call(""), 0),
				delta({ index: 0 }, first),
				itemDone(completedFn(call(""), first), 0),
				itemDone(completedFn(call("call_new"), second), 0),
				completed(),
			],
			[first, second],
		],
		[
			"a delta at a closed call's output index reaches no call",
			[
				added(b, 1),
				delta({ index: 1, id: "fc_b" }, second),
				itemDone(completedFn(b, second), 1),
				delta({ index: 1 }, wrong),
				completed(),
			],
			[second],
		],
		[
			"control: two calls whose events and items each name their own call",
			[
				...finishedAt(a, 0),
				...finishedAt(b, 1, second),
				itemDone(completedFn(a, first), 0),
				itemDone(completedFn(b, second), 1),
				completed(),
			],
			[first, second],
		],
		[
			"control: one call's .done that names no item still wins over its own item",
			[added(a, 0), argsDone({}, first), itemDone(completedFn(a, second), 0), completed()],
			[first],
		],
		[
			"control: one call added with no item id, then its own item with an item id no other call has",
			[
				added(call("call_a"), 0),
				delta({ index: 0, id: "call_a" }, cutSecond),
				itemDone(completedFn(call("call_a", "fc_new"), second), 0),
				completed(),
			],
			[second],
		],
		[
			"control: a call added with neither id, then its own item at its output index with ids",
			[
				added(call(""), 0),
				delta({ index: 0 }, cutSecond),
				itemDone(completedFn(call("call_new", "fc_new"), second), 0),
				completed(),
			],
			[second],
		],
	])("runs each call with its own arguments in a completed response: %s", async (_name, events, args) => {
		const { output } = await run(events);
		expect(output.stopReason).toBe("toolUse");
		expect(output.content.flatMap(block => (block.type === "toolCall" ? [block.arguments] : []))).toEqual(
			args.map(value => JSON.parse(value)),
		);
	});

	test("sends every call of a turn kept at length for shared identity as incomplete through the Responses gateway encoder", async () => {
		const { upstream, client, frames } = await throughGateway([
			...finishedAt(call("call_shared", "fc_1"), 0),
			...finishedAt(call("call_shared", "fc_2"), 1, second),
			cutAt(),
		]);
		// No call is cut, so the encoder sends every call of the `length` turn incomplete.
		expect(upstream.stopReason).toBe("length");
		expect(client.stopReason).toBe("length");
		const itemStatuses = frames
			.filter(frame => frame.type === "response.output_item.done")
			.map(frame => (frame.item as Ev).status);
		expect(itemStatuses).toEqual(["incomplete", "incomplete"]);
	});
});

describe("processResponsesStream: reasoning summary recovery", () => {
	test("streams summary deltas when the provider omits summary_part.added", async () => {
		const summary = { output_index: 0, item_id: "rs_ollama", summary_index: 0 };
		const { output, emitted } = await run([
			added(reasoning("rs_ollama"), 0),
			ev("reasoning_summary_text.delta", { ...summary, delta: "Let's " }),
			ev("reasoning_summary_text.done", { ...summary, text: "Let's check" }),
			itemDone(reasoning("rs_ollama"), 0),
			completed(),
		]);
		expect(output.content).toEqual([thinkingBlock("Let's check")]);
		expect(deltasOf(emitted, "thinking_delta")).toEqual(["Let's ", "check"]);
		expect(emitted.find(e => e.type === "thinking_end")?.content).toBe("Let's check");
	});

	test.each([
		{
			name: "payloadless summary parts and omitted indices across active sections",
			frames: [
				ev("reasoning_summary_part.added"),
				ev("reasoning_summary_text.delta"),
				ev("reasoning_summary_text.done"),
				ev("reasoning_summary_text.done", { text: "First" }),
				ev("reasoning_summary_part.done"),
				ev("reasoning_summary_part.added", { part: { type: "summary_text" } }),
			],
		},
		{
			// The proxy omits both summary_part.added and summary_index for the
			// next section; the indexless delta/done must open a fresh part.
			name: "a new section after an omitted index on a closed part",
			frames: [ev("reasoning_summary_text.done", { text: "First" }), ev("reasoning_summary_part.done")],
		},
	])("recovers $name", async ({ frames }) => {
		const { output, emitted } = await run([
			added(reasoning("rs_proxy")),
			...frames,
			ev("reasoning_summary_text.delta", { delta: "Sec" }),
			ev("reasoning_summary_text.done", { text: "Second" }),
			itemDone(reasoning("rs_proxy")),
			completed(),
		]);
		expect(deltasOf(emitted, "thinking_delta")).toEqual(["First", "\n\n", "Sec", "ond"]);
		expect(output.content).toEqual([thinkingBlock("First\n\nSecond")]);
	});

	test("routes reasoning finalization by output_index when item ids are absent", async () => {
		const { output } = await run([
			added(reasoning(), 0),
			added(reasoning(), 1),
			itemDone(reasoning(undefined, ["Plan", "Planning details"]), 0),
			itemDone(reasoning(undefined, ["second"]), 1),
			completed(),
		]);
		expect(output.content).toEqual([signedThinking("Plan\n\nPlanning details"), signedThinking("second")]);
	});

	test("preserves streamed reasoning when the done item has no summary text", async () => {
		const summary = { output_index: 0, item_id: "rs_1", summary_index: 0 };
		const { output } = await run([
			added(reasoning("rs_1"), 0),
			ev("reasoning_summary_part.added", { ...summary, part: { type: "summary_text", text: "" } }),
			ev("reasoning_summary_text.delta", { ...summary, delta: "streamed thinking" }),
			itemDone(reasoning("rs_1"), 0),
			completed(),
		]);
		expect(output.content).toEqual([signedThinking("streamed thinking")]);
		expect(output.stopDetails).toBeUndefined();
	});
});

describe("processResponsesStream: lost output_item.added recovery", () => {
	test("synthesizes the tool-call block when output_item.added was lost", async () => {
		const { output, emitted } = await run([itemDone(fnCall("fc_lost", '{"path":"a.txt"}'), 0), completed()]);
		expect(output.content).toEqual([readCall("a.txt")]);
		// The toolUse override fires because the call now exists in content; the
		// agent loop executes tools from message.content.
		expect(output.stopReason).toBe("toolUse");
		expect(emitted.find(e => e.type === "toolcall_end")?.contentIndex).toBe(0);
	});

	test("synthesizes the text block when message output_item.added was lost", async () => {
		const { output, emitted } = await run([itemDone(message("msg_lost", [text("Recovered text")]), 0), completed()]);
		expect(output.content).toEqual([textBlock("Recovered text")]);
		expect(emitted.find(e => e.type === "text_end")?.content).toBe("Recovered text");
	});

	test("normalizes a completed native image generation call into visible assistant content", async () => {
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const image = { type: "image", data, mimeType: "image/png" } as const;
		const { output, emitted } = await run([
			itemDone({ type: "image_generation_call", id: "ig_1", status: "completed", result: data }, 0),
			completed(),
		]);
		expect(output.content).toEqual([image]);
		expect(emitted.find(e => e.type === "image_end")).toEqual({
			type: "image_end",
			contentIndex: 0,
			content: image,
			partial: output,
		});
	});
});

describe("processResponsesStream: terminal bookkeeping", () => {
	test.each([
		{ event: incomplete("content_filter"), message: "incomplete: content_filter" },
		{
			event: {
				type: "error",
				error: { code: "context_length_exceeded", message: "Your input exceeds the context window limit" },
			},
			message: "Error Code context_length_exceeded: Your input exceeds the context window limit",
		},
	])("throws $message", async ({ event, message }) => {
		await expect(run([event])).rejects.toThrow(message);
	});

	test("preserves premiumRequests across usage population", async () => {
		const initial = makeOutput();
		initial.usage.premiumRequests = 3;
		const { output } = await run(
			[completed({ usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } })],
			initial,
		);
		expect(output.usage).toMatchObject({ premiumRequests: 3, input: 4, output: 2 });
	});

	test("stops pulling after response.completed even when the source never ends", async () => {
		const output = makeOutput();
		let onCompletedCalled = false;
		// Misbehaving providers deliver the terminal event but never close the
		// connection. The processor must break out instead of parking on
		// `iterator.next()` until the idle watchdog errors the turn.
		async function* neverEndingStream(): AsyncIterable<ResponseStreamEvent> {
			yield completed({
				id: "resp_open",
				usage: { input_tokens: 1, output_tokens: 1 },
			}) as unknown as ResponseStreamEvent;
			await new Promise<never>(() => {}); // connection held open forever
		}

		await processResponsesStream(neverEndingStream(), output, { push: () => {}, end: () => {} } as never, model, {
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
		{ wireType: "output_text", field: "text", value: "Recovered answer" },
		{ wireType: "refusal", field: "refusal", value: "Cannot comply" },
	])("recovers $wireType done snapshots without undefined or duplicate deltas", async ({ wireType, field, value }) => {
		const msg = { type: "message", id: "msg_proxy" };
		const { output, emitted } = await run([
			added({ ...msg, content: [] }),
			ev("content_part.added"),
			ev(`${wireType}.delta`),
			ev(`${wireType}.done`),
			ev(`${wireType}.done`, { [field]: value }),
			ev(`${wireType}.done`, { [field]: value }),
			itemDone({ ...msg, content: [] }),
			completed(),
		]);
		expect(deltasOf(emitted, "text_delta")).toEqual([value]);
		expect(output.content).toEqual([textBlock(value)]);
	});

	test("keeps function and custom tool snapshots authoritative after missing delta and done payloads", async () => {
		const fn = { type: "function_call", id: "fc_proxy", call_id: "call_fn", name: "read" };
		const custom = { type: "custom_tool_call", id: "ct_proxy", call_id: "call_custom", name: "patch" };
		const { output, emitted } = await run([
			added({ ...fn, arguments: "" }, 0),
			ev("function_call_arguments.delta", { output_index: 0 }),
			ev("function_call_arguments.done", { output_index: 0 }),
			itemDone({ ...fn, arguments: '{"path":"answer.txt"}' }, 0),
			added({ ...custom, input: "" }, 1),
			ev("custom_tool_call_input.delta", { output_index: 1, delta: "partial" }),
			ev("custom_tool_call_input.delta", { output_index: 1 }),
			ev("custom_tool_call_input.done", { output_index: 1 }),
			itemDone({ ...custom, input: "complete patch" }, 1),
			completed(),
		]);
		expect(deltasOf(emitted, "toolcall_delta")).toEqual(["partial"]);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "answer.txt" } }),
			expect.objectContaining({ type: "toolCall", name: "patch", arguments: { input: "complete patch" } }),
		]);
		expect(output.stopReason).toBe("toolUse");
	});

	const readme = '{"path": "README.md"}';
	test.each([
		{
			name: "a blank done after deltas, full item",
			deltas: ['{"path": ', '"README.md"}'],
			done: "",
			item: readme,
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
			item: readme,
			expected: { path: "README.md" },
		},
		{
			name: "a blank done after truncated deltas, full item",
			deltas: ['{"path": "READ'],
			done: "",
			item: readme,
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
	])("finalizes function arguments from $name", async ({ deltas, done, item, expected }) => {
		const { output } = await run([
			added(fnCall("fc_done"), 0),
			...deltas.map(delta => ev("function_call_arguments.delta", { output_index: 0, delta })),
			ev("function_call_arguments.done", { output_index: 0, arguments: done }),
			itemDone(fnCall("fc_done", item), 0),
			completed(),
		]);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "read", arguments: expected }),
		]);
	});

	test("keeps a full done payload when a late delta and an empty item follow", async () => {
		const { output } = await run([
			added(fnCall("fc_late"), 0),
			ev("function_call_arguments.delta", { item_id: "fc_late", delta: readme }),
			ev("function_call_arguments.done", { item_id: "fc_late", arguments: readme }),
			ev("function_call_arguments.delta", { item_id: "fc_late", delta: " " }),
			itemDone(fnCall("fc_late"), 0),
			completed(),
		]);
		expect(output.content).toEqual([readCall("README.md")]);
	});

	test("ignores missing raw reasoning deltas while retaining the final reasoning snapshot", async () => {
		const { output, emitted } = await run([
			added(reasoning("rs_raw")),
			ev("reasoning_text.delta"),
			ev("reasoning_text.delta", { delta: "Plan" }),
			itemDone({ ...reasoning("rs_raw"), content: [{ type: "reasoning_text", text: "Plan" }] }),
			completed(),
		]);
		expect(deltasOf(emitted, "thinking_delta")).toEqual(["Plan"]);
		expect(output.content).toEqual([thinkingBlock("Plan")]);
	});

	test("keeps completed custom input when the terminal item repeats an empty input", async () => {
		const item = { type: "custom_tool_call", id: "ct_empty", call_id: "ct", name: "patch" };
		const { output } = await run([
			added({ ...item, input: "" }),
			ev("custom_tool_call_input.delta", { delta: "partial patch" }),
			ev("custom_tool_call_input.done", { input: "complete patch" }),
			itemDone({ ...item, input: "" }),
			completed(),
		]);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "patch", arguments: { input: "complete patch" } }),
		]);
	});
});

describe("processResponsesStream: malformed frames", () => {
	const REASONING = reasoning();
	const MESSAGE = { type: "message", content: [] };
	const FN = { type: "function_call", call_id: "fn", name: "read", arguments: "" };
	const CUSTOM = { type: "custom_tool_call", call_id: "ct", name: "patch", input: "" };
	const snapshots: [string, string, Ev][] = [
		["reasoning_summary_text", "text", REASONING],
		["output_text", "text", MESSAGE],
		["refusal", "refusal", MESSAGE],
		["function_call_arguments", "arguments", FN],
		["custom_tool_call_input", "input", CUSTOM],
	];
	const cases: Case[] = [
		...[null, -1, 0.5, "0"].map((index): Case => [
			`malformed summary index ${JSON.stringify(index)} instead of guessing a section`,
			[added(REASONING), ev("reasoning_summary_text.done", { summary_index: index, text: "Plan" })],
		]),
		...[null, { type: "summary_text", text: null }].map((part): Case => [
			`explicit null summary part or text ${JSON.stringify(part)}`,
			[added(REASONING), ev("reasoning_summary_part.added", { part })],
		]),
		...[...snapshots, ["reasoning_text", "text", REASONING] as const].flatMap(([event, , item]) =>
			[null, { text: "not a string" }].map((delta): Case => [
				`non-string ${event} delta ${JSON.stringify(delta)}`,
				[added(item), ev(`${event}.delta`, { delta })],
			]),
		),
		...snapshots.map(([event, field, item]): Case => [
			`explicit null ${event} done snapshot`,
			[added(item), ev(`${event}.done`, { [field]: null })],
		]),
		[
			"explicit null terminal custom input instead of falling back to streamed input",
			[
				added({ ...CUSTOM, id: "ct_null" }),
				ev("custom_tool_call_input.delta", { delta: "partial patch" }),
				ev("custom_tool_call_input.done", { input: "complete patch" }),
				itemDone({ ...CUSTOM, id: "ct_null", input: null }),
			],
		],
	];
	test.each(cases)("rejects %s with a TypeError", async (_name, events) => {
		await expect(run(structuredClone(events))).rejects.toBeInstanceOf(TypeError);
	});
});
