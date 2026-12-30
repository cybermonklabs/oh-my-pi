import { afterAll, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, type AgentToolContext, agentLoop } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { CustomToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/wrapper";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { HookRunner } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";
import { HookToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/tool-wrapper";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// A loop or eval cell with no host passed its tools no context before receipts. It now passes this
// call's receipt alone, and every layer that falls back when a tool has no context must still do so.

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
const CWD = "/tmp/receipt-hostless-context";
const RAN = "The probe ran.";

afterAll(() => {
	authStorage.close();
});

interface Seen {
	context?: AgentToolContext;
	calls: number;
}

function probe(name: string, seen: Seen): AgentTool {
	return {
		name,
		label: name,
		description: "Record the context this call received.",
		parameters: type({}),
		// An exec-tier tool asks under `always-ask`, the mode a context without settings resolves to.
		approval: "exec",
		async execute(_id, _params, _signal, _update, context) {
			seen.context = context;
			seen.calls++;
			return { content: [{ type: "text", text: RAN }] };
		},
	} as AgentTool;
}

function yoloRunner(): ExtensionRunner {
	return new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		CWD,
		SessionManager.inMemory(CWD),
		modelRegistry,
		undefined,
		Settings.isolated({ "tools.approvalMode": "yolo" }),
	);
}

async function runWithoutHost(tool: AgentTool) {
	const mock = createMockModel({
		responses: [{ content: [{ type: "toolCall", name: tool.name, arguments: {} }] }, { content: ["Done."] }],
	});
	const messages = await agentLoop(
		[{ role: "user", content: "Run the probe.", timestamp: Date.now() }],
		{ systemPrompt: ["Test"], messages: [], tools: [tool] },
		{ model: mock.model, convertToLlm },
		undefined,
		mock.stream,
	).result();
	const results = messages.filter(message => message.role === "toolResult");
	expect(results).toHaveLength(1);
	return results[0]!;
}

function text(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

it("a wrapped tool in a loop with no host keeps the runner's approval settings and its own receipt", async () => {
	const seen: Seen = { calls: 0 };
	const result = await runWithoutHost(new ExtensionToolWrapper(probe("probe", seen), yoloRunner()) as AgentTool);

	expect(text(result)).toBe(RAN);
	expect(result.isError).toBe(false);
	expect(seen.calls).toBe(1);
	expect(seen.context?.toolCallReceipt).toBeDefined();
});

it("a wrapped tool an eval cell with no host calls keeps the runner's approval settings and its own receipt", async () => {
	const seen: Seen = { calls: 0 };
	const wrapped = new ExtensionToolWrapper(probe("probe", seen), yoloRunner()) as AgentTool;
	const session: ToolSession = {
		cwd: CWD,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
		getToolByName: name => (name === wrapped.name ? wrapped : undefined),
	};

	expect(await callSessionTool("probe", {}, { session })).toBe(RAN);
	expect(seen.calls).toBe(1);
	expect(seen.context?.toolCallReceipt).toBeDefined();
});

it("a custom tool in a loop with no host gets the context its adapter provides", async () => {
	const adapterContext = { cwd: CWD } as unknown as CustomToolContext;
	let received: unknown;
	const adapter = new CustomToolAdapter(
		{
			name: "custom_probe",
			label: "Custom probe",
			description: "Record the context this call received.",
			parameters: type({}),
			async execute(_id, _params, _update, context) {
				received = context;
				return { content: [{ type: "text", text: RAN }] };
			},
		},
		() => adapterContext,
	);

	const result = await runWithoutHost(adapter as unknown as AgentTool);

	expect(text(result)).toBe(RAN);
	expect(received).toBe(adapterContext);
});

it("a native delegation from a call with no host gets the runner's tool context", async () => {
	const runner = yoloRunner();
	const native: Seen = { calls: 0 };
	const madeContext = { cwd: CWD } as unknown as AgentToolContext;
	runner.setNativeToolResolver(name =>
		name === "native_probe" ? { tool: probe("native_probe", native), makeContext: () => madeContext } : undefined,
	);
	const caller: Seen = { calls: 0 };
	await runWithoutHost(probe("caller_probe", caller));

	await runner.invokeNativeTool("native_probe", {}, { callerContext: caller.context });

	expect(native.calls).toBe(1);
	expect(native.context).toBe(madeContext);
});

it("a hook-wrapped tool in a loop with no host gets no context", async () => {
	const seen: Seen = { calls: 0 };
	const runner = new HookRunner([], CWD, SessionManager.inMemory(CWD), modelRegistry);

	const result = await runWithoutHost(new HookToolWrapper(probe("hooked_probe", seen), runner) as AgentTool);

	expect(text(result)).toBe(RAN);
	expect(seen.calls).toBe(1);
	expect(seen.context).toBeUndefined();
});
