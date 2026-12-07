import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { stageTest } from "../deviations";
import "../../../src/ui/styles/tools/task";
import { AgentRegistry, MAIN_AGENT_ID } from "../../../src/registry/agent-registry";
import { resetAgentIdentities } from "../../../src/ui/tools/agent-identity";
import { taskPresenter } from "../../../src/ui/tools/task";
import { registerSubprocessToolView } from "../../../src/ui/tools/task/subprocess-views";
import { checkFlowCase, flowCaseFiles, loadFlowCase } from "../transcript/tool-flows";
import { loadScreenCase, plainToolRows, screenCaseFiles, toolScreenSuite } from "./screens";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { taskResult } from "../../helpers/Ucodingagen10";

/**
 * The fixtures register every agent id they draw, sorted, before any case
 * (subagent colours follow arrival order); `agentColorSlots` records it.
 */
const slots = screenCaseFiles("tools/task")
	.map(
		file =>
			(
				loadScreenCase("tools/task", file).inputs as {
					agentColorSlots?: string[];
				}
			).agentColorSlots,
	)
	.find(Boolean);
// Colour slots are session state: start from the capture's arrivals, not whatever earlier files left.
resetAgentIdentities();
const arrivals = new AgentRegistry();
slots?.forEach((id, index) => {
	if (id !== MAIN_AGENT_ID) arrivals.register({ id, displayName: id, kind: "sub", session: null, createdAt: index });
});

/** The capture's child tool: inline `lint N` (dim), final `lint final N`. */
registerSubprocessToolView<{ n: number }>("lint_case", {
	inline: data => [{ s: "dim", t: `lint ${data.n}` }],
	final: all => all.map(data => `lint final ${data.n}`).join("\n"),
});

toolScreenSuite({ dir: "tools/task", name: "task", presenter: taskPresenter });

/** transcript/tool/task: rows only; the native tree is a listed deviation (the capture described the generic card). */
const flowFiles = flowCaseFiles("task");
describe.skipIf(flowFiles.length === 0)("transcript/tool/task corpus", () => {
	for (const file of flowFiles) {
		const results = checkFlowCase(loadFlowCase("task", file));
		for (const result of results) stageTest("transcript/tool/task", file, result);
	}
});

/**
 * A TASK result saved by the abort and synthetic paths carries details without
 * a `results` array; resuming a session holding one crashed the transcript.
 * The card shows the cancellation text cleaned, with the home path shortened.
 */
test("a saved task result without results paints the cancellation text", () => {
	const home = os.homedir();
	const call = new ToolCall({ id: "call_task_saved", name: "task", args: { i: "saved task" } });
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [
				{
					type: "text",
					text: `Tool was not executed: ${home}/.omp/settings.json is unreadable\t(raw)`,
				},
			],
			details: {},
			isError: true,
		},
		false,
	);
	const rendered = plainToolRows(call, corpusEnvironment("dark")).join("\n");
	expect(rendered).toContain("Tool was not executed");
	expect(rendered).toContain("~/.omp/settings.json");
	expect(rendered).not.toContain(home);
	expect(rendered).not.toContain("\t");
});

test.each([
	["initial", "SYSTEM WARNING: Subagent exited without calling yield tool after 3 reminders."],
	["wake", "SYSTEM WARNING: Structured subagent replied without calling yield."],
] as const)("renders metadata-backed %s warnings in terminal and native task cards", (missingYield, warning) => {
	createRoot(dispose => {
		try {
			const env = corpusEnvironment("dark");
			for (const exitCode of [0, 1]) {
				const output = exitCode === 0 ? `${warning}\n\nreport` : warning;
				const call = new ToolCall({
					id: `task-${missingYield}-${exitCode}`,
					name: "task",
					presenter: taskPresenter,
				});
				call.setExpanded(true);
				call.updateResult(
					{
						content: [],
						details: {
							projectAgentsDir: null,
							results: [taskResult("WarningAgent", "task", { output, missingYield, exitCode })],
							totalDurationMs: 1,
						},
					},
					false,
				);
				const node = ToolBlock({ call });
				if (!isUiNode(node)) throw new Error("Expected a task tool node");
				const native = JSON.stringify(describeTree(node, env, 200));
				const terminal = plainToolRows(call, env, 200).join("\n");

				expect(native).toContain(warning);
				expect(terminal).toContain(warning);
				expect(native.split(warning).length - 1).toBe(1);
				expect(terminal.split(warning).length - 1).toBe(1);
				expect(native).toContain(exitCode === 0 ? "1 succeeded" : "1 failed");
				expect(terminal).toContain(exitCode === 0 ? "1 succeeded" : "1 failed");
				if (exitCode === 0) {
					expect(native).toContain('"text":"warning"');
					expect(terminal).toContain("warning");
				}
			}
		} finally {
			dispose();
		}
	});
});

test("does not infer task warning status from report text in either view", () => {
	createRoot(dispose => {
		try {
			const env = corpusEnvironment("dark");
			const warning = "SYSTEM WARNING: Subagent exited without calling yield tool after 3 reminders.";
			const call = new ToolCall({ id: "task-ordinary-report", name: "task", presenter: taskPresenter });
			call.setExpanded(true);
			call.updateResult(
				{
					content: [],
					details: {
						projectAgentsDir: null,
						results: [taskResult("ReportAgent", "task", { output: `${warning}\n\nordinary yielded report` })],
						totalDurationMs: 1,
					},
				},
				false,
			);
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("Expected a task tool node");
			const native = JSON.stringify(describeTree(node, env, 200));
			const terminal = plainToolRows(call, env, 200).join("\n");
			expect(native).toContain(warning);
			expect(native).not.toContain('"text":"warning"');
			expect(native).not.toContain('"role":"omp.tool.error"');
			expect(terminal).toContain(warning);
			expect(terminal).toContain("done");
			expect(terminal).toContain("1 succeeded");
		} finally {
			dispose();
		}
	});
});
