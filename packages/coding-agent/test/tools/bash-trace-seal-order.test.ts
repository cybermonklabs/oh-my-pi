/**
 * A bash run's trace artifact is sealed before its result's preview is built, and every way the run ends settles it the
 * same way. The seal freezes the trace and settles its counts: the events a failed write lost count as the journal's
 * drops, a capped artifact's gap as its own. A preview built from the sealed state therefore counts exactly what came
 * before its first event, with nothing the journal lost under "this result's preview left out", and ends at the
 * artifact's last revision: a replay opens the artifact with it, also for a run stopped while its events still arrived.
 * A stopped run (Esc, or the executor's own deadline) seals like a finished one; the error the tool throws carries its
 * result's details, and the agent loop gives them to the call's result, which names the artifact. A write that failed
 * is named in `details.traceArtifactError`, and no artifact is.
 *
 * These rows run real native shells, whose events arrive on the platform clock: the waits below are real, and each
 * says why.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { agentLoop } from "@oh-my-pi/pi-agent-core";
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash, settleRunTrace } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { RunTrace, Shell, ShellHistoryReplay } from "@oh-my-pi/pi-natives";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { openShellHistory } from "@oh-my-pi/pi-tui/tools/shell-viz";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace, type ShellVizPresentation, shellTraceReplayNotice } from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";

const TIMEOUT_MS = 180_000;
const ARTIFACT = /^artifact:\/\/\d+$/;
/** A loop printing `lines` lines of `filler` after a numbered head. */
const loop = (lines: number, filler: string) =>
	`i=0; while [ $i -lt ${lines} ]; do printf 'line-%04d-%s\\n' "$i" '${filler}'; i=$((i+1)); done`;
/** 64-byte lines: 2,500 of them overflow the index's 64 KiB record buffer mid-run, 1,700 only at the seal. */
const NARROW = "x".repeat(64);
/** 240-byte lines: 1,750 of them are about 21,000 events, whose 1,000 or so index records stay buffered to the seal. */
const WIDE = "x".repeat(240);
const SHORT = 1_750;
/** Never ends on its own: its events still arrive when the run is stopped. */
const ENDLESS = `i=0; while :; do printf 'line-%06d-%s\\n' "$i" '${NARROW}'; i=$((i+1)); done`;
/** What a live trace's notice says of the events the journal saved to the artifact; a settled card never says it. */
const LATER = "they replay once the run ends";
/** What the replay notice names for the events the journal lost at its event limit. */
const JOURNAL_DROPS = "the trace journal dropped at its limit of 20,000 events";

const context: DescribeContext = {
	cols: 120,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

type Details = { trace?: ShellTrace; traceArtifact?: string; traceIndex?: string; traceArtifactError?: string };
type Frame = { content: Array<{ type: string; text?: string }>; details?: Details };

/** The sum of a trace's journal drops. */
function dropped(trace: ShellTrace): bigint {
	return (trace.historyDropped ?? []).reduce((sum, drop) => sum + BigInt(drop.events), 0n);
}

/** Every event before a preview's first one, and the preview's own: the whole run, when the counts are exact. */
function counted(trace: ShellTrace): bigint {
	return dropped(trace) + BigInt(trace.historyCut ?? 0) + BigInt(trace.history?.length ?? 0);
}

function findPresentation(node: NativeNode): ShellVizPresentation | undefined {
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

/** A trace snapshot of `trace`, validated. */
function snapshot(trace: RunTrace): ShellTrace {
	const value: unknown = JSON.parse(trace.snapshot());
	if (!isShellTrace(value)) throw new Error("Expected a valid native trace snapshot");
	return value;
}

/** The sealed artifact's trailer (its trace without `history`) and its event count. */
function header(historyPath: string, indexPath: string): { trace: ShellTrace; length: number } {
	const replay = new ShellHistoryReplay(historyPath, indexPath);
	try {
		const trace: unknown = JSON.parse(replay.header());
		if (!isShellTrace(trace)) throw new Error("Expected the artifact's trailer to be a shell trace");
		return { trace, length: replay.length };
	} finally {
		replay.close();
	}
}

/**
 * The transcript card of a bash call fed `frames` while it ran and then `final`, its replay reset to the start once the
 * lookups it made through `artifactPath` answered: its replay presentation, and the lookups.
 */
async function replayOf(
	command: string,
	frames: readonly Frame[],
	final: Frame,
	artifactPath: (url: string) => Promise<string | null>,
): Promise<{ presentation: ShellVizPresentation; lookups: string[] }> {
	const lookups: string[] = [];
	const pending: Promise<unknown>[] = [];
	const card = new ToolExecutionComponent(
		"bash",
		{ command },
		{
			useBuiltInRenderer: true,
			showImages: false,
			artifactPath: url => {
				lookups.push(url);
				const answer = artifactPath(url);
				pending.push(answer);
				return answer;
			},
		},
		undefined,
		{ requestRender() {}, requestComponentRender() {}, resetDisplay() {} },
	);
	try {
		for (const frame of frames) card.updateResult(frame, true);
		card.updateResult(final, false);
		card.shellVizAction("reset");
		// The card takes each answer a few promise jobs after it settles.
		await Promise.allSettled(pending);
		for (let i = 0; i < 10; i++) await Promise.resolve();
		const presentation = findPresentation(card.describe(context));
		if (!presentation) throw new Error("Expected a native shell presentation");
		return { presentation, lookups };
	} finally {
		card.dispose();
	}
}

let dir: TempDir;
const cleanup = new AsyncDisposableStack();
let runs = 0;

beforeAll(async () => {
	const theme = await getThemeByName("dark");
	if (!theme) throw new Error("Missing dark theme");
	setThemeInstance(theme);
	if (process.platform !== "linux") throw new Error("UNKNOWN: these rows need the Job's /dev/full device");
	await fs.access("/dev/full");
	dir = TempDir.createSync("@omp-trace-seal-order-");
	cleanup.defer(() => dir.removeSync());
	useAgentDir(cleanup, dir.join("agent"));
});

afterAll(async () => {
	await cleanup.disposeAsync();
});

/** A fresh directory for one run. */
async function runDir(): Promise<string> {
	const runPath = dir.join(`run-${runs++}`);
	await fs.mkdir(runPath, { recursive: true });
	return runPath;
}

/** How the trace artifacts of a {@link toolRun} behave: written, absent (no store), or an index on `/dev/full`. */
type StoreMode = "healthy" | "no-store" | "fail-index";

interface ToolRun {
	details: Details;
	/** The last live frame's trace. */
	live: ShellTrace | undefined;
	/**
	 * The trace journal's files: the trace artifact and its index the session allocated at the seal, or in `fail-index`
	 * mode the two the journal writes beside the run's output artifact before it (whose seal fails, so no id is taken).
	 */
	traceFiles: string[];
	/** The file of an `artifact://<id>` the session allocated. */
	artifactPath: (url: string) => Promise<string | null>;
}

/** Run `command` through the bash tool, in a session whose store is `mode`, as the call sites build it. */
async function toolRun(command: string, mode: StoreMode): Promise<ToolRun> {
	const cwd = await runDir();
	const paths = new Map<string, string>();
	const traceFiles: string[] = [];
	let next = 1;
	const session = {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
		}),
		getClientBridge: () => undefined,
		allocateOutputArtifact: async (kind: string) => {
			if (mode === "no-store") return {};
			const id = String(next++);
			const file = path.join(cwd, `${id}.${kind}.log`);
			paths.set(id, file);
			if (kind === "bash-trace" || kind === "bash-trace-index") traceFiles.push(file);
			if (mode === "fail-index" && kind === "bash") {
				// The journal writes its index here before the seal names an artifact: a write to it fails.
				const partial = (suffix: string) => path.join(cwd, `.${id}.${kind}.log.${suffix}.partial`);
				traceFiles.push(partial("trace"), partial("trace-index"));
				await fs.symlink("/dev/full", partial("trace-index"));
			}
			return { id, path: file };
		},
	} as unknown as ToolSession;
	let live: ShellTrace | undefined;
	const result = await new BashTool(session).execute(`call-${runs}`, { command }, undefined, update => {
		live = update.details?.trace ?? live;
	});
	const details: Details = result.details ?? {};
	return {
		details,
		live,
		traceFiles,
		artifactPath: async url => paths.get(url.replace(/^artifact:\/\//, "")) ?? null,
	};
}

/** A native run of `command` whose journal spills to `historyPath` and `indexPath`: its trace, after the run. */
async function nativeRun(command: string, historyPath: string, indexPath: string): Promise<RunTrace> {
	const trace = new RunTrace(command, { historyPath, indexPath, maxBytes: 0 });
	const result = await new Shell().run({ command, cwd: await runDir(), trace }, () => {});
	expect(result.exitCode).toBe(0);
	return trace;
}

describe("a trace artifact whose index write fails, during the run or at the seal", () => {
	/** Sol's review shape: the same run with a working store, with none, and with an index on /dev/full. */
	const sol = new Map<number, { healthy: ToolRun; absent: ToolRun; faulty: ToolRun }>();
	/** Anth's F3 shape: a reference run with a working store, and the same run with its index on /dev/full. */
	let good: ToolRun;
	let broken: ToolRun;

	beforeAll(async () => {
		for (const lines of [2_500, 1_700]) {
			const command = loop(lines, NARROW);
			sol.set(lines, {
				healthy: await toolRun(command, "healthy"),
				absent: await toolRun(command, "no-store"),
				faulty: await toolRun(command, "fail-index"),
			});
		}
		good = await toolRun(loop(SHORT, WIDE), "healthy");
		broken = await toolRun(loop(SHORT, WIDE), "fail-index");
	}, TIMEOUT_MS);

	it(
		"523: the faulty run's preview names the same cuts as the run with no store, at 2,500 and 1,700 lines",
		async () => {
			for (const [lines, { healthy, absent, faulty }] of sol) {
				const info = `lines=${lines}`;
				if (!absent.details.trace || !faulty.details.trace) throw new Error(`Expected both runs' traces: ${info}`);
				const control = shellTraceReplayNotice(absent.details.trace);
				const actual = shellTraceReplayNotice(faulty.details.trace);
				const spill = BigInt(faulty.live?.historySpilled ?? 0);
				const clock = (trace: ShellTrace) => {
					const history = trace.history ?? [];
					return {
						entries: history.length,
						first: history[0]?.t_ns,
						last: history.at(-1)?.t_ns,
						bytes: history.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0),
					};
				};
				console.log(
					JSON.stringify({
						lines,
						spill: String(spill),
						control,
						actual,
						absent: clock(absent.details.trace),
						faulty: clock(faulty.details.trace),
					}),
				);
				expect(healthy.details.traceArtifact, info).toMatch(ARTIFACT);
				expect(healthy.details.traceIndex, info).toMatch(ARTIFACT);
				expect(control, info).toContain("the trace journal dropped");
				expect(faulty.details.traceArtifact, info).toBeUndefined();
				expect(faulty.details.traceIndex, info).toBeUndefined();
				// The preview keeps the newest entries whose JSON fits 64 KiB, and an entry's size follows its clock (a
				// t_ns past 1 s has one more digit), so two runs of one command may keep a different number of entries.
				// What each run lost, and the events before its preview plus the preview's own, are exact.
				expect(faulty.details.trace.historyDropped, info).toEqual(absent.details.trace.historyDropped);
				expect(counted(faulty.details.trace), info).toBe(counted(absent.details.trace));
				// 2,500 lines overflow the index's record buffer mid-run; 1,700 lines spill a few hundred records it
				// holds until the seal, where the write fails.
				if (lines === 2_500) expect(spill, info).toBe(0n);
				else {
					expect(spill, info).toBeGreaterThan(0n);
					expect(spill, info).toBeLessThan(2_048n);
				}
				const final: Frame = { content: [{ type: "text", text: "lines" }], details: faulty.details };
				const { presentation } = await replayOf(loop(lines, NARROW), [], final, faulty.artifactPath);
				expect(presentation.message?.split(" · ")[0], info).toBe(actual);
				// Nothing names the faulty run's files: they are gone.
				expect(faulty.traceFiles, info).toHaveLength(2);
				for (const file of faulty.traceFiles) {
					await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
				}
				// The notice the no-store run would give with the faulty preview's own cut.
				expect(actual, info).toBe(
					shellTraceReplayNotice({ ...absent.details.trace, historyCut: faulty.details.trace.historyCut }),
				);
			}
			expect(sol.size).toBe(2);
		},
		TIMEOUT_MS,
	);

	it(
		"F3: the result names no artifact, its counts add up with the lost events as drops, and the card names them first",
		async () => {
			expect(good.details.traceArtifact).toMatch(ARTIFACT);
			const goodPath = await good.artifactPath(good.details.traceArtifact ?? "");
			if (!goodPath) throw new Error("Expected the reference run's trace artifact");
			const whole: unknown = JSON.parse(await fs.readFile(goodPath, "utf8"));
			if (!isShellTrace(whole) || !whole.history) throw new Error("Expected the reference run's sealed trace");
			const all = BigInt(whole.history.length);
			const preview = broken.details.trace;
			if (!preview) throw new Error("Expected the broken run's preview");
			// The trigger: the journal spilled, and every index record of it was still buffered for the seal.
			const spilled = BigInt(broken.live?.historySpilled ?? 0);
			const notice = shellTraceReplayNotice(preview);
			const info = `all=${all} spilled=${spilled} historyDropped=${JSON.stringify(preview.historyDropped)} historyCut=${preview.historyCut} history=${preview.history?.length} notice=${JSON.stringify(notice)}`;
			console.log(`F3 ${info}`);
			expect(spilled, info).toBeGreaterThan(0n);
			expect(spilled * 32n, info).toBeLessThan(64n * 1024n);
			expect(broken.details.traceArtifact, info).toBeUndefined();
			expect(broken.details.traceIndex, info).toBeUndefined();
			// The events the failed seal lost are the journal's drops, none "this result's preview left out".
			expect(dropped(preview), info).toBe(spilled);
			expect(counted(preview), info).toBe(all);
			const final: Frame = { content: [{ type: "text", text: "lines" }], details: broken.details };
			const { presentation, lookups } = await replayOf(loop(SHORT, WIDE), [], final, broken.artifactPath);
			expect(presentation.message?.split(" · ")[0], info).toBe(notice);
			expect(lookups).toEqual([]);
		},
		TIMEOUT_MS,
	);

	it(
		"E1: a failed index write is named in the result's traceArtifactError, and a healthy or storeless run names none",
		() => {
			const faulty = [...sol.values()].map(({ faulty }) => faulty.details);
			for (const details of [...faulty, broken.details]) {
				expect(details.traceArtifactError).toMatch(/^trace index: \S/);
				expect(details.traceArtifact).toBeUndefined();
			}
			const clean = [...sol.values()].flatMap(({ healthy, absent }) => [healthy.details, absent.details]);
			for (const details of [...clean, good.details]) expect(details.traceArtifactError).toBeUndefined();
		},
		TIMEOUT_MS,
	);
});

describe("settleRunTrace seals before it builds the preview", () => {
	it(
		"F2: an index write that fails at the seal: the preview counts the events it lost as the journal's drops",
		async () => {
			const command = loop(SHORT, WIDE);
			const reference = await runDir();
			const whole = await nativeRun(command, path.join(reference, "t.json"), path.join(reference, "t.index"));
			const all = BigInt(whole.sealHistory() ?? "0");
			const trace = await nativeRun(command, path.join(await runDir(), "t.json"), "/dev/full");
			const live = snapshot(trace);
			const spilled = BigInt(live.historySpilled ?? 0);
			const settled = settleRunTrace(
				live,
				() => trace.sealHistory(),
				() => snapshot(trace),
			);
			const preview = settled.trace;
			if (!preview) throw new Error("Expected the settled preview");
			const after = snapshot(trace);
			const info = `all=${all} spilled=${spilled} journal after the seal=${JSON.stringify(after.historyDropped)} preview historyDropped=${JSON.stringify(preview.historyDropped)} historyCut=${preview.historyCut} history=${preview.history?.length}`;
			console.log(`F2 ${info}`);
			// The trigger: the journal spilled, and every record is still in the index's buffer.
			expect(all, info).toBeGreaterThan(0n);
			expect(spilled, info).toBeGreaterThan(0n);
			expect(spilled * 32n, info).toBeLessThan(64n * 1024n);
			expect(settled.traceHistoryEvents, info).toBeUndefined();
			expect(dropped(after), info).toBe(spilled);
			// None of the events the journal lost is under "this result's preview left out".
			expect(dropped(preview), info).toBe(dropped(after));
			expect(preview.historyDropped, info).toEqual(after.historyDropped);
			expect(counted(preview), info).toBe(all);
			expect(shellTraceReplayNotice(preview), info).toContain(JOURNAL_DROPS);
		},
		TIMEOUT_MS,
	);
});

describe("a run stopped while its events still arrive", () => {
	it(
		"R1: settled while the run still writes events, its preview ends at the sealed artifact's last revision",
		async () => {
			const where = await runDir();
			const historyPath = path.join(where, "t.json");
			const indexPath = path.join(where, "t.index");
			const trace = new RunTrace(ENDLESS, { historyPath, indexPath, maxBytes: 0 });
			const stop = new AbortController();
			const running = new Shell().run({ command: ENDLESS, cwd: where, trace, signal: stop.signal }, () => {});
			try {
				// A real wait: the native run fills its journal on the platform clock, and the trace has no change event.
				const deadline = Date.now() + 60_000;
				while (snapshot(trace).historySpilled === undefined) {
					if (Date.now() > deadline) throw new Error("the endless run never spilled");
					await Bun.sleep(10);
				}
				// The run keeps writing events: settle it now, as a stop does before the native run ends.
				const before = snapshot(trace);
				const settled = settleRunTrace(
					before,
					() => trace.sealHistory(),
					() => snapshot(trace),
				);
				const preview = settled.trace;
				if (!preview) throw new Error("Expected the settled preview");
				const sealed = header(historyPath, indexPath);
				const info = `snapshot seq ${before.seq}, preview seq ${preview.seq}, artifact seq ${sealed.trace.seq}, artifact events ${sealed.length}, sealed ${settled.traceHistoryEvents}`;
				console.log(`R1 ${info}`);
				expect(settled.traceHistoryEvents, info).toBe(String(sealed.length));
				expect(preview.seq, info).toBe(sealed.trace.seq);
				const opened = openShellHistory(historyPath, indexPath, preview);
				expect(opened, info).toBeDefined();
				opened?.source.close();
			} finally {
				stop.abort();
				await running.catch(() => undefined);
			}
		},
		TIMEOUT_MS,
	);

	it(
		"R2: an endless run stopped (Esc) once it spilled: its result opens its sealed artifact, three times over",
		async () => {
			for (let attempt = 0; attempt < 3; attempt++) {
				const where = await runDir();
				const historyPath = path.join(where, "t.json");
				const indexPath = path.join(where, "t.index");
				const stop = new AbortController();
				let stopping: NodeJS.Timeout | undefined;
				const sealed: string[] = [];
				const errors: string[] = [];
				const result = await executeBash(ENDLESS, {
					cwd: where,
					timeout: 60_000,
					signal: stop.signal,
					onTrace: trace => {
						// A real delay: the native run keeps writing events on the platform clock until the stop lands.
						if (trace.historySpilled !== undefined) stopping ??= setTimeout(() => stop.abort(), 100);
					},
					traceHistory: { historyPath, indexPath, maxBytes: 0 },
					onTraceSealed: events => sealed.push(events),
					onTraceArtifactError: error => errors.push(error),
				});
				clearTimeout(stopping);
				const preview = result.trace;
				if (!preview) throw new Error("Expected the stopped run's preview");
				const artifact = header(historyPath, indexPath);
				const info = `attempt ${attempt}: preview seq ${preview.seq}, artifact seq ${artifact.trace.seq}, sealed ${JSON.stringify(sealed)}, errors ${JSON.stringify(errors)}`;
				console.log(`R2 ${info}`);
				expect(result.cancelled, info).toBe(true);
				expect(sealed, info).toEqual([String(artifact.length)]);
				expect(errors, info).toEqual([]);
				expect(preview.seq, info).toBe(artifact.trace.seq);
				const opened = openShellHistory(historyPath, indexPath, preview);
				expect(opened, info).toBeDefined();
				opened?.source.close();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"R3: an endless run the executor's own deadline stops once it spilled: its result opens its sealed artifact",
		async () => {
			// The native run gets no deadline here, so the executor's timer, the backstop for a native run that does not
			// answer, ends the call while events still arrive. `kill` ends the native run once the row has its result.
			const kill = new AbortController();
			let running: Promise<unknown> | undefined;
			const realRun = Shell.prototype.run;
			const run = spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
				const signal =
					options.signal instanceof AbortSignal ? AbortSignal.any([options.signal, kill.signal]) : kill.signal;
				const started = realRun.call(this, { ...options, timeoutMs: undefined, signal }, onChunk);
				running = started;
				return started;
			});
			try {
				const where = await runDir();
				const historyPath = path.join(where, "t.json");
				const indexPath = path.join(where, "t.index");
				const sealed: string[] = [];
				const errors: string[] = [];
				const result = await executeBash(ENDLESS, {
					cwd: where,
					timeout: 1_000,
					onTrace: () => {},
					traceHistory: { historyPath, indexPath, maxBytes: 0 },
					onTraceSealed: events => sealed.push(events),
					onTraceArtifactError: error => errors.push(error),
				});
				const preview = result.trace;
				if (!preview) throw new Error("Expected the timed-out run's preview");
				const artifact = header(historyPath, indexPath);
				const info = `preview seq ${preview.seq}, artifact seq ${artifact.trace.seq}, sealed ${JSON.stringify(sealed)}, errors ${JSON.stringify(errors)}, output ${JSON.stringify(result.output.slice(-160))}`;
				console.log(`R3 ${info}`);
				expect(result.timedOut, info).toBe(true);
				// The executor's timer ended it, not the native run.
				expect(result.output, info).toContain("the shell backend did not respond");
				expect(sealed, info).toEqual([String(artifact.length)]);
				expect(errors, info).toEqual([]);
				expect(preview.seq, info).toBe(artifact.trace.seq);
				const opened = openShellHistory(historyPath, indexPath, preview);
				expect(opened, info).toBeDefined();
				opened?.source.close();
			} finally {
				kill.abort();
				await running?.catch(() => undefined);
				run.mockRestore();
			}
		},
		TIMEOUT_MS,
	);
});

/** A model request's messages, as the loop sends them. */
function identity(messages: AgentMessage[]): Message[] {
	return messages.filter(
		message => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
	) as Message[];
}

describe("A1: a stopped run's result, through the agent loop", () => {
	for (const mode of ["foreground", "auto-background"] as const) {
		it(
			`${mode}: Esc after the journal spilled: the call's result names the sealed artifact, which opens with its preview`,
			async () => {
				await using stack = new AsyncDisposableStack();
				const cwd = await runDir();
				const manager = SessionManager.create(cwd, dir.join(`sessions-${mode}`), new FileSessionStorage());
				stack.defer(() => manager.close());
				const jobs = new AsyncJobManager({});
				stack.defer(async () => {
					await jobs.dispose({ timeoutMs: 2_000 });
				});
				const session = {
					cwd,
					hasUI: false,
					skills: [],
					getSessionFile: () => manager.getSessionFile() ?? null,
					getArtifactsDir: () => manager.getArtifactsDir(),
					getSessionId: () => `seal-order-${mode}`,
					getAgentId: () => "Main",
					asyncJobManager: jobs,
					settings: Settings.isolated({
						"async.enabled": false,
						"bashInterceptor.enabled": false,
						...(mode === "foreground"
							? { "bash.autoBackground.enabled": false }
							: { "bash.autoBackground.enabled": true, "bash.autoBackground.thresholdMs": 60_000 }),
					}),
					getClientBridge: () => undefined,
					allocateOutputArtifact: (kind: string) => manager.allocateArtifactPath(kind),
				} as unknown as ToolSession;
				// Wrapped as the session's tool registry wraps it.
				const bash = wrapToolWithMetaNotice(new BashTool(session));
				const mock = createMockModel({
					responses: [
						{ content: [{ type: "toolCall", id: "call-stop", name: "bash", arguments: { command: ENDLESS } }] },
						{ content: ["stopped"] },
					],
				});
				const stop = new AbortController();
				let stopping: NodeJS.Timeout | undefined;
				// Real timers: the native run writes its events on the platform clock. The deadline bounds the row.
				const deadline = setTimeout(() => stop.abort(new Error("row deadline")), 90_000);
				const frames: Frame[] = [];
				const events: AgentEvent[] = [];
				try {
					const run = agentLoop(
						[{ role: "user", content: "print forever", timestamp: Date.now() }],
						{ systemPrompt: [""], messages: [], tools: [bash] },
						{ model: mock.model, convertToLlm: identity },
						stop.signal,
						mock.stream,
					);
					for await (const event of run) {
						events.push(event);
						if (event.type !== "tool_execution_update" || event.toolCallId !== "call-stop") continue;
						const frame: Frame = event.partialResult;
						frames.push(frame);
						// Stop (Esc) once the journal spilled, while the run still writes: the live trace then counts
						// events only the artifact holds.
						if (frame.details?.trace?.historySpilled !== undefined) {
							stopping ??= setTimeout(() => stop.abort(), 200);
						}
					}
				} finally {
					clearTimeout(stopping);
					clearTimeout(deadline);
				}
				const end = events.find(
					(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
						event.type === "tool_execution_end" && event.toolCallId === "call-stop",
				);
				if (!end) throw new Error("Expected the call's result");
				const details: Details = end.result.details ?? {};
				const text = end.result.content
					.map((block: Frame["content"][number]) => (block.type === "text" ? block.text : ""))
					.join("");
				const shown = { ...details, trace: details.trace && `${details.trace.history?.length} events` };
				const info = `${mode}: isError=${end.isError} frames=${frames.length} details=${JSON.stringify(shown)} seq=${details.trace?.seq} text=${JSON.stringify(text.slice(-200))}`;
				console.log(`A1 ${info}`);
				expect(end.isError, info).toBe(true);
				expect(text, info).toMatch(/cancel|abort/i);
				const spilledFrames = frames.filter(frame => frame.details?.trace?.historySpilled !== undefined);
				expect(spilledFrames.length, info).toBeGreaterThan(0);
				// The call's result keeps the stopped run's preview, the sealed artifact and its seek index.
				expect(details.traceArtifact, info).toMatch(ARTIFACT);
				expect(details.traceIndex, info).toMatch(ARTIFACT);
				expect(details.traceArtifactError, info).toBeUndefined();
				const preview = details.trace;
				if (!preview) throw new Error(`Expected the stopped run's preview: ${info}`);
				const artifactPath = (url: string) => manager.getArtifactPath(url.replace(/^artifact:\/\//, ""));
				const historyPath = await artifactPath(details.traceArtifact ?? "");
				const indexPath = await artifactPath(details.traceIndex ?? "");
				if (!historyPath || !indexPath) throw new Error(`Expected both artifacts to resolve: ${info}`);
				const opened = openShellHistory(historyPath, indexPath, preview);
				expect(opened, `${info} artifact seq ${header(historyPath, indexPath).trace.seq}`).toBeDefined();
				const length = opened?.source.length ?? 0;
				opened?.source.close();
				expect(length, info).toBeGreaterThan(preview.history?.length ?? 0);
				// The card given that result replays the whole artifact, and promises nothing for later.
				const { presentation } = await replayOf(ENDLESS, frames.slice(-1), end.result, artifactPath);
				expect(presentation.timeline.length, info).toBe(length);
				expect(presentation.message ?? "", info).not.toContain(LATER);
			},
			TIMEOUT_MS,
		);
	}
});
