/**
 * Contract (issue #10363): print mode is single-shot by default — it disposes
 * after its prompts, so a background job the run started never reaches the
 * model. With `async.printWake` the run stays alive while owned async work is
 * pending, each job result wakes the same session for another turn (a turn may
 * start further jobs), and the text output is the answer of the last turn.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { warnStorageUser } from "@oh-my-pi/pi-coding-agent/session/storage-user-warnings";
import { cfgAsyncPrintWake } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { logger, postmortem } from "@oh-my-pi/pi-utils";

function assistant(text: string): AssistantMessage {
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as unknown as AssistantMessage;
}

/**
 * Session whose first prompt starts `jobs` background jobs. Each settle delivers
 * one job result, which runs a follow-up turn answering `result <n>`; the first
 * follow-up turn starts `jobsStartedByFirstWake` more jobs. `retryBackoff` puts the
 * prompt turn or the first follow-up turn into a retry backoff that, as in the real
 * session, keeps `waitForIdle()` pending until dispose cancels the retry.
 * `waitNoticeAtDispose` is a line the session manager says to its wait-notice
 * subscribers while dispose waits for writes, as a real close says it from
 * `SESSION_WAIT_NOTICE_AFTER_MS` on (`SessionManager.onWaitNotice`).
 */
function sessionWithJobs(
	settings: Settings,
	jobs: number,
	options: {
		jobsNeverFinish?: boolean;
		jobsStartedByFirstWake?: number;
		settleMs?: number;
		retryBackoff?: "prompt" | "follow-up";
		waitNoticeAtDispose?: string;
	} = {},
) {
	const events: string[] = [];
	let pending = 0;
	let last: AssistantMessage | undefined;
	let delivered = 0;
	let retrying = false;
	const retryCancelled = Promise.withResolvers<void>();
	const waitNoticeListeners = new Set<(line: string) => void>();
	const waitForIdle = async () => {
		if (retrying) await retryCancelled.promise;
	};
	const session = {
		extensionRunner: undefined,
		subscribe: () => () => {},
		settings,
		isDisposed: false,
		sessionManager: {
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			getCwd: () => process.cwd(),
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
			onWaitNotice: (listener: (line: string) => void) => {
				waitNoticeListeners.add(listener);
				return () => {
					waitNoticeListeners.delete(listener);
				};
			},
		},
		disableStopTimeTodoReminders: () => {},
		prepareForHeadlessAdvisorDrain: () => events.push("advisor-drain"),
		waitForIdle,
		setTextOutputCommitted: () => {},
		waitForAdvisorCatchup: async () => {
			events.push("advisor-catchup");
			return true;
		},
		prompt: async (text: string) => {
			events.push(`prompt:${text}`);
			pending = jobs;
			last = assistant("started");
			retrying = options.retryBackoff === "prompt";
		},
		hasPendingAsyncWork: () => pending > 0,
		settleAsyncWork: async () => {
			// a job that never finishes on its own: only the deadline can end the wait
			if (options.jobsNeverFinish) await Promise.withResolvers<void>().promise;
			// Real delay on purpose: the oversized-deadline test needs Bun's real setTimeout
			// overflow (an oversized delay fires in ~1 ms) to beat a settle that takes longer.
			if (options.settleMs) await Bun.sleep(options.settleMs);
			delivered++;
			pending--;
			if (delivered === 1) pending += options.jobsStartedByFirstWake ?? 0;
			events.push(`wake:${delivered}`);
			last = assistant(`result ${delivered}`);
			if (delivered === 1 && options.retryBackoff === "follow-up") retrying = true;
			await waitForIdle();
		},
		getLastAssistantMessage: () => last,
		dispose: async () => {
			retryCancelled.resolve();
			if (options.waitNoticeAtDispose !== undefined) {
				events.push(`wait-notice(listeners=${waitNoticeListeners.size})`);
				for (const listener of waitNoticeListeners) listener(options.waitNoticeAtDispose);
			}
			events.push(`dispose(pending=${pending})`);
		},
	};
	return { session: session as unknown as AgentSession, events };
}

function captureStdout(): { lines: string[] } {
	const lines: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: (err?: Error) => void) => {
		lines.push(String(chunk));
		cb?.();
		return true;
	}) as never);
	vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
	return { lines };
}

/** What a row left running, joined when it ends: before its mocks are restored, also after a failed assertion. */
const rowEnds: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const end of rowEnds.splice(0).reverse()) await end();
	vi.restoreAllMocks();
});

describe("print mode async-result wake", () => {
	test("by default exits after the prompt and disposes with the job still pending", async () => {
		const { lines } = captureStdout();
		const { session, events } = sessionWithJobs(Settings.isolated(), 1);

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		expect(events).toEqual(["prompt:go", "advisor-drain", "advisor-catchup", "dispose(pending=1)"]);
		expect(lines.join("")).toBe("started\n");
	});

	test("with async.printWake, every job result wakes the session before the advisor drain and exit", async () => {
		const { lines } = captureStdout();
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 2);

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		expect(events).toEqual([
			"prompt:go",
			"wake:1",
			"wake:2",
			"advisor-drain",
			"advisor-catchup",
			"dispose(pending=0)",
		]);
		expect(lines.join("")).toBe("result 2\n");
	});

	test("with async.printWake, a job started by a follow-up turn is waited for and answers last", async () => {
		const { lines } = captureStdout();
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 1, { jobsStartedByFirstWake: 1 });

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		expect(events).toEqual([
			"prompt:go",
			"wake:1",
			"wake:2",
			"advisor-drain",
			"advisor-catchup",
			"dispose(pending=0)",
		]);
		expect(lines.join("")).toBe("result 2\n");
	});

	test("with async.printWake, a --max-time beyond the 32-bit timer range does not expire early", async () => {
		const { lines } = captureStdout();
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 1, { settleMs: 30 });

		const code = await runPrintMode(session, {
			mode: "text",
			messages: ["go"],
			deadline: Date.now() + 600 * 60 * 60 * 1000,
		});

		expect(code).toBe(0);
		expect(events).toEqual(["prompt:go", "wake:1", "advisor-drain", "advisor-catchup", "dispose(pending=0)"]);
		expect(lines.join("")).toBe("result 1\n");
	});

	test("with async.printWake, a run that never reached the model does not wait on background work", async () => {
		captureStdout();
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 1);

		expect(await runPrintMode(session, { mode: "text", messages: [] })).toBe(0);

		expect(events).toEqual(["advisor-drain", "advisor-catchup", "dispose(pending=0)"]);
	});

	test("with async.printWake, reaching --max-time while a job runs cancels it at once and fails the run", async () => {
		const { lines } = captureStdout();
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr.push(String(chunk));
			return true;
		}) as never);
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 1, { jobsNeverFinish: true });

		const code = await runPrintMode(session, { mode: "text", messages: ["go"], deadline: Date.now() + 50 });

		expect(code).toBe(1);
		// no advisor catch-up: the jobs stay live until dispose cancels them
		expect(events).toEqual(["prompt:go", "advisor-drain", "dispose(pending=1)"]);
		expect(lines.join("")).toBe("");
		expect(stderr.join("")).toContain("--max-time reached before background work settled");
	});

	test("with async.printWake, a deadline already past does not deliver work that finished meanwhile", async () => {
		const { lines } = captureStdout();
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 1);

		const code = await runPrintMode(session, { mode: "text", messages: ["go"], deadline: Date.now() - 1 });

		expect(code).toBe(1);
		expect(events).toEqual(["prompt:go", "advisor-drain", "dispose(pending=1)"]);
		expect(lines.join("")).toBe("");
	});

	test("with async.printWake, --max-time during a follow-up turn's retry backoff still disposes and fails the run", async () => {
		const { lines } = captureStdout();
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 1, { retryBackoff: "follow-up" });

		const code = await runPrintMode(session, { mode: "text", messages: ["go"], deadline: Date.now() + 50 });

		expect(code).toBe(1);
		expect(events).toEqual(["prompt:go", "wake:1", "advisor-drain", "dispose(pending=0)"]);
		expect(lines.join("")).toBe("");
	});

	test("with async.printWake, --max-time during the prompt turn's retry backoff with a job pending still disposes", async () => {
		captureStdout();
		const settings = Settings.isolated();
		cfgAsyncPrintWake.override(settings, true);
		const { session, events } = sessionWithJobs(settings, 1, { retryBackoff: "prompt" });

		const code = await runPrintMode(session, { mode: "text", messages: ["go"], deadline: Date.now() + 50 });

		expect(code).toBe(1);
		expect(events).toEqual(["prompt:go", "advisor-drain", "dispose(pending=1)"]);
	});

	test("a wait the session says while print mode disposes it reaches stderr before the run returns", async () => {
		const { lines } = captureStdout();
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr.push(String(chunk));
			return true;
		}) as never);
		const said = "waiting for this session's writes on /sessions/a.jsonl (3s; 1 path still holds a write)";
		const { session, events } = sessionWithJobs(Settings.isolated(), 0, { waitNoticeAtDispose: said });

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		// Print mode holds one subscription when the close says its wait, and the line goes to stderr, not the answer.
		expect(events).toEqual([
			"prompt:go",
			"advisor-drain",
			"advisor-catchup",
			"wait-notice(listeners=1)",
			"dispose(pending=0)",
		]);
		expect(stderr.filter(chunk => chunk.includes(said))).toEqual([`Warning: session ${said}\n`]);
		expect(lines.join("")).toBe("started\n");
	});
});

/** The `n`th wait line a session says in row `row`: each row's lines name their own file, so no row reads another's. */
function waitSaid(row: string, n: 1 | 2): string {
	return `${n === 1 ? "waiting" : "still waiting"} for this session's writes on /sessions/${row}.jsonl (${3 * n}s; 1 path still holds a write)`;
}

/** That wait line as print mode puts it on stderr, without its newline. */
function waitLine(row: string, n: 1 | 2): string {
	return `Warning: session ${waitSaid(row, n)}`;
}

/** The chunks of `stderr` that are row `row`'s wait lines. */
function rowWaitLines(stderr: readonly string[], row: string): string[] {
	return stderr.filter(chunk => chunk.includes(`/sessions/${row}.jsonl`));
}

const STDERR_EVENTS = ["drain", "error", "close"] as const;

function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/**
 * This row's stderr. The write of the chunk that holds `fullAt` returns false (the pipe is full); `drain` follows on a
 * later macrotask, or with `neverDrain` only once the row ends. Returns every chunk written, in order. When the row
 * ends, also after a failed assertion, the stream drains while this row's mock still holds it and the listeners the
 * row left on it go: a line this row left queued cannot reach the next row.
 */
function rowStderr(fullAt: string | undefined, options: { neverDrain?: boolean } = {}): string[] {
	const chunks: string[] = [];
	const before = new Map(STDERR_EVENTS.map(event => [event, new Set(process.stderr.listeners(event))]));
	let full = false;
	vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
		const text = String(chunk);
		chunks.push(text);
		if (fullAt === undefined || full || !text.includes(fullAt)) return true;
		full = true;
		if (!options.neverDrain) setImmediate(() => process.stderr.emit("drain"));
		return false;
	}) as never);
	rowEnds.push(async () => {
		await nextTurn();
		process.stderr.emit("drain");
		await nextTurn();
		for (const event of STDERR_EVENTS) {
			for (const listener of process.stderr.listeners(event)) {
				if (!before.get(event)?.has(listener)) process.stderr.off(event, listener as (...args: unknown[]) => void);
			}
		}
	});
	return chunks;
}

/** A stdout that takes every write at once. Returns every chunk written. */
function rowStdout(): string[] {
	const chunks: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: (err?: Error | null) => void) => {
		chunks.push(String(chunk));
		cb?.();
		return true;
	}) as never);
	return chunks;
}

/** A stdout that holds the first write's callback until `failHeld` fails it, as a pipe whose reader went away. */
function heldStdout(): { chunks: string[]; failHeld: (error: Error) => void } {
	const chunks: string[] = [];
	let held: ((err?: Error | null) => void) | undefined;
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: (err?: Error | null) => void) => {
		chunks.push(String(chunk));
		if (chunks.length === 1) held = cb;
		else cb?.();
		return true;
	}) as never);
	return { chunks, failHeld: error => held?.(error) };
}

/** The callback print mode registers for a signal's teardown; postmortem exits as soon as it settles. */
function captureTeardown(): () => (reason: postmortem.Reason) => void | Promise<void> {
	let teardown: ((reason: postmortem.Reason) => void | Promise<void>) | undefined;
	vi.spyOn(postmortem, "register").mockImplementation((id, callback) => {
		if (id === "print-mode-session") teardown = callback;
		return () => {};
	});
	return () => {
		if (!teardown) throw new Error("print mode registered no signal teardown");
		return teardown;
	};
}

/** Joins `work` when the row ends: its prompt released and its stderr drained, so nothing of it outlives the row. */
function endWithRow(work: Promise<unknown>, releasePrompt?: () => void): void {
	void work.catch(() => {});
	rowEnds.push(async () => {
		releasePrompt?.();
		process.stderr.emit("drain");
		// A cap, not a wait: a run the row's own failure left stuck must not hold every later row.
		await Promise.race([work.catch(() => {}), Bun.sleep(5_000)]);
	});
}

/** The lines print mode's log names as ones stderr did not take. */
function namedNotTaken(warn: { mock: { calls: unknown[][] } }): unknown[] {
	return warn.mock.calls
		.filter(([message]) => String(message).includes("stopped waiting for stderr"))
		.map(([, context]) => (context as { lines?: unknown } | undefined)?.lines);
}

/**
 * A session that says two wait lines (row `row`'s) to the session manager's wait-notice subscribers: during its first
 * dispose, or during the prompt with `sayAt: "prompt"`. With `holdPrompt` the prompt stays pending until
 * `releasePrompt`, as a turn a signal stops does. With `extensions`, an extension runner whose runtime errors
 * `extensionError` reports.
 */
function rowSession(
	row: string,
	options: {
		sayAt?: "prompt" | "dispose";
		holdPrompt?: boolean;
		afterSay?: () => void;
		disposeRejects?: Error;
		last?: AssistantMessage;
		settings?: Settings;
		extensions?: boolean;
	} = {},
) {
	const listeners = new Set<(line: string) => void>();
	const promptStarted = Promise.withResolvers<void>();
	const promptReleased = Promise.withResolvers<void>();
	let reportExtensionError: ((error: unknown) => void) | undefined;
	let disposed = false;
	let last: AssistantMessage | undefined;
	const say = (): void => {
		for (const listener of listeners) {
			listener(waitSaid(row, 1));
			listener(waitSaid(row, 2));
		}
		options.afterSay?.();
	};
	const extensionRunner = {
		initialize: () => {},
		onError: (listener: (error: unknown) => void) => {
			reportExtensionError = listener;
		},
		sends: {
			withHeld: async (work: () => Promise<void>) => {
				await work();
			},
			drain: async () => {},
		},
		emit: async () => {},
	};
	const session = {
		extensionRunner: options.extensions ? extensionRunner : undefined,
		getAgentId: () => undefined,
		discoverStartupSkillPaths: async () => {},
		refreshMCPTools: async () => {},
		subscribe: () => () => {},
		settings: options.settings ?? Settings.isolated(),
		isDisposed: false,
		sessionManager: {
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			getCwd: () => process.cwd(),
			getHeader: () => ({ type: "session", id: row }),
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
			onWaitNotice: (listener: (line: string) => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
		},
		disableStopTimeTodoReminders: () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		setTextOutputCommitted: () => {},
		hasPendingAsyncWork: () => false,
		settleAsyncWork: async () => {},
		getLastAssistantMessage: () => last,
		waitForIdle: async () => {},
		prompt: async () => {
			last = options.last ?? assistant("started");
			promptStarted.resolve();
			if (options.sayAt === "prompt") say();
			if (options.holdPrompt) await promptReleased.promise;
		},
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			if (options.sayAt !== "prompt") say();
			if (options.disposeRejects) throw options.disposeRejects;
		},
	};
	return {
		session: session as unknown as AgentSession,
		promptStarted: promptStarted.promise,
		releasePrompt: () => promptReleased.resolve(),
		extensionError: (error: unknown) => reportExtensionError?.(error),
	};
}

/** A failed final answer: text mode prints its error as the run's last stderr line and exits 1. */
function failedAnswer(errorMessage: string): AssistantMessage {
	return { role: "assistant", content: [], stopReason: "error", errorMessage } as unknown as AssistantMessage;
}

describe("print mode wait lines on a full stderr", () => {
	test("every wait line queued behind a full stderr is on stderr when the run returns", async () => {
		const stdout = rowStdout();
		const stderr = rowStderr(waitSaid("p5", 1));
		const { session } = rowSession("p5");

		const code = await runPrintMode(session, { mode: "text", messages: ["go"] });
		const atReturn = stderr.slice();

		expect(code).toBe(0);
		// The second line waits for `drain` behind the first: only a run that waits for its stderr queue has written it.
		expect(rowWaitLines(atReturn, "p5")).toEqual([`${waitLine("p5", 1)}\n`, `${waitLine("p5", 2)}\n`]);
		expect(stdout.join("")).toBe("started\n");
	});

	test("a signal's teardown waits for the wait lines its dispose queued behind a full stderr", async () => {
		rowStdout();
		const stderr = rowStderr(waitSaid("n2", 1));
		const teardown = captureTeardown();
		const { session, promptStarted, releasePrompt } = rowSession("n2", { holdPrompt: true });

		const run = runPrintMode(session, { mode: "text", messages: ["go"] });
		endWithRow(run, releasePrompt);
		await promptStarted;
		// Postmortem exits the process as soon as this teardown settles: a line still queued then is never written.
		await teardown()(postmortem.Reason.SIGTERM);
		const atTeardownEnd = stderr.slice();

		expect(rowWaitLines(atTeardownEnd, "n2")).toEqual([`${waitLine("n2", 1)}\n`, `${waitLine("n2", 2)}\n`]);
	});

	for (const full of [true, false]) {
		const row = full ? "r1" : "c1";
		test(`a signal's teardown whose dispose rejects waits for the wait lines that dispose queued (stderr full: ${full})`, async () => {
			rowStdout();
			const stderr = rowStderr(full ? waitSaid(row, 1) : undefined);
			const teardown = captureTeardown();
			const failure = new Error(`${row}: dispose failed`);
			const { session, promptStarted, releasePrompt } = rowSession(row, {
				holdPrompt: true,
				disposeRejects: failure,
			});

			const run = runPrintMode(session, { mode: "text", messages: ["go"] });
			endWithRow(run, releasePrompt);
			await promptStarted;
			let rejected: unknown;
			await Promise.resolve(teardown()(postmortem.Reason.SIGTERM)).catch(error => {
				rejected = error;
			});
			const atTeardownEnd = stderr.slice();

			expect(rejected).toBe(failure);
			expect(rowWaitLines(atTeardownEnd, row)).toEqual([`${waitLine(row, 1)}\n`, `${waitLine(row, 2)}\n`]);
		});
	}

	test("a signal's teardown whose stdout fails waits for the wait lines dispose queued behind a full stderr", async () => {
		const stdout = heldStdout();
		const stderr = rowStderr(waitSaid("r2", 1));
		const teardown = captureTeardown();
		const epipe = Object.assign(new Error("write EPIPE (r2)"), { code: "EPIPE" });
		const { session, promptStarted, releasePrompt } = rowSession("r2", {
			holdPrompt: true,
			afterSay: () => stdout.failHeld(epipe),
		});

		const run = runPrintMode(session, { mode: "json", messages: ["go"] });
		endWithRow(run, releasePrompt);
		await promptStarted;
		let rejected: unknown;
		await Promise.resolve(teardown()(postmortem.Reason.SIGTERM)).catch(error => {
			rejected = error;
		});
		const atTeardownEnd = stderr.slice();

		expect(stdout.chunks.length).toBeGreaterThan(0);
		expect(rejected).toBe(epipe);
		expect(rowWaitLines(atTeardownEnd, "r2")).toEqual([`${waitLine("r2", 1)}\n`, `${waitLine("r2", 2)}\n`]);
	});

	test("a dispose rejection leaves the run only after the wait lines that dispose queued are on stderr", async () => {
		rowStdout();
		const stderr = rowStderr(waitSaid("s5", 1));
		const failure = new Error("s5: dispose failed");
		const { session } = rowSession("s5", { disposeRejects: failure });

		let rejected: unknown;
		let atRejection: string[] = [];
		await runPrintMode(session, { mode: "text", messages: ["go"] }).catch(error => {
			rejected = error;
			atRejection = stderr.slice();
		});

		expect(rejected).toBe(failure);
		expect(rowWaitLines(atRejection, "s5")).toEqual([`${waitLine("s5", 1)}\n`, `${waitLine("s5", 2)}\n`]);
	});
});

describe("print mode waits a bounded time for a stderr nobody reads", () => {
	test("the run returns at the bound, and the log names the lines stderr did not take", async () => {
		rowStdout();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		rowStderr(waitSaid("b1", 1), { neverDrain: true });
		const { session } = rowSession("b1");

		// Real time on purpose: the bound is a real timer that has to end before postmortem's real 10 s pass deadline.
		// The 12 s cap reads an unbounded wait as "still pending" instead of a test timeout.
		const startedAt = performance.now();
		const run = runPrintMode(session, { mode: "text", messages: ["go"] });
		endWithRow(run);
		const outcome = await Promise.race([run.then(code => ({ code })), Bun.sleep(12_000).then(() => "still pending")]);
		const elapsed = performance.now() - startedAt;

		expect(outcome).toEqual({ code: 0 });
		// PRINT_MODE_STDERR_WAIT_MS (8 s) from the first wait, inside postmortem's 10 s cleanup pass.
		expect(elapsed).toBeGreaterThanOrEqual(7_500);
		expect(elapsed).toBeLessThan(10_000);
		expect(namedNotTaken(warn)).toEqual([[waitLine("b1", 1), waitLine("b1", 2)]]);
	}, 30_000);

	test("control: a run whose stderr drains returns at once and the log names nothing", async () => {
		rowStdout();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const stderr = rowStderr(waitSaid("b1c", 1));
		const { session } = rowSession("b1c");

		const startedAt = performance.now();
		const code = await runPrintMode(session, { mode: "text", messages: ["go"] });
		const elapsed = performance.now() - startedAt;

		expect(code).toBe(0);
		expect(elapsed).toBeLessThan(2_000);
		expect(rowWaitLines(stderr, "b1c")).toEqual([`${waitLine("b1c", 1)}\n`, `${waitLine("b1c", 2)}\n`]);
		expect(namedNotTaken(warn)).toEqual([]);
	});

	test("a signal's teardown settles at the bound, and the log names the lines stderr did not take", async () => {
		rowStdout();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		rowStderr(waitSaid("b2", 1), { neverDrain: true });
		const teardown = captureTeardown();
		const { session, promptStarted, releasePrompt } = rowSession("b2", { holdPrompt: true });

		const run = runPrintMode(session, { mode: "text", messages: ["go"] });
		endWithRow(run, releasePrompt);
		await promptStarted;
		const startedAt = performance.now();
		const settled = Promise.resolve(teardown()(postmortem.Reason.SIGTERM));
		endWithRow(settled);
		const outcome = await Promise.race([
			settled.then(() => "settled"),
			Bun.sleep(12_000).then(() => "still pending"),
		]);
		const elapsed = performance.now() - startedAt;

		expect(outcome).toBe("settled");
		// From the signal, so the teardown ends before postmortem's 10 s pass deadline can end the process.
		expect(elapsed).toBeGreaterThanOrEqual(7_500);
		expect(elapsed).toBeLessThan(10_000);
		expect(namedNotTaken(warn)).toEqual([[waitLine("b2", 1), waitLine("b2", 2)]]);
	}, 30_000);
});

describe("print mode stderr lines keep their order", () => {
	for (const full of [true, false]) {
		test(`the terminal error follows the wait lines queued before it (stderr full: ${full})`, async () => {
			const row = full ? "term" : "termc";
			rowStdout();
			const stderr = rowStderr(full ? waitSaid(row, 1) : undefined);
			const { session } = rowSession(row, { last: failedAnswer(`${row}: terminal failure`) });

			const code = await runPrintMode(session, { mode: "text", messages: ["go"] });

			expect(code).toBe(1);
			expect(stderr.filter(chunk => chunk.includes(row))).toEqual([
				`${waitLine(row, 1)}\n`,
				`${waitLine(row, 2)}\n`,
				`${row}: terminal failure\n`,
			]);
		});
	}

	test("the error line of an answer that still succeeded follows the wait lines queued before it", async () => {
		rowStdout();
		const stderr = rowStderr(waitSaid("note", 1));
		const answer = { ...assistant("answer"), errorMessage: "note: provider error kept with the answer" };
		const { session } = rowSession("note", { sayAt: "prompt", last: answer as AssistantMessage });

		const code = await runPrintMode(session, { mode: "text", messages: ["go"] });

		expect(code).toBe(0);
		expect(stderr.filter(chunk => chunk.includes("note"))).toEqual([
			`${waitLine("note", 1)}\n`,
			`${waitLine("note", 2)}\n`,
			"note: provider error kept with the answer\n",
		]);
	});

	test("the working indicator follows the MCP readiness warnings queued before it", async () => {
		rowStdout();
		const stderr = rowStderr('MCP server "mcp-row-a"');
		const { session } = rowSession("mcp");
		const mcpManager = {
			waitForStartup: async () => ({ pending: ["mcp-row-a", "mcp-row-b"], failed: [] }),
			getTools: () => [],
		} as unknown as MCPManager;

		const code = await runPrintMode(session, { mode: "text", messages: ["go"], mcpManager });

		expect(code).toBe(0);
		expect(stderr.filter(chunk => chunk.includes("mcp-row-") || chunk === "Working...\n")).toEqual([
			expect.stringContaining('MCP server "mcp-row-a" not ready'),
			expect.stringContaining('MCP server "mcp-row-b" not ready'),
			"Working...\n",
		]);
	});

	test("an extension error said while dispose's wait lines wait follows them", async () => {
		rowStdout();
		const stderr = rowStderr(waitSaid("ext", 1));
		const said = rowSession("ext", {
			extensions: true,
			afterSay: () =>
				said.extensionError({ extensionPath: "/ext/row.ts", event: "session_shutdown", error: "ext: boom" }),
		});

		const code = await runPrintMode(said.session, { mode: "text", messages: ["go"] });

		expect(code).toBe(0);
		expect(stderr.filter(chunk => chunk.includes("ext"))).toEqual([
			`${waitLine("ext", 1)}\n`,
			`${waitLine("ext", 2)}\n`,
			"Extension error (/ext/row.ts): ext: boom\n",
		]);
	});

	test("a storage warning said while dispose's wait lines wait follows them", async () => {
		rowStdout();
		const stderr = rowStderr(waitSaid("store", 1));
		const { session } = rowSession("store", { afterSay: () => warnStorageUser("store: blob tier unreachable") });

		const code = await runPrintMode(session, { mode: "text", messages: ["go"] });

		expect(code).toBe(0);
		expect(stderr.filter(chunk => chunk.includes("store"))).toEqual([
			`${waitLine("store", 1)}\n`,
			`${waitLine("store", 2)}\n`,
			expect.stringContaining("Warning: store: blob tier unreachable"),
		]);
	});

	test("the plan.defaultOnStartup note follows the storage warnings queued before the run", async () => {
		rowStdout();
		const stderr = rowStderr("plan-row: first");
		warnStorageUser("plan-row: first");
		warnStorageUser("plan-row: second");
		const settings = Settings.isolated({ "plan.defaultOnStartup": true, "plan.enabled": true });
		const { session } = rowSession("plan", { settings });

		const code = await runPrintMode(session, { mode: "text", messages: ["go"] });

		expect(code).toBe(0);
		expect(stderr.filter(chunk => chunk.includes("plan-row:") || chunk.includes("plan.defaultOnStartup"))).toEqual([
			expect.stringContaining("plan-row: first"),
			expect.stringContaining("plan-row: second"),
			expect.stringContaining("Note: plan.defaultOnStartup is ignored in print mode"),
		]);
	});
});

/** A real AgentSession and AsyncJobManager: the first turn starts a background job and answers STARTED. */
describe("print mode async-result wake with a real session", () => {
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		AsyncJobManager.resetForTests();
	});

	async function realSession(printWake: boolean) {
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		// The job finishes only once the first run is idle, so only the print-mode wait can deliver it.
		const firstRunIdle = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: context => {
				const resultDelivered = context.messages.some(message =>
					typeof message.content === "string"
						? message.content.includes("JOB_DONE_42")
						: message.content.some(part => part.type === "text" && part.text.includes("JOB_DONE_42")),
				);
				if (resultDelivered) return { content: ["JOB_DONE_42"] };
				manager.register(
					"bash",
					"echo JOB_DONE_42",
					async () => {
						await firstRunIdle.promise;
						return "JOB_DONE_42";
					},
					{ id: "print-job", ownerId: "Main" },
				);
				return { content: ["STARTED"] };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated();
		if (printWake) cfgAsyncPrintWake.override(settings, true);
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			agentId: "Main",
			asyncJobManager: manager,
		});
		// Without the wake the job must still be running at dispose: keep its gate shut.
		if (printWake) {
			const waitForIdle = session.waitForIdle.bind(session);
			vi.spyOn(session, "waitForIdle").mockImplementation(async () => {
				await waitForIdle();
				firstRunIdle.resolve();
			});
		}
		return { session, mock, manager };
	}

	test("by default prints the first answer and cancels the job at dispose", async () => {
		const { lines } = captureStdout();
		const { session, mock, manager } = await realSession(false);

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		expect(lines.join("")).toBe("STARTED\n");
		expect(mock.calls).toHaveLength(1);
		expect(manager.getJob("print-job")?.status).toBe("cancelled");
	});

	test("with async.printWake, the job result wakes the same session and its answer is printed", async () => {
		const { lines } = captureStdout();
		const { session, mock } = await realSession(true);

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		expect(lines.join("")).toBe("JOB_DONE_42\n");
		expect(mock.calls).toHaveLength(2);
	});
});
