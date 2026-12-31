import { describe, expect, it } from "bun:test";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createCodexTestToken, createSseTestModel, installCodexTestHooks, sseResponse, toSse } from "./helpers/tai5";

installCodexTestHooks();

type Ev = Record<string, unknown>;
type Key = { output_index?: number; item_id?: string };

const context: Context = { messages: [{ role: "user", content: "go", timestamp: 0 }] };
const responsesModel = buildModel({
	id: "gpt-test",
	name: "GPT Test",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

type Provider = "Responses" | "Codex";
const reply: Record<Provider, (events: Ev[]) => Promise<AssistantMessage>> = {
	Responses: events =>
		stream(responsesModel, context, { apiKey: "test", fetch: async () => sseResponse(toSse(events)) }).result(),
	Codex: events =>
		streamOpenAICodexResponses(createSseTestModel(), context, {
			apiKey: createCodexTestToken(),
			fetch: async () => sseResponse(toSse(events)),
		}).result(),
};

/** The input of each call that the reply lets its caller run; a computer call's input is its actions. */
async function callsToRun(provider: Provider, events: Ev[]): Promise<unknown[]> {
	const message = await reply[provider](events);
	if (message.stopReason !== "toolUse") {
		expect(message.stopReason).toBe("length");
		return [];
	}
	return message.content.flatMap(block => {
		if (block.type !== "toolCall") return [];
		return [block.providerMetadata?.type === "computer" ? block.providerMetadata.actions : block.arguments];
	});
}

const call = (call_id: string, id?: string): Ev => ({
	type: "function_call",
	id,
	call_id,
	name: "read",
	arguments: "",
});
const custom = (k: string): Ev => ({
	type: "custom_tool_call",
	id: `ct_${k}`,
	call_id: `call_${k}`,
	name: "apply_patch",
	input: "",
});
const computer = (fields: Ev): Ev => ({ type: "computer_call", actions: [], pending_safety_checks: [], ...fields });
const added = (item: Ev, output_index?: number): Ev => ({
	type: "response.output_item.added",
	output_index,
	item: { ...item, status: "in_progress" },
});
const itemDone = (item: Ev, fields: Ev, output_index?: number): Ev => ({
	type: "response.output_item.done",
	output_index,
	item: { ...item, ...fields, status: "completed" },
});
const delta = (text: string, key: Key = {}): Ev => ({
	type: "response.function_call_arguments.delta",
	...key,
	delta: text,
});
const argsDone = (args: string, key: Key = {}): Ev => ({
	type: "response.function_call_arguments.done",
	...key,
	arguments: args,
});
const inputDelta = (text: string, key: Key): Ev => ({
	type: "response.custom_tool_call_input.delta",
	...key,
	delta: text,
});
const inputDone = (input: string, key: Key): Ev => ({
	type: "response.custom_tool_call_input.done",
	...key,
	input,
});
const cutByOutputLimit = (output?: Ev[]): Ev => ({
	type: "response.incomplete",
	response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output },
});
const completed: Ev = { type: "response.completed", response: { id: "resp_1", status: "completed" } };

const first = '{"path":"a.txt"}';
const second = '{"path":"b.txt"}';
const a = call("call_a", "fc_a");
const b = call("call_b", "fc_b");
/** A call at `output_index` whose whole input streams, which both providers take as proof that it finished. */
const finished = (item: Ev, output_index: number, args = first): Ev[] => [
	added(item, output_index),
	delta(args, { output_index, item_id: item.id as string | undefined }),
];
const click = [{ type: "screenshot" }];
const pause = [{ type: "wait" }];
const screen = computer({ id: "cu_1", call_id: "call_1" });

// The output limit cut each turn below, and an event or item of it can belong to another call than the one it
// reached. Each call looks finished, so nothing but the ids tells that it may hold another call's input.
const mixed: [string, Ev[]][] = [
	[
		"two calls share an item id, and the first call's done reaches the second",
		[
			added(call("call_a", "fc_dup")),
			delta(first, { item_id: "fc_dup" }),
			added(call("call_b", "fc_dup")),
			argsDone(first, { item_id: "fc_dup" }),
		],
	],
	[
		"two calls share an item id under different output indexes",
		[...finished(call("call_a", "fc_dup"), 0), ...finished(call("call_b", "fc_dup"), 1, second)],
	],
	[
		"two calls share a call id",
		[...finished(call("call_dup", "fc_1"), 0), ...finished(call("call_dup", "fc_2"), 1, second)],
	],
	[
		"two calls share an output index, and the first call's done reaches the second",
		[added(a, 0), delta(first, { output_index: 0 }), added(b, 0), argsDone(first, { output_index: 0 })],
	],
	[
		"one call's item id is fc_ and the other's call id",
		[...finished(call("x", "fc_a"), 0), ...finished(call("y", "fc_x"), 1, second)],
	],
	[
		"a done names a call by its item id and the other call by that call's fc_ call id",
		[
			added(call("call_x", "fc_a")),
			delta(first, { item_id: "fc_a" }),
			added(call("call_y", "fc_call_x")),
			delta(second, { item_id: "call_y" }),
			argsDone(second, { item_id: "fc_call_x" }),
		],
	],
	["the events of two calls name none", [added(call("call_a")), delta(first), added(call("call_b")), delta(second)]],
	[
		"an event that names no call comes before the second call opens",
		[added(a, 0), delta(second), ...finished(b, 1, second)],
	],
	[
		"a delta names one call by item id and another by output index",
		[
			added(a, 0),
			added(b, 1),
			delta(second, { output_index: 1, item_id: "fc_b" }),
			delta(first, { output_index: 1, item_id: "fc_a" }),
		],
	],
	[
		"a delta names a call that opened without an output index, and another call's output index",
		[
			added(a),
			added(b, 1),
			delta(second, { output_index: 1, item_id: "fc_b" }),
			delta(second, { output_index: 1, item_id: "fc_a" }),
		],
	],
	[
		"a delta names a call and an output index that is not the call's",
		[added(a, 0), delta(first, { output_index: 7, item_id: "fc_a" })],
	],
	[
		"a custom call's input delta carries another call's output index",
		[
			added(custom("a"), 0),
			added(custom("b"), 1),
			inputDelta("patch b", { output_index: 0, item_id: "ct_b" }),
			inputDone("patch b", { output_index: 1, item_id: "ct_b" }),
			inputDone("patch a", { output_index: 0, item_id: "ct_a" }),
		],
	],
	[
		"an item has the call's item id and another call id",
		[
			...finished(a, 0),
			argsDone(first, { item_id: "fc_a" }),
			itemDone(call("call_other", "fc_a"), { arguments: second }, 0),
		],
	],
	[
		"an item has the call's call id and a closed call's item id",
		[
			added(call("call_a"), 0),
			argsDone(first, { output_index: 0 }),
			...finished(b, 1, second),
			argsDone(second, { item_id: "fc_b" }),
			itemDone(b, { arguments: second }, 1),
			itemDone(call("call_a", "fc_b"), { arguments: second }, 0),
		],
	],
	[
		"a computer call's item has another call id",
		[added(screen, 0), itemDone(computer({ id: "cu_1", call_id: "call_other" }), { actions: click }, 0)],
	],
	[
		"a computer call's item has only an item id, and the call opened with only a call id",
		[added(computer({ call_id: "call_1" }), 0), itemDone(computer({ id: "cu_1" }), { actions: click }, 0)],
	],
	[
		"a finished computer call's item comes again with another action",
		[added(screen, 0), itemDone(screen, { actions: click }, 0), itemDone(screen, { actions: pause }, 0)],
	],
	[
		"a second computer call's item has the output index of the first",
		[
			added(screen, 0),
			itemDone(screen, { actions: click }, 0),
			itemDone(computer({ id: "cu_2", call_id: "call_2" }), { actions: pause }, 0),
		],
	],
];
const mixedByListing: [string, Ev[], Ev[]][] = [
	[
		"the final output gives a call's call id another item id",
		finished(a, 0),
		[{ ...call("call_a", "fc_other"), arguments: first, status: "completed" }],
	],
	[
		"the final output gives a call's item id another call id",
		finished(a, 0),
		[{ ...call("call_other", "fc_a"), arguments: first, status: "completed" }],
	],
];

// Ids that a host leaves out, or spells in one of the forms a call has, are no sign of a mix-up.
const own: [string, Ev[], unknown[]][] = [
	[
		"two calls with their own ids",
		[
			...finished(a, 0),
			...finished(b, 1, second),
			cutByOutputLimit([{ ...a, arguments: first, status: "completed" }]),
		],
		[{ path: "a.txt" }, { path: "b.txt" }],
	],
	[
		"two calls without item ids",
		[...finished(call("call_a"), 0), ...finished(call("call_b"), 1, second), cutByOutputLimit()],
		[{ path: "a.txt" }, { path: "b.txt" }],
	],
	[
		"two calls whose item id is their call id, plain and with fc_",
		[
			...finished(call("call_a", "call_a"), 0),
			...finished(call("call_b", "fc_call_b"), 1, second),
			cutByOutputLimit(),
		],
		[{ path: "a.txt" }, { path: "b.txt" }],
	],
	["one call whose events name none", [added(call("call_a")), delta(first), cutByOutputLimit()], [{ path: "a.txt" }]],
	[
		"a call that opened without an output index, beside one at the next index",
		[added(a), delta(first, { output_index: 0, item_id: "fc_a" }), ...finished(b, 1, second), cutByOutputLimit()],
		[{ path: "a.txt" }, { path: "b.txt" }],
	],
	[
		"two computer calls whose items have no output index",
		[
			added(screen),
			added(computer({ id: "cu_2", call_id: "call_2" })),
			itemDone(screen, { actions: click }),
			itemDone(computer({ id: "cu_2", call_id: "call_2" }), { actions: pause }),
			cutByOutputLimit(),
		],
		[click, pause],
	],
	[
		"two calls that share a call id in a turn that was not cut",
		[...finished(call("call_dup", "fc_1"), 0), ...finished(call("call_dup", "fc_2"), 1, second), completed],
		[{ path: "a.txt" }, { path: "b.txt" }],
	],
];

for (const provider of ["Responses", "Codex"] as const) {
	describe(`the ids of tool calls in a ${provider} turn`, () => {
		it.each(mixed)("run no call of a cut turn when %s", async (_name, events) => {
			expect(await callsToRun(provider, [...events, cutByOutputLimit()])).toEqual([]);
		});
		it.each(mixedByListing)("run no call of a cut turn when %s", async (_name, events, listing) => {
			expect(await callsToRun(provider, [...events, cutByOutputLimit(listing)])).toEqual([]);
		});
		it.each(own)("run %s", async (_name, events, inputs) => {
			expect(await callsToRun(provider, events)).toEqual(inputs);
		});
	});
}

// Codex takes no `arguments.done` as proof that a call finished, and routes no event by a call id.
it.each<[string, Ev[]]>([
	[
		"names by call id and by fc_ and call id in its events",
		[
			added(a, 0),
			delta(first, { output_index: 0, item_id: "call_a" }),
			argsDone(first, { output_index: 0, item_id: "fc_call_a" }),
		],
	],
	[
		"opens without an item id and ends with one",
		[added(call("call_a"), 0), argsDone(first, { output_index: 0 }), itemDone(a, { arguments: first }, 0)],
	],
])("a cut Responses turn runs the call that the host %s", async (_name, events) => {
	expect(await callsToRun("Responses", [...events, cutByOutputLimit()])).toEqual([{ path: "a.txt" }]);
});
