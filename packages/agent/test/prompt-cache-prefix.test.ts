/**
 * A provider's prompt cache reads a request's prefix only while it matches the prefix an earlier request wrote, and on
 * Anthropic a change of the thinking parameters or of `tool_choice` invalidates the cached messages. These rows check
 * the request settings the agent loop sends around a change that would otherwise move them, and a setting it keeps
 * where keeping the cached prefix would change what the request does.
 */
import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel, streamMock } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

// A `context` hook (`transformContext`) switches model and thinking level together, as a fallback restore does. The
// request it runs for is already bound to the model read before it: that request must keep the model's thinking
// level too, and the next request must send the new model with the new level.
it("a model and thinking change made in the context hook applies to the next request", async () => {
	const initial = createMockModel({ id: "initial", reasoning: true, handler: { content: ["ok"] } });
	const target = createMockModel({ id: "target", reasoning: true, handler: { content: ["ok"] } });
	let transforms = 0;
	const agent: Agent = new Agent({
		initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel: Effort.High },
		streamFn: streamMock,
		transformContext: async messages => {
			transforms++;
			if (transforms === 2) {
				agent.setModel(target);
				agent.setThinkingLevel(Effort.Low);
			}
			return messages;
		},
	});

	await agent.prompt("first");
	await agent.prompt("second");
	await agent.prompt("third");

	expect(initial.calls.map(call => call.options?.reasoning)).toEqual([Effort.High, Effort.High]);
	expect(target.calls.map(call => call.options?.reasoning)).toEqual([Effort.Low]);
});

const webSearch: AgentTool = {
	name: "web_search",
	label: "Web Search",
	description: "Searches the web.",
	parameters: type({ query: "string" }),
	intent: "omit",
	execute: async () => ({ content: [{ type: "text", text: "no results" }], details: {} }),
};

/**
 * The tool choice of each request when an agent on the Umans gateway with `web_search` attached prompts once, then
 * prompts with no tool call allowed; `headers` are the model's own.
 */
async function toolFreeTurnChoices(headers: Record<string, string> | undefined) {
	const replies = createMockModel({ handler: { content: ["ok"] } });
	const model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5"),
		provider: "umans",
		baseUrl: "https://api.code.umans.ai",
		headers,
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [webSearch], messages: [] },
		streamFn: replies.stream,
	});

	await agent.prompt("first");
	await agent.prompt("wrap up", { toolChoice: "none" });
	return replies.calls.map(call => call.options?.toolChoice);
}

// On an Anthropic Messages model a turn that takes no tool call goes out with no `tool_choice`, and the loop declines
// the tool calls its reply makes. The Umans gateway runs `web_search` itself when its web search header is on, and
// never hands that call to the loop: while such a tool is attached the turn must keep `tool_choice: none`.
it("a turn that takes no tool call keeps tool_choice none while the provider runs an attached tool", async () => {
	expect(await toolFreeTurnChoices({ "X-Umans-Websearch-Provider": "native" })).toEqual([undefined, "none"]);
});

// With the header off the gateway runs no attached tool, so the same turn sends no `tool_choice`, as the request before.
it("a turn that takes no tool call sends no tool_choice while the provider runs no attached tool", async () => {
	expect(await toolFreeTurnChoices({ "X-Umans-Websearch-Provider": "off" })).toEqual([undefined, undefined]);
});

/** A streamed Anthropic text reply. */
function textReply(text: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [],
				model: "umans-kimi-k2.7",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A Umans model on Anthropic Messages, which takes no mid-conversation tool changes. */
function umansModel() {
	return buildModel({
		id: "umans-kimi-k2.7",
		name: "Umans Kimi K2.7",
		api: "anthropic-messages",
		provider: "umans",
		baseUrl: "https://api.code.umans.ai",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
}

/** A fetch for the real adapter that records each request and answers it with a text reply. */
function recordingFetch() {
	const requests: Request[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
		return textReply("ok");
	};
	return { requests, fetch };
}

/** A `/v1/messages` request body, as far as these rows read it. */
interface WireRequest {
	tools?: { name: string }[];
	tool_choice?: unknown;
}

// The same turn on the real Anthropic adapter, for a Umans model whose configured headers resolve the web search header
// off the first time the turn reads them and on every time after. Whatever the request sends, it must send it together:
// with the header on, the gateway's own `web_search` and `tool_choice: none`; with it off, the client's renamed tool and
// no `tool_choice`. A request that read the header for its decision and again for its wire would pair the gateway's
// search with no `tool_choice`, and the gateway would run it.
it("a turn that takes no tool call sends its headers, tools and tool_choice from one header resolution", async () => {
	let wrapUp = false;
	let resolutions = 0;
	const model = {
		...umansModel(),
		resolveHeaders: async () =>
			wrapUp ? { "X-Umans-Websearch-Provider": resolutions++ === 0 ? "off" : "native" } : undefined,
	};
	const { requests, fetch } = recordingFetch();
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [webSearch], messages: [] },
		streamFn: (streamModel, context, options) => streamSimple(streamModel, context, { ...options, fetch }),
		getApiKey: () => "test-key",
	});

	await agent.prompt("first");
	wrapUp = true;
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(requests).toHaveLength(2);
	const sent = requests[1]!;
	const body = (await sent.json()) as WireRequest;
	const gatewaySearch = sent.headers.get("x-umans-websearch-provider") === "native";
	expect({ gatewaySearch, tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice }).toEqual(
		gatewaySearch
			? { gatewaySearch, tools: ["web_search"], toolChoice: { type: "none" } }
			: { gatewaySearch, tools: ["_web_search"], toolChoice: undefined },
	);
});

const readTool: AgentTool = {
	name: "read",
	label: "Read",
	description: "Reads a file.",
	parameters: type({ path: "string" }),
	intent: "omit",
	execute: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
};

// The gateway runs `web_search` itself only when the request declares it, and a model with no mid-conversation tool
// changes declares only its active tools. With `read` active and `web_search` only standing by, the request declares
// `read` alone, so the turn that takes no tool call must send no `tool_choice`, even with the gateway's search on.
it("a turn that takes no tool call sends no tool_choice while the provider-run tool only stands by", async () => {
	const { requests, fetch } = recordingFetch();
	const agent = new Agent({
		initialState: {
			model: { ...umansModel(), headers: { "X-Umans-Websearch-Provider": "native" } },
			systemPrompt: ["Test"],
			tools: [readTool],
			messages: [],
		},
		streamFn: (streamModel, context, options) => streamSimple(streamModel, context, { ...options, fetch }),
		getApiKey: () => "test-key",
	});
	agent.setStandbyTools([webSearch]);

	await agent.prompt("first");
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(requests).toHaveLength(2);
	const body = (await requests[1]!.json()) as WireRequest;
	expect({ tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice }).toEqual({
		tools: ["_read"],
		toolChoice: undefined,
	});
});
