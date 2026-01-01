/**
 * A bash call that ends without a completed result throws instead of returning one: a cancel in the foreground, a
 * cancel of the job the call runs as, a cancel while an auto-backgrounding call still waits on its job, and a missing
 * exit status. The output up to that point is in the sink's raw capture (a `bash` artifact, written once the output
 * spilled) and in the run's trace artifact (a `bash-trace` artifact the trace journal fills as the run goes, sealed
 * from the run's first event once the result's history was cut). The error is all its caller gets, so it names both,
 * and no `bash-trace` file is left that nothing points to.
 */
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { Shell } from "@oh-my-pi/pi-natives";
import type { BashToolDetails } from "@oh-my-pi/pi-tui/tools/bash";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace } from "@oh-my-pi/pi-wire";
import { inspectedResult } from "../helpers/job-result";

const TIMEOUT_MS = 60_000;
const FILLER = "x".repeat(240);
const LINES = 460;
/**
 * 460 lines of 251 bytes (115,460 bytes): past the sink's spill threshold, so the raw capture is written, and past the
 * history a settled trace keeps, so the trace artifact is sealed.
 */
const OUTPUT = `i=0; while [ $i -lt ${LINES} ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
const SEEN = "BEFORE-CANCEL-GATE";
const NEVER = "AFTER-CANCEL-GATE";
/** Prints the output and a marker, then prints nothing for 15 s: time to cancel it before its last line. */
const CANCELLABLE = `${OUTPUT}; printf '%s\\n' ${SEEN}; sleep 15; printf '%s\\n' ${NEVER}`;
const FOREGROUND = { "async.enabled": false, "bash.autoBackground.enabled": false };
const ASYNC = { "async.enabled": true, "bash.autoBackground.enabled": false };
/** The call waits on its job up to the threshold, then backgrounds it: the default when a session has a job manager. */
const AUTO_BACKGROUND = {
	"async.enabled": false,
	"bash.autoBackground.enabled": true,
	"bash.autoBackground.thresholdMs": 60_000,
};

const line = (i: number): string => `line-${String(i).padStart(4, "0")}-${FILLER}`;
const allOutput = (): string => `${Array.from({ length: LINES }, (_, i) => line(i)).join("\n")}\n`;

afterEach(() => {
	mock.restore();
});

interface Fixture {
	bash: BashTool;
	manager: SessionManager;
	jobs: AsyncJobManager;
	/** `artifact://<id>` of each artifact the tool allocated, by kind (`bash`, `bash-trace`). */
	allocated: Map<string, string[]>;
}

let sessions = 0;

/**
 * A file-backed session whose bash tool is wrapped as callers wrap it (`wrapToolWithMetaNotice`). `beforeAllocate`
 * runs before each artifact allocation, and a throw from it fails that allocation.
 */
async function withSession(
	settings: Record<string, unknown>,
	run: (fixture: Fixture) => Promise<void>,
	beforeAllocate?: (kind: string) => Promise<void>,
) {
	await using stack = new AsyncDisposableStack();
	const dir = TempDir.createSync("@omp-bash-cancel-artifacts-");
	stack.defer(() => dir.removeSync());
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage());
	stack.defer(() => manager.close());
	const jobs = new AsyncJobManager({});
	stack.defer(async () => {
		await jobs.dispose({ timeoutMs: 2_000 });
	});
	const allocated = new Map<string, string[]>();
	const sessionId = `cancel-artifacts-${++sessions}`;
	const session = {
		cwd: dir.path(),
		hasUI: false,
		skills: [],
		getSessionFile: () => manager.getSessionFile() ?? null,
		getArtifactsDir: () => manager.getArtifactsDir(),
		getSessionId: () => sessionId,
		getAgentId: () => "Main",
		asyncJobManager: jobs,
		settings: Settings.isolated({ "bashInterceptor.enabled": false, ...settings }),
		getClientBridge: () => undefined,
		allocateOutputArtifact: async (kind: string) => {
			await beforeAllocate?.(kind);
			const alloc = await manager.allocateArtifactPath(kind);
			if (alloc.id) allocated.set(kind, [...(allocated.get(kind) ?? []), `artifact://${alloc.id}`]);
			return alloc;
		},
	} as unknown as ToolSession;
	await run({ bash: wrapToolWithMetaNotice(new BashTool(session)), manager, jobs, allocated });
}

type Update = { content: Array<{ type: string; text?: string }>; details?: BashToolDetails };

function outputHas(trace: ShellTrace | undefined, needle: string): boolean {
	return (trace?.history ?? []).some(
		event => event.kind === "Output" && typeof event.text === "string" && event.text.includes(needle),
	);
}

/**
 * Watches a run's frames for `marker` in both its streamed output and its live trace, so the sink and the trace both
 * hold it before the test cancels. `reached` rejects when `settled` ends first: the command prints nothing for 15 s
 * after the marker, so a run that never showed it settles on its own.
 */
function watchFor(marker: string): {
	onUpdate: (update: Update) => void;
	reached: (settled: Promise<unknown>) => Promise<void>;
} {
	const seen = Promise.withResolvers<void>();
	return {
		onUpdate: update => {
			const text = update.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("");
			if (text.includes(marker) && outputHas(update.details?.trace, marker)) seen.resolve();
		},
		reached: settled =>
			Promise.race([
				seen.promise,
				settled.then(
					() => {
						throw new Error(`the run settled before a frame showed ${marker}`);
					},
					(error: unknown) => {
						throw new Error(`the run failed before a frame showed ${marker}: ${String(error)}`);
					},
				),
			]),
	};
}

/** The error a call that should throw threw. */
function failure(running: Promise<unknown>): Promise<Error> {
	return running.then(
		() => {
			throw new Error("the call returned a result instead of throwing");
		},
		(error: unknown) => error as Error,
	);
}

async function traceAt(manager: SessionManager, url: string): Promise<ShellTrace> {
	const body = await readArtifactText(manager, url);
	if (body === null) throw new Error(`Expected a readable trace at ${url}`);
	const trace: unknown = JSON.parse(body);
	if (!isShellTrace(trace)) throw new Error(`Expected a shell trace at ${url}`);
	return trace;
}

function traceOutput(trace: ShellTrace): string {
	return (trace.history ?? [])
		.flatMap(event => (event.kind === "Output" && typeof event.text === "string" ? [event.text] : []))
		.join("");
}

/** `artifact://<id>` of every `bash-trace` file in the session's artifacts directory. */
async function traceFiles(manager: SessionManager): Promise<string[]> {
	const dir = manager.getArtifactsDir();
	if (!dir) throw new Error("UNKNOWN: the session has no artifacts directory to list");
	return (await fs.readdir(dir)).flatMap(name => {
		const id = /^(\d+)\.bash-trace\.log$/.exec(name)?.[1];
		return id ? [`artifact://${id}`] : [];
	});
}

/**
 * The error names the raw capture, which holds `raw`, and the trace artifact, whose output holds each of `traceHas`
 * and not `traceLacks`; every `bash-trace` file of the session is one it names.
 */
async function expectArtifactsNamed(
	message: string,
	fixture: Fixture,
	expected: { raw: string; traceHas: string[]; traceLacks?: string },
): Promise<void> {
	const named = [...new Set(message.match(/artifact:\/\/\d+/g) ?? [])];
	const raw = fixture.allocated.get("bash")?.[0];
	const trace = fixture.allocated.get("bash-trace")?.[0];
	if (!raw || !trace) {
		const kinds = JSON.stringify([...fixture.allocated]);
		throw new Error(`Expected a raw capture and a trace artifact, allocated: ${kinds}`);
	}
	expect(named).toContain(raw);
	expect(named).toContain(trace);
	expect(await readArtifactText(fixture.manager, raw)).toBe(expected.raw);
	const output = traceOutput(await traceAt(fixture.manager, trace));
	for (const text of expected.traceHas) expect(output).toContain(text);
	if (expected.traceLacks !== undefined) expect(output).not.toContain(expected.traceLacks);
	// An empty listing would pass the check below vacuously: the trace above was saved, so its file is listed.
	const files = await traceFiles(fixture.manager);
	expect(files).toContain(trace);
	for (const file of files) expect(named).toContain(file);
}

describe("a bash call that ends without a completed result names the artifacts holding its output", () => {
	it(
		"foreground cancel: the error names the raw capture and the trace up to the cancel",
		async () => {
			await withSession(FOREGROUND, async fixture => {
				const controller = new AbortController();
				const frames = watchFor(SEEN);
				const params = { command: CANCELLABLE };
				const running = fixture.bash.execute("cancel", params, controller.signal, frames.onUpdate);
				const failed = failure(running);
				await frames.reached(running);
				controller.abort();
				const { message } = await failed;
				await expectArtifactsNamed(message, fixture, {
					raw: `${allOutput()}${SEEN}\n`,
					traceHas: [line(0), SEEN],
					traceLacks: NEVER,
				});
				expect(message).toStartWith("[Command cancelled]");
				expect(message).toContain(SEEN);
				expect(message).not.toContain(NEVER);
				// The error's own text is bounded: the middle of the output is only in the artifacts.
				expect(message).not.toContain(line(220));
			});
		},
		TIMEOUT_MS,
	);

	it(
		"background job cancel: the error the job delivers names the raw capture and the trace up to the cancel",
		async () => {
			await withSession(ASYNC, async fixture => {
				const frames = watchFor(SEEN);
				const params = { command: CANCELLABLE, async: true };
				const started = await fixture.bash.execute("job", params, undefined, frames.onUpdate);
				const jobId = started.details?.async?.jobId;
				if (!jobId) throw new Error(`Expected a started job, got ${JSON.stringify(started.details)}`);
				const job = fixture.jobs.getJob(jobId);
				if (!job) throw new Error(`Expected job ${jobId} in the manager`);
				await frames.reached(job.promise);
				expect(fixture.jobs.cancel(jobId)).toBe(true);
				await job.promise;
				expect(job.status).toBe("cancelled");
				const message = inspectedResult(fixture.jobs, job)?.error ?? "";
				await expectArtifactsNamed(message, fixture, {
					raw: `${allOutput()}${SEEN}\n`,
					traceHas: [line(0), SEEN],
					traceLacks: NEVER,
				});
				expect(message).toStartWith("[Command cancelled]");
				expect(message).toContain(SEEN);
				expect(message).not.toContain(NEVER);
			});
		},
		TIMEOUT_MS,
	);

	it(
		"auto-background wait cancel: the error names the raw capture and the trace up to the cancel",
		async () => {
			await withSession(AUTO_BACKGROUND, async fixture => {
				const controller = new AbortController();
				const frames = watchFor(SEEN);
				const params = { command: CANCELLABLE };
				// The call runs as a foreground-backed job, not the direct path a full job manager falls back to.
				const registered = spyOn(fixture.jobs, "register");
				const running = fixture.bash.execute("auto-background", params, controller.signal, frames.onUpdate);
				const failed = failure(running);
				await frames.reached(running);
				controller.abort();
				const { message } = await failed;
				expect(registered).toHaveBeenCalledTimes(1);
				// The cancelled job may still be settling, and settling seals the trace: wait for it, so every artifact
				// the run writes exists before the checks below.
				await fixture.jobs.waitForAll();
				await expectArtifactsNamed(message, fixture, {
					raw: `${allOutput()}${SEEN}\n`,
					traceHas: [line(0), SEEN],
					traceLacks: NEVER,
				});
				expect(message).toStartWith("[Command cancelled]");
				expect(message).toContain(SEEN);
				expect(message).not.toContain(NEVER);
			});
		},
		TIMEOUT_MS,
	);

	it(
		"auto-background wait cancel while the output artifact is still being allocated: the call fails instead of waiting",
		async () => {
			const allocating = Promise.withResolvers<void>();
			const allocationFails = Promise.withResolvers<void>();
			const beforeAllocate = async (kind: string): Promise<void> => {
				if (kind !== "bash") return;
				allocating.resolve();
				await allocationFails.promise;
				throw new Error("artifact store unavailable");
			};
			await withSession(
				AUTO_BACKGROUND,
				async fixture => {
					const controller = new AbortController();
					const running = fixture.bash.execute("allocation-fails", { command: OUTPUT }, controller.signal);
					const failed = failure(running);
					// The job's run waits on its output artifact, so the cancel reaches it before the command starts.
					await allocating.promise;
					controller.abort();
					allocationFails.resolve();
					// A real bound: the defect is a wait that never ends, and nothing signals "never". A pass returns as
					// soon as the call fails and clears the timer.
					const stillWaiting = Promise.withResolvers<"still waiting">();
					const timer = setTimeout(() => stillWaiting.resolve("still waiting"), 10_000);
					const outcome = await Promise.race([failed, stillWaiting.promise]).finally(() => clearTimeout(timer));
					if (outcome === "still waiting") {
						throw new Error("the cancelled call still waits 10 s after its run failed");
					}
					expect(outcome.message).toContain("artifact store unavailable");
				},
				beforeAllocate,
			);
		},
		TIMEOUT_MS,
	);

	it(
		"missing exit status: the error names the raw capture and the trace of the whole output",
		async () => {
			await withSession(FOREGROUND, async fixture => {
				const realRun = Shell.prototype.run;
				spyOn(Shell.prototype, "run").mockImplementation(async function (this: Shell, options, onChunk) {
					const result = await realRun.call(this, options, onChunk);
					return { ...result, exitCode: undefined };
				});
				const running = fixture.bash.execute("missing-exit", { command: OUTPUT }, undefined, () => {});
				const { message } = await failure(running);
				await expectArtifactsNamed(message, fixture, {
					raw: allOutput(),
					traceHas: [line(0), line(LINES - 1)],
				});
				expect(message).toContain("Command failed: missing exit status");
			});
		},
		TIMEOUT_MS,
	);
});
