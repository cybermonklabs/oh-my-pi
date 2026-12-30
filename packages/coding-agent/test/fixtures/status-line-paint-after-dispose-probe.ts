/**
 * Fixture of status-line-paint-after-dispose.test.ts. Runs in a child process so the native git runner sees the
 * PATH the parent test gives it.
 *
 * argv: <repo> <watch file> <mode> <wait ms>
 *
 * mode "dispose-then-paint": dispose a fresh status line with the git segment, then paint it for <wait ms>; report the
 *   pids the git shim recorded in <watch file> (a git the paint started after the dispose).
 * mode "live-paint": the same paint with no dispose (control: the shim and the watch see a read the paint starts).
 */
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { StatusLineSettings } from "@oh-my-pi/pi-tui/status-line";
import { StatusLineComponent } from "@oh-my-pi/pi-tui/status-line";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { setProjectDir } from "@oh-my-pi/pi-utils";

const MARKER = "STATUS-LINE-PAINT-AFTER-DISPOSE";
const [repo, watchFile, mode, waitArg] = process.argv.slice(2);
if (!repo || !watchFile || !mode || !waitArg) throw new Error("usage: <repo> <watch file> <mode> <wait ms>");
const waitMs = Number(waitArg);

const session = {
	state: { messages: [], model: undefined },
	messages: [],
	model: undefined,
	systemPrompt: [],
	agent: { state: { tools: [] } },
	skills: [],
	isStreaming: false,
	isAutoThinking: false,
	autoResolvedThinkingLevel: () => undefined,
	isFastModeActive: () => false,
	isFastModeEnabled: () => false,
	getGoalModeState: () => null,
	getAsyncJobSnapshot: () => ({ running: [] }),
	modelRegistry: { isUsingSubscription: () => false },
	sessionManager: {
		getSessionName: () => "paint after dispose probe",
		getUsageStatistics: () => ({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			orchestrationInput: 0,
			orchestrationOutput: 0,
			orchestrationCacheRead: 0,
			premiumRequests: 0,
			cost: 0,
		}),
	},
} as unknown as ConstructorParameters<typeof StatusLineComponent>[0];

function alive(pid: number): boolean {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	} catch {
		return false;
	}
}

function recorded(): number[] {
	if (!fs.existsSync(watchFile)) return [];
	return fs
		.readFileSync(watchFile, "utf8")
		.split("\n")
		.filter(line => line.trim() !== "")
		.map(Number);
}

await Settings.init({ inMemory: true, cwd: repo });
await initTheme();
setProjectDir(repo);
const statusLine = new StatusLineComponent(session, statusLineHost);
statusLine.updateSettings({
	preset: "custom",
	leftSegments: ["git"],
	rightSegments: [],
	separator: "powerline-thin",
	sessionAccent: false,
	transparent: false,
} as unknown as StatusLineSettings);

if (mode === "dispose-then-paint" || mode === "live-paint") {
	let disposed: Promise<void> | undefined;
	if (mode === "dispose-then-paint") disposed = statusLine.dispose();
	const until = performance.now() + waitMs;
	while (performance.now() < until) {
		statusLine.getTopBorder(80);
		if (recorded().length > 0) break;
		await Bun.sleep(20);
	}
	// Let a read the paint started reach its git.
	await Bun.sleep(500);
	const pids = recorded();
	const report = { mode, pids: pids.length, aliveAtReport: pids.filter(alive).length };
	for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
	if (!disposed) void statusLine.dispose();
	console.log(`${MARKER} ${JSON.stringify(report)}`);
	process.exit(0);
}

throw new Error(`unknown mode ${mode}`);
