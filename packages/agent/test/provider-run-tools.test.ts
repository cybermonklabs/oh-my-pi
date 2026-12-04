import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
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

// On an Anthropic Messages model a turn that takes no tool call goes out with no `tool_choice` once the conversation
// holds a reply, and the loop declines the tool calls its reply makes. A gateway that runs `web_search` itself (Umans,
// with its web search header) never hands that call to the loop, so while such a tool is attached the turn must keep
// `tool_choice: none`.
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
