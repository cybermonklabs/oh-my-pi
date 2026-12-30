/**
 * What the user is told when a retry's end, or the run's terminal step, read the end of the stored branch but still
 * could not save what it records. The failed turn: when a persistence check before its append reads the session and
 * that read is refused (the session's index of written turns is read with bounds of its own, so a read of the end
 * that answered does not show that read can answer), a retry's end counts it as the read of the end failing; the
 * run's terminal step names the turn as one it could not confirm was saved, since a retry's close may have saved it
 * (and has, in the spent budget's row). When the append itself throws, the write failure is named: as a turn not
 * saved when the throw comes before the session records the turn, and as one that may not be saved yet when the
 * session recorded it first (its next write saves it, and the reopened file holds it). The outcome a recovered retry
 * records on its failed turn, when that patch is refused, or when the read that finds the turn is.
 * Each loss is named in a `retry` notice (which text mode prints on stderr), and the run still settles. And the reply
 * that answered a retry still reports its usage when that retry's end fails, whether the user was told of the failure
 * or not. Each row's control is the same run with nothing refused.
 */
import { describe, expect, it, vi } from "bun:test";
import { dirname } from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer, turnPersistenceReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import {
	answer,
	CONTINUED_ANSWER,
	CONTINUED_TEXT,
	conversation,
	FIRST_TEXT,
	FRESH_TEXT,
	MESSAGE_START_FRAME,
	RATE_LIMIT_FRAME,
	TEXT_FRAMES,
	useKeptTurnSessions,
} from "./helpers/kept-turn-session";

const OVERLOAD = "503 service unavailable: overloaded_error";
const SPENT = `Retry budget exhausted after 1 retry: ${OVERLOAD}`;
const DENIED = "storage rejected the terminal turn lookup";
const WRITE_DENIED = "storage refused the failed turn's append";
const STAMP_DENIED = "storage refused the answered retry's recovery annotation";
const STAMP_READ_DENIED = "storage refused the read of the answered retry's failed turns";
/** A publication of an answered retry's end that rejects as one with a failure nobody was told of does. */
const UNTOLD = "the answered retry's end failed with a failure nobody was told of";
/** The notice of a retry's end whose read of the saved conversation was refused before the failed turn's append. */
const RETRY_UNREAD = `The retry ended, but the session could not read the end of its saved conversation (${DENIED}). So it did not save the failed turn (${SPENT}).`;
/** The notice of a run's end whose read of the saved conversation was refused before the failed turn's append. */
const RUN_UNREAD = `The run ended, but the session could not read the end of its saved conversation (${DENIED}). So it did not save the failed turn (${OVERLOAD}).`;
/** The notice of a retry's end whose append of the failed turn threw. */
const RETRY_UNWRITTEN = `The retry ended, but the session could not write to its saved conversation (${WRITE_DENIED}). So it did not save the failed turn (${SPENT}).`;
/** The notice of a run's end whose append of the failed turn threw. */
const RUN_UNWRITTEN = `The run ended, but the session could not write to its saved conversation (${WRITE_DENIED}). So it did not save the failed turn (${OVERLOAD}).`;
/** The notice of a retry's end whose append of the failed turn threw after the session recorded the turn. */
const RETRY_WRITE_FAILED = `The retry ended, but the session's write to its saved conversation failed (${WRITE_DENIED}). So it may not have saved the failed turn (${SPENT}) yet, and a reloaded session may not show it.`;
/** The notice of a run's end whose append of the failed turn threw after the session recorded the turn. */
const RUN_WRITE_FAILED = `The run ended, but the session's write to its saved conversation failed (${WRITE_DENIED}). So it may not have saved the failed turn (${OVERLOAD}) yet, and a reloaded session may not show it.`;
/** The notice of a run's end whose check, before the append, of whether the failed turn is saved already failed. */
const RUN_UNCONFIRMED = `The run ended, but the session could not confirm whether the failed turn (${OVERLOAD}) was saved: ${DENIED}.`;
/** The refusal of the run's terminal step's reads after a spent budget's close saved its failed turn. */
const INDEX_DENIED = "storage refused the terminal step's read of the index of written turns";

/** Each failed assistant turn's error in `manager`'s branch. */
function failedTurns(manager: SessionManager): (string | undefined)[] {
	return manager
		.getBranch()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
				? [entry.message.errorMessage]
				: [],
		);
}

/** `work`'s outcome, or that it is still pending after five seconds. */
async function inFiveSeconds(work: Promise<unknown>): Promise<string> {
	const deadline = Promise.withResolvers<string>();
	const timer = setTimeout(() => deadline.resolve("still pending after 5000 ms"), 5000);
	try {
		return await Promise.race([
			work.then(
				() => "settled",
				error => `rejected: ${String(error)}`,
			),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Makes `manager` throw {@link WRITE_DENIED} on the append of a failed assistant turn whose error is `error`, while
 * `armed()` holds: before the append records the turn, or, with `afterRecord`, once it has (as a throw past the
 * session's record does). The count is of refused appends.
 */
function refuseFailedTurnAppend(
	manager: SessionManager,
	error: string,
	armed: () => boolean,
	afterRecord = false,
): { throws: number } {
	const appendMessage = manager.appendMessage.bind(manager);
	const refused = { throws: 0 };
	vi.spyOn(manager, "appendMessage").mockImplementation((...args: Parameters<typeof appendMessage>) => {
		const [message] = args;
		if (armed() && message.role === "assistant" && message.errorMessage === error) {
			refused.throws++;
			if (afterRecord) appendMessage(...args);
			throw new Error(WRITE_DENIED);
		}
		return appendMessage(...args);
	});
	return refused;
}

describe("a retry's end, or the run's, that cannot save what it records", () => {
	const sessions = useKeptTurnSessions();

	/**
	 * `omp -p` in text mode on a session whose every request fails with {@link OVERLOAD}: one retry, then the close of
	 * the spent budget, which writes the failed turn. With `stale`, an entry written just before the close's policy
	 * call makes the session read its index of written turns again. Inside that call, with `fault`: the index read
	 * (`index`), or the check of the branch end just before the append (`guard`), is refused; every reducer read after
	 * the close's own read of the end is refused (`after-snapshot`); or the append of the failed turn throws, before
	 * it records the turn (`append`) or after (`append-recorded`). The close's own read of the end answers.
	 */
	async function printSpent(
		fault: "none" | "guard" | "index" | "after-snapshot" | "append" | "append-recorded",
		stale = true,
	) {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.modelFallback": false, "retry.maxRetries": 1 },
		});
		const ends: boolean[] = [];
		const notices: { source: string | undefined; message: string }[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") ends.push(event.success);
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
		});
		let closing = false;
		let snapshotRead = false;
		let policyCalls = 0;
		let refused = 0;
		const reads: string[] = [];
		const refusedReads: string[] = [];
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (closing ? false : isLoaded()));
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (!closing) return read(...args);
			const stack = new Error().stack ?? "";
			const label =
				args[0] === lastMessageReducer
					? stack.includes("#persistTerminalEmptyErrorTurn")
						? "append guard"
						: "close snapshot"
					: args[0] === turnPersistenceReducer && stack.includes("#buildPersistedMessageKeys")
						? "persistence index"
						: "other reducer";
			const refuse =
				fault === "after-snapshot"
					? snapshotRead
					: (fault === "guard" && label === "append guard") ||
						(fault === "index" && label === "persistence index");
			if (refuse) {
				refused++;
				// Only the reads this file names: a refused read of another reducer (the close's other reads of the
				// session) is counted in `refused`, not listed.
				if (label !== "other reducer") refusedReads.push(label);
				throw new Error(DENIED);
			}
			if (label !== "other reducer") reads.push(label);
			if (label === "close snapshot") snapshotRead = true;
			return read(...args);
		});
		const appends = refuseFailedTurnAppend(
			manager,
			SPENT,
			() => closing && (fault === "append" || fault === "append-recorded"),
			fault === "append-recorded",
		);
		const handle = TurnRecovery.prototype.handleRetryableError;
		vi.spyOn(TurnRecovery.prototype, "handleRetryableError").mockImplementation(
			async function (this: TurnRecovery, message, options) {
				policyCalls++;
				if (policyCalls === 2) {
					if (stale) manager.appendCustomEntry("retry-end-save-failures", {});
					closing = true;
				}
				try {
					return await handle.call(this, message, options);
				} finally {
					closing = false;
				}
			},
		);
		const chunks: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown, ...args: unknown[]) => {
			chunks.push(String(chunk));
			const done = args.find(value => typeof value === "function") as (() => void) | undefined;
			done?.();
			return true;
		}) as never);
		let exitCode: number;
		try {
			exitCode = await runPrintMode(session, { mode: "text", initialMessage: "Answer while the server is down" });
		} finally {
			stderr.mockRestore();
		}
		const reopened = await SessionManager.open(file, dirname(file), undefined, { suppressBreadcrumb: true });
		try {
			return {
				exitCode,
				stderr: chunks.join(""),
				refused: refused + appends.throws,
				reads,
				refusedReads,
				ends,
				notices,
				users: reopened.getBranch().filter(entry => entry.type === "message" && entry.message.role === "user")
					.length,
				onDisk: failedTurns(reopened),
			};
		} finally {
			await reopened.close();
		}
	}

	it("saves the spent budget's failed turn after reading the index of written turns again (control)", async () => {
		const run = await printSpent("none");
		expect(run.reads).toEqual(["close snapshot", "persistence index", "append guard"]);
		expect(run.refused).toBe(0);
		expect(run.ends).toEqual([false]);
		expect(run.users).toBe(1);
		expect(run.onDisk).toContain(SPENT);
		expect(run.notices).toEqual([]);
	}, 30_000);

	it("prints that the failed turn is not saved when the check of the branch end before its append fails", async () => {
		const run = await printSpent("guard");
		expect(run.reads).toEqual(["close snapshot", "persistence index"]);
		expect(run.refusedReads).toEqual(["append guard"]);
		expect(run.ends).toEqual([false]);
		expect(run.onDisk).not.toContain(SPENT);
		expect(run.notices).toEqual([{ source: "retry", message: RETRY_UNREAD }]);
		expect(run.stderr).toContain(`Warning: ${RETRY_UNREAD}\n`);
	}, 30_000);

	it("names the failed turn, on stderr in text mode, when the read of the index of written turns fails", async () => {
		const run = await printSpent("index");
		expect(run.reads).toEqual(["close snapshot"]);
		expect(run.refusedReads).toEqual(["persistence index"]);
		expect(run.ends).toEqual([false]);
		expect(run.users).toBe(1);
		expect(run.onDisk).toContain(OVERLOAD);
		expect(run.onDisk).not.toContain(SPENT);
		expect(run.exitCode).toBe(1);
		// The one notice the run gives: the route that closed the retry goes on to its terminal step.
		expect(run.notices).toEqual([{ source: "retry", message: RETRY_UNREAD }]);
		expect(run.stderr).toContain(`Warning: ${RETRY_UNREAD}\n`);
	}, 30_000);

	// Every read after the close's own read of the end is refused: with the index fresh (`stale: false`) the check of
	// the end before the append is the read refused; with it stale, the index read before that check is. Reads of other
	// reducers in that window are refused too, and counted in `refused`, but not listed: the rows name only those reads.
	it.each([
		{ stale: false, refusedReads: ["append guard"] },
		{ stale: true, refusedReads: ["persistence index"] },
	] as const)(
		"names the failed turn, on stderr in text mode, when every read after the close's own is refused (stale: $stale)",
		async ({ stale, refusedReads }) => {
			const run = await printSpent("after-snapshot", stale);
			expect(run.reads).toEqual(["close snapshot"]);
			expect(run.refusedReads).toEqual([...refusedReads]);
			expect(run.ends).toEqual([false]);
			expect(run.onDisk).not.toContain(SPENT);
			expect(run.exitCode).toBe(1);
			expect(run.notices).toEqual([{ source: "retry", message: RETRY_UNREAD }]);
			expect(run.stderr).toContain(`Warning: ${RETRY_UNREAD}\n`);
		},
		30_000,
	);

	it("names the failed turn, on stderr in text mode, when its append throws", async () => {
		const run = await printSpent("append");
		expect(run.reads).toEqual(["close snapshot", "persistence index", "append guard"]);
		expect(run.refused).toBe(1);
		expect(run.ends).toEqual([false]);
		expect(run.onDisk).not.toContain(SPENT);
		expect(run.exitCode).toBe(1);
		expect(run.notices).toEqual([{ source: "retry", message: RETRY_UNWRITTEN }]);
		expect(run.stderr).toContain(`Warning: ${RETRY_UNWRITTEN}\n`);
	}, 30_000);

	// The append records the turn, then throws: the turn is in the session's memory, and the reopened file holds it, so
	// "did not save" would be false. The row above, whose append throws before the record, is the control.
	it("says the failed turn may not be saved yet when its append throws after the session recorded it", async () => {
		const run = await printSpent("append-recorded");
		expect(run.reads).toEqual(["close snapshot", "persistence index", "append guard"]);
		expect(run.refused).toBe(1);
		expect(run.ends).toEqual([false]);
		expect(run.onDisk.filter(error => error === SPENT)).toEqual([SPENT]);
		expect(run.exitCode).toBe(1);
		expect(run.notices).toEqual([{ source: "retry", message: RETRY_WRITE_FAILED }]);
		expect(run.stderr).toContain(`Warning: ${RETRY_WRITE_FAILED}\n`);
	}, 30_000);

	/**
	 * A session with retry off whose one request fails with {@link OVERLOAD}: the run's terminal step writes the
	 * failed turn. With `stale`, an entry written just before that write makes the session read its index of written
	 * turns again. In that step, with `fault`: the index read is refused (`index`), every reducer read is refused
	 * (`all`), or the append of the failed turn throws, before it records the turn (`append`) or after
	 * (`append-recorded`).
	 */
	async function runTailRun(fault: "none" | "index" | "all" | "append" | "append-recorded", stale = true) {
		const manager = sessions.createSessionManager();
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.enabled": false },
		});
		const notices: { source: string | undefined; message: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
		});
		let armed = false;
		let refused = 0;
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (armed && fault === "all" ? false : isLoaded()));
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			const refuse =
				armed &&
				(fault === "all" ||
					(fault === "index" &&
						args[0] === turnPersistenceReducer &&
						(new Error().stack ?? "").includes("#buildPersistedMessageKeys")));
			if (!refuse) return read(...args);
			refused++;
			throw new Error(DENIED);
		});
		const appends = refuseFailedTurnAppend(
			manager,
			OVERLOAD,
			() => armed && (fault === "append" || fault === "append-recorded"),
			fault === "append-recorded",
		);
		let tailCalls = 0;
		const terminalWrite = TurnRecovery.prototype.persistRunTerminalTurn;
		vi.spyOn(TurnRecovery.prototype, "persistRunTerminalTurn").mockImplementation(
			async function (this: TurnRecovery, message) {
				tailCalls++;
				if (stale) manager.appendCustomEntry("retry-end-save-failures", {});
				armed = fault !== "none";
				try {
					return await terminalWrite.call(this, message);
				} finally {
					armed = false;
				}
			},
		);
		const prompt = await inFiveSeconds(session.prompt("Answer while the server is down"));
		const idle = await inFiveSeconds(session.waitForIdle());
		const reopened = await sessions.reopen(manager);
		return {
			prompt,
			idle,
			tailCalls,
			refused: refused + appends.throws,
			notices,
			warnings: session.unsavedRecordWarnings,
			onDisk: failedTurns(reopened),
		};
	}

	// The index read is a check, before the append, of whether the turn is saved already: when it fails the step does
	// not know, and says so (a retry's close may have saved the turn; see the spent budget's row below). An append that
	// throws after the session recorded the turn leaves it in the reopened file, once: the warning says only that it
	// may not be saved yet.
	it.each([
		{ fault: "none", notices: [], onDisk: [OVERLOAD] },
		{ fault: "index", notices: [{ source: "retry", message: RUN_UNCONFIRMED }], onDisk: [] },
		{ fault: "append", notices: [{ source: "retry", message: RUN_UNWRITTEN }], onDisk: [] },
		{ fault: "append-recorded", notices: [{ source: "retry", message: RUN_WRITE_FAILED }], onDisk: [OVERLOAD] },
	] as const)(
		"names the run's terminal failed turn when the read of the index of written turns, or the append, fails (fault: $fault)",
		async ({ fault, notices, onDisk }) => {
			const run = await runTailRun(fault);
			expect(run.tailCalls).toBe(1);
			expect(run.refused > 0).toBe(fault !== "none");
			expect(run.prompt).toBe("settled");
			expect(run.idle).toBe("settled");
			expect(run.onDisk).toEqual([...onDisk]);
			expect(run.notices).toEqual([...notices]);
			// Each warning counts as one about a record that may not be saved: `omp -p` does not exit 0 after it.
			expect(run.warnings).toBe(notices.length);
		},
		30_000,
	);

	// With every read refused, the run's terminal step names its failed turn whichever read is refused first: the check
	// of the end before the append (`stale: false`; the index answered from memory that the turn is not saved, so the
	// step knows it did not save it), or the index read before that check (`stale: true`; the step cannot tell).
	it.each([
		{ stale: false, message: RUN_UNREAD },
		{ stale: true, message: RUN_UNCONFIRMED },
	] as const)(
		"names the run's terminal failed turn when every read of the session is refused (stale: $stale)",
		async ({ stale, message }) => {
			const run = await runTailRun("all", stale);
			expect(run.tailCalls).toBe(1);
			expect(run.refused).toBeGreaterThan(0);
			expect(run.prompt).toBe("settled");
			expect(run.idle).toBe("settled");
			expect(run.onDisk).toEqual([]);
			expect(run.notices).toEqual([{ source: "retry", message }]);
			expect(run.warnings).toBe(1);
		},
		30_000,
	);

	/**
	 * `omp -p` in text mode on a session whose every request fails with {@link OVERLOAD}: one retry, then the close of
	 * the spent budget, which writes the failed turn, then the run's terminal step on that same turn. With `refuse`,
	 * every read of the session made inside that terminal step is refused (its check of whether the turn is saved
	 * already reads the session's index of written turns): the turn is on disk, and the step cannot see that it is.
	 */
	async function printSpentThenTerminal(refuse: boolean) {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.modelFallback": false, "retry.maxRetries": 1 },
		});
		const notices: { source: string | undefined; message: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
		});
		const refused: string[] = [];
		const inTerminalStep = () => refuse && (new Error().stack ?? "").includes("persistRunTerminalTurn");
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (!inTerminalStep()) return read(...args);
			refused.push("reducer");
			throw new Error(INDEX_DENIED);
		});
		const fromCut = manager.getBranchFromCut.bind(manager);
		vi.spyOn(manager, "getBranchFromCut").mockImplementation(((...args: unknown[]) => {
			if (!inTerminalStep()) return (fromCut as (...a: unknown[]) => unknown)(...args);
			refused.push("from cut");
			throw new Error(INDEX_DENIED);
		}) as never);
		const chunks: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown, ...args: unknown[]) => {
			chunks.push(String(chunk));
			const done = args.find(value => typeof value === "function") as (() => void) | undefined;
			done?.();
			return true;
		}) as never);
		let exitCode: number;
		try {
			exitCode = await runPrintMode(session, { mode: "text", initialMessage: "Answer while the server is down" });
		} finally {
			stderr.mockRestore();
		}
		const reopened = await SessionManager.open(file, dirname(file), undefined, { suppressBreadcrumb: true });
		try {
			return {
				exitCode,
				stderr: chunks.join(""),
				refused,
				notices,
				warnings: session.unsavedRecordWarnings,
				onDisk: failedTurns(reopened),
			};
		} finally {
			await reopened.close();
		}
	}

	it("saves the spent budget's failed turn at its close, and the run's terminal step warns of nothing (control)", async () => {
		const run = await printSpentThenTerminal(false);
		expect(run.refused).toEqual([]);
		expect(run.onDisk).toEqual([OVERLOAD, SPENT]);
		expect(run.notices).toEqual([]);
		expect(run.warnings).toBe(0);
		expect(run.exitCode).toBe(1);
	}, 30_000);

	it("does not name a failed turn the spent budget's close saved as unsaved when the terminal step cannot check it", async () => {
		const run = await printSpentThenTerminal(true);
		expect(run.refused.length).toBeGreaterThan(0);
		// The close saved the failed turn before the terminal step ran.
		expect(run.onDisk).toEqual([OVERLOAD, SPENT]);
		const warning = `The run ended, but the session could not confirm whether the failed turn (${SPENT}) was saved: ${INDEX_DENIED}.`;
		expect(run.notices).toEqual([{ source: "retry", message: warning }]);
		expect(run.stderr).toContain(`Warning: ${warning}\n`);
		expect(run.stderr).not.toContain("did not save");
		// The exit status is the terminal failure's, as before; the warning still counts.
		expect(run.warnings).toBe(1);
		expect(run.exitCode).toBe(1);
	}, 30_000);

	/**
	 * A reply cut off by a rate limit, retried, and continued by the retry's answer: the retry's end writes its outcome
	 * (`retryRecovery: recovered`) on the failed partial reply. With `refuseStamp`, that patch is refused.
	 */
	async function answeredRun(refuseStamp: boolean) {
		const manager = sessions.createSessionManager();
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const session: AgentSession = await sessions.startSession(manager);
		const notices: { source: string | undefined; message: string }[] = [];
		const ends: boolean[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
			if (event.type === "auto_retry_end") ends.push(event.success);
		});
		let attempts = 0;
		const patch = manager.patchEntries.bind(manager);
		vi.spyOn(manager, "patchEntries").mockImplementation(async (...args: Parameters<typeof patch>) => {
			if (args[0].some(entry => entry.message?.retryRecovery?.status === "recovered")) {
				attempts++;
				if (refuseStamp) throw new Error(STAMP_DENIED);
			}
			return patch(...args);
		});
		const prompt = await inFiveSeconds(session.prompt("Answer in two parts"));
		const idle = await inFiveSeconds(session.waitForIdle());
		const reopened = await sessions.reopen(manager);
		const recovery = reopened
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
					? [{ error: entry.message.errorMessage, recovered: entry.message.retryRecovery?.status === "recovered" }]
					: [],
			);
		const reply = conversation(session.agent.state.messages);
		sessions.answers = [{ stream: answer(FRESH_TEXT) }];
		const nextPrompt = await inFiveSeconds(session.prompt("And then?"));
		return { prompt, idle, ends, notices, attempts, reply, recovery, nextPrompt };
	}

	it("saves the retry's outcome on the failed partial reply and takes another prompt (control)", async () => {
		const run = await answeredRun(false);
		expect(run.attempts).toBe(1);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.nextPrompt).toBe("settled");
		expect(run.ends).toEqual([true]);
		expect(run.reply).toContain(`assistant[text:${CONTINUED_TEXT}]`);
		expect(run.recovery).toEqual([expect.objectContaining({ recovered: true })]);
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([]);
	}, 30_000);

	it("settles the answered retry and names the failed turn whose recorded outcome was refused", async () => {
		const run = await answeredRun(true);
		expect(run.attempts).toBe(1);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.nextPrompt).toBe("settled");
		expect(run.ends).toEqual([true]);
		expect(run.reply).toContain(`assistant[text:${CONTINUED_TEXT}]`);
		expect(run.recovery).toEqual([expect.objectContaining({ recovered: false })]);
		const failed = run.recovery[0]?.error;
		expect(failed).toBeDefined();
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([
			{
				source: "retry",
				// A refused write may still have landed, so the warning says only that it may not.
				message: `The retry ended, but the session may not have saved its outcome on the failed turn (${failed}) with the text "${FIRST_TEXT}" (${STAMP_DENIED}). So a reloaded session may not show it.`,
			},
		]);
	}, 30_000);

	/**
	 * The run of {@link answeredRun}, counting the usage reports the replies' `message_end` handling makes. With
	 * `fault`, the first publication of the answered retry's end (the one that handling awaits; the later call made
	 * once it is over publishes nothing new) fails. `told`: inside that call, the reads of the branch end are refused,
	 * and the end tells the user it did not save its records. `outcome`: once that call has begun, the first read of
	 * the branch the end makes to find the retried turns it annotates (after an await of its own, so outside the call)
	 * is refused; the end names the turn and the outcome it did not save. `rejected`: the publication rejects after
	 * the end is over, as one with a failure nobody was told of does. `refused` counts the refusals the end reached.
	 */
	async function usageRun(fault: "none" | "told" | "outcome" | "rejected") {
		const manager = sessions.createSessionManager();
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const session: AgentSession = await sessions.startSession(manager);
		const notices: { source: string | undefined; message: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
		});
		const continuation = `assistant[text:${CONTINUED_TEXT}]`;
		let armed = false;
		let ending = false;
		let refused = 0;
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		const read = manager.readReducer.bind(manager);
		const branchView = manager.getBranchView.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (armed && fault === "told" ? false : isLoaded()));
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (!armed || fault !== "told" || args[0] !== lastMessageReducer) return read(...args);
			refused++;
			throw new Error(DENIED);
		});
		vi.spyOn(manager, "getBranchView").mockImplementation(() => {
			if (
				ending &&
				fault === "outcome" &&
				refused === 0 &&
				(new Error().stack ?? "").includes("#pendingRetryErrorUpdates")
			) {
				refused++;
				throw new Error(STAMP_READ_DENIED);
			}
			return branchView();
		});
		let publication: string | undefined;
		let publications = 0;
		const publish = TurnRecovery.prototype.publishAnsweredRetry;
		// Restored after the run, as is the usage spy: a second run in the same row must not wrap this run's spies.
		const publicationSpy = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry");
		publicationSpy.mockImplementation(function (this: TurnRecovery, message?: AssistantMessage) {
			if (!message || conversation([message])[0] !== continuation || publications++ > 0) {
				return publish.call(this, message);
			}
			armed = fault !== "none";
			ending = true;
			try {
				let published = publish.call(this, message);
				if (fault === "rejected") {
					published = published.then(() => {
						refused++;
						throw new Error(UNTOLD);
					});
				}
				published.then(
					() => {
						publication = "resolved";
					},
					error => {
						publication = `rejected: ${error instanceof Error ? error.message : String(error)}`;
					},
				);
				return published;
			} finally {
				armed = false;
			}
		});
		const observed: string[] = [];
		const usage = session.modelRegistry.authStorage.usage;
		const observe = usage.observe;
		const observeSpy = vi.spyOn(usage, "observe").mockImplementation(((report: { model: string }) => {
			observed.push(report.model);
			return observe.call(usage, report as never);
		}) as never);
		try {
			const prompt = await inFiveSeconds(session.prompt("Answer in two parts"));
			const idle = await inFiveSeconds(session.waitForIdle());
			// A rejected publication is recorded a tick after its call.
			await Bun.sleep(0);
			return { prompt, idle, refused, publication, publications, observed, notices };
		} finally {
			observeSpy.mockRestore();
			publicationSpy.mockRestore();
		}
	}

	it("reports the usage of the reply that answered a retry whose end published (control)", async () => {
		const run = await usageRun("none");
		expect(run.refused).toBe(0);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.publications).toBeGreaterThan(0);
		expect(run.publication).toBe("resolved");
		expect(run.observed.length).toBeGreaterThan(1);
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([]);
	}, 30_000);

	// A failure the user is told of does not reject the publication: the answer's own handling goes on.
	it("reports the answering reply's usage when the retry's end could not read the branch, a failure the user is told of", async () => {
		const control = await usageRun("none");
		const run = await usageRun("told");
		expect(run.refused).toBeGreaterThan(0);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.publication).toBe("resolved");
		expect(run.notices.filter(notice => notice.source === "retry").map(notice => notice.message)).toEqual([
			expect.stringContaining(`could not read the end of its saved conversation (${DENIED})`),
		]);
		expect(run.observed).toEqual(control.observed);
	}, 30_000);

	// A failure to find the retried turn is one the user is told of: the turn and the outcome it is left without are
	// named, and the answer's own handling goes on.
	it("names the retried turn whose outcome the retry's end could not find, and reports the answering reply's usage", async () => {
		const control = await usageRun("none");
		const run = await usageRun("outcome");
		expect(run.refused).toBeGreaterThan(0);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.publication).toBe("resolved");
		expect(run.notices.filter(notice => notice.source === "retry").map(notice => notice.message)).toEqual([
			expect.stringMatching(
				/^The retry ended, but the session could not find its failed turns in its saved conversation \(storage refused the read of the answered retry's failed turns\)\. So it did not save that the failed turn \(.*rate_limit_error.*\) with the text "Here is the first part of the answer" was recovered and continued from\. /,
			),
		]);
		expect(run.observed).toEqual(control.observed);
	}, 30_000);

	// A failure nobody was told of rejects the publication, and the reply's usage report still runs.
	it("reports the answering reply's usage when the retry's end failed with a failure nobody was told of", async () => {
		const control = await usageRun("none");
		const run = await usageRun("rejected");
		expect(run.refused).toBe(1);
		expect(run.idle).toBe("settled");
		expect(run.publication).toBe(`rejected: ${UNTOLD}`);
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([]);
		expect(run.observed).toEqual(control.observed);
	}, 30_000);
});
