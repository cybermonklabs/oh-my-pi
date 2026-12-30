/**
 * The replay notice belongs to a replay. A bash card whose stored trace starts after events the journal dropped and the
 * preview left out names them at the head of its message once a replay has a position (`reset`, `step`, `seek`, a
 * restarted `play`), and not before: the card and the inspector at the run's end show the run's end, with no
 * "Replay starts after" text.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { Component } from "@oh-my-pi/pi-tui";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
// A namespace import: a build without `shellTraceReplayNotice` still loads this file, and its row fails on its own.
import * as wire from "@oh-my-pi/pi-wire";

const TIMEOUT_MS = 180_000;
/** 2,500 lines: more events than the native journal keeps (20,000), and more history than a result keeps. */
const COMMAND = `i=0; while [ $i -lt 2500 ]; do printf 'line-%04d-%s\\n' "$i" '${"x".repeat(64)}'; i=$((i+1)); done`;
const NOTICE = "Replay starts after";

const context: DescribeContext = {
	cols: 120,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

function findPresentation(node: NativeNode): wire.ShellVizPresentation | undefined {
	if (node.k === "shell") return node.p?.presentation;
	for (const child of node.c ?? []) {
		const described = "k" in child ? child : child.describe?.(context);
		if (described) {
			const found = findPresentation(described);
			if (found) return found;
		}
	}
	return undefined;
}

function presentation(card: ToolExecutionComponent): wire.ShellVizPresentation {
	const value = findPresentation(card.describe(context));
	if (!value) throw new Error("Expected a native shell presentation");
	return value;
}

describe("a bash card's replay notice", () => {
	let dir: TempDir;
	let manager: SessionManager;
	let trace: wire.ShellTrace | undefined;

	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Missing dark theme");
		setThemeInstance(theme);
		dir = TempDir.createSync("@omp-trace-notice-cursor-");
		// `--no-session`: an in-memory session allocates no artifact files, so the result keeps its counts.
		manager = SessionManager.inMemory(dir.path());
		const session = {
			cwd: dir.path(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings: Settings.isolated({
				"async.enabled": false,
				"bash.autoBackground.enabled": false,
				"bashInterceptor.enabled": false,
			}),
			getClientBridge: () => undefined,
			allocateOutputArtifact: (toolType: string) => manager.allocateArtifactPath(toolType),
		} as unknown as ToolSession;
		const result = await new BashTool(session).execute("call-notice", { command: COMMAND }, undefined, () => {});
		trace = (result.details as { trace?: wire.ShellTrace } | undefined)?.trace;
	}, TIMEOUT_MS);

	afterAll(async () => {
		await manager.close();
		dir.removeSync();
	});

	it(
		"names the cuts only once a replay has a position, on the card and in the inspector",
		() => {
			if (!trace) throw new Error("Expected the result's trace");
			expect(typeof wire.shellTraceReplayNotice).toBe("function");
			// The journal dropped the first events for good and the preview left out more: there is a notice to give.
			expect(trace.historyDropped?.length ?? 0).toBeGreaterThan(0);
			expect(trace.historyCut).toMatch(/^[1-9][0-9]*$/);
			const notice = wire.shellTraceReplayNotice(trace) ?? "";
			expect(notice.startsWith(NOTICE)).toBe(true);
			let inspector: Component | undefined;
			const card = new ToolExecutionComponent(
				"bash",
				{ command: COMMAND },
				{ useBuiltInRenderer: true, showImages: false, artifactPath: async () => null },
				undefined,
				{
					terminal: { rows: 40 },
					requestRender() {},
					requestComponentRender() {},
					resetDisplay() {},
					setFocus() {},
					showOverlay(component) {
						inspector = component;
						return { hide() {}, setHidden() {}, isHidden: () => false };
					},
				},
			);
			card.updateResult({ content: [{ type: "text", text: "lines" }], details: { trace } }, false);
			try {
				// The run's end: no replay position, no notice.
				const end = presentation(card);
				expect(end.preferences.cursor).toBeUndefined();
				expect(end.message ?? "").not.toContain(NOTICE);
				card.openShellVisualizer();
				if (!inspector) throw new Error("Expected the inspector to be open");
				const screen = inspector.render(240).map(line => Bun.stripANSI(line));
				expect(screen.length).toBeGreaterThan(0);
				expect(screen.some(line => line.includes(NOTICE))).toBe(false);
				// A replay position: the notice heads the message, and the inspector shows it.
				inspector.handleInput?.("r");
				const replay = presentation(card);
				expect(replay.preferences.cursor).toBe(0);
				expect((replay.message ?? "").split(" · ")[0]).toBe(notice);
				const replayScreen = inspector.render(240).map(line => Bun.stripANSI(line));
				expect(replayScreen.some(line => line.startsWith(NOTICE))).toBe(true);
			} finally {
				card.dispose();
			}
		},
		TIMEOUT_MS,
	);
});
