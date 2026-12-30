// A `tool_call` handler's `deadlineMs` ends a tool call that does not return. The deadline is a
// platform timer, so these cases run in real time; each real wait is the shortest that puts a call
// on the far side of its deadline.
import { afterEach, describe, expect, it } from "bun:test";
import {
	type AgentEvent,
	type AgentTool,
	type AgentToolContext,
	agentLoop,
	type ToolCallContext,
} from "@oh-my-pi/pi-agent-core";
import { ToolCallDeadline } from "@oh-my-pi/pi-agent-core/tool-deadline";
import {
	type Api,
	type Context,
	clearCustomApis,
	type Message,
	type Model,
	type ModelSpec,
	registerCustomApi,
} from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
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
import { earlierCalls, OBSERVED_BY } from "@oh-my-pi/pi-coding-agent/tools/earlier-calls";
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
 * A session whose model asks for one call of `toolName`, `call-deadline-1`, and then answers.
 * `contexts` holds each model request it got.
 */
async function oneCallSession(
	tempDir: TempDir,
	extensions: ExtensionFactory[],
	{ toolName = "bash", settings = {} }: { toolName?: string; settings?: Record<string, unknown> } = {},
) {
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
					name: toolName,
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
			...settings,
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
		toolNames: [toolName],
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
		const { session, contexts, authStorage } = await oneCallSession(tempDir, [hangingBash, tightLimit, looseLimit]);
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

	it.each([
		{ gate: "the session's ACP gate", toolName: "bash", settings: {} },
		{ gate: "the extension wrapper", toolName: "probe_write", settings: { "tools.approvalMode": "always-ask" } },
	])(
		"stops a model-issued call's deadline clock while the ACP client decides its permission through $gate",
		async ({ toolName, settings }) => {
			using tempDir = TempDir.createSync("@pi-tool-deadline-");
			let ran = false;
			const quickTool: ExtensionFactory = pi => {
				pi.registerTool({
					name: toolName,
					label: "Quick",
					description: "returns at once",
					parameters: pi.arktype({ command: pi.arktype("string") }),
					approval: "write",
					async execute() {
						ran = true;
						return { content: [{ type: "text", text: "ran" }], details: {} };
					},
				});
			};
			const limit: ExtensionFactory = pi => {
				pi.on("tool_call", async () => ({ deadlineMs: 80 }));
			};
			const { session, contexts, authStorage } = await oneCallSession(tempDir, [quickTool, limit], {
				toolName,
				settings,
			});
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
		},
	);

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

	it.each(["finishes", "hangs", "is canceled"] as const)(
		"excludes inherited effect-order waits from a nested wrapper's deadline when it %s",
		async outcome => {
			const readQueued = Promise.withResolvers<void>();
			const releaseEffect = Promise.withResolvers<void>();
			const parentEnded = Promise.withResolvers<void>();
			const cancellation = new AbortController();
			const phases: string[] = [];
			const localCalls: string[] = [];
			let value = "before";
			let nestedSignal: AbortSignal | undefined;
			let parentSignal: AbortSignal | undefined;
			const read: AgentTool = {
				name: "nested_read",
				label: "Nested read",
				description: "Reads the preceding effect's value, then optionally hangs",
				parameters: type({}),
				approval: "read",
				async execute(_id, _params, signal, _update, context) {
					nestedSignal = signal;
					const earlier = earlierCalls(context, signal, OBSERVED_BY.read);
					readQueued.resolve();
					if (earlier) await earlier;
					signal?.throwIfAborted();
					phases.push("read started");
					await Bun.sleep(20);
					if (outcome === "hangs") return Promise.withResolvers<never>().promise;
					return { content: [{ type: "text", text: value }], details: {} };
				},
			};
			using fixture = await runnerWith([
				pi =>
					pi.on("tool_call", async event => {
						localCalls.push(event.toolName);
						return { deadlineMs: 60 };
					}),
			]);
			const child = new ExtensionToolWrapper(read, fixture.runner);
			const parent: AgentTool = {
				name: "parent",
				label: "Parent",
				description: "Delegates a mounted tool command with the inherited loop context",
				parameters: type({}),
				approval: "read",
				execute(_id, params, signal, update, context) {
					parentSignal = signal;
					return child.execute("call-nested", params, signal, update, context);
				},
			};
			const exec: AgentTool = {
				name: "exec",
				label: "Exec",
				description: "Changes the value when its effect is released",
				parameters: type({}),
				effect: "exec",
				async execute() {
					await releaseEffect.promise;
					value = "after";
					phases.push("effect finished");
					return { content: [{ type: "text", text: "changed" }], details: {} };
				},
			};
			const mock = createMockModel({
				responses: [
					{
						content: [
							{ type: "toolCall", id: "call-exec", name: "exec", arguments: {} },
							{ type: "toolCall", id: "call-parent", name: "parent", arguments: {} },
						],
					},
					{ content: ["done"] },
				],
			});
			const loop = agentLoop(
				[{ role: "user", content: "go", timestamp: Date.now() }],
				{ systemPrompt: [""], messages: [], tools: [exec, new ExtensionToolWrapper(parent, fixture.runner)] },
				{
					model: mock.model,
					convertToLlm: messages =>
						messages.filter(
							message =>
								message.role === "user" || message.role === "assistant" || message.role === "toolResult",
						) as Message[],
					// No passive-context sink: queue exclusion must not depend on one being present.
					getToolContext: toolCall => ({
						...fixture.runner.createContext(),
						hasQueuedMessages: () => false,
						toolCall,
					}),
					beforeToolCall: ({ toolCall }) => {
						if (toolCall.name !== parent.name) return;
						fixture.runner.markLoopToolCall(toolCall.id, toolCall.name);
						fixture.runner.markToolCallEmitted(toolCall.id, toolCall.name);
						return { deadlineMs: 80 };
					},
				},
				cancellation.signal,
				mock.stream,
			);
			const events: AgentEvent[] = [];
			const finished = (async () => {
				for await (const event of loop) {
					events.push(event);
					if (event.type === "tool_execution_end" && event.toolCallId === "call-parent") parentEnded.resolve();
				}
				return loop.result();
			})();
			try {
				await readQueued.promise;
				if (outcome === "is canceled") {
					cancellation.abort(new Error("cancel nested queue wait"));
				} else {
					// Exercise the platform clocks: the queued wait exceeds both the local and outer deadlines.
					await Bun.sleep(150);
					releaseEffect.resolve();
				}
				await parentEnded.promise;
				const ends = events.filter(
					(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
						event.type === "tool_execution_end" && event.toolCallId === "call-parent",
				);
				expect(ends).toHaveLength(1);
				expect(ends[0].isError).toBe(outcome !== "finishes");
				expect(nestedSignal?.aborted).toBe(outcome !== "finishes");
				expect(parentSignal?.aborted).toBe(outcome === "is canceled");
				expect(localCalls).toEqual(["nested_read"]);
				if (outcome === "is canceled") {
					// The predecessor is still pending: the nested call must cancel independently.
					expect(phases).toEqual([]);
					expect(textOf(ends[0].result)).toContain("cancel nested queue wait");
				} else {
					expect(phases).toEqual(["effect finished", "read started"]);
					if (outcome === "finishes") expect(textOf(ends[0].result)).toBe("after");
					else expect(textOf(ends[0].result)).toContain("60 ms");
				}
			} finally {
				releaseEffect.resolve();
				await finished;
			}
			const messages = await finished;
			expect(
				messages.filter(message => message.role === "toolResult" && message.toolCallId === "call-parent"),
			).toHaveLength(1);
			expect(mock.calls).toHaveLength(2);
			if (outcome === "is canceled") {
				// The loop opens a final stream with the aborted signal to emit its abort boundary.
				expect(mock.calls[1].options?.signal?.aborted).toBe(true);
				expect(messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [],
					stopReason: "aborted",
					errorMessage: "cancel nested queue wait",
				});
			}
		},
	);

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
