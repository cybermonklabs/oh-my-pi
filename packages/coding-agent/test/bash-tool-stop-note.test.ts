import { afterEach, expect, spyOn, test, vi } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ABORT_STOP_WAIT_MS } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { Shell } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Contract: a Bash tool call whose stop is not confirmed (its run goes on past the stop bound after the cancel)
 * notes the run with its session (`noteUnconfirmedBashStop`), whose abort answers then name it until the run's
 * end is confirmed. The command here ignores its cancel: its native run goes on until the row lets it end. Each
 * path that can answer the call notes it: the managed job (a job manager), the direct run (none), and the managed
 * call's backstop when the job itself does not settle.
 */

afterEach(() => vi.restoreAllMocks());

interface Note {
	command: string;
	ended: Promise<boolean>;
}

function makeTool(cwd: string, manager: AsyncJobManager | undefined, notes: Note[]) {
	return new BashTool({
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getAgentId: () => null,
		getClientBridge: () => undefined,
		asyncJobManager: manager,
		settings: Settings.isolated(),
		noteUnconfirmedBashStop: (command: string, ended: Promise<boolean>) => {
			notes.push({ command, ended });
		},
	} as unknown as ToolSession);
}

/** Maps the delays named in `intervals` to others; every other delay stays. */
function shortenTimers(intervals: Map<number, number>) {
	const original = globalThis.setTimeout;
	return spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...args: unknown[]) =>
		original(handler, ms === undefined ? ms : (intervals.get(ms) ?? ms), ...args)) as typeof globalThis.setTimeout);
}

/** The shell's cancel and abort do not reach the command: its native run goes on until it ends by itself. */
function ignoreCancel(): void {
	const run = Shell.prototype.run;
	spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
		return run.call(this, { ...options, signal: undefined }, onChunk);
	});
	spyOn(Shell.prototype, "abort").mockResolvedValue();
}

async function waitFor(file: string): Promise<void> {
	const deadline = performance.now() + 10_000;
	while (!(await Bun.file(file).exists())) {
		if (performance.now() >= deadline) throw new Error(`the command did not write ${path.basename(file)}`);
		await Bun.sleep(20);
	}
}

const COMMAND = ": > ready; until [ -e release ]; do sleep 0.05; done; : > completed";

/** Whether `promise` has settled by the next task. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
	let done = false;
	void promise.then(
		() => (done = true),
		() => (done = true),
	);
	await new Promise<void>(resolve => setImmediate(resolve));
	return done;
}

async function heldCall(options: { managed: boolean; backstop: boolean }) {
	using tmp = TempDir.createSync("@pi-bash-tool-stop-note-");
	const cwd = tmp.path();
	const manager = options.managed ? new AsyncJobManager({ retentionMs: 0 }) : undefined;
	const notes: Note[] = [];
	ignoreCancel();
	// The executor's own bound answers at once; for the backstop row it never answers, and the call's backstop
	// (one second past that bound) answers at once instead.
	shortenTimers(
		options.backstop
			? new Map([
					[ABORT_STOP_WAIT_MS, 600_000],
					[ABORT_STOP_WAIT_MS + 1_000, 20],
				])
			: new Map([[ABORT_STOP_WAIT_MS, 20]]),
	);
	try {
		const controller = new AbortController();
		const call = makeTool(cwd, manager, notes)
			.execute("stop-note", { command: COMMAND }, controller.signal)
			.then(
				() => "answered",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
		await waitFor(path.join(cwd, "ready"));
		controller.abort();
		const answer = await call;
		const completedAtAnswer = await Bun.file(path.join(cwd, "completed")).exists();
		console.error(
			`managed=${options.managed} backstop=${options.backstop}: answer=${answer}; notes=${notes.length}; completed=${completedAtAnswer}`,
		);
		expect(completedAtAnswer).toBe(false);
		expect(notes.map(note => note.command)).toEqual([COMMAND]);
		// The run is still going: its end is not confirmed yet.
		expect(await settled(notes[0]!.ended)).toBe(false);
		await Bun.write(path.join(cwd, "release"), "");
		expect(await notes[0]!.ended).toBe(true);
		expect(await Bun.file(path.join(cwd, "completed")).exists()).toBe(true);
	} finally {
		await Bun.write(path.join(cwd, "release"), "");
		await manager?.dispose();
	}
}

test.skipIf(process.platform === "win32")(
	"a managed Bash tool call whose stop is not confirmed notes its run until the run ends",
	() => heldCall({ managed: true, backstop: false }),
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a direct Bash tool call whose stop is not confirmed notes its run until the run ends",
	() => heldCall({ managed: false, backstop: false }),
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a managed Bash tool call whose job does not settle by the backstop notes its run until the job ends",
	() => heldCall({ managed: true, backstop: true }),
	30_000,
);
