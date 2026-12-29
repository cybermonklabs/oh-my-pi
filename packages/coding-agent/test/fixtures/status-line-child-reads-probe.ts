/**
 * Child-process probe for `status-line-child-reads-dispose.test.ts`: starts a read that runs a child process, waits
 * for the first line in `pidsFile` ("<pid> [<ppid>]", written by a hook or a `git`/`gh` shim the read starts), then
 * ends the read and reports which of the processes it tracked are still running.
 *
 * It must be a child process: the native git runner finds `git` through this process's own environment, and in Bun a
 * write to `process.env` does not change that environment.
 *
 * A status line paints `segments` over `repo` and starts its reads, unless `mode` is `call:<read>`: then the probe
 * itself calls that read with an abort signal (see `CALLS`).
 *
 * mode "wait":       dispose the status line (or abort the call); watch every tracked pid (the line's pid, and its
 *                    parent and grandparent when they are git) for `boundMs`; report the ms until each was gone
 *                    (`null`: still running at the bound).
 * mode "exit-now":   print the tracked pids, dispose, and call `process.exit(0)` in the same tick.
 * mode "exit-after": dispose, wait 300 ms, print the tracked pids, exit.
 * mode "postmortem": register the dispose with postmortem, print the tracked pids, and exit through
 *                    `postmortem.exitAfterCleanup`, as a host shutdown does.
 *
 * Output: one line `STATUS-LINE-CHILD-READS <json>`. In "wait" mode the probe kills every tracked process still
 * running before it exits; in the exit modes the parent test checks and kills them.
 */
import * as fs from "node:fs";
import { GitModel } from "@oh-my-pi/pi-coding-agent/cli/git-tui/state";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { StatusLineSettings } from "@oh-my-pi/pi-tui/status-line";
import { StatusLineComponent } from "@oh-my-pi/pi-tui/status-line";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { postmortem, setProjectDir } from "@oh-my-pi/pi-utils";

const MARKER = "STATUS-LINE-CHILD-READS";
/** How long the probe waits for the read to start its child. */
const START_WAIT_MS = 30_000;

const [repo, pidsFile, mode, boundArg, segmentArg] = process.argv.slice(2);
if (!repo || !pidsFile || !mode || !boundArg || !segmentArg) {
	throw new Error("usage: <repo> <pids file> <mode> <bound ms> <segments | call:read>");
}
const boundMs = Number(boundArg);

/** The reads a `call:<read>` probe runs, each given the abort signal the probe fires. */
const CALLS: Record<string, (signal: AbortSignal) => Promise<unknown>> = {
	gitHead: signal => vcs.requireGit(repo).head(signal),
	gitDefaultBranch: signal => vcs.requireGit(repo).defaultBranch(signal),
	gitLsFiles: signal => vcs.requireGit(repo).lsFiles(true, true, signal),
	portableLsFiles: signal => vcs.require(repo).lsFiles(true, true, signal),
	gitStatusSummary: signal => vcs.requireGit(repo).statusSummary(signal),
	gitStatusPorcelain: signal =>
		vcs.requireGit(repo).statusPorcelain({ untracked: "normal", nulTerminated: false }, signal),
	portableStatusSummary: signal => vcs.require(repo).statusSummary(signal),
	portableStatusPorcelain: signal =>
		vcs.require(repo).statusPorcelain({ untracked: "normal", nulTerminated: false }, signal),
	gitModelRefresh: signal => new GitModel(repo).refresh(signal),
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
		getSessionName: () => "status line child reads probe",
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

/** `ps` columns for `pid`, where there is no /proc (macOS). */
function ps(pid: number, column: string): string {
	const out = Bun.spawnSync(["ps", "-o", `${column}=`, "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
	return out.exitCode === 0 ? out.stdout.toString().trim() : "";
}

/** Whether `pid` has not exited: a process that is gone, or a zombie, reads `false`. */
function alive(pid: number): boolean {
	if (fs.existsSync("/proc/self/stat")) {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat[stat.lastIndexOf(")") + 2] !== "Z";
		} catch {
			return false;
		}
	}
	const state = ps(pid, "stat");
	return state !== "" && !state.startsWith("Z");
}

function parentOf(pid: number): number | undefined {
	if (fs.existsSync("/proc/self/stat")) {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
		} catch {
			return undefined;
		}
	}
	const ppid = Number(ps(pid, "ppid"));
	return Number.isFinite(ppid) && ppid > 0 ? ppid : undefined;
}

function cmdline(pid: number): string {
	if (fs.existsSync("/proc/self/stat")) {
		try {
			return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
		} catch {
			return "";
		}
	}
	return ps(pid, "command");
}

function firstLine(): number[] | undefined {
	if (!fs.existsSync(pidsFile)) return undefined;
	const line = fs
		.readFileSync(pidsFile, "utf8")
		.split("\n")
		.find(text => text.trim() !== "");
	return line?.trim().split(/\s+/).map(Number);
}

await Settings.init({ inMemory: true, cwd: repo });
await initTheme();
setProjectDir(repo);

const callName = segmentArg.startsWith("call:") ? segmentArg.slice("call:".length) : undefined;
const call = callName === undefined ? undefined : CALLS[callName];
if (callName !== undefined && !call) throw new Error(`unknown read ${callName}`);
const abort = new AbortController();
let callResult: unknown = "pending";
let statusLine: StatusLineComponent | undefined;
if (call) {
	call(abort.signal).then(
		value => {
			callResult = { fulfilled: value ?? null };
		},
		(error: { name?: string; code?: string } | undefined) => {
			callResult = { rejected: true, name: error?.name, code: error?.code };
		},
	);
} else {
	statusLine = new StatusLineComponent(session, statusLineHost);
	statusLine.updateSettings({
		preset: "custom",
		leftSegments: segmentArg.split(","),
		rightSegments: [],
		separator: "powerline-thin",
		sessionAccent: false,
		transparent: false,
	} as unknown as StatusLineSettings);
}

let line: number[] | undefined;
const startBy = performance.now() + START_WAIT_MS;
while (performance.now() < startBy) {
	statusLine?.getTopBorder(80);
	line = firstLine();
	if (line) break;
	await Bun.sleep(20);
}

type Tracked = { role: string; pid: number; cmd: string; aliveBefore: boolean };
const tracked: Tracked[] = [];
if (line) {
	const [pid, recordedParent] = line;
	tracked.push({ role: "recorded", pid, cmd: cmdline(pid), aliveBefore: alive(pid) });
	// Walk up through git processes: the hook's git, and that git's git (a submodule's superproject).
	let parent: number | undefined = recordedParent ?? parentOf(pid);
	for (let depth = 0; depth < 2 && parent && parent > 1; depth++) {
		if (parent === process.pid) break;
		const cmd = cmdline(parent);
		if (!/(^|\/)git(\s|$)/.test(cmd.split(" ")[0] ?? "") && !cmd.includes("git ")) break;
		tracked.push({ role: depth === 0 ? "parent" : "grandparent", pid: parent, cmd, aliveBefore: alive(parent) });
		parent = parentOf(parent);
	}
}

/** End the read: the status line's dispose, or the call's abort. */
function end(): Promise<void> | undefined {
	if (statusLine) return statusLine.dispose();
	abort.abort();
	return undefined;
}

const report: Record<string, unknown> = { started: line !== undefined, tracked };
if (mode === "exit-now") {
	console.log(`${MARKER} ${JSON.stringify(report)}`);
	void end();
	process.exit(0);
}
if (mode === "postmortem") {
	console.log(`${MARKER} ${JSON.stringify(report)}`);
	postmortem.register("status-line-child-reads-probe", () => end());
	await postmortem.exitAfterCleanup(0, { exit: "native", drainStdout: false });
}
const endedAt = performance.now();
void end();
if (mode === "exit-after") {
	await Bun.sleep(300);
	console.log(`${MARKER} ${JSON.stringify(report)}`);
	process.exit(0);
}
const goneAfterMs: Record<string, number | null> = {};
const pending = new Set(tracked.map(t => t.pid));
while (pending.size > 0 && performance.now() - endedAt < boundMs) {
	for (const pid of [...pending]) {
		if (!alive(pid)) {
			goneAfterMs[String(pid)] = Math.round(performance.now() - endedAt);
			pending.delete(pid);
		}
	}
	await Bun.sleep(10);
}
for (const pid of pending) goneAfterMs[String(pid)] = null;
report.goneAfterMs = goneAfterMs;
if (call) {
	// The call settles once its child is reaped and its pipes closed; give it the rest of the bound.
	while (callResult === "pending" && performance.now() - endedAt < boundMs) await Bun.sleep(10);
	report.callResult = callResult;
}
for (const t of tracked) if (alive(t.pid)) process.kill(t.pid, "SIGKILL");
console.log(`${MARKER} ${JSON.stringify(report)}`);
process.exit(0);
