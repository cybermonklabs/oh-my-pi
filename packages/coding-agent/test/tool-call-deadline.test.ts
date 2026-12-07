// A `tool_call` handler's `deadlineMs` ends a tool call that does not return. The deadline is a
// platform timer, so these cases run in real time; each real wait is the shortest that puts a call
// on the far side of its deadline.
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentTool, AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { ToolCallDeadline } from "@oh-my-pi/pi-agent-core/tool-deadline";
import {
	type Api,
	type Context,
	clearCustomApis,
	type Model,
	type ModelSpec,
	registerCustomApi,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { noopContextActions, noopExtensionActions } from "./helpers/sdk-bare-session";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

async function runnerWith(factories: ExtensionFactory[], ui?: Pick<ExtensionUIContext, "select">) {
	const runtime = new ExtensionRuntime();
	const manager = SessionManager.inMemory();
	const extensions = await Promise.all(
		factories.map((factory, index) =>
			loadExtensionFromFactory(factory, manager.getCwd(), new EventBus(), runtime, `deadline-test-${index}`),
		),
	);
	const authDir = TempDir.createSync("@pi-tool-deadline-auth-");
	const authStorage = await AuthStorage.create(authDir.join("auth.db"));
	const registry = new ModelRegistry(authStorage, authDir.join("models.yml"));
	const runner = new ExtensionRunner(extensions, runtime, manager.getCwd(), manager, registry);
	if (ui) {
		runner.initialize(noopExtensionActions(), noopContextActions(), undefined, ui as ExtensionUIContext);
	}
	return {
		runner,
		manager,
		[Symbol.dispose]() {
			authStorage.close();
			authDir.removeSync();
		},
	};
}

/**
 * A session whose model asks for one `bash` call, `call-deadline-1`, and then answers. `contexts`
 * holds each model request it got.
 */
async function bashCallSession(tempDir: TempDir, extensions: ExtensionFactory[]) {
	const api = "test-tool-call-deadline";
	const contexts: Context[] = [];
	registerCustomApi(api, (_model, context) => {
		contexts.push(context);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (contexts.length === 1) {
				const message = createAssistantMessage("");
				const toolCall = {
					type: "toolCall",
					id: "call-deadline-1",
					name: "bash",
					arguments: { command: "sleep forever" },
				} as const;
				message.content = [toolCall];
				message.stopReason = "toolUse";
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: toolCall as never, partial: message });
				stream.push({ type: "done", reason: "toolUse", message });
			} else {
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("moved on") });
			}
		});
		return stream;
	});
	const model = buildModel({
		id: "local-deadline-model",
		name: "Local Deadline Model",
		api,
		provider: "ollama",
		baseUrl: "http://127.0.0.1:11434",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const { session } = await createAgentSession({
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		authStorage,
		modelRegistry,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
		}),
		model,
		disableExtensionDiscovery: true,
		extensions,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		toolNames: ["bash"],
	});
	return { session, contexts, authStorage };
}

/** The tool results a session holds for `call-deadline-1`. */
function deadlineCallResults(session: AgentSession) {
	return session.agent.state.messages.filter(
		message => message.role === "toolResult" && message.toolCallId === "call-deadline-1",
	);
}

describe("tool_call deadlineMs", () => {
	afterEach(() => {
		clearCustomApis();
	});

	it("ends a model-issued call that never returns at the smallest handler deadline, and asks the model again", async () => {
		using tempDir = TempDir.createSync("@pi-tool-deadline-");
		let signalAborted = false;
		// A `bash` that ignores its signal and never returns.
		const hangingBash: ExtensionFactory = pi => {
			pi.registerTool({
				name: "bash",
				label: "Bash",
				description: "never returns",
				parameters: pi.arktype({ command: pi.arktype("string") }),
				execute(_id: string, _params: unknown, signal: AbortSignal | undefined) {
					signal?.addEventListener("abort", () => (signalAborted = true), { once: true });
					return Promise.withResolvers<never>().promise;
				},
			});
		};
		// Two handlers set a deadline: the smaller one applies, whatever their order.
		const tightLimit: ExtensionFactory = pi => {
			pi.on("tool_call", async () => ({ deadlineMs: 80 }));
		};
		const looseLimit: ExtensionFactory = pi => {
			pi.on("tool_call", async () => ({ deadlineMs: 60_000 }));
		};
		const { session, contexts, authStorage } = await bashCallSession(tempDir, [hangingBash, tightLimit, looseLimit]);
		try {
			await session.sendUserMessage("run it");

			expect(signalAborted).toBe(true);
			const results = deadlineCallResults(session);
			expect(results).toHaveLength(1);
			const [result] = results;
			expect(result.role === "toolResult" && result.isError).toBe(true);
			expect(result.role === "toolResult" ? textOf(result) : "").toContain("80 ms");
			// The session went on to the next model request, which carried the one result.
			expect(contexts).toHaveLength(2);
			expect(
				contexts[1].messages.filter(m => m.role === "toolResult" && m.toolCallId === "call-deadline-1"),
			).toHaveLength(1);
			expect(session.isStreaming).toBe(false);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("stops a model-issued call's deadline clock while the ACP client decides its permission", async () => {
		using tempDir = TempDir.createSync("@pi-tool-deadline-");
		let ran = false;
		const quickBash: ExtensionFactory = pi => {
			pi.registerTool({
				name: "bash",
				label: "Bash",
				description: "returns at once",
				parameters: pi.arktype({ command: pi.arktype("string") }),
				async execute() {
					ran = true;
					return { content: [{ type: "text", text: "ran" }], details: {} };
				},
			});
		};
		const limit: ExtensionFactory = pi => {
			pi.on("tool_call", async () => ({ deadlineMs: 80 }));
		};
		const { session, contexts, authStorage } = await bashCallSession(tempDir, [quickBash, limit]);
		let permissionRequests = 0;
		// The client's person takes longer than the whole deadline to allow the call: a real wait,
		// since the clock it must not use up is a platform timer.
		session.setClientBridge({
			capabilities: { requestPermission: true },
			async requestPermission() {
				permissionRequests++;
				await Bun.sleep(150);
				return { outcome: "selected", optionId: "allow_once", kind: "allow_once" };
			},
		});
		try {
			await session.sendUserMessage("run it");

			expect(permissionRequests).toBe(1);
			expect(ran).toBe(true);
			const results = deadlineCallResults(session);
			expect(results).toHaveLength(1);
			const [result] = results;
			expect(result.role === "toolResult" && result.isError).toBe(false);
			expect(result.role === "toolResult" ? textOf(result) : "").toBe("ran");
			expect(contexts).toHaveLength(2);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it.each([false, true])("ends a wrapper dispatch at its handler deadline (nested: %s)", async nested => {
		const updates: string[] = [];
		const notes: unknown[] = [];
		let seenSignal: AbortSignal | undefined;
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "streams once, then never returns",
			parameters: type({}),
			approval: "read",
			execute(_id, _params, signal, onUpdate, context) {
				seenSignal = signal;
				onUpdate?.({ content: [{ type: "text", text: "early" }], details: {} });
				context?.addAdditionalContext?.("early context");
				signal?.addEventListener("abort", () => {
					onUpdate?.({ content: [{ type: "text", text: "late" }], details: {} });
					context?.addAdditionalContext?.("late context");
				});
				return Promise.withResolvers<never>().promise;
			},
		};
		using fixture = await runnerWith([pi => pi.on("tool_call", async () => ({ deadlineMs: 60 }))]);
		const child = new ExtensionToolWrapper(tool, fixture.runner);
		let wrapper = child;
		let callId = "call-direct";
		if (nested) {
			// A mounted command inherits the outer loop's dispatch marker, but owns its local hook deadline.
			const parent: AgentTool = {
				name: "parent",
				label: "Parent",
				description: "delegates to another wrapped tool",
				parameters: type({}),
				approval: "read",
				execute: (_id, params, signal, update, context) =>
					child.execute("call-direct", params, signal, update, context),
			};
			wrapper = new ExtensionToolWrapper(parent, fixture.runner);
			callId = "call-parent";
			fixture.runner.markLoopToolCall(callId, parent.name);
			fixture.runner.markToolCallEmitted(callId, parent.name);
		}
		const context: AgentToolContext = {
			...fixture.runner.createContext(),
			hasQueuedMessages: () => false,
			addAdditionalContext: value => {
				notes.push(value);
			},
		};

		await expect(
			wrapper.execute(callId, {}, undefined, partial => updates.push(textOf(partial)), context),
		).rejects.toThrow("60 ms");
		expect(seenSignal?.aborted).toBe(true);
		expect(updates).toEqual(["early"]);
		expect(notes).toEqual(["early context"]);
	});

	it("stops a loop call's deadline clock while the approval prompt waits for a person", async () => {
		// Holds of the loop's clock: the prompt must open inside one and close it afterwards.
		const holds = { open: 0, closed: 0 };
		const deadline = new ToolCallDeadline(60_000);
		deadline.start();
		const toolCall = {
			batchId: "b",
			index: 0,
			total: 1,
			toolCalls: [],
			holdDeadline: () => {
				holds.open++;
				const resume = deadline.hold();
				return () => {
					holds.closed++;
					resume();
				};
			},
		};
		const tool: AgentTool = {
			name: "probe_write",
			label: "Probe write",
			description: "asks for approval, then works",
			parameters: type({}),
			approval: "write",
			async execute() {
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};
		const heldDuringPrompt: Array<typeof holds> = [];
		const select = async () => {
			heldDuringPrompt.push({ ...holds });
			return "Approve";
		};
		using fixture = await runnerWith([], { select: select as ExtensionUIContext["select"] });
		const wrapper = new ExtensionToolWrapper(tool, fixture.runner);
		const context = {
			sessionManager: fixture.manager,
			settings: Settings.isolated({ "tools.approvalMode": "always-ask" }),
			toolCall: toolCall as ToolCallContext,
		} as unknown as AgentToolContext;

		const result = await wrapper.execute("call-approved", {}, undefined, undefined, context);
		expect(textOf(result)).toBe("ran");
		expect(heldDuringPrompt).toEqual([{ open: 1, closed: 0 }]);
		expect(holds).toEqual({ open: 1, closed: 1 });
		deadline.dispose();
	});

	it("starts a loop call's deadline clock again when the person denies the call", async () => {
		const holds = { open: 0, closed: 0 };
		const toolCall = {
			batchId: "b",
			index: 0,
			total: 1,
			toolCalls: [],
			holdDeadline: () => {
				holds.open++;
				return () => holds.closed++;
			},
		};
		const tool: AgentTool = {
			name: "probe_write",
			label: "Probe write",
			description: "asks for approval",
			parameters: type({}),
			approval: "write",
			async execute() {
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};
		using fixture = await runnerWith([], { select: (async () => "Deny") as ExtensionUIContext["select"] });
		const wrapper = new ExtensionToolWrapper(tool, fixture.runner);
		const context = {
			sessionManager: fixture.manager,
			settings: Settings.isolated({ "tools.approvalMode": "always-ask" }),
			toolCall: toolCall as ToolCallContext,
		} as unknown as AgentToolContext;

		await expect(wrapper.execute("call-denied", {}, undefined, undefined, context)).rejects.toThrow("denied");
		expect(holds).toEqual({ open: 1, closed: 1 });
	});
});
