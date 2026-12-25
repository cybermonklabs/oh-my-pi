import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Component, Text } from "@oh-my-pi/pi-tui";
import { resetSettingsForTest, Settings, settings } from "../../../src/config/settings";
import { renderMCPResult } from "@oh-my-pi/pi-tui/tools/mcp";
import type { MCPToolDetails } from "@oh-my-pi/pi-tui/tools/mcp";
import { ToolExecutionComponent, type ToolExecutionUi } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { getThemeByName, setThemeInstance, theme } from "@oh-my-pi/pi-tui/theme";

import { cfgMcpRenderMarkdownResults } from "@oh-my-pi/pi-coding-agent/mcp/settings";
import { RunTrace, Shell, type ShellRunResult } from "@oh-my-pi/pi-natives";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace } from "@oh-my-pi/pi-wire";
import {
	chatTranscriptDisplayPreferences,
	setChatTranscriptDisplayPreferences,
} from "@oh-my-pi/pi-tui/chat/display-preferences";
import {
	defaultShellVizPreferences,
	readShellPresentation,
	shellVisualization,
} from "@oh-my-pi/pi-tui/tools/shell-viz";
import { COLLECT_DEADLINE_MS, collected, liveAfterGc } from "../../helpers/gc";

class BoldTypeErrorComponent implements Component {
	render(_width: number): readonly string[] {
		throw new TypeError("th.bold is not a function");
	}
}

function visibleText(lines: readonly string[]): string {
	let text = lines.join("\n");
	text = text.replace(/\x1b\]8;[^\x1b\x07]*(?:\x07|\x1b\\)/g, "");
	text = text.replace(/\x1b\[[0-9;]*m/g, "");
	return text;
}

describe("ToolExecutionComponent custom renderer failures", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
		const loaded = await getThemeByName("dark");
		if (!loaded) throw new Error("theme unavailable");
		setThemeInstance(loaded);
	});

	afterEach(() => {
		cfgMcpRenderMarkdownResults.set(settings, true);
	});

	it("falls back to the custom tool label when a renderCall child component throws during render", () => {
		const tool: AgentTool = {
			name: "graphify_graph",
			label: "Graphify Graph",
			description: "renders a graph",
			parameters: { type: "object", additionalProperties: true },
			renderCall() {
				return new BoldTypeErrorComponent();
			},
			async execute() {
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const ui: ToolExecutionUi = {
			requestRender() {},
			requestComponentRender(_component: Component) {},
			resetDisplay() {},
		};
		const component = new ToolExecutionComponent(
			"graphify_graph",
			{},
			{ showImages: false },
			tool,
			ui,
			process.cwd(),
		);
		let text = "";

		expect(() => {
			text = visibleText(component.render(80));
		}).not.toThrow();
		expect(text).toContain("Graphify Graph");
	});

	it("preserves raw result text when a renderResult child component throws during render", () => {
		const rawResultText = "raw result survives child renderer failure";
		const tool: AgentTool = {
			name: "crashy_result_renderer",
			label: "Crashy Result Renderer",
			description: "renders result output",
			parameters: { type: "object", additionalProperties: true },
			renderCall() {
				return new Text(theme.fg("toolTitle", theme.bold("Crashy Result Renderer")), 0, 0);
			},
			renderResult() {
				return new BoldTypeErrorComponent();
			},
			async execute() {
				return { content: [{ type: "text", text: rawResultText }] };
			},
		};
		const ui: ToolExecutionUi = {
			requestRender() {},
			requestComponentRender(_component: Component) {},
			resetDisplay() {},
		};
		const component = new ToolExecutionComponent(
			"crashy_result_renderer",
			{},
			{ showImages: false },
			tool,
			ui,
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: rawResultText }] }, false);
		let text = "";

		expect(() => {
			text = visibleText(component.render(80));
		}).not.toThrow();
		expect(text).toContain(rawResultText);
	});

	it("renders a same-named extension tool result with the generic renderer", () => {
		const resultText = "recalled postgres memory";
		const tool: AgentTool = {
			name: "recall",
			label: "Extension Recall",
			description: "recalls external memory",
			parameters: { type: "object", additionalProperties: true },
			async execute() {
				return { content: [{ type: "text", text: resultText }] };
			},
		};
		const ui: ToolExecutionUi = {
			requestRender() {},
			requestComponentRender(_component: Component) {},
			resetDisplay() {},
		};
		const component = new ToolExecutionComponent(
			"recall",
			{ query: "project context" },
			{ showImages: false, useBuiltInRenderer: false },
			tool,
			ui,
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: resultText }] }, false);

		const rendered = visibleText(component.render(80));
		expect(rendered).toContain(resultText);
		expect(rendered).not.toContain("no matches");
	});
});

describe("MCP result Markdown rendering", () => {
	const details: MCPToolDetails = {
		serverName: "context-mode",
		mcpToolName: "ctx_search",
	};

	beforeAll(async () => {
		await Settings.init({ inMemory: true });
		const loaded = await getThemeByName("dark");
		if (!loaded) throw new Error("theme unavailable");
		setThemeInstance(loaded);
	});

	afterEach(() => {
		cfgMcpRenderMarkdownResults.set(settings, true);
	});

	it("renders inline Markdown by default", () => {
		const component = renderMCPResult(
			{ content: [{ type: "text", text: "**bold result** and `code`" }], details },
			{ expanded: true, isPartial: false },
			theme,
		);
		const rendered = visibleText(component.render(80));

		expect(rendered).toContain("bold result and code");
		expect(rendered).not.toContain("**bold result**");
		expect(rendered).not.toContain("`code`");
	});

	it("keeps Markdown syntax literal when the setting is disabled", () => {
		cfgMcpRenderMarkdownResults.set(settings, false);
		const component = renderMCPResult(
			{ content: [{ type: "text", text: "**bold result**" }], details },
			{ expanded: true, isPartial: false },
			theme,
		);

		expect(visibleText(component.render(80))).toContain("**bold result**");
	});

	it("preserves structured JSON rendering when Markdown is enabled", () => {
		cfgMcpRenderMarkdownResults.set(settings, true);
		const component = renderMCPResult(
			{ content: [{ type: "text", text: '{"status":"**ok**"}' }], details },
			{ expanded: true, isPartial: false },
			theme,
		);
		const rendered = visibleText(component.render(80));

		expect(rendered).toContain("status");
		expect(rendered).toContain("**ok**");
	});
});

describe("ToolExecutionComponent native trace ownership", () => {
	let tempDir: string;
	let visualizationEnabled: boolean;

	beforeAll(async () => {
		const loaded = await getThemeByName("dark");
		if (!loaded) throw new Error("theme unavailable");
		setThemeInstance(loaded);
	});

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-card-trace-"));
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
		visualizationEnabled = chatTranscriptDisplayPreferences.shellVisualization;
		setChatTranscriptDisplayPreferences({ shellVisualization: true });
	});

	afterEach(() => {
		setChatTranscriptDisplayPreferences({ shellVisualization: visualizationEnabled });
		resetSettingsForTest();
		vi.restoreAllMocks();
		removeSyncWithRetries(tempDir);
	});

	const ui: ToolExecutionUi = {
		requestRender() {},
		requestComponentRender(_component: Component) {},
		resetDisplay() {},
	};

	interface SettledCardTrace {
		command: string;
		early: ShellTrace;
		final: ShellTrace;
		snapshots: { trace: ShellTrace; json: string }[];
		owner: WeakRef<RunTrace>;
	}

	async function settleBehindEarlierCard(component: ToolExecutionComponent, name: string): Promise<SettledCardTrace> {
		const release = path.join(tempDir, `${name}.release`);
		const quotedRelease = `'${release.replace(/'/g, "'\\''")}'`;
		const command = `trace_value=one; printf '%s\\n' "$trace_value"; while [ ! -f ${quotedRelease} ]; do sleep 0.01; done; trace_value=two; printf '%s\\n' "$trace_value"`;
		const controller = new AbortController();
		const published = Promise.withResolvers<void>();
		const snapshots: { trace: ShellTrace; json: string }[] = [];
		const seen: { early?: ShellTrace; owner?: WeakRef<RunTrace>; failure?: unknown } = {};
		component.updateArgs({ command });
		const originalRun = Shell.prototype.run;
		const native: { run?: Promise<ShellRunResult> } = {};
		const runSpy = vi.spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			native.run = originalRun.call(this, options, onChunk);
			return native.run;
		});
		const execution = executeBash(command, {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
			onTrace: trace => {
				try {
					const source = shellVisualization(trace);
					if (!(source instanceof RunTrace)) throw new Error("Expected the live native owner");
					if (seen.owner) expect(source).toBe(seen.owner.deref());
					else seen.owner = new WeakRef(source);
					snapshots.push({ trace, json: JSON.stringify(trace) });
					if (
						seen.early === undefined &&
						trace.status === undefined &&
						trace.history?.some(
							event => event.kind === "Assign" && event.name === "trace_value" && event.value === "one",
						)
					) {
						seen.early = trace;
						component.updateResult({ content: [], details: { trace } }, true);
						published.resolve();
					}
				} catch (error) {
					seen.failure = error;
					published.reject(error);
				}
			},
		});
		try {
			await Promise.race([
				published.promise,
				execution.then(() => {
					throw new Error("Execution ended before the card received its earlier trace");
				}),
			]);
			component.render(100);
			await Bun.write(release, "");
			const result = await execution;
			expect(seen.failure).toBeUndefined();
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("one\ntwo\n");
			const { early, owner } = seen;
			if (!early || !owner || !result.trace) throw new Error("Expected earlier and settled native traces");
			expect(early.status).toBeUndefined();
			expect(result.trace.status).toBe(0);
			expect(result.trace).not.toBe(early);
			return { command, early, final: result.trace, snapshots, owner };
		} finally {
			controller.abort();
			try {
				await Bun.write(release, "");
			} finally {
				await Promise.allSettled([native.run, execution]);
				runSpy.mockClear();
				runSpy.mockRestore();
			}
		}
	}

	function expectUnchangedCardSnapshots(capture: SettledCardTrace): void {
		for (const { trace, json } of capture.snapshots) {
			expect(JSON.stringify(trace)).toBe(json);
		}
	}

	it("paints later native state through an earlier snapshot after an update without trace", async () => {
		const component = new ToolExecutionComponent("bash", {}, { showImages: false }, undefined, ui, tempDir);
		const finalCard = new ToolExecutionComponent("bash", {}, { showImages: false }, undefined, ui, tempDir);
		const restoredCard = new ToolExecutionComponent("bash", {}, { showImages: false }, undefined, ui, tempDir);
		try {
			const capture = await settleBehindEarlierCard(component, "live");
			expect(await liveAfterGc([capture.owner])).toBe(1);
			component.updateResult({ content: [], details: {} }, false);
			expect(await liveAfterGc([capture.owner])).toBe(1);
			const earlierSource = shellVisualization(capture.early);
			const finalSource = shellVisualization(capture.final);
			expect(earlierSource).toBe(capture.owner.deref());
			expect(finalSource).toBe(earlierSource);
			if (!earlierSource) throw new Error("Expected the card's native owner");
			expect(readShellPresentation(earlierSource, defaultShellVizPreferences(), capture.early)).toMatchObject({
				output: "one\ntwo\n",
				executing: false,
			});
			finalCard.updateArgs({ command: capture.command });
			finalCard.updateResult({ content: [], details: { trace: capture.final } }, false);
			const restored: unknown = JSON.parse(JSON.stringify(capture.early));
			if (!isShellTrace(restored)) throw new Error("Expected the earlier snapshot to restore");
			restoredCard.updateArgs({ command: capture.command });
			restoredCard.updateResult({ content: [], details: { trace: restored } }, false);
			const liveText = visibleText(component.render(100));
			expect(liveText).toBe(visibleText(finalCard.render(100)));
			expect(liveText).not.toBe(visibleText(restoredCard.render(100)));
			expectUnchangedCardSnapshots(capture);
		} finally {
			component.dispose();
			finalCard.dispose();
			restoredCard.dispose();
		}
	}, 45_000);

	it("keeps its native owner when invalidation and render-cache release discard only paint data", async () => {
		const component = new ToolExecutionComponent("bash", {}, { showImages: false }, undefined, ui, tempDir);
		try {
			const capture = await settleBehindEarlierCard(component, "invalidate");
			expect(await liveAfterGc([capture.owner])).toBe(1);
			component.invalidate();
			expect(await liveAfterGc([capture.owner])).toBe(1);
			component.releaseRenderCaches();
			expect(await liveAfterGc([capture.owner])).toBe(1);
			component.updateResult({ content: [], details: {} }, false);
			expect(shellVisualization(capture.early)).toBe(capture.owner.deref());
			component.render(100);
			expectUnchangedCardSnapshots(capture);
		} finally {
			component.dispose();
		}
	}, 45_000);

	it("releases the settled native owner on true disposal while the card and snapshot keys remain reachable", async () => {
		const component = new ToolExecutionComponent("bash", {}, { showImages: false }, undefined, ui, tempDir);
		let disposed = false;
		try {
			const capture = await settleBehindEarlierCard(component, "dispose");
			expect(await liveAfterGc([capture.owner])).toBe(1);
			component.dispose();
			disposed = true;
			expect(await collected(capture.owner, COLLECT_DEADLINE_MS)).toBe(true);
			// A post-probe call keeps the disposed card reachable without depending on its discarded paint data.
			component.stopAnimation();
			expectUnchangedCardSnapshots(capture);
		} finally {
			if (!disposed) component.dispose();
		}
	}, 45_000);

	it("releases the previous owner on trace replacement without releasing the replacement owner", async () => {
		const component = new ToolExecutionComponent("bash", {}, { showImages: false }, undefined, ui, tempDir);
		try {
			const previous = await settleBehindEarlierCard(component, "previous");
			expect(await liveAfterGc([previous.owner])).toBe(1);
			const replacement = await settleBehindEarlierCard(component, "replacement");
			expect(await collected(previous.owner, COLLECT_DEADLINE_MS)).toBe(true);
			expect(await liveAfterGc([replacement.owner])).toBe(1);
			component.updateResult({ content: [], details: {} }, false);
			expect(shellVisualization(replacement.early)).toBe(replacement.owner.deref());
			component.render(100);
			expectUnchangedCardSnapshots(previous);
			expectUnchangedCardSnapshots(replacement);
		} finally {
			component.dispose();
		}
	}, 45_000);
});
