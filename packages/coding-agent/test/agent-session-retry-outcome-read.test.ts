/**
 * What the user is told when an end cannot find, in the stored session, the failed turns it records an outcome on: a
 * retry's outcome (`retryRecovery`, recovered or superseded) and the continuation from a kept turn (`continued`). The
 * reads that find them go through `storedBranchFor`: from the newest compaction on, then the older history when the
 * newest part lacks a turn. Faults, each inside the end:
 * - `history`: the session reads from its newest compaction on, the newest part lacks the turns, and the read of the
 *   older history fails (a storage failure);
 * - `view`: the read of the branch is refused once;
 * - `end`: only the end's own read of where the stored branch ends is refused;
 * - `real`: the resume record of a session read from its newest compaction on no longer holds. Every reducer read is
 *   refused (`session-manager.ts`, `readReducer`), and so is a read of the branch from the cut, which reads
 *   `modelContextReducer` first.
 * Each lost outcome is named, with its failed turn, in one `retry` notice, which text mode prints on stderr; a run in
 * text mode whose saved transcript lacks a record exits 1. Each row's control is the same run with nothing refused.
 *
 * Also: in text mode the session buffers the reply's text instead of showing it, so a rate limit after that text is
 * not one after shown text: the retry sends the request again without the partial reply, and nothing continues from
 * it. The live context, the retry's request and the context `omp --continue` rebuilds agree on it.
 */
import { describe, expect, it, vi } from "bun:test";
import { dirname } from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import {
	CONTINUED_ANSWER,
	CONTINUED_TEXT,
	FIRST_TEXT,
	MESSAGE_START_FRAME,
	modelConversation,
	OVERLOADED_FRAME,
	RATE_LIMIT_FRAME,
	TEXT_FRAMES,
	useKeptTurnSessions,
} from "./helpers/kept-turn-session";

const HISTORY_DENIED = "storage failed while reading the older history";
const VIEW_DENIED = "storage refused the read of the branch";
const END_DENIED = "storage refused the read of the branch end";
const RECORD_CHANGED = "the resume record no longer holds";
const MARK_WRITE_DENIED = "storage refused the write of the continued mark";
const OVERLOAD = "503 service unavailable: overloaded_error";
const SPENT = `Retry budget exhausted after 1 retry: ${OVERLOAD}`;
const PARTIAL = `assistant[text:${FIRST_TEXT}]`;

type Fault = "none" | "history" | "view" | "end" | "real";

/** `work`'s outcome, or that it is still pending after five seconds. */
async function inFiveSeconds(work: Promise<unknown>): Promise<string> {
	const deadline = Promise.withResolvers<string>();
	const timer = setTimeout(() => deadline.resolve("still pending after 5000 ms"), 5000);
	try {
		return await Promise.race([
			work.then(
				() => "settled",
				error => `rejected: ${error instanceof Error ? error.message : String(error)}`,
			),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

function onStack(...names: string[]): boolean {
	const stack = new Error().stack ?? "";
	return names.some(name => stack.includes(name));
}

/** A read of the stored branch for the failed turns an end records an outcome on. */
function outcomeRead(): boolean {
	return (
		onStack("storedBranchFor") && onStack("#continuedStamps", "#pendingRetryErrorUpdates", "#readRetryErrorUpdates")
	);
}

/** One of an end's reads of the stored session: where the branch ends, or the failed turns of its outcome. */
function endRead(): boolean {
	return onStack("storedLastMessage", "storedBranchFor");
}

/** The failed assistant turns of the reopened `file`, and the context it rebuilds for the model. */
async function reopen(file: string) {
	const reopened = await SessionManager.open(file, dirname(file), undefined, { suppressBreadcrumb: true });
	try {
		return {
			failed: reopened.getBranch().flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
					? [
							{
								error: entry.message.errorMessage ?? "no error text",
								outcome: entry.message.retryRecovery?.status ?? "none",
								continued: entry.message.continued === true,
							},
						]
					: [],
			),
			rebuilt: modelConversation(reopened.buildSessionContext().messages),
		};
	} finally {
		await reopened.close();
	}
}

/** Collects what `runPrintMode` writes to stderr while `work` runs. */
async function withStderr<T>(work: () => Promise<T>): Promise<{ value: T; stderr: string }> {
	const chunks: string[] = [];
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
		chunks.push(String(chunk));
		const done = rest.find(value => typeof value === "function") as (() => void) | undefined;
		done?.();
		return true;
	}) as never);
	try {
		const value = await work();
		return { value, stderr: chunks.join("") };
	} finally {
		stderr.mockRestore();
	}
}

describe("an end that cannot find the failed turns it records an outcome on", () => {
	const sessions = useKeptTurnSessions();

	/**
	 * A reply cut off by a rate limit after its text, retried, and answered: the retry's end records `recovered` on
	 * the failed partial reply (and `continued`, where the session kept that reply). The fault starts with the first
	 * publication of the answered retry's end; `text` runs it as `omp -p` in text mode.
	 */
	async function answeredRun(
		fault: Fault,
		options: { text?: boolean; hideAtMark?: boolean; refuseMarkWrite?: boolean } = {},
	) {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const session: AgentSession = await sessions.startSession(manager);
		const notices: { source: string | undefined; message: string }[] = [];
		const ends: boolean[] = [];
		const replies: number[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
			if (event.type === "auto_retry_end") ends.push(event.success);
			if (event.type === "message_end" && event.message.role === "assistant") {
				replies.push((event.message as AssistantMessage).timestamp);
			}
		});
		// From the first publication of the answered retry's end until the first refusal (`history`, `view`).
		let armed = false;
		// Only inside that publication's synchronous start: the end's own read of where the branch ends.
		let endArmed = false;
		// From that publication on (`real`).
		let realOn = false;
		const refusedAt: string[] = [];
		// While the run's end marks its kept turns: `hideAtMark` leaves the failed turns out of the branch that mark
		// reads (a read that succeeds without its target), `refuseMarkWrite` refuses that mark's write.
		let markingEnd = false;
		let hiddenAtMark = 0;
		let refusedMarkWrites = 0;
		const markAtEnd = TurnRecovery.prototype.markKeptTurnsAtRunEnd;
		const markSpy = vi
			.spyOn(TurnRecovery.prototype, "markKeptTurnsAtRunEnd")
			.mockImplementation(function (this: TurnRecovery) {
				markingEnd = true;
				const work = markAtEnd.call(this);
				if (!work) markingEnd = false;
				return work?.finally(() => {
					markingEnd = false;
				});
			});
		const patch = manager.patchEntries.bind(manager);
		vi.spyOn(manager, "patchEntries").mockImplementation(async (...args: Parameters<typeof patch>) => {
			if (options.refuseMarkWrite && markingEnd && refusedMarkWrites === 0) {
				refusedMarkWrites++;
				throw new Error(MARK_WRITE_DENIED);
			}
			return patch(...args);
		});
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => {
			if (endArmed || (realOn && endRead())) return false;
			if (armed && fault === "history" && outcomeRead()) return false;
			return isLoaded();
		});
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (endArmed && args[0] === lastMessageReducer) {
				refusedAt.push("branch end");
				throw new Error(fault === "real" ? RECORD_CHANGED : END_DENIED);
			}
			if (realOn && endRead()) {
				refusedAt.push("reducer");
				throw new Error(RECORD_CHANGED);
			}
			return read(...args);
		});
		const fromCut = manager.getBranchFromCut.bind(manager);
		vi.spyOn(manager, "getBranchFromCut").mockImplementation(((...args: unknown[]) => {
			if (realOn && endRead()) {
				refusedAt.push(`from cut${outcomeRead() ? " (outcome)" : ""}`);
				throw new Error(RECORD_CHANGED);
			}
			if (armed && fault === "history" && outcomeRead()) return [];
			return (fromCut as (...a: unknown[]) => unknown)(...args);
		}) as never);
		const load = manager.loadHistory.bind(manager);
		vi.spyOn(manager, "loadHistory").mockImplementation((async (...args: unknown[]) => {
			if (armed && fault === "history" && outcomeRead()) {
				armed = false;
				refusedAt.push("older history (outcome)");
				throw new Error(HISTORY_DENIED);
			}
			return (load as (...a: unknown[]) => Promise<unknown>)(...args);
		}) as never);
		const view = manager.getBranchView.bind(manager);
		vi.spyOn(manager, "getBranchView").mockImplementation(((...args: unknown[]) => {
			if (armed && fault === "view" && outcomeRead()) {
				armed = false;
				refusedAt.push("branch (outcome)");
				throw new Error(VIEW_DENIED);
			}
			const rows = (view as (...a: unknown[]) => SessionEntry[])(...args);
			if (!options.hideAtMark || !markingEnd || !onStack("storedBranchFor")) return rows;
			return rows.filter(row => {
				if (row.type !== "message" || row.message.role !== "assistant" || row.message.stopReason !== "error") {
					return true;
				}
				hiddenAtMark++;
				return false;
			});
		}) as never);
		let publication: string | undefined;
		let first = true;
		const publish = TurnRecovery.prototype.publishAnsweredRetry;
		const publicationSpy = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry");
		publicationSpy.mockImplementation(function (this: TurnRecovery, message?: AssistantMessage) {
			const answering = message?.content.some(block => block.type === "text" && block.text === CONTINUED_TEXT);
			if (!first || !answering) return publish.call(this, message);
			first = false;
			armed = fault === "history" || fault === "view";
			endArmed = fault === "end" || fault === "real";
			realOn = fault === "real";
			try {
				const published = publish.call(this, message);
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
				endArmed = false;
			}
		});
		const observed: number[] = [];
		const usage = session.modelRegistry.authStorage.usage;
		const observe = usage.observe;
		const observeSpy = vi.spyOn(usage, "observe").mockImplementation(((report: { at: number }) => {
			observed.push(report.at);
			return observe.call(usage, report as never);
		}) as never);
		// Print mode disposes of the session before it returns, which empties its live context: read it first.
		let liveAtDispose: string[] | undefined;
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(async (...args: Parameters<typeof dispose>) => {
			liveAtDispose ??= modelConversation(session.agent.state.messages);
			return dispose(...args);
		});
		let exitCode: number | undefined;
		let stderr = "";
		let prompt = "not run";
		let idle = "not run";
		try {
			if (options.text) {
				const printed = await withStderr(() =>
					runPrintMode(session, { mode: "text", initialMessage: "Answer in two parts" }),
				);
				exitCode = printed.value;
				stderr = printed.stderr;
			} else {
				prompt = await inFiveSeconds(session.prompt("Answer in two parts"));
				idle = await inFiveSeconds(session.waitForIdle());
			}
			// A publication's outcome is recorded a tick after it settles.
			await Bun.sleep(0);
		} finally {
			realOn = false;
			observeSpy.mockRestore();
			publicationSpy.mockRestore();
			markSpy.mockRestore();
		}
		const live = liveAtDispose ?? modelConversation(session.agent.state.messages);
		const retried = sessions.requestMessages[1];
		return {
			prompt,
			idle,
			exitCode,
			stderr,
			ends,
			notices,
			retryNotices: notices.filter(notice => notice.source === "retry").map(notice => notice.message),
			refusedAt,
			hiddenAtMark,
			refusedMarkWrites,
			publication,
			replies,
			observed,
			live,
			retriedRequest: retried ? modelConversation(retried) : undefined,
			...(await reopen(file)),
		};
	}

	/** The warning an answered retry's end gives when its read for the failed turn (`error`) fails with `detail`. */
	const unfound = (detail: string, error: string, outcome: string) =>
		`The retry ended, but the session could not find its failed turns in its saved conversation (${detail}). So it did not save that the failed turn (${error}) was ${outcome}. A reloaded session does not show that outcome.`;
	// The end leaves its kept turn to the next mark, and says so.
	const nextMark = (error: string) =>
		` It tries again at its next mark to save that the answer continued from the failed turn (${error}).`;

	it("saves the answered retry's outcome, keeps the partial reply live and after a reload, warns of nothing (control)", async () => {
		const run = await answeredRun("none");
		expect(run.refusedAt).toEqual([]);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.ends).toEqual([true]);
		expect(run.publication).toBe("resolved");
		expect(run.failed).toEqual([expect.objectContaining({ outcome: "recovered", continued: true })]);
		expect(run.live).toContain(PARTIAL);
		expect(run.rebuilt).toEqual(run.live);
		expect(run.retryNotices).toEqual([]);
		expect([...run.observed].sort()).toEqual([...run.replies].sort());
	}, 30_000);

	it.each([
		{ fault: "history" as const, detail: HISTORY_DENIED, refused: "older history (outcome)" },
		{ fault: "view" as const, detail: VIEW_DENIED, refused: "branch (outcome)" },
	])(
		"names the failed turn and the outcome it is left without when the read for it fails ($fault)",
		async ({ fault, detail, refused }) => {
			const run = await answeredRun(fault);
			expect(run.refusedAt).toEqual([refused]);
			expect(run.prompt).toBe("settled");
			expect(run.idle).toBe("settled");
			expect(run.ends).toEqual([true]);
			// What was lost: the outcome on the failed partial reply. The run's end marks it `continued`, so the rebuilt
			// context keeps what the live one keeps.
			expect(run.failed).toEqual([expect.objectContaining({ outcome: "none", continued: true })]);
			expect(run.live).toContain(PARTIAL);
			expect(run.rebuilt).toEqual(run.live);
			const error = run.failed[0]?.error ?? "no failed turn";
			expect(error).toContain("rate_limit_error");
			expect(run.retryNotices).toEqual([unfound(detail, error, "recovered") + nextMark(error)]);
			// The user was told: the answer's handling goes on, and its usage report runs once per reply.
			expect(run.publication).toBe("resolved");
			expect([...run.observed].sort()).toEqual([...run.replies].sort());
		},
		30_000,
	);

	it("saves the outcome when only the read of the branch end is refused, and says what it read (control)", async () => {
		const run = await answeredRun("end");
		expect(run.refusedAt).toEqual(["branch end"]);
		expect(run.idle).toBe("settled");
		expect(run.publication).toBe("resolved");
		expect(run.failed).toEqual([expect.objectContaining({ outcome: "recovered", continued: true })]);
		expect(run.rebuilt).toEqual(run.live);
		expect(run.retryNotices).toEqual([
			`The retry ended, but the session could not read the end of its saved conversation (${END_DENIED}).`,
		]);
	}, 30_000);

	it("names the failed turn and its lost outcome when the resume record no longer holds, in one warning", async () => {
		const run = await answeredRun("real");
		expect(run.refusedAt).toContain("branch end");
		expect(run.refusedAt).toContain("from cut (outcome)");
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.ends).toEqual([true]);
		expect(run.failed).toEqual([expect.objectContaining({ outcome: "none", continued: false })]);
		expect(run.live).toContain(PARTIAL);
		expect(run.rebuilt).not.toContain(PARTIAL);
		const error = run.failed[0]?.error ?? "no failed turn";
		expect(run.retryNotices).toEqual([
			`The retry ended, but the session could not read the end of its saved conversation, or find its failed turns there (${RECORD_CHANGED}). So it did not save that the failed turn (${error}) was recovered. A reloaded session does not show that outcome.${nextMark(error)}`,
			// The run's end cannot mark it either: it names the turn.
			`The run ended, but the session could not save that the answer continued from the failed turn (${error}) (${RECORD_CHANGED}). It tries again at its next mark, so a session reloaded before then does not show it.`,
		]);
		expect(run.publication).toBe("resolved");
		expect([...run.observed].sort()).toEqual([...run.replies].sort());
	}, 30_000);

	it.each([
		{ hideAtMark: false, refuseMarkWrite: false },
		{ hideAtMark: true, refuseMarkWrite: false },
		{ hideAtMark: false, refuseMarkWrite: true },
	])(
		"after the end left its kept turn to the next mark, the run's end saves it or names it (hide $hideAtMark, refuse write $refuseMarkWrite)",
		async ({ hideAtMark, refuseMarkWrite }) => {
			const run = await answeredRun("history", { hideAtMark, refuseMarkWrite });
			expect(run.refusedAt).toEqual(["older history (outcome)"]);
			expect(run.prompt).toBe("settled");
			expect(run.idle).toBe("settled");
			expect(run.publication).toBe("resolved");
			expect(run.live).toContain(PARTIAL);
			expect(run.hiddenAtMark > 0).toBe(hideAtMark);
			expect(run.refusedMarkWrites).toBe(refuseMarkWrite ? 1 : 0);
			const error = run.failed[0]?.error ?? "no failed turn";
			const deferred = unfound(HISTORY_DENIED, error, "recovered") + nextMark(error);
			if (!hideAtMark && !refuseMarkWrite) {
				// The target is in the branch the run's end reads: it saves `continued`, and a reload keeps the reply.
				expect(run.failed).toEqual([expect.objectContaining({ outcome: "none", continued: true })]);
				expect(run.rebuilt).toEqual(run.live);
				expect(run.retryNotices).toEqual([deferred]);
				return;
			}
			// No `continued` was saved: a reload leaves out the partial reply the live context keeps, and the run's end
			// says so.
			expect(run.failed).toEqual([expect.objectContaining({ outcome: "none", continued: false })]);
			expect(run.rebuilt).not.toContain(PARTIAL);
			expect(run.retryNotices).toEqual([
				deferred,
				hideAtMark
					? `The run ended, but the session could not find the failed turn (${error}) in its saved conversation. So it did not save that the answer continued from it, and a reloaded session leaves it out.`
					: `The run ended, but the session may not have saved that the answer continued from the failed turn (${error}) (${MARK_WRITE_DENIED}). It tries again at its next mark, so a session reloaded before then may not show it.`,
			]);
		},
		30_000,
	);

	it("exits 0 in text mode when the outcome is saved, with no warning (control)", async () => {
		const run = await answeredRun("none", { text: true });
		expect(run.exitCode).toBe(0);
		expect(run.stderr).not.toContain("Warning:");
		expect(run.failed).toEqual([expect.objectContaining({ outcome: "recovered" })]);
	}, 30_000);

	it("prints the lost outcome on stderr in text mode and exits 1", async () => {
		const run = await answeredRun("history", { text: true });
		expect(run.refusedAt).toEqual(["older history (outcome)"]);
		expect(run.failed).toEqual([expect.objectContaining({ outcome: "none" })]);
		const error = run.failed[0]?.error ?? "no failed turn";
		// Text mode keeps no partial reply to continue from (see the next rows): only `recovered` is lost.
		const warning = unfound(HISTORY_DENIED, error, "recovered");
		expect(run.retryNotices).toEqual([warning]);
		expect(run.stderr).toContain(`Warning: ${warning}\n`);
		expect(run.exitCode).toBe(1);
	}, 30_000);

	it("exits 0 in text mode when a read failed but nothing went unsaved (control)", async () => {
		const run = await answeredRun("end", { text: true });
		expect(run.refusedAt).toEqual(["branch end"]);
		expect(run.failed).toEqual([expect.objectContaining({ outcome: "recovered" })]);
		expect(run.stderr).toContain(`could not read the end of its saved conversation (${END_DENIED}).`);
		expect(run.exitCode).toBe(0);
	}, 30_000);

	// In text mode the reply's text is buffered, not shown: the rate limit after it is an ordinary retryable failure,
	// the retry sends the request again without it, and nothing continues from it. So `continued` is absent on purpose,
	// and the context a reload rebuilds is the live one in both modes.
	it.each([
		{ text: false, partial: true },
		{ text: true, partial: false },
	])(
		"rebuilds after a reload the context the retry answered from (text: $text)",
		async ({ text, partial }) => {
			const run = await answeredRun("none", { text });
			expect(run.failed).toEqual([expect.objectContaining({ outcome: "recovered", continued: partial })]);
			expect(run.retriedRequest?.includes(PARTIAL)).toBe(partial);
			expect(run.live.includes(PARTIAL)).toBe(partial);
			expect(run.rebuilt).toEqual(run.live);
		},
		30_000,
	);

	/**
	 * `omp -p` in text mode, every request failing with {@link OVERLOAD}: one retry, then the spent budget's close,
	 * which writes the failed turn and records `superseded` on the turn it retried. Inside the close's policy call:
	 * `view` refuses its read of the branch for that turn once; `real` reads the session from its newest compaction on
	 * and refuses every reducer read after the close's own read of the branch end, and every read from the cut.
	 */
	async function printSpent(fault: "none" | "view" | "real") {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, opts) => mock.stream(model, context, opts),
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
		const refusedAt: string[] = [];
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (closing && fault === "real" ? false : isLoaded()));
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (!closing || fault !== "real") return read(...args);
			if (snapshotRead) {
				refusedAt.push("reducer");
				throw new Error(RECORD_CHANGED);
			}
			if (args[0] === lastMessageReducer) snapshotRead = true;
			return read(...args);
		});
		const cut = manager.getBranchFromCut.bind(manager);
		vi.spyOn(manager, "getBranchFromCut").mockImplementation(((...args: unknown[]) => {
			if (closing && fault === "real" && snapshotRead) {
				refusedAt.push(`from cut${outcomeRead() ? " (outcome)" : ""}`);
				throw new Error(RECORD_CHANGED);
			}
			return (cut as (...a: unknown[]) => unknown)(...args);
		}) as never);
		const view = manager.getBranchView.bind(manager);
		vi.spyOn(manager, "getBranchView").mockImplementation(((...args: unknown[]) => {
			if (closing && fault === "view" && !refusedAt.includes("branch (outcome)") && outcomeRead()) {
				refusedAt.push("branch (outcome)");
				throw new Error(VIEW_DENIED);
			}
			return (view as (...a: unknown[]) => unknown)(...args);
		}) as never);
		const handle = TurnRecovery.prototype.handleRetryableError;
		vi.spyOn(TurnRecovery.prototype, "handleRetryableError").mockImplementation(
			async function (this: TurnRecovery, message, opts) {
				policyCalls++;
				if (policyCalls === 2) closing = true;
				try {
					return await handle.call(this, message, opts);
				} finally {
					closing = false;
				}
			},
		);
		const printed = await withStderr(() =>
			runPrintMode(session, { mode: "text", initialMessage: "Answer while the server is down" }),
		);
		return { exitCode: printed.value, stderr: printed.stderr, ends, notices, refusedAt, ...(await reopen(file)) };
	}

	it("records `superseded` on the retried turn when the spent budget's close reads it (control)", async () => {
		const run = await printSpent("none");
		expect(run.refusedAt).toEqual([]);
		expect(run.ends).toEqual([false]);
		expect(run.failed).toEqual([
			expect.objectContaining({ error: OVERLOAD, outcome: "superseded" }),
			expect.objectContaining({ error: SPENT, outcome: "none" }),
		]);
		expect(run.notices).toEqual([]);
	}, 30_000);

	it("names the retried turn's lost `superseded` in one warning when the close's read for it is refused", async () => {
		const run = await printSpent("view");
		expect(run.refusedAt).toEqual(["branch (outcome)"]);
		expect(run.ends).toEqual([false]);
		expect(run.failed).toEqual([
			expect.objectContaining({ error: OVERLOAD, outcome: "none" }),
			expect.objectContaining({ error: SPENT, outcome: "none" }),
		]);
		const warning = unfound(VIEW_DENIED, OVERLOAD, "superseded");
		// One notice: the route that closed the retry goes on to its terminal step, with no notice of its own.
		expect(run.notices).toEqual([{ source: "retry", message: warning }]);
		expect(run.stderr).toContain(`Warning: ${warning}\n`);
		expect(run.exitCode).toBe(1);
	}, 30_000);

	it("names the unsaved failed turn and the lost `superseded` in one warning when the resume record no longer holds", async () => {
		const run = await printSpent("real");
		expect(run.refusedAt).toContain("from cut (outcome)");
		expect(run.ends).toEqual([false]);
		expect(run.failed).toEqual([expect.objectContaining({ error: OVERLOAD, outcome: "none" })]);
		const warning = `The retry ended, but the session could not read the end of its saved conversation, or find its failed turns there (${RECORD_CHANGED}). So it did not save the failed turn (${SPENT}) or that the failed turn (${OVERLOAD}) was superseded. A reloaded session does not show that outcome.`;
		expect(run.notices).toEqual([{ source: "retry", message: warning }]);
		expect(run.stderr).toContain(`Warning: ${warning}\n`);
		expect(run.exitCode).toBe(1);
	}, 30_000);

	/**
	 * A reply whose stream is cut after its text, continued outside any retry: the continuation's answer marks the
	 * kept reply `continued`. With `refuse`, the read of the branch for that mark is refused once.
	 */
	async function cutStreamRun(refuse: boolean) {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const session: AgentSession = await sessions.startSession(manager);
		const notices: { source: string | undefined; message: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
		});
		const refusedAt: string[] = [];
		const view = manager.getBranchView.bind(manager);
		vi.spyOn(manager, "getBranchView").mockImplementation(((...args: unknown[]) => {
			if (refuse && refusedAt.length === 0 && onStack("#continuedStamps") && onStack("storedBranchFor")) {
				refusedAt.push("branch (continued)");
				throw new Error(VIEW_DENIED);
			}
			return (view as (...a: unknown[]) => unknown)(...args);
		}) as never);
		const prompt = await inFiveSeconds(session.prompt("Answer in two parts"));
		const idle = await inFiveSeconds(session.waitForIdle());
		return {
			prompt,
			idle,
			requests: sessions.requests,
			refusedAt,
			retryNotices: notices.filter(notice => notice.source === "retry").map(notice => notice.message),
			live: modelConversation(session.agent.state.messages),
			...(await reopen(file)),
		};
	}

	it("marks the turn a cut stream's continuation continued from (control)", async () => {
		const run = await cutStreamRun(false);
		expect(run.requests).toBe(2);
		expect(run.refusedAt).toEqual([]);
		expect(run.failed).toEqual([expect.objectContaining({ continued: true })]);
		expect(run.rebuilt).toEqual(run.live);
		expect(run.retryNotices).toEqual([]);
	}, 30_000);

	it("names the turn a cut stream's continuation continued from when that mark cannot be saved", async () => {
		const run = await cutStreamRun(true);
		expect(run.requests).toBe(2);
		expect(run.refusedAt).toEqual(["branch (continued)"]);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.failed).toEqual([expect.objectContaining({ continued: false })]);
		expect(run.live).toContain(PARTIAL);
		expect(run.rebuilt).not.toContain(PARTIAL);
		const error = run.failed[0]?.error ?? "no failed turn";
		expect(run.retryNotices).toEqual([
			`The answer continued from the failed turn (${error}), but the session could not save that (${VIEW_DENIED}). So a reloaded session does not show it.`,
		]);
	}, 30_000);
});
