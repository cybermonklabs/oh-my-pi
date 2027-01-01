import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentTool } from "@oh-my-pi/pi-agent-core/types";
import { type Message, streamSimple } from "@oh-my-pi/pi-ai";
import { encodeStream } from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createUserMessage } from "./helpers";

type Ev = Record<string, unknown>;

const model = buildModel({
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

const patch = "*** Begin Patch\n*** Add File: a.txt\n+one";
const patchCall: Ev = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "apply_patch", input: "" };
const readCall: Ev = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "" };
const readArgs = '{"path":"a.txt"}';

const added = (item: Ev, output_index = 0): Ev => ({
	type: "response.output_item.added",
	output_index,
	item: { ...item, status: "in_progress" },
});
const itemDone = (item: Ev, status?: string, output_index = 0): Ev => ({
	type: "response.output_item.done",
	output_index,
	item: { ...item, status },
});
const inputDone = (input: string): Ev[] => [
	{ type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_1", delta: input },
	{ type: "response.custom_tool_call_input.done", output_index: 0, item_id: "ctc_1", input },
];
const argsDelta = (delta: string): Ev => ({
	type: "response.function_call_arguments.delta",
	output_index: 0,
	item_id: "fc_1",
	delta,
});
const argsDone = (args: string): Ev => ({
	type: "response.function_call_arguments.done",
	output_index: 0,
	item_id: "fc_1",
	arguments: args,
});
const completed: Ev = { type: "response.completed", response: { id: "resp_1", status: "completed" } };
const cutByOutputLimit = (output?: Ev[]): Ev => ({
	type: "response.incomplete",
	response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output },
});
const answer: Ev[] = [
	itemDone(
		{
			type: "message",
			id: "msg_1",
			role: "assistant",
			content: [{ type: "output_text", text: "ok", annotations: [] }],
		},
		"completed",
	),
	completed,
];

const sse = (events: Ev[]) =>
	new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

/** What omp's own auth gateway sends its client when the provider answers `turn`. */
async function relayed(turn: Ev[]): Promise<Ev[]> {
	const upstream = streamSimple(
		model,
		{ messages: [createUserMessage("go")] },
		{ apiKey: "test", fetch: async () => sse(turn) },
	);
	const body = await new Response(encodeStream(upstream, model.id)).text();
	return body
		.split("\n")
		.filter(line => line.startsWith("data: {"))
		.map(line => JSON.parse(line.slice("data: ".length)));
}

/** Runs the loop over the Responses adapter: the first request gets `turn`, each later one a plain answer. */
async function runTurn(turn: Ev[]) {
	const executed: string[] = [];
	const record = async (_id: string, args: unknown) => {
		executed.push(JSON.stringify(args));
		return { content: [{ type: "text" as const, text: "done" }] };
	};
	const tools: AgentTool[] = [
		{ name: "read", label: "read", description: "read", parameters: type({ "path?": "string" }), execute: record },
		{
			name: "edit",
			customWireName: "apply_patch",
			label: "edit",
			description: "edit",
			parameters: type({ input: "string" }),
			execute: record,
		},
	];
	let requests = 0;
	const messages = await agentLoop(
		[createUserMessage("go")],
		{ systemPrompt: [""], messages: [], tools },
		{
			model,
			apiKey: "test",
			convertToLlm: all => all as Message[],
			fetch: async () => sse(requests++ === 0 ? turn : answer),
		},
	).result();
	const first = messages.find(message => message.role === "assistant");
	return { executed, stopReason: first?.stopReason };
}

describe("a Responses turn that the output limit cut", () => {
	const cut: [string, Ev[]][] = [
		[
			"a custom call whose item ended incomplete after its input.done",
			[
				added(patchCall),
				...inputDone(patch),
				itemDone({ ...patchCall, input: patch }, "incomplete"),
				cutByOutputLimit(),
			],
		],
		[
			"a function call whose item ended incomplete with arguments that parse",
			[
				added(readCall),
				argsDelta(readArgs),
				argsDone(readArgs),
				itemDone({ ...readCall, arguments: readArgs }, "incomplete"),
				cutByOutputLimit(),
			],
		],
		[
			"a function call with a blank arguments.done and no arguments",
			[added(readCall), argsDone(""), cutByOutputLimit()],
		],
		[
			"a function call without an item that the response lists incomplete",
			[
				added(readCall),
				argsDelta(readArgs),
				argsDone(readArgs),
				cutByOutputLimit([{ ...readCall, arguments: readArgs, status: "incomplete" }]),
			],
		],
		[
			"a function call whose item states no status after a blank arguments.done",
			[added(readCall), argsDone(""), itemDone({ ...readCall, arguments: readArgs }), cutByOutputLimit()],
		],
		[
			"two calls that share an item id, the second with the first's arguments",
			[
				added(readCall),
				argsDelta(readArgs),
				added({ ...readCall, call_id: "call_2" }, 1),
				argsDone(readArgs),
				cutByOutputLimit(),
			],
		],
	];
	it.each(cut)("does not run %s", async (_name, turn) => {
		expect(await runTurn(turn)).toEqual({ executed: [], stopReason: "length" });
	});
	it.each(cut)("does not run, behind omp's own gateway, %s", async (_name, turn) => {
		expect(await runTurn(await relayed(turn))).toEqual({ executed: [], stopReason: "length" });
	});

	const finished: [string, Ev[], string][] = [
		[
			"a custom call whose item ended completed",
			[
				added(patchCall),
				...inputDone(patch),
				itemDone({ ...patchCall, input: patch }, "completed"),
				cutByOutputLimit(),
			],
			JSON.stringify({ input: patch }),
		],
		[
			"a function call whose item ended completed",
			[
				added(readCall),
				argsDelta(readArgs),
				argsDone(readArgs),
				itemDone({ ...readCall, arguments: readArgs }, "completed"),
				cutByOutputLimit([{ ...readCall, arguments: readArgs, status: "completed" }]),
			],
			readArgs,
		],
		[
			"a function call whose blank arguments.done followed whole arguments",
			[added(readCall), argsDelta(readArgs), argsDone(""), cutByOutputLimit()],
			readArgs,
		],
		[
			"a function call whose item ended completed after a blank arguments.done",
			[
				added(readCall),
				argsDone(""),
				itemDone({ ...readCall, arguments: readArgs }, "completed"),
				cutByOutputLimit(),
			],
			readArgs,
		],
	];
	it.each(finished)("runs %s", async (_name, turn, args) => {
		expect(await runTurn(turn)).toEqual({ executed: [args], stopReason: "toolUse" });
	});
	it.each(finished)("runs, behind omp's own gateway, %s", async (_name, turn, args) => {
		expect(await runTurn(await relayed(turn))).toEqual({ executed: [args], stopReason: "toolUse" });
	});
});

describe("a Responses turn whose tool call items repeat", () => {
	const finished = itemDone({ ...readCall, arguments: readArgs }, "completed");

	it("runs a call once when its item is done twice", async () => {
		const turn = [added(readCall), argsDone(readArgs), finished, finished, completed];
		expect(await runTurn(turn)).toEqual({ executed: [readArgs], stopReason: "toolUse" });
	});

	it("runs two calls with their own call ids", async () => {
		const otherArgs = '{"path":"b.txt"}';
		const other = { ...readCall, id: "fc_2", call_id: "call_2", arguments: otherArgs };
		const turn = [finished, itemDone(other, "completed", 1), completed];
		expect(await runTurn(turn)).toEqual({ executed: [readArgs, otherArgs], stopReason: "toolUse" });
	});
});
