/**
 * A tool call a `beforeToolCall` hook revised keeps the model's arguments in `originalArguments`, and a retry prepares
 * the call from them. With secrets configured, the model writes placeholders, and loading a session restores them:
 * these rows check that the load restores `originalArguments` as it does `arguments`, so a retry after a restart hands
 * the hook the real value, and that the outbound copy for a provider leaves the field out.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Message, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { deobfuscateAgentMessages, obfuscateMessages } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";

const SECRET = "hunter2-ORIGINAL-ARGS";
const schema = type({ value: "string" });

function toolCallOf(messages: readonly AgentMessage[]): ToolCall {
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const call = message.content.find((block): block is ToolCall => block.type === "toolCall");
		if (call) return call;
	}
	throw new Error("no tool call");
}

describe("a hook-revised tool call's original arguments under secrets", () => {
	it("a retry after the session is persisted and loaded hands the hook the real value", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		// The model only sees the placeholder, so it writes the placeholder.
		const placeholder = obfuscator.obfuscate(SECRET);
		expect(placeholder).not.toContain(SECRET);
		const hookCalls: string[] = [];
		const executed: string[] = [];
		let runs = 0;
		const tool: AgentTool<typeof schema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			async execute(_id, params) {
				executed.push(params.value);
				runs++;
				if (runs === 1) throw new Error("transient failure");
				return { content: [{ type: "text", text: "echoed" }], details: { value: params.value } };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call-1", name: "echo", arguments: { value: placeholder } }] },
				{ content: ["first attempt over"] },
				{ content: ["retry over"] },
			],
		});
		const install = (agent: Agent) => {
			agent.beforeToolCall = async ({ args }) => {
				hookCalls.push(String(args.value));
				return { args: { value: `${String(args.value)}+` } };
			};
		};
		const first = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool], messages: [] },
			streamFn: mock.stream,
		});
		install(first);
		await first.prompt("run echo");
		expect(toolCallOf(first.state.messages)).toMatchObject({
			arguments: { value: `${placeholder}+` },
			originalArguments: { value: placeholder },
		});

		// The retry `AgentSession.retry` makes after a restart: the stored conversation up to the reply, loaded as
		// `deobfuscateSessionContext` loads it, then continued.
		const anchor = first.state.messages.findIndex(m => m.role === "assistant");
		const stored: AgentMessage[] = JSON.parse(JSON.stringify(first.state.messages.slice(0, anchor + 1)));
		const loaded = deobfuscateAgentMessages(obfuscator, stored);
		const retry = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool], messages: loaded },
			streamFn: mock.stream,
		});
		install(retry);
		await retry.continue();

		expect(hookCalls).toEqual([placeholder, SECRET]);
		expect(executed).toEqual([`${placeholder}+`, `${SECRET}+`]);
	});

	it("the outbound copy for a provider leaves the original arguments out", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		// A loaded session: both argument sets hold the real value.
		const reply: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-1",
					name: "echo",
					arguments: { value: `${SECRET}+` },
					originalArguments: { value: SECRET },
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
		const outbound: Message[] = obfuscateMessages(obfuscator, [reply]);
		expect(JSON.stringify(outbound)).not.toContain(SECRET);
		expect(toolCallOf(outbound)).not.toHaveProperty("originalArguments");
		// The live reply keeps them for a retry.
		expect(toolCallOf([reply]).originalArguments).toEqual({ value: SECRET });
	});
});
