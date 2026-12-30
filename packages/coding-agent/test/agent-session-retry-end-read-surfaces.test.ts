/**
 * What each surface tells its reader when the end of a retry, or of the run, cannot read where the stored branch
 * ends, and so does not write the failed turn whose place depends on that end. The live session, the text and JSON
 * print modes (on stderr, before the exit) and the RPC event stream each get the notice that names the turn, and the
 * run's own terminal step still runs: a failure the user was told of does not abort the route that closed the retry.
 * Each row's control is the same instrument with no read refused.
 */
import { describe, expect, it, vi } from "bun:test";
import { dirname } from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { RpcSessionEventForwarder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-events";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { renderTurn, useKeptTurnSessions } from "./helpers/kept-turn-session";

/** A server error the retry policy retries until its budget is spent. */
const OVERLOAD = "503 service unavailable: overloaded_error";
/** What the refused read of the stored branch says. */
const REFUSAL = "The stored branch end could not be read";
/** The failed turn a spent budget's close writes. */
const SPENT = `Retry budget exhausted after 1 retry: ${OVERLOAD}`;
const PROMPT = "Answer while the server is down";
/** The notice a retry's end gives when it could not read the branch end, and so did not write its failed turn. */
const RETRY_LOSS = `The retry ended, but the session could not read the end of its saved conversation (${REFUSAL}). So it did not save the failed turn (${SPENT}).`;

type Surface = "session" | "text" | "json";

/** What a print mode returned and wrote; nothing for the session surface. */
interface SurfaceOutput {
	exitCode: number | undefined;
	stdout: string;
	stderr: string;
}

/** Every `notice` and `auto_retry_end` of `session`, and each frame an RPC client of it is sent. */
function recordEvents(session: AgentSession) {
	const events = {
		notices: [] as Extract<AgentSessionEvent, { type: "notice" }>[],
		ends: [] as Extract<AgentSessionEvent, { type: "auto_retry_end" }>[],
		rpcFrames: [] as unknown[],
	};
	// As RPC mode forwards the session's events, with no filter set.
	const forwarder = new RpcSessionEventForwarder(frame => events.rpcFrames.push(frame));
	session.subscribe(event => {
		forwarder.forward(event);
		if (event.type === "notice") events.notices.push(event);
		if (event.type === "auto_retry_end") events.ends.push(event);
	});
	return events;
}

/**
 * {@link PROMPT} on `session` through `surface`, with stdout and stderr captured for the print modes. The session's
 * writes are on disk after: a print mode disposes the session, which flushes them.
 */
async function runOn(session: AgentSession, surface: Surface): Promise<SurfaceOutput> {
	if (surface === "session") {
		await session.prompt(PROMPT);
		await session.waitForIdle();
		await session.sessionManager.flush();
		return { exitCode: undefined, stdout: "", stderr: "" };
	}
	const stdout: string[] = [];
	const stderr: string[] = [];
	const capture =
		(chunks: string[]) =>
		(chunk: unknown, ...rest: unknown[]): boolean => {
			chunks.push(String(chunk));
			const done = rest.find(arg => typeof arg === "function") as ((error?: Error) => void) | undefined;
			done?.();
			return true;
		};
	const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(capture(stdout) as never);
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(capture(stderr) as never);
	try {
		const exitCode = await runPrintMode(session, { mode: surface, initialMessage: PROMPT });
		return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
	} finally {
		stdoutSpy.mockRestore();
		stderrSpy.mockRestore();
	}
}

describe("a retry's end that cannot read the stored branch, on each surface", () => {
	const sessions = useKeptTurnSessions();

	/**
	 * A session whose every request fails with {@link OVERLOAD}: one retry, then the close of the spent budget, which
	 * writes the failed turn after the branch end it read. Inside the window of the close's policy call (the second:
	 * the first writes the failed first attempt through its own check), the reads of the branch end are numbered, and
	 * read `refuseRead` (1: the close's own read, 2: its check just before the append) is refused. The journal reads the
	 * end once more after an append, to move the decision's place past the row (`place move`).
	 */
	async function spentBudgetRun(refuseRead: 0 | 1 | 2, surface: Surface = "session") {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.modelFallback": false, "retry.maxRetries": 1 },
		});
		const events = recordEvents(session);

		let armed = false;
		let calls = 0;
		const reads: string[] = [];
		const refused: string[] = [];
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (armed ? false : isLoaded()));
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (!armed || args[0] !== lastMessageReducer) return read(...args);
			const stack = new Error().stack ?? "";
			const call = stack.includes("admits")
				? "append guard"
				: stack.includes("#persistTerminalEmptyErrorTurn")
					? "place move"
					: "close snapshot";
			reads.push(call);
			if (reads.length !== refuseRead) return read(...args);
			refused.push(call);
			throw new Error(REFUSAL);
		});
		const handle = TurnRecovery.prototype.handleRetryableError;
		// Restored after the run: a second run in the same row spies on the method again.
		const policy = vi.spyOn(TurnRecovery.prototype, "handleRetryableError");
		policy.mockImplementation(async function (this: TurnRecovery, message, options) {
			calls++;
			armed = calls > 1;
			try {
				return await handle.call(this, message, options);
			} finally {
				armed = false;
			}
		});

		let output: SurfaceOutput;
		try {
			output = await runOn(session, surface);
		} finally {
			policy.mockRestore();
		}
		const reopened = await SessionManager.open(file, dirname(file), undefined, { suppressBreadcrumb: true });
		try {
			const restored = reopened.buildSessionContext({ transcript: true }).messages;
			return {
				...output,
				reads,
				refused,
				ends: events.ends.map(({ success, finalError }) => ({ success, finalError })),
				notices: events.notices.map(({ source, message }) => ({ source, message })),
				rpcNotices: events.rpcFrames.filter(
					(frame): frame is { type: "notice"; source?: string; message: string } =>
						(frame as { type?: string }).type === "notice",
				),
				liveError: session.getLastAssistantMessage()?.errorMessage,
				onDisk: reopened
					.getBranch()
					.flatMap(entry =>
						entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
							? [entry.message.errorMessage]
							: [],
					),
				restoredUsers: restored.filter(message => message.role === "user").length,
				renderedOnReload: restored.flatMap(message => (message.role === "assistant" ? renderTurn(message) : [])),
			};
		} finally {
			await reopened.close();
		}
	}

	it("saves the spent budget's failed turn and warns of nothing when no read is refused (control)", async () => {
		const run = await spentBudgetRun(0);
		expect(run.reads).toEqual(["close snapshot", "append guard", "place move"]);
		expect(run.refused).toEqual([]);
		expect(run.restoredUsers).toBe(1);
		expect(run.onDisk).toContain(SPENT);
		expect(run.renderedOnReload.join("\n")).toContain("Retry budget exhausted");
		expect(run.notices).toEqual([]);
	}, 60_000);

	// The run's terminal step still runs: before, the close's rejection aborted the route, and the run's post-turn
	// maintenance warned of that failure on its own (`source: "agent-end"`). That step leaves the turn the user was
	// told of unwritten.
	it("names the failed turn a refused close read left unsaved, in the one notice the run gives", async () => {
		const run = await spentBudgetRun(1);
		expect(run.refused).toEqual(["close snapshot"]);
		expect(run.ends).toEqual([{ success: false, finalError: OVERLOAD }]);
		expect(run.liveError).toBe(SPENT);
		expect(run.restoredUsers).toBe(1);
		expect(run.onDisk).not.toContain(SPENT);
		expect(run.renderedOnReload.join("\n")).not.toContain("Retry budget exhausted");
		expect(run.notices).toEqual([{ source: "retry", message: RETRY_LOSS }]);
		expect(run.rpcNotices.map(({ source, message }) => ({ source, message }))).toEqual([
			{ source: "retry", message: RETRY_LOSS },
		]);
	}, 60_000);

	it("names the failed turn when the read just before its append is refused", async () => {
		const run = await spentBudgetRun(2);
		expect(run.reads).toEqual(["close snapshot", "append guard"]);
		expect(run.refused).toEqual(["append guard"]);
		expect(run.ends).toEqual([{ success: false, finalError: OVERLOAD }]);
		expect(run.onDisk).not.toContain(SPENT);
		expect(run.notices).toEqual([{ source: "retry", message: RETRY_LOSS }]);
	}, 60_000);

	it("writes the notice to stderr in text mode, before the run exits on its error", async () => {
		const control = await spentBudgetRun(0, "text");
		expect(control.exitCode).toBe(1);
		expect(control.stderr).not.toContain("did not save");
		const run = await spentBudgetRun(1, "text");
		expect(run.refused).toEqual(["close snapshot"]);
		expect(run.exitCode).toBe(1);
		expect(run.onDisk).not.toContain(SPENT);
		expect(run.stderr).toContain(`Warning: ${RETRY_LOSS}\n`);
	}, 60_000);

	it("writes the notice to stderr in JSON mode too, beside its event on stdout", async () => {
		const control = await spentBudgetRun(0, "json");
		expect(control.stdout).toContain('"type":"auto_retry_end"');
		expect(control.stderr).not.toContain("did not save");
		const run = await spentBudgetRun(1, "json");
		expect(run.refused).toEqual(["close snapshot"]);
		expect(run.onDisk).not.toContain(SPENT);
		expect(run.stderr).toContain(`Warning: ${RETRY_LOSS}\n`);
		expect(run.stdout).toContain('"source":"retry"');
	}, 60_000);

	/**
	 * A session with retry off whose one request fails with {@link OVERLOAD}: the run's terminal step writes the
	 * failed turn. With `refuse`, each read of the branch end (`storedLastMessage`) from the failed turn's
	 * `message_end` on is refused; every other read of the session answers as it does.
	 */
	async function runTailRun(refuse: boolean) {
		const manager = sessions.createSessionManager();
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.enabled": false },
		});
		const events = recordEvents(session);
		let armed = false;
		let refusals = 0;
		session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "error"
			) {
				armed = refuse;
			}
		});
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		const read = manager.readReducer.bind(manager);
		const readingBranchEnd = () => armed && (new Error().stack ?? "").includes("storedLastMessage");
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (readingBranchEnd() ? false : isLoaded()));
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (!armed || args[0] !== lastMessageReducer) return read(...args);
			refusals++;
			throw new Error(REFUSAL);
		});
		try {
			await session.prompt(PROMPT);
			await session.waitForIdle();
		} finally {
			armed = false;
		}
		const reopened = await sessions.reopen(manager);
		return {
			refusals,
			notices: events.notices.map(({ source, message }) => ({ source, message })),
			ends: events.ends.length,
			onDisk: reopened
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
						? [entry.message.errorMessage]
						: [],
				),
		};
	}

	it.each([{ refuse: false }, { refuse: true }] as const)(
		"writes the run's terminal failed turn only after a read of the branch end, and names a lost one (refuse: $refuse)",
		async ({ refuse }) => {
			const run = await runTailRun(refuse);
			expect(run.ends).toBe(0);
			expect(run.refusals > 0).toBe(refuse);
			expect(run.onDisk).toEqual(refuse ? [] : [OVERLOAD]);
			expect(run.notices).toEqual(
				refuse
					? [
							{
								source: "retry",
								message: `The run ended, but the session could not read the end of its saved conversation (${REFUSAL}). So it did not save the failed turn (${OVERLOAD}).`,
							},
						]
					: [],
			);
		},
		60_000,
	);
});
