/**
 * Child-process probe: the git status child a status line starts must end when the status line is disposed.
 *
 * The parent test starts this probe with a `git` first on PATH that writes its pid to `pidFile` and sleeps in place of
 * `git status`. It must be a child process: the native git runner finds `git` through this process's own environment,
 * and in Bun a write to `process.env` does not change that environment. The probe paints a status line with the git
 * segment over the repository `repo`, which starts the line's status read; waits for the sleeping git; disposes the
 * line; and prints one line, `STATUS-LINE-GIT-DISPOSE <json>`: the git's pid (absent when it never ran), whether it
 * was running just before the dispose, and how many ms after the dispose it was gone (`null` when it still ran after
 * `boundMs`). The probe kills every git of `pidFile` still running before it exits.
 */
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { StatusLineSettings } from "@oh-my-pi/pi-tui/status-line";
import { StatusLineComponent } from "@oh-my-pi/pi-tui/status-line";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { setProjectDir } from "@oh-my-pi/pi-utils";

const MARKER = "STATUS-LINE-GIT-DISPOSE";
/** How long the probe waits for the status line to start its git. */
const START_WAIT_MS = 30_000;

const [repo, pidFile, boundArg] = process.argv.slice(2);
if (!repo || !pidFile || !boundArg) throw new Error("usage: <repo> <pid file> <bound ms>");
const boundMs = Number(boundArg);

const GIT_SEGMENT: StatusLineSettings = {
	preset: "custom",
	leftSegments: ["git"],
	rightSegments: [],
	separator: "powerline-thin",
	sessionAccent: false,
	transparent: false,
};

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
		getSessionName: () => "git status dispose probe",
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

/** Whether `pid` has not exited: a process that is gone, or a zombie, reads `false`. */
function running(pid: number): boolean {
	if (fs.existsSync("/proc/self/stat")) {
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		} catch {
			return false;
		}
		// The state letter follows the command name, which ends at the line's last ")".
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function recordedPids(): number[] {
	if (!fs.existsSync(pidFile)) return [];
	return fs
		.readFileSync(pidFile, "utf8")
		.split("\n")
		.filter(line => line.trim() !== "")
		.map(Number);
}

async function firstPid(): Promise<number | undefined> {
	const until = performance.now() + START_WAIT_MS;
	while (performance.now() < until) {
		const [pid] = recordedPids();
		if (pid !== undefined) return pid;
		await Bun.sleep(20);
	}
	return undefined;
}

async function goneAfter(pid: number, since: number): Promise<number | null> {
	while (performance.now() - since < boundMs) {
		if (!running(pid)) return Math.round(performance.now() - since);
		await Bun.sleep(10);
	}
	return running(pid) ? null : Math.round(performance.now() - since);
}

await Settings.init({ inMemory: true, cwd: repo });
await initTheme();
setProjectDir(repo);
const statusLine = new StatusLineComponent(session, statusLineHost);
statusLine.updateSettings(GIT_SEGMENT);
// The cold paint starts the status read.
statusLine.getTopBorder(80);

const report: { pid?: number; runningBeforeDispose?: boolean; goneAfterMs?: number | null } = {};
const pid = await firstPid();
if (pid !== undefined) {
	report.pid = pid;
	report.runningBeforeDispose = running(pid);
	const disposedAt = performance.now();
	statusLine.dispose();
	report.goneAfterMs = await goneAfter(pid, disposedAt);
} else {
	statusLine.dispose();
}
for (const left of recordedPids()) {
	if (running(left)) process.kill(left, "SIGKILL");
}
console.log(`${MARKER} ${JSON.stringify(report)}`);
process.exit(0);
