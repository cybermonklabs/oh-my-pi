import { afterAll, afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { LspSession, lspSessionOwners } from "@oh-my-pi/pi-coding-agent/lsp/session";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { mnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	isModelClientShutdownOnly,
	ModelClientShutdownError,
	runProcessExitTeardown,
	sessionEndFailures,
} from "@oh-my-pi/pi-coding-agent/registry/session-close";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionExclusiveStopError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { isRecord, postmortem, readJsonl, removeWithRetries, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import * as telemetryExport from "../src/telemetry-export";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP, LeanSessionKit } from "./helpers/sdk-lean-session";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

// The process exit's dispose of a `createAgentSession` session shuts down the process-wide model clients after the
// session's own dispose closed its transcript, so a client that fails to shut down loses nothing of the session. Each
// mode that ends the process that way, and a startup that fails its tools check, reports such a failure and exits as
// it would without it. A store failure or an exclusive stop that comes with it ends the mode as it would alone, and
// so does any other failure, an AggregateError that names no error included. Each row drives the client's failure
// through a real dispose: the embedding client's `terminate` rejects. The rows import nothing that the caller fixes
// add, so each runs on a tree without them and fails there only at what it checks.

const CLIENT_FAILURE = "embedding worker would not stop";
const DURABILITY_LINE = "Session persistence is still failing at shutdown";
/** What the RPC fixture writes to stderr once its session is up, just before RPC mode starts. */
const RPC_FIXTURE_READY = "model-client-shutdown-rpc-agent: RPC mode starts";

/** What `promise` rejects with; `undefined` when it resolves. */
function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
}

/** Makes the embedding client fail to shut down, at the session's own dispose and at the process exit's teardown. */
function failEmbeddingShutdown(): void {
	vi.spyOn(mnemopiEmbedClient, "terminate").mockRejectedValue(new Error(CLIENT_FAILURE));
}

/** Resets the process-wide registries that a process exit's dispose tears down. */
function resetProcessState(): void {
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();
}

/** Collects what is written to stderr, and to stdout when `stdout` is set, instead of writing it. */
function captureOutput(options: { stdout?: boolean } = {}): { stderr: () => string } {
	const stderr: string[] = [];
	if (options.stdout) {
		vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			const callback = args[args.length - 1];
			if (typeof callback === "function") (callback as (error?: Error | null) => void)(null);
			return true;
		});
	}
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	return { stderr: () => stderr.join("") };
}

/**
 * Replaces the directory of `manager`'s session file with a regular file, so that every write fails, and latches the
 * failure: the transcript's close at dispose then rejects with it.
 */
async function breakStore(manager: SessionManager): Promise<void> {
	manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
	manager.appendMessage(createAssistantMessage("yo"));
	await manager.ensureOnDisk();
	const sessionDir = path.dirname(manager.getSessionFile()!);
	await fs.rm(sessionDir, { recursive: true, force: true });
	await Bun.write(sessionDir, "not a directory\n");
	await manager.rewriteEntries().catch(() => undefined);
	expect(manager.getPersistenceFailure()).toBeInstanceOf(Error);
}

describe("print mode when a model client fails to shut down at the process exit", () => {
	const kit = new LeanSessionKit("pi-model-client-print-");

	afterEach(async () => {
		vi.restoreAllMocks();
		await kit.disposeSessions();
		resetProcessState();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/** Print mode over `session` with no prompt: it ends at once, with the process exit's dispose. */
	const runToEnd = (session: AgentSession) => {
		vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
		return runPrintMode(session, { mode: "text" });
	};

	it("exits 0 and reports nothing when the dispose succeeds", async () => {
		const session = await kit.start();
		const output = captureOutput({ stdout: true });

		expect(await runToEnd(session)).toBe(0);

		expect(output.stderr()).not.toContain("failed to shut down");
		expect(session.isDisposed).toBe(true);
	});

	it("exits 0 and reports the failure on stderr when only a model client fails", async () => {
		const session = await kit.start();
		failEmbeddingShutdown();
		const output = captureOutput({ stdout: true });

		expect(await runToEnd(session).catch((error: unknown) => error)).toBe(0);

		expect(output.stderr()).toContain(CLIENT_FAILURE);
		expect(session.isDisposed).toBe(true);
	});

	it("reports lost durability and exits 1 when the store failure comes with a model client's failure", async () => {
		const manager = SessionManager.create(kit.dir.path(), kit.dir.join(`sessions-${Snowflake.next()}`));
		const session = await kit.start({ sessionManager: manager });
		await breakStore(manager);
		failEmbeddingShutdown();
		const output = captureOutput({ stdout: true });

		expect(await runToEnd(session).catch((error: unknown) => error)).toBe(1);

		expect(output.stderr()).toContain(DURABILITY_LINE);
		expect(output.stderr()).toContain(CLIENT_FAILURE);
	});

	it("exits 1 when an exclusive stop comes with a model client's failure", async () => {
		const session = await kit.start();
		const stop = new SessionExclusiveStopError(
			session.sessionManager.getSessionId(),
			"contested",
			"another process took the session",
		);
		vi.spyOn(session.sessionManager, "close").mockRejectedValue(stop);
		failEmbeddingShutdown();
		const output = captureOutput({ stdout: true });

		expect(await runToEnd(session).catch((error: unknown) => error)).toBe(1);

		expect(output.stderr()).toContain(CLIENT_FAILURE);
		expect(output.stderr()).not.toContain(DURABILITY_LINE);
	});

	it("rethrows when an AggregateError that names no error comes with a model client's failure", async () => {
		const session = await kit.start();
		const lsp = lspSessionOwners.get(session);
		if (!lsp) throw new Error("Expected createAgentSession to record the session's LSP session");
		const lspFailure = new AggregateError([], "LSP reported a failure without its errors");
		vi.spyOn(lsp, "dispose").mockRejectedValueOnce(lspFailure);
		failEmbeddingShutdown();
		captureOutput({ stdout: true });

		const output = await runToEnd(session).catch((error: unknown) => error);

		expect(output).toBeInstanceOf(AggregateError);
		expect((output as AggregateError).errors[0]).toBe(lspFailure);
	});

	// A stdout write error and a failed dispose at the exit both reach the caller, as in the signal teardown. Each
	// alone is a control.
	const failing = {
		stdout: "only a stdout write fails",
		dispose: "only the dispose fails",
		both: "a stdout write and the dispose fail",
	} as const;
	for (const faults of ["stdout", "dispose", "both"] as const) {
		it(`rejects with each failure at the exit when ${failing[faults]}`, async () => {
			const session = await kit.start();
			const lsp = lspSessionOwners.get(session);
			if (!lsp) throw new Error("Expected createAgentSession to record the session's LSP session");
			const writeFailure = new Error("the stdout pipe broke");
			const disposeFailure = new Error("the language server would not stop");
			if (faults !== "stdout") vi.spyOn(lsp, "dispose").mockRejectedValueOnce(disposeFailure);
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				const callback = args[args.length - 1];
				if (typeof callback === "function") {
					(callback as (error?: Error | null) => void)(faults === "dispose" ? null : writeFailure);
				}
				return true;
			});
			captureOutput();
			vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();

			const failures = sessionEndFailures(await rejectionOf(runPrintMode(session, { mode: "json" })));

			expect(session.isDisposed).toBe(true);
			expect({ write: failures.includes(writeFailure), dispose: failures.includes(disposeFailure) }).toEqual({
				write: faults !== "dispose",
				dispose: faults !== "stdout",
			});
		});
	}
});

describe("RPC mode when a model client fails to shut down at the process exit", () => {
	/**
	 * Runs the RPC agent of `model-client-shutdown-rpc-agent.ts` until it exits: its input closes at once, which ends
	 * it with the process exit's dispose. `store: "broken"` makes its store keep failing too; `lsp: "empty-aggregate"`
	 * makes its LSP session's dispose reject with an AggregateError that names no error.
	 */
	const runAgent = async (store?: "broken", lsp?: "empty-aggregate") => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), `omp-model-client-rpc-${Snowflake.next()}-`));
		const fixture = path.join(import.meta.dir, "fixtures", "model-client-shutdown-rpc-agent.ts");
		const child = Bun.spawn([process.execPath, fixture], {
			cwd: directory,
			env: {
				PATH: Bun.env.PATH,
				HOME: directory,
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				MODEL_CLIENT_RPC_STORE: store ?? "",
				MODEL_CLIENT_RPC_LSP: lsp ?? "",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 60_000,
		});
		const stderr = new Response(child.stderr).text();
		const frames: Record<string, unknown>[] = [];
		try {
			child.stdin.end();
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (isRecord(frame)) frames.push(frame);
			}
			return { exitCode: await child.exited, frames, stderr: await stderr };
		} finally {
			child.kill();
			await child.exited;
			await removeWithRetries(directory);
		}
	};
	const clientNotice = expect.objectContaining({
		type: "notice",
		level: "warning",
		source: "model-client-shutdown",
		message: expect.stringContaining(CLIENT_FAILURE),
	});

	it("exits 0 and reports the failure in a notice frame and on stderr when only a model client fails", async () => {
		const { exitCode, frames, stderr } = await runAgent();
		expect(stderr).toContain(RPC_FIXTURE_READY);

		expect({ exitCode, stderr: stderr.includes(CLIENT_FAILURE) }, stderr).toEqual({ exitCode: 0, stderr: true });
		expect(frames).toContainEqual(clientNotice);
	}, 90_000);

	it("reports lost durability and exits 1 when the store failure comes with a model client's failure", async () => {
		const { exitCode, frames, stderr } = await runAgent("broken");
		expect(stderr).toContain(RPC_FIXTURE_READY);

		expect({ exitCode, durability: stderr.includes(DURABILITY_LINE) }, stderr).toEqual({
			exitCode: 1,
			durability: true,
		});
		expect(frames).toContainEqual(clientNotice);
	}, 90_000);

	it("fails the exit when an AggregateError that names no error comes with a model client's failure", async () => {
		const { exitCode, frames, stderr } = await runAgent(undefined, "empty-aggregate");
		expect(stderr).toContain(RPC_FIXTURE_READY);

		expect({ exitCode, rethrown: stderr.includes("LSP reported a failure without its errors") }, stderr).toEqual({
			exitCode: 1,
			rethrown: true,
		});
		expect(frames).not.toContainEqual(clientNotice);
	}, 90_000);
});

describe("interactive mode when a model client fails to shut down at the process exit", () => {
	const kit = new LeanSessionKit("pi-model-client-interactive-");
	let h: ModeHarness;
	let quitSpy: Mock<typeof postmortem.quit>;
	let showErrorSpy: Mock<ModeHarness["mode"]["showError"]>;

	afterEach(() => {
		// A failed close skips the mode's teardown (the process quits); release it here.
		h.mode.stop();
		h.term.dispose();
		vi.restoreAllMocks();
		h.authStorage.close();
		h.tempDir.removeSync();
		resetSettingsForTest();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/**
	 * What the process exit's dispose of a `createAgentSession` session rejects with when the embedding client fails to
	 * shut down and nothing else fails. The mode's harness session is a plain AgentSession, whose dispose shuts down no
	 * model client: its dispose rejects with this after it ran.
	 */
	const clientShutdownRejection = async (): Promise<unknown> => {
		const session = await kit.start();
		failEmbeddingShutdown();
		try {
			const rejection = await rejectionOf(session.dispose());
			expect(rejection).toBeInstanceOf(Error);
			expect((rejection as Error).message).toContain(CLIENT_FAILURE);
			return rejection;
		} finally {
			vi.restoreAllMocks();
			resetProcessState();
		}
	};

	/**
	 * A mode whose session's dispose runs and then rejects with `rejection(what the dispose rejected with)`. Returns
	 * what the session's own dispose rejected with, once it ran, for a row to check before what the mode did.
	 */
	const startMode = async (options: Parameters<typeof createModeHarness>[0], rejection: (own: unknown) => unknown) => {
		h = await createModeHarness(options);
		const dispose = h.session.dispose.bind(h.session);
		const own: unknown[] = [];
		vi.spyOn(h.session, "dispose").mockImplementationOnce(async disposeOptions => {
			own.push(await rejectionOf(dispose(disposeOptions)));
			throw rejection(own[0]);
		});
		quitSpy = vi.spyOn(postmortem, "quit").mockImplementation(async () => {});
		vi.spyOn(postmortem, "exitProcess").mockImplementation(() => undefined as never);
		showErrorSpy = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
		return own;
	};

	it("quits normally and reports the failure on stderr when only a model client fails", async () => {
		const clientFailure = await clientShutdownRejection();
		const own = await startMode({ sessionManager: dir => SessionManager.inMemory(dir) }, () => clientFailure);
		const output = captureOutput();

		await h.mode.shutdown();
		// The session's own dispose ran and closed the transcript.
		expect(own).toEqual([undefined]);

		expect(showErrorSpy).not.toHaveBeenCalled();
		expect(h.mode.teardownFailed).toBe(false);
		expect(quitSpy).toHaveBeenCalledWith(0);
		expect(output.stderr()).toContain(CLIENT_FAILURE);
	});

	it("keeps the TUI open and offers the exit without saving when the store failure comes with it", async () => {
		const clientFailure = await clientShutdownRejection();
		const own = await startMode(
			{ sessionManager: dir => SessionManager.create(dir, path.join(dir, "sessions")) },
			// What the process exit's dispose rejects with when the transcript's close and a model client both fail.
			closeFailure => new AggregateError([closeFailure, clientFailure], "Ending the session failed"),
		);
		await breakStore(h.session.sessionManager);

		await h.mode.shutdown();
		// The session's own dispose ran, and the transcript's close failed.
		expect(own).toHaveLength(1);
		expect(own[0]).toBeInstanceOf(Error);

		const message = showErrorSpy.mock.calls.map(call => String(call[0])).join("\n");
		expect(message).toContain("Could not close session");
		expect(message).toContain("exit without saving");
		expect(h.mode.teardownFailed).toBe(true);
		expect(quitSpy).not.toHaveBeenCalled();
	});

	it("keeps the TUI open when an AggregateError that names no error comes with a model client's failure", async () => {
		const clientFailure = await clientShutdownRejection();
		const own = await startMode(
			{ sessionManager: dir => SessionManager.inMemory(dir) },
			() =>
				new AggregateError(
					[new AggregateError([], "LSP reported a failure without its errors"), clientFailure],
					"Ending the session failed",
				),
		);

		await h.mode.shutdown();
		expect(own).toEqual([undefined]);

		const message = showErrorSpy.mock.calls.map(call => String(call[0])).join("\n");
		expect(message).toContain("Could not close session");
		expect(quitSpy).not.toHaveBeenCalled();
	});
});

// The teardown that an initialized interactive mode shares with its signal handler marks the session disposing
// first. A throw there (a session disposer's error) must not skip the session's dispose: the transcript still closes,
// and the teardown rejects with that error.
describe("interactive mode's signal teardown when marking the session disposing throws", () => {
	for (const faulty of [false, true]) {
		it(`closes the transcript when a disposer ${faulty ? "throws" : "runs"} as the session is marked`, async () => {
			const h = await createModeHarness({ sessionManager: dir => SessionManager.inMemory(dir) });
			try {
				let teardown: Parameters<typeof postmortem.register>[1] | undefined;
				const register = postmortem.register;
				vi.spyOn(postmortem, "register").mockImplementation((id, handler, options) => {
					if (id !== "session-teardown") return register(id, handler, options);
					teardown = handler;
					return () => {};
				});
				await h.mode.init({ suppressWelcomeIntro: true });
				if (!teardown) throw new Error("Expected the mode to register its signal teardown");
				const close = vi.spyOn(h.session.sessionManager, "close");
				const failure = new Error("a session disposer failed");
				h.session.addDisposer(() => {
					if (faulty) throw failure;
				});

				const error = await rejectionOf(Promise.resolve(teardown(postmortem.Reason.SIGTERM)));

				expect(error).toBe(faulty ? failure : undefined);
				expect(close).toHaveBeenCalledTimes(1);
			} finally {
				vi.restoreAllMocks();
				await h.dispose();
				resetSettingsForTest();
			}
		});
	}
});

// The shared teardown ends the aside controller (its history's last write) before the session. An aside whose end fails
// must not keep the session from ending: the transcript still closes, and the teardown rejects with that error. A
// project move that refuses the session's end leaves the aside controller up.
describe("interactive mode's signal teardown and its aside controller", () => {
	/** The signal teardown the initialized mode of `h` registers. */
	const initWithTeardown = async (h: ModeHarness) => {
		let teardown: Parameters<typeof postmortem.register>[1] | undefined;
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, handler, options) => {
			if (id !== "session-teardown") return register(id, handler, options);
			teardown = handler;
			return () => {};
		});
		await h.mode.init({ suppressWelcomeIntro: true });
		if (!teardown) throw new Error("Expected the mode to register its signal teardown");
		return teardown;
	};

	for (const faulty of [false, true]) {
		it(`closes the transcript when the aside's end ${faulty ? "fails" : "works"}`, async () => {
			const h = await createModeHarness({ sessionManager: dir => SessionManager.inMemory(dir) });
			try {
				const teardown = await initWithTeardown(h);
				const close = vi.spyOn(h.session.sessionManager, "close");
				const failure = new Error("the aside history's last write failed");
				const flush = BtwController.prototype.flush;
				vi.spyOn(BtwController.prototype, "flush").mockImplementation(function (this: BtwController, timeoutMs) {
					// The aside's end flushes once the session is marked disposing.
					if (faulty && h.session.isDisposed) return Promise.reject(failure);
					return flush.call(this, timeoutMs);
				});

				const error = await rejectionOf(Promise.resolve(teardown(postmortem.Reason.SIGTERM)));

				expect(error).toBe(faulty ? failure : undefined);
				expect({ closes: close.mock.calls.length, disposed: h.session.isDisposed }).toEqual({
					closes: 1,
					disposed: true,
				});
			} finally {
				vi.restoreAllMocks();
				await h.dispose();
				resetSettingsForTest();
			}
		});
	}

	it("leaves the aside controller up when a project move refuses the session's end", async () => {
		const h = await createModeHarness({ sessionManager: dir => SessionManager.inMemory(dir) });
		try {
			const teardown = await initWithTeardown(h);
			const close = vi.spyOn(h.session.sessionManager, "close");
			const asideEnd = vi.spyOn(BtwController.prototype, "dispose");
			h.session.holdProjectMoveInput();
			let error: unknown;
			try {
				error = await rejectionOf(Promise.resolve(teardown(postmortem.Reason.SIGTERM)));
			} finally {
				h.session.releaseProjectMoveInput();
			}

			expect(String(error)).toContain("Writer is frozen for a project move");
			expect({ asideEnds: asideEnd.mock.calls.length, closes: close.mock.calls.length }).toEqual({
				asideEnds: 0,
				closes: 0,
			});
		} finally {
			vi.restoreAllMocks();
			await h.dispose();
			resetSettingsForTest();
		}
	});
});

// A project move that holds the session's writers refuses the session's end. An initialized interactive mode's quit
// then ends nothing and keeps the TUI open with its status line, and the quit once the move is over closes the
// transcript and quits. A quit that no move holds is the control.
describe("interactive mode's quit when a project move refuses the session's end", () => {
	for (const held of [false, true]) {
		it(`closes the transcript and quits on ${held ? "the quit after one a project move refused" : "its first quit"}`, async () => {
			const h = await createModeHarness({ sessionManager: dir => SessionManager.inMemory(dir) });
			try {
				const quit = vi.spyOn(postmortem, "quit").mockImplementation(async () => {});
				vi.spyOn(postmortem, "exitProcess").mockImplementation(() => undefined as never);
				const showError = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
				await h.mode.init({ suppressWelcomeIntro: true });
				const close = vi.spyOn(h.session.sessionManager, "close");
				const statusLineDispose = vi.spyOn(h.mode.statusLine, "dispose");
				const state = () => ({
					closes: close.mock.calls.length,
					disposed: h.session.isDisposed,
					quits: quit.mock.calls.length,
					statusLineDisposes: statusLineDispose.mock.calls.length,
				});
				if (held) {
					h.session.holdProjectMoveInput();
					try {
						await h.mode.shutdown({ cancellable: false });
						expect(state()).toEqual({ closes: 0, disposed: false, quits: 0, statusLineDisposes: 0 });
						expect(h.mode.teardownFailed).toBe(false);
						expect(showError.mock.calls.map(call => String(call[0])).join("\n")).toContain(
							"Could not close session",
						);
					} finally {
						h.session.releaseProjectMoveInput();
					}
				}

				await h.mode.shutdown({ cancellable: false });

				expect(state()).toMatchObject({ closes: 1, disposed: true, quits: 1 });
				expect(statusLineDispose).toHaveBeenCalled();
			} finally {
				vi.restoreAllMocks();
				await h.dispose();
				resetSettingsForTest();
			}
		});
	}

	// The move refuses the quit's start, then ends while the quit saves the draft: the quit's dispose ends the session.
	it("closes the transcript and quits when the project move ends while the quit saves the draft", async () => {
		const h = await createModeHarness({ sessionManager: dir => SessionManager.inMemory(dir) });
		try {
			const quit = vi.spyOn(postmortem, "quit").mockImplementation(async () => {});
			vi.spyOn(postmortem, "exitProcess").mockImplementation(() => undefined as never);
			const showError = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
			await h.mode.init({ suppressWelcomeIntro: true });
			const close = vi.spyOn(h.session.sessionManager, "close");
			const saveDraft = h.session.sessionManager.saveDraft.bind(h.session.sessionManager);
			const save = vi.spyOn(h.session.sessionManager, "saveDraft").mockImplementationOnce(async text => {
				await saveDraft(text);
				h.session.releaseProjectMoveInput();
			});
			h.session.holdProjectMoveInput();
			try {
				await h.mode.shutdown({ cancellable: false });
			} finally {
				h.session.releaseProjectMoveInput();
			}

			expect(save).toHaveBeenCalled();
			expect({
				closes: close.mock.calls.length,
				disposed: h.session.isDisposed,
				quits: quit.mock.calls.length,
				teardownFailed: h.mode.teardownFailed,
				closeErrors: showError.mock.calls.map(call => String(call[0])).filter(error => error.includes("Could not")),
			}).toEqual({ closes: 1, disposed: true, quits: 1, teardownFailed: false, closeErrors: [] });
		} finally {
			vi.restoreAllMocks();
			await h.dispose();
			resetSettingsForTest();
		}
	});
});

describe("startup when the tools check fails and its session's end fails", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		resetProcessState();
		// `runRootCommand` registers the CLI's extension roots process-wide.
		clearOmpExtensionCliRoots();
	});

	/**
	 * Runs the CLI with a `--tools` name no tool has, so the startup disposes its session and fails with the usage
	 * error. `lspFailure` makes the session's LSP dispose reject with it. Returns what the run rejected with, whether
	 * the startup made and disposed its session, and what was written to stderr.
	 */
	const failToolsCheck = async (lspFailure?: Error) => {
		using tempDir = TempDir.createSync("omp-model-client-main-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const argv = ["--tools", "no_such_tool", "--print", "hello"];
		const parsed = parseArgs(argv);
		parsed.noExtensions = true;
		parsed.noSkills = true;
		parsed.noRules = true;
		parsed.noLsp = true;
		parsed.sessionDir = tempDir.path();
		let session: AgentSession | undefined;
		if (lspFailure) vi.spyOn(LspSession.prototype, "dispose").mockRejectedValueOnce(lspFailure);
		const output = captureOutput();
		try {
			const error = await rejectionOf(
				runRootCommand(parsed, argv, {
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
					createAgentSession: async options => {
						const created = await createAgentSession({
							...options,
							...LEAN_STARTUP,
							model: getBundledModel("openai", "gpt-4o-mini"),
						});
						session = created.session;
						return created;
					},
				}),
			);
			return { error, disposed: session?.isDisposed === true, stderr: output.stderr() };
		} finally {
			authStorage.close();
		}
	};

	/** `error` is the usage error of the `--tools` name no tool has. */
	const expectUsageError = (error: unknown) => {
		expect(error).toBeInstanceOf(CliUsageError);
		expect((error as Error).message).toContain("no_such_tool");
	};

	it("rejects with the usage error and reports the client's failure on stderr", async () => {
		failEmbeddingShutdown();
		const { error, disposed, stderr } = await failToolsCheck();
		// The startup made its session and disposed it after the tools check failed.
		expect(disposed).toBe(true);

		expectUsageError(error);
		expect(stderr).toContain(CLIENT_FAILURE);
	});

	it("rejects with the usage error and reports on stderr another failure of the session's end", async () => {
		const { error, disposed, stderr } = await failToolsCheck(new Error("LSP session dispose failed"));
		expect(disposed).toBe(true);

		expectUsageError(error);
		expect(stderr).toContain("LSP session dispose failed");
	});

	it("reports an AggregateError that names no error beside a model client's failure", async () => {
		failEmbeddingShutdown();
		const lspFailure = new AggregateError([], "LSP reported a failure without its errors");
		const { error, disposed, stderr } = await failToolsCheck(lspFailure);
		expect(disposed).toBe(true);

		expectUsageError(error);
		expect(stderr).toContain(CLIENT_FAILURE);
		expect(stderr).toContain("LSP reported a failure without its errors");
	});
});

// An ACP client that asks to close a session (`session/close`) hears when the session's end failed. A close that a
// project move refused ended nothing: the session keeps its entry for its close alone, so the client's next close ends
// it, and so does the connection's teardown, also one that waited for that close. Any other failed end has settled and
// its entry is gone, so a retry would find nothing to close. The connection's teardown stays best-effort.
describe("ACP session/close when the session's end fails", () => {
	const kit = new LeanSessionKit("pi-acp-close-failure-");

	afterEach(async () => {
		vi.restoreAllMocks();
		await kit.disposeSessions();
		await runProcessExitTeardown();
		resetProcessState();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/** An ACP agent over a connection that drops what it is sent, with one session open; `session` is that session. */
	const openAgent = async () => {
		const connection = {
			sessionUpdate: async () => {},
			extNotification: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		let opened: AgentSession | undefined;
		const agent = new AcpAgent(connection, async cwd => {
			opened = await kit.start({ cwd, sessionManager: SessionManager.create(cwd, kit.dir.join("acp-sessions")) });
			return opened;
		});
		await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await agent.newSession({ cwd: kit.dir.path(), mcpServers: [] });
		if (!opened) throw new Error("Expected the ACP agent to open a session");
		return { agent, sessionId, session: opened };
	};

	for (const faulty of [false, true]) {
		const answer = faulty ? "an error" : "success";
		it(`answers ${answer} when the transcript's close ${faulty ? "fails" : "works"}`, async () => {
			const { agent, sessionId, session } = await openAgent();
			try {
				const failure = new Error("the store failed the client-requested close");
				const close = vi.spyOn(session.sessionManager, "close");
				if (faulty) close.mockRejectedValueOnce(failure);

				const result = await agent.closeSession({ sessionId }).catch((error: unknown) => error);

				expect(close).toHaveBeenCalledTimes(1);
				if (!faulty) {
					expect(result).toEqual({});
					return;
				}
				expect(result).toBeInstanceOf(Error);
				expect(result).toMatchObject({ code: -32603 });
				expect((result as Error).message).toContain("transcript may not be saved");
				// The answer names codes, never the store's message.
				expect((result as Error).message).not.toContain(failure.message);
			} finally {
				await agent.dispose();
			}
		});
	}

	it("ends the connection without an error when a session's end fails in its teardown", async () => {
		const { agent, session } = await openAgent();
		const close = vi.spyOn(session.sessionManager, "close").mockRejectedValueOnce(new Error("the store failed"));

		await agent.dispose();

		expect(close).toHaveBeenCalledTimes(1);
	});

	// A project move that holds the writers when a close begins is refused at the close's own check, before the close
	// takes anything down. One that begins once that check passed is refused by the session's end; a check that passes
	// stands in for it here. A tree without the check refuses every close that way.
	const lateRefusal = (session: AgentSession) =>
		"assertEndable" in session ? vi.spyOn(session, "assertEndable").mockImplementation(() => {}) : undefined;
	const closes = {
		none: "its first close",
		checked: "the close after one a project move refused",
		late: "the close after one a project move refused past the close's check",
	} as const;
	for (const refused of ["none", "checked", "late"] as const) {
		it(`closes the session on ${closes[refused]}`, async () => {
			const { agent, sessionId, session } = await openAgent();
			try {
				const close = vi.spyOn(session.sessionManager, "close");
				const state = () => ({ closes: close.mock.calls.length, disposed: session.isDisposed });
				let refusal: unknown;
				if (refused !== "none") {
					const check = refused === "late" ? lateRefusal(session) : undefined;
					session.holdProjectMoveInput();
					try {
						refusal = await rejectionOf(agent.closeSession({ sessionId }));
						expect(state()).toEqual({ closes: 0, disposed: false });
					} finally {
						session.releaseProjectMoveInput();
						check?.mockRestore();
					}
				}

				expect(await agent.closeSession({ sessionId })).toEqual({});

				expect(state()).toEqual({ closes: 1, disposed: true });
				if (refused === "none") return;
				expect(refusal).toMatchObject({ code: -32603 });
				expect((refusal as Error).message).toContain("stays open");
				expect((refusal as Error).message).toContain("a project move refused its close");
			} finally {
				await agent.dispose();
			}
		});
	}

	for (const late of [false, true]) {
		it(`ends in its teardown a session whose close a project move refused${late ? " past the close's check" : ""}`, async () => {
			const { agent, sessionId, session } = await openAgent();
			const close = vi.spyOn(session.sessionManager, "close");
			const file = session.sessionManager.getSessionFile();
			const onDisk = async () => (file ? await Bun.file(file).exists() : false);
			expect(await onDisk()).toBe(true);
			const check = late ? lateRefusal(session) : undefined;
			session.holdProjectMoveInput();
			try {
				expect(await rejectionOf(agent.closeSession({ sessionId }))).toMatchObject({ code: -32603 });
			} finally {
				session.releaseProjectMoveInput();
				check?.mockRestore();
			}

			await agent.dispose();

			expect({ closes: close.mock.calls.length, disposed: session.isDisposed }).toEqual({
				closes: 1,
				disposed: true,
			});
			// A close refused at its check left the session as it was: the connection's teardown keeps its file, as it
			// keeps the file of any session the client did not close.
			if (!late) expect(await onDisk()).toBe(true);
		});
	}

	it("waits in its teardown for a close that is running", async () => {
		const { agent, sessionId, session } = await openAgent();
		const gate = Promise.withResolvers<void>();
		const closeTranscript = session.sessionManager.close.bind(session.sessionManager);
		let closed = 0;
		vi.spyOn(session.sessionManager, "close").mockImplementation(async () => {
			await gate.promise;
			await closeTranscript();
			closed++;
		});
		const closing = agent.closeSession({ sessionId });
		setTimeout(() => gate.resolve(), 200);

		await agent.dispose();

		expect({ closed, disposed: session.isDisposed }).toEqual({ closed: 1, disposed: true });
		expect(await closing).toEqual({});
	});

	it("ends in its teardown a session whose running close a project move refused", async () => {
		const { agent, sessionId, session } = await openAgent();
		const close = vi.spyOn(session.sessionManager, "close");
		const dispose = session.dispose.bind(session);
		let refusal: unknown;
		// The move begins once the close's check passed, so the session's own end refuses the close; the move ends
		// before that close settles, while the teardown waits for it.
		vi.spyOn(session, "dispose").mockImplementationOnce(async options => {
			try {
				await dispose(options);
			} catch (error) {
				refusal = error;
				throw error;
			} finally {
				session.releaseProjectMoveInput();
			}
		});
		const closing = rejectionOf(agent.closeSession({ sessionId }));
		session.holdProjectMoveInput();

		await agent.dispose();

		expect(refusal).toMatchObject({ message: "Writer is frozen for a project move" });
		expect(await closing).toMatchObject({ code: -32603 });
		expect({ closes: close.mock.calls.length, disposed: session.isDisposed }).toEqual({ closes: 1, disposed: true });
	});

	// A session whose close is running, or whose close a project move refused past the close's check, serves that
	// close and the connection's teardown alone: the client's other requests on it find no session. An open session is
	// the control.
	const sessions = {
		open: "an open session",
		closing: "a session whose close is running",
		late: "a session whose close a project move refused past the close's check",
	} as const;
	for (const state of ["open", "closing", "late"] as const) {
		it(`${state === "open" ? "changes the mode of" : "refuses a mode change on"} ${sessions[state]}`, async () => {
			const { agent, sessionId, session } = await openAgent();
			let closing: Promise<unknown> | undefined;
			try {
				const setMode = vi.spyOn(session, "setPlanModeState");
				if (state !== "open") closing = rejectionOf(agent.closeSession({ sessionId }));
				if (state === "late") {
					// The close's check has passed: the session's own end refuses the close.
					session.holdProjectMoveInput();
					try {
						expect(await closing).toMatchObject({ code: -32603 });
						expect(session.isDisposed).toBe(false);
					} finally {
						session.releaseProjectMoveInput();
					}
				}

				const answers = await Promise.all([
					agent.setSessionMode({ sessionId, modeId: "default" }).catch((error: unknown) => error),
					agent
						.setSessionConfigOption({ sessionId, configId: "mode", value: "default" })
						.catch((error: unknown) => error),
				]);

				if (state === "open") {
					expect(answers[0]).toEqual({});
					expect(answers[1]).toMatchObject({ configOptions: expect.any(Array) });
					expect(setMode).toHaveBeenCalledTimes(2);
					return;
				}
				expect(answers).toEqual([
					expect.objectContaining({ code: -32002 }),
					expect.objectContaining({ code: -32002 }),
				]);
				expect(setMode).not.toHaveBeenCalled();
			} finally {
				await closing;
				await agent.dispose();
			}
		});
	}

	// A load of a session whose close a project move refused past the close's check ends that session first: the new
	// entry would take the old one's place and leave it open, its transcript never closed. A move that still holds the
	// writers refuses that end again, and the load with it. An end that fails to close the transcript fails the load,
	// as it fails a close; the next load reads the store. A load after a close that ended the session is the control.
	const loads = {
		closed: "loads a session whose close ended it",
		late: "ends a session whose close a project move refused past the close's check before it loads it again",
		held: "refuses to load a session whose close a project move refused while the move still holds it",
		failed: "fails the load whose end of a session a project move refused fails to close its transcript, once",
	} as const;
	for (const state of ["closed", "late", "held", "failed"] as const) {
		it(loads[state], async () => {
			// A load restores the session's model, so this kit holds a key for it.
			await using loadKit = new LeanSessionKit(`pi-acp-load-${state}-`, { keys: ["openai"] });
			const cwd = loadKit.dir.path();
			const sessionDir = loadKit.dir.join("sessions");
			const opened: AgentSession[] = [];
			const connection = {
				sessionUpdate: async () => {},
				extNotification: async () => {},
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const agent = new AcpAgent(
				connection,
				async () => {
					const session = await loadKit.start({ cwd, sessionManager: SessionManager.create(cwd, sessionDir) });
					opened.push(session);
					return session;
				},
				undefined,
				{ sessionDir },
			);
			try {
				await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
				const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
				const original = opened[0]!;
				original.sessionManager.appendMessage({ role: "user", content: "a request", timestamp: Date.now() });
				original.sessionManager.appendMessage(createAssistantMessage("a reply"));
				await original.sessionManager.ensureOnDisk();
				await original.sessionManager.flush();
				const close = vi.spyOn(original.sessionManager, "close");

				const closing = rejectionOf(agent.closeSession({ sessionId }));
				if (state !== "closed") {
					// The close's check has passed: the session's own end refuses the close.
					original.holdProjectMoveInput();
					try {
						expect(await closing).toMatchObject({ code: -32603 });
					} finally {
						original.releaseProjectMoveInput();
					}
				} else expect(await closing).toBeUndefined();

				if (state === "held") original.holdProjectMoveInput();
				const failure = new Error("the store failed the retried close");
				if (state === "failed") close.mockRejectedValueOnce(failure);
				const load = () => agent.loadSession({ sessionId, cwd, mcpServers: [] }).catch((error: unknown) => error);
				let loading: unknown;
				try {
					loading = await load();
				} finally {
					if (state === "held") original.releaseProjectMoveInput();
				}

				if (state === "held") {
					expect(loading).toMatchObject({ code: -32603 });
					expect((loading as Error).message).toContain("a project move refused its close");
					expect({ closes: close.mock.calls.length, disposed: original.isDisposed }).toEqual({
						closes: 0,
						disposed: false,
					});
				} else if (state === "failed") {
					expect(loading).toMatchObject({ code: -32603 });
					expect((loading as Error).message).toContain("transcript may not be saved");
					expect((loading as Error).message).not.toContain(failure.message);
					expect({
						closes: close.mock.calls.length,
						disposed: original.isDisposed,
						opened: opened.length,
					}).toEqual({
						closes: 1,
						disposed: true,
						opened: 1,
					});
					// The entry is gone: the next load reads the store.
					expect(await load()).toHaveProperty("modes");
					expect(opened).toHaveLength(2);
				} else {
					expect(loading).toHaveProperty("modes");
					expect({ closes: close.mock.calls.length, disposed: original.isDisposed }).toEqual({
						closes: 1,
						disposed: true,
					});
				}

				await agent.dispose();
				expect({ closes: close.mock.calls.length, disposed: original.isDisposed }).toEqual({
					closes: 1,
					disposed: true,
				});
			} finally {
				await agent.dispose();
			}
		});
	}
});

// Print, RPC, interactive mode and the startup's tools check all classify a session end's failures with these.
describe("classifying what a session's end failed at", () => {
	const clientFailure = new ModelClientShutdownError("embedding", new Error(CLIENT_FAILURE));

	it("counts an AggregateError that names no error as a failure of its own", () => {
		const empty = new AggregateError([], "LSP reported a failure without its errors");
		const failures = sessionEndFailures(new AggregateError([empty, clientFailure], "Ending the session failed"));

		expect(failures).toHaveLength(2);
		expect(failures[0]).toBe(empty);
		expect(failures[1]).toBe(clientFailure);
		expect(isModelClientShutdownOnly(new AggregateError([empty, clientFailure], "Ending the session failed"))).toBe(
			false,
		);
	});

	it("reads an end that failed only at a model client's shutdown as client-only", () => {
		const nested = new AggregateError([new AggregateError([clientFailure], "inner")], "Ending the session failed");

		expect(sessionEndFailures(nested)).toEqual([clientFailure]);
		expect(isModelClientShutdownOnly(nested)).toBe(true);
	});
});
