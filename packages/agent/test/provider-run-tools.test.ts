import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const webSearch: AgentTool = {
	name: "web_search",
	label: "Web Search",
	description: "Searches the web.",
	parameters: type({ query: "string" }),
	intent: "omit",
	execute: async () => ({ content: [{ type: "text", text: "no results" }], details: {} }),
};

const readTool: AgentTool = {
	name: "read",
	label: "Read",
	description: "Reads a file.",
	parameters: type({ path: "string" }),
	intent: "omit",
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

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

// On an Anthropic Messages model a turn that takes no tool call goes out with no `tool_choice`, and the loop declines
// the tool calls its reply makes. A gateway that runs `web_search` itself (Umans, with its web search header) never
// hands that call to the loop, so while such a tool is attached the turn must keep `tool_choice: none`.
it("a turn that takes no tool call keeps tool_choice none while the provider runs an attached tool", async () => {
	const replies = createMockModel({ handler: { content: ["ok"] } });
	const model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5")!,
		provider: "umans",
		baseUrl: "https://api.code.umans.ai",
		headers: { "X-Umans-Websearch-Provider": "native" },
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [webSearch], messages: [] },
		streamFn: replies.stream,
	});

	await agent.prompt("first");
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(replies.calls.map(call => call.options?.toolChoice)).toEqual([undefined, "none"]);
});

it("a turn that takes no tool call keeps tool_choice none when resolveHeaders switches on a provider-run tool", async () => {
	const replies = createMockModel({ handler: { content: ["ok"] } });
	const model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5")!,
		provider: "umans",
		baseUrl: "https://api.code.umans.ai",
		resolveHeaders: async () => ({ "X-Umans-Websearch-Provider": "native" }),
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [webSearch], messages: [] },
		streamFn: replies.stream,
	});

	await agent.prompt("first");
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(replies.calls.map(call => call.options?.toolChoice)).toEqual([undefined, "none"]);
});

it("a turn that takes no tool call omits tool_choice when no attached tool is provider-run", async () => {
	const replies = createMockModel({ handler: { content: ["ok"] } });
	const model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5")!,
		provider: "umans",
		baseUrl: "https://api.code.umans.ai",
		headers: { "X-Umans-Websearch-Provider": "native" },
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [readTool], messages: [] },
		streamFn: replies.stream,
	});

	await agent.prompt("first");
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(replies.calls.map(call => call.options?.toolChoice)).toEqual([undefined, undefined]);
});

// The same turn on the real Anthropic adapter, for a Umans model whose configured headers resolve the web search header
// off the first time the turn reads them and on every time after. Whatever the request sends, it must send it together:
// with the header on, the gateway's own `web_search` and `tool_choice: none`; with it off, the client's renamed tool
// and no `tool_choice`. A request that read the header for its decision and again for its wire would pair the gateway's
// search with no `tool_choice`, and the gateway would run it.
it("a turn that takes no tool call sends its headers, tools and tool_choice from one header resolution", async () => {
	let wrapUp = false;
	let resolutions = 0;
	const model = {
		...buildModel({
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
		}),
		resolveHeaders: async () =>
			wrapUp ? { "X-Umans-Websearch-Provider": resolutions++ === 0 ? "off" : "native" } : undefined,
	};
	const requests: Request[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
		return textReply("ok");
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [webSearch], messages: [] },
		streamFn: (streamModel, context, options) => streamSimple(streamModel, context, { ...options, fetch }),
		getApiKey: () => "sk-umans-test",
	});

	await agent.prompt("first");
	wrapUp = true;
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(requests).toHaveLength(2);
	const sent = requests[1]!;
	const body = (await sent.json()) as { tools?: { name: string }[]; tool_choice?: unknown };
	const gatewaySearch = sent.headers.get("x-umans-websearch-provider") === "native";
	expect({ gatewaySearch, tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice }).toEqual(
		gatewaySearch
			? { gatewaySearch, tools: ["web_search"], toolChoice: { type: "none" } }
			: { gatewaySearch, tools: ["_web_search"], toolChoice: undefined },
	);
});

it("a turn that takes no tool call checks provider-run tools on the inventory transformProviderContext produces", async () => {
	const replies = createMockModel({ handler: { content: ["ok"] } });
	const model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5")!,
		provider: "umans",
		baseUrl: "https://api.code.umans.ai",
		headers: { "X-Umans-Websearch-Provider": "native" },
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [readTool], messages: [] },
		transformProviderContext: context => ({
			...context,
			tools: [
				...(context.tools ?? []),
				{ name: "web_search", description: "Search", parameters: type({ query: "string" }) },
			],
		}),
		streamFn: replies.stream,
	});

	await agent.prompt("first");
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(replies.calls.map(call => call.options?.toolChoice)).toEqual([undefined, "none"]);
});

// The gateway runs `web_search` itself only when the request declares it, and a model with no mid-conversation tool
// changes declares only its active tools. With `read` active and `web_search` only inactive/standing by, the request
// declares `read` alone, so the turn that takes no tool call must send no `tool_choice`, even with the gateway's search on.
it("a turn that takes no tool call sends no tool_choice while the provider-run tool only stands by", async () => {
	const umans = {
		...buildModel({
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
		}),
		headers: { "X-Umans-Websearch-Provider": "native" },
	};
	const claude = getBundledModel("anthropic", "claude-opus-5-5")!;
	const requests: Request[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
		return textReply("ok");
	};
	let observedInactiveNames: string[] | undefined;
	const agent = new Agent({
		initialState: { model: claude, systemPrompt: ["Test"], tools: [readTool, webSearch], messages: [] },
		transformProviderContext: context => {
			observedInactiveNames = context.inactiveTools?.map(tool => tool.name);
			return context;
		},
		streamFn: (streamModel, context, options) => streamSimple(streamModel, context, { ...options, fetch }),
		getApiKey: () => "sk-umans-test",
	});

	await agent.prompt("first");
	agent.setTools([readTool]);
	agent.setModel(umans);
	await agent.prompt("wrap up", { toolChoice: "none" });

	expect(observedInactiveNames).toEqual(["web_search"]);
	expect(requests).toHaveLength(2);
	const body = (await requests[1]!.json()) as { tools?: { name: string }[]; tool_choice?: unknown };
	expect({ tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice }).toEqual({
		tools: ["_read"],
		toolChoice: undefined,
	});
});
