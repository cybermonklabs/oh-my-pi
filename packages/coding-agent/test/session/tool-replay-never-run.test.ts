import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const neverRun = { __synthetic: true, executed: false };

it.each([
	["every result is executed:false", neverRun, ["a", "b"]],
	["one result is not_sent", { mcpOutcome: "not_sent" }, ["a", "b"]],
	["one result is outcome unknown", { mcpOutcome: "unknown" }, []],
	["one result has no evidence", undefined, []],
] as const)("only replays a batch with proof of non-execution: %s", async (_name, details, expected) => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Fixture model not found");
	const executed: string[] = [];
	const schema = type({ item: type("string") });
	const tool: AgentTool<typeof schema, undefined> = {
		name: "write",
		label: "Write",
		description: "Record a write in the test fixture",
		parameters: schema,
		async execute(_id, { item }) {
			executed.push(item);
			return { content: [{ type: "text", text: "written" }], details: undefined };
		},
	};
	const mock = createMockModel({ responses: [{ content: ["done"], stopReason: "stop" }] });
	const anchor: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "toolCall", id: "a", name: "write", arguments: { item: "a" } },
			{ type: "toolCall", id: "b", name: "write", arguments: { item: "b" } },
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
	const agent = new Agent({
		getApiKey: () => "fixture-key",
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: [tool],
			messages: [
				{ role: "user", content: "write both items", timestamp: Date.now() },
				anchor,
				{
					role: "toolResult",
					toolName: "write",
					toolCallId: "a",
					content: [{ type: "text", text: "Interrupted" }],
					isError: true,
					details: neverRun,
					timestamp: Date.now(),
				},
				{
					role: "toolResult",
					toolName: "write",
					toolCallId: "b",
					content: [{ type: "text", text: "Interrupted" }],
					isError: true,
					details,
					timestamp: Date.now(),
				},
				{
					...anchor,
					content: [{ type: "text", text: "" }],
					stopReason: "aborted",
					errorMessage: "Interrupted by user",
				},
			],
		},
		streamFn: mock.stream,
	});
	const temp = TempDir.createSync("@pi-tool-replay-");
	const auth = await AuthStorage.create(temp.join("auth.db"));
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(auth),
	});
	try {
		session.subscribe(() => {});
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();
		expect(executed.sort()).toEqual([...expected]);
		if (expected.length === 0)
			expect(agent.state.messages[3]).toMatchObject({ role: "toolResult", toolCallId: "b", details });
	} finally {
		await session.dispose();
		auth.close();
		temp.removeSync();
	}
});
