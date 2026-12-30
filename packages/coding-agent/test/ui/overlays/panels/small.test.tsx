/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { ErrorBanner } from "../../../../src/ui/overlays/panels/error-banner";
import { CORPUS_NOW, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import type { AgentProgress } from "../../../../src/task/task-details";
import { CleanseLive, CleanseRun } from "../../../../src/ui/overlays/panels/cleanse-panel";

test("the pinned error headline uses the ASCII status mark", () => {
	const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
	const [banner] = resolveChildren(<ErrorBanner message="Request timed out" />)();
	expect(paintNode(staticEnvironment(theme), banner!, 48).rows.map(stripEscapes)).toContain(" [-] Request timed out");
});

test("cleanse terminal and native retry rows show the provider reason and clear it on recovery", () => {
	createRoot(dispose => {
		try {
			const reason = "Your credit balance is too low to access the Anthropic API.";
			const run = new CleanseRun(() => CORPUS_NOW);
			run.agentStarted("CleanseA", { index: 0, groups: [{ file: "a.ts" }], weight: 1 });
			const progress: AgentProgress = {
				index: 0,
				id: "CleanseA",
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
				retryState: {
					attempt: 3,
					maxAttempts: 10,
					delayMs: 30_000,
					startedAtMs: CORPUS_NOW,
					errorMessage: `400 ${JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: reason } })}`,
				},
			};
			const nodes = resolveChildren(CleanseLive({ run }));
			run.agentProgress("CleanseA", progress);
			const [live] = nodes();
			const env = staticEnvironment(loadThemeSync("dark"));
			const rows = paintNode(env, live!, 160).rows.map(stripEscapes).join("\n");
			const native = JSON.stringify(describeTree(live!, env));
			expect(rows).toContain("retrying · 3/10: 400 Your credit balance is too low");
			expect(rows).not.toContain("invalid_request_error");
			expect(native).toContain(`"error":"400 ${reason}"`);
			expect(native).not.toContain("invalid_request_error");
			run.agentProgress("CleanseA", { ...progress, retryState: undefined });
			const recoveredRows = paintNode(env, nodes()[0]!, 160).rows.map(stripEscapes).join("\n");
			expect(recoveredRows).toContain("starting");
			expect(recoveredRows).not.toContain(reason);
			expect(JSON.stringify(describeTree(nodes()[0]!, env))).not.toContain(reason);
		} finally {
			dispose();
		}
	});
});

