import { expect, test } from "bun:test";
import * as os from "node:os";
<<<<<<< HEAD
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
||||||| 571236a1085b
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { stageTest } from "../deviations";
=======
import { createRoot, isUiNode, resolveChildren } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { stageTest } from "../deviations";
>>>>>>> 899836acd5f0
import "../../../src/ui/styles/tools/task";
<<<<<<< HEAD
import "../../../src/ui/tools/task";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";
||||||| 571236a1085b
import { AgentRegistry, MAIN_AGENT_ID } from "../../../src/registry/agent-registry";
import { resetAgentIdentities } from "../../../src/ui/tools/agent-identity";
import { taskPresenter } from "../../../src/ui/tools/task";
import { registerSubprocessToolView } from "../../../src/ui/tools/task/subprocess-views";
import { checkFlowCase, flowCaseFiles, loadFlowCase } from "../transcript/tool-flows";
import { loadScreenCase, plainToolRows, screenCaseFiles, toolScreenSuite } from "./screens";
import { ToolCall } from "../../../src/ui/transcript/tool-block";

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
=======
import { AgentRegistry, MAIN_AGENT_ID } from "../../../src/registry/agent-registry";
import { resetAgentIdentities } from "../../../src/ui/tools/agent-identity";
import { taskPresenter } from "../../../src/ui/tools/task";
import { registerSubprocessToolView } from "../../../src/ui/tools/task/subprocess-views";
import { checkFlowCase, flowCaseFiles, loadFlowCase } from "../transcript/tool-flows";
import { loadScreenCase, plainToolRows, screenCaseFiles, toolScreenSuite } from "./screens";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import type { AgentProgress, SingleResult, TaskToolDetails } from "../../../src/task/task-details";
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
>>>>>>> 899836acd5f0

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

const CREDIT_REASON = "Your credit balance is too low to access the Anthropic API.";
const CREDIT_PROVIDER_ERROR = `400 ${JSON.stringify({
	type: "error",
	error: { type: "invalid_request_error", message: CREDIT_REASON },
})}`;
const CREDIT_DISPLAY_ERROR = `${CREDIT_PROVIDER_ERROR}\nraw-http-request=/tmp/omp\nlogs/http-400-requests/1.json`;

function retryProgress(fields: Partial<AgentProgress>): AgentProgress {
	return {
		index: 0,
		id: "Retrying",
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "repair",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...fields,
	};
}

function retryTaskSnapshot(details: TaskToolDetails, expanded = false, isPartial = true) {
	return createRoot(dispose => {
		try {
			const env = corpusEnvironment("dark");
			const result = { content: [], details };
			const call = new ToolCall({ id: "call_task_retry", name: "task", args: { i: "repair" } });
			call.setExecutionStarted();
			call.updateResult(result, isPartial);
			call.setExpanded(expanded);
			const rows = plainToolRows(call, env, 400).join("\n");
			const view = taskPresenter.result!(result, {
				expanded,
				isPartial,
				argsComplete: true,
				executionStarted: true,
				renderContext: { nowMs: 4_000 },
			});
			const native = JSON.stringify(resolveChildren(view?.body)().map(node => describeTree(node, env)));
			return { rows, native };
		} finally {
			dispose();
		}
	});
}

test("shortens current and recent path arguments without rewriting search patterns", () => {
	const home = os.homedir();
	const file = `${home}/private/file`;
	// The preview is bounded to 40 cells, so a long home leaves only the pattern's prefix visible.
	for (const [key, recent, args, expected] of [
		["file_path", false, file, "~/private/file"],
		["path", true, file, "~/private/file"],
		["command", false, `cat <${file}`, "cat <~/private/file"],
		["task", false, `Inspect ${file}`, "Inspect ~/private/file"],
		["prompt", false, `Explain ${file}`, "Explain ~/private/file"],
		["pattern", false, file, file.slice(0, 30)],
	] as const) {
		const progress = retryProgress(
			recent
				? { recentTools: [{ tool: "read", args, argsKey: key, endMs: 1 }] }
				: { currentTool: "read", currentToolArgs: args, currentToolArgsKey: key },
		);
		const { rows } = retryTaskSnapshot({
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress: [progress],
		});
		expect(rows).toContain(expected);
		if (key !== "pattern") expect(rows).not.toContain(home);
	}
});

test("waiting task rows and native retry props name the provider reason, not its envelope", () => {
	const { rows, native } = retryTaskSnapshot({
		projectAgentsDir: null,
		results: [],
		totalDurationMs: 0,
		progress: [
			retryProgress({
				retryState: {
					attempt: 3,
					maxAttempts: 10,
					delayMs: 30_000,
					startedAtMs: Date.now(),
					errorMessage: CREDIT_PROVIDER_ERROR,
				},
			}),
		],
	});
	expect(rows).toMatch(/retrying 3\/10 in [\d.]+s: 400 Your credit balance is too low/);
	expect(rows).not.toContain("invalid_request_error");
	expect(native).toContain(`"error":"400 ${CREDIT_REASON}"`);
	expect(native).not.toContain("invalid_request_error");
});

test("exhausted live task rows and native failures name the provider reason", () => {
	const { rows, native } = retryTaskSnapshot({
		projectAgentsDir: null,
		results: [],
		totalDurationMs: 0,
		progress: [
			retryProgress({
				status: "failed",
				retryFailure: { attempt: 10, errorMessage: CREDIT_PROVIDER_ERROR },
			}),
		],
	});
	for (const text of [rows, native]) {
		expect(text).toContain("auto-retry gave up after 10 attempts: 400 Your credit balance is too low");
		expect(text).not.toContain("invalid_request_error");
	}
});

test.each([false, true])("settled retry failures keep full diagnostics only when expanded=%s", expanded => {
	const failed: SingleResult = {
		index: 0,
		id: "Failed",
		agent: "task",
		agentSource: "bundled",
		task: "repair",
		exitCode: 1,
		output: "",
		stderr: "",
		truncated: false,
		durationMs: 0,
		tokens: 0,
		requests: 0,
		error: CREDIT_DISPLAY_ERROR,
		retryFailure: { attempt: 10, errorMessage: CREDIT_PROVIDER_ERROR },
	};
	const { rows, native } = retryTaskSnapshot(
		{
			projectAgentsDir: null,
			results: [failed],
			totalDurationMs: 0,
		},
		expanded,
		false,
	);
	for (const text of [rows, native]) {
		expect(text).toContain("auto-retry gave up after 10 attempts: 400 Your credit balance is too low");
		if (expanded) {
			expect(text).toContain("raw-http-request=/tmp/omp");
			expect(text).toContain("http-400-requests/1.json");
		} else {
			expect(text).not.toContain("invalid_request_error");
			expect(text).not.toContain("raw-http-request=");
		}
	}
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
