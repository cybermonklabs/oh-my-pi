import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ShellMinimizerSettings } from "@oh-my-pi/pi-coding-agent/exec/settings";
import {
	ABORT_STOP_WAIT_MS,
	applyDirenvPreflight,
	type BashResult,
	buildMinimizerOptions,
	executeBash,
	isPersistentShellCdCommand,
	OUTPUT_DROPPED_NOTICE,
	releaseShellSessions,
	SETTLED_TRACE_HISTORY_BYTES,
	UNREPORTED_OUTPUT_DROPPED,
} from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as direnvModule from "@oh-my-pi/pi-coding-agent/exec/direnv";
import { evaluateLoopCondition } from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-tui/tools/streaming-output";
import {
	defaultShellVizPreferences,
	readShellPresentation,
	shellVisualization,
} from "@oh-my-pi/pi-tui/tools/shell-viz";
import * as shellSnapshot from "@oh-my-pi/pi-coding-agent/utils/shell-snapshot";
import { encodeTerminalImage } from "@oh-my-pi/pi-coding-agent/utils/terminal-graphics";
import type { Shell, ShellRunResult } from "@oh-my-pi/pi-natives";
import * as piNatives from "@oh-my-pi/pi-natives";
import { $which, removeSyncWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace } from "@oh-my-pi/pi-wire";
import {
	BELOW_TOOL_NICE,
	BELOW_TOOL_SCORE,
	BELOW_TOOL_SCORE_TIMEOUT_MS,
	belowToolScore,
	SHELL_AND_CHILD_NICE,
	threadNices,
} from "../../utils/test/helpers/tool-process";

import { cfgBashDirenvLoadTimeoutMs, cfgShellPath } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { withoutAmbientShellPrefix } from "./helpers/ambient-shell-prefix";
import { createProductionChildEnv } from "../../../scripts/test-env";

// Matches the schema default for `tools.artifactHeadBytes` (20 KB) used by
// OutputSink when bash-executor pulls settings via resolveOutputSinkHeadBytes.
const ARTIFACT_HEAD_BYTES_DEFAULT = 20 * 1024;
const BACKGROUND_COMPLETION_RACE_MS = 750;
// Killed-vs-orphaned proof: the command's marker write is gated on a `release`
// file the test creates only AFTER the cancel has landed. A truly killed process
// never reaches the write; an orphan still polling reacts within one poll
// interval. This replaces the old "sleep a fixed marker delay, then look"
// approach, which paid that delay in wall-clock time on every run.
const KILL_POLL_SECONDS = "0.01"; // a survivor re-checks `release` every ~10ms
const KILL_SETTLE_MS = 25; // let the kill signal land before we touch `release`
const KILL_REACT_MS = 50; // > one poll interval: a survivor would write its marker

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-bash-exec-"));
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Make `shell` (`/bin/bash` by default) the user shell, with `homeDir` as its home; false on Windows or without it. */
function configureBashUserShell(homeDir: string, shell = "/bin/bash"): boolean {
	// Each mocked shell environment below is the shell's whole environment, so it names the test file's own
	// temporary directory: without TMPDIR the shell would write its temporary files in /tmp, which every test
	// process shares.
	if (process.platform === "win32" || !fs.existsSync(shell)) return false;
	cfgShellPath.set(Settings.instance, shell);
	vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
		shell,
		args: ["-c"],
		env: {
			PATH: Bun.env.PATH ?? "",
			TMPDIR: os.tmpdir(),
			HOME: homeDir,
			SHELL: shell,
		},
		prefix: undefined,
	});
	return true;
}

/** Resolve once `predicate()` holds or `deadlineMs` passes, polling every 2ms. */
async function pollUntil(predicate: () => boolean, deadlineMs: number): Promise<void> {
	while (!predicate() && Date.now() < deadlineMs) {
		await Bun.sleep(2);
	}
}

/**
 * Shell that blocks until `release` exists, then writes `marker`. Optionally
 * touches `started` first so a test can wait until the command is actually
 * running before cancelling it.
 */
function releaseGuardedWrite(marker: string, release: string, started?: string): string {
	const touch = started ? `touch ${shellQuote(started)}; ` : "";
	return `${touch}while [ ! -f ${shellQuote(release)} ]; do sleep ${KILL_POLL_SECONDS}; done; echo done > ${shellQuote(marker)}`;
}

/**
 * After a cancel has been observed, prove the command was killed (not orphaned):
 * settle so the kill lands, unblock a would-be survivor via `release`, then give
 * it more than one poll interval to write. A killed command never writes `marker`.
 */
async function expectMarkerNeverWritten(marker: string, release: string): Promise<void> {
	await Bun.sleep(KILL_SETTLE_MS);
	fs.writeFileSync(release, "");
	await Bun.sleep(KILL_REACT_MS);
	expect(fs.existsSync(marker)).toBe(false);
}

// Several cases route the native `Shell.run` by the exact command it receives, which a prefix rewrites.
withoutAmbientShellPrefix();

describe("executeBash", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = makeTempDir();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
	});

	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
		if (fs.existsSync(tempDir)) {
			removeSyncWithRetries(tempDir);
		}
	});

	it("publishes the same live native owner before each trace callback and settles to a trace no run holds", async () => {
		const snapshots: piNatives.RunTrace[] = [];
		const result = await executeBash("printf 'attached-native\\n'", {
			cwd: tempDir,
			timeout: 5000,
			onTrace: trace => {
				const source = shellVisualization(trace);
				if (!(source instanceof piNatives.RunTrace)) throw new Error("Expected the live native owner");
				snapshots.push(source);
				readShellPresentation(source, defaultShellVizPreferences(), trace);
			},
		});
		expect(snapshots.length).toBeGreaterThan(0);
		expect(new Set(snapshots).size).toBe(1);
		expect(result.trace).toBeDefined();
		if (!result.trace) throw new Error("Expected final native trace");
		// The settled trace outlives the run in its tool result: it restores its own owner, not the run's journal.
		const settled = shellVisualization(result.trace);
		expect(settled).toBeInstanceOf(piNatives.ShellVisualization);
		if (!settled) throw new Error("Expected the settled trace to restore");
		const replay = { ...defaultShellVizPreferences(), cursor: result.trace.history?.length ?? 0 };
		expect(readShellPresentation(settled, replay, result.trace).output).toBe("attached-native\n");
	});

	it("settles a long run to its newest history within the settled budget, and it replays", async () => {
		let live: ShellTrace | undefined;
		const filler = "x".repeat(64);
		const result = await executeBash(
			`i=0; while [ $i -lt 2000 ]; do printf 'line-%04d-%s\\n' "$i" '${filler}'; i=$((i+1)); done`,
			{
				cwd: tempDir,
				timeout: 30_000,
				onTrace: trace => {
					live = trace;
				},
			},
		);
		expect(result.exitCode).toBe(0);
		const settled = result.trace;
		if (!settled?.history || !live?.history) throw new Error("Expected live and settled native traces");
		expect(settled.historyTruncated).toBe(true);
		expect(live.history.length).toBeGreaterThan(settled.history.length);
		expect(settled.history).toEqual(live.history.slice(-settled.history.length));
		const kept = settled.history.reduce((bytes, entry) => bytes + JSON.stringify(entry).length, 0);
		expect(kept).toBeLessThanOrEqual(SETTLED_TRACE_HISTORY_BYTES);
		const next = JSON.stringify(live.history[live.history.length - settled.history.length - 1]).length;
		expect(kept + next).toBeGreaterThan(SETTLED_TRACE_HISTORY_BYTES);
		// With no trace artifact, nothing is sealed: the copy counts what it left out beside the journal's own drops.
		expect(settled.historyCut).toBe(String(live.history.length - settled.history.length));
		expect(settled.historyDropped).toEqual(live.historyDropped);
		expect(settled.historySpilled).toBeUndefined();
		// A persisted copy restores and replays the newest output; the evicted start is gone.
		const restored: unknown = JSON.parse(JSON.stringify(settled));
		if (!isShellTrace(restored)) throw new Error("Expected the bounded trace to validate");
		const source = shellVisualization(restored);
		if (!source) throw new Error("Expected the bounded trace to restore");
		const replay = { ...defaultShellVizPreferences(), cursor: restored.history?.length ?? 0 };
		const output = readShellPresentation(source, replay, restored).output;
		expect(output).toContain(`line-1999-${filler}\n`);
		expect(output).not.toContain("line-0000-");
	});

	it("seals a long run's trace artifact from its first event beside the bounded trace, and nothing for a run that fits", async () => {
		const traceHistory = {
			historyPath: path.join(tempDir, "trace.json"),
			indexPath: path.join(tempDir, "trace.index"),
			maxBytes: 0,
		};
		let live: ShellTrace | undefined;
		const sealed: string[] = [];
		const result = await executeBash(
			`i=0; while [ $i -lt 2000 ]; do printf 'line-%04d-%s\\n' "$i" '${"x".repeat(64)}'; i=$((i+1)); done`,
			{
				cwd: tempDir,
				timeout: 30_000,
				onTrace: trace => {
					live = trace;
				},
				traceHistory,
				onTraceSealed: events => sealed.push(events),
			},
		);
		expect(result.exitCode).toBe(0);
		const body = fs.readFileSync(traceHistory.historyPath);
		expect(body.subarray(0, 12).toString()).toBe('{"history":[');
		const whole: unknown = JSON.parse(body.toString("utf8"));
		if (!isShellTrace(whole) || !whole.history || !live?.history || !result.trace?.history)
			throw new Error("Expected the sealed, live and settled native traces");
		// The artifact holds every event from the run's first; the live journal kept only its newest.
		expect(sealed).toEqual([String(whole.history.length)]);
		expect(whole.historyDropped).toBeUndefined();
		expect(whole.historySpilled).toBeUndefined();
		const first = whole.history.find(event => event.kind === "Output");
		expect(typeof first?.text === "string" && first.text.startsWith("line-0000-")).toBe(true);
		expect(whole.history.slice(-live.history.length)).toEqual(live.history);
		expect(live.historySpilled).toBe(String(whole.history.length - live.history.length));
		// The result keeps its newest history and counts every event before it, none of them dropped.
		expect(result.trace.historyTruncated).toBe(true);
		expect(result.trace.historySpilled).toBeUndefined();
		expect(result.trace.historyDropped).toBeUndefined();
		expect(result.trace.history).toEqual(whole.history.slice(-result.trace.history.length));
		expect(result.trace.historyCut).toBe(String(whole.history.length - result.trace.history.length));
		// The seek index has a 32-byte record per event: the offset and length of its JSON in the artifact.
		const index = fs.readFileSync(traceHistory.indexPath);
		expect(index.length).toBe(whole.history.length * 32);
		for (const at of [0, whole.history.length - 1]) {
			const offset = Number(index.readBigUInt64LE(at * 32));
			const length = Number(index.readBigUInt64LE(at * 32 + 8));
			expect(JSON.parse(body.subarray(offset, offset + length).toString("utf8"))).toEqual(whole.history[at]);
		}

		const short = await executeBash("printf 'fits\\n'", {
			cwd: tempDir,
			timeout: 5000,
			onTrace: () => {},
			onTraceSealed: events => sealed.push(events),
			traceHistory: {
				historyPath: path.join(tempDir, "short.json"),
				indexPath: path.join(tempDir, "short.index"),
				maxBytes: 0,
			},
		});
		expect(short.trace?.historyTruncated).toBeUndefined();
		expect(short.trace?.historyCut).toBeUndefined();
		expect(sealed).toHaveLength(1);
	});

	/** How long a PTY user shell of these tests may run before its spawner kills it. */
	const PTY_DEADLINE_MS = 10_000;
	/** How long past that deadline a run may stay unsettled before the test ends it itself. */
	const PTY_GRACE_MS = 5_000;

	/**
	 * `run`, or a failure where it outlasts `ms`: `stop` then ends what it runs. The deadline settles whether `stop`
	 * returns or throws (a `PtySession.kill()` whose session teardown already closed), and its error then says so. A
	 * wall-clock deadline on purpose: it bounds real processes, which no fake clock stops.
	 */
	async function within<T>(ms: number, stop: () => void, run: Promise<T>): Promise<T> {
		const expired = new Error(`still running after ${ms} ms`);
		try {
			return await withTimeout(run, ms, expired);
		} catch (error) {
			if (error !== expired) throw error;
			try {
				stop();
			} catch (failure) {
				const reason = failure instanceof Error ? failure.message : String(failure);
				throw new Error(`${expired.message}; stopping it failed: ${reason}`, { cause: failure });
			}
			throw expired;
		}
	}

	/**
	 * `command` as a `!` command of a PTY user shell named `zsh` whose file is `body`, killed where it outlasts
	 * {@link PTY_DEADLINE_MS}, and ended through its abort where it stays unsettled {@link PTY_GRACE_MS} after;
	 * that file.
	 */
	async function runInPtyUserShell(
		body: string,
		command: string,
	): Promise<{ shell: string; run: Promise<BashResult> }> {
		const shell = path.join(tempDir, "zsh");
		await fs.promises.writeFile(shell, body, { mode: 0o700 });
		configureBashUserShell(tempDir, shell);
		const abort = new AbortController();
		const run = executeBash(command, {
			cwd: tempDir,
			useUserShell: true,
			timeout: PTY_DEADLINE_MS,
			signal: abort.signal,
			pty: { cols: 80, rows: 24, onChunk: () => {} },
		});
		return { shell, run: within(PTY_DEADLINE_MS + PTY_GRACE_MS, () => abort.abort(), run) };
	}

	// Failure mode: the PTY user shell of a `!` command, its child included, keeps Oh My Pi's OOM adjustment, so the
	// kernel, picking one process to kill for lack of memory, may kill Oh My Pi in its place; or the spawn changes Oh
	// My Pi's own value.
	const PTY_SCORE = "sets the score of the PTY user shell and its child, not the host";
	it.skipIf(!BELOW_TOOL_SCORE || Bun.env.PI_NO_PTY === "1")(
		PTY_SCORE,
		async () => {
			await belowToolScore(import.meta.path, PTY_SCORE, async before => {
				// The zsh PTY route, without depending on a machine's zsh installation or startup files.
				const score = "/proc/self/oom_score_adj";
				const { run } = await runInPtyUserShell(
					'#!/bin/sh\nexec /bin/sh -c "$3"\n',
					`[ -t 1 ] || exit 1; read -r score < ${score}; printf '%s\\n' "$score"; /bin/cat ${score}; :`,
				);
				const result = await run;
				expect(await Bun.file(score).text()).toBe(before);
				expect(result.exitCode).toBe(0);
				expect(result.output.trim()).toBe("1000\n1000");
			});
		},
		BELOW_TOOL_SCORE_TIMEOUT_MS,
	);

	// Failure mode: the PTY user shell of a `!` command, a child it starts before it reaches the command (as an rc
	// file does), or the command's child runs at Oh My Pi's nice value, so their threads take CPU from Oh My Pi's
	// own; or the spawn changes the nice value of a thread of Oh My Pi. The shell's file starts that child first.
	it.skipIf(!BELOW_TOOL_NICE || Bun.env.PI_NO_PTY === "1")(
		"starts the PTY user shell, a child of its startup, and the command's child at nice 19, not the host",
		async () => {
			const before = os.getPriority();
			const { run } = await runInPtyUserShell(
				"#!/bin/sh\n/usr/bin/cut -d' ' -f19 /proc/self/stat\nexec /bin/sh -c \"$3\"\n",
				`[ -t 1 ] || exit 1; ${SHELL_AND_CHILD_NICE}`,
			);
			const result = await run;
			expect(threadNices().filter(nice => nice !== before)).toEqual([]);
			expect(result.exitCode).toBe(0);
			expect(result.output.trim()).toBe("19\n19\n19");
		},
		PTY_DEADLINE_MS + PTY_GRACE_MS + 5_000,
	);

	// Failure mode: a user shell that cannot start (a script whose `#!` interpreter is missing) is reported as a
	// command that ran and exited 127, the exit of the shell that tried to exec it, or as a timeout. The PTY spawner
	// reports a failed exec as a spawn error with the OS's reason; the `!` command must report what that spawner
	// reports for the shell itself. A child that aborted instead dumped this process's core, which a pipe core
	// handler (systemd-coredump) took longer than the deadline to write.
	it.skipIf(process.platform !== "linux" || Bun.env.PI_NO_PTY === "1")(
		"reports a PTY user shell that cannot exec as its spawn does",
		async () => {
			const { shell, run } = await runInPtyUserShell("#!/nonexistent/interpreter\n", "true");
			const outcome = (start: Promise<{ exitCode?: number | null; timedOut?: boolean }>) =>
				start.then(
					result => (result.timedOut ? "timed out" : `ran: ${result.exitCode}`),
					(error: Error) => error.message,
				);
			const failure = await outcome(run);
			// The direct spawn, under the same deadline: the native session kills and reaps its child at it.
			const session = new piNatives.PtySession();
			const direct = await outcome(
				within(
					PTY_DEADLINE_MS + PTY_GRACE_MS,
					() => session.kill(),
					session.startArgv({
						application: shell,
						args: ["-i", "-c", "true"],
						cwd: tempDir,
						timeoutMs: PTY_DEADLINE_MS,
					}),
				),
			);
			expect(failure).not.toMatch(/^timed out$|^still running/);
			expect(direct).toContain("No such file or directory");
			expect(failure).toBe(direct);
		},
		2 * (PTY_DEADLINE_MS + PTY_GRACE_MS) + 5_000,
	);

	it("keeps tracing and restores a run whose values are not UTF-8", async () => {
		const result = await executeBash("v=$(printf '\\377'); : \"$v\"; echo done", {
			cwd: tempDir,
			timeout: 5000,
			onTrace: () => {},
		});
		expect(result.output.trim()).toBe("done");
		// The snapshot taken after the run ended still validated, byte values included.
		expect(result.trace?.status).toBe(0);
		const history = result.trace?.history ?? [];
		expect(history.find(event => event.kind === "Assign" && event.name === "v")?.value).toEqual([255]);
		expect(history.find(event => event.kind === "CmdExpanded" && event.argv?.[0] === ":")?.argv).toEqual([
			":",
			[255],
		]);

		// A persisted copy restores through the native owner and shows the variable.
		const restored: unknown = JSON.parse(JSON.stringify(result.trace));
		if (!isShellTrace(restored)) throw new Error("Expected the persisted trace to validate");
		const source = shellVisualization(restored);
		if (!source) throw new Error("Expected the persisted trace to restore");
		const presentation = readShellPresentation(source, defaultShellVizPreferences(), restored);
		expect(presentation.watches?.some(watch => watch.name === "v")).toBe(true);
	});

	it("omits minimizer options when the feature is disabled", () => {
		const group: ShellMinimizerSettings = {
			enabled: false,
			settingsPath: undefined,
			only: [],
			except: [],
			maxCaptureBytes: 4096,
			sourceOutlineLevel: "default",
			legacyFilters: undefined,
		};
		expect(buildMinimizerOptions(group)).toBeUndefined();
	});

	it.each([
		["cd", true],
		[" cd child ", true],
		["cd\tchild", true],
		["cd -", true],
		["cd --", true],
		["cd -- -P", true],
		['cd "#note"', true],
		['cd "two words"', true],
		["cd '~/literal'", true],
		["cd +1", false],
		['cd "+1"', false],
		["cd -- -1", false],
		["cd -- '+2'", false],
		["cd\npwd", false],
		["cd\rpwd", false],
		["cd -P", false],
		["cd -L /tmp", false],
		["cd #note", false],
		["cd child && pwd", false],
		["cd two words", false],
		['cd ""', false],
		["cd ~other", false],
		["echo cd child", false],
	] as const)("classifies persistent-shell cd routing for %j", (command, expected) => {
		expect(isPersistentShellCdCommand(command)).toBe(expected);
	});
	it("returns non-zero exit codes without cancellation", async () => {
		const result = await executeBash("exit 7", { cwd: tempDir, timeout: 5000 });
		expect(result.exitCode).toBe(7);
		expect(result.cancelled).toBe(false);
	});

	it("honors cwd", async () => {
		const result = await executeBash("pwd", { cwd: tempDir, timeout: 5000 });
		expect(result.output.trim()).toBe(tempDir);
	});

	it("extracts terminal graphics before sanitization on failed and truncated output", async () => {
		const image: ImageContent = {
			type: "image",
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
		};
		const frame = await encodeTerminalImage(image);
		const result = await executeBash(`printf '%s' ${shellQuote(frame)}; printf '%060000d\n' 0; printf tail; exit 7`, {
			cwd: tempDir,
			timeout: 5000,
		});

		expect(result.exitCode).toBe(7);
		expect(result.images).toHaveLength(1);
		expect(result.images?.[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(result.output).toContain("tail");
		expect(result.output).not.toContain("\x1b_G");
		expect(result.output).not.toContain(image.data);
	});

	it("extracts Sixel emitted by an arbitrary subprocess", async () => {
		const sixel = '\x1bP1;1q"1;1;3;6#1;2;100;0;0#1!3~\x1b\\';
		const result = await executeBash(`printf '%s' ${shellQuote(`before${sixel}after`)}`, {
			cwd: tempDir,
			timeout: 5000,
		});

		expect(result.output).toBe("beforeafter");
		expect(result.images).toHaveLength(1);
		expect(result.images?.[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(result.output).not.toContain("\x1bP");
	});

	it("keeps images emitted before a timeout", async () => {
		const image: ImageContent = {
			type: "image",
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
		};
		const frame = await encodeTerminalImage(image);
		// The deadline must land after the image is out, even when a loaded runner is slow to start the shell.
		const result = await executeBash(`printf '%s' ${shellQuote(frame)}; sleep 30`, {
			cwd: tempDir,
			timeout: 1_000,
		});

		expect(result.timedOut).toBe(true);
		expect(result.images).toHaveLength(1);
		expect(result.output).not.toContain("\x1b_G");
	});

	it("passes the full direnv-load budget when the command deadline is disabled (timeout: 0)", async () => {
		// A disabled command deadline (`timeout: 0`) must NOT collapse the direnv
		// export window to 0 ms — that would make AbortSignal.timeout(0) abort the
		// load instantly, silently dropping the repo's direnv env. The load keeps
		// its full `bash.direnvLoadTimeoutMs` budget. Spying on loadDirenvEnv both
		// captures the timeoutMs and short-circuits real direnv (null diff = no-op).
		const budget = cfgBashDirenvLoadTimeoutMs.get(await Settings.init());
		const spy = vi.spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue(null);

		await executeBash("true", { cwd: tempDir, timeout: 0 });

		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0][1]?.timeoutMs).toBe(budget);
		expect(spy.mock.calls[0][1]?.timeoutMs).not.toBe(0);
	});

	it("clamps the direnv-load budget to a positive command timeout smaller than it", async () => {
		// A positive caller timeout below the budget DOES clamp the direnv window,
		// proving the fix only relaxes the `timeout: 0` case and did not disable
		// clamping wholesale. Setting and options.timeout are both milliseconds.
		const budget = cfgBashDirenvLoadTimeoutMs.get(await Settings.init());
		const callerTimeout = 5;
		expect(callerTimeout).toBeLessThan(budget);
		const spy = vi.spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue(null);

		await executeBash("true", { cwd: tempDir, timeout: callerTimeout });

		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0][1]?.timeoutMs).toBe(Math.min(budget, callerTimeout));
	});

	it("honors symlinked cwd requests in persistent shells", async () => {
		if (process.platform === "win32") {
			return;
		}
		if (!configureBashUserShell(tempDir)) return;

		const realDir = path.join(tempDir, "real");
		const linkDir = path.join(tempDir, "link");
		fs.mkdirSync(realDir);
		fs.symlinkSync(realDir, linkDir, "dir");
		const sessionKey = `cwd-symlink-${Date.now()}`;

		await executeBash("pwd", { sessionKey, cwd: realDir, timeout: 5000, useUserShell: true });
		const result = await executeBash("pwd", { sessionKey, cwd: linkDir, timeout: 5000, useUserShell: true });

		expect(result.output.trim()).toBe(linkDir);
		expect(result.workingDir).toBe(linkDir);
	});

	it("applies non-interactive environment defaults", async () => {
		const result = await executeBash('echo "$AGENT:$GIT_TERMINAL_PROMPT:$PI_TEST_ENV"', {
			cwd: tempDir,
			timeout: 5000,
			env: { PI_TEST_ENV: "hello" },
		});
		expect(result.output.trim()).toBe("1:0:hello");
	});

	/** Creates a two-commit repo through `executeBash()`, isolated from user/system git config. */
	async function createTwoCommitRepo(): Promise<(command: string) => Promise<BashResult>> {
		const repoDir = path.join(tempDir, "repo");
		const globalConfigPath = path.join(tempDir, "gitconfig");
		fs.mkdirSync(repoDir);
		fs.writeFileSync(globalConfigPath, "");
		const sessionKey = `git-rebase-${path.basename(tempDir)}`;
		const run = (command: string) =>
			executeBash(command, {
				cwd: repoDir,
				timeout: 10_000,
				sessionKey,
				env: { GIT_CONFIG_GLOBAL: globalConfigPath, GIT_CONFIG_NOSYSTEM: "1" },
			});
		const setup = await run(
			[
				"git init -q -b main",
				"git config user.email t@example.com",
				"git config user.name t",
				"echo first > first.txt && git add -A && git commit -qm first",
				"echo second > second.txt && git add -A && git commit -qm second",
			].join(" && "),
		);
		expect(setup).toMatchObject({ exitCode: 0 });
		return run;
	}

	/** Writes a sequence-editor script that touches `marker` and exits with `exitCode`. */
	function writeEditorScript(marker: string, exitCode: number): string {
		const editorPath = path.join(tempDir, "sequence-editor.sh");
		fs.writeFileSync(editorPath, `#!/bin/sh\ntouch ${shellQuote(marker)}\nexit ${exitCode}\n`);
		fs.chmodSync(editorPath, 0o755);
		return editorPath;
	}

	it("bypasses a configured git sequence.editor during interactive rebase", async () => {
		if (process.platform === "win32" || !$which("git")) return;
		const marker = path.join(tempDir, "sequence-editor-ran");
		const editorPath = writeEditorScript(marker, 1);
		const run = await createTwoCommitRepo();
		expect(await run(`git config sequence.editor ${shellQuote(editorPath)}`)).toMatchObject({ exitCode: 0 });

		const rebase = await run("git rebase -i HEAD~1");

		expect(rebase).toMatchObject({ exitCode: 0 });
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("runs non-bash shellPath commands through the configured shell", async () => {
		if (process.platform === "win32") {
			return;
		}

		const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shellpath-"));
		const marker = path.join(shellDir, "fake-shell-ran");
		const markerEscaped = marker.replace(/'/g, "'\\''");
		const fakeShell = path.join(shellDir, "fake-shell");
		fs.writeFileSync(
			fakeShell,
			`#!/bin/sh
printf '%s\\n' "$*" > '${markerEscaped}'
while [ "$#" -gt 0 ]; do
	if [ "$1" = "-c" ]; then
		shift
		exec /bin/sh -c "$1"
	fi
	shift
done
exit 64
`,
		);
		fs.chmodSync(fakeShell, 0o755);
		cfgShellPath.set(Settings.instance, fakeShell);

		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: fakeShell,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: tempDir,
			},
			prefix: undefined,
		});

		try {
			const result = await executeBash("printf 'shell-ok\\n'", {
				cwd: tempDir,
				timeout: 5000,
				sessionKey: "custom-shell-path",
				useUserShell: true,
			});

			expect(result.cancelled).toBe(false);
			expect(result.exitCode).toBe(0);
			expect(result.output.trim()).toBe("shell-ok");
			expect(fs.readFileSync(marker, "utf8")).toContain("-l -c");
		} finally {
			removeSyncWithRetries(shellDir);
		}
	});

	it("persists cd, bare cd, and cd - when shortcut commands use a non-bash user shell", async () => {
		if (process.platform === "win32") return;

		const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cd-shellpath-"));
		const marker = path.join(shellDir, "fake-shell-ran");
		const fakeShell = path.join(shellDir, "fake-shell");
		const childDir = path.join(tempDir, "child");
		fs.mkdirSync(childDir);
		fs.writeFileSync(
			fakeShell,
			`#!/bin/sh
printf '%s\\n' "$*" > ${shellQuote(marker)}
while [ "$#" -gt 0 ]; do
	if [ "$1" = "-c" ]; then
		shift
		exec /bin/sh -c "$1"
	fi
	shift
done
exit 64
`,
		);
		fs.chmodSync(fakeShell, 0o755);
		cfgShellPath.set(Settings.instance, fakeShell);
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: fakeShell,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: tempDir,
			},
			prefix: undefined,
		});

		try {
			const sessionKey = `persistent-cd-${Date.now()}`;
			const moved = await executeBash("cd child", {
				cwd: tempDir,
				timeout: 5000,
				sessionKey,
				useUserShell: true,
			});

			expect(moved.exitCode).toBe(0);
			expect(moved.workingDir).toBe(childDir);
			expect(fs.existsSync(marker)).toBe(false);

			const home = await executeBash("cd", {
				cwd: childDir,
				timeout: 5000,
				sessionKey,
				useUserShell: true,
			});

			expect(home.exitCode).toBe(0);
			expect(home.workingDir).toBe(tempDir);
			expect(fs.existsSync(marker)).toBe(false);

			const returned = await executeBash("cd -", {
				cwd: tempDir,
				timeout: 5000,
				sessionKey,
				useUserShell: true,
			});

			expect(returned.exitCode).toBe(0);
			expect(returned.workingDir).toBe(childDir);
			expect(fs.existsSync(marker)).toBe(false);

			const pwd = await executeBash("pwd", {
				cwd: childDir,
				timeout: 5000,
				sessionKey,
				useUserShell: true,
			});
			expect(pwd.output.trim()).toBe(childDir);
			expect(fs.existsSync(marker)).toBe(true);
		} finally {
			removeSyncWithRetries(shellDir);
		}
	});

	it("uses executable SHELL for user-shell shortcut commands", async () => {
		if (process.platform === "win32") {
			return;
		}

		const originalShell = Bun.env.SHELL;
		const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-env-shell-"));
		const marker = path.join(shellDir, "env-shell-ran");
		const markerEscaped = marker.replace(/'/g, "'\\''");
		const fakeShell = path.join(shellDir, "fish");
		fs.writeFileSync(
			fakeShell,
			`#!/bin/sh
printf '%s\\n' "$*" > '${markerEscaped}'
while [ "$#" -gt 0 ]; do
	if [ "$1" = "-c" ]; then
		shift
		exec /bin/sh -c "$1"
	fi
	shift
done
exit 64
`,
		);
		fs.chmodSync(fakeShell, 0o755);
		Bun.env.SHELL = fakeShell;

		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: tempDir,
				SHELL: "/bin/bash",
			},
			prefix: undefined,
		});

		try {
			const result = await executeBash("printf 'env-shell-ok\\n'", {
				cwd: tempDir,
				timeout: 5000,
				sessionKey: "env-user-shell",
				useUserShell: true,
			});

			expect(result.cancelled).toBe(false);
			expect(result.exitCode).toBe(0);
			expect(result.output.trim()).toBe("env-shell-ok");
			// fish gets `-i` (interactive loads config.fish too) instead of `-l`,
			// so `status is-login` blocks in user config don't fire on `!` commands.
			expect(fs.readFileSync(marker, "utf8")).toContain("-i -c");
			expect(fs.readFileSync(marker, "utf8")).not.toContain("-l");
		} finally {
			if (originalShell === undefined) {
				delete Bun.env.SHELL;
			} else {
				Bun.env.SHELL = originalShell;
			}
			removeSyncWithRetries(shellDir);
		}
	});

	it("loads zshrc aliases for user-shell shortcut commands", async () => {
		if (process.platform === "win32") {
			return;
		}

		const zshPath = ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh", "/opt/homebrew/bin/zsh"].find(candidate =>
			fs.existsSync(candidate),
		);
		if (!zshPath) {
			return;
		}

		const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-zsh-shellpath-"));
		fs.writeFileSync(path.join(shellDir, ".zshrc"), "alias pi_shell_alias='printf zsh-alias-ok\\\\n'\n");
		cfgShellPath.set(Settings.instance, zshPath);

		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: zshPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: shellDir,
				// zsh reads `.zshrc` from `$ZDOTDIR` when set; terminal integrations
				// export their own, which would bypass the fixture rc.
				ZDOTDIR: shellDir,
				// The command runs through an interactive login zsh, which loads the
				// system `/etc/zshrc`. On macOS that pulls in
				// `/etc/zshrc_Apple_Terminal`, and under Apple Terminal it appends
				// "Saving session..." lines to the captured output on exit. `HOME`
				// does not isolate a system-level file; this is the opt-out Apple
				// documents in that script.
				SHELL_SESSIONS_DISABLE: "1",
			},
			prefix: undefined,
		});

		try {
			const result = await executeBash("pi_shell_alias", {
				cwd: tempDir,
				timeout: 5000,
				sessionKey: "zsh-shell-path",
				useUserShell: true,
			});

			expect(result.cancelled).toBe(false);
			expect(result.exitCode).toBe(0);
			expect(result.output.trim()).toBe("zsh-alias-ok");
		} finally {
			removeSyncWithRetries(shellDir);
		}
	});

	it("runs fish user-shell commands without login-shell side effects", async () => {
		if (process.platform === "win32") {
			return;
		}

		const fishPath = ["/usr/bin/fish", "/bin/fish", "/usr/local/bin/fish", "/opt/homebrew/bin/fish"].find(candidate =>
			fs.existsSync(candidate),
		);
		if (!fishPath) {
			return;
		}

		const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fish-shellpath-"));
		const configDir = path.join(shellDir, ".config", "fish");
		fs.mkdirSync(path.join(configDir, "conf.d"), { recursive: true });
		fs.writeFileSync(path.join(configDir, "config.fish"), "function pi_fish_fn; echo fish-fn-ok; end\n");
		// Login-gated snippet: fires only when the spawned fish is a login shell.
		fs.writeFileSync(
			path.join(configDir, "conf.d", "pi-login.fish"),
			"if status is-login; echo fish-login-side-effect; end\n",
		);
		cfgShellPath.set(Settings.instance, fishPath);

		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: fishPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: shellDir,
			},
			prefix: undefined,
		});

		try {
			const result = await executeBash("pi_fish_fn", {
				cwd: tempDir,
				timeout: 5000,
				sessionKey: "fish-shell-path",
				useUserShell: true,
			});

			expect(result.cancelled).toBe(false);
			expect(result.exitCode).toBe(0);
			// config.fish must still load (#1816 contract)…
			expect(result.output).toContain("fish-fn-ok");
			// …but the shell must not be a login shell.
			expect(result.output).not.toContain("fish-login-side-effect");
		} finally {
			removeSyncWithRetries(shellDir);
		}
	});

	it("runs zsh shortcut commands on a headless PTY with a color-capable TTY", async () => {
		if (process.platform === "win32" || Bun.env.PI_NO_PTY === "1") {
			return;
		}
		const zshPath = ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh", "/opt/homebrew/bin/zsh"].find(candidate =>
			fs.existsSync(candidate),
		);
		if (!zshPath) {
			return;
		}

		const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-zsh-pty-"));
		fs.writeFileSync(path.join(shellDir, ".zshrc"), "alias pi_pty_alias='printf pty-alias-ok'\n");
		cfgShellPath.set(Settings.instance, zshPath);

		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: zshPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: shellDir,
				ZDOTDIR: shellDir,
				SHELL_SESSIONS_DISABLE: "1",
			},
			prefix: undefined,
		});

		const rawChunks: string[] = [];
		try {
			const result = await executeBash(
				"pi_pty_alias; [ -t 1 ] && printf ' is-tty'; printf ' \\033[31mred\\033[0m'",
				{
					cwd: tempDir,
					timeout: 15000,
					sessionKey: "zsh-pty",
					useUserShell: true,
					pty: { cols: 80, rows: 24, onChunk: chunk => rawChunks.push(chunk) },
				},
			);

			expect(result.cancelled).toBe(false);
			expect(result.exitCode).toBe(0);
			// Interactive rc loaded (alias expanded) AND stdout was a real TTY.
			expect(result.output).toContain("pty-alias-ok");
			expect(result.output).toContain("is-tty");
			// The captured output stays sanitized while raw ANSI reaches the
			// renderer callback for vterm replay.
			expect(result.output).not.toContain("\u001b[31m");
			expect(rawChunks.join("")).toContain("\u001b[31mred\u001b[0m");
		} finally {
			removeSyncWithRetries(shellDir);
		}
	});

	it("lets the user answer a prompt in a zsh shortcut command through the PTY stdin writer (#17210)", async () => {
		if (process.platform === "win32" || Bun.env.PI_NO_PTY === "1") {
			return;
		}
		const zshPath = ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh", "/opt/homebrew/bin/zsh"].find(candidate =>
			fs.existsSync(candidate),
		);
		if (!zshPath) {
			return;
		}
		// An interactive zsh whose ZDOTDIR holds none of .zshenv, .zprofile, .zshrc and .zlogin
		// runs zsh-newuser-install where the zsh install ships it (Debian and Ubuntu do), and its
		// menu waits for a key before the command runs, so the prompt this test answers never
		// appears. An empty .zshrc is a startup file, so zsh runs the command straight away.
		fs.writeFileSync(path.join(tempDir, ".zshrc"), "");
		cfgShellPath.set(Settings.instance, zshPath);
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: zshPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: tempDir,
				ZDOTDIR: tempDir,
				SHELL_SESSIONS_DISABLE: "1",
			},
			prefix: undefined,
		});

		// Answer once the prompt is on screen and stdin is writable, in whichever
		// order those two callbacks arrive — like a user at the keyboard.
		let screen = "";
		let write: ((data: string) => void) | undefined;
		let answered = false;
		const answer = () => {
			if (answered || !write || !screen.includes("Choose [Y/n]:")) return;
			answered = true;
			write("y");
		};
		const result = await executeBash(
			"printf 'Choose [Y/n]: '; read -k 1 answer; printf '\\nANSWER=%s\\n' \"$answer\"",
			{
				cwd: tempDir,
				timeout: 15000,
				useUserShell: true,
				pty: {
					cols: 80,
					rows: 24,
					onStdin: writer => {
						write = writer;
						answer();
					},
					onChunk: chunk => {
						screen += chunk;
						answer();
					},
				},
			},
		);

		expect(result.timedOut).toBeUndefined();
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("ANSWER=y");
	});

	it("returns a real PID for background external commands", async () => {
		if (process.platform === "win32") {
			return;
		}

		// Redirect the backgrounded job's stdout so it doesn't hold the executor's
		// output pipe open (which would add the ~250ms background-drain grace);
		// `$!` reports the real external PID, which is all this test checks.
		const sleepBin = $which("sleep");
		if (!sleepBin) throw new Error("sleep executable not found");
		const result = await executeBash(`${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & echo $!`, {
			cwd: tempDir,
			timeout: 5000,
		});
		const pid = Number.parseInt(result.output.trim(), 10);
		expect(Number.isInteger(pid)).toBe(true);
		expect(pid).toBeGreaterThan(0);
		expect(() => process.kill(pid, 0)).not.toThrow();
		expect(() => process.kill(pid, "SIGKILL")).not.toThrow();
		// The shell reports the killed job when it reaps it, at a later command of this session. A job runs at nice 19,
		// so on a busy CPU its exit can come after the next test's command has ended: wait for it here, so that report
		// lands in this call's output and in no later test's.
		await executeBash(`wait ${pid}`, { cwd: tempDir, timeout: 5000 });
	});

	it("times out before follow-up output", async () => {
		if (process.platform === "win32") {
			return;
		}
		const result = await executeBash("sleep 10; echo done", { cwd: tempDir, timeout: 50 });
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("timed out");
		expect(result.output).not.toContain("done");
	});

	it("does not arm a deadline when timeout is zero", async () => {
		if (process.platform === "win32") {
			return;
		}
		// Compress any accidentally armed one-second deadline. The real command
		// runs longer than that compressed window, so the success result proves
		// timeout:0 left the execution deadline disabled without a 1.2s sleep.
		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
			realSetTimeout(
				handler,
				typeof ms === "number" && ms >= 1000 ? 5 : ms,
				...rest,
			)) as typeof globalThis.setTimeout);
		const result = await executeBash("sleep 0.03; echo done", { cwd: tempDir, timeout: 0 });
		expect(result.cancelled).toBe(false);
		expect(result.output.trim()).toBe("done");
	});

	it("answers at the stop bound, says the stop is not confirmed, and runs follow-ups on a fork while native abort cleanup stalls", async () => {
		if (process.platform === "win32") {
			return;
		}

		const originalRun = piNatives.Shell.prototype.run;
		let runCalls = 0;
		const dispatched = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			runCalls++;
			if (runCalls === 1) {
				onChunk?.(null, "started\n");
				dispatched.resolve();
				return new Promise(() => {});
			}
			return originalRun.call(this, options, onChunk);
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const controller = new AbortController();
		const promise = executeBash("sleep 10", {
			cwd: tempDir,
			// Not ABORT_STOP_WAIT_MS, so the compression below leaves the command's own deadline alone.
			timeout: 60_000,
			signal: controller.signal,
			sessionKey: "hung-native-abort",
		});
		await dispatched.promise;
		// The run never ends, so the result waits out the stop bound. Compress that bound (and the abort
		// cleanup limit, also 5 s) so the test does not sleep 5 s.
		const realSetTimeout = globalThis.setTimeout;
		const timeoutSpy = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
				realSetTimeout(handler, ms === ABORT_STOP_WAIT_MS ? 5 : ms, ...rest)) as typeof globalThis.setTimeout);
		controller.abort();

		const raced = await Promise.race([
			promise.then(result => ({ type: "result" as const, result })),
			Bun.sleep(750).then(() => ({ type: "timeout" as const })),
		]);
		timeoutSpy.mockRestore();

		expect(raced.type).toBe("result");
		if (raced.type === "result") {
			// The third state: a cancel whose run had not ended is not a stopped command.
			expect(raced.result.cancelled).toBe(false);
			expect(raced.result.stopUnconfirmed).toBe(true);
			expect(raced.result.output).toContain("its stop is not confirmed");
			expect(raced.result.output).toContain(UNREPORTED_OUTPUT_DROPPED);
			expect(raced.result.output).toContain("started");
		}
		expect(abortSpy).toHaveBeenCalled();

		const next = await executeBash("echo next", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "hung-native-abort",
		});
		expect(next.output.trim()).toBe("next");
		expect(runCalls).toBe(2);
	});

	it("heads the output with a notice and keeps the exit code when the shell dropped output past the timeout", async () => {
		// The shell's own side (a consumer that takes nothing for 2 s past the
		// deadline) is pi-shell's run_deadline test; here the native result says so.
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "first\n");
			return Promise.resolve({ exitCode: 0, cancelled: false, timedOut: false, outputDropped: true });
		});

		const result = await executeBash("printf 'first\\nsecond\\n'", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "output-dropped",
		});

		expect(result).toMatchObject({ exitCode: 0, cancelled: false });
		expect(result.timedOut).toBeUndefined();
		expect(result.output.split("\n")[0]).toBe(`[${OUTPUT_DROPPED_NOTICE}]`);
		expect(result.output).toContain("first");
	});

	/** What a stopped command's notice adds when the native run dropped part of its output. */
	const STOPPED_DROPPED = "part of the output was dropped";

	it("says a timed-out command's output was dropped when the native shell dropped part of it", async () => {
		// A run stopped by its deadline whose output did not all reach on_chunk (pi-shell's
		// run_deadline rows): the timeout notice must not hide the drop.
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "first\n");
			return Promise.resolve({ exitCode: undefined, cancelled: true, timedOut: true, outputDropped: true });
		});

		const result = await executeBash("printf 'first\\n'; sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "timed-out-output-dropped",
		});

		expect(result).toMatchObject({ exitCode: undefined, cancelled: true, timedOut: true });
		expect(result.output.split("\n")[0]).toBe(`[Command timed out after 5 seconds; ${STOPPED_DROPPED}]`);
		expect(result.output).toContain("first");
	});

	it("says a cancelled command's output was dropped when the native shell dropped part of it", async () => {
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "first\n");
			return Promise.resolve({ exitCode: undefined, cancelled: true, timedOut: false, outputDropped: true });
		});

		const result = await executeBash("printf 'first\\n'; sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "cancelled-output-dropped",
		});

		expect(result).toMatchObject({ exitCode: undefined, cancelled: true });
		expect(result.output.split("\n")[0]).toBe(`[Command cancelled; ${STOPPED_DROPPED}]`);
	});

	it("keeps a timed-out command's notice alone when the native shell dropped nothing", async () => {
		// The control for the two rows above: the same native result without the flag.
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "first\n");
			return Promise.resolve({ exitCode: undefined, cancelled: true, timedOut: true });
		});

		const result = await executeBash("printf 'first\\n'; sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "timed-out-output-whole",
		});

		expect(result.output.split("\n")[0]).toBe("[Command timed out after 5 seconds]");
	});

	// Failure mode: the caller's abort stopped taking output at once and never read the native result, so output
	// the run delivered after the abort, and the drop it reported, were both lost.
	it("keeps output a run delivers after the caller's abort, and heads it with the drop the run reports", async () => {
		const dispatched = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<ShellRunResult>();
		let deliver: ((error: null, chunk: string) => void) | undefined;
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			deliver = onChunk ?? undefined;
			onChunk?.(null, "first\n");
			dispatched.resolve();
			return ended.promise;
		});
		vi.spyOn(piNatives.Shell.prototype, "abort").mockImplementation(async () => {
			deliver?.(null, "after\n");
			ended.resolve({ exitCode: undefined, cancelled: true, timedOut: false, outputDropped: true });
		});
		const controller = new AbortController();
		const promise = executeBash("printf 'first\\n'; sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
			sessionKey: "aborted-delivers-after",
		});
		await dispatched.promise;
		controller.abort();
		const result = await promise;
		expect(result).toMatchObject({ exitCode: undefined, cancelled: true });
		expect(result.output.split("\n")[0]).toBe(`[Command cancelled; ${STOPPED_DROPPED}]`);
		expect(result.output).toContain("first");
		expect(result.output).toContain("after");
	});

	describe("on the user-shell PTY", () => {
		const savedNoPty = Bun.env.PI_NO_PTY;

		beforeEach(() => {
			// The PTY run is a stub here, so the path is taken wherever PI_NO_PTY is set.
			delete Bun.env.PI_NO_PTY;
			const zsh = path.join(tempDir, "zsh");
			fs.writeFileSync(zsh, "");
			cfgShellPath.set(Settings.instance, zsh);
			vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
				shell: zsh,
				args: ["-l", "-c"],
				env: { PATH: Bun.env.PATH ?? "", HOME: tempDir },
				prefix: undefined,
			});
		});

		afterEach(() => {
			if (savedNoPty === undefined) delete Bun.env.PI_NO_PTY;
			else Bun.env.PI_NO_PTY = savedNoPty;
		});

		function stubPtyRun(result: piNatives.PtyRunResult) {
			return vi.spyOn(piNatives.PtySession.prototype, "startArgv").mockImplementation((_options, onChunk) => {
				onChunk?.(null, "first\r\n");
				return Promise.resolve(result);
			});
		}

		const ptyOptions = (sessionKey: string) => ({
			cwd: tempDir,
			timeout: 5000,
			sessionKey,
			useUserShell: true,
			pty: { cols: 80, rows: 24, onChunk: () => {} },
		});

		it("heads a finished command's output with the notice when the PTY dropped part of it", async () => {
			const startArgv = stubPtyRun({ exitCode: 0, cancelled: false, timedOut: false, outputDropped: true });
			const result = await executeBash("printf 'first\\n'", ptyOptions("pty-output-dropped"));
			expect(startArgv).toHaveBeenCalled();
			expect(result).toMatchObject({ exitCode: 0, cancelled: false });
			expect(result.output.split("\n")[0]).toBe(`[${OUTPUT_DROPPED_NOTICE}]`);
			expect(result.output).toContain("first");
		});

		it("says a timed-out command's output was dropped when the PTY dropped part of it", async () => {
			stubPtyRun({ exitCode: undefined, cancelled: true, timedOut: true, outputDropped: true });
			const result = await executeBash("printf 'first\\n'", ptyOptions("pty-timed-out-dropped"));
			expect(result).toMatchObject({ cancelled: true, timedOut: true });
			expect(result.output.split("\n")[0]).toBe(`[Command timed out after 5 seconds; ${STOPPED_DROPPED}]`);
		});

		it("says a cancelled command's output was dropped when the PTY dropped part of it", async () => {
			stubPtyRun({ exitCode: undefined, cancelled: true, timedOut: false, outputDropped: true });
			const result = await executeBash("printf 'first\\n'", ptyOptions("pty-cancelled-dropped"));
			expect(result.output.split("\n")[0]).toBe(`[Command cancelled; ${STOPPED_DROPPED}]`);
		});

		it("adds no notice when the PTY dropped nothing", async () => {
			// The control for the PTY rows above.
			const startArgv = stubPtyRun({ exitCode: 0, cancelled: false, timedOut: false });
			const result = await executeBash("printf 'first\\n'", ptyOptions("pty-output-whole"));
			expect(startArgv).toHaveBeenCalled();
			expect(result.output.split("\n")[0]).toBe("first");
		});
	});

	it("restores persistent sessions after native abort cleanup settles", async () => {
		if (process.platform === "win32") {
			return;
		}

		const nativeResult = Promise.withResolvers<{ exitCode: undefined; cancelled: true; timedOut: false }>();
		const dispatched = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "started\n");
			dispatched.resolve();
			return nativeResult.promise;
		});
		vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const controller = new AbortController();
		const promise = executeBash("sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
			sessionKey: "settled-native-abort",
		});
		await dispatched.promise;
		controller.abort();
		await promise;

		nativeResult.resolve({ exitCode: undefined, cancelled: true, timedOut: false });
		await Bun.sleep(0);
		vi.restoreAllMocks();

		await executeBash("export PI_AFTER_ABORT=still_persistent", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "settled-native-abort",
		});
		const next = await executeBash("printf '%s\n' \"$PI_AFTER_ABORT\"", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "settled-native-abort",
		});
		expect(next.output.trim()).toBe("still_persistent");
	});

	it("releases a session's own and namespaced shells, leaving other sessions alone", async () => {
		// A session's shells are cached under the session key itself (the bash tool's
		// own) or under one namespace of it, `<label>:<session id>` (a /loop
		// condition uses `loop-condition:<id>`). Release must collect both, or a
		// disposed session keeps a native shell for the life of the process; another
		// session's namespaced shell is not its to drop.
		const id = crypto.randomUUID();
		const other = crypto.randomUUID();
		const colonId = `/work/repo:${crypto.randomUUID()}`;
		const run = (sessionKey: string, command: string) =>
			executeBash(command, { cwd: tempDir, timeout: 5000, sessionKey });
		const runLoop = (sessionId: string, command: string) =>
			evaluateLoopCondition({ command, until: false }, { cwd: tempDir, timeoutMs: 5000, sessionId });
		try {
			await run(id, "PI_PLAIN=kept");
			expect(await runLoop(id, "PI_LOOP=kept")).toEqual({ kind: "continue" });
			await run(other, "PI_OTHER=kept");
			expect(await runLoop(other, "PI_OTHER_LOOP=kept")).toEqual({ kind: "continue" });
			// A key whose front part is a path, not a surface label, is no namespace of
			// `id` even though its tail reads like one.
			const pathLike = `/work/repo:${id}`;
			await run(pathLike, "PI_PATH_KEY=kept");
			// A session id may itself contain a colon (a cwd-derived session name);
			// that session's own shells are still its to release.
			await run(colonId, "PI_COLON=kept");
			expect(await runLoop(colonId, "PI_COLON_LOOP=kept")).toEqual({ kind: "continue" });

			releaseShellSessions(id);
			releaseShellSessions(colonId);

			expect((await run(id, 'printf "[%s]" "$PI_PLAIN"')).output).toBe("[]");
			expect(await runLoop(id, 'test -z "$PI_LOOP"')).toEqual({ kind: "continue" });
			expect((await run(colonId, 'printf "[%s]" "$PI_COLON"')).output).toBe("[]");
			expect(await runLoop(colonId, 'test -z "$PI_COLON_LOOP"')).toEqual({ kind: "continue" });
			// A key that is neither the id nor a namespace of it survives the other
			// session's release, and another session's shells survive both.
			expect((await run(pathLike, 'printf "[%s]" "$PI_PATH_KEY"')).output).toBe("[kept]");
			expect((await run(other, 'printf "[%s]" "$PI_OTHER"')).output).toBe("[kept]");
			expect(await runLoop(other, 'test "$PI_OTHER_LOOP" = kept')).toEqual({ kind: "continue" });
		} finally {
			releaseShellSessions(id);
			releaseShellSessions(other);
			releaseShellSessions(colonId);
			releaseShellSessions(`/work/repo:${id}`);
		}
	});

	it.skipIf(process.platform === "win32")(
		"retains live background jobs when an in-use namespaced shell is released before settling",
		async () => {
			const id = crypto.randomUUID();
			const pidFile = path.join(tempDir, "in-use-release-pid");
			const gateFile = path.join(tempDir, "in-use-release-gate");
			const sleepBin = $which("sleep");
			if (!sleepBin) throw new Error("sleep executable not found");
			const liveJobsSpy = vi.spyOn(piNatives.Shell.prototype, "liveBackgroundJobCount");
			let pid: number | undefined;
			try {
				const pending = evaluateLoopCondition(
					{
						command: `PI_IN_USE_LOOP=kept; ${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & echo $! > ${shellQuote(pidFile)}; while [ ! -f ${shellQuote(gateFile)} ]; do ${shellQuote(sleepBin)} 0.02; done`,
						until: false,
					},
					{ cwd: tempDir, timeoutMs: 5000, sessionId: id },
				);
				await pollUntil(() => {
					if (!fs.existsSync(pidFile)) return false;
					const parsed = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
					if (!Number.isInteger(parsed)) return false;
					pid = parsed;
					return true;
				}, Date.now() + 4000);
				if (pid === undefined) throw new Error("Timed out waiting for background job PID");

				// Release the session while the condition shell is still in flight.
				// `releaseShellSessions` removes the cached key immediately, but cannot
				// retain the shell yet because `shellSessionsInUse` still holds it.
				releaseShellSessions(id);
				expect(liveJobsSpy).not.toHaveBeenCalled();

				fs.writeFileSync(gateFile, "ok");
				expect(await pending).toEqual({ kind: "continue" });
				expect(liveJobsSpy).toHaveBeenCalledTimes(1);
				// Drop `liveJobsSpy.mock.contexts` so the spy does not keep the released
				// `Shell` alive across `Bun.gc(true)` below.
				liveJobsSpy.mockRestore();

				// A follow-up condition starts a fresh shell while the released one stays
				// retained until its background child exits.
				expect(
					await evaluateLoopCondition(
						{ command: 'test -z "$PI_IN_USE_LOOP"', until: false },
						{ cwd: tempDir, timeoutMs: 5000, sessionId: id },
					),
				).toEqual({ kind: "continue" });

				Bun.gc(true);
				await Bun.sleep(50);
				let alive = true;
				try {
					process.kill(pid, 0);
				} catch {
					alive = false;
				}
				expect(alive).toBe(true);
			} finally {
				if (pid !== undefined) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
				releaseShellSessions(id);
			}
		},
	);

	it("aborts the shell without aborting its native signal when the JavaScript timeout fallback wins", async () => {
		// Compress the JS-side fallback timer (floored at 1000ms in the source) so
		// the safety-net fires deterministically without a real 1s wait. Only long
		// timers are shrunk — fs/subprocess setup keeps real scheduling — and the
		// reported "1 seconds" derives from the configured timeout, not the timer.
		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
			realSetTimeout(
				handler,
				typeof ms === "number" && ms >= 1000 ? 5 : ms,
				...rest,
			)) as typeof globalThis.setTimeout);

		let nativeSignal: AbortSignal | undefined;
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((options, onChunk) => {
			if (options.signal instanceof AbortSignal) {
				nativeSignal = options.signal;
			}
			onChunk?.(null, "streamed-before-timeout\n");
			return Promise.withResolvers<never>().promise;
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const result = await executeBash("sleep 10", {
			cwd: tempDir,
			timeout: 1000,
			sessionKey: "explicit-timeout-keeps-native-signal",
		});

		// The watchdog won while the native run was still going: the same third state, not a
		// stopped command (#10308).
		expect(result.cancelled).toBe(false);
		expect(result.stopUnconfirmed).toBe(true);
		expect(result.timedOut).toBe(true);
		expect(result.output).toContain("streamed-before-timeout");
		expect(result.output).toContain("Command timed out after 1 seconds");
		expect(result.output).toContain("its stop is not confirmed");
		expect(result.output).toContain("the shell backend did not respond");
		// The control for the stop-bound rows: this notice says the output may be incomplete already.
		expect(result.output).not.toContain("had not reported");
		expect(nativeSignal?.aborted).toBe(false);
		expect(abortSpy).toHaveBeenCalledTimes(1);
	});

	it("explicitly aborts an overlapping one-shot shell when timeout cleanup stalls", async () => {
		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
			realSetTimeout(
				handler,
				typeof ms === "number" && ms >= 1000 ? 5 : ms,
				...rest,
			)) as typeof globalThis.setTimeout);

		const ownerResult = Promise.withResolvers<ShellRunResult>();
		const isolatedResult = Promise.withResolvers<ShellRunResult>();
		const ownerDispatched = Promise.withResolvers<void>();
		const isolatedDispatched = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(options => {
			if (options.command === "owner") {
				ownerDispatched.resolve();
				return ownerResult.promise;
			}
			isolatedDispatched.resolve();
			return isolatedResult.promise;
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const owner = executeBash("owner", {
			cwd: tempDir,
			timeout: 0,
			sessionKey: "stalled-one-shot-timeout",
		});
		await ownerDispatched.promise;
		const overlapping = executeBash("isolated", {
			cwd: tempDir,
			timeout: 1000,
			sessionKey: "stalled-one-shot-timeout",
		});
		await isolatedDispatched.promise;

		const result = await overlapping;
		// The abort went out and the native run never answered it: the third state, not a
		// command known to have stopped (#10308).
		expect(result.cancelled).toBe(false);
		expect(result.stopUnconfirmed).toBe(true);
		expect(result.timedOut).toBe(true);
		expect(result.output).toContain("its stop is not confirmed");
		expect(abortSpy).toHaveBeenCalledTimes(1);

		isolatedResult.resolve({ exitCode: undefined, cancelled: true, timedOut: true });
		ownerResult.resolve({ exitCode: 0, cancelled: false, timedOut: false });
		await owner;
	});

	it("aborts before follow-up output", async () => {
		if (process.platform === "win32") {
			return;
		}
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const promise = executeBash("echo started; sleep 10; echo done", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
			onChunk: () => started.resolve(),
		});
		await started.promise;
		controller.abort();
		const result = await promise;
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("Command cancelled");
		expect(result.output).not.toContain("done");
	});

	it("runs overlapping calls on the same session key concurrently", async () => {
		if (process.platform === "win32") return;

		const sessionKey = "parallel-overlap";
		const started = path.join(tempDir, "overlap-owner.started");
		const release = path.join(tempDir, "overlap-owner.release");
		const controller = new AbortController();
		const deadline = Date.now() + 4000;
		let ownerSettled = false;
		const owner = executeBash(
			`touch ${shellQuote(started)}; while [ ! -f ${shellQuote(release)} ]; do sleep 0.02; done; echo "A-done"`,
			{ cwd: tempDir, timeout: 0, sessionKey, signal: controller.signal },
		).finally(() => {
			ownerSettled = true;
		});
		const calls = [owner];
		let overlapPassed = false;
		try {
			await pollUntil(() => fs.existsSync(started), deadline);
			expect(fs.existsSync(started)).toBe(true);

			let overlappingSettled = false;
			const overlapping = executeBash('echo "B-done"', {
				cwd: tempDir,
				timeout: 0,
				sessionKey,
				signal: controller.signal,
			}).finally(() => {
				overlappingSettled = true;
			});
			calls.push(overlapping);
			// A serialized call cannot finish until the owner is explicitly released.
			await pollUntil(() => overlappingSettled, Date.now() + 4000);
			expect(overlappingSettled).toBe(true);
			const overlappingResult = await overlapping;
			expect(overlappingResult.exitCode).toBe(0);
			expect(overlappingResult.output).toContain("B-done");
			expect(ownerSettled).toBe(false);
			overlapPassed = true;
		} finally {
			try {
				await Bun.write(release, "");
				if (overlapPassed) await pollUntil(() => ownerSettled, Date.now() + 4000);
			} finally {
				controller.abort();
				await Promise.allSettled(calls);
			}
		}
		const ownerResult = await owner;
		expect(ownerResult.exitCode).toBe(0);
		expect(ownerResult.output).toContain("A-done");
	});

	it("keeps the owner session usable when an overlapping call times out", async () => {
		if (process.platform === "win32") return;

		const sessionKey = "parallel-timeout-isolation";
		const started = path.join(tempDir, "owner.started");
		const release = path.join(tempDir, "owner.release");
		// The owner holds the persistent session open (blocked on `release`) so the
		// overlapping call is guaranteed to find the session busy and degrade to an
		// isolated one-shot shell — the path whose timeout cleanup must NOT touch
		// the owner's persistent session.
		const owner = executeBash(
			`touch ${shellQuote(started)}; while [ ! -f ${shellQuote(release)} ]; do sleep 0.02; done; echo "owner-done"`,
			{ cwd: tempDir, timeout: 5000, sessionKey },
		);
		await pollUntil(() => fs.existsSync(started), Date.now() + 4000);
		expect(fs.existsSync(started)).toBe(true);

		// Overlaps the owner; degrades to an isolated shell and times out there.
		const overlapping = await executeBash("sleep 5", { cwd: tempDir, timeout: 100, sessionKey });
		expect(overlapping.cancelled).toBe(true);

		// The overlapping timeout must not quarantine or delete the persistent
		// session owned by the first call: release it and confirm it completes.
		fs.writeFileSync(release, "");
		const ownerResult = await owner;
		expect(ownerResult.exitCode).toBe(0);
		expect(ownerResult.output).toContain("owner-done");

		const after = await executeBash('echo "still-ok"', { cwd: tempDir, timeout: 5000, sessionKey });
		expect(after.exitCode).toBe(0);
		expect(after.output).toContain("still-ok");
	});
	it("streams output chunks", async () => {
		const chunks: string[] = [];
		const result = await executeBash("i=1; while [ $i -le 20 ]; do echo line$i; i=$((i+1)); done", {
			cwd: tempDir,
			timeout: 5000,
			onChunk: chunk => {
				chunks.push(chunk);
			},
		});
		// At least one chunk should have been delivered to onChunk
		const combined = chunks.join("");
		expect(combined).toContain("line1");
		// Final result always has the complete output regardless of chunk throttle
		expect(result.output).toContain("line1");
		expect(result.output).toContain("line20");
	});

	it("streams large output without exhausting memory", async () => {
		if (process.platform === "win32") {
			return;
		}
		let sawChunk = false;
		const result = await executeBash("awk 'BEGIN { for (i = 0; i < 100000; i++) printf \"a\" }'", {
			cwd: tempDir,
			timeout: 5000,
			onChunk: () => {
				sawChunk = true;
			},
		});
		expect(sawChunk).toBe(true);
		expect(result.totalBytes).toBe(100000);
		expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(result.output).toContain("a");
	});

	it("handles large output without freeze or OOM", async () => {
		if (process.platform === "win32") return;

		// Once raw output exceeds the truncation cap, the streaming + middle-elision
		// path is volume-independent, so a few hundred KB exercises the same
		// no-freeze / no-OOM contract the original 40MB did without paying several
		// seconds to generate it. 100k lines of `seq` is ~690KB — an order of
		// magnitude past the ~71KB head+tail cap asserted below.
		const lineCount = 100_000;
		let chunkCount = 0;
		const start = Date.now();
		const result = await executeBash(`seq 1 ${lineCount}`, {
			cwd: tempDir,
			timeout: 10_000,
			onChunk: () => {
				chunkCount++;
			},
		});
		const elapsed = Date.now() - start;

		// Should complete, not hang or OOM
		expect(result.exitCode).toBe(0);
		expect(result.cancelled).toBe(false);

		// Output summary reflects every line even though the visible text is capped.
		expect(result.totalLines).toBeGreaterThanOrEqual(lineCount);

		// Truncated output stays bounded by head + tail + marker overhead
		// (middle-elision keeps the head budget plus the tail spill window) — proof
		// the full ~690KB stream was never accumulated in the visible buffer.
		expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES + ARTIFACT_HEAD_BYTES_DEFAULT + 1024);

		// The tail should still contain numeric values near the end of the range.
		// BSD `seq` on macOS formats large numbers in scientific notation, so parse
		// the final lines numerically instead of matching one exact decimal string.
		const tailValues = result.output
			.split("\n")
			.slice(-1000)
			.map(line => Number(line.trim()))
			.filter(Number.isFinite);
		expect(tailValues.some(value => value >= lineCount - 500 && value <= lineCount)).toBe(true);

		// Chunks are coalesced by the read buffer, so onChunk fires orders of
		// magnitude less often than once per line — the proof the stream is neither
		// delivered line-by-line nor buffered whole.
		expect(chunkCount).toBeLessThan(lineCount / 100);

		// Should complete promptly (not frozen).
		expect(elapsed).toBeLessThan(10_000);
	}, 15_000);

	it("sources snapshot env vars across session commands", async () => {
		if (process.platform === "win32") {
			return;
		}
		const bashPath = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
		if (!fs.existsSync(bashPath)) {
			return;
		}
		const snapshotPath = path.join(tempDir, "snapshot.sh");
		fs.writeFileSync(snapshotPath, "export PI_SNAPSHOT_TEST=from_snapshot\n");
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: bashPath,
			args: ["-l", "-c"],
			// A login shell in a home of its own reads no `~/.bash_profile` of the developer's.
			env: createProductionChildEnv({ PATH: Bun.env.PATH }),
			prefix: undefined,
		});
		vi.spyOn(shellSnapshot, "getOrCreateSnapshot").mockResolvedValue(snapshotPath);
		const sessionKey = "snapshot-test";
		await executeBash("true", { cwd: tempDir, timeout: 5000, sessionKey });
		const result = await executeBash("echo $PI_SNAPSHOT_TEST", { cwd: tempDir, timeout: 5000, sessionKey });
		expect(result.output.trim()).toBe("from_snapshot");
	});

	it("sources large bash functions without base64 eval wrappers", async () => {
		if (process.platform === "win32") {
			return;
		}
		const realBashPath = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
		if (!fs.existsSync(realBashPath)) {
			return;
		}

		const bashPath = path.join(tempDir, "test-bash");
		fs.symlinkSync(realBashPath, bashPath);
		const largeBody = Array.from({ length: 200 }, (_, index) => `    echo "snapshot ${index}"`).join("\n");
		fs.writeFileSync(path.join(tempDir, ".bashrc"), `pi_snapshot_large_function ()\n{\n${largeBody}\n}\n`);

		vi.spyOn(os, "homedir").mockReturnValue(tempDir);
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: bashPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				TMPDIR: os.tmpdir(),
				HOME: tempDir,
			},
			prefix: undefined,
		});

		const snapshotPath = await shellSnapshot.getOrCreateSnapshot(bashPath, {
			PATH: Bun.env.PATH ?? "",
			TMPDIR: os.tmpdir(),
			HOME: tempDir,
		});
		const snapshot = fs.readFileSync(snapshotPath!, "utf8");
		expect(snapshot).toContain("pi_snapshot_large_function");
		expect(snapshot).not.toContain("base64 -d");

		const result = await executeBash("printf 'snapshot_ok\\n'", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "large-function-snapshot",
		});
		expect(result.cancelled).toBe(false);
		expect(result.output.trim()).toBe("snapshot_ok");
	});

	it("runs compound aliases from the user's shell snapshot (issue #3234)", async () => {
		if (process.platform === "win32") return;
		const bashPath = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
		if (!fs.existsSync(bashPath)) return;

		// Pre-seed a snapshot with an alias whose body needs real shell parsing
		// (subshell, separator, pipe, `&&`), shaped like Fedora's default `which`
		// alias. Alias expansion re-reads the body as shell input, so the whole
		// compound command runs instead of `(echo` becoming the command name.
		const snapshotPath = path.join(tempDir, "snapshot.sh");
		fs.writeFileSync(
			snapshotPath,
			[
				"unalias -a 2>/dev/null || true",
				"shopt -s expand_aliases",
				"alias -- shout='(echo one; echo two) | tr a-z A-Z && echo done'",
				"alias -- ll='ls -l'",
				"",
			].join("\n"),
		);

		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: bashPath,
			args: ["-l", "-c"],
			env: createProductionChildEnv({ PATH: Bun.env.PATH }),
			prefix: undefined,
		});
		vi.spyOn(shellSnapshot, "getOrCreateSnapshot").mockResolvedValue(snapshotPath);

		const result = await executeBash("shout", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "compound-alias-snapshot",
		});

		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.output).not.toContain("command not found");
		expect(result.output.trim().split("\n")).toEqual(["ONE", "TWO", "done"]);
	});

	it("does not allow exec to replace the host", async () => {
		const result = await executeBash("exec echo hi", { cwd: tempDir, timeout: 5000 });
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).not.toBeUndefined();
		if (!result.output.includes("hi")) {
			expect(result.output.toLowerCase()).toContain("exec");
		}
	});

	it("completes even when background job keeps stdout pipe open", async () => {
		if (process.platform === "win32") return;

		const runPromise = executeBash("{ sleep 2; echo late; } & echo immediate", {
			cwd: tempDir,
			timeout: 5000,
		});
		const timed = await Promise.race([
			runPromise.then(result => ({ type: "result" as const, result })),
			Bun.sleep(BACKGROUND_COMPLETION_RACE_MS).then(() => ({ type: "timeout" as const })),
		]);

		expect(timed.type).toBe("result");
		if (timed.type === "result") {
			expect(timed.result.cancelled).toBe(false);
			expect(timed.result.exitCode).toBe(0);
			expect(timed.result.output).toContain("immediate");
		}
	});
	it("kills spawned process on timeout (not just orphans it)", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker.txt");
		const release = path.join(tempDir, "marker.release");

		// The foreground command can only write its marker once `release` exists,
		// which we never create until after the timeout fires. A killed process
		// never reaches the write; an un-killed one would the moment we release it.
		const result = await executeBash(releaseGuardedWrite(marker, release), {
			cwd: tempDir,
			timeout: 50,
		});

		expect(result.cancelled).toBe(true);
		await expectMarkerNeverWritten(marker, release);
	});

	it("kills background jobs on timeout", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker-bg.txt");
		const release = path.join(tempDir, "marker-bg.release");

		// The marker writer is a backgrounded subshell that survives the foreground
		// `sleep` unless the whole process group is killed on timeout.
		const result = await executeBash(`{ ${releaseGuardedWrite(marker, release)}; } & sleep 10`, {
			cwd: tempDir,
			timeout: 50,
		});

		expect(result.cancelled).toBe(true);
		await expectMarkerNeverWritten(marker, release);
	});

	it("kills background jobs on abort", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker-bg-abort.txt");
		const release = path.join(tempDir, "marker-bg-abort.release");
		const started = path.join(tempDir, "marker-bg-abort.started");
		const controller = new AbortController();

		const promise = executeBash(`{ ${releaseGuardedWrite(marker, release, started)}; } & sleep 10`, {
			cwd: tempDir,
			timeout: 10000,
			signal: controller.signal,
		});

		// Abort only once the backgrounded subshell is actually running.
		await pollUntil(() => fs.existsSync(started), Date.now() + 4000);
		expect(fs.existsSync(started)).toBe(true);
		controller.abort();
		const result = await promise;

		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("Command cancelled");
		await expectMarkerNeverWritten(marker, release);
	});

	it.skipIf(process.platform === "win32").each(["timeout", "abort"] as const)(
		"keeps the session's variables and background jobs when a later command ends by %s, as Ctrl+C does",
		async ending => {
			const sessionKey = crypto.randomUUID();
			const sleepBin = $which("sleep");
			if (!sleepBin) throw new Error("sleep executable not found");
			const started = await executeBash(`${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & bg=$!; echo $bg`, {
				cwd: tempDir,
				timeout: 5000,
				sessionKey,
			});
			const pid = Number.parseInt(started.output.trim(), 10);
			expect(pid).toBeGreaterThan(0);
			try {
				const controller = new AbortController();
				const laterStarted = path.join(tempDir, "later.started");
				const later = executeBash(`touch ${shellQuote(laterStarted)}; sleep 10`, {
					cwd: tempDir,
					timeout: ending === "timeout" ? 200 : 10_000,
					signal: controller.signal,
					sessionKey,
				});
				if (ending === "abort") {
					await pollUntil(() => fs.existsSync(laterStarted), Date.now() + 4000);
					controller.abort();
				}
				expect((await later).cancelled).toBe(true);
				const after = await executeBash('echo "$bg"', { cwd: tempDir, timeout: 5000, sessionKey });
				expect(after.output.trim()).toBe(String(pid));
				expect(() => process.kill(pid, 0)).not.toThrow();
			} finally {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
				releaseShellSessions(sessionKey);
			}
		},
	);

	it("kills spawned process on abort (not just orphans it)", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker.txt");
		const release = path.join(tempDir, "marker.release");
		const started = path.join(tempDir, "marker.started");
		const controller = new AbortController();

		const promise = executeBash(releaseGuardedWrite(marker, release, started), {
			cwd: tempDir,
			timeout: 10000,
			signal: controller.signal,
		});

		// Abort only once the foreground command is actually running.
		await pollUntil(() => fs.existsSync(started), Date.now() + 4000);
		expect(fs.existsSync(started)).toBe(true);
		controller.abort();
		const result = await promise;

		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("Command cancelled");
		await expectMarkerNeverWritten(marker, release);
	});
	it("waits for native timeout teardown to flush piped output", async () => {
		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
			realSetTimeout(
				handler,
				ms === 1000 ? 5 : typeof ms === "number" && ms > 1000 ? 50 : ms,
				...rest,
			)) as typeof globalThis.setTimeout);

		let nativeSignal: AbortSignal | undefined;
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((options, onChunk) => {
			if (options.signal instanceof AbortSignal) {
				nativeSignal = options.signal;
			}
			const nativeResult = Promise.withResolvers<piNatives.ShellRunResult>();
			realSetTimeout(() => {
				onChunk?.(null, "flushed-during-timeout\n");
				nativeResult.resolve({ exitCode: undefined, cancelled: false, timedOut: true });
			}, 20);
			return nativeResult.promise;
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const result = await executeBash("producer | tail -5", {
			cwd: tempDir,
			timeout: 1000,
			sessionKey: "native-timeout-flushes-pipeline",
		});

		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("flushed-during-timeout");
		expect(result.output).toContain("Command timed out after 1 seconds");
		// Native-confirmed timeout: no "backend did not respond" caveat.
		expect(result.output).not.toContain("the shell backend did not respond");
		expect(nativeSignal?.aborted).toBe(false);
		expect(abortSpy).not.toHaveBeenCalled();
	});
});

describe("executeBash :async: background retention", () => {
	let tmp: string;

	beforeEach(async () => {
		tmp = makeTempDir();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tmp });
	});

	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
		if (fs.existsSync(tmp)) removeSyncWithRetries(tmp);
	});

	it.skipIf(process.platform === "win32")(
		"keeps a per-job :async: shell's plain-`&` background process alive across turns",
		async () => {
			const pidFile = path.join(tmp, "pid");
			const sleepBin = $which("sleep");
			if (!sleepBin) throw new Error("sleep executable not found");
			let pid: number | undefined;
			try {
				// A per-job `:async:` key: its shell is removed from the reuse map at
				// teardown, which would SIGKILL the backgrounded child (kill-on-drop).
				// A plain `&` job stays a child of the shell, so `liveBackgroundJobCount`
				// sees it and the retain logic keeps the shell alive while the child
				// runs. `$!` is the external child's own pid (no transparent wrapper
				// to unwrap), so it is the process we assert on.
				const res = await executeBash(
					`${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & echo $! > ${shellQuote(pidFile)}`,
					{
						sessionKey: "retain-probe:async:job1",
						cwd: tmp,
					},
				);
				expect(res.cancelled).toBe(false);
				pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
				expect(Number.isInteger(pid)).toBe(true);

				// A later turn on a different per-job shell must not have killed it.
				await executeBash("true", { sessionKey: "retain-probe:async:job2", cwd: tmp });

				let alive = true;
				try {
					process.kill(pid, 0);
				} catch {
					alive = false;
				}
				expect(alive).toBe(true);
			} finally {
				if (pid !== undefined) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps a nohup-detached background process alive across turns (reparenting)",
		async () => {
			const pidFile = path.join(tmp, "nohup-pid");
			const sleepBin = $which("sleep");
			if (!sleepBin) throw new Error("sleep executable not found");
			let pid: number | undefined;
			try {
				// pi's `nohup` tool (crates/pi-shell/src/tools/nohup.rs) runs the operand
				// in a detached tree that session cancel and teardown leave running,
				// independently of the retain map. `$!` names the background job, not
				// the external that survives — the operand writes its own pid before
				// `exec`ing the long sleep, and that pid (unchanged across exec) is the
				// one we assert stays alive.
				const operand = `echo $$ > ${shellQuote(pidFile)}; exec ${shellQuote(sleepBin)} 30`;
				const res = await executeBash(`nohup sh -c ${shellQuote(operand)} >/dev/null 2>&1 &`, {
					sessionKey: "reparent-probe:async:job1",
					cwd: tmp,
				});
				expect(res.cancelled).toBe(false);

				let observedPid = Number.NaN;
				await pollUntil(() => {
					if (!fs.existsSync(pidFile)) return false;
					observedPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
					return Number.isInteger(observedPid);
				}, Date.now() + 4000);
				if (!Number.isInteger(observedPid)) {
					throw new Error(`Timed out waiting for a valid PID in ${pidFile}`);
				}
				pid = observedPid;

				// A later turn on a different per-job shell must not have killed it.
				await executeBash("true", { sessionKey: "reparent-probe:async:job2", cwd: tmp });

				let alive = true;
				try {
					process.kill(pid, 0);
				} catch {
					alive = false;
				}
				expect(alive).toBe(true);
			} finally {
				if (pid !== undefined) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			}
		},
	);
});

describe("applyDirenvPreflight direnv-load clamp", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = makeTempDir();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	it("clamps the direnv load to a positive caller timeout below the full budget", async () => {
		// The clamp lives INSIDE the helper, so every backend that routes through
		// applyDirenvPreflight (executeBash, ACP terminal, PTY) inherits it. A
		// positive callerTimeoutMs smaller than the full load budget must win, so a
		// short-timeout command can't hand a cold `.envrc` the full 30s window.
		// Reverting the clamp to executeBash-only leaves the ACP/PTY backend
		// passing the full budget here, reddening this assertion.
		const spy = vi.spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue(null);

		await applyDirenvPreflight("true", tempDir, {
			direnvSetting: "auto",
			timeoutMs: 30_000,
			callerTimeoutMs: 5,
		});

		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0][1]?.timeoutMs).toBe(5);
	});

	it("keeps the full direnv-load budget when the caller deadline is disabled (callerTimeoutMs: 0)", async () => {
		// A disabled command deadline (`0`) is NOT a 0 ms load — it means "no caller
		// clamp", so the load keeps its full `timeoutMs` budget. Collapsing it to 0
		// would make AbortSignal.timeout(0) abort instantly and silently drop the
		// repo's direnv env.
		const spy = vi.spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue(null);

		await applyDirenvPreflight("true", tempDir, {
			direnvSetting: "auto",
			timeoutMs: 30_000,
			callerTimeoutMs: 0,
		});

		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0][1]?.timeoutMs).toBe(30_000);
	});

	it("keeps the full direnv-load budget when no caller deadline is supplied (callerTimeoutMs: undefined)", async () => {
		// An omitted caller deadline behaves like a disabled one: no clamp, full
		// budget. Guards the `!== undefined` half of the clamp condition.
		const spy = vi.spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue(null);

		await applyDirenvPreflight("true", tempDir, {
			direnvSetting: "auto",
			timeoutMs: 30_000,
		});

		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0][1]?.timeoutMs).toBe(30_000);
	});
});
