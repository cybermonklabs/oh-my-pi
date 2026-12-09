import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { InteractiveModeContext, SessionPickHandler } from "@oh-my-pi/pi-coding-agent/modes/types";
import { sanitizeErrorLine } from "@oh-my-pi/pi-coding-agent/modes/view-model/chrome/error-block";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { BUILTIN_LIFECYCLE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-lifecycle";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import * as seanceResolver from "@oh-my-pi/pi-coding-agent/task/seance";
import type { SingleResult, TaskParams, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

const command = BUILTIN_LIFECYCLE_SLASH_COMMANDS.find(candidate => candidate.name === "seance");
const source: SessionInfo = {
	path: "/repo/.omp/sessions/source.jsonl",
	id: "source-session",
	cwd: "/repo",
	created: new Date(1),
	modified: new Date(2),
	messageCount: 1,
	size: 16,
	firstMessage: "Continue the previous investigation",
	allMessagesText: "Continue the previous investigation",
};

async function runSeanceCommand(ctx: InteractiveModeContext, args: string): Promise<void> {
	if (!command?.handleTui) throw new Error("/seance TUI handler is not registered");
	await command.handleTui({ name: "seance", args, text: `/seance ${args}` }, { ctx });
}

function registerTaskTool(ctx: InteractiveModeContext, execute: AgentTool["execute"]): void {
	ctx.session.agent.state.tools = [{ name: "task", execute } as unknown as AgentTool];
}

function taskResult(details: Partial<TaskToolDetails>, text = ""): AgentToolResult<TaskToolDetails> {
	return {
		content: text ? [{ type: "text", text }] : [],
		details: { projectAgentsDir: null, results: [], totalDurationMs: 0, ...details },
	};
}

beforeEach(() => {
	const seanceAgent = getBundledAgent("seance");
	if (!seanceAgent) throw new Error("Expected the bundled seance agent");
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [seanceAgent], projectAgentsDir: null });
	vi.spyOn(seanceResolver, "resolveSeanceSource").mockResolvedValue({
		file: source.path,
		id: source.id,
		modelSelectors: [],
	});
});

afterEach(() => vi.restoreAllMocks());

describe("/seance", () => {
	it("opens a one-off model picker for a picked source without a saved model", async () => {
		const ctx = createInteractiveModeContext();
		let selected: SessionPickHandler | undefined;
		ctx.showSessionSelector = vi.fn((_foreign, onSelect) => {
			selected = onSelect;
		});
		ctx.showHookSelector = vi.fn();
		ctx.showModelSelector = vi.fn();
		await runSeanceCommand(ctx, "");
		if (!selected) throw new Error("Expected a source picker callback");
		await selected(source);
		expect(ctx.showHookSelector).not.toHaveBeenCalled();
		expect(ctx.showModelSelector).toHaveBeenCalledWith(expect.objectContaining({ selectOnly: expect.anything() }));
	});

	it("offers the saved model for a picked source, with cancellation leaving the host and model unchanged", async () => {
		vi.spyOn(seanceResolver, "resolveSeanceSource").mockResolvedValue({
			file: source.path,
			id: source.id,
			modelSelectors: ["openai/saved-model"],
		});
		const ctx = createInteractiveModeContext();
		let selected: SessionPickHandler | undefined;
		ctx.showSessionSelector = vi.fn((_foreign, onSelect) => {
			selected = onSelect;
		});
		ctx.showHookSelector = vi.fn(async () => undefined);
		ctx.showModelSelector = vi.fn();
		const execute = vi.fn(async () => taskResult({}));
		registerTaskTool(ctx, execute);
		await runSeanceCommand(ctx, "");
		if (!selected) throw new Error("Expected a source picker callback");
		await selected(source);
		expect(ctx.showHookSelector).toHaveBeenCalled();
		expect(ctx.showModelSelector).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it.each([
		{
			label: "completed IDs and model",
			progress: [["progress-id", "openai/actual-model"]],
			settled: ["result-id", "openai/actual-model"],
			expected: ["progress-id", "result-id", "openai/actual-model"],
		},
		{
			label: "latest defined streamed model",
			progress: [["streamed-id", "anthropic/primary"], ["streamed-id", "openai/latest"], ["streamed-id"]],
			settled: ["settled-id"],
			expected: ["openai/latest", "settled-id"],
		},
		{
			label: "settled fallback over primary",
			progress: [["fallback-id", "anthropic/primary"]],
			settled: ["fallback-id", "openai/settled-fallback"],
			expected: ["openai/settled-fallback"],
		},
	])("bypasses pickers for an override and reports $label", async ({ progress, settled, expected }) => {
		const ctx = createInteractiveModeContext();
		ctx.showSessionSelector = vi.fn();
		ctx.showHookSelector = vi.fn();
		ctx.showModelSelector = vi.fn();
		const execute = vi.fn(
			async (
				_callId: string,
				params: TaskParams,
				_signal?: AbortSignal,
				onUpdate?: (partial: AgentToolResult<TaskToolDetails>) => void,
			) => {
				expect(params).toMatchObject({ agent: "seance", sourceSession: source.path, model: "openai/requested" });
				for (const [id, resolvedModel] of progress) {
					onUpdate?.(taskResult({ progress: [{ id, resolvedModel } as never] }));
				}
				return taskResult({ results: [{ id: settled[0], exitCode: 0, resolvedModel: settled[1] } as never] });
			},
		);
		registerTaskTool(ctx, execute as AgentTool["execute"]);
		await runSeanceCommand(ctx, `${source.path} --model openai/requested`);
		expect(ctx.showSessionSelector).not.toHaveBeenCalled();
		expect(ctx.showHookSelector).not.toHaveBeenCalled();
		expect(ctx.showModelSelector).not.toHaveBeenCalled();
		for (const value of expected) expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining(value));
		expect(ctx.showStatus).not.toHaveBeenCalledWith(expect.stringContaining("anthropic/primary"));
	});

	it("surfaces async progress IDs and the resolved model", async () => {
		const ctx = createInteractiveModeContext();
		const snapshot = taskResult({
			async: { state: "running", jobId: "seance-job", type: "task" },
			progress: [{ id: "live-seance-id", resolvedModel: "anthropic/actual-model" } as never],
		});
		registerTaskTool(
			ctx,
			vi.fn(async () => snapshot),
		);
		await runSeanceCommand(ctx, `${source.path} --model openai/requested`);
		for (const value of ["Seance running", "live-seance-id", "anthropic/actual-model"]) {
			expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining(value));
		}
	});

	it("reports zero-exit aborted results as failures with their abort reason", async () => {
		const ctx = createInteractiveModeContext();
		const abortReason = "Consultation stopped because the source is unavailable";
		const aborted: SingleResult = {
			index: 0,
			id: "aborted-id",
			agent: "seance",
			agentSource: "bundled",
			task: "Historical consultation",
			exitCode: 0,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 0,
			tokens: 0,
			requests: 1,
			aborted: true,
			abortReason,
		};
		registerTaskTool(
			ctx,
			vi.fn(async () =>
				taskResult({ results: [aborted] }, formatTaskResultSummary(aborted, { totalDurationMs: 0 })),
			),
		);
		await runSeanceCommand(ctx, `${source.path} --model openai/requested`);
		expect(ctx.showError).toHaveBeenCalledWith(sanitizeErrorLine(abortReason));
		expect(ctx.showStatus).not.toHaveBeenCalledWith(expect.stringContaining("Seance completed"));
	});

	it("shows preflight content and sanitizes thrown executor errors", async () => {
		const ctx = createInteractiveModeContext();
		const preflight = "Source session is missing\n\u001b[31m";
		registerTaskTool(
			ctx,
			vi.fn(async () => taskResult({}, preflight)),
		);
		await runSeanceCommand(ctx, `${source.path} --model openai/model`);
		expect(ctx.showError).toHaveBeenCalledWith(sanitizeErrorLine(preflight));
		const thrown = new Error("Session fork failed\n\u001b[31m");
		registerTaskTool(
			ctx,
			vi.fn(async () => {
				throw thrown;
			}),
		);
		await runSeanceCommand(ctx, `${source.path} --model openai/model`);
		expect(ctx.showError).toHaveBeenCalledWith(sanitizeErrorLine(thrown));
	});

	it.each(["--model", "source --model a/b --model c/d", "--unknown", "first second"])(
		"refuses invalid arguments before selecting or dispatching: %s",
		async args => {
			const ctx = createInteractiveModeContext();
			const execute = vi.fn(async () => taskResult({}));
			registerTaskTool(ctx, execute);
			await runSeanceCommand(ctx, args);
			expect(ctx.showError).toHaveBeenCalled();
			expect(execute).not.toHaveBeenCalled();
		},
	);
});
