/**
 * Contract (issue #11493): a latched store failure reaches a headless consumer —
 * print mode reports it on stderr and returns a nonzero code, RPC mode emits a
 * `notice` — instead of escaping as a raw fatal dump or going unreported.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isRecord, sanitizeText, TempDir } from "@oh-my-pi/pi-utils";
import { TRUNCATE_LENGTHS, truncateToWidth } from "@oh-my-pi/pi-tui/render/render-utils";
import { visibleWidth } from "@oh-my-pi/pi-tui/utils";
import { disposeSessionQuietly } from "../../src/main";
import { Settings } from "../../src/config/settings";
import { runPrintMode } from "../../src/modes/print-mode";
import { formatPersistenceFailure } from "../../src/modes/persistence-failure";
import { registerRpcPersistenceSurface } from "../../src/modes/rpc/rpc-mode";
import type { AgentSession } from "../../src/session/agent-session";
import {
	type AtomicEntryBatchState,
	LeftTranscriptWriteError,
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "../../src/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	SessionWriteConflictError,
	SessionWriteOutcomeUnknownError,
} from "../../src/session/session-storage";
import { openLeaseDb, STILL } from "../session/sql-session-lease-fixture";

// A session path as long as a real one: the session directory names the working directory. The notice cuts the
// store's message at 110 columns, and a path this long fills that line.
const TYPICAL_SESSION_PATH =
	"/home/user/.omp/agent/sessions/--home-user-src-project--/2026-12-28T12-00-00-000Z_0194d6a2-7c1e-7d3a-9f00-1234567890ab.jsonl";

const tempDirs: TempDir[] = [];

function makeSessionManager(): SessionManager {
	const dir = TempDir.createSync("@pi-persistence-surface-");
	tempDirs.push(dir);
	const manager = SessionManager.create(dir.path(), `${dir.path()}/sessions`);
	return manager;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		stopReason: "stop",
		timestamp: 1,
	} as unknown as AssistantMessage;
}

function failWrites(): () => void {
	const spy = spyOn(fs, "writeSync").mockImplementation(() => {
		throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
	});
	return () => spy.mockRestore();
}

function captureStderr(): { written: () => string; restore: () => void } {
	const chunks: string[] = [];
	const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
		chunks.push(String(chunk));
		return true;
	}) as never);
	return { written: () => chunks.join(""), restore: () => spy.mockRestore() };
}

// The words a failed batch's notice starts with, and the words that say what became of it: each before the store's
// message, which alone is cut to one line.
const BATCH_NOT_KEPT = "Session persistence failed: a batch of session entries was not kept.";
const REMOVED_FROM_MEMORY = "It was removed from memory, and no write retries it.";
const REPAIR_FAILED = "Authoritative repair failed: the session store may not match memory.";
const OUTCOME_UNKNOWN =
	"The outcome of its write is unknown: it may or may not have reached the session store, and the next write removes it from there.";

/**
 * Run an atomic batch on `manager` while `fail` makes its store's writes fail, and give the RPC notice frames: the
 * ones a surface wired before the batch got, and the one a surface wired after it got (the failure flush() and close()
 * report, when one is latched).
 */
async function failedBatchNotices(
	manager: SessionManager,
	fail: (storage: SessionStorage) => { mockRestore(): void },
): Promise<{ failure: unknown; live: string[]; late: string[] }> {
	const live: string[] = [];
	const late: string[] = [];
	const message = (frame: object): string => String(isRecord(frame) ? frame.message : frame);
	const stderr = captureStderr();
	const writes = fail(manager.getStorage());
	let failure: unknown;
	try {
		registerRpcPersistenceSurface({ sessionManager: manager }, frame => live.push(message(frame)));
		failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("failed-batch", {}))
			.catch((error: unknown) => error);
		registerRpcPersistenceSurface({ sessionManager: manager }, frame => late.push(message(frame)));
	} finally {
		writes.mockRestore();
		stderr.restore();
	}
	return { failure, live, late };
}

/**
 * AgentSession.dispose() caches its first call, so a second await rethrows the
 * identical rejection instead of re-running teardown (agent-session.ts
 * `#disposeCall`).
 */
function memoizingDispose(manager: SessionManager): () => Promise<void> {
	let call: Promise<void> | undefined;
	return () => {
		call ??= manager.close();
		return call;
	};
}

function assistantSession(manager: SessionManager, dispose: () => Promise<void>): AgentSession {
	return {
		extensionRunner: undefined,
		subscribe: () => {},
		settings: Settings.isolated(),
		sessionManager: manager,
		getLastAssistantMessage: () => assistant(""),
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		disableStopTimeTodoReminders: () => {},
		setTextOutputCommitted: () => {},
		waitForAdvisorCatchup: async () => true,
		dispose,
	} as unknown as AgentSession;
}

describe("headless persistence-failure surface", () => {
	it("reports the store failure on stderr and returns a nonzero code from print mode", async () => {
		const manager = makeSessionManager();
		// No session file exists until an assistant message does, so the appends
		// below would never reach a writer without this.
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));

		const restoreWrites = failWrites();
		const stderr = captureStderr();

		const session = {
			extensionRunner: undefined,
			subscribe: () => {},
			settings: Settings.isolated(),
			sessionManager: manager,
			getLastAssistantMessage: () => assistant(""),
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			prompt: async () => {
				manager.appendMessage({ role: "user", content: "boom-user", timestamp: Date.now() } as never);
			},
			dispose: async () => {
				await manager.close();
			},
		} as unknown as AgentSession;

		let exitCode = -1;
		try {
			exitCode = await runPrintMode(session, { mode: "text", initialMessage: "hello" });
		} finally {
			restoreWrites();
			stderr.restore();
		}

		const line = stderr.written();
		expect(line).toContain("Session persistence failed: ");
		expect(line).toContain("ENOSPC");
		expect(line).not.toContain("\u001b");
		expect(exitCode).toBe(1);
		// Storage accepts writes again, so the next flush appends the entry the
		// failed write missed instead of staying latched.
		expect(() => manager.flushSync()).not.toThrow();
		expect(fs.readFileSync(manager.getSessionFile() as string, "utf8")).toContain("boom-user");
	});

	it("exits through the durability path when the latched failure is itself an AggregateError", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));

		const restoreWrites = failWrites();
		const stderr = captureStderr();
		// The commonest shutdown shape: the store is still refusing at teardown, so the write the disposal had
		// to finish and the writer's own close fail with the SAME latched object — and that object is a
		// SessionPersistenceIndeterminateError, which extends AggregateError. The rejection therefore both IS
		// the failure the exit path is looking for and is an aggregate. This row asks nothing of the helper
		// those paths use: it drives the shutdown and reads the exit code and what reached stderr, so a helper
		// that is wrong in the same way for every caller cannot make it pass.
		const latched = new SessionPersistenceIndeterminateError(
			Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
			[new Error("authoritative repair also failed")],
		);
		spyOn(manager, "getPersistenceFailure").mockReturnValue(latched);

		const session = {
			extensionRunner: undefined,
			subscribe: () => {},
			settings: Settings.isolated(),
			sessionManager: manager,
			getLastAssistantMessage: () => assistant(""),
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			// A real write failure while print mode is subscribed, so the failure is live at teardown rather
			// than only stubbed: this is what makes the durability branch the one a clean exit must take.
			prompt: async () => {
				manager.appendMessage({ role: "user", content: "boom-user", timestamp: Date.now() } as never);
			},
			dispose: async () => {
				throw latched;
			},
		} as unknown as AgentSession;

		let exitCode = -1;
		let escaped: unknown;
		try {
			exitCode = await runPrintMode(session, { mode: "text", initialMessage: "hello" }).catch((error: unknown) => {
				escaped = error;
				return -1;
			});
		} finally {
			restoreWrites();
			stderr.restore();
		}

		const written = stderr.written();
		expect({
			escaped: escaped === undefined,
			exitCode,
			durability: written.includes("Session persistence is still failing at shutdown: "),
		}).toEqual({ escaped: true, exitCode: 1, durability: true });
	});

	it("reports a recovered write failure as retryable instead of claiming lost durability", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));

		const restoreWritesOnce = failWrites();
		let restored = false;
		const restoreWrites = (): void => {
			if (restored) return;
			restored = true;
			restoreWritesOnce();
		};
		const stderr = captureStderr();

		const session = {
			extensionRunner: undefined,
			subscribe: () => {},
			settings: Settings.isolated(),
			sessionManager: manager,
			getLastAssistantMessage: () => assistant(""),
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			prompt: async () => {
				// The store rejects this entry and keeps it in memory...
				manager.appendMessage({ role: "user", content: "boom-user", timestamp: Date.now() } as never);
				// ...then accepts the next write, so the retry rewrites the whole
				// transcript — both entries — and clears the store's failure latch.
				restoreWrites();
				manager.appendMessage({ role: "user", content: "recovered-user", timestamp: Date.now() } as never);
			},
			dispose: async () => {
				await manager.close();
			},
		} as unknown as AgentSession;

		let exitCode = -1;
		try {
			exitCode = await runPrintMode(session, { mode: "text", initialMessage: "hello" });
		} finally {
			stderr.restore();
			restoreWrites();
		}

		const reported = stderr
			.written()
			.split("\n")
			.filter(line => line.includes("Session persistence failed: "));
		expect(reported).toHaveLength(1);
		expect(reported[0]).toContain("Writes are retried");
		// The transcript did become durable, so nothing may claim otherwise.
		expect(stderr.written()).not.toContain("not durable");
		expect(exitCode).toBe(0);

		const transcript = fs.readFileSync(manager.getSessionFile() as string, "utf8");
		expect(transcript).toContain("boom-user");
		expect(transcript).toContain("recovered-user");
	});

	it("prints a session move as a home-relative warning without failing the run", async () => {
		const dir = TempDir.createSync("@pi-persistence-surface-");
		tempDirs.push(dir);
		const creator = SessionManager.create(dir.path(), dir.path());
		await creator.ensureOnDisk();
		const original = creator.getSessionFile() as string;
		const originalId = creator.getSessionId();
		await creator.close();

		// Another live omp process wrote this session first and still has it open.
		const storage = new FileSessionStorage();
		const claim = storage.claimSession.bind(storage);
		spyOn(storage, "claimSession").mockImplementation((sessionId, sessionPath) =>
			sessionId === originalId ? null : claim(sessionId, sessionPath),
		);
		const manager = await SessionManager.open(original, dir.path(), storage, { suppressBreadcrumb: true });
		const session = {
			...assistantSession(manager, () => manager.close()),
			prompt: async () => {
				manager.appendMessage({ role: "user", content: "moved-user", timestamp: Date.now() } as never);
			},
		} as unknown as AgentSession;

		const home = spyOn(os, "homedir").mockReturnValue(dir.path());
		const stderr = captureStderr();
		let exitCode = -1;
		try {
			exitCode = await runPrintMode(session, { mode: "text", initialMessage: "hello" });
		} finally {
			stderr.restore();
			home.mockRestore();
		}

		const moved = manager.getSessionFile() as string;
		expect(moved).not.toBe(original);
		const warning = stderr
			.written()
			.split("\n")
			.find(line => line.startsWith("Warning: "));
		expect(warning).toContain(`~/${path.basename(original)}`);
		expect(warning).toContain(`~/${path.basename(moved)}`);
		expect(warning).not.toContain(dir.path());
		expect(stderr.written()).not.toContain("Session persistence failed");
		expect(exitCode).toBe(0);
	});

	it("does not misattribute a later non-persistence dispose rejection", async () => {
		const persistenceError = new Error("temporary persistence failure");
		const unrelatedDisposeError = new Error("unrelated dispose failure");
		let notifyPersistenceError: ((error: Error) => void) | undefined;
		const stderr = captureStderr();
		const session = {
			extensionRunner: undefined,
			subscribe: () => {},
			settings: Settings.isolated(),
			sessionManager: {
				onPersistenceError: (callback: (error: Error) => void) => {
					notifyPersistenceError = callback;
					return () => {};
				},
				onPersistenceNotice: () => () => {},
				getPersistenceFailure: () => persistenceError,
			},
			getLastAssistantMessage: () => assistant(""),
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			prompt: async () => {
				notifyPersistenceError?.(persistenceError);
			},
			dispose: async () => {
				throw unrelatedDisposeError;
			},
		} as unknown as AgentSession;

		try {
			await expect(runPrintMode(session, { mode: "text", initialMessage: "hello" })).rejects.toBe(
				unrelatedDisposeError,
			);
		} finally {
			stderr.restore();
		}
	});

	it("keeps running, and keeps writing later diagnostics, when stderr throws", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));

		const restoreWrites = failWrites();
		// A broken stderr pipe (EPIPE) on every persistence diagnostic.
		const attempted: string[] = [];
		const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			const text = String(chunk);
			if (!text.includes("Session persistence")) return true;
			attempted.push(text);
			throw Object.assign(new Error("EPIPE: broken pipe"), { code: "EPIPE" });
		}) as never);

		const session = {
			extensionRunner: undefined,
			subscribe: () => {},
			settings: Settings.isolated(),
			sessionManager: manager,
			getLastAssistantMessage: () => assistant(""),
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			prompt: async () => {
				manager.appendMessage({ role: "user", content: "boom-user", timestamp: Date.now() } as never);
			},
			dispose: async () => {
				await manager.close();
			},
		} as unknown as AgentSession;

		let exitCode = -1;
		try {
			exitCode = await runPrintMode(session, { mode: "text", initialMessage: "hello" });
		} finally {
			stderr.mockRestore();
			restoreWrites();
		}

		// The first-failure line and the teardown claim both reached the writer:
		// one undeliverable diagnostic must not swallow the other.
		expect(attempted).toHaveLength(2);
		expect(exitCode).toBe(1);
	});

	it("writes the notice frame through the mode output with no session listener in play", () => {
		const manager = makeSessionManager();
		manager.appendMessage(assistant("seed"));

		// Only the store observer is wired: dispose clears the session's event
		// listeners before it closes the store, so a failure latched during that
		// close would have no subscriber left to forward a `notice` event.
		const frames: unknown[] = [];
		const stderr = captureStderr();
		const restoreWrites = failWrites();
		registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
			frames.push(frame);
		});

		try {
			manager.appendMessage({ role: "user", content: "boom-user", timestamp: Date.now() } as never);
		} finally {
			restoreWrites();
			stderr.restore();
		}

		expect(frames).toHaveLength(1);
		const frame = frames[0];
		if (!isRecord(frame)) throw new Error(`expected a notice frame object, received ${String(frame)}`);
		expect(frame.type).toBe("notice");
		expect(frame.level).toBe("error");
		expect(frame.source).toBe("session-persistence");
		expect(String(frame.message)).toContain("Session persistence failed: ");
		expect(String(frame.message)).toContain("ENOSPC");
		expect(String(frame.message)).not.toContain("\n");
		expect(stderr.written()).toContain("ENOSPC");
	});

	it("collapses a multi-line, control-laden message into one clean line", () => {
		const formatted = formatPersistenceFailure("ENOSPC:\tdisk full\n\u001b[31mretry later\u001b[0m");
		expect(formatted).toContain("Session persistence failed: ENOSPC:");
		expect(formatted).not.toContain("\t");
		expect(formatted).not.toContain("\n");
		expect(formatted).not.toContain("\u001b");
	});

	it("says what a left transcript lacks and promises no retry, in the RPC frame and the print line", () => {
		const manager = makeSessionManager();
		const frames: unknown[] = [];
		const stderr = captureStderr();
		registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
			frames.push(frame);
		});
		const failure = new LeftTranscriptWriteError(
			"/sessions/a/left.jsonl",
			2,
			new Error("EACCES:\tpermission denied"),
		);
		try {
			manager.reportPersistenceError(failure);
		} finally {
			stderr.restore();
		}
		const printed = formatPersistenceFailure(failure);
		expect(frames).toHaveLength(1);
		const frame = frames[0];
		if (!isRecord(frame)) throw new Error(`expected a notice frame object, received ${String(frame)}`);
		expect(String(frame.message)).toBe(printed);
		expect(printed).toBe(
			"Session transcript /sessions/a/left.jsonl lacks 2 event(s) a session transition could not write there (EACCES:   permission denied). Nothing retries them; the current session keeps saving.",
		);
		expect(printed).not.toContain("retried");
		expect(printed).not.toContain("in memory");
		// Reported, not latched: an RPC exit decision counts only the current transcript's failures.
		expect(manager.getPersistenceFailure()).toBeUndefined();
	});

	// If this regresses, a headless client reads that a batch whose write outcome is unknown stays in memory and is
	// retried, while the manager rolled it back out of memory and its next write removes it from the store if it landed;
	// or the cut of the store's long message drops the words that say the outcome is unknown.
	it("says a batch whose write outcome is unknown was not kept, in RPC frames and the print line", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const { failure, live, late } = await failedBatchNotices(manager, storage =>
			spyOn(storage, "writeLinesAtomic").mockRejectedValue(lost),
		);

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		// The live frame gives the store's error, the late one the failure flush() and close() report over it.
		expect(late).toEqual(live);
		expect(live).toHaveLength(1);
		const printed = live[0] ?? "";
		expect(printed).toStartWith(
			`${BATCH_NOT_KEPT} ${OUTCOME_UNKNOWN} The outcome of a write to the session store is unknown`,
		);
		// Only the store's message is cut, after the words that say what happened.
		expect(printed).toEndWith("…");
		expect(printed).not.toContain("Writes are retried");
		expect(printed).not.toContain("in memory");
		expect(printed).not.toContain("repair");
		await manager.recoverPersistenceFromCurrentState();
	});

	// If this regresses, a write outside a batch whose outcome is unknown loses its retry text, whose entries do stay
	// in memory, or the notice's cut of the store's message drops the words that say the outcome is unknown.
	it("keeps the retry text for a write outside a batch whose outcome is unknown", () => {
		const outside = formatPersistenceFailure(
			new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed")),
		);
		expect(outside).toStartWith(
			"Session persistence failed: The outcome of a write to the session store is unknown:",
		);
		expect(outside).toEndWith(
			"Writes are retried; unsaved entries stay in memory until the store accepts them again.",
		);
	});

	// If this regresses, a headless client reads that a batch the store refused stays in memory and is retried, while
	// the manager rolled it back out of memory and no write retries it.
	it("says a batch the store refused was not kept and is not retried, in the RPC frame and the print line", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const refusal = new Error("disk unplugged");
		const { failure, live, late } = await failedBatchNotices(manager, storage =>
			spyOn(storage, "writeLinesAtomic").mockRejectedValueOnce(refusal),
		);

		expect(failure).toBe(refusal);
		// What the notice says happened: the batch is in neither memory nor the store, and the repair after it worked.
		expect(JSON.stringify(manager.getEntries())).not.toContain("failed-batch");
		expect(fs.readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain("failed-batch");
		expect(manager.getPersistenceFailure()).toBeUndefined();
		expect(live).toEqual([`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged`]);
		expect(late).toEqual([]);
	});

	// If this regresses, the cut of a long store message drops the words that say a refused batch left memory and is
	// not retried.
	it("says a batch the store refused with a long message was not kept, before the cut of that message", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const refusal = new Error(`EACCES: permission denied, open '${TYPICAL_SESSION_PATH}'`);
		const { failure, live } = await failedBatchNotices(manager, storage =>
			spyOn(storage, "writeLinesAtomic").mockRejectedValueOnce(refusal),
		);

		expect(failure).toBe(refusal);
		expect(live).toHaveLength(1);
		const printed = live[0] ?? "";
		expect(printed).toStartWith(
			`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} EACCES: permission denied, open '/home/user/`,
		);
		expect(printed).toEndWith("…");
	});

	// If this regresses, a batch whose repair ran and failed reads as kept in memory and retried, or as a batch no
	// repair was attempted for, or the cut of the store's message drops the words that say the repair failed.
	it.each([
		["an ordinary", "Connection terminated unexpectedly while the session store committed the write"],
		[
			"a long",
			`Connection terminated unexpectedly while the session store committed the write to ${TYPICAL_SESSION_PATH}`,
		],
	])(
		"says a batch whose repair failed was not kept, and that the repair failed (%s store message)",
		async (_, lost) => {
			const manager = makeSessionManager();
			await manager.ensureOnDisk();
			manager.appendMessage(assistant("seed"));
			await manager.flush();
			const { failure, live, late } = await failedBatchNotices(manager, storage => {
				const publish = storage.writeLinesAtomic?.bind(storage);
				// The batch lands but its answer is lost; the repair that follows fails before it writes anything.
				return spyOn(storage, "writeLinesAtomic")
					.mockImplementationOnce(async (file, lines, options) => {
						await publish?.(file, lines, options);
						throw new Error(lost);
					})
					.mockRejectedValueOnce(new Error("disk unplugged"));
			});

			expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
			expect((failure as SessionPersistenceIndeterminateError).repairAttempted).toBe(true);
			expect((failure as Error).message).toBe(
				`Session persistence is indeterminate after "${lost}" and authoritative repair failed.`,
			);
			expect(JSON.stringify(manager.getEntries())).not.toContain("failed-batch");
			// Observers first hear the batch's write fail, before the repair; a later surface gets the repair's failure.
			const detail = truncateToWidth(lost, TRUNCATE_LENGTHS.LINE);
			expect({ live, late }).toEqual({
				live: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} ${detail}`],
				late: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} ${REPAIR_FAILED} ${detail}`],
			});
			await manager.recoverPersistenceFromCurrentState();
		},
	);

	// If this regresses, a store that gives back one error object for two writes makes the failure of a later batch's
	// opening write read as a batch that was not kept, live and for a late surface, while that write's entries stay
	// in memory and the next write sends them: what the notice says comes from the batch's record, not from the error.
	it.each([
		["each write with its own error object", false],
		["both writes with one error object", true],
	])("keeps the retry text for a batch's opening write after another batch failed (%s)", async (_, shared) => {
		const failed = makeSessionManager();
		const opening = makeSessionManager();
		const cause = new Error("connection closed during COMMIT");
		const batchError = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, cause);
		const openingError = shared ? batchError : new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, cause);
		const failedNotices: string[] = [];
		const openingNotices: string[] = [];
		failed.onPersistenceError((error, batch) => failedNotices.push(formatPersistenceFailure(error, batch)));
		opening.onPersistenceError((error, batch) => openingNotices.push(formatPersistenceFailure(error, batch)));
		try {
			await failed.ensureOnDisk();
			failed.appendMessage(assistant("seed"));
			await failed.flush();
			const failBatch = spyOn(failed.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(batchError);
			let batchFailure: unknown;
			try {
				batchFailure = await failed
					.appendEntriesAtomically(() => failed.appendCustomEntry("drop-me", {}))
					.catch((error: unknown) => error);
			} finally {
				failBatch.mockRestore();
			}
			expect(batchFailure).toBeInstanceOf(SessionPersistenceIndeterminateError);
			expect(JSON.stringify(failed.getEntries())).not.toContain("drop-me");
			expect(failedNotices).toHaveLength(1);
			expect(failedNotices[0]).toStartWith(`${BATCH_NOT_KEPT} ${OUTCOME_UNKNOWN}`);
			await failed.recoverPersistenceFromCurrentState();

			// No session file exists yet, so the batch's opening writes this entry: the session's first write.
			opening.appendMessage({ role: "user", content: "persist-me-next-time", timestamp: 1 } as never);
			const failOpening = spyOn(opening.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(openingError);
			let openingFailure: unknown;
			try {
				openingFailure = await opening
					.appendEntriesAtomically(() => opening.appendCustomEntry("never-staged", {}))
					.catch((error: unknown) => error);
			} finally {
				failOpening.mockRestore();
			}
			// A surface wired after the failure hears the failure flush() and close() report.
			opening.onPersistenceError((error, batch) => openingNotices.push(formatPersistenceFailure(error, batch)));
			expect(openingFailure).toBeInstanceOf(SessionPersistenceIndeterminateError);
			expect((openingFailure as SessionPersistenceIndeterminateError).operationError).toBe(openingError);
			expect(JSON.stringify(opening.getEntries())).toContain("persist-me-next-time");
			expect(openingNotices).toHaveLength(2);
			for (const notice of openingNotices) {
				expect(notice).toEndWith(
					"Writes are retried; unsaved entries stay in memory until the store accepts them again.",
				);
				expect(notice).not.toContain("not kept");
			}
			await opening.recoverPersistenceFromCurrentState();
			expect(fs.readFileSync(opening.getSessionFile() as string, "utf8")).toContain("persist-me-next-time");
		} finally {
			await failed.close().catch(() => undefined);
			await opening.close().catch(() => undefined);
		}
	});

	// If this regresses, the failure of a batch's opening write (the session's first write, before the batch takes any
	// entry) reads as a batch that was not kept, while the session's entries stay in memory and the next write sends
	// them, as the retry text says.
	it("keeps the retry text when a batch's opening write has an unknown outcome, live and for a late surface", async () => {
		const manager = makeSessionManager();
		// No session file exists yet, so the batch's opening writes this entry: the session's first write.
		manager.appendMessage({ role: "user", content: "kept in memory", timestamp: 1 } as never);
		const frames: unknown[] = [];
		const stderr = captureStderr();
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const opening = spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(lost);
		let failure: unknown;
		try {
			registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
				frames.push(frame);
			});
			failure = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("never-staged", {}))
				.catch((error: unknown) => error);
			// A surface wired after the failure hears the failure flush() and close() report.
			registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
				frames.push(frame);
			});
		} finally {
			opening.mockRestore();
			stderr.restore();
		}

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		const indeterminate = failure as SessionPersistenceIndeterminateError;
		expect(indeterminate.operationError).toBe(lost);
		expect(indeterminate.repairAttempted).toBe(false);
		// What the retry text says: the batch never staged an entry, and the session's entry stays in memory.
		expect(JSON.stringify(manager.getEntries())).toContain("kept in memory");
		expect(JSON.stringify(manager.getEntries())).not.toContain("never-staged");
		const live = formatPersistenceFailure(lost);
		const late = formatPersistenceFailure(indeterminate);
		expect(frames.map(frame => (isRecord(frame) ? frame.message : frame))).toEqual([live, late]);
		expect(live).toStartWith("Session persistence failed: The outcome of a write to the session store is unknown:");
		expect(late).toStartWith(
			"Session persistence failed: Session persistence is indeterminate: no repair was attempted after",
		);
		for (const notice of [live, late]) {
			expect(notice).toEndWith(
				"Writes are retried; unsaved entries stay in memory until the store accepts them again.",
			);
			expect(notice).not.toContain("not kept");
		}
		// The next write sends the entry.
		await manager.recoverPersistenceFromCurrentState();
		expect(manager.getPersistenceFailure()).toBeUndefined();
		expect(fs.readFileSync(manager.getSessionFile() as string, "utf8")).toContain("kept in memory");
	});

	it("reports a store failure latched before print mode subscribed, exactly once", async () => {
		const manager = makeSessionManager();
		// No session file exists until an assistant message does, so the appends
		// below would never reach a writer without this.
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));

		const restoreWrites = failWrites();
		// Latch the failure while nobody is subscribed: the observer wired below
		// never runs at latch time, so print mode can only recover it from the
		// manager itself.
		manager.appendMessage({ role: "user", content: "pre-latch", timestamp: Date.now() } as never);

		const stderr = captureStderr();
		const session = assistantSession(manager, memoizingDispose(manager));

		let exitCode = -1;
		try {
			exitCode = await runPrintMode(session, { mode: "text" });
		} finally {
			stderr.restore();
			restoreWrites();
		}

		const reported = stderr
			.written()
			.split("\n")
			.filter(line => line.includes("Session persistence failed: "));
		expect(reported).toHaveLength(1);
		expect(reported[0]).toContain("ENOSPC");
		expect(exitCode).toBe(1);
	});

	it("settles a memoized dispose rejection instead of rethrowing it into the fatal handler", async () => {
		let call: Promise<void> | undefined;
		const dispose = (): Promise<void> => {
			call ??= Promise.resolve().then(() => {
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
			});
			return call;
		};
		const session = { dispose } as unknown as AgentSession;

		// The hazard: runRootCommand disposed a second time after print mode, and
		// the cached rejection escaped through main()'s fatal handler.
		await expect(session.dispose()).rejects.toThrow("ENOSPC");
		await expect(disposeSessionQuietly(session)).resolves.toBeUndefined();
	});

	it("replays a store failure latched before the RPC surface subscribed", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));

		const restoreWrites = failWrites();
		manager.appendMessage({ role: "user", content: "pre-latch", timestamp: Date.now() } as never);

		const frames: unknown[] = [];
		const stderr = captureStderr();
		try {
			registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
				frames.push(frame);
			});
		} finally {
			stderr.restore();
			restoreWrites();
		}

		expect(frames).toHaveLength(1);
		const frame = frames[0];
		if (!isRecord(frame)) throw new Error(`expected a notice frame object, received ${String(frame)}`);
		expect(frame.type).toBe("notice");
		expect(frame.level).toBe("error");
		expect(frame.source).toBe("session-persistence");
		expect(String(frame.message)).toContain("Session persistence failed: ");
		expect(String(frame.message)).toContain("ENOSPC");
		expect(stderr.written()).toContain("ENOSPC");
	});
});

const RETRY_TEXT = "Writes are retried; unsaved entries stay in memory until the store accepts them again.";

/** A session on disk with one entry, and the notices its persistence-error observers get. */
async function seededNotices(manager: SessionManager = makeSessionManager()): Promise<{
	manager: SessionManager;
	notices: string[];
	records: (AtomicEntryBatchState | undefined)[];
}> {
	await manager.ensureOnDisk();
	manager.appendMessage(assistant("seed"));
	await manager.flush();
	const notices: string[] = [];
	const records: (AtomicEntryBatchState | undefined)[] = [];
	manager.onPersistenceError((error, batch) => {
		notices.push(formatPersistenceFailure(error, batch));
		records.push(batch ? { rolledBack: batch.rolledBack, outcomeUnknown: batch.outcomeUnknown } : undefined);
	});
	return { manager, notices, records };
}

/** The notices a surface wired now gets: the failure flush() and close() report, when one is latched. */
function lateNotices(manager: SessionManager): string[] {
	const late: string[] = [];
	manager.onPersistenceError((error, batch) => late.push(formatPersistenceFailure(error, batch)))();
	return late;
}

/**
 * Refuse the first whole-file write of `manager`'s store whose body holds `failMarker`, with `refusal`, before it
 * writes anything. A body that holds `holdMarker` and not `failMarker` waits for `gate` first.
 */
function refuseMarkedWrite(
	manager: SessionManager,
	options: { failMarker: string; refusal: Error; holdMarker?: string; gate?: Promise<void> },
): { calls: string[]; refused: () => number; reachedHold: Promise<void>; restore: () => void } {
	const storage = manager.getStorage();
	const publish = storage.writeLinesAtomic?.bind(storage);
	if (!publish) throw new Error("UNKNOWN: the store has no writeLinesAtomic");
	const calls: string[] = [];
	let refused = 0;
	const reachedHold = Promise.withResolvers<void>();
	const spy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, writeOptions) => {
		const body = Array.from(lines);
		const text = body.join("");
		const failing = text.includes(options.failMarker);
		const holding = options.holdMarker !== undefined && text.includes(options.holdMarker) && !failing;
		calls.push(failing ? "fail-marker" : holding ? "hold-marker" : "other");
		if (failing && refused === 0) {
			refused++;
			throw options.refusal;
		}
		if (holding) {
			reachedHold.resolve();
			await options.gate;
		}
		return publish(file, body, writeOptions);
	});
	return { calls, refused: () => refused, reachedHold: reachedHold.promise, restore: () => spy.mockRestore() };
}

function settledAs(result: PromiseSettledResult<unknown>): string {
	if (result.status === "fulfilled") return "resolved";
	return result.reason instanceof Error ? result.reason.name : String(result.reason);
}

describe("a batch's record goes with the batch's own writes alone", () => {
	// If this regresses, a full rewrite another caller starts while a batch is open takes the batch's record when it
	// fails: the batch commits, and every surface says it was not kept.
	it("keeps the retry text for a rewrite started inside an open batch that fails while the batch commits", async () => {
		const { manager, notices, records } = await seededNotices();
		const spy = refuseMarkedWrite(manager, { failMarker: "cache-key-inside", refusal: new Error("disk unplugged") });
		let rewrite: Promise<unknown> | undefined;
		let batch: PromiseSettledResult<unknown>;
		try {
			[batch] = await Promise.allSettled([
				manager.appendEntriesAtomically(() => {
					manager.appendCustomEntry("kept-inside", {});
					rewrite = manager.setTaskPromptCacheKey("cache-key-inside").catch((error: unknown) => error);
				}),
			]);
			await rewrite;
		} finally {
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error(`UNKNOWN: the rewrite never reached the store (${spy.calls})`);
		expect({
			batch: settledAs(batch),
			inMemory: JSON.stringify(manager.getEntries()).includes("kept-inside"),
			stored: fs.readFileSync(manager.getSessionFile() as string, "utf8").includes("kept-inside"),
			notices,
			records,
			late: lateNotices(manager),
		}).toEqual({
			batch: "resolved",
			inMemory: true,
			stored: true,
			notices: [`Session persistence failed: disk unplugged. ${RETRY_TEXT}`],
			records: [undefined],
			late: expect.not.arrayContaining([expect.stringContaining("not kept")]),
		});
	});

	// If this regresses, a full rewrite queued while the batch's own write is in flight, which fails after the batch
	// committed, takes the batch's record: every surface says a committed batch was not kept.
	it("keeps the retry text for a rewrite queued behind the batch's write that fails after the batch committed", async () => {
		const { manager, notices, records } = await seededNotices();
		const gate = Promise.withResolvers<void>();
		const spy = refuseMarkedWrite(manager, {
			failMarker: "cache-key-behind",
			refusal: new Error("disk unplugged"),
			holdMarker: "kept-behind",
			gate: gate.promise,
		});
		let batch: PromiseSettledResult<unknown>;
		try {
			const running = manager.appendEntriesAtomically(() => manager.appendCustomEntry("kept-behind", {}));
			const reached = await Promise.race([
				spy.reachedHold.then(() => true),
				running.then(
					() => false,
					() => false,
				),
			]);
			if (!reached) throw new Error(`UNKNOWN: the batch's write never reached the store (${spy.calls})`);
			const rewrite = manager.setTaskPromptCacheKey("cache-key-behind").catch((error: unknown) => error);
			gate.resolve();
			[batch] = await Promise.allSettled([running]);
			await rewrite;
		} finally {
			gate.resolve();
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error(`UNKNOWN: the queued rewrite never reached the store (${spy.calls})`);
		expect({
			batch: settledAs(batch),
			inMemory: JSON.stringify(manager.getEntries()).includes("kept-behind"),
			stored: fs.readFileSync(manager.getSessionFile() as string, "utf8").includes("kept-behind"),
			notices,
			records,
		}).toEqual({
			batch: "resolved",
			inMemory: true,
			stored: true,
			notices: [`Session persistence failed: disk unplugged. ${RETRY_TEXT}`],
			records: [undefined],
		});
	});

	// If this regresses, the queued recovery a batch's own write hands its write conflict to publishes the batch
	// without its record: the recovery's failure rolls the batch back, and observers read that it is retried.
	it("says a batch was not kept when the recovery its own write handed a conflict to fails (SQL storage)", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open({ lease: STILL });
		const dir = TempDir.createSync("@pi-persistence-recovery-");
		tempDirs.push(dir);
		const sessions = SessionManager.getDefaultSessionDir(dir.path(), undefined, storage);
		const { manager, notices, records } = await seededNotices(
			SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true }),
		);
		try {
			const publish = storage.writeLinesAtomic.bind(storage);
			const calls: string[] = [];
			// The batch's write is refused as another writer's change of the file, before it writes anything; the
			// recovery reads the file, finds this session's own records, and publishes the batch, which is refused too.
			const spy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				const body = Array.from(lines);
				const batchBody = body.join("").includes("recovered-batch");
				calls.push(batchBody ? "batch-body" : "other");
				if (batchBody && calls.filter(call => call === "batch-body").length === 1) {
					throw new SessionWriteConflictError(file, options?.expectedSize ?? 0, 1);
				}
				if (batchBody) throw new Error("disk unplugged");
				return publish(file, body, options);
			});
			let failure: unknown;
			try {
				failure = await manager
					.appendEntriesAtomically(() => manager.appendCustomEntry("recovered-batch", {}))
					.catch((error: unknown) => error);
			} finally {
				spy.mockRestore();
			}
			if (calls.filter(call => call === "batch-body").length < 2) {
				throw new Error(`UNKNOWN: the batch's write conflict reached no recovery publish (${calls})`);
			}
			expect({
				failure: failure instanceof Error ? failure.message : String(failure),
				inMemory: JSON.stringify(manager.getEntries()).includes("recovered-batch"),
				notices,
				records,
			}).toEqual({
				failure: "disk unplugged",
				inMemory: false,
				notices: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged`],
				records: [{ rolledBack: true, outcomeUnknown: false }],
			});
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	// A control of the rows above: the same refused rewrite with no batch open gives the retry text.
	it("control: a rewrite refused with no batch open keeps the retry text", async () => {
		const { manager, notices, records } = await seededNotices();
		const spy = refuseMarkedWrite(manager, { failMarker: "cache-key-alone", refusal: new Error("disk unplugged") });
		try {
			await manager.setTaskPromptCacheKey("cache-key-alone").catch(() => undefined);
		} finally {
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error("UNKNOWN: the rewrite never reached the store");
		expect({ notices, records }).toEqual({
			notices: [`Session persistence failed: disk unplugged. ${RETRY_TEXT}`],
			records: [undefined],
		});
	});

	// A control of the rows above: their check of the notices sees a batch's own refused write say "not kept".
	it("control: the batch's own refused write says the batch was not kept", async () => {
		const { manager, notices, records } = await seededNotices();
		const spy = refuseMarkedWrite(manager, { failMarker: "own-batch", refusal: new Error("disk unplugged") });
		let batch: PromiseSettledResult<unknown>;
		try {
			[batch] = await Promise.allSettled([
				manager.appendEntriesAtomically(() => manager.appendCustomEntry("own-batch", {})),
			]);
		} finally {
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error("UNKNOWN: the batch's write never reached the store");
		expect({
			batch: settledAs(batch),
			inMemory: JSON.stringify(manager.getEntries()).includes("own-batch"),
			notices,
			records,
		}).toEqual({
			batch: "Error",
			inMemory: false,
			notices: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged`],
			records: [{ rolledBack: true, outcomeUnknown: false }],
		});
	});

	// If this regresses, a later failure outside any batch that carries the same error object as a failed batch reads
	// as that batch, live or for a surface wired later.
	it("keeps the retry text for a later rewrite refused with the error object a failed batch had", async () => {
		const { manager, notices } = await seededNotices();
		const shared = new Error("disk unplugged (one object)");
		const first = refuseMarkedWrite(manager, { failMarker: "shared-batch", refusal: shared });
		try {
			await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("shared-batch", {}))
				.catch(() => undefined);
		} finally {
			first.restore();
		}
		if (first.refused() === 0) throw new Error("UNKNOWN: the batch's write never reached the store");
		expect(manager.getPersistenceFailure()).toBeUndefined();
		const second = refuseMarkedWrite(manager, { failMarker: "cache-key-shared", refusal: shared });
		try {
			await manager.setTaskPromptCacheKey("cache-key-shared").catch(() => undefined);
		} finally {
			second.restore();
		}
		if (second.refused() === 0) throw new Error("UNKNOWN: the later rewrite never reached the store");
		expect({ notices, late: lateNotices(manager) }).toEqual({
			notices: [
				`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged (one object)`,
				`Session persistence failed: disk unplugged (one object). ${RETRY_TEXT}`,
			],
			late: [`Session persistence failed: disk unplugged (one object). ${RETRY_TEXT}`],
		});
	});
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function graphemeEnds(text: string): Set<number> {
	const ends = new Set<number>([0]);
	for (const segment of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
		ends.add(segment.index + segment.segment.length);
	}
	return ends;
}

/** What is wrong with `detail`, the cut of `message`: a lone surrogate, a split grapheme, a width past the line, no "…". */
function cutProblems(message: string, detail: string): string[] {
	const problems: string[] = [];
	if (LONE_SURROGATE.test(detail)) problems.push("lone surrogate");
	if (!detail.endsWith("…")) problems.push("no ellipsis");
	const kept = detail.slice(0, -1);
	const clean = sanitizeText(message);
	if (!clean.startsWith(kept)) problems.push("not a prefix of the message");
	else if (!graphemeEnds(clean).has(kept.length)) problems.push(`split grapheme at ${kept.length}`);
	if (visibleWidth(detail) > TRUNCATE_LENGTHS.LINE) problems.push(`width ${visibleWidth(detail)}`);
	return problems;
}

describe("a batch notice's cut of a multi-byte store message", () => {
	// If this regresses, the cut of the store's message splits a character or a grapheme, runs past the line, or
	// takes the fixed words that say what became of the batch.
	it.each([
		["an emoji at the cut", `${"x".repeat(108)}${"😀".repeat(5)} tail`],
		["an emoji across the cut", `${"x".repeat(109)}${"😀".repeat(5)} tail`],
		["wide CJK characters", "字".repeat(80)],
		["a ZWJ family sequence", `${"x".repeat(105)}${"👨‍👩‍👧‍👦".repeat(4)} tail`],
		["combining accents", "e\u0301".repeat(140)],
		["flags", `${"x".repeat(106)}${"🇫🇷🇩🇪🇯🇵".repeat(2)} tail`],
	])("keeps the fixed words whole and cuts on a grapheme boundary (%s)", (_, message) => {
		for (const [record, words] of [
			[{ rolledBack: true, outcomeUnknown: false }, `${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} `],
			[{ rolledBack: true, outcomeUnknown: true }, `${BATCH_NOT_KEPT} ${OUTCOME_UNKNOWN} `],
		] as const) {
			const notice = formatPersistenceFailure(new Error(message), record);
			expect(notice.startsWith(words)).toBe(true);
			expect(cutProblems(message, notice.slice(words.length))).toEqual([]);
		}
	});

	// A control of the check above: it catches a cut by UTF-16 code units.
	it("control: the check catches a cut by code units", () => {
		const emoji = `${"x".repeat(109)}${"😀".repeat(5)} tail`;
		expect(cutProblems(emoji, `${emoji.slice(0, 110)}…`)).toContain("lone surrogate");
		const family = `${"x".repeat(105)}${"👨‍👩‍👧‍👦".repeat(4)} tail`;
		expect(cutProblems(family, `${family.slice(0, 108)}…`).join(" ")).toContain("split grapheme");
	});
});

describe("print shutdown with a latched failure", () => {
	// If this regresses, print tells the user that entries are lost when the store may hold them: a batch whose write
	// outcome is unknown can be on disk.
	const marker = "uncertain-commit-already-on-disk";
	const lateRetainedMarker = "retained-entry-already-on-disk";

	it("says the store holds an unknown state, not that entries are lost, when close() rethrows a batch's unknown outcome at shutdown", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const file = manager.getSessionFile();
		const storage = manager.getStorage();
		const write = storage.writeLinesAtomic?.bind(storage);
		if (!file || !write) throw new Error("UNKNOWN: no durable session to test");
		const injected = spyOn(storage, "writeLinesAtomic").mockImplementationOnce(async (path, lines, options) => {
			await write(path, lines, options);
			// This entry arrives after the batch body was serialized. Keep it in memory and model a write that
			// reached disk without updating the manager's durability record.
			const id = manager.appendCustomEntry(lateRetainedMarker, {});
			const entry = manager.getEntry(id);
			if (!entry) throw new Error("UNKNOWN: outside entry was not staged");
			fs.appendFileSync(path, `${JSON.stringify(entry)}\n`);
			throw new SessionWriteOutcomeUnknownError(path, new Error("the acknowledgement was lost"));
		});
		try {
			const error = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry(marker, {}))
				.catch((error: unknown) => error);
			expect(error).toBeInstanceOf(SessionPersistenceIndeterminateError);
			expect(manager.getPersistenceFailure() as unknown).toBe(error);
		} finally {
			injected.mockRestore();
		}
		const failure = manager.getPersistenceFailure();
		let thrownByClose: unknown;
		const restoreWrites = failWrites();
		const stderr = captureStderr();
		let exitCode: number;
		try {
			exitCode = await runPrintMode(
				assistantSession(manager, async () => {
					manager.seal();
					try {
						await manager.close();
					} catch (error) {
						thrownByClose = error;
						throw error;
					}
				}),
				{ mode: "text" },
			);
		} finally {
			restoreWrites();
			stderr.restore();
		}
		const transcript = fs.readFileSync(file, "utf8");
		const durable = [marker, lateRetainedMarker].every(entry => transcript.includes(entry));
		if (thrownByClose !== failure)
			throw new Error(`UNKNOWN: close did not reject with the batch's latch (${thrownByClose})`);
		const notice = stderr.written();
		console.info(JSON.stringify({ durable, exitCode, notice }));
		expect(durable).toBe(true);
		expect(exitCode).toBe(1);
		expect(notice).toContain(OUTCOME_UNKNOWN);
		expect(notice).toContain("What the session store holds is unknown");
		expect(notice).not.toContain("unsaved entries are lost");
	});

	it("control: says unsaved entries are lost when close() rethrows a refused append at shutdown", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("UNKNOWN: no durable session to test");
		const restore = failWrites();
		const stderr = captureStderr();
		let exitCode: number;
		try {
			manager.appendMessage({ role: "user", content: "confirmed-refusal", timestamp: Date.now() } as never);
			exitCode = await runPrintMode(assistantSession(manager, memoizingDispose(manager)), { mode: "text" });
		} finally {
			restore();
			stderr.restore();
		}
		const durable = fs.readFileSync(file, "utf8").includes("confirmed-refusal");
		const notice = stderr.written();
		console.info(JSON.stringify({ durable, exitCode, notice }));
		expect(durable).toBe(false);
		expect(exitCode).toBe(1);
		expect(notice).toContain("unsaved entries are lost");
	});
});
