import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { anthropicSonnet, sayHiContext, textEvents } from "./helpers/tai10-anthropic";

const tool = { name: "probe", description: "Probe", parameters: type({ value: "string" }) };

async function wireChoice(toolFreeTurn: boolean, finalFields: Record<string, unknown> = {}, model = anthropicSonnet) {
	const requests: Request[] = [];
	const result = await streamSimple(
		model,
		{ ...sayHiContext, tools: [tool] },
		{
			apiKey: "test",
			toolChoice: "none",
			toolFreeTurn,
			onPayload: body => ({ ...(body as object), ...finalFields }),
			fetch: async (input, init) => {
				requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
				return new Response(
					textEvents("finished")
						.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
						.join(""),
					{
						status: 200,
						headers: { "content-type": "text/event-stream" },
					},
				);
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(requests).toHaveLength(1);
	return (await requests[0]!.json()) as { tool_choice?: unknown; tools?: Array<{ name: string }> };
}

it("retains client tools but omits their wire choice only with the explicit tool-free execution contract", async () => {
	const ordinary = await wireChoice(false);
	const toolFree = await wireChoice(true);
	expect(ordinary.tool_choice).toEqual({ type: "none" });
	expect(toolFree.tool_choice).toBeUndefined();
	expect(toolFree.tools).toEqual(ordinary.tools);
	expect(toolFree.tools?.map(tool => tool.name)).toEqual(["probe"]);
});

it.each([
	["typed provider tool", { tools: [{ type: "web_search_20250305", name: "web_search" }] }, true],
	["MCP server", { mcp_servers: [{ type: "url", name: "docs", url: "https://example.com/mcp" }] }, true],
	["empty MCP inventory", { mcp_servers: [] }, false],
	["custom client tool", { tools: [{ type: "custom", name: "probe", input_schema: { type: "object" } }] }, false],
	["removed tool inventory", { tools: [] }, false],
] as const)("checks the final post-hook %s declaration", async (_label, fields, hostRunsTool) => {
	const body = await wireChoice(true, fields);
	expect(body.tool_choice).toEqual(hostRunsTool ? { type: "none" } : undefined);
});

it("keeps an auto-only host's inventory only when the caller guards execution itself", async () => {
	const autoOnly = { ...anthropicSonnet, compat: { ...anthropicSonnet.compat, supportsNoneToolChoice: false } };
	const ordinary = await wireChoice(false, {}, autoOnly);
	const guarded = await wireChoice(true, {}, autoOnly);
	expect(ordinary.tools).toBeUndefined();
	expect(ordinary.tool_choice).toBeUndefined();
	expect(guarded.tools?.map(tool => tool.name)).toEqual(["probe"]);
	expect(guarded.tool_choice).toBeUndefined();
});
