import { afterEach, describe, expect, it } from "bun:test";
import type { ApiKeyResolveContext } from "@oh-my-pi/pi-ai";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { modelFixture, userContext } from "./helpers/uai9";

const frame = (event: { type: string; [key: string]: unknown }) =>
	`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

const opened = frame({
	type: "message_start",
	message: {
		id: "msg_server_tool",
		type: "message",
		role: "assistant",
		model: "claude-sonnet-4-5",
		content: [],
		usage: { input_tokens: 1, output_tokens: 0 },
	},
});

const answered = [
	opened,
	frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
	frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "again" } }),
	frame({ type: "content_block_stop", index: 0 }),
	frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
	frame({ type: "message_stop" }),
];

/**
 * Blocks the turn does not keep. Each server-tool one means a tool already ran
 * on the server; a block of a type omp does not know ran nothing.
 */
const ignoredBlocks = {
	"code execution call": { type: "server_tool_use", id: "srvtoolu_code", name: "bash_code_execution", input: {} },
	"MCP connector call": { type: "mcp_tool_use", id: "mcptoolu_1", name: "search", server_name: "docs", input: {} },
	"code execution result": {
		type: "bash_code_execution_tool_result",
		tool_use_id: "srvtoolu_code",
		content: { type: "bash_code_execution_result", stdout: "ok", stderr: "", return_code: 0, content: [] },
	},
	"block of an unknown type": { type: "future_block" },
};

const breaks = {
	"the body ends before message_stop": [] as string[],
	"an overload frame arrives": [frame({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })],
};

/**
 * A stand-in Anthropic endpoint: the first request gets `first`, each later one
 * a complete answer. Counts the requests it receives, and records the test key
 * each one carried.
 */
function standIn(first: string[]) {
	let requests = 0;
	const keys: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requests++;
			const credential = `${request.headers.get("x-api-key")} ${request.headers.get("authorization")}`;
			keys.push(["sk-ant-key-A", "sk-ant-key-B"].find(key => credential.includes(key)) ?? "none");
			const body = (requests === 1 ? first : answered).join("");
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { server, requests: () => requests, keys };
}

let stop: (() => void) | undefined;
afterEach(() => {
	stop?.();
	stop = undefined;
});

withOfficialAnthropicEndpoint();

describe("anthropic stream broken after a server-tool block the turn does not keep", () => {
	it("sends the request again only when no server tool ran", async () => {
		const seen: Record<string, { requests: number; stopReason: string }> = {};
		const once = { requests: 1, stopReason: "error" };
		const resent = { requests: 2, stopReason: "stop" };
		for (const [blockName, block] of Object.entries(ignoredBlocks)) {
			for (const [breakName, ending] of Object.entries(breaks)) {
				const endpoint = standIn([
					opened,
					frame({ type: "content_block_start", index: 0, content_block: block }),
					frame({ type: "content_block_stop", index: 0 }),
					...ending,
				]);
				stop = () => endpoint.server.stop(true);
				const model = modelFixture({
					id: "claude-sonnet-4-5",
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: endpoint.server.url.toString(),
				});
				const result = await streamAnthropic(model, userContext("hello", 1), {
					apiKey: "sk-test",
					providerRetryWait: async () => {},
				}).result();
				seen[`${blockName}, then ${breakName}`] = { requests: endpoint.requests(), stopReason: result.stopReason };
				stop();
				stop = undefined;
			}
		}
		expect(seen).toEqual({
			"code execution call, then the body ends before message_stop": once,
			"code execution call, then an overload frame arrives": once,
			"MCP connector call, then the body ends before message_stop": once,
			"MCP connector call, then an overload frame arrives": once,
			"code execution result, then the body ends before message_stop": once,
			"code execution result, then an overload frame arrives": once,
			"block of an unknown type, then the body ends before message_stop": resent,
			"block of an unknown type, then an overload frame arrives": resent,
		});
	});

	it("does not rotate to another key when a server tool already ran", async () => {
		// A key resolver gives a second key after a retryable failure; the stream layer then sends the request
		// again with it.
		const usageLimit = frame({
			type: "error",
			error: { type: "rate_limit_error", message: "You have reached your usage limit for this period." },
		});
		const codeCall = [
			frame({
				type: "content_block_start",
				index: 0,
				content_block: ignoredBlocks["code execution call"],
			}),
			frame({ type: "content_block_stop", index: 0 }),
		];
		const cases = {
			"code execution call, then a usage limit": [opened, ...codeCall, usageLimit],
			"a usage limit before any block (control)": [opened, usageLimit],
		};
		const seen: Record<string, unknown> = {};
		for (const [name, first] of Object.entries(cases)) {
			const endpoint = standIn(first);
			stop = () => endpoint.server.stop(true);
			const model = modelFixture({
				id: "claude-sonnet-4-5",
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: endpoint.server.url.toString(),
			});
			const result = await streamSimple(model, userContext("hello", 1), {
				apiKey: (context: ApiKeyResolveContext) => (context.error === undefined ? "sk-ant-key-A" : "sk-ant-key-B"),
				providerRetryWait: async () => {},
			}).result();
			seen[name] = {
				keys: endpoint.keys,
				stopReason: result.stopReason,
				errorReplayUnsafe: result.errorReplayUnsafe,
			};
			stop();
			stop = undefined;
		}
		expect(seen).toEqual({
			"code execution call, then a usage limit": {
				keys: ["sk-ant-key-A"],
				stopReason: "error",
				errorReplayUnsafe: true,
			},
			"a usage limit before any block (control)": {
				keys: ["sk-ant-key-A", "sk-ant-key-B"],
				stopReason: "stop",
				errorReplayUnsafe: undefined,
			},
		});
	});
});
