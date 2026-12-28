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
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { disposeSessionQuietly } from "../../src/main";
import { Settings } from "../../src/config/settings";
import { runPrintMode } from "../../src/modes/print-mode";
import { formatPersistenceFailure } from "../../src/modes/persistence-failure";
import { registerRpcPersistenceSurface } from "../../src/modes/rpc/rpc-mode";
import type { AgentSession } from "../../src/session/agent-session";
import {
	LeftTranscriptWriteError,
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "../../src/session/session-manager";
import { FileSessionStorage, SessionWriteOutcomeUnknownError } from "../../src/session/session-storage";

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
	// retried, while the manager rolled it back out of memory and its next write removes it from the store if it landed.
	it("says a batch whose write outcome is unknown was not kept, in RPC frames and the print line", async () => {
		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const frames: unknown[] = [];
		const stderr = captureStderr();
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const lostCommit = spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValue(lost);
		let failure: unknown;
		try {
			registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
				frames.push(frame);
			});
			failure = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("unknown-outcome-batch", {}))
				.catch((error: unknown) => error);
			// A surface wired after the failure hears the failure flush() and close() report.
			registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
				frames.push(frame);
			});
		} finally {
			lostCommit.mockRestore();
			stderr.restore();
		}

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		const printed = formatPersistenceFailure(failure as Error);
		expect(frames.map(frame => (isRecord(frame) ? frame.message : frame))).toEqual([printed, printed]);
		expect(printed).toStartWith("Session persistence failed: a batch of session entries was not kept.");
		expect(printed).toContain("It may or may not have reached the session store, and the next write removes it");
		expect(printed).toContain("The outcome of a write to the session store is unknown");
		expect(printed).not.toContain("Writes are retried");
		expect(printed).not.toContain("in memory");
		expect(printed).not.toContain("repair");
		await manager.recoverPersistenceFromCurrentState();
	});

	// If this regresses, a failure whose entries do stay in memory loses its retry text, the notice's cut of the
	// store's message drops the words that say a write's outcome is unknown, or a repair that ran and failed reads as
	// one that never ran.
	it("keeps the retry text for a write outside a batch whose outcome is unknown and a batch whose repair failed", async () => {
		const outside = formatPersistenceFailure(
			new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed")),
		);
		expect(outside).toStartWith(
			"Session persistence failed: The outcome of a write to the session store is unknown:",
		);
		expect(outside).toEndWith(
			"Writes are retried; unsaved entries stay in memory until the store accepts them again.",
		);

		const manager = makeSessionManager();
		await manager.ensureOnDisk();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const storage = manager.getStorage();
		const publish = storage.writeLinesAtomic?.bind(storage);
		// The batch lands but its answer is lost; the repair that follows fails before it writes anything.
		const writes = spyOn(storage, "writeLinesAtomic")
			.mockImplementationOnce(async (path, lines, options) => {
				await publish?.(path, lines, options);
				throw new Error("acknowledgement lost");
			})
			.mockRejectedValueOnce(new Error("disk unplugged"));
		const failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("refused-batch", {}))
			.catch((error: unknown) => error);
		writes.mockRestore();

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect((failure as Error).message).toBe(
			'Session persistence is indeterminate after "acknowledgement lost" and authoritative repair failed.',
		);
		const printed = formatPersistenceFailure(failure as Error);
		expect(printed).toEndWith(
			"Writes are retried; unsaved entries stay in memory until the store accepts them again.",
		);
		expect(printed).not.toContain("not kept");
		await manager.recoverPersistenceFromCurrentState();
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
