/**
 * Regression: the native edit engine reports a final preview error mid-stream ("Streaming edit preview
 * failed"), the StreamingEditGuard aborts the run, and the whole prompt used to die. The guard now appends
 * the preview diagnostic and re-drives the turn so the model can read the file again and correct the patch.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

/**
 * Streams an `edit` call whose native preview fails (the diff context cannot match the file), then stays
 * open: in production the preview error lands mid-stream, so only the guard's abort can settle the run.
 */
function openFailingEditStream(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const args = { path: "sample.txt", edits: [{ diff: "@@\n-missing\n+replacement\n" }] };
	const toolCall = { type: "toolCall" as const, id: "edit-call-1", name: "edit", arguments: args };
	const partial = assistantMessage([toolCall], { stopReason: "toolUse" });
	stream.push({ type: "start", partial });
	stream.push({ type: "toolcall_start", contentIndex: 0, partial });
	stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial });
	stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
	return stream;
}

/** Finish a plain-text reply after the optional queued-input gate settles. */
function textStream(text: string, after?: Promise<unknown>): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const answer = (): void => {
		const message = assistantMessage(text);
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	};
	if (after === undefined) queueMicrotask(answer);
	else void after.finally(answer);
	return stream;
}

describe("AgentSession streaming edit preview recovery", () => {
	const harness = useSessionHarness();

	/** Run the actual failing native preview and the model turn re-driven with its diagnostic. */
	async function promptPreviewFailure() {
		await Bun.write(path.join(harness.cwd, "sample.txt"), "alpha\n");
		const settings = Settings.isolated({
			"edit.mode": "patch",
			"edit.streamingAbort": true,
			"todo.enabled": false,
			"advisor.enabled": false,
		});
		const editTool = new EditTool(
			{
				cwd: harness.cwd,
				enableLsp: false,
				settings,
				getSessionFile: () => null,
				getArtifactsDir: () => null,
				getSessionId: () => null,
				getPlanModeState: () => undefined,
			} as unknown as ToolSession,
			"patch",
		) as AgentTool;
		const mock = createMockModel({ responses: [{ content: ["Recovered."] }] });
		let calls = 0;
		const { session } = harness.create({
			mock,
			tools: [editTool],
			agent: {
				convertToLlm,
				streamFn: (model, context, options) =>
					calls++ === 0 ? openFailingEditStream() : mock.stream(model, context, options),
			},
			config: { settings },
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "streaming-edit") notices.push(event.message);
		});
		await session.prompt("Fix sample.txt");
		await session.waitForIdle();
		return { session, mock, calls, notices };
	}

	it("aborts the failed preview, then re-drives the model with the diagnostic", async () => {
		const { session, mock, calls, notices } = await promptPreviewFailure();
		expect(calls).toBe(2);
		const recoveryPrompt = mock.calls[0]?.context.messages
			.filter(m => m.role === "developer")
			.map(m => JSON.stringify(m.content))
			.find(text => text.includes("Streaming edit preview failed"));
		expect(recoveryPrompt).toContain("sample.txt");
		expect(recoveryPrompt).toContain("Read the target file again");
		expect(notices.join("\n")).toContain("attempt 1/2");

		const messages = session.agent.state.messages;
		const aborted = messages.find((m): m is AssistantMessage => m.role === "assistant" && m.stopReason === "aborted");
		expect(aborted?.errorMessage).toContain("Streaming edit preview failed");
		// The unexecuted edit call stays paired with its aborted placeholder.
		const placeholder = messages.find(m => m.role === "toolResult" && m.toolCallId === "edit-call-1");
		expect(JSON.stringify(placeholder)).toContain("Tool execution was aborted");
		const recoveryEntry = messages.find(m => m.role === "custom" && m.customType === "streaming-edit-recovery");
		expect(recoveryEntry).toMatchObject({ display: false });
		expect(messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ text: "Recovered." }],
		});
	}, 20_000);

	it("stores the recovery prompt under the timestamp it was sent with", async () => {
		const wallNow = Date.now.bind(Date);
		const clock = vi.spyOn(Date, "now").mockImplementation(() => wallNow() + 1_000);
		try {
			const { session } = await promptPreviewFailure();
			const sent = session.agent.state.messages.find(
				message => message.role === "custom" && message.customType === "streaming-edit-recovery",
			);
			if (!sent) throw new Error("Expected the recovery prompt in agent state");
			const reread = session.sessionManager
				.buildSessionContext()
				.messages.find(message => message.role === "custom" && message.customType === "streaming-edit-recovery");
			expect(reread?.timestamp).toBe(sent.timestamp);
		} finally {
			clock.mockRestore();
		}
	}, 20_000);

	it("ends the hook prompt of a batch prepared in the recovery run with that run", async () => {
		await Bun.write(path.join(harness.cwd, "sample.txt"), "alpha\n");
		const settings = Settings.isolated({
			"edit.mode": "patch",
			"edit.streamingAbort": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"advisor.enabled": false,
		});
		const editTool = new EditTool(
			{
				cwd: harness.cwd,
				enableLsp: false,
				settings,
				getSessionFile: () => null,
				getArtifactsDir: () => null,
				getSessionId: () => null,
				getPlanModeState: () => undefined,
			} as unknown as ToolSession,
			"patch",
		) as AgentTool;
		const model = createMockModel({ provider: "anthropic", id: "claude-streaming-edit-recovery" });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const hookPrompt = "Hook prompt for the queued follow-up.";
		let base = "First base.";
		const contexts: Context[] = [];
		const { session: active } = harness.create({
			model,
			tools: [editTool],
			agent: {
				initialState: { model, systemPrompt: [base], tools: [editTool], messages: [] },
				convertToLlm,
				streamFn: (_model, context) => {
					contexts.push(context);
					if (contexts.length === 1) return openFailingEditStream();
					if (contexts.length === 2) {
						const queued = active.prompt("Follow up.", { streamingBehavior: "followUp" });
						return textStream("Recovered.", queued);
					}
					return textStream("Followed up.");
				},
			},
			config: {
				settings,
				extensionRunner: {
					emitBeforeAgentStart: async () => ({ systemPrompt: [hookPrompt] }),
					emit: async () => undefined,
					hasHandlers: () => false,
					hasHandlersThatMaySwitchModel: () => false,
				} as unknown as ExtensionRunner,
				rebuildSystemPrompt: async () => ({ systemPrompt: [base] }),
			},
		});
		active.yieldQueue.register<string>("delivery", {
			build: ([text]) => ({
				role: "custom",
				customType: "delivery",
				content: text ?? "",
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		active.yieldQueue.enqueue("delivery", "Fix sample.txt");
		await active.waitForIdle();

		expect(contexts).toHaveLength(3);
		expect(contexts[2]?.systemPrompt).toEqual([hookPrompt]);
		base = "Second base.";
		await active.refreshBaseSystemPrompt();
		expect(active.systemPrompt).toEqual(["Second base."]);
	}, 20_000);
});
